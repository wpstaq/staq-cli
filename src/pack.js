// @ts-check
// `staq pack <folder>`: finds the project's functions (api/ and Next.js route
// handlers), joins each with the packages it uses and writes them to
// <folder>/_functions/, from where Staq runs them at /api/…. It runs in the
// project's folder, starts none of its code and talks to nobody but npm, once,
// for esbuild.
//
// What lands in _functions/:
//   checkout.js, orders/[id].js   one file per address
//   _shared/…                     what several of them use, once
//   index.json                    each one's address, methods and key names

import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { VERSION } from "./config.js";
import { displayFolder } from "./deploy.js";
import { StaqError, usage } from "./errors.js";
import { esbuild } from "./esbuild.js";
import { count, size } from "./output.js";

const FOLDER = "_functions";
/** The name each function's own entry has while esbuild joins the files. */
const ENTRY = "staq-entry/";
const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const KEY = /^[A-Z][A-Z0-9_]{0,39}$/;
const CODE_FILE = /\.(?:js|mjs|ts)$/;
const NOT_CODE = /(?:\.d\.ts|\.(?:test|spec)\.(?:js|mjs|ts))$/;
/** Staq's limits, said here too so a build fails before the upload does. */
const LIMITS = { functions: 50, bytes: 10 * 1024 * 1024, path: 100 };

/** Packages that start a program or a browser, which a function can't. */
const REFUSED = new Map([
  ["sharp", "Resize images before you upload them, or use an image service with a web API"],
  ["canvas", "Use a service with a web API"],
  ["@prisma/client", "Use a database service's own web client, such as @neondatabase/serverless or @supabase/supabase-js"],
  ["better-sqlite3", "Use a database service with a web API"],
  ["sqlite3", "Use a database service with a web API"],
  ["bcrypt", "Use bcryptjs"],
  ["argon2", "Use @noble/hashes"],
  ["puppeteer", "Use a browser service with a web API"],
  ["playwright", "Use a browser service with a web API"]
]);
/** Packages that open a connection of their own: Staq's functions only make https calls. */
const CONNECTS = new Map([
  ["nodemailer", "send email through a service with a web API, such as Resend or Postmark"],
  ["pg", "use the database's web client, such as @neondatabase/serverless"],
  ["postgres", "use the database's web client, such as @neondatabase/serverless"],
  ["mysql", "use a database with a web client"],
  ["mysql2", "use a database with a web client, such as @planetscale/database"],
  ["mongodb", "use a database with a web API"],
  ["mongoose", "use a database with a web API"],
  ["redis", "use a Redis with a web API, such as @upstash/redis"],
  ["ioredis", "use a Redis with a web API, such as @upstash/redis"]
]);
/** Node's modules a function has no use for: there is no disk and no other program. */
const NO_DISK = new Set(["fs", "fs/promises", "child_process", "worker_threads", "cluster"]);
/** Next.js calls that need a running Next.js. */
const NEXT_ONLY = new Map([
  ["next/headers", "Read them from the request: request.headers, request.cookies"],
  ["next/cache", "A function keeps nothing between calls"],
  ["next/navigation", "Answer with Response.redirect(url)"]
]);

/**
 * Packages built for Node ask for some of its modules with require(). The
 * name has to be an error's code when it isn't there, as in Node: packages
 * look for optional ones that way. On globalThis, not a const: a package may
 * declare a require of its own.
 */
const BANNER = 'import{createRequire as __staqRequire}from"node:module";globalThis.require??=(r=>n=>{try{return r(n)}catch(e){if(e&&!e.code)e.code="MODULE_NOT_FOUND";throw e}})(__staqRequire("/"));';

/**
 * @typedef {{file: string, abs: string, route: string, next: boolean, methods: string[]}} Found
 */

/**
 * @param {{folder: string, cwd?: string}} options
 * @param {ReturnType<import("./output.js").createOutput>} out
 */
