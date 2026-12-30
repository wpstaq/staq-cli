// @ts-check
// Deploys from CI (Staq's deploys from Git). A CI run signs in at Staq's CI
// door, never with a person's sign-in: with a site deploy token
// (STAQ_DEPLOY_TOKEN) when one is set, else with GitHub's signed run
// identity. The answer is a CI session for one website and one branch, and
// Staq, not the workflow, picks the website: the live branch deploys to the
// live website, the staging branch to its staging site.
//
// A laptop sets none of STAQ_DEPLOY_TOKEN, ACTIONS_ID_TOKEN_REQUEST_URL,
// GITHUB_ACTIONS, BITBUCKET_BUILD_NUMBER or GITLAB_CI, so ciMode() answers
// null there and nothing in this file runs. The laptop's credentials file
// is never read or changed here.
//
// No token, run identity or CI session is ever printed or put in --json.
// They are sent only to STAQ_API_URL (https), and the run identity request
// token only to GitHub's own address for it.

import { createHash } from "node:crypto";
import { appendFile, readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { refusal, segment } from "./api.js";
import { EXIT, apiUrl, userAgent } from "./config.js";
import { SITE_ID, checkFolder, checkLimits, displayFolder, uploadAll } from "./deploy.js";
import { StaqError, usage } from "./errors.js";
import { fingerprint, listFiles } from "./folder.js";
import { count, size } from "./output.js";

const TOKEN_PREFIX = "staq_sdt_";
const TIMEOUT_MS = 120 * 1000;
const IDENTITY_TIMEOUT_MS = 30 * 1000;
/** Answers worth trying again: no answer, or a 502/503/504. */
const RETRY_STATUSES = [0, 502, 503, 504];
const RETRIES = 2;
/**
 * 409 site_busy: another change to the website held its lock, so Staq ran
 * nothing. The start and the finish wait and try again this many times,
 * BUSY_WAIT_MS apart; Staq records no refusal for it, counting on this.
 */
const BUSY_RETRIES = 6;
const BUSY_WAIT_MS = 5 * 1000;
/** Files other hosts read and Staq doesn't: warned about, then uploaded as ordinary files. */
const OTHER_HOSTS_FILES = ["_redirects", "_headers", "netlify.toml", "vercel.json"];

const NO_ID_TOKEN = "This GitHub Actions job can't prove its run to Staq. Add `permissions: id-token: write` to the deploy job. On GitHub Enterprise Server, set STAQ_DEPLOY_TOKEN instead.";

/**
 * @typedef {{kind: "token"|"github", token: string|null}} Mode
 * @typedef {{provider: string, branch: string|null, commit: string|null, id: string|null, number: number|null, attempt: number|null, workflow: string|null, url: string|null, message: string|null, author: string|null}} Run
 * @typedef {{session: string, site: string, live_site: string|null, environment: string, address: string|null, branch: string, repository: string|null, warning: string|null}} Session
 */

/** The CI session in use, after sign-in: {mode, run, site, session}. */
let current = null;

/**
 * How this run signs in: a site deploy token when STAQ_DEPLOY_TOKEN is set,
 * else GitHub's run identity when the job may ask for one, else null (a
 * laptop: the credentials file, as always). A GitHub, Bitbucket or GitLab
 * job that can do neither stops here.
 *
 * @returns {Mode|null}
 */
export function ciMode() {
  const token = env("STAQ_DEPLOY_TOKEN");
  if (token !== null) {
    if (!token.startsWith(TOKEN_PREFIX)) {
      throw usage("STAQ_DEPLOY_TOKEN isn't a Staq site deploy token (those start with " + TOKEN_PREFIX + "). Make one in Staq › Files › Deploy from Git.");
    }
    return { kind: "token", token };
  }
  if (env("ACTIONS_ID_TOKEN_REQUEST_URL") !== null) {
    return { kind: "github", token: null };
  }
  if (env("GITHUB_ACTIONS") === "true") {
    throw new StaqError(NO_ID_TOKEN, { exit: EXIT.SIGNED_OUT, code: "ci_sign_in_required", guide: "git#setup" });
  }
  if (env("BITBUCKET_BUILD_NUMBER") !== null || env("GITLAB_CI") === "true") {
    throw new StaqError("This CI job has no site deploy token. Set STAQ_DEPLOY_TOKEN in the deploy job: make a token in Staq › Files › Deploy from Git.", { exit: EXIT.SIGNED_OUT, code: "ci_sign_in_required", guide: "git#tokens" });
  }
  return null;
}

// ---------------------------------------------------------------------------
// staq deploy, in CI
// ---------------------------------------------------------------------------

/**
 * `staq deploy <folder> --site <id>` in CI: sign in at the CI door, upload
 * to the website the session names, finish with then_live=auto. Staq's CI
 * rules decide: live, ready (the first deploy from a GitHub repository to a
 * website with a domain of its own), or superseded by a newer run. All
 * three exit 0.
 *
 * @param {Mode} mode
 * @param {{folder: string, site: string, staging: boolean, live: boolean, withoutFunctions: boolean, note: string|null}} options
 * @param {ReturnType<import("./output.js").createOutput>} out
 */
export async function deployFromCi(mode, options, out) {
  if (options.withoutFunctions) {
    throw new StaqError("--without-functions isn't for CI: left in the file, it would let every later deploy remove the website's functions. Add staq pack to the build, or make the release live in Staq › Files › Releases.", { exit: EXIT.USAGE, code: "usage", guide: "functions#missing" });
  }
  if (options.staging || options.live) {
    throw new StaqError("In CI, Staq picks the website from the branch: the live branch deploys to the live website, the staging branch to its staging site (the branch map in Staq › Files › Deploy from Git). Remove " + (options.staging ? "--staging" : "--live") + ".", { exit: EXIT.USAGE, code: "usage", guide: "git#branches" });
  }
  checkSiteId(options.site);
  ciBase();
  const root = resolve(options.folder);
  const info = await stat(root).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw usage(options.folder + " is not a folder. Deploy the build's output folder: staq deploy dist --site " + options.site);
  }
  await checkFolder(root, options);

  // Signed in before the folder is read, so a refused sign-in costs nothing.
  const session = await signInFirst(mode, options.site, out);
  const site = session.site;

  const context = await call("GET", "sites/" + segment(site) + "/context", { retry: true });
  const address = session.address ?? (typeof context.address === "string" ? context.address : null);

  const { files, skippedLinks } = await listFiles(root);
  for (const link of skippedLinks) {
    out.warn(link + " is a link that leads outside the folder (or loops): not sent.");
  }
  for (const name of OTHER_HOSTS_FILES) {
    if (files.some(file => file.path === name)) {
      warning(out, name + " is in the folder. Staq doesn't read it: set redirects and headers in Staq instead. It is uploaded as an ordinary file.");
    }
  }
  checkLimits(files, context.limits);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  out.ok(displayFolder(options.folder) + ": " + count(files.length, "file") + ", " + size(total));

  const fingerprinted = await fingerprint(files, (done, all) => out.progress("Fingerprinting " + done + "/" + all));
  out.endProgress();

  // Staq takes a note of at most 200 characters, and a branch name can be longer.
  const note = options.note ?? ("Deployed from " + session.branch + " with the Staq CLI").slice(0, 200);
  const list = fingerprinted.map(file => ({ path: file.path, hash: file.hash, size: file.size, ...(file.type ? { type: file.type } : {}) }));
  const run = current.run;
  const base = {
    ok: true,
    site,
    live_site: session.live_site,
    environment: session.environment,
    branch: session.branch,
    commit: run.commit,
    ...(session.warning ? { warning: session.warning } : {})
  };

  let number = null;
  let answer;
  let uploaded = 0;
  try {
    // No base_release: in CI the push decides. A Restore or Deploy anyway is
    // what the next push is meant to replace.
    const started = await call("POST", "sites/" + segment(site) + "/releases", {
      body: { files: list, then_live: "auto", note },
      headers: { "Idempotency-Key": idempotencyKey(run, site, note, list) },
      retry: true,
      busy: true
    });
    number = started.number;
    const uploads = Array.isArray(started.uploads) ? started.uploads : [];
    uploaded = uploads.length;
    out.ok("release " + number + " started: " + count(uploads.length, "new file") + ", " + (new Set(list.map(f => f.hash)).size - uploads.length) + " already on Staq");
    answer = started;
    if (started.status === "uploading") {
      await uploadAll(uploads, fingerprinted, out);
      out.ok("uploaded " + count(uploads.length, "file"));
      answer = await finish(site, number);
    }
  } catch (error) {
    if (error instanceof StaqError && error.code === "run_superseded") {
      const release = number ?? (Number.isInteger(error.extra.ready_release) ? Number(error.extra.ready_release) : null);
      notice(out, error.message);
      await summary(session, [
        "**" + (release !== null ? "Release " + release + " didn't go live." : "Nothing went live.") + "** " + markdown(error.message)
      ]);
      return { ...base, release, state: "superseded", message: error.message, uploaded, files: list.length, address };
    }
    throw error;
  }
  out.ok("checks passed");

  const result = { ...base, release: number, state: "ready", uploaded, files: list.length, address };
  if (answer.live_release === number) {
    result.state = "live";
    out.ok("live: release " + number + (address ? " at " + address : ""));
    await summary(session, ["**Release " + number + " is live.**"]);
    return result;
  }

  // Ready, not live: Staq says why (ready_reason). A CI run never asks and
  // never goes live itself: a person confirms in Releases.
  const reason = typeof answer.ready_reason === "string" ? answer.ready_reason : null;
  result.ready_reason = reason;
  const text = reason === "first_deploy"
    ? "Release " + number + " is ready. Make it live in Releases to confirm the first deploy" + (session.repository ? " from " + session.repository : "") + " to " + site + "."
    : "Release " + number + " is ready, not live" + (reason ? " (" + reason + ")" : "") + ". Make it live in Releases in Staq's dashboard.";
  notice(out, text);
  await summary(session, ["**" + markdown(text) + "**"]);
  return result;
}

