# Lanes for a native Android app, written by Kiln. Edit freely.
#   fastlane android beta      Play internal testing
#   fastlane android release   Play production, saved as a draft to roll out
#                              in Play Console. rollout:0.1 starts it for 10%,
#                              rollout:1 for everyone.
# Release notes come from release-notes.txt at the top of the repo, if there.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   PLAY_JSON_KEY (the service account JSON), ANDROID_KEYSTORE_B64 (base64 of
#   the upload .jks), ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS,
#   ANDROID_KEY_PASSWORD

require 'base64'
require 'fileutils'
require 'json'
require 'time'
require 'tmpdir'

ANDROID_PACKAGE = '{{ANDROID_PACKAGE}}'
ANDROID_MODULE = '{{ANDROID_MODULE}}'
ANDROID_FLAVOR = '{{ANDROID_FLAVOR}}' # empty when the app has no flavours

ROOT = File.expand_path('..', __dir__)

def need(*names)
  missing = names.select { |name| ENV[name].to_s.empty? }
  UI.user_error!("Missing #{missing.join(', ')}. Add it under Secrets in Kiln.") unless missing.empty?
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

def release_notes
  path = File.join(ROOT, 'release-notes.txt')
  File.exist?(path) ? File.read(path).strip : nil
end

# Builds a signed bundle with the next version code and yields its path.
def build_android(track)
  need('PLAY_JSON_KEY', 'ANDROID_KEYSTORE_B64', 'ANDROID_KEYSTORE_PASSWORD',
       'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD')
  Dir.mktmpdir('kiln-android') do |dir|
    keystore = File.join(dir, 'upload.jks')
    File.binwrite(keystore, Base64.decode64(ENV['ANDROID_KEYSTORE_B64']))
    codes = %w[internal alpha beta production].flat_map do |track|
      google_play_track_version_codes(
        package_name: ANDROID_PACKAGE, track: track, json_key_data: ENV['PLAY_JSON_KEY'],
      )
    rescue StandardError
      []
    end
    latest = codes.map(&:to_i).max || 0
    build_number = latest + 1
    # Injected properties set the version code and signing for this build
    # only, without changing the project's Gradle files.
    gradle(
      project_dir: ROOT,
      task: "#{ANDROID_MODULE}:bundle",
      flavor: ANDROID_FLAVOR.empty? ? nil : ANDROID_FLAVOR,
      build_type: 'Release',
      properties: {
        'android.injected.version.code' => build_number,
        'android.injected.signing.store.file' => keystore,
        'android.injected.signing.store.password' => ENV['ANDROID_KEYSTORE_PASSWORD'],
        'android.injected.signing.key.alias' => ENV['ANDROID_KEY_ALIAS'],
        'android.injected.signing.key.password' => ENV['ANDROID_KEY_PASSWORD'],
      },
    )
    report = { platform: 'android', store: 'play', track: track, build: build_number, previous: latest }
    kiln_report(report.merge(stage: 'built'))
    yield lane_context[SharedValues::GRADLE_AAB_OUTPUT_PATH], build_number, dir, report
  end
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

platform :android do
  desc 'Build and send to Play internal testing'
  lane :beta do
    build_android('internal') do |aab, build_number, _dir, report|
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
    build_android('production') do |aab, build_number, dir, report|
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
