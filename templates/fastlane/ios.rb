# Lanes for a native iOS app, written by Kiln. Edit freely.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (the .p8 file's contents)

require 'tmpdir'

IOS_BUNDLE_ID = '{{IOS_BUNDLE_ID}}'
IOS_SCHEME = '{{IOS_SCHEME}}'
IOS_CONFIGURATION = '{{IOS_CONFIGURATION}}'
IOS_TEAM_ID = '{{IOS_TEAM_ID}}'
IOS_PROJECT = '{{IOS_PROJECT}}'
IOS_WORKSPACE = '{{IOS_WORKSPACE}}' # empty when the app has no workspace

ROOT = File.expand_path('..', __dir__)

def need(*names)
  missing = names.select { |name| ENV[name].to_s.empty? }
  UI.user_error!("Missing #{missing.join(', ')}. Add it under Secrets in Kiln.") unless missing.empty?
end

def project_args
  return { workspace: File.join(ROOT, IOS_WORKSPACE) } unless IOS_WORKSPACE.empty?
  { project: File.join(ROOT, IOS_PROJECT) }
end

platform :ios do
  desc 'Run the tests'
  lane :test do
    run_tests(**project_args, scheme: IOS_SCHEME)
  end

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
      increment_build_number(build_number: build_number, xcodeproj: File.join(ROOT, IOS_PROJECT))
      # Passed once: fastlane hands these to the export step as well.
      auth = "-allowProvisioningUpdates -authenticationKeyPath #{key_path.shellescape} " \
             "-authenticationKeyID #{ENV['ASC_KEY_ID']} -authenticationKeyIssuerID #{ENV['ASC_ISSUER_ID']}"
      ipa = build_app(
        **project_args,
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