export async function pack(options, out) {
  const project = resolve(options.cwd ?? process.cwd());
  const site = resolve(project, options.folder);
  const info = await stat(site).catch(() => null);
  if (info === null || !info.isDirectory()) {
    throw usage(options.folder + " is not a folder. Build the website first, then pack into the folder it wrote: staq pack dist");
  }
  await clearEarlier(site, options.folder);

  const { candidates, skipped, pages } = await findFiles(project, site);
  if (pages.length > 0) {
    throw new StaqError(pages[0] + " is an API route in Next.js's older form, which staq pack doesn't take yet. Move it to app/api/<name>/route.ts, or to a plain api/ folder at the top of the project.", { code: "pack_pages_api", guide: "functions#nextjs" });
  }
  if (candidates.length === 0) {
    out.ok("no functions: no file under api/ or app/api/ exports GET, POST or another method");
    return { ok: true, folder: options.folder, functions: [], skipped, warnings: [], bytes: 0 };
  }
  const build = await esbuild(out);
  const { found, left } = await readMethods(build, project, candidates);
  skipped.push(...left);
  const inside = found.find(item => item.abs.startsWith(site + sep));
  if (inside !== undefined) {
    throw new StaqError(inside.file + " is inside " + displayFolder(options.folder) + ", the folder you deploy: everyone could read your code. Keep the pages in a folder of their own, such as site/, and api/ next to it. Then: staq pack site", { code: "pack_inside_site", guide: "functions#files" });
  }
  for (const item of skipped) {
    out.warn(item.file + " is not a function: " + item.reason);
  }
  if (found.length === 0) {
    out.ok("no functions: no file under api/ or app/api/ exports GET, POST or another method");
    return { ok: true, folder: options.folder, functions: [], skipped, warnings: [], bytes: 0 };
  }
  checkRoutes(found);

  const { outputs, inputs, warnings } = await bundle(build, project, found);
  const keys = await keyNames(build, project, found, inputs);
  const functions = found.map(item => ({ route: item.route, address: address(item.route), file: item.file, methods: item.methods, keys: keys.get(item.route) ?? [] }));
  const bytes = outputs.reduce((sum, file) => sum + file.contents.byteLength, 0);
  if (bytes > LIMITS.bytes) {
    throw new StaqError("The functions are " + size(bytes) + " together; at most " + size(LIMITS.bytes) + " fit. The largest packages: " + largest(inputs) + ". Instead of a large one, call its service's web API with fetch().", { code: "functions_too_large", guide: "functions#limits" });
  }

  await write(site, outputs, functions);
  for (const text of warnings) {
    out.warn(text);
  }
  out.ok(displayFolder(options.folder) + FOLDER + "/: " + count(functions.length, "function") + ", " + size(bytes));
  for (const item of functions) {
    out.say("  " + item.address + "  " + item.methods.join(", ") + (item.keys.length > 0 ? "  keys: " + item.keys.join(", ") : ""));
  }
  if (functions.some(item => item.keys.length > 0)) {
    out.dim("  Save the keys in Staq › Files › Functions, if they aren't there yet.");
  }

  return { ok: true, folder: options.folder, functions, skipped, warnings, bytes };
}

// ---------------------------------------------------------------------------
// Finding them
// ---------------------------------------------------------------------------

/**
 * The files that may be functions, by where they are and what they are
 * called. Whether each one is one is read from its code (readMethods).
 */
async function findFiles(project, site) {
  /** @type {{file: string, abs: string, route: string, next: boolean}[]} */
  const candidates = [];
  /** @type {{file: string, reason: string}[]} */
  const skipped = [];
  const pages = [];
  const name = abs => relative(project, abs).split(sep).join("/");

  for (const abs of await walk(join(project, "api"))) {
    const file = name(abs);
    const parts = file.slice("api/".length).split("/");
    if (!CODE_FILE.test(file) || NOT_CODE.test(file) || parts.some(part => part.startsWith("_"))) {
      continue;
    }
    candidates.push({ file, abs, route: parts.join("/").replace(CODE_FILE, ""), next: false });
  }
  for (const folder of ["app", "src/app"]) {
    for (const abs of await walk(join(project, folder))) {
      if (!/^route\.(?:js|ts)$/.test(abs.split(sep).pop() ?? "")) {
        continue;
      }
      // What Next.js leaves out of an address: (group) folders.
      const parts = name(abs).slice(folder.length + 1).split("/").slice(0, -1).filter(part => !/^\([^.)][^)]*\)$/.test(part));
      if (parts[0] !== "api" || parts.some(part => part.startsWith("_"))) {
        continue;
      }
      candidates.push({ file: name(abs), abs, route: parts.slice(1).join("/") || "index", next: true });
    }
  }
  for (const folder of ["pages/api", "src/pages/api"]) {
    for (const abs of await walk(join(project, folder))) {
      // A built website can hold a folder of that name.
      if (CODE_FILE.test(abs) && !NOT_CODE.test(abs) && !abs.startsWith(site + sep)) {
        pages.push(name(abs));
      }
    }
  }
  return { candidates, skipped, pages };
}

