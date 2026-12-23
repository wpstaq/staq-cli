// @ts-check
// Calls to Staq's Static API for the signed-in person's role:
// <api>/<partner|employee>/static-first/<path>. Every refusal comes back as
// a StaqError with Staq's own words, its code and guide topic.

import { userAgent } from "./config.js";
import { StaqError } from "./errors.js";
import { forget, session } from "./auth.js";

const ROLES = ["partner", "employee"];
const TIMEOUT_MS = 120 * 1000;
/** Answers worth trying again with the same Idempotency-Key. */
const RETRY_STATUSES = [0, 502, 503, 504];
const RETRIES = 2;

export function segment(value) {
  return encodeURIComponent(value);
}

/**
 * One call. Answers the JSON body of a 2xx; throws a StaqError otherwise.
 * With retry (only for calls Staq dedupes by Idempotency-Key, or reads), a
 * dropped connection or a 502/503/504 is tried again twice.
 *
 * @param {string} method
 * @param {string} path
 * @param {{body?: unknown, headers?: Record<string, string>, retry?: boolean}} [options]
 */
export async function call(method, path, options = {}) {
  let current = await session();
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    if (!ROLES.includes(current.role)) {
      throw new StaqError("This Staq sign-in belongs to a " + (current.role || "staff") + " account, which can't deploy websites. Sign in as the agency or a team member: `staq login`.", { code: "role_refused" });
    }
    const answer = await send(current, method, path, options);
    if (answer.status === 401) {
      const code = answer.data.code;
      if (code === "ip_not_allowed") {
        throw new StaqError(String(answer.data.error || "This account allows sign-ins only from some addresses.") + (answer.data.ip ? " (your address: " + answer.data.ip + ")" : ""), { code, status: 401, guide: null });
      }
      if (!refreshed && code !== "app_disconnected" && code !== "session_revoked") {
        // An access token that expired early, or a clock that is off: renew once.
        refreshed = true;
        current = await session({ force: true });
        attempt--;
        continue;
      }
      throw await forget(current.refreshToken);
    }
    if (options.retry && RETRY_STATUSES.includes(answer.status) && attempt < RETRIES) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    if (answer.status >= 200 && answer.status < 300) {
      return answer.data;
    }
    throw refusal(answer.status, answer.data);
  }
}

async function send(current, method, path, options) {
  const headers = {
    Authorization: "Bearer " + current.token,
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
    response = await fetch(current.api + "/" + current.role + "/static-first/" + path, init);
  } catch {
    return { status: 0, data: { error: "Staq did not answer. Check your connection and run the same command again: files already sent are not sent twice.", code: "unreachable" } };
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
  return { status: response.status, data };
}

/** Staq's refusal as a StaqError: its message, code and guide topic, kept as sent. */
export function refusal(status, data) {
  const message = String(data.error || data.message || (status === 0 ? "Staq did not answer." : "Staq refused the request (" + status + ")."));
  const extra = {};
  for (const [key, value] of Object.entries(data)) {
    if (!["error", "message", "code", "guide", "type", "class"].includes(key)) {
      extra[key] = value;
    }
  }
  if (status === 403 && data.code === "insufficient_scope") {
    return new StaqError(message, { code: "insufficient_scope", status, extra });
  }
  return new StaqError(message, {
    code: typeof data.code === "string" ? data.code : status === 0 ? "unreachable" : "http_" + status,
    guide: typeof data.guide === "string" ? data.guide : null,
    status,
    extra
  });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
