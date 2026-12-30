// @ts-check
// `staq deploy <folder> --site <id>`: list and fingerprint the folder, start
// a release on the live one, upload only the files Staq lacks, finish, then
// go live or stop at ready (a site with its own domain, unless --live or a
// yes in a terminal). Staq's own checks decide every refusal.

import { createHash } from "node:crypto";
import { access, readFile, stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { call, segment } from "./api.js";
import { session } from "./auth.js";
import { StaqError, usage } from "./errors.js";
import { fingerprint, listFiles } from "./folder.js";
import { count, size } from "./output.js";

const UPLOADS_AT_ONCE = 6;
const UPLOAD_TRIES = 4;
const UPLOAD_TIMEOUT_MS = 5 * 60 * 1000;
export const SITE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;
/** Folders builds usually write to, named when someone deploys their project folder. */
const BUILD_FOLDERS = ["dist", "out", "build", "public", "_site", ".output/public"];

/**
 * @param {{folder: string, site: string, staging: boolean, live: boolean, withoutFunctions: boolean, note: string|null}} options
 * @param {ReturnType<import("./output.js").createOutput>} out
 */
export async function deploy(options, out) {
  if (!SITE_ID.test(options.site)) {
    throw usage("--site takes the website's ID, as Staq's dashboard shows it (letters, digits and dashes).");
  }
  const root = resolve(options.folder);
  const info = await stat(root).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw usage(options.folder + " is not a folder. Deploy your build's output folder: staq deploy dist --site " + options.site);
  }
  await checkFolder(root, options);

  // Signed in before the folder is read, so a missing sign-in costs nothing.
  await session();

  const siteId = await targetSite(options);
  const context = await readContext(siteId, options);

  const { files, skippedLinks } = await listFiles(root);
  for (const link of skippedLinks) {
    out.warn(link + " is a link that leads outside the folder (or loops): not sent.");
  }
  checkLimits(files, context.limits);
  const total = files.reduce((sum, file) => sum + file.size, 0);
  out.ok(displayFolder(options.folder) + ": " + count(files.length, "file") + ", " + size(total));

  const fingerprinted = await fingerprint(files, (done, all) => out.progress("Fingerprinting " + done + "/" + all));
  out.endProgress();

  const base = Number.isInteger(context.source?.live) ? context.source.live : 0;
  const note = options.note ?? "Deployed " + basename(root) + " with the Staq CLI";
  const list = fingerprinted.map(file => ({ path: file.path, hash: file.hash, size: file.size, ...(file.type ? { type: file.type } : {}) }));
  const { grant } = await session();
  // In the request only when asked for: without it, the same call as before.
  const without = options.withoutFunctions ? { without_functions: true } : {};

  const started = await call("POST", "sites/" + segment(siteId) + "/releases", {
    body: { files: list, then_live: "auto", base_release: base, note, ...without },
    headers: { "Idempotency-Key": key(["start", grant, siteId, base, note, list.map(f => [f.path, f.hash, f.size, f.type ?? ""]), ...Object.keys(without)]) },
    retry: true
  });
  const number = started.number;
  const uploads = Array.isArray(started.uploads) ? started.uploads : [];
  out.ok("release " + number + " started: " + count(uploads.length, "new file") + ", " + (new Set(list.map(f => f.hash)).size - uploads.length) + " already on Staq");

  let answer = started;
  if (started.status === "uploading") {
    await uploadAll(uploads, fingerprinted, out);
    out.ok("uploaded " + count(uploads.length, "file"));
    answer = await call("POST", "sites/" + segment(siteId) + "/releases/" + number + "/finish", { body: { then_live: "auto", ...without }, retry: true });
  }
  out.ok("checks passed");

  const result = {
    ok: true,
    site: siteId,
    release: number,
    state: "ready",
    uploaded: uploads.length,
    files: list.length,
    address: context.address ?? null
  };

  if (answer.live_release === number) {
    result.state = "live";
    out.ok("live: release " + number + (context.address ? " at " + context.address : ""));
    return result;
  }

  // Ready, not live: the site has a domain of its own (Staq's ready stop).
  let goLive = options.live;
  if (!goLive && !out.json && process.stdin.isTTY && process.stdout.isTTY) {
    goLive = await ask("Make release " + number + " live" + (context.address ? " on " + context.address.replace(/^https:\/\//, "") : "") + "? [y/N] ");
  }
  if (!goLive) {
    out.ok("release " + number + " is ready, not live: this website has a domain of its own.");
    out.say("  Make it live in Files › Releases in Staq's dashboard, or run the same command with --live.");
    return result;
  }
  await call("POST", "sites/" + segment(siteId) + "/releases/" + number + "/live", {
    body: { base_release: base, ...without },
    headers: { "Idempotency-Key": key(["live", grant, siteId, number, base, ...Object.keys(without)]) },
    retry: true
  });
  result.state = "live";
  out.ok("live: release " + number + (context.address ? " at " + context.address : ""));
  return result;
}

/**
 * Refuses a project folder before anything is sent: a package.json and no
 * index.html at the top means the build output is somewhere else.
 */
export async function checkFolder(root, options) {
  const has = async name => access(join(root, name)).then(() => true, () => false);
  if (await has("index.html")) {
    return;
  }
  if (await has("package.json")) {
    const found = [];
    for (const folder of BUILD_FOLDERS) {
      if (await has(join(folder, "index.html"))) {
        found.push(folder);
      }
    }
    const hint = found.length > 0
      ? "Deploy its build folder: staq deploy " + join(options.folder, found[0]) + " --site " + options.site
      : "Run your build (npm run build), then deploy the folder it writes (dist/, out/, build/).";
    throw new StaqError(displayFolder(options.folder) + " is a project folder, not a built website: it has a package.json and no index.html. " + hint, { code: "project_folder", guide: "frameworks#output-folders" });
  }
  throw new StaqError(displayFolder(options.folder) + " has no index.html at the top. Deploy the folder that holds your home page.", { code: "release_no_home_page", guide: "building#home-page" });
}

/**
 * The website to deploy to: --site itself, or with --staging the staging
 * site Staq names for it. A staging site's ID is not always <site>-staging
 * (that ID may be taken, or held by an earlier, deleted staging site), so
 * it is read from the website, never guessed.
 */
async function targetSite(options) {
  const site = options.site.toLowerCase();
  if (!options.staging) {
    return site;
  }
  let answer;
  try {
    answer = await call("GET", "sites/" + segment(site), { retry: true });
  } catch (error) {
    if (error instanceof StaqError && error.status === 404) {
      throw new StaqError("This account has no website " + options.site + ". Check the ID in Staq's dashboard.", { code: "site_not_found", status: 404 });
    }
    throw error;
  }
  const item = answer.data && typeof answer.data === "object" && !Array.isArray(answer.data) ? answer.data : answer;
  const staging = typeof item.staging_site === "string" && item.staging_site !== "" ? item.staging_site : null;
  if (staging === null) {
    throw new StaqError("Website " + options.site + " has no staging site. Create it in Staq's dashboard first, or deploy without --staging.", { code: "no_staging_site" });
  }
  return staging;
}

async function readContext(siteId, options) {
  try {
    return await call("GET", "sites/" + segment(siteId) + "/context", { retry: true });
  } catch (error) {
    if (error instanceof StaqError && error.status === 404) {
      throw new StaqError(options.staging
        ? "The staging site " + siteId + " of website " + options.site + " was not found. Check it in Staq's dashboard."
        : "This account has no website " + options.site + ". Check the ID in Staq's dashboard.", { code: "site_not_found", status: 404 });
    }
    throw error;
  }
}

/** Stops before fingerprinting when the folder is past Staq's limits for one release. */
export function checkLimits(files, limits) {
  if (!limits || typeof limits !== "object") {
    return;
  }
  if (Number.isInteger(limits.files) && files.length > limits.files) {
    throw new StaqError("The folder has " + files.length + " files; one release takes at most " + limits.files + ".", { code: "release_too_many_files", guide: "building#limits" });
  }
  if (Number.isInteger(limits.file_mb)) {
    const largest = files.reduce((max, file) => (file.size > max.size ? file : max), { size: 0, path: "" });
    if (largest.size > limits.file_mb * 1024 * 1024) {
      throw new StaqError(largest.path + " is " + size(largest.size) + "; one file can be at most " + limits.file_mb + " MB.", { code: "file_too_large", guide: "building#limits" });
    }
  }
  if (Number.isInteger(limits.release_mb)) {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    if (total > limits.release_mb * 1024 * 1024) {
      throw new StaqError("The folder is " + size(total) + "; one release can be at most " + limits.release_mb + " MB.", { code: "release_too_large", guide: "building#limits" });
    }
  }
}

/**
 * Sends each missing content to its signed link, $UPLOADS_AT_ONCE at a time.
 * A dropped connection, 429 or 5xx is tried again; any other answer stops.
 */
export async function uploadAll(uploads, files, out) {
  /** @type {Map<string, {path: string, abs: string, size: number, type: string|null}>} */
  const byHash = new Map();
  for (const file of files) {
    if (!byHash.has(file.hash)) {
      byHash.set(file.hash, file);
    }
  }
  let next = 0;
  let done = 0;
  const failed = [];
  async function worker() {
    while (next < uploads.length) {
      const upload = uploads[next++];
      const file = byHash.get(String(upload.hash));
      const problem = file ? await put(upload, file) : "Staq asked for a file this folder doesn't have";
      if (problem !== null) {
        failed.push((file ? file.path : String(upload.hash)) + ": " + problem);
      }
      out.progress("Uploading " + ++done + "/" + uploads.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(UPLOADS_AT_ONCE, uploads.length) }, worker));
  out.endProgress();
  if (failed.length > 0) {
    throw new StaqError(count(failed.length, "file") + " did not reach Staq (" + failed.slice(0, 5).join("; ") + "). Run the same command again: files already sent are not sent twice.", { code: "upload_failed", guide: "errors#releases" });
  }
}

/** One content to its signed link: null when stored, else why not. */
async function put(upload, file) {
  const url = String(upload.url || "");
  if (!url.startsWith("https://")) {
    return "Staq sent no upload link";
  }
  const bytes = await readFile(file.abs);
  if (bytes.byteLength !== file.size || createHash("sha256").update(bytes).digest("hex") !== upload.hash) {
    return "it changed while deploying; run the same command again";
  }
  let last = "no answer";
  for (let attempt = 0; attempt < UPLOAD_TRIES; attempt++) {
    if (attempt > 0) {
      await new Promise(done => setTimeout(done, 1000 * 2 ** (attempt - 1)));
    }
    try {
      const response = await fetch(url, {
        method: "PUT",
        body: bytes,
        // Staq's edge refuses a PUT without Content-Length.
        headers: { "Content-Type": file.type || "application/octet-stream", "Content-Length": String(bytes.byteLength) },
        redirect: "error",
        signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS)
      });
      if (response.ok) {
        return null;
      }
      last = response.status + " " + (await response.text()).slice(0, 120).trim();
      if (response.status !== 429 && response.status < 500) {
        return last;
      }
    } catch {
      last = "no answer";
    }
  }
  return last;
}

/** An Idempotency-Key from what the call asks: a retried call sends the same one. */
function key(parts) {
  return "cli-" + createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function ask(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await rl.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    rl.close();
  }
}

export function displayFolder(folder) {
  return folder.endsWith("/") ? folder : folder + "/";
}
