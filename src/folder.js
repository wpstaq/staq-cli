// @ts-check
// Reading a built folder: every file under it, with its path as Staq names
// it, its size, its SHA-256 and its content type. Nothing outside the
// folder is ever read: a symlink that leads out of it is skipped.

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Never sent: version control and the operating system's own files. */
const SKIP_FOLDERS = new Set([".git", ".svn", ".hg"]);
const SKIP_FILES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

const HASHES_AT_ONCE = 8;

/**
 * Content types by extension, as Staq's edge serves release files. A file
 * whose extension isn't here is sent with no type; the edge then serves it
 * by its own list.
 */
const TYPES = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json",
  map: "application/json",
  webmanifest: "application/manifest+json",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  pdf: "application/pdf",
  wasm: "application/wasm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4"
};

export function typeOf(path) {
  const name = path.split("/").pop() || "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? TYPES[name.slice(dot + 1).toLowerCase()] || null : null;
}

/**
 * Every file under $root: [{path, abs, size}], sorted by path, and the
 * symlinks skipped because they lead outside it or loop back.
 *
 * @param {string} root an absolute path to a folder
 */
export async function listFiles(root) {
  const rootReal = await realpath(root);
  /** @type {{path: string, abs: string, size: number}[]} */
  const files = [];
  /** @type {string[]} */
  const skippedLinks = [];

  const inside = real => real === rootReal || real.startsWith(rootReal + sep);

  // A folder link is followed unless it leads back to a folder above it (a loop).
  async function walk(folder, ancestors) {
    const entries = await readdir(folder, { withFileTypes: true });
    for (const entry of entries) {
      const abs = join(folder, entry.name);
      const rel = relative(root, abs).split(sep).join("/");
      let info = await lstat(abs);
      if (info.isSymbolicLink()) {
        let target;
        try {
          target = await realpath(abs);
        } catch {
          skippedLinks.push(rel);
          continue;
        }
        if (!inside(target)) {
          skippedLinks.push(rel);
          continue;
        }
        info = await stat(abs);
      }
      if (info.isDirectory()) {
        if (SKIP_FOLDERS.has(entry.name)) {
          continue;
        }
        const real = await realpath(abs);
        if (ancestors.has(real)) {
          skippedLinks.push(rel);
          continue;
        }
        await walk(abs, new Set([...ancestors, real]));
      } else if (info.isFile()) {
        if (SKIP_FILES.has(entry.name)) {
          continue;
        }
        files.push({ path: rel, abs, size: info.size });
      }
    }
  }

  await walk(root, new Set([rootReal]));
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, skippedLinks };
}

/** The SHA-256 of a file, as 64 lower-case hex characters, read as a stream. */
export function hashFile(abs) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(abs);
    stream.on("error", reject);
    stream.on("data", chunk => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/**
 * Adds hash and type to each file, $HASHES_AT_ONCE at a time.
 * $progress(done, total) after each one.
 *
 * @param {{path: string, abs: string, size: number}[]} files
 * @param {(done: number, total: number) => void} progress
 */
export async function fingerprint(files, progress) {
  /** @type {{path: string, abs: string, size: number, hash: string, type: string|null}[]} */
  const out = new Array(files.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      out[index] = { ...file, hash: await hashFile(file.abs), type: typeOf(file.path) };
      progress(++done, files.length);
    }
  }
  await Promise.all(Array.from({ length: Math.min(HASHES_AT_ONCE, files.length) }, worker));
  return out;
}
