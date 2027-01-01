# Contributing to Kiln

Thanks for helping. Kiln is small on purpose: one runtime dependency, no
framework in the UI, no build step to run it. Please keep it that way.

## Setup

```bash
git clone https://github.com/Apptalic/kiln.git
cd kiln
npm install
npm test
```

Kiln runs straight from TypeScript on Node 23.6 or newer, so `npm start` runs your changes
with no build. To try it without touching your own Kiln, use a separate data folder:

```bash
KILN_HOME=/tmp/kiln-dev npm start -- --port 4499
```

## Making a change

- **Bugs:** open an issue first if the change is large, so we can agree the approach.
- **Tests first** for anything in `src/`. They use Node's built-in test runner (`node --test`).
- **The UI** (`ui/`) is plain HTML, CSS and JavaScript. Add values to the page as text, never as HTML.
- **Words people see** should be plain: say what happened and what to do next.
- Run `npm test` and `npm run typecheck` before opening a pull request.
- Keychain tests touch your real login Keychain, so they only run when asked: `KILN_TEST_KEYCHAIN=1 npm test`.

## Your contribution

You keep the copyright in what you write. By opening a pull request, you confirm that you wrote it or have the right to contribute it, and you give Apptalic a permanent, worldwide, free license, which can't be taken back, to use, change, share, sell and license your contribution, including as part of Kiln under other terms, and to use any patents of yours that it needs.

Kiln itself is under the [PolyForm Shield License](LICENSE). Forking it to send us a change is always fine.

## Security

Please don't open public issues for security problems. See [SECURITY.md](SECURITY.md).

## Releasing

Kiln releases itself. Kiln's own `.kiln/workflows/npm-release.yml` runs on `main` in Kiln, and GitHub Actions ([`release.yml`](.github/workflows/release.yml)) does the publishing:

1. In a pull request, bump the version in `package.json` (`npm version 0.6.0 --no-git-tag-version`) and rename the changelog's `## Unreleased` heading to `## 0.6.0`.
2. Merge it. Kiln runs the checks, tags `v0.6.0` and pushes the tag, then waits until npm serves the new version.
3. The tag starts `release.yml`, which checks the tag matches `package.json` and the changelog, runs the tests, publishes to npm, waits for npm to serve it, points the Homebrew formula at it, and creates the GitHub release. Re-running it is safe: steps already done are skipped.

Without Kiln, tag by hand after merging: `git tag v0.6.0 && git push origin v0.6.0`.

npm trusts this workflow directly (Trusted Publishing), so no npm token is stored. The Homebrew tap is updated with the `TAP_DEPLOY_KEY` secret, a deploy key with write access to [Apptalic/homebrew-tap](https://github.com/Apptalic/homebrew-tap) only.

By hand, if Actions is down: `npm publish --access public`, wait until `npm view kiln-ci version` shows it, then run `scripts/update-homebrew.sh` with the tap cloned next to this repo.