async function walk(folder) {
  /** @type {string[]} */
  const files = [];
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === FOLDER) {
      continue;
    }
    const abs = join(folder, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walk(abs));
    } else if (entry.isFile()) {
      files.push(abs);
    }
  }
  return files;
}

/** Which candidates export a method, read from the code without running it. */
async function readMethods(build, project, candidates) {
  /** @type {Found[]} */
  const found = [];
  const left = [];
  for (const item of candidates) {
    const result = await run(project, () => build.build({
      absWorkingDir: project, entryPoints: [item.abs], outdir: join(project, FOLDER), bundle: false,
      write: false, metafile: true, format: "esm", logLevel: "silent", jsx: "automatic"
    }));
    const names = Object.values(result.metafile.outputs).flatMap(output => output.exports ?? []);
    const code = new TextDecoder().decode(result.outputFiles[0].contents);
    const methods = METHODS.filter(method => names.includes(method));
    if (methods.length === 0) {
      left.push({
        file: item.file,
        reason: names.includes("default") || /\bmodule\.exports\b/.test(code)
          ? "it has one handler for every method. Rename it to the method it answers: export async function POST(request) { … }"
          : "it exports no GET, POST or another method"
      });
      continue;
    }
    if (item.next && methods.length === 1 && methods[0] === "GET" && /\bdynamic\s*=\s*["'`]force-static["'`]/.test(code)) {
      left.push({ file: item.file, reason: "Next.js writes its answer as a file at build (force-static)" });
      continue;
    }
    found.push({ ...item, methods });
  }
  return { found, left };
}

/** The rules Staq has for an address, said here with the project's file. */
function checkRoutes(found) {
  if (found.length > LIMITS.functions) {
    throw new StaqError("The project has " + found.length + " functions; at most " + LIMITS.functions + " fit.", { code: "functions_too_many", guide: "functions#limits" });
  }
  const at = new Map();
  for (const item of found) {
    const parts = item.route.split("/");
    const problem = item.route.length > LIMITS.path
      ? "its address is longer than " + LIMITS.path + " characters"
      : parts.some(part => part.startsWith("[...") || part.startsWith("[["))
        ? "an address with an open number of parts ([...name]) isn't supported. Use one [name]"
        : parts.some(part => !/^(?:\[[A-Za-z_][A-Za-z0-9_]*\]|[A-Za-z0-9][A-Za-z0-9_.-]*)$/.test(part))
          ? "each part of its address has letters, digits, \"-\", \"_\" and \".\" only, and starts with a letter or digit"
          : parts.filter(part => part.startsWith("[")).length > 1
            ? "an address has at most one [name]"
            : parts.slice(0, -1).includes("index") ? "a folder can't be named index" : null;
    if (problem !== null) {
      throw new StaqError(item.file + " can't be a function: " + problem + ".", { code: "function_path_invalid", guide: "functions#files" });
    }
    const place = address(item.route).replace(/\[[^\]]+\]/g, "[]");
    if (at.has(place)) {
      throw new StaqError(at.get(place) + " and " + item.file + " answer the same address, " + address(item.route) + ". Remove or rename one.", { code: "function_routes_clash", guide: "functions#files" });
    }
    at.set(place, item.file);
  }
}

function address(route) {
  return ("/api/" + route.replace(/(^|\/)index$/, "")).replace(/\/$/, "");
}

// ---------------------------------------------------------------------------
// Joining them with their packages
// ---------------------------------------------------------------------------

/**
 * One file per function, and what several use once, in _shared/.
 *
 * @param {Found[]} found
 */
