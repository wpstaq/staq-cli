# Changelog

## 1.2.0 — 2026-12-30

- **`staq pack <folder>`:** puts a project's functions (server code that Staq runs at `/api/…`) into the built folder, before `staq deploy`. It finds `api/**` and Next.js route handlers (`app/api/**/route.ts`, also under `src/`), joins each with the packages it uses, and writes `<folder>/_functions/`, with an `index.json` that names each one's address, methods and keys. Code several functions share is written once.
  - A file is a function when it exports `GET`, `POST` or another method. Helpers, tests and names that start with `_` are left out; a file with one `export default` handler is named with what to change.
  - Next.js handlers get a `NextRequest`, so `request.nextUrl` and `request.cookies` work. `next/headers`, `next/cache`, `next/navigation` and `after()` are refused with the file's name, as is `pages/api/`.
  - Refused with the reason: packages that need a program of their own (sharp, Prisma, bcrypt, Puppeteer and others), code that reads files while it runs, functions inside the folder being deployed (everyone could read them), two files for one address, and more than 50 functions or 10 MB. Packages that open a connection of their own (nodemailer, pg and others) get a warning.
  - The CLI still has no packages of its own. `pack` installs esbuild 0.28.2 the first time it finds a function, from a lock file with every package's hash and with install scripts off, and keeps it in the user's cache folder. `login`, `logout`, `deploy` and `report-failure` never install anything.
- **`staq deploy --without-functions`:** Staq refuses a release with no functions when the live one has some (`functions_missing`), because it usually means `staq pack` was forgotten. This option makes it live anyway. Refused in CI. Without the option, a deploy sends the same calls and the same `Idempotency-Key` as 1.1.0.

## 1.1.0 — 2026-12-24

Deploys from CI (Staq's deploys from Git), as in 1.1.0-rc.1 and 1.1.0-rc.2 below, on npm's `latest` tag. `npx @wpstaq/cli@1`, which the CI files Staq writes call, now runs it. Nothing changes since 1.1.0-rc.2. On a laptop, every command behaves as in 1.0.0.

## 1.1.0-rc.2 — 2026-12-23

- **A busy website is waited out in CI.** When Staq answers a release start or finish with `site_busy` (another change to the website held it, so nothing ran), the run waits 5 seconds and tries again, up to 6 times, instead of failing the job. Staq records no refusal for `site_busy`, so before this a push that arrived during a dashboard upload failed its CI job with nothing in Staq's deploy history. Both calls are safe to repeat: the start carries its `Idempotency-Key`, and a finish of a release already live answers it as it is.
- **Screen names:** messages and the README say "Staq › Files › Deploy from Git", where the dashboard has it (was "Staq › Deploy from Git").

## 1.1.0-rc.1 — 2026-12-23

Deploys from CI (Staq's deploys from Git). On a laptop nothing changes: with none of the variables below set, every command makes the same calls, with the same `Idempotency-Key`, prompts, output and exit codes as 1.0.0.

- **CI sign-in, in this order:** `STAQ_DEPLOY_TOKEN` (a site deploy token, `staq_sdt_…`) when it is set; else GitHub's run identity when the job has `permissions: id-token: write`, asked for with Staq's API origin as its audience (`https://api.wpstaq.com`); else the laptop's sign-in, as before. A GitHub Actions job with neither stops with "Add `permissions: id-token: write` to the deploy job", and a Bitbucket or GitLab job without a token stops naming `STAQ_DEPLOY_TOKEN` (both exit 3). The CI never reads or changes the laptop's credentials file.
- **The CI session:** calls go to `STAQ_API_URL` + `/api/v2/ci/static-first/` (https only; plain http only to this computer). A 401 signs in again once, with a new run identity or the same token. `ci_disconnected` (repository unlinked, token revoked, website deleted) stops at once with Staq's text and exit 3.
- **Staq picks the website from the branch.** Every call uses the website the sign-in names (the live website or its staging site). `--site` names either; `--staging` and `--live` are usage errors in CI (exit 2). No `base_release` is sent: the push decides.
- **The `Idempotency-Key` in CI** is `ci-` + the SHA-256 of the run ID, its attempt, the website, the commit, the note and every file's path, fingerprint, size and type. A retried step with the same build gets Staq's first answer; another build sends another key. The default note, "Deployed from <branch> with the Staq CLI", is cut to the 200 characters Staq takes.
- **Results:** a first deploy from a GitHub repository to a website with a domain of its own stops at ready (`ready_reason: first_deploy`): a notice, a step-summary line and exit 0. `run_superseded` (a newer run went live first) exits 0 with a notice, and `--json` says `state: superseded`. A finish that gets no answer, a 5xx or `site_busy` reads the release before it fails, since the first finish may have gone live. A limit (`ci_rate_limited`, 429) is reported with its wait (`retry_after` in `--json`), not waited out.
- **Run details** for Staq's deploy history and run order: GitHub from its variables and the event file (the pushed commit's message and author; a manual run has none); Bitbucket from `BITBUCKET_BRANCH`, `BITBUCKET_COMMIT`, `BITBUCKET_BUILD_NUMBER` and the pipeline's address; GitLab from `CI_COMMIT_BRANCH`, `CI_COMMIT_SHA`, `CI_PIPELINE_IID`, `CI_PIPELINE_URL`, the commit title and author. On any other CI, `STAQ_BRANCH` (required with a token), `STAQ_COMMIT`, `STAQ_RUN_NUMBER` and `STAQ_RUN_URL`; they also win on the CIs above when set. A token sign-in with no branch from any source stops before Staq is called (exit 2). A token run that built a tag (GitHub `refs/tags/…`, `BITBUCKET_TAG`, `CI_COMMIT_TAG`) stops the same way, saying deploys run from a branch, not a tag. The run's workflow names the repository (Bitbucket's repository UUID, GitLab's project ID, GitHub's workflow file), so a website moved to another repository isn't held back by the old one's run numbers.
- **`staq report-failure --site <id>`:** in the deploy job when the build failed. Signs in the same way and tells Staq, which records it and emails on the first failure. It exits 1 after a successful report, so the deploy job shows the failed build too.
- **Output in CI:** the deploy token's expiry warning, and a warning when the folder holds `_redirects`, `_headers`, `netlify.toml` or `vercel.json` (Staq reads none of them), as `::warning::` on GitHub and `!` lines elsewhere. On GitHub, a block in the step summary with the release, its address, the branch and the commit.
- No token, run identity or CI session is printed or put in `--json`.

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
