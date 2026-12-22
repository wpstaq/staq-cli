# Changelog

## 1.0.0-rc.1 — 2026-12-22

First version.

- `staq login`, `staq logout`: Staq's sign-in for apps (OAuth, PKCE, return to `127.0.0.1`, `iss` required), Build access only; the sign-in kept in a file only you can read, renewed on its own. Each computer is its own connection; signing in again ends that computer's earlier one.
- `staq deploy <folder> --site <id>`: fingerprints the folder, starts a release on the live one, uploads only the files Staq lacks (6 at a time, retried on a dropped connection, 429 or 5xx), finishes, then goes live or stops at ready on a website with its own domain (`--live`, or a yes in a terminal). `--staging`, `--note`, `--json`.
- Refuses a project folder (a `package.json` and no `index.html`) before anything is sent; never follows a link out of the folder.
- Exit codes 0, 1, 2, 3. Node.js 22 or newer; no dependencies.