async function bundle(build, project, found) {
  const problems = [];
  /** @type {Set<string>} */
  const warnings = new Set();
  const own = path => path !== "" && !path.split(sep).includes("node_modules");
  const say = path => relative(project, path).split(sep).join("/");
  const entries = new Map(found.map(item => [ENTRY + item.route, item]));

  const result = await run(project, () => build.build({
    absWorkingDir: project,
    entryPoints: found.map(item => ({ in: ENTRY + item.route, out: item.route })),
    outdir: join(project, FOLDER),
    write: false,
    metafile: true,
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "es2024",
    conditions: ["workerd", "worker"],
    chunkNames: "_shared/[name]-[hash]",
    minifyWhitespace: true,
    minifySyntax: true,
    keepNames: true,
    external: ["cloudflare:*"],
    // A function has no folder; packages only join these to a name.
    define: { "process.env.NODE_ENV": '"production"', __dirname: '"/"', __filename: '"/index.js"', "import.meta.url": '"file:///index.js"' },
    // Next.js's own tsconfig says "preserve", which leaves JSX in the code.
    jsx: "automatic",
    banner: { js: BANNER },
    legalComments: "none",
    logLevel: "silent",
    plugins: [{
      name: "staq",
      setup(on) {
        on.onResolve({ filter: /^staq-entry\// }, args => ({ path: args.path, namespace: "staq" }));
        on.onLoad({ filter: /.*/, namespace: "staq" }, args => {
          const item = /** @type {Found} */ (entries.get(args.path));
          return { contents: item.next ? nextEntry(item) : "export { " + item.methods.join(", ") + " } from " + JSON.stringify(item.abs) + ";", resolveDir: dirname(item.abs), loader: "js" };
        });
        // It refuses to load outside a server, and a function is one.
        on.onResolve({ filter: /^server-only$/ }, () => ({ path: "server-only", namespace: "staq-empty" }));
        on.onLoad({ filter: /.*/, namespace: "staq-empty" }, () => ({ contents: "", loader: "js" }));
        on.onResolve({ filter: /^[^./]/ }, args => {
          if (args.namespace === "staq" || args.kind === "entry-point") {
            return undefined;
          }
          const bare = args.path.replace(/^node:/, "");
          const name = bare.split("/").slice(0, bare.startsWith("@") ? 2 : 1).join("/");
          const mine = own(args.importer);
          if (REFUSED.has(name) && (mine || name !== "sharp")) {
            problems.push(say(args.importer) + " uses " + name + ", which needs a program of its own and can't run in a function. " + REFUSED.get(name) + ".");
          } else if (mine && CONNECTS.has(name)) {
            warnings.add(say(args.importer) + " uses " + name + ", which opens a connection of its own. Functions only make https calls, so it will fail: " + CONNECTS.get(name) + ".");
          } else if (mine && NO_DISK.has(bare)) {
            problems.push(say(args.importer) + " uses " + args.path + ", but a function has no disk and starts no programs. Import a data file instead: import data from \"./data.json\".");
          } else if (mine && NEXT_ONLY.has(bare.replace(/\.js$/, ""))) {
            problems.push(say(args.importer) + " uses " + bare + ", which needs a running Next.js. " + NEXT_ONLY.get(bare.replace(/\.js$/, "")) + ".");
          }
          return undefined;
        });
      }
    }]
  }), problems);

  if (problems.length > 0) {
    throw new StaqError([...new Set(problems)].slice(0, 5).join("\n  "), { code: "pack_package", guide: "functions#packages" });
  }
  const outputs = result.outputFiles.map(file => ({ path: relative(join(project, FOLDER), file.path).split(sep).join("/"), contents: file.contents }));
  return { outputs, inputs: result.metafile, warnings: [...warnings] };
}

/** A Next.js handler reads request.nextUrl and request.cookies, so it gets Next.js's own request. */
function nextEntry(item) {
  return "import * as route from " + JSON.stringify(item.abs) + ";\n"
    + "import { NextRequest } from \"next/server\";\n"
    + item.methods.map(method => "export const " + method + " = (request, context) => route." + method + "(new NextRequest(request), context);").join("\n");
}

/** Runs an esbuild call; its errors become one sentence with the file and line. */
async function run(project, work, problems = []) {
  try {
    return await work();
  } catch (error) {
    if (problems.length > 0) {
      throw new StaqError([...new Set(problems)].slice(0, 5).join("\n  "), { code: "pack_package", guide: "functions#packages" });
    }
    const errors = error && typeof error === "object" && Array.isArray(/** @type {any} */ (error).errors) ? /** @type {any} */ (error).errors : null;
    if (errors === null || errors.length === 0) {
      throw error;
    }
    const lines = errors.slice(0, 3).map(item => {
      const where = item.location ? item.location.file + (item.location.line ? " (line " + item.location.line + ")" : "") + ": " : "";
      const missing = /^Could not resolve "([^"]+)"/.exec(item.text);
      if (missing && !/^[./]/.test(missing[1])) {
        return where + missing[1] + " isn't installed. Install the project's packages before staq pack (npm ci).";
      }
      if (/No loader is configured for "\.node"/.test(item.text)) {
        return where + "this package needs a program of its own and can't run in a function.";
      }
      return where + item.text;
    });
    throw new StaqError("The functions could not be packed. " + lines.join("\n  "), { code: "pack_failed", guide: "functions#packages" });
  }
}

// ---------------------------------------------------------------------------
// What each one needs
// ---------------------------------------------------------------------------