/**
 * Finishes the release with then_live=auto. A finish that got no answer, a
 * 5xx or site_busy may still have gone live (the first call can finish
 * after the CLI stopped waiting), so the release is read before failing.
 */
async function finish(site, number) {
  const path = "sites/" + segment(site) + "/releases/" + number;
  try {
    return await call("POST", path + "/finish", { body: { then_live: "auto" }, retry: true, busy: true });
  } catch (error) {
    if (!(error instanceof StaqError) || !(error.status === 0 || (error.status !== null && error.status >= 500) || error.code === "site_busy")) {
      throw error;
    }
    const now = await call("GET", path, { retry: true }).catch(() => null);
    if (now !== null && now.live === true) {
      return { live_release: number };
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// staq report-failure
// ---------------------------------------------------------------------------

/**
 * `staq report-failure --site <id>`: the run's build job failed. Signs in as
 * deploy does and tells Staq (POST sites/{site}/failures, no body), which
 * writes a failed deploy record and emails on a change of state. The live
 * website doesn't change. The caller exits 1 after a successful report, so
 * the deploy job shows the failed build too.
 *
 * @param {{site: string}} options
 * @param {ReturnType<import("./output.js").createOutput>} out
 */
export async function reportFailure(options, out) {
  const mode = ciMode();
  if (mode === null) {
    throw usage("report-failure tells Staq that a CI run's build failed. It runs in the CI deploy job, signed in with GitHub's run identity or STAQ_DEPLOY_TOKEN.");
  }
  checkSiteId(options.site);
  ciBase();
  const session = await signInFirst(mode, options.site, out);
  const answer = await call("POST", "sites/" + segment(session.site) + "/failures", { retry: true });
  const run = current.run;
  const repeated = answer.repeated === true;
  out.fail("the build of " + session.branch + " failed. " + (repeated ? "Staq already had this report." : "Reported to Staq.") + " The website didn't change; the build's errors are in this CI run's log.");
  await summary(session, ["**The build of `" + code(session.branch) + "` failed.** Reported to Staq; " + session.site + " didn't change. The build's errors are in this run's log."]);
  return {
    ok: true,
    reported: true,
    repeated,
    site: session.site,
    live_site: session.live_site,
    environment: session.environment,
    branch: session.branch,
    commit: run.commit,
    record: answer.record ?? null,
    ...(session.warning ? { warning: session.warning } : {})
  };
}

// ---------------------------------------------------------------------------
// Sign-in and calls
// ---------------------------------------------------------------------------

/**
 * Reads the run, signs in and keeps the session for call(). Prints the
 * target and the token expiry warning. A token sign-in with no branch from
 * any source stops before Staq is called.
 *
 * @param {Mode} mode
 * @param {string} site
 * @param {ReturnType<import("./output.js").createOutput>} out
 * @returns {Promise<Session>}
 */
async function signInFirst(mode, site, out) {
  const run = await runDetails();
  if (mode.kind === "token" && run.branch === null && taggedRun()) {
    throw new StaqError("This run built a tag. Deploys run from a branch, not a tag: run the deploy job on pushes to the live and staging branches only.", { exit: EXIT.USAGE, code: "ci_branch_required", guide: "git#branches" });
  }
  if (mode.kind === "token" && run.branch === null) {
    throw new StaqError("This CI doesn't say which branch the run built, and a deploy token sign-in must. Set STAQ_BRANCH to it in the deploy job.", { exit: EXIT.USAGE, code: "ci_branch_required", guide: "git#tokens" });
  }
  const session = await signIn(mode, run, site.toLowerCase());
  current = { mode, run, asked: site.toLowerCase(), session };
  out.ok("signed in " + (mode.kind === "github" ? "with GitHub's run identity" + (session.repository ? " (" + session.repository + ")" : "") : "with a site deploy token") + ": " + session.branch + " deploys to " + session.site + (session.environment === "staging" ? " (staging)" : ""));
  if (session.warning) {
    warning(out, session.warning);
  }
  return session;
}

/**
 * One sign-in at POST <api>/api/v2/ci/static-first/session. Sends only what
 * Staq reads: site; with a token, branch and the run's details; on GitHub,
 * the commit message and author (the rest comes from the signed identity).
 *
 * @param {Mode} mode
 * @param {Run} run
 * @param {string} site
 * @returns {Promise<Session>}
 */
async function signIn(mode, run, site) {
  const bearer = mode.kind === "token" ? String(mode.token) : await githubIdentity();
  /** @type {Record<string, unknown>} */
  const body = { site };
  if (mode.kind === "token") {
    body.branch = run.branch;
    body.run = pick({ id: run.id, number: run.number, attempt: run.attempt, workflow: run.workflow, commit: run.commit, url: run.url, message: run.message, author: run.author });
  } else {
    body.run = pick({ message: run.message, author: run.author });
  }
  let answer = await send("POST", "session", bearer, { body });
  for (let attempt = 0; RETRY_STATUSES.includes(answer.status) && attempt < RETRIES; attempt++) {
    await sleep(1000 * 2 ** attempt);
    answer = await send("POST", "session", mode.kind === "token" ? bearer : await githubIdentity(), { body });
  }
  if (answer.status === 200 && typeof answer.data.session === "string" && typeof answer.data.site === "string") {
    const data = answer.data;
    return {
      session: data.session,
      site: data.site,
      live_site: typeof data.live_site === "string" ? data.live_site : null,
      environment: data.environment === "staging" ? "staging" : "live",
      address: typeof data.address === "string" ? data.address : null,
      branch: typeof data.branch === "string" ? data.branch : String(run.branch ?? ""),
      repository: typeof data.repository === "string" ? data.repository : null,
      warning: typeof data.warning === "string" && data.warning.trim() !== "" ? data.warning.trim() : null
    };
  }
  if (answer.status === 200) {
    throw new StaqError("Staq's CI sign-in answered without a session. Run the job again.", { code: "unexpected_answer" });
  }
  const error = withRetryAfter(refusal(answer.status, answer.data), answer.retryAfter);
  if (answer.status === 401) {
    error.exit = EXIT.SIGNED_OUT;
  }
  throw error;
}

/**
 * A call with the CI session, to <api>/api/v2/ci/static-first/<path>. A 401
 * signs in again once (the session ended, or its secret rotated out);
 * ci_disconnected stops at once with exit 3: the repository was unlinked,
 * the token revoked or the website deleted.
 *
 * @param {string} method
 * @param {string} path
 * @param {{body?: unknown, headers?: Record<string, string>, retry?: boolean, busy?: boolean}} [options]
 */
async function call(method, path, options = {}) {
  let renewed = false;
  let busy = 0;
  for (let attempt = 0; ; attempt++) {
    const answer = await send(method, path, current.session.session, options);
    if (answer.status === 401) {
      if (answer.data.code === "ci_disconnected") {
        throw disconnected(answer.data);
      }
      if (!renewed) {
        renewed = true;
        await renew();
        attempt--;
        continue;
      }
      const error = refusal(401, answer.data);
      error.exit = EXIT.SIGNED_OUT;
      throw error;
    }
    if (options.retry && RETRY_STATUSES.includes(answer.status) && attempt < RETRIES) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (options.busy && answer.status === 409 && answer.data.code === "site_busy" && busy < BUSY_RETRIES) {
      busy++;
      attempt--;
      await sleep(BUSY_WAIT_MS);
      continue;
    }
    if (answer.status >= 200 && answer.status < 300) {
      return answer.data;
    }
    throw withRetryAfter(refusal(answer.status, answer.data), answer.retryAfter);
  }
}

/** Signs in again with the same run: a new run identity on GitHub, the same token elsewhere. */
async function renew() {
  let session;
  try {
    session = await signIn(current.mode, current.run, current.asked);
  } catch (error) {
    if (error instanceof StaqError && error.code === "ci_disconnected") {
      throw disconnected({ error: error.message, guide: error.guide });
    }
    throw error;
  }
  if (session.site !== current.session.site) {
    throw new StaqError("Staq now sends this run to " + session.site + ", not " + current.session.site + ": the branch map changed while it deployed. Run the job again.", { code: "ci_target_changed", guide: "git#branches" });
  }
  current.session = session;
}

function disconnected(data) {
  const message = typeof data.error === "string" && data.error.trim() !== ""
    ? data.error.trim()
    : "This repository was unlinked from the website in Staq, or its deploy token was revoked. Check Staq › Files › Deploy from Git.";
  return new StaqError(message, { exit: EXIT.SIGNED_OUT, code: "ci_disconnected", guide: typeof data.guide === "string" ? data.guide : "git#disconnected", status: 401 });
}

/**
 * GitHub's signed run identity for Staq: asked from the runner with the
 * audience Staq expects, the API's origin (https://api.wpstaq.com).
 */
async function githubIdentity() {
  const requestUrl = env("ACTIONS_ID_TOKEN_REQUEST_URL");
  const requestToken = env("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  if (requestUrl === null || requestToken === null) {
    throw new StaqError(NO_ID_TOKEN, { exit: EXIT.SIGNED_OUT, code: "ci_sign_in_required", guide: "git#setup" });
  }
  let url;
  try {
    url = new URL(requestUrl);
  } catch {
    throw new StaqError("ACTIONS_ID_TOKEN_REQUEST_URL isn't an address. " + NO_ID_TOKEN, { exit: EXIT.SIGNED_OUT, code: "ci_sign_in_required", guide: "git#setup" });
  }
  url.searchParams.set("audience", audience());
  let last = "no answer";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await sleep(2000);
    }
    try {
      const response = await fetch(url, {
        headers: { Authorization: "bearer " + requestToken, Accept: "application/json", "User-Agent": userAgent() },
        redirect: "error",
        signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS)
      });
      if (response.ok) {
        const data = await response.json().catch(() => null);
        if (data && typeof data.value === "string" && data.value !== "") {
          return data.value;
        }
        last = "an answer without an identity";
      } else {
        last = "status " + response.status;
        if (response.status < 500 && response.status !== 429) {
          break;
        }
      }
    } catch {
      last = "no answer";
    }
  }
  throw new StaqError("GitHub didn't give this run its identity (" + last + "). Run the job again; if it keeps failing, check `permissions: id-token: write` on the deploy job.", { exit: EXIT.SIGNED_OUT, code: "ci_identity_unavailable", guide: "git#workflow" });
}

