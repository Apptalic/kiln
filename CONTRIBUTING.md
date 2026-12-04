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

## Security

Please don't open public issues for security problems. See [SECURITY.md](SECURITY.md).
