// @ts-check
// esbuild, for staq pack only. The CLI itself has no packages: this one is
// installed the first time pack finds a function, one fixed version with the
// hashes in pack/package-lock.json, without running any install script, and
// kept in the user's cache folder.

import { spawn } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { StaqError } from "./errors.js";

const PACK = fileURLToPath(new URL("./pack/", import.meta.url));
const INSTALL_TIMEOUT_MS = 3 * 60 * 1000;

/** @param {ReturnType<import("./output.js").createOutput>} out */
export async function esbuild(out) {
  const version = JSON.parse(await readFile(join(PACK, "package.json"), "utf8")).dependencies.esbuild;
  const folder = join(cacheFolder(), "esbuild-" + version + "-" + process.platform + "-" + process.arch);
  const entry = join(folder, "node_modules", "esbuild", "lib", "main.js");
  if (!(await access(entry).then(() => true, () => false))) {
    out.progress("Getting esbuild " + version);
    await install(folder, version);
    out.endProgress();
  }
  const loaded = await import(pathToFileURL(entry).href);
  return loaded.default ?? loaded;
}

function cacheFolder() {
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, "staq", "cache");
  }
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "staq");
}

async function install(folder, version) {
  await mkdir(cacheFolder(), { recursive: true });
  // Installed next to its place and moved there whole, so a run that was
  // stopped halfway leaves nothing that looks finished.
  const temp = await mkdtemp(join(cacheFolder(), "installing-"));
  try {
    for (const file of ["package.json", "package-lock.json"]) {
      await copyFile(join(PACK, file), join(temp, file));
    }
    const text = await npm(["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"], temp);
    if (text !== null) {
      throw new StaqError("esbuild " + version + ", which staq pack uses, could not be installed: " + text, { code: "pack_install" });
    }
    await rename(temp, folder).catch(async error => {
      // Another run finished first.
      if (!(await access(join(folder, "node_modules", "esbuild")).then(() => true, () => false))) {
        throw error;
      }
    });
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

/** Null when npm did it, else what it said. */
function npm(args, cwd) {
  return new Promise(done => {
    const windows = process.platform === "win32";
    // Run by npx or a package script, npm passes its caller's settings on in
    // npm_* variables, such as another folder to install to.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_(?!config_(?:registry|cache|.*proxy|cafile)$)/i.test(name)));
    const child = spawn(windows ? "npm.cmd" : "npm", args, { cwd, env, shell: windows, stdio: ["ignore", "ignore", "pipe"], timeout: INSTALL_TIMEOUT_MS });
    let said = "";
    child.stderr.on("data", chunk => {
      said = (said + chunk).slice(-1500);
    });
    child.on("error", error => done(/ENOENT/.test(String(error)) ? "npm isn't on this computer." : String(error.message)));
    child.on("close", code => done(code === 0 ? null : said.trim().split("\n").slice(0, 4).join(" ") || "npm stopped with code " + code + "."));
  });
}