/** The audience Staq checks in a GitHub run identity: the API's origin. */
function audience() {
  return new URL(apiUrl()).origin;
}

/**
 * <STAQ_API_URL>/api/v2/ci/static-first/. https only (http only to this
 * computer, for testing), so a token never travels in the clear.
 */
function ciBase() {
  let url;
  try {
    url = new URL(apiUrl());
  } catch {
    throw usage("STAQ_API_URL isn't an address: " + apiUrl());
  }
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw usage("STAQ_API_URL must start with https:// in CI, so the deploy token and the CI session never travel in the clear.");
  }
  return apiUrl() + "/api/v2/ci/static-first/";
}

/**
 * One request to the CI door. Answers {status, data, retryAfter}; status 0
 * when Staq didn't answer. Redirects are never followed, so the bearer
 * goes to STAQ_API_URL only.
 *
 * @param {string} method
 * @param {string} path
 * @param {string} bearer
 * @param {{body?: unknown, headers?: Record<string, string>}} options
 */
async function send(method, path, bearer, options) {
  /** @type {Record<string, string>} */
  const headers = {
    Authorization: "Bearer " + bearer,
    Accept: "application/json",
    "User-Agent": userAgent(),
    ...(options.headers || {})
  };
  /** @type {RequestInit} */
  const init = { method, headers, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) };
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(options.body);
  }
  let response;
  try {
    response = await fetch(ciBase() + path, init);
  } catch {
    return { status: 0, data: { error: "Staq did not answer. Run the job again: files already sent are not sent twice.", code: "unreachable" }, retryAfter: null };
  }
  const text = await response.text();
  let data;
  try {
    data = text === "" ? {} : JSON.parse(text);
  } catch {
    data = { error: text.slice(0, 300).trim() || "Staq answered " + response.status + "." };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    data = { data };
  }
  return { status: response.status, data, retryAfter: response.headers.get("retry-after") };
}

