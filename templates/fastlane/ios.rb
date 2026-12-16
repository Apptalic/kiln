# Lanes for a native iOS app, written by Kiln. Edit freely.
#   fastlane ios beta      TestFlight
#   fastlane ios release   App Store: the build goes on a new version that
#                          waits for you to press Submit for Review.
#                          submit:true sends it for review, phased:true
#                          releases it over 7 days once approved.
# Release notes come from release-notes.txt at the top of the repo, if there.
# Secrets arrive as environment variables from Kiln (your Keychain):
#   ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8 (the .p8 file's contents)

require 'json'
require 'time'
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
  build_number = latest + 1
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
  report = { platform: 'ios', store: store, build: build_number, previous: latest }
  kiln_report(report.merge(stage: 'built'))
  [ipa, build_number, report]
end

platform :ios do
  desc 'Run the tests'
  lane :test do
    run_tests(**project_args, scheme: IOS_SCHEME)
  end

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
