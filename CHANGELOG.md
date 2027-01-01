# Changelog

## Unreleased

- **Pair with a Mac you trust.** A first step towards building iPhone apps from Linux. It makes the connection; sending builds over it comes later.
  - On the Mac, open **Lend this Mac** or run `kiln lend invite --name Daniel`. Kiln makes a code that works once and runs out in an hour.
  - On the other computer, open **Borrow a Mac** or run `kiln borrow add CODE`. Kiln shows whose Mac it is before it connects.
  - It uses macOS's Remote Login (SSH). The borrower's key can only start Kiln's own command: no terminal, file copying or forwarding. Either side can end it at any time.

## 0.16.0

- **Linux preview.** Kiln runs on Linux, and on Windows inside WSL, for Android, npm packages and tests.
  - `kiln service install` sets up a systemd user service, and `kiln service restart` and the Restart button work with it.
  - Secrets go in the system keyring when there is one, and otherwise in a private file in `~/.kiln`.
  - Notifications use `notify-send`, and builds keep the computer awake with `systemd-inhibit`.
  - **Check this computer** gives Linux fixes, not Homebrew ones.
  - iOS needs a Mac: Add project leaves it out, and a workflow that runs Xcode tools stops before it starts and says why.
- Builds get the Android SDK Kiln finds when `ANDROID_HOME` isn't set. The background Kiln passes only `PATH`, so a native Android app couldn't find its SDK there. Flutter apps weren't affected, because Flutter writes the SDK's location itself.
- Releasing: the Homebrew step waits for npm to serve a new version's download, trying again every 10 seconds for up to 10 minutes. It failed on 0.15.0 because npm listed the version a few minutes before serving the file.

## 0.15.0

- `kiln run` waits for a build the background Kiln is running, and the background Kiln waits for a `kiln run`. Before, both could build at once in the same folder. The log says which run it's waiting for, and a waiting run can be cancelled.
- A build, release or deploy that works now says **Succeeded**; a check or test still says **Passed**. Kiln goes by the workflow's name: `checks`, `test`, `lint` and `verify` are checks. This shows in the web page, the log, notifications, `kiln status` and the GitHub commit status.
- **What reached the stores.** Every iOS and Android run shows the version and build number it sent, the store's previous newest, and when.
  - The run page says what to check in App Store Connect or Play Console, with the exact numbers filled in.
  - Kiln warns when a build was made but never reached the store, when the upload was skipped, when the number differs from `pubspec.yaml`, and when iOS and Android got different numbers from the same commit.
  - The project page shows the newest build Kiln knows each store has. **Check now** asks the stores directly. `kiln status` shows it too.
  - Lanes report through `$KILN_REPORT`. Kiln's own lanes already do. The README shows how to add it to your own Fastfile.
- Kiln's Flutter lanes send the build number after `+` in `pubspec.yaml` to TestFlight and Play, so every store shows the same number as your code. A number a store already has stops the build with a clear error. Before, each store got its own newest + 1.
- Builds no longer inherit the background Kiln's macOS service name. A project's own tests could mistake themselves for the background Kiln; Kiln's tests did when Kiln ran them.
- Kiln tests and releases itself: its checks run in Kiln on a Mac for every branch, and GitHub Actions keeps only the Linux tests.

## 0.14.0

- **npm packages.** Kiln recognises a Node.js package and sets it up from its own scripts.
  - Checks run on every branch: install, then `typecheck`, `lint`, `build` and `test`, whichever the package has. npm, pnpm and Yarn work.
  - If a GitHub Actions workflow publishes to npm on a version tag, Kiln also writes a release workflow for `main`. It tags each new version, then waits until npm serves it. No npm token is kept on your Mac.
  - Known web frameworks (Next.js, Vite and others) and private packages are still web apps, which aren't set up yet.
- **`kiln ship tag`** tags the commit being built with its version and pushes the tag, if that version is new. It checks the changelog has a section for it. **`kiln ship wait-npm`** waits until npm serves the version.
- Builds can call `kiln`: Kiln puts the Kiln running the build first on the PATH, ahead of any other install.
- Kiln releases itself this way: merging a new version to `main` tags it in Kiln, and GitHub Actions publishes it.
- **Connected apps.** Apps on your Mac, such as Vox, can follow your builds, start a workflow and cancel a run.
  - Connect one under **Connected apps** in the sidebar. Kiln shows its token once and keeps only a fingerprint of it.
  - Apps never see logs, files, secrets, commit messages or project folders.
  - A versioned event stream (`kiln.run.queued`, `kiln.run.started`, `kiln.run.finished`) and the requests apps can make are in the README.
  - Runs an app starts show "from an app".

## 0.13.0

- **A new layout, closer to GitHub.**
  - A top bar holds the project picker, the build in progress with its timer, and a Run button.
  - The left sidebar lists the project's sections (Workflows, Runs, Secrets, Settings), then Add project and Check my Mac.
  - The sidebar collapses to icons with the button in the top bar or the `[` key, and Kiln remembers your choice.
  - On a phone, the sidebar slides out from the menu button.
  - The floating bar at the bottom of the page is gone.
