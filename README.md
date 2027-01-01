# Kiln

**Build, test and ship your apps from your own Mac or Linux computer, with a web UI.** A free, local alternative to hosted mobile CI.

Kiln runs your pipelines on the computer you already have, so there are no build minutes to pay for. You get the parts of hosted CI that matter day to day:

- **A Run button** for each pipeline, and **live logs** as builds go.
- **Run history** with status, commit, timing, and the built `.ipa` or `.aab` to download.
- **Builds when a branch moves.** Merge to `beta` and TestFlight and Google Play get a new build. Merge to `main` and Kiln prepares the App Store and Play production releases.
- **Secrets in the macOS Keychain**, or the system keyring on Linux. They're handed to a build only while it runs, and logs show `[THE_NAME]` instead of the value.
- **A ✓ or ✗ on your GitHub commits**, if you add a token.

It pairs well with [fastlane](https://fastlane.tools), and `kiln init` sets both up for Flutter apps.

![A project in Kiln: pipelines with Run buttons, and the run history](docs/screenshots/project-light.png)

| A build that passed | A build that failed |
|---|---|
| ![Run page with the live log and the built .ipa to download](docs/screenshots/run-passed.png) | ![Run page saying which step failed and why](docs/screenshots/run-failed.png) |

## Status

Kiln is new (0.1), and is being tried first on a real Flutter app's tests and beta builds.
What to expect:

- **macOS** is the main platform. **Linux** is a preview: Android, npm and tests build there, and iOS doesn't (see [Linux](#linux)). On **Windows**, use Kiln inside WSL.
- **One build at a time.** Kiln is built for one person or a small team sharing a computer, not a build farm.
- The `kiln.yml` format may still change before 1.0. Changes will be listed in the [changelog](CHANGELOG.md).

> iOS builds need a Mac, because Apple only allows its build tools there. On Linux, Kiln can build Android and anything else that runs in a shell.

## Install

With Homebrew:

```bash
brew install apptalic/tap/kiln
```

Or with npm (Node 23.6 or newer):

```bash
npm install -g kiln-ci
```

Kiln also needs git, and the tools your apps build with. **Check my Mac** (**Check this computer** on Linux) tells you what's missing.

### Updating

When a new version is out, Kiln says so in its sidebar with the command to run. With Homebrew:

```bash
brew upgrade apptalic/tap/kiln && kiln service restart
```

With npm, `npm install -g kiln-ci@latest && kiln service restart`. Leave out `kiln service restart` if Kiln doesn't run in the background. To check from Terminal, run `kiln version`.

Kiln asks npm for its latest version every few hours, the same request as `npm view kiln-ci`. Nothing about you or your projects is sent. Set `KILN_NO_UPDATE_CHECK=1` to turn it off.

### Linux

Kiln on Linux is a preview. Install it with npm (Node 23.6 or newer) or Homebrew on Linux, as above.

- **Builds:** Android, Flutter Android, npm packages, and any tests or checks. iOS and macOS builds need Xcode, which only runs on a Mac. Add project leaves iOS out, and a workflow that runs Xcode tools stops before it starts and says why.
- **In the background:** `kiln service install` sets up a systemd user service. Kiln also asks systemd to keep it running after you log out; if that needs admin rights, it prints the command to run.
- **Secrets:** kept in the system keyring (GNOME Keyring or KWallet, through `secret-tool`) when there is one. On a server or WSL with no keyring, they go in a file in `~/.kiln` that only your user can read. Kiln remembers which it chose, so a keyring that's still locked when the computer starts doesn't move them.
- **Notifications** use `notify-send`, and builds keep the computer awake with `systemd-inhibit`, when those are installed.
- **Windows:** run Kiln inside WSL, with systemd turned on (see [Microsoft's guide](https://learn.microsoft.com/windows/wsl/systemd)). Without systemd, use `kiln start` instead of the background service.

Found something that doesn't work on your distribution? [Open an issue](https://github.com/Apptalic/kiln/issues).

## Quick start

1. Start Kiln. It opens in your browser:

   ```bash
   kiln
   ```

2. Click **Add project** and pick your app's folder, or open **From GitHub** to pick one of your repositories (or paste a link) and Kiln clones it for you. Kiln works out what kind of app it is (Flutter, native iOS or native Android), finds its bundle ID, package name, Apple team and flavours, and asks what to ship:

   - ☑ Run the tests
   - ☑ iOS → TestFlight
   - ☑ Android → Google Play internal testing
   - ☑ Production releases, when `main` changes

   It shows the `kiln.yml`, the production workflows and the fastlane `Fastfile` it will write before writing them. An existing Fastfile is never overwritten.

3. Add the keys by dropping the files in: the App Store Connect `.p8`, the Google Play service-account `.json` and the Android upload `.jks`. Kiln reads what it can from them (the Key ID, the account's email, the key's fingerprint) and tells you where to get anything that's missing.
4. Press **Test connection** to check the keys with Apple and Google before the first build.
5. Press **Run**, or merge into the branch you chose, and the build starts.

From the terminal, `kiln init` does step 2 the same way.

| App | Set up for you |
|---|---|
| Flutter | Tests, TestFlight, Play internal testing, App Store and Play production |
| Native iOS (Swift / Objective-C) | Tests, TestFlight, App Store |
| Native Android (Kotlin / Java) | Tests, Play internal testing, Play production |
| npm packages | Checks on every branch, releases to npm (see [Releasing npm packages](#releasing-npm-packages)) |
| React Native, Expo, web | Not yet ([#10](https://github.com/Apptalic/kiln/issues/10), [#14](https://github.com/Apptalic/kiln/issues/14)). Write `kiln.yml` by hand for now. |

**Check my Mac** (in the sidebar, or `kiln doctor`) checks that Xcode, Flutter, fastlane, CocoaPods, Java and the Android SDK are ready for your projects, that there's enough disk space, and that git can fetch each project in the background, and gives the exact fix for anything that isn't.

To keep Kiln running in the background from login, so watched branches always build:

```bash
kiln service install
```

If your git uses an SSH key with a passphrase, let macOS remember it so Kiln can fetch in the background:

```bash
ssh-add --apple-use-keychain ~/.ssh/id_ed25519
```

and add this to `~/.ssh/config`:

```
Host github.com
  AddKeysToAgent yes
  UseKeychain yes
  IdentityFile ~/.ssh/id_ed25519
```

## kiln.yml

```yaml
name: My app

pipelines:
  checks:
    title: Checks
    steps:
      - name: Test
        run: flutter test

  ios-beta:
    title: iOS beta (TestFlight)
    watch: beta            # build whenever beta moves; leave out to run by hand
    schedule: "weekdays 02:00"  # also run at set times; leave out for none
    timeout: 90            # minutes
    env:
      LANG: en_US.UTF-8
    secrets: [ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8]
    steps:
      - name: Build and send to TestFlight
        run: fastlane ios beta
    artifacts:
      - build/ios/ipa/*.ipa
```

- **Steps** are shell commands, run in order. A step that fails stops the run.
- **Secrets** are given to the steps as environment variables, under the same names.
- **Artifacts** are files kept after a successful run, downloadable from the run page.
- **Watch** takes one branch or a list: `watch: [beta, main]`.
- **Schedule** runs a pipeline by itself at a time on your Mac's clock: `"02:00"` every day, or with days first, like `"weekdays 02:00"`, `"weekends 9:00"` or `"mon,thu 18:30"`. It builds the `watch` branch, or the project's current branch. A new schedule waits for its next time. If the Mac was asleep at that time, the run starts when it wakes, unless it's over 12 hours late.

## Workflows: one file each

Instead of, or as well as, kiln.yml, each workflow can have its own file in `.kiln/workflows/`. The file name is its id. This keeps "beta goes to TestFlight, main goes to the App Store" as two separate files:

```yaml
# .kiln/workflows/ios-release.yml
title: iOS production (App Store)
on:
  push: [main, "release/*"]   # branches, or patterns, that start it
  schedule: weekdays 02:00    # optional
timeout: 120
secrets: [ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_P8]
steps:
  - name: Build and send for review
    run: fastlane ios release
artifacts:
  - build/ios/ipa/*.ipa
```

- **Patterns:** `*` matches within one part of a branch name, so `release/*` is `release/1.4` but not `release/1.4/fix`. `**` crosses parts.
- **A new branch** that matches a pattern Kiln was already watching builds straight away. Branches that already matched when you added the pattern wait until they next move.
- **In the page**, the Workflow button at the top of a project opens a drop-down of its workflows. Pick one to see what starts it, its steps, the files it keeps and its runs, and to **Edit**, **Duplicate** or **Delete** it. Duplicate is the quick way to make a production workflow from a beta one: give it a name, set its branches to `main` and change its steps. Edits are saved where the workflow is defined, comments and all; new workflows get their own file.
- **Or in the terminal** with `kiln workflow new ios-release --on main --from ios-beta`. That copies the steps of ios-beta, which you then change. Leave out `--from` for a blank one, and leave out everything to be asked. Quote patterns in the terminal: `--on 'main,release/*'`.
- **Not pushed yet?** A workflow file that's in your project folder but not yet on the branch being built is used from the folder, and the log says so.
- kiln.yml can then hold just `name:`, or other pipelines. An id used in both is an error.

## Production releases

The production workflows run `fastlane ios release` and `fastlane android release`. These build the app with the next build number and upload it, then stop before anything reaches the public:

- **App Store:** the build goes on a new App Store version, which waits for you to press **Submit for Review** in App Store Connect.
- **Google Play:** the release is saved as a **draft** on the production track. You press **Roll out** in Play Console.

To let Kiln go further, add options to the step's command in the workflow:

| Command | What it does |
|---|---|
| `fastlane ios release submit:true` | Submits for review straight away |
| `fastlane ios release submit:true phased:true` | Also releases over Apple's 7-day phased release once approved |
| `fastlane android release rollout:0.1` | Rolls out to 10% of users; raise it in Play Console |
| `fastlane android release rollout:1` | Rolls out to everyone |

**Release notes:** put them in `release-notes.txt` at the top of the repo. They become the App Store "What's New" text and the Play release notes (first 500 characters, in `en-US` unless you add `language:de-DE`). Without the file, releases go out without notes.

An existing Fastfile is kept. Kiln tells you if it lacks the `release` lanes, and the ones in its templates (`templates/fastlane/`) show what they do.

## Releasing npm packages

For an npm package, Kiln runs the package's own `typecheck`, `lint`, `build` and `test` scripts on every branch. If a GitHub Actions workflow in the repo publishes to npm when a version tag is pushed, Kiln also writes `.kiln/workflows/npm-release.yml`, which runs on `main`:

1. The same checks.
2. `kiln ship tag`: if `package.json` has a version that isn't tagged yet, Kiln checks `CHANGELOG.md` has a `## 1.2.0` section, tags the commit `v1.2.0` and pushes the tag with your Mac's own git access. A version that's already tagged is left alone, so merges that don't bump the version release nothing.
3. `kiln ship wait-npm`: the tag starts your GitHub Actions release. Kiln waits until npm serves the new version, so a green run means it's out.

npm publishes from GitHub Actions, so no npm token is kept on your Mac, and the package keeps npm's provenance badge. To release, bump the version (`npm version 1.2.0 --no-git-tag-version`), rename `## Unreleased` in the changelog, and merge.

Builds can call `kiln` themselves: Kiln puts the Kiln that's running the build first on the PATH.

## How builds run

- **A separate copy of your repo:** each run checks out the branch into Kiln's own copy, `~/.kiln/workspaces`, so a build never touches the folder you're working in.
- **Pushed work only:** it builds what's on `origin`. To build your folder as it is, uncommitted changes and all, use `kiln run PIPELINE --here`.
- **One build at a time.** Others wait in the queue.
- **Watching branches:** Kiln looks at the remote's branches every minute and builds each workflow whose branches moved. A branch seen for the first time is only remembered, so adding a project or a workflow doesn't start a build.
- **Awake:** the Mac stays awake while a build runs.
- **Tidy:** Kiln keeps the logs and files of each project's latest 20 finished runs and deletes older ones, so it doesn't fill your disk. Change the number with `"keepRuns"` in `~/.kiln/settings.json`. Check my Mac shows how much space Kiln uses.

## What reached the stores

For every iOS and Android run, Kiln shows the exact numbers that went to the stores:
- On the run page, under **Sent to the stores**: the version and build number (or version code), the store's previous newest, and when it was sent.
- Below that, **what to check** in App Store Connect or Play Console, with those numbers filled in.
- Warnings when something doesn't add up:
  - the build was made but never reached the store;
  - the upload was skipped;
  - the store got a different number from the one after `+` in `pubspec.yaml`;
  - iOS and Android got different numbers from the same commit.
- On the project page, **In the stores**: the newest build Kiln knows each store has. **Check now** asks App Store Connect and Google Play directly.
- `kiln status` shows the same in short.

The lanes Kiln writes report this themselves. A Fastfile of your own can too: append one JSON line per stage to the file named by `$KILN_REPORT`.

```ruby
def kiln_report(fields)
  path = ENV['KILN_REPORT'].to_s
  return if path.empty?
  File.open(path, 'a') { |f| f.puts(fields.compact.merge(at: Time.now.utc.iso8601).to_json) }
end

# after the archive:
kiln_report(stage: 'built', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58, previous: 57)
# after the upload:
kiln_report(stage: 'sent', platform: 'ios', store: 'testflight', version: '1.1.34', build: 58)
```

| Field | Values |
| --- | --- |
| `stage` | `built`, `sent` or `skipped` |
| `platform` | `ios`, `android` or `macos` |
| `store` | `testflight`, `app-store` or `play` |
| `track` | Play only: `internal`, `alpha`, `beta` or `production` |
| `version`, `build`, `previous` | The version name, the number sent, and the store's newest before it |

For a Flutter app, Kiln reads the version from `pubspec.yaml` when a report leaves it out. A lane that writes no report but prints Kiln's own success line, such as `Build 58 sent to TestFlight.`, still counts as sent.

Kiln's Flutter lanes send the build number after `+` in `pubspec.yaml` to both stores. They stop with a clear error if a store already has that number or a higher one.

## Lend or borrow a Mac

Only a Mac can build iPhone apps. If you use Linux, you can pair with a Mac that belongs to someone you trust. **This version only makes the connection.** Sending builds to the Mac comes in a later one.

1. On the Mac, turn on Remote Login for your user only (System Settings → General → Sharing).
2. Open **Lend this Mac** in Kiln, type their name and send them the code, privately. It works once and runs out in an hour.
3. On the other computer, open **Borrow a Mac**, paste the code and check it's really their Mac.

Both computers need to be on the same network, or the same Tailscale. If Kiln guesses the Mac's address wrong, make the code with `kiln lend invite --name Daniel --address HOST`.

The borrower gets a key that can only start one Kiln command on the Mac. It can't open a terminal, copy files or forward ports. Kiln adds it to `~/.ssh/authorized_keys`, marked `kiln-lend:`, and takes it out when you remove them. The borrower's computer checks the Mac's own SSH key each time, so another computer can't answer in its place. Whoever controls a Mac could change what it builds, so only borrow from someone you trust.

## Connected apps

Other apps on your Mac, such as Vox, can follow your builds, start a workflow and cancel a run. Open **Connected apps** in Kiln's sidebar, type the app's name and press **Connect**. Kiln shows a token once; paste it into the app. Remove the app to take its access away.

An app can't read logs, files, secrets, commit messages or your project folders, and it can't connect more apps.

The app sends its token as `Authorization: Bearer kiln_app_…` to `http://127.0.0.1:4400` (or the port in `~/.kiln/settings.json`):

| Request | What it does |
|---|---|
| `GET /api/v1/state` | Projects, their workflows and their last 10 runs |
| `GET /api/v1/events` | A live stream of [server-sent events](https://developer.mozilla.org/docs/Web/API/Server-sent_events), below |
| `POST /api/v1/projects/ID/runs` | Start a workflow. Body: `{"pipeline": "ios-beta", "branch": "beta"}`; the branch is optional |
| `GET /api/v1/runs/ID` | One run |
| `POST /api/v1/runs/ID/cancel` | Cancel a run |

Each event is named `kiln.run.queued`, `kiln.run.started` or `kiln.run.finished`, and its data is JSON:

```json
{
  "v": 1,
  "type": "kiln.run.finished",
  "at": "2026-12-16T10:05:31.000Z",
  "run": {
    "id": 12,
    "status": "failed",
    "trigger": "watch",
    "project": { "id": 3, "name": "Soma" },
    "pipeline": { "id": "ios-beta", "title": "iOS beta (TestFlight)" },
    "branch": "beta",
    "commit": "0123456",
    "failedStep": "Build and send to TestFlight",
    "message": "Step \"Build and send to TestFlight\" failed (exit code 1).",
    "queuedAt": "2026-12-16T10:00:00.000Z",
    "startedAt": "2026-12-16T10:01:00.000Z",
    "finishedAt": "2026-12-16T10:05:30.000Z",
    "seconds": 270,
    "url": "http://127.0.0.1:4400/#/run/12"
  }
}
```

- `status` is `queued`, `running`, `passed`, `failed` or `cancelled`.
- `trigger` is `manual`, `watch`, `schedule`, `cli` or `app`.
- Fields with no value are left out. `message` is one line of at most 200 characters.
- `v` changes only when a field changes meaning or goes away. New fields can be added in version 1, so ignore ones you don't know.

## Commands

| Command | What it does |
|---|---|
| `kiln` | Start Kiln and open it in your browser |
| `kiln init [--watch BRANCH] [--flavor NAME] [--release-branch main] [--no-release]` | Look at this project and write its `kiln.yml`, production workflows and Fastfile |
| `kiln add [path]` | Add a project |
| `kiln workflow new [NAME] [--on BRANCHES] [--from ID]` | Add a workflow file that builds when those branches move |
| `kiln workflow list` | Each workflow and what starts it |
| `kiln run PIPELINE [--branch B] [--here]` | Run now and print the log |
| `kiln secret set NAME` | Save a secret. Typed hidden, or piped: `kiln secret set ASC_KEY_P8 < AuthKey.p8` |
| `kiln secret list` / `kiln secret rm NAME` | See or remove secrets |
| `kiln ship tag [--version 1.2.0]` | Tag this commit with its version and push the tag, if that version isn't tagged yet |
| `kiln ship wait-npm [--timeout 20]` | Wait until npm serves this package's version |
| `kiln status` | Each project's latest run |
| `kiln doctor` | Check this computer has what builds need, with fixes |
| `kiln lend invite --name NAME` / `list` / `remove NAME` | Let someone you trust pair with this Mac, see who can, or remove them |
| `kiln borrow add CODE` / `list` / `check` / `remove NAME` | Pair with a Mac someone lends you, see or check yours, or stop using one |
| `kiln service install` / `uninstall` | Start Kiln at login (launchd on macOS, systemd on Linux), or stop doing so |
| `kiln service restart` | Restart the background Kiln, after an update |
| `kiln version` | Which version you have, and whether a newer one is out |

## Security

- **Only your own computer can reach it.** Kiln listens on `127.0.0.1` and answers only to `localhost`, which blocks DNS rebinding.
- **A private token** is needed to open the UI. It's stored in a cookie the page can't read, and changes need an extra header that other sites can't send.
- **Connected apps** each get their own token, which reaches only the `/api/v1/` requests above. Kiln stores just its SHA-256, so a token can't be read back out of `~/.kiln`.
- **Secrets** live in the macOS Keychain, or the system keyring on Linux. Without a keyring they go in a file only your user can read. Kiln never shows a saved secret again.
- **Your own commands:** pipelines run shell commands as you. Only add repositories you trust, just as you would with any CI runner.

**If macOS blocks a project folder:** projects in Documents, Desktop or Downloads need your permission before the background Kiln can open them, and again after Homebrew updates node. Kiln shows a card with buttons to open Full Disk Access and to show node in Finder; drag it into the list, switch it on, then press Restart Kiln.

Kiln's data lives in `~/.kiln`. Set `KILN_HOME` to use a different folder.

## Develop

```bash
npm install
npm test          # node --test, no build step
npm start         # run from source
npm run build     # compile to dist/ for publishing
```

## Licence

MIT
