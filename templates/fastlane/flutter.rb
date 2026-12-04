# Beta lanes for a Flutter app, written by Kiln. Edit freely.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   iOS:     ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (the .p8 file's contents)
#   Android: PLAY_JSON_KEY (the service account JSON), ANDROID_KEYSTORE_B64
#            (base64 of the upload .jks), ANDROID_KEYSTORE_PASSWORD,
#            ANDROID_KEY_ALIAS, ANDROID_KEY_PASSWORD

require 'base64'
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

platform :ios do
  desc 'Build and send to TestFlight'
  lane :beta do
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
      build_number = latest_testflight_build_number(
        api_key: api_key, app_identifier: IOS_BUNDLE_ID, initial_build_number: 0,
      ) + 1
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
      upload_to_testflight(api_key: api_key, ipa: ipa, skip_waiting_for_build_processing: true)
      UI.success("Build #{build_number} sent to TestFlight.")
    end
  end
end

platform :android do
  desc 'Build and send to Play internal testing'
  lane :beta do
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
        codes = %w[internal alpha beta production].flat_map do |track|
          google_play_track_version_codes(
            package_name: ANDROID_PACKAGE, track: track, json_key_data: ENV['PLAY_JSON_KEY'],
          )
        rescue StandardError
          []
        end
        build_number = (codes.map(&:to_i).max || 0) + 1
        flutter('build', 'appbundle', '--release', *FLUTTER_ARGS, "--build-number=#{build_number}")
        aab = Dir[File.join(ROOT, 'build', 'app', 'outputs', 'bundle', '**', '*.aab')].max_by { |f| File.mtime(f) }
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
        UI.success("Version code #{build_number} sent to Play internal testing.")
      ensure
        File.delete(properties) if File.exist?(properties)
      end
    end
  end
end
