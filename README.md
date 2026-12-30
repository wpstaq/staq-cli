# Staq CLI

Deploy a built static website to [Staq](https://wpstaq.com) with one command, from your computer or an AI coding assistant's shell.

```
npm run build
npx @wpstaq/cli@1 login
npx @wpstaq/cli@1 deploy dist --site bobs-plumbing
```

```
✓ dist/: 22 files, 1.4 MB
✓ release 7 started: 4 new files, 18 already on Staq
✓ uploaded 4 files
✓ checks passed
✓ live: release 7 at https://bobsplumbing.com
```

The CLI uploads a folder your build already wrote. It keeps no server running and has no dependencies.

> **Always use the scoped name `@wpstaq/cli`.** The unscoped packages `staq` and `staq-cli` are not Staq's.

## Install

You need Node.js 22 or newer. Run it with `npx` as above, or install the `staq` command:

```
npm install -g @wpstaq/cli@1
staq deploy dist --site bobs-plumbing
```

## Commands

| Command | What it does |
|---|---|
| `staq login` | Opens Staq in your browser once; you approve, and this computer stays signed in. Each computer you sign in on is its own connection in Account › Connected Apps. Add `--no-browser` to print the address instead. |
| `staq logout` | Ends this computer's sign-in on Staq and deletes it here. |
| `staq deploy <folder> --site <id>` | Uploads the folder as a new release of the website and makes it live. |
| `staq pack <folder>` | Puts the project's functions (`api/`) into the built folder, before `staq deploy` ([Functions](#functions)). |
| `staq report-failure --site <id>` | In CI only: tells Staq the run's build failed (Deploy from CI). |

### deploy

| Option | |
|---|---|
| `--site <id>` | The website's ID, as Staq's dashboard shows it. Required. |
| `--staging` | Deploy to the website's staging site (the one Staq shows for it; create it in the dashboard first). |
| `--live` | On a website with its own domain, make the release live without asking. |
| `--without-functions` | Go live although the live website has functions and this folder has none. Not in CI. |
| `--note <text>` | A note on the release, shown in Files › Releases. |
| `--json` | Print one JSON answer and nothing else. |

What a deploy does:

1. Reads the folder. A folder with a `package.json` and no `index.html` is your project, not your build: the CLI stops and names the build folder.
2. Takes a fingerprint (SHA-256) of every file.
3. Starts a release on top of the live one. If someone else made a newer release live meanwhile, Staq refuses, so you never overwrite their work by accident.
4. Uploads only the files Staq doesn't already have, straight to storage, 6 at a time.
5. Finishes. Staq runs its checks (no secrets, no video, limits) and either takes the release or says why not.
6. Goes live, or stops at ready:
   - **A website with no domain of its own, or a staging site:** live.
   - **A website on its own domain:** in a terminal it asks first; in a script, or for an assistant, it stops at ready. Make it live in Files › Releases, or run the same command with `--live`. Running it again costs nothing: every file is already on Staq.

A link inside the folder that leads outside it is never followed. `.git` folders and `.DS_Store` files are skipped.

### Functions

A function is a small piece of server code Staq runs when a page calls its address: a Stripe checkout, a signed upload link, places left in a class. Write it in `api/` at the top of the project, one file per address:

```js
// api/checkout.js  →  https://your-website.com/api/checkout
import Stripe from "stripe";

export async function POST(request) {
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  const session = await stripe.checkout.sessions.create({ /* … */ });
  return Response.json({ url: session.url });
}
```

```
npm run build
npx @wpstaq/cli@1 pack dist
npx @wpstaq/cli@1 deploy dist --site bobs-plumbing
```

```
✓ dist/_functions/: 1 function, 341.2 KB
  /api/checkout  POST  keys: STRIPE_SECRET_KEY
```

- `api/orders/[id].js` answers `/api/orders/12`; the handler gets `{ params: { id: "12" } }` as its second argument.
- Next.js route handlers (`app/api/**/route.ts`) are packed too. With a static export, keep handlers that answer GET in the plain `api/` folder: Next.js stops the build on them.
- The keys (`process.env.NAME`) are saved in Staq › Files › Functions, never in the project.
- A plain HTML website keeps its pages in a folder of their own, such as `site/`, with `api/` next to it: `staq pack site`.
- `pack` runs none of your code. It installs esbuild once, one fixed version checked against its hash, with install scripts off, into your cache folder.

Functions need your Staq account to have them. The Staq guide's `functions` topic has the rules and limits.

### Exit codes

| Code | Meaning |
|---|---|
| 0 | Done: live, or ready as asked |
| 1 | Refused: a check, a conflict, a limit, or no answer from Staq |
| 2 | Wrong usage |
| 3 | Not signed in, or the sign-in ended (run `staq login`) |

In CI, a first deploy that waits for confirmation and a run outrun by a newer one also exit 0, and `report-failure` exits 1 (Deploy from CI).

With `--json`, a refusal is `{"ok": false, "error", "code", "guide"}`; `guide` names the topic of Staq's guide that explains it.

## Sign-in

`staq login` uses Staq's sign-in for apps (OAuth with PKCE). Your browser returns to the CLI on `127.0.0.1`, so it must run on the same computer. The CLI asks only for **Build** access: deploys. It can't delete websites, read form entries or touch billing.

Each computer has its own sign-in, listed in Account › Connected Apps; signing in again on the same computer replaces its earlier one. The sign-in is kept in `~/.config/staq/credentials.json` (`%APPDATA%\staq\` on Windows), readable only by you. It renews itself and ends after 30 days unused. It also ends when you disconnect it in **Account › Connected Apps**, or when you sign out everywhere.

Don't copy that file to another computer or into CI. Both copies would renew the same sign-in, and Staq then ends it for both. CI signs in its own way, with Staq's Git deploys.

## Deploy from CI

With Staq's deploys from Git, your CI builds the website and a deploy job uploads the finished folder with this CLI. Staq picks where it goes from the branch: the live branch to the live website, the staging branch to its staging site, anything else nowhere. Get the workflow file from Staq › Files › Deploy from Git; it runs:

```
npx @wpstaq/cli@1 deploy <folder> --site <id>
npx @wpstaq/cli@1 report-failure --site <id>     # when the build failed
```

**Sign-in.** The CI never uses a person's sign-in:

1. `STAQ_DEPLOY_TOKEN`, a site deploy token from Staq › Files › Deploy from Git (Bitbucket, GitLab, GitHub Enterprise Server, any other CI). Expose it to the deploy step only.
2. Else, on GitHub.com, GitHub's signed run identity: give the deploy job `permissions: id-token: write`. There is no secret to store.

The sign-in lasts an hour; the CLI signs in again when it ends. If the repository is unlinked, or the token revoked, it stops with exit 3.

**In CI:**

- `--site` names the live website or its staging site; `--staging` and `--live` are refused (exit 2): the branch decides.
- A first deploy from a GitHub repository to a website with a domain of its own stops at ready, with a notice: a person confirms it in Staq's Releases. Exit 0.
- A run that a newer run of the same branch already outran doesn't go live: a notice, exit 0 (`"state": "superseded"` with `--json`).
- `report-failure` exits 1 after it reported, so the deploy job shows the failed build.
- On GitHub, the run's summary shows the release, its address, the branch and the commit, and warnings show as annotations.
- The CLI warns when the folder holds `_redirects`, `_headers`, `netlify.toml` or `vercel.json`: Staq doesn't read them. Set redirects and headers in Staq.

**The run's details** (branch, commit, run number and link) come from the CI's own variables on GitHub, Bitbucket and GitLab. On any other CI, set them:

| Variable | |
|---|---|
| `STAQ_BRANCH` | The branch this run built. Required with a deploy token |
| `STAQ_COMMIT` | The commit |
| `STAQ_RUN_NUMBER` | The CI's build number. Staq uses it to stop an older run going live after a newer one; without it, run one deploy at a time per branch |
| `STAQ_RUN_URL` | The run's `https://` address, shown in Staq's deploy history |

They also win over the CI's own variables when set.

## AI assistants

Claude Code, Cursor and other assistants that can run commands can deploy with the CLI instead of uploading file by file. The person runs `staq login` once. Assistants should always add `--json`: one answer to read, and never a question that waits for input. On a website with its own domain the deploy stops at ready (`"state": "ready"`); the assistant passes `--live` only after the person agreed.

## Proxies

Node's built-in `fetch` ignores `HTTPS_PROXY` unless you set `NODE_USE_ENV_PROXY=1`.

## Security

- No dependencies: only Node.js's own modules run. `staq pack` alone installs one tool, esbuild, at a fixed version checked against its hash, with install scripts off. In the CI files Staq writes, that is the build job, which has no access to Staq.
- Published from this repository's GitHub Actions workflow with npm provenance. npm shows the commit and workflow that built each version from 1.0.0-rc.1 on (`0.0.0` is an empty placeholder that holds the name).
- Pin the major version (`@wpstaq/cli@1`) in scripts.

Report a security problem privately to Staq support, not in an issue.

## License

MIT
