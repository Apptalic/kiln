# Kiln

**Build, test and ship your apps from your own Mac, with a web UI.** A free, local alternative to hosted mobile CI.

Kiln runs your pipelines on the computer you already have, so there are no build minutes to pay for. You get the parts of hosted CI that matter day to day:

- **A Run button** for each pipeline, and **live logs** as builds go.
- **Run history** with status, commit, timing, and the built `.ipa` or `.aab` to download.
- **Builds when a branch moves.** Merge to `beta` and TestFlight and Google Play get a new build.
- **Secrets in the macOS Keychain.** They're handed to a build only while it runs, and hidden in logs.
- **A ✓ or ✗ on your GitHub commits**, if you add a token.

It pairs well with [fastlane](https://fastlane.tools), and `kiln init` sets both up for Flutter apps.

![A project in Kiln: pipelines with Run buttons, and the run history](docs/screenshots/project-light.png)

| A build that passed | A build that failed |
|---|---|
| ![Run page with the live log and the built .ipa to download](docs/screenshots/run-passed.png) | ![Run page saying which step failed and why](docs/screenshots/run-failed.png) |

## Status

Kiln is new (0.1), and is being tried first on a real Flutter app's tests and beta builds.
What to expect:

- **macOS** is the main platform. **Linux** works for everything except iOS builds. **Windows** isn't supported yet.
- **One build at a time.** Kiln is built for one person or a small team sharing a Mac, not a build farm.
- The `kiln.yml` format may still change before 1.0. Changes will be listed in the [changelog](CHANGELOG.md).

> iOS builds need a Mac, because Apple only allows its build tools there. On Linux, Kiln can build Android and anything else that runs in a shell.

## Install

Needs Node 23.6 or newer, and git.

```bash
npm install -g kiln-ci
```

## Quick start

1. Add a `kiln.yml` to your project. Kiln sees a Flutter app and adds a fastlane `Fastfile` too:

   ```bash
   cd ~/code/my-app
   kiln init
   ```

2. Start Kiln. It opens in your browser:

   ```bash
   kiln
   ```

3. Click **Add project** and pick your project folder.
4. Fill in the secrets it asks for under **Secrets**.
5. Press **Run**.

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

## How builds run

- **A separate copy of your repo:** each run checks out the branch into Kiln's own copy, `~/.kiln/workspaces`, so a build never touches the folder you're working in.
- **Pushed work only:** it builds what's on `origin`. To build your folder as it is, uncommitted changes and all, use `kiln run PIPELINE --here`.
- **One build at a time.** Others wait in the queue.
- **Watching branches:** Kiln checks them every minute. A branch seen for the first time is only remembered, so adding a project doesn't start a build.
- **Awake:** the Mac stays awake while a build runs.

## Commands

| Command | What it does |
|---|---|
| `kiln` | Start Kiln and open it in your browser |
| `kiln init [--flutter]` | Add a `kiln.yml` (and a Fastfile for Flutter) |
| `kiln add [path]` | Add a project |
| `kiln run PIPELINE [--branch B] [--here]` | Run now and print the log |
| `kiln secret set NAME` | Save a secret. Typed hidden, or piped: `kiln secret set ASC_KEY_P8 < AuthKey.p8` |
| `kiln secret list` / `kiln secret rm NAME` | See or remove secrets |
| `kiln status` | Each project's latest run |
| `kiln service install` / `uninstall` | Start Kiln at login, or stop doing so |

## Security

- **Only your own Mac can reach it.** Kiln listens on `127.0.0.1` and answers only to `localhost`, which blocks DNS rebinding.
- **A private token** is needed to open the UI. It's stored in a cookie the page can't read, and changes need an extra header that other sites can't send.
- **Secrets** live in the macOS Keychain. Elsewhere they go in a file only your user can read. Kiln never shows a saved secret again.
- **Your own commands:** pipelines run shell commands as you. Only add repositories you trust, just as you would with any CI runner.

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
