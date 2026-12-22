// @ts-check
// Fixed values and where things live.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** This package's version, from package.json. */
export const VERSION = String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);

/** The client ID of Staq's own row for this CLI (egm AppClient::STAQ_CLI). */
export const CLIENT_ID = "staq-cli";

/** The only scope the CLI asks for: deploys need nothing more. */
export const SCOPE = "build";

/** Staq's API. STAQ_API_URL points the CLI at another one (Staq staff testing). */
export function apiUrl() {
  const value = (process.env.STAQ_API_URL || "https://api.wpstaq.com").trim();
  return value.replace(/\/+$/, "");
}

/** The folder the sign-in is kept in. */
export function configDir() {
  if (process.platform === "win32") {
    return join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "staq");
  }
  const base = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.startsWith("/") ? process.env.XDG_CONFIG_HOME : join(homedir(), ".config");
  return join(base, "staq");
}

/** The sign-in file: one entry per API address. */
export function credentialsPath() {
  return join(configDir(), "credentials.json");
}

/** Sent with every request, so Staq's request log shows which versions are in use. */
export function userAgent() {
  return "staq-cli/" + VERSION + " node/" + process.versions.node;
}

/** Exit codes, as the README lists them. */
export const EXIT = {
  OK: 0,
  REFUSED: 1,
  USAGE: 2,
  SIGNED_OUT: 3
};
