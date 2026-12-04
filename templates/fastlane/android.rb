# Lanes for a native Android app, written by Kiln. Edit freely.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   PLAY_JSON_KEY (the service account JSON), ANDROID_KEYSTORE_B64 (base64 of
#   the upload .jks), ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS,
#   ANDROID_KEY_PASSWORD

require 'base64'
require 'tmpdir'

ANDROID_PACKAGE = '{{ANDROID_PACKAGE}}'
ANDROID_MODULE = '{{ANDROID_MODULE}}'
ANDROID_FLAVOR = '{{ANDROID_FLAVOR}}' # empty when the app has no flavours

ROOT = File.expand_path('..', __dir__)

def need(*names)
  missing = names.select { |name| ENV[name].to_s.empty? }
  UI.user_error!("Missing #{missing.join(', ')}. Add it under Secrets in Kiln.") unless missing.empty?
end

platform :android do
  desc 'Build and send to Play internal testing'
  lane :beta do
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
      build_number = (codes.map(&:to_i).max || 0) + 1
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
      upload_to_play_store(
        package_name: ANDROID_PACKAGE,
        track: 'internal',
        aab: lane_context[SharedValues::GRADLE_AAB_OUTPUT_PATH],
        json_key_data: ENV['PLAY_JSON_KEY'],
        skip_upload_metadata: true,
        skip_upload_changelogs: true,
        skip_upload_images: true,
        skip_upload_screenshots: true,
      )
      UI.success("Version code #{build_number} sent to Play internal testing.")
    end
  end
end