/**
 * The keys the project's own code names, per function. A package names
 * settings of its own; those are not listed.
 *
 * @param {Found[]} found
 */
async function keyNames(build, project, found, metafile) {
  /** @type {Map<string, string[]>} */
  const inFile = new Map();
  const own = path => !path.startsWith("staq") && !path.split("/").includes("node_modules");
  const read = async path => {
    const known = inFile.get(path);
    if (known !== undefined) {
      return known;
    }
    let names = [];
    if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) {
      const text = await readFile(join(project, path), "utf8");
      // Written again by esbuild, so a name in a comment doesn't count.
      const code = (await build.transform(text, { loader: /\.[cm]?js$/.test(path) ? "jsx" : path.endsWith("x") ? "tsx" : "ts", jsx: "automatic", minifyWhitespace: true })).code;
      if (/\bimport\{[^}]*\bafter\b[^}]*\}from["']next\/server["']/.test(code)) {
        throw new StaqError(path + " uses after() from next/server, which needs a running Next.js. Do the work before you answer.", { code: "pack_package", guide: "functions#nextjs" });
      }
      names = [...code.matchAll(/\bprocess\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[["'`]([A-Za-z_][A-Za-z0-9_]*)["'`]\])/g)].map(match => match[1] ?? match[2]);
      for (const [, list] of code.matchAll(/\{([^{}]*)\}=process\.env\b(?!\.|\[)/g)) {
        names.push(...list.split(",").map(part => part.split(/[:=]/)[0].trim()));
      }
    }
    inFile.set(path, names);
    return names;
  };

  /** @type {Map<string, string[]>} */
  const keys = new Map();
  for (const item of found) {
    const names = new Set();
    const seen = new Set();
    // esbuild lists an input as <namespace>:<path>.
    const queue = ["staq:" + ENTRY + item.route];
    while (queue.length > 0) {
      const path = /** @type {string} */ (queue.pop());
      if (seen.has(path)) {
        continue;
      }
      seen.add(path);
      if (own(path)) {
        for (const name of await read(path)) {
          names.add(name);
        }
      }
      for (const link of metafile.inputs[path]?.imports ?? []) {
        if (!link.external && metafile.inputs[link.path]) {
          queue.push(link.path);
        }
      }
    }
    names.delete("NODE_ENV");
    const wrong = [...names].find(name => !KEY.test(name));
    if (wrong !== undefined) {
      throw new StaqError(item.file + " reads process.env." + wrong + ". A key's name in Staq has capital letters, digits and _ only, starts with a letter and is at most 40 long: rename it.", { code: "pack_key_name", guide: "functions#keys" });
    }
    keys.set(item.route, [...names].sort());
  }
  return keys;
}

function largest(metafile) {
  /** @type {Map<string, number>} */
  const sizes = new Map();
  for (const output of Object.values(metafile.outputs)) {
    for (const [path, part] of Object.entries(output.inputs)) {
      const at = path.lastIndexOf("node_modules/");
      const name = at === -1 ? "your own code" : path.slice(at + "node_modules/".length).split("/").slice(0, path.slice(at + 13).startsWith("@") ? 2 : 1).join("/");
      sizes.set(name, (sizes.get(name) ?? 0) + part.bytesInOutput);
    }
  }
  return [...sizes].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, bytes]) => name + " " + size(bytes)).join(", ");
}

// ---------------------------------------------------------------------------
// Writing them
// ---------------------------------------------------------------------------

/** Deletes what an earlier pack wrote; files written by hand are left, and stop it. */
async function clearEarlier(site, folder) {
  const target = join(site, FOLDER);
  const info = await stat(target).catch(() => null);
  if (info === null) {
    return;
  }
  const index = await readFile(join(target, "index.json"), "utf8").then(JSON.parse, () => null);
  if (index === null || typeof index.made_by !== "string") {
    throw new StaqError(displayFolder(folder) + FOLDER + "/ has files staq pack didn't write. Move your own functions to api/ at the top of the project, or deploy without staq pack.", { code: "pack_folder_taken", guide: "functions#files" });
  }
  await rm(target, { recursive: true, force: true });
}

async function write(site, outputs, functions) {
  const target = join(site, FOLDER);
  for (const file of outputs) {
    const abs = join(target, file.path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.contents);
  }
  const about = Object.fromEntries(functions.map(item => [item.route + ".js", { address: item.address, methods: item.methods, keys: item.keys }]));
  await writeFile(join(target, "index.json"), JSON.stringify({ made_by: "@wpstaq/cli " + VERSION, functions: about }, null, 2) + "\n");
}
