# Beta and release lanes for a Flutter app, written by Kiln. Edit freely.
#   fastlane ios beta / android beta        TestFlight / Play internal testing
#   fastlane ios release / android release  App Store / Play production
# By default a release is prepared but not sent out: the App Store version
# waits for you to press Submit, and the Play release is saved as a draft.
# Options: ios release submit:true phased:true
#          android release rollout:0.1   (0.1 is 10%; 1 rolls out to everyone)
# Release notes come from release-notes.txt at the top of the repo, if there.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   iOS:     ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (the .p8 file's contents)
#   Android: PLAY_JSON_KEY (the service account JSON), ANDROID_KEYSTORE_B64
#            (base64 of the upload .jks), ANDROID_KEYSTORE_PASSWORD,
#            ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD

require 'base64'
require 'fileutils'
require 'json'
require 'time'
require 'tmpdir'

IOS_BUNDLE_ID = '{{IOS_BUNDLE_ID}}'
IOS_SCHEME = '{{IOS_SCHEME}}'
IOS_CONFIGURATION = '{{IOS_CONFIGURATION}}'
IOS_TEAM_ID = '{{IOS_TEAM_ID}}'
ANDROID_PACKAGE = '{{ANDROID_PACKAGE}}'
FLUTTER_ARGS = {{FLUTTER_ARGS}}

ROOT = File.expand_path('..', __dir__)

def need(*names)
  missing = names.select { |name| ENV[name].to_s.empty? }
  UI.user_error!("Missing #{missing.join(', ')}. Add it under Secrets in Kiln.") unless missing.empty?
end

# Homebrew's fastlane runs on its own Ruby and passes GEM_HOME and GEM_PATH
# on to everything it starts. CocoaPods then loads fastlane's gems instead of
# its own and reports itself "broken", so tools are run without them.
RUBY_ENV = %w[GEM_HOME GEM_PATH RUBYOPT RUBYLIB BUNDLE_GEMFILE BUNDLE_BIN_PATH].freeze

def without_fastlane_ruby
  saved = RUBY_ENV.to_h { |key| [key, ENV.delete(key)] }
  yield
ensure
  saved.each { |key, value| value.nil? ? ENV.delete(key) : ENV[key] = value }
end

def flutter(*args)
  without_fastlane_ruby { Dir.chdir(ROOT) { sh('flutter', *args) } }
end

# Tells Kiln what this build sent to the stores, so the run shows the exact
# numbers and what to check. Does nothing outside Kiln.
def kiln_report(fields)
  path = ENV['KILN_REPORT'].to_s
  return if path.empty?
  File.open(path, 'a') { |file| file.puts(fields.compact.merge(at: Time.now.utc.iso8601).to_json) }
rescue StandardError => e
  UI.important("Couldn't tell Kiln about this build: #{e.message}")
end