- A **Runs** page lists every run of the project.
- A "Skip to content" link, page titles that name the section, and arrow keys in every menu.
- **A Secrets page that lists every secret.**
  - Each row shows the secret's name, what it is, which workflows use it, and whether it's added. Saved values are never shown.
  - **Add**, **Replace** and **Remove** work on each row. Replacing a key file means dropping in the new file.
  - The guided App Store, Google Play and upload-key setup, with Test connection, moves into sections below that open by themselves when something is missing.
- A workflow's page lists its secrets, each marked added or missing.
- Build logs show the secret's name in place of its value, like `[ASC_KEY_ID]`, so you can see which one was used.

## 0.12.0

- **Production releases (#17).** Setting up a project can now also add iOS production and Android production workflows. Each is in its own file in `.kiln/workflows` and runs when `main` changes.
  - They build the app and prepare the App Store version and the Play production release.
  - By default they stop before anything goes public: you press Submit for Review in App Store Connect and Roll out in Play Console.
  - `submit:true`, `phased:true` and `rollout:0.1` on the step's command let Kiln go further.
  - Release notes come from `release-notes.txt`.
- Kiln's Fastfile templates gain `ios release` and `android release` lanes, sharing the build code with the beta lanes. An existing Fastfile is told which release lanes it lacks.
- `kiln init` adds the production workflows unless you pass `--no-release`. `--release-branch` picks a branch other than main.

## 0.11.0

- **Pick a workflow from a drop-down.** The Workflow button at the top of a project opens a list of its workflows, with what starts each one, and New workflow at the end. A project opens on its first workflow; the side list and the All workflows overview are gone.

## 0.10.0

- **Workflows in the page.** Each project lists its workflows on the left (a drop-down on narrow screens), with All workflows for the overview. A workflow's page shows what starts it, a Run button, its steps, the files it keeps, its secrets and its own runs.
- **Edit, Duplicate and Delete a workflow from the page.** Duplicate opens a copy to rename and point at other branches, such as main for production, and saves it as its own file in `.kiln/workflows`. Edits are written where the workflow lives, keeping the file's comments, and the branch watch picks the change up straight away.
- The Runs tab is now called Workflows.

## 0.9.0

- **Workflows in their own files.** Put each one in `.kiln/workflows/NAME.yml` with the branches that start it under `on: push`, so beta can go to TestFlight and main to the App Store from separate files. kiln.yml still works, and both can be used together.
- **Several branches, and patterns.** `on: push: [main, "release/*"]`, or `watch: [beta, main]` in kiln.yml. A new branch matching a pattern builds when it appears. Kiln now asks the remote for all its branches in one go each minute.
- **`kiln workflow new`** writes a workflow file, copying the steps of another with `--from`. **`kiln workflow list`** shows what starts each one.
- The same workflow can wait in the queue for two branches at once, instead of the second being dropped.
- A run is marked finished only once its log is fully written, so the last lines of a build no longer go missing from the page.

## 0.8.0

- **Build files are kept when a later step fails.** If the build made an `.ipa` or `.aab` and the upload failed or was cancelled, it's still there to download. Kiln only keeps files the run itself made, so a file left from an earlier build is never offered as this run's (#5).
- **Scheduled builds.** Add `schedule: "02:00"` to a pipeline in kiln.yml to run it every night, or pick days: `"weekdays 02:00"`, `"mon,thu 18:30"`. A run missed while the Mac slept starts when it wakes, if it's under 12 hours late, and the run page says it was scheduled (#16).
- **Kiln cleans up after itself.** Each project keeps the logs and files of its latest 20 finished runs; older ones are deleted when a run ends and when Kiln starts, along with anything left from removed projects. Run history stays, and an old run's page says its log was cleared. Set `"keepRuns"` in `~/.kiln/settings.json` to keep more or fewer (#8).

## 0.7.1

- **Builds started with `kiln run` show live in the page.** The floating bar, the sidebar and the run list show them as running while they run and as finished when they end, and the run's log streams as it is written. Before, the page only knew about builds the background Kiln started itself, so it said "Idle" during a `kiln run`.
- Starting the background Kiln no longer marks a `kiln run` that is still going as failed. A `kiln run` whose process has gone is marked failed instead of staying "Running" for ever, and Ctrl+C in `kiln run` cancels the build.
- The sidebar says when a running build started, instead of a time that read like a past run.

## 0.7.0

- **A floating bar** of icons at the bottom of every page: what Kiln is doing (idle, or building, which opens the log), **Run** (on a project, a menu of its pipelines), **Add project** and **Check my Mac**. Hover or tab to any icon for a tooltip saying what it does.
- **Icons** on the bar, the project tabs, Run buttons and Copy.
- **When macOS blocks a project folder**, Kiln says so instead of claiming kiln.yml is missing. macOS keeps Documents, Desktop and Downloads from background programs until you allow them, and Homebrew's node counts as a new program after each update. One card explains it, with **Open Full Disk Access**, **Show node in Finder** (drag it into the list) and **Restart Kiln**. Check my Mac checks each project's folder too.
- **Restart Kiln** from the page when it runs in the background.

## 0.6.0

- **Kiln tells you when a new version is out.** The sidebar shows the new version and the command to update, matched to how you installed Kiln (Homebrew or npm), with Copy and Not now. `kiln version` says the same in Terminal. Kiln asks npm every few hours; `KILN_NO_UPDATE_CHECK=1` turns it off.
- `kiln service restart` restarts the background Kiln after an update.
- The background service now survives `brew upgrade`: it points at Homebrew's `opt` links instead of a versioned folder that the upgrade removes. Run `kiln service restart` once after updating to switch over.

## 0.5.2

- While a project's branches load, the branch box shows **Loading branches…** and can't be typed in, and Run waits. If they can't be loaded (offline, no remote), it becomes a box to type a branch name in.
- Switching between projects shows each one's branches at once: Kiln keeps the last list and refreshes it quietly, redrawing only if the branches changed, so a branch you picked stays picked.

## 0.5.1

- Drop-downs match Kiln's inputs and buttons: the same height as the button beside them, proper padding, and a chevron that follows light and dark mode.

## 0.5.0

- **Add a project from GitHub.** Add project has a **From GitHub** tab: paste a link (https, SSH or owner/name, from GitHub, GitLab or Bitbucket) or pick from your repositories and your organisations'. Kiln clones it into its own folder (`~/.kiln/repos`), over SSH when your key works without a prompt, or with the GitHub CLI's login, then sets it up as usual. Adding the same repository again reuses the clone.
- Builds work straight after setup: if the commit being built doesn't have `kiln.yml` or the Fastfile yet, Kiln uses the copies in the project folder, and the log says so.

## 0.4.0

- **Pick branches from a list.** Run and Add project offer a drop-down of the project's branches, from this Mac and from its remote (GitHub, GitLab, Bitbucket), read with the git access Kiln already builds with. Branches only on this Mac are shown but can't be picked, since Kiln builds what's pushed. Each pipeline starts on the branch it watches. Add project also has **Another branch…** for a branch that doesn't exist yet.
- The project page shows at once, and the branch drop-downs fill in when the remote answers, so a slow or offline connection doesn't leave it blank.

## 0.3.0

- **Check my Mac** (sidebar) and `kiln doctor`. They check Node, git, Xcode (including an unaccepted licence), Flutter, fastlane, CocoaPods, Java and the Android SDK, only for what your projects need. They also check free disk space and whether git can fetch each project without a prompt (the SSH passphrase problem). Each problem comes with the fix, usually one command to copy.
- **Clear Kiln's build copies** from Check my Mac, to free space. Refused while a build runs.
- The sidebar shows a project's running build, not one queued behind it.

## 0.2.0

- **Add project works it out for you.** Pick a folder: Kiln recognises Flutter, native iOS and native Android apps, finds the bundle ID, package name, Apple team, schemes and flavours, asks what to ship with ticks, previews the `kiln.yml` and Fastfile, then writes them. An existing Fastfile is kept.
- **Keys by drag and drop.** The App Store Connect `.p8` (Key ID read from its name), the Google Play `.json` (checked, with the permission to grant) and the Android upload `.jks` (its keys and SHA-1 listed). Each key says what it is and where to get it.
- **Test connection** checks the App Store Connect and Google Play keys before the first build.
- `kiln init` uses the same detection.
- Fix: long secrets, such as an Android key store, failed to save in the Keychain. They're now stored in pieces.
- Fix: a Keychain error could repeat part of the secret. It no longer does.
- Fix: two Kiln data folders (`KILN_HOME`) no longer share Keychain items.

## 0.1.1

- A second Kiln starting while one is already running no longer marks the first one's build as stopped.
- Terminal colour codes are taken out of build logs.
- Flutter template: `flutter` and `pod` run without Homebrew fastlane's Ruby settings, which made CocoaPods report itself broken.
- Flutter template: iOS signing settings are passed to the export once.
- README: how to let background builds use an SSH key that has a passphrase.

## 0.1.0

First release.

- Pipelines in `kiln.yml`: steps, environment, secrets, artifacts, time limits.
- Web UI on localhost: projects, Run button, live logs, run history, downloads, secrets.
- Builds in Kiln's own copy of the repo; `--here` builds the folder as it is.
- Builds start by hand, from the terminal, or when a watched branch moves.
- Secrets in the macOS Keychain (a private file elsewhere), hidden in logs.
- Optional ✓ / ✗ on GitHub commits.
- `kiln init` templates for Flutter (with a fastlane Fastfile) and other projects.
- `kiln service install` to run at login on macOS.