/**
 * A 429 (ci_rate_limited, ci_too_many_attempts) is reported, not waited
 * out: its wait can be minutes, longer than a deploy job should hold a
 * runner, and a run that keeps hitting the limit is a loop to fix. The wait
 * goes into --json as retry_after.
 *
 * @param {StaqError} error
 * @param {string|null} retryAfter
 */
function withRetryAfter(error, retryAfter) {
  const seconds = retryAfter !== null && /^\d{1,6}$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : null;
  if (error.status === 429 && seconds !== null) {
    error.extra = { ...error.extra, retry_after: seconds };
  }
  return error;
}

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * The run as the CI describes it, from its own variables: GitHub Actions,
 * Bitbucket Pipelines, GitLab CI. STAQ_BRANCH, STAQ_COMMIT, STAQ_RUN_NUMBER
 * and STAQ_RUN_URL describe a run on any CI, and win when set.
 *
 * `workflow` names the repository (and on GitHub the workflow file): Staq
 * orders runs by number within one workflow and branch, so a website moved
 * to another repository isn't held back by the old one's higher numbers.
 * Bitbucket and GitLab number builds per repository, so the repository
 * alone names it there.
 *
 * @returns {Promise<Run>}
 */
async function runDetails() {
  /** @type {Run} */
  const run = { provider: "other", branch: null, commit: null, id: null, number: null, attempt: null, workflow: null, url: null, message: null, author: null };
  if (env("GITHUB_ACTIONS") === "true") {
    run.provider = "github";
    run.branch = branchOf(env("GITHUB_REF"));
    run.commit = env("GITHUB_SHA");
    run.id = env("GITHUB_RUN_ID");
    run.number = positive(env("GITHUB_RUN_NUMBER"));
    run.attempt = positive(env("GITHUB_RUN_ATTEMPT"));
    const server = httpsOrigin(env("GITHUB_SERVER_URL"));
    const workflowRef = env("GITHUB_WORKFLOW_REF");
    run.workflow = server !== null && workflowRef !== null ? new URL(server).host + "/" + workflowRef : null;
    const repository = env("GITHUB_REPOSITORY");
    run.url = server !== null && repository !== null && run.id !== null && /^\d+$/.test(run.id)
      ? server + "/" + repository + "/actions/runs/" + run.id + "/attempts/" + (run.attempt ?? 1)
      : null;
    const commit = await headCommit(env("GITHUB_EVENT_PATH"));
    run.message = commit.message;
    run.author = commit.author;
  } else if (env("BITBUCKET_BUILD_NUMBER") !== null) {
    run.provider = "bitbucket";
    run.branch = env("BITBUCKET_BRANCH");
    run.commit = env("BITBUCKET_COMMIT");
    run.id = env("BITBUCKET_PIPELINE_UUID");
    run.number = positive(env("BITBUCKET_BUILD_NUMBER"));
    const repoUuid = env("BITBUCKET_REPO_UUID");
    run.workflow = repoUuid !== null ? "bitbucket.org/" + repoUuid : null;
    const workspace = env("BITBUCKET_WORKSPACE");
    const slug = env("BITBUCKET_REPO_SLUG");
    const fullName = env("BITBUCKET_REPO_FULL_NAME") ?? (workspace !== null && slug !== null ? workspace + "/" + slug : null);
    run.url = fullName !== null && /^[\w.-]+\/[\w.-]+$/.test(fullName) && run.number !== null
      ? "https://bitbucket.org/" + fullName + "/pipelines/results/" + run.number
      : null;
  } else if (env("GITLAB_CI") === "true") {
    run.provider = "gitlab";
    run.branch = env("CI_COMMIT_BRANCH");
    run.commit = env("CI_COMMIT_SHA");
    run.id = env("CI_PIPELINE_ID");
    run.number = positive(env("CI_PIPELINE_IID"));
    const project = env("CI_PROJECT_ID");
    run.workflow = project !== null ? (env("CI_SERVER_HOST") ?? "gitlab") + "/project/" + project : null;
    run.url = httpsOrigin(env("CI_PIPELINE_URL")) !== null ? env("CI_PIPELINE_URL") : null;
    run.message = firstLine(env("CI_COMMIT_TITLE"), 200);
    run.author = firstLine((env("CI_COMMIT_AUTHOR") || "").replace(/\s*<[^>]*>\s*$/, ""), 100);
  }
  run.branch = env("STAQ_BRANCH") ?? run.branch;
  run.commit = env("STAQ_COMMIT") ?? run.commit;
  const number = env("STAQ_RUN_NUMBER");
  if (number !== null) {
    run.number = positive(number);
  }
  const url = env("STAQ_RUN_URL");
  if (url !== null) {
    run.url = httpsOrigin(url) !== null ? url : null;
  }
  return run;
}

