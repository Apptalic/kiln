# Security

Kiln runs your build commands with your user's permissions and holds secrets such as
App Store Connect and Google Play keys, so we take reports seriously.

## Reporting a problem

Please report privately through **GitHub → Security → Report a vulnerability** on this
repository, rather than in a public issue. We'll reply within a week.

## How Kiln protects you

- The UI listens on `127.0.0.1` only and answers only to `localhost` host names (blocking DNS rebinding).
- Opening it needs a private token, kept in an `HttpOnly`, `SameSite=Strict` cookie; changes also need an `X-Kiln` header.
- Secrets live in the macOS Keychain (elsewhere, a file only your user can read), are never sent back to the UI, and are hidden in logs.
- Builds run in Kiln's own checkout, not in the folder you work in.
- Someone you lend your Mac to gets an SSH key tied to one Kiln command (`restrict` and a forced command). Invite codes work once, for an hour. Treat a code like a password until it's used.

## What Kiln can't protect against

A pipeline is a list of shell commands. Anyone who can change a repository's `kiln.yml`, or
the scripts it calls, can run commands on your Mac when Kiln builds it. Only add
repositories whose contributors you trust, as with any self-hosted CI runner.
