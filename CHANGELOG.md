# Changelog

## 1.0.0 — 2026-12-23

The first stable version: `1.0.0-rc.2`, unchanged, checked against Staq (sign-in and the consent page, deploy, the same deploy again, a project folder, Disconnect, the sign-in IP limit). `npx @wpstaq/cli@1` now resolves.

## 1.0.0-rc.2 — 2026-12-23

- `--staging` deploys to the staging site Staq names for the website (read from the website, `staging_site`), not to `<site>-staging`. That ID can belong to an earlier, deleted staging site or to another website, so the guess could miss the staging site or reach another live website. A website with no staging site is refused before anything is sent.
- A sign-in that Staq refuses to renew shows Staq's reason (account disabled, static websites off, unused too long, signed out everywhere) instead of one generic sentence.
- A deploy that loses its sign-in while `staq login` runs in another terminal no longer deletes the new sign-in: only the sign-in it was using is forgotten.
- The publish workflow installs a fixed npm version (12.2.3) instead of the newest one, in the job that can publish.
- Needs EGM with the start replay that answers a finished release as it is now; with an older EGM, running a deploy again with `--live` uploads its files a second time before going live.

## 1.0.0-rc.1 — 2026-12-22

First version.

- `staq login`, `staq logout`: Staq's sign-in for apps (OAuth, PKCE, return to `127.0.0.1`, `iss` required), Build access only; the sign-in kept in a file only you can read, renewed on its own. Each computer is its own connection; signing in again ends that computer's earlier one.
- `staq deploy <folder> --site <id>`: fingerprints the folder, starts a release on the live one, uploads only the files Staq lacks (6 at a time, retried on a dropped connection, 429 or 5xx), finishes, then goes live or stops at ready on a website with its own domain (`--live`, or a yes in a terminal). `--staging`, `--note`, `--json`.
- Refuses a project folder (a `package.json` and no `index.html`) before anything is sent; never follows a link out of the folder.
- Exit codes 0, 1, 2, 3. Node.js 22 or newer; no dependencies.