# The version in pubspec.yaml, like 1.1.34+58: the name and the build number.
def pubspec_version
  match = File.read(File.join(ROOT, 'pubspec.yaml')).match(/^version:\s*["']?([0-9][^+\s"']*)(?:\+(\d+))?/)
  match ? [match[1], match[2] && match[2].to_i] : [nil, nil]
end

# The build number after + in pubspec.yaml is the one every store gets, so
# TestFlight, Play and your code all show the same number.
def next_build_number(latest, store)
  _, wanted = pubspec_version
  return latest + 1 if wanted.nil?
  return wanted if wanted > latest
  UI.user_error!("pubspec.yaml asks for build #{wanted}, but #{store} already has #{latest}. " \
                 "Raise the number after + in pubspec.yaml's version to #{latest + 1} or more.")
end

def release_notes
  path = File.join(ROOT, 'release-notes.txt')
  File.exist?(path) ? File.read(path).strip : nil
end

def asc_session
  need('ASC_KEY_ID', 'ASC_ISSUER_ID', 'ASC_KEY_P8')
  Dir.mktmpdir('kiln-asc') do |dir|
    key_path = File.join(dir, "AuthKey_#{ENV['ASC_KEY_ID']}.p8")
    File.write(key_path, ENV['ASC_KEY_P8'])
    File.chmod(0o600, key_path)
    api_key = app_store_connect_api_key(
      key_id: ENV['ASC_KEY_ID'],
      issuer_id: ENV['ASC_ISSUER_ID'],
      key_filepath: key_path,
    )
    yield api_key, key_path
  end
end

def build_ios(api_key, key_path, store)
  latest = latest_testflight_build_number(
    api_key: api_key, app_identifier: IOS_BUNDLE_ID, initial_build_number: 0,
  )
  build_number = next_build_number(latest, 'App Store Connect')
  version, wanted = pubspec_version
  flutter('build', 'ios', '--release', *FLUTTER_ARGS, "--build-number=#{build_number}", '--config-only')
  without_fastlane_ruby { Dir.chdir(File.join(ROOT, 'ios')) { sh('pod', 'install') } }
  auth = "-allowProvisioningUpdates -authenticationKeyPath #{key_path.shellescape} " \
         "-authenticationKeyID #{ENV['ASC_KEY_ID']} -authenticationKeyIssuerID #{ENV['ASC_ISSUER_ID']}"
  ipa = build_app(
    workspace: File.join(ROOT, 'ios', 'Runner.xcworkspace'),
    scheme: IOS_SCHEME,
    configuration: IOS_CONFIGURATION,
    export_method: 'app-store',
    export_team_id: IOS_TEAM_ID,
    xcargs: auth,
    output_directory: File.join(ROOT, 'build', 'ios', 'ipa'),
    clean: true,
  )
  report = { platform: 'ios', store: store, version: version, build: build_number, previous: latest, expected: wanted }
  kiln_report(report.merge(stage: 'built'))
  [ipa, build_number, report]
end

def with_android_signing
  need('PLAY_JSON_KEY', 'ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD',
       'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD')
  Dir.mktmpdir('kiln-android') do |dir|
    keystore = File.join(dir, 'upload.jks')
    File.binwrite(keystore, Base64.decode64(ENV['ANDROID_KEYSTORE_B64']))
    properties = File.join(ROOT, 'android', 'key.properties')
    File.write(properties, <<~PROPS)
      storePassword=#{ENV['ANDROID_KEYSTORE_PASSWORD']}
      keyPassword=#{ENV['ANDROID_KEY_PASSWORD']}
      keyAlias=#{ENV['ANDROID_KEY_ALIAS']}
      storeFile=#{keystore}
    PROPS
    File.chmod(0o600, properties)
    begin
      yield dir
    ensure
      File.delete(properties) if File.exist?(properties)
    end
  end
end

def build_android(track)
  codes = %w[internal alpha beta production].flat_map do |track|
    google_play_track_version_codes(
      package_name: ANDROID_PACKAGE, track: track, json_key_data: ENV['PLAY_JSON_KEY'],
    )
  rescue StandardError
    []
  end
  latest = codes.map(&:to_i).max || 0
  build_number = next_build_number(latest, 'Google Play')
  version, wanted = pubspec_version
  flutter('build', 'appbundle', '--release', *FLUTTER_ARGS, "--build-number=#{build_number}")
  aab = Dir[File.join(ROOT, 'build', 'app', 'outputs', 'bundle', '**', '*.aab')].max_by { |f| File.mtime(f) }
  report = { platform: 'android', store: 'play', track: track, version: version, build: build_number, previous: latest, expected: wanted }
  kiln_report(report.merge(stage: 'built'))
  [aab, build_number, report]
end

# Play reads release notes from <dir>/<language>/changelogs/<version code>.txt.
def play_notes_dir(dir, build_number, language)
  notes = release_notes
  return nil unless notes
  changelogs = File.join(dir, 'metadata', language, 'changelogs')
  FileUtils.mkdir_p(changelogs)
  File.write(File.join(changelogs, "#{build_number}.txt"), notes[0, 500])
  File.join(dir, 'metadata')
end

def play_release_status(rollout)
  return { release_status: 'draft' } if rollout.nil?
  fraction = rollout.to_f
  UI.user_error!('rollout should be between 0 and 1, like rollout:0.1 for 10%.') unless fraction.positive? && fraction <= 1
  fraction >= 1 ? { release_status: 'completed' } : { release_status: 'inProgress', rollout: fraction.to_s }
end

platform :ios do
  desc 'Build and send to TestFlight'
  lane :beta do
    asc_session do |api_key, key_path|
      ipa, build_number, report = build_ios(api_key, key_path, 'testflight')
      upload_to_testflight(api_key: api_key, ipa: ipa, skip_waiting_for_build_processing: true)
      kiln_report(report.merge(stage: 'sent'))
      UI.success("Build #{build_number} sent to TestFlight.")
    end
  end

  desc 'Build and prepare an App Store release (submit:true sends it for review, phased:true phases it)'
  lane :release do |options|
    submit = options[:submit] == true || options[:submit].to_s == 'true'
    phased = options[:phased] == true || options[:phased].to_s == 'true'
    asc_session do |api_key, key_path|
      ipa, build_number, report = build_ios(api_key, key_path, 'app-store')
      notes = release_notes
      Dir.mktmpdir('kiln-metadata') do |metadata|
        upload_to_app_store(
          api_key: api_key,
          app_identifier: IOS_BUNDLE_ID,
          ipa: ipa,
          metadata_path: metadata,
          skip_metadata: notes.nil?,
          skip_screenshots: true,
          release_notes: notes ? { 'default' => notes } : nil,
          submit_for_review: submit,
          automatic_release: false,
          phased_release: phased,
          precheck_include_in_app_purchases: false,
          run_precheck_before_submit: false,
          force: true,
        )
      end
      kiln_report(report.merge(stage: 'sent'))
      if submit
        UI.success("Build #{build_number} sent to App Store review#{phased ? ', with a phased release' : ''}.")
      else
        UI.success("Build #{build_number} is on the new App Store version. Press Submit for Review in App Store Connect when you're ready.")
      end
    end
  end
end

platform :android do
  desc 'Build and send to Play internal testing'
  lane :beta do
    with_android_signing do
      aab, build_number, report = build_android('internal')
      upload_to_play_store(
        package_name: ANDROID_PACKAGE,
        track: 'internal',
        aab: aab,
        json_key_data: ENV['PLAY_JSON_KEY'],
        skip_upload_metadata: true,
        skip_upload_changelogs: true,
        skip_upload_images: true,
        skip_upload_screenshots: true,
      )
      kiln_report(report.merge(stage: 'sent'))
      UI.success("Version code #{build_number} sent to Play internal testing.")
    end
  end

  desc 'Build and prepare a Play production release (rollout:0.1 starts it for 10%)'
  lane :release do |options|
    status = play_release_status(options[:rollout])
    with_android_signing do |dir|
      aab, build_number, report = build_android('production')
      metadata = play_notes_dir(dir, build_number, options[:language] || 'en-US')
      upload_to_play_store(
        package_name: ANDROID_PACKAGE,
        track: 'production',
        aab: aab,
        json_key_data: ENV['PLAY_JSON_KEY'],
        metadata_path: metadata,
        skip_upload_metadata: true,
        skip_upload_changelogs: metadata.nil?,
        skip_upload_images: true,
        skip_upload_screenshots: true,
        **status,
      )
      kiln_report(report.merge(stage: 'sent'))
      if status[:release_status] == 'draft'
        UI.success("Version code #{build_number} is a draft production release. Roll it out in Play Console when you're ready.")
      else
        UI.success("Version code #{build_number} is rolling out on Play production#{status[:rollout] ? " to #{(status[:rollout].to_f * 100).round}%" : ''}.")
      end
    end
  end
end
