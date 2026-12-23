// @ts-check
// Signing in: Staq's sign-in for apps (OAuth 2.1, authorization code with
// PKCE), returning to a server on 127.0.0.1 for one request. The refresh
// token rotates on every use and is kept in a file only this user can read.

import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname } from "node:path";
import { CLIENT_ID, SCOPE, apiUrl, credentialsPath, userAgent } from "./config.js";
import { StaqError, signedOut } from "./errors.js";

const LOGIN_WAIT_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 30 * 1000;
/** Refresh this long before the access token expires. */
const REFRESH_EARLY_MS = 60 * 1000;

// ---------------------------------------------------------------------------
// The credentials file
// ---------------------------------------------------------------------------

/** @returns {Promise<Record<string, any>>} */
async function readAll() {
  try {
    const parsed = JSON.parse(await readFile(credentialsPath(), "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Written to a temporary file and renamed, so a reader never sees half a file. */
async function writeAll(all) {
  const path = credentialsPath();
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = path + "." + process.pid + "." + randomBytes(4).toString("hex") + ".tmp";
  await writeFile(temp, JSON.stringify(all, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, path);
}

async function saveEntry(issuer, entry) {
  const all = await readAll();
  if (entry === null) {
    delete all[issuer];
  } else {
    all[issuer] = entry;
  }
  if (Object.keys(all).length === 0) {
    await rm(credentialsPath(), { force: true });
    return;
  }
  await writeAll(all);
}

/** The sign-in kept for the API in use, or null. */
async function currentEntry() {
  const all = await readAll();
  const entry = all[apiUrl()];
  return entry && typeof entry === "object" && typeof entry.refresh_token === "string" ? entry : null;
}

/**
 * Deletes the sign-in of $issuer only while it is still the one holding
 * $refreshToken. A `staq login` that ran meanwhile (another terminal) saved
 * a newer one, which stays. Answers whether it was deleted.
 */
async function dropIfCurrent(issuer, refreshToken) {
  const all = await readAll();
  const entry = all[issuer];
  if (!entry || typeof entry !== "object" || entry.refresh_token !== refreshToken) {
    return false;
  }
  await saveEntry(issuer, null);
  return true;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

async function getJson(url) {
  let response;
  try {
    response = await fetch(url, { headers: { Accept: "application/json", "User-Agent": userAgent() }, redirect: "error", signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  } catch {
    throw new StaqError("Staq did not answer at " + url + ". Check your connection and try again.", { code: "unreachable" });
  }
  if (!response.ok) {
    throw new StaqError("Staq answered " + response.status + " at " + url + ".", { code: "unexpected_answer", status: response.status });
  }
  return await response.json();
}

/** A form-encoded POST to an OAuth endpoint. Answers {status, data}. */
async function postForm(url, fields) {
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": userAgent() },
      body: new URLSearchParams(fields).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS)
    });
  } catch {
    throw new StaqError("Staq's sign-in did not answer. Check your connection and try again.", { code: "unreachable" });
  }
  let data = {};
  try {
    data = await response.json();
  } catch {
    data = {};
  }
  return { status: response.status, data: data && typeof data === "object" ? data : {} };
}

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

/** The claims of a JWT, unverified: Staq checks the token, the CLI only reads its role. */
export function claimsOf(token) {
  try {
    return JSON.parse(Buffer.from(String(token).split(".")[1] || "", "base64url").toString("utf8")) || {};
  } catch {
    return {};
  }
}

function entryFromTokens(base, data) {
  if (typeof data.access_token !== "string" || typeof data.refresh_token !== "string") {
    throw new StaqError("Staq's sign-in answered without tokens. Try again.", { code: "unexpected_answer" });
  }
  const seconds = Number(data.expires_in) > 0 ? Number(data.expires_in) : 3600;
  return {
    ...base,
    access_token: data.access_token,
    access_expires_at: Date.now() + seconds * 1000,
    refresh_token: data.refresh_token,
    scope: typeof data.scope === "string" ? data.scope : SCOPE
  };
}

const ENDED = "Your Staq sign-in on this computer ended: it was disconnected in Account › Connected Apps, signed out everywhere, or unused for 30 days. Run `staq login`.";
const SIGNED_IN_AGAIN = "This computer's Staq sign-in changed while the command ran (`staq login` in another terminal). Run the command again.";

/**
 * The signed-in session for the API in use: {token, role, grant, api,
 * refreshToken},
 * refreshed when the access token is about to expire. With force, refreshed
 * whatever its expiry (after a 401).
 */
export async function session({ force = false } = {}) {
  let entry = await currentEntry();
  if (entry === null) {
    throw signedOut("Not signed in to Staq on this computer. Run `staq login`.");
  }
  if (force || !(Number(entry.access_expires_at) - REFRESH_EARLY_MS > Date.now()) || typeof entry.access_token !== "string") {
    entry = await refresh(entry);
  }
  const claims = claimsOf(entry.access_token);
  return {
    token: entry.access_token,
    role: String(claims.role || ""),
    grant: String(claims.grant_id ?? ""),
    api: String(entry.api),
    refreshToken: entry.refresh_token
  };
}

async function refresh(entry) {
  const answer = await postForm(entry.token_endpoint, {
    grant_type: "refresh_token",
    client_id: CLIENT_ID,
    refresh_token: entry.refresh_token
  });
  if (answer.status === 200) {
    const next = entryFromTokens(entry, answer.data);
    await saveEntry(entry.issuer, next);
    return next;
  }
  if (answer.data.error === "invalid_grant" || answer.data.error === "invalid_client") {
    if (!(await dropIfCurrent(entry.issuer, entry.refresh_token))) {
      throw new StaqError(SIGNED_IN_AGAIN, { code: "signed_in_again" });
    }
    // Staq's own words name the cause (disconnected, account disabled,
    // static websites off, unused too long); the generic text only without them.
    const reason = typeof answer.data.error_description === "string" ? answer.data.error_description.trim() : "";
    if (reason === "") {
      throw signedOut(ENDED);
    }
    throw signedOut(/sign in again\.?$/i.test(reason) ? reason.replace(/\.?$/, ": `staq login`.") : reason + " Then sign in again: `staq login`.");
  }
  throw new StaqError(String(answer.data.error_description || "Staq refused to renew the sign-in (" + answer.status + "). Try again."), { code: String(answer.data.error || "refresh_failed"), status: answer.status });
}

/**
 * Forgets the sign-in after Staq ended it (a 401 it can't recover from):
 * the one holding $refreshToken, never a newer one saved meanwhile.
 */
export async function forget(refreshToken) {
  if (!(await dropIfCurrent(apiUrl(), refreshToken))) {
    return new StaqError(SIGNED_IN_AGAIN, { code: "signed_in_again" });
  }
  return signedOut(ENDED);
}

// ---------------------------------------------------------------------------
// login / logout
// ---------------------------------------------------------------------------

/**
 * Signs this computer in: opens Staq's consent page in the browser and
 * waits for it to return to 127.0.0.1. Answers {api}.
 *
 * @param {{browser: boolean, say: (line: string) => void}} options
 */
export async function login({ browser, say }) {
  if (process.env.CI) {
    throw signedOut("`staq login` signs in a person on a computer with a browser. CI signs in with Staq's Git deploys, not with a person's sign-in.");
  }
  const api = apiUrl();
  const meta = await getJson(api + "/.well-known/oauth-authorization-server");
  const issuer = String(meta.issuer || "").replace(/\/+$/, "");
  const tokenEndpoint = String(meta.token_endpoint || "");
  const authorize = String(meta.authorization_endpoint || "");
  if (issuer !== api || !tokenEndpoint.startsWith(issuer + "/") || !/^https?:\/\//.test(authorize)) {
    throw new StaqError("Staq's sign-in details at " + api + " don't match its address" + (issuer ? " (" + issuer + ")" : "") + ". Set STAQ_API_URL to the API's own address.", { code: "metadata_mismatch" });
  }

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");

  // Staq says it always sends iss with the answer (RFC 9207): then it is required.
  const issRequired = meta.authorization_response_iss_parameter_supported === true;
  const { port, result, close } = await waitForReturn(state, issuer, issRequired);
  const redirectUri = "http://127.0.0.1:" + port + "/callback";
  const url = new URL(authorize);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: issuer
  }).toString();

  say("Approve the sign-in in your browser. If it doesn't open, open this address on this computer:");
  say("  " + url.href);
  if (browser) {
    openBrowser(url.href);
  }

  let code;
  try {
    code = await result;
  } finally {
    close();
  }

  const answer = await postForm(tokenEndpoint, {
    grant_type: "authorization_code",
    client_id: CLIENT_ID,
    code,
    redirect_uri: redirectUri,
    code_verifier: verifier,
    resource: issuer
  });
  if (answer.status !== 200) {
    throw new StaqError(String(answer.data.error_description || "Staq refused the sign-in (" + answer.status + "). Run `staq login` again."), { code: String(answer.data.error || "token_refused"), status: answer.status });
  }
  const previous = await currentEntry();
  const entry = entryFromTokens({
    issuer,
    api: tokenEndpoint.replace(/\/oauth\/token$/, ""),
    token_endpoint: tokenEndpoint,
    revocation_endpoint: String(meta.revocation_endpoint || ""),
    signed_in_at: new Date().toISOString()
  }, answer.data);
  await saveEntry(issuer, entry);
  // Each sign-in is its own connection: end this computer's earlier one, so
  // signing in again leaves no stray connection in Connected Apps.
  if (previous !== null && previous.revocation_endpoint) {
    await postForm(previous.revocation_endpoint, { token: previous.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID }).catch(() => null);
  }
  return { api: issuer };
}

/**
 * Ends the sign-in on Staq (revokes it) and deletes it here. Answers
 * {wasSignedIn, revoked}: the file is deleted even when Staq can't be reached.
 */
export async function logout() {
  const entry = await currentEntry();
  if (entry === null) {
    return { wasSignedIn: false, revoked: false };
  }
  let revoked = false;
  if (entry.revocation_endpoint) {
    try {
      const answer = await postForm(entry.revocation_endpoint, { token: entry.refresh_token, token_type_hint: "refresh_token", client_id: CLIENT_ID });
      revoked = answer.status === 200;
    } catch {
      revoked = false;
    }
  }
  await saveEntry(entry.issuer, null);
  return { wasSignedIn: true, revoked };
}

/**
 * A server on 127.0.0.1 (a port the system picks) for the one return from
 * the consent page. Answers its port, a promise of the code, and close().
 */
function waitForReturn(state, issuer, issRequired) {
  return new Promise((resolveServer, rejectServer) => {
    let settle;
    const result = new Promise((resolve, reject) => {
      settle = { resolve, reject };
    });
    let done = false;
    const finish = (error, code) => {
      if (done) {
        return;
      }
      done = true;
      clearTimeout(timer);
      if (error) {
        settle.reject(error);
      } else {
        settle.resolve(code);
      }
    };

    const server = createServer((request, response) => {
      const url = new URL(request.url || "/", "http://127.0.0.1");
      if (request.method !== "GET" || url.pathname !== "/callback") {
        response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        response.end("Not found.");
        return;
      }
      const page = (title, text) => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        response.end("<!doctype html><meta charset=utf-8><title>" + title + "</title><body style=\"font:16px system-ui,sans-serif;margin:15vh auto;max-width:32em;text-align:center\"><h1 style=\"font-size:22px\">" + title + "</h1><p>" + text + "</p></body>");
      };
      if (url.searchParams.get("state") !== state) {
        page("Sign-in not completed", "This answer doesn't belong to the sign-in the Staq CLI started. Run <code>staq login</code> again.");
        return;
      }
      const iss = url.searchParams.get("iss");
      if ((iss === null && issRequired) || (iss !== null && iss.replace(/\/+$/, "") !== issuer)) {
        page("Sign-in not completed", "The answer came from another server. Run <code>staq login</code> again.");
        finish(new StaqError(iss === null ? "The sign-in answer didn't say which server sent it. Nothing was saved." : "The sign-in answer named another server (" + iss + "). Nothing was saved.", { code: "issuer_mismatch" }));
        return;
      }
      const error = url.searchParams.get("error");
      if (error !== null) {
        page("Sign-in not completed", error === "access_denied" ? "You denied it. You can close this tab." : "Staq refused it. You can close this tab.");
        finish(new StaqError(error === "access_denied" ? "You denied the sign-in. Nothing was saved." : String(url.searchParams.get("error_description") || "Staq refused the sign-in (" + error + ")."), { code: error }));
        return;
      }
      const code = url.searchParams.get("code");
      if (!code) {
        page("Sign-in not completed", "Staq sent no code. Run <code>staq login</code> again.");
        finish(new StaqError("Staq sent no sign-in code. Run `staq login` again.", { code: "no_code" }));
        return;
      }
      page("Signed in to Staq", "The Staq CLI is signed in. You can close this tab and go back to your terminal.");
      finish(null, code);
    });

    const timer = setTimeout(() => finish(new StaqError("No sign-in within 5 minutes. Run `staq login` again.", { code: "login_timeout" })), LOGIN_WAIT_MS);
    timer.unref();

    server.on("error", error => rejectServer(new StaqError("The CLI couldn't listen on 127.0.0.1 for the sign-in: " + error.message, { code: "loopback_failed" })));
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolveServer({
        port,
        result,
        close: () => {
          server.close();
          server.closeAllConnections();
        }
      });
    });
  });
}

/** Opens $url in the default browser; does nothing when that fails. */
function openBrowser(url) {
  const [command, args] =
    process.platform === "darwin" ? ["open", [url]]
      : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    // The address is printed; the person opens it.
  }
}