/**
 * The pushed commit's first message line and author name, from GitHub's
 * event file. A workflow_dispatch run has no head_commit: neither is sent.
 *
 * @param {string|null} path
 * @returns {Promise<{message: string|null, author: string|null}>}
 */
async function headCommit(path) {
  if (path === null) {
    return { message: null, author: null };
  }
  try {
    const event = JSON.parse(await readFile(path, "utf8"));
    const head = event && typeof event === "object" ? event.head_commit : null;
    if (!head || typeof head !== "object") {
      return { message: null, author: null };
    }
    const author = head.author && typeof head.author === "object" ? head.author.name || head.author.username : null;
    return {
      message: typeof head.message === "string" ? firstLine(head.message, 200) : null,
      author: typeof author === "string" ? firstLine(author, 100) : null
    };
  } catch {
    return { message: null, author: null };
  }
}

/**
 * The CI's Idempotency-Key: `ci-` + the SHA-256 of the run, its attempt,
 * the website, the commit and everything the start sends (the note and
 * every file's path, fingerprint, size and type). A retried step that
 * sends the same files gets Staq's first answer; another run, or the same
 * run with another build, sends another key.
 */
function idempotencyKey(run, site, note, list) {
  const parts = [run.id ?? "", run.attempt ?? "", site, run.commit ?? "", note, list.map(f => [f.path, f.hash, f.size, f.type ?? ""])];
  return "ci-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// ---------------------------------------------------------------------------
// Output for the CI
// ---------------------------------------------------------------------------

function onGithub() {
  return env("GITHUB_ACTIONS") === "true";
}

/** A GitHub workflow command: the text escaped so it stays one annotation. */
function workflowCommand(kind, text) {
  return "::" + kind + "::" + text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A") + "\n";
}

/** A notice: an annotation on GitHub, a line elsewhere. Not with --json. */
function notice(out, text) {
  if (out.json) {
    return;
  }
  if (onGithub()) {
    out.endProgress();
    process.stdout.write(workflowCommand("notice", text));
  } else {
    out.say(text);
  }
}

/** A warning: an annotation on GitHub, a ! line elsewhere. Not with --json. */
function warning(out, text) {
  if (out.json) {
    return;
  }
  if (onGithub()) {
    out.endProgress();
    process.stdout.write(workflowCommand("warning", text));
  } else {
    out.warn(text);
  }
}

/**
 * Adds the run's Staq block to GitHub's step summary (GITHUB_STEP_SUMMARY):
 * the website, $lines, its address, branch and commit. Nothing elsewhere;
 * a summary that can't be written is skipped.
 *
 * @param {Session} session
 * @param {string[]} lines
 */
async function summary(session, lines) {
  const path = env("GITHUB_STEP_SUMMARY");
  if (path === null || current === null) {
    return;
  }
  const commit = current.run.commit;
  const facts = [
    "Branch `" + code(session.branch) + "`",
    ...(commit ? ["commit `" + code(commit.slice(0, 7)) + "`"] : []),
    ...(session.address ? [session.address] : [])
  ];
  const block = ["### Staq: " + session.site + (session.environment === "staging" ? " (staging)" : ""), "", ...lines, "", facts.join(" · "), "", ""];
  try {
    await appendFile(path, block.join("\n"));
  } catch {
    // The step summary is a courtesy: the log has the same lines.
  }
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** An environment variable, trimmed; null when unset or blank. */
function env(name) {
  const value = process.env[name];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function checkSiteId(site) {
  if (!SITE_ID.test(site)) {
    throw usage("--site takes the website's ID, as Staq's dashboard shows it (letters, digits and dashes).");
  }
}

/** refs/heads/<branch> → <branch>; a tag or anything else → null. */
function branchOf(ref) {
  return ref !== null && ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length ? ref.slice("refs/heads/".length) : null;
}

/** Whether the CI says this run built a tag (GitHub, Bitbucket, GitLab). */
function taggedRun() {
  return (env("GITHUB_ACTIONS") === "true" && (env("GITHUB_REF") ?? "").startsWith("refs/tags/"))
    || (env("BITBUCKET_BUILD_NUMBER") !== null && env("BITBUCKET_TAG") !== null)
    || (env("GITLAB_CI") === "true" && env("CI_COMMIT_TAG") !== null);
}

/** A positive whole number from a variable, or null. */
function positive(value) {
  return value !== null && /^\d{1,15}$/.test(value) && Number(value) > 0 ? Number(value) : null;
}

/** The https origin of $value, or null. */
function httpsOrigin(value) {
  if (value === null) {
    return null;
  }
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

function firstLine(text, max) {
  if (typeof text !== "string") {
    return null;
  }
  const line = text.split(/\r?\n/)[0].trim();
  return line === "" ? null : line.slice(0, max);
}

/** Keeps only the fields that have a value. */
function pick(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));
}

/** Text for a Markdown summary: no markup of its own. */
function markdown(text) {
  return String(text).replace(/[\\`*_[\]<>|#]/g, "\\$&");
}

/** Text for a Markdown code span. */
function code(text) {
  return String(text).replace(/`/g, "'");
}

function sleep(ms) {
  return new Promise(done => setTimeout(done, ms));
}
