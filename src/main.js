// @ts-check
// The commands: login, logout, deploy, pack, report-failure. Answers the exit code.

import { parseArgs } from "node:util";
import { login, logout } from "./auth.js";
import { ciMode, deployFromCi, reportFailure } from "./ci.js";
import { EXIT, VERSION, apiUrl } from "./config.js";
import { deploy } from "./deploy.js";
import { StaqError, usage } from "./errors.js";
import { createOutput } from "./output.js";
import { pack } from "./pack.js";

const HELP = `Staq CLI ${VERSION}: deploy a built website to Staq.

Usage:
  staq login                         Sign this computer in (opens your browser once)
  staq logout                        Sign this computer out
  staq deploy <folder> --site <id>   Upload a built folder and make it live
  staq pack <folder>                 Put the project's functions (api/) into the built
                                     folder, before staq deploy
  staq report-failure --site <id>    In CI: tell Staq the build failed

Deploy options:
  --site <id>      The website's ID, as Staq's dashboard shows it (required)
  --staging        Deploy to the website's staging site (not in CI)
  --live           On a website with its own domain, make the release live
                   without asking (otherwise it stops at ready; not in CI)
  --without-functions
                   Go live although the live website has functions and this
                   folder has none (not in CI)
  --note <text>    A note on the release, shown in Files › Releases
  --json           Print one JSON answer, nothing else

Login options:
  --no-browser     Print the sign-in address without opening a browser

In CI (deploys from Git), the CLI signs in with STAQ_DEPLOY_TOKEN when it is
set, else with GitHub's run identity (permissions: id-token: write), and Staq
picks the live or staging site from the branch.

Run your build first (npm run build): the CLI uploads finished files only.
Exit codes: 0 done, 1 refused, 2 wrong usage, 3 not signed in.
Guide and source: https://www.npmjs.com/package/@wpstaq/cli`;

/** @param {string[]} argv */
export async function main(argv) {
  const json = argv.includes("--json");
  const out = createOutput({ json });
  try {
    return await run(argv, out);
  } catch (error) {
    out.endProgress();
    const known = error instanceof StaqError;
    const message = known ? error.message : "The Staq CLI failed: " + (error instanceof Error ? error.message : String(error));
    const exit = known ? error.exit : EXIT.REFUSED;
    if (json) {
      out.result({
        ok: false,
        error: message,
        code: known ? error.code : "cli_failed",
        guide: known ? error.guide : null,
        ...(known && error.status ? { status: error.status } : {}),
        ...(known ? error.extra : {})
      });
    } else {
      out.fail(message);
      if (known && error.guide) {
        const [topic, section] = error.guide.split("#");
        out.dim("  Staq's guide: " + topic + (section ? " › " + section.replace(/-/g, " ") : ""));
      }
      if (exit === EXIT.USAGE) {
        out.dim("  Run `staq --help` for the commands.");
      }
    }
    return exit;
  }
}

async function run(argv, out) {
  const [command, ...rest] = argv;
  if (command === undefined || command === "--help" || command === "-h" || command === "help") {
    process.stdout.write(HELP + "\n");
    return command === undefined ? EXIT.USAGE : EXIT.OK;
  }
  if (command === "--version" || command === "-v") {
    process.stdout.write(VERSION + "\n");
    return EXIT.OK;
  }

  if (command === "login") {
    const { values } = parse(rest, { "no-browser": { type: "boolean" }, json: { type: "boolean" } }, false);
    await login({ browser: !values["no-browser"], say: text => (out.json ? process.stderr.write(text + "\n") : out.say(text)) });
    out.ok("signed in to Staq" + (apiUrl() !== "https://api.wpstaq.com" ? " (" + apiUrl() + ")" : "") + ". This computer is listed in Account › Connected Apps.");
    out.result({ ok: true, api: apiUrl() });
    return EXIT.OK;
  }

  if (command === "logout") {
    parse(rest, { json: { type: "boolean" } }, false);
    const done = await logout();
    if (!done.wasSignedIn) {
      out.ok("not signed in on this computer");
    } else if (done.revoked) {
      out.ok("signed out: Staq ended this computer's sign-in");
    } else {
      out.warn("signed out on this computer, but Staq could not be reached to end the sign-in. Disconnect it in Account › Connected Apps.");
    }
    out.result({ ok: true, was_signed_in: done.wasSignedIn, revoked: done.revoked });
    return EXIT.OK;
  }

  if (command === "deploy") {
    const { values, positionals } = parse(rest, {
      site: { type: "string" },
      staging: { type: "boolean" },
      live: { type: "boolean" },
      "without-functions": { type: "boolean" },
      note: { type: "string" },
      json: { type: "boolean" }
    }, true);
    if (positionals.length !== 1) {
      throw usage("Name one folder: staq deploy dist --site <id>");
    }
    if (typeof values.site !== "string" || values.site === "") {
      throw usage("Name the website: staq deploy " + positionals[0] + " --site <id>");
    }
    const options = {
      folder: positionals[0],
      site: values.site,
      staging: values.staging === true,
      live: values.live === true,
      withoutFunctions: values["without-functions"] === true,
      note: typeof values.note === "string" && values.note.trim() !== "" ? values.note.trim() : null
    };
    // A laptop sets none of the CI's variables: ciMode() is null and the
    // deploy is the laptop's, unchanged.
    const ci = ciMode();
    const result = ci !== null ? await deployFromCi(ci, options, out) : await deploy(options, out);
    out.result(result);
    return EXIT.OK;
  }

  if (command === "pack") {
    const { positionals } = parse(rest, { json: { type: "boolean" } }, true);
    if (positionals.length !== 1) {
      throw usage("Name the folder your build wrote: staq pack dist");
    }
    out.result(await pack({ folder: positionals[0] }, out));
    return EXIT.OK;
  }

  if (command === "report-failure") {
    const { values, positionals } = parse(rest, { site: { type: "string" }, json: { type: "boolean" } }, true);
    if (positionals.length !== 0) {
      throw usage("report-failure takes no folder: staq report-failure --site <id>");
    }
    if (typeof values.site !== "string" || values.site === "") {
      throw usage("Name the website: staq report-failure --site <id>");
    }
    const result = await reportFailure({ site: values.site }, out);
    out.result(result);
    // The report went through, and the build still failed: exit 1, so the
    // deploy job shows red and a pipeline that runs it fails.
    return EXIT.REFUSED;
  }

  throw usage("Unknown command: " + command + ".");
}

/**
 * @param {string[]} args
 * @param {import("node:util").ParseArgsConfig["options"]} options
 * @param {boolean} allowPositionals
 */
function parse(args, options, allowPositionals) {
  try {
    return parseArgs({ args, options, allowPositionals, strict: true });
  } catch (error) {
    throw usage(error instanceof Error ? error.message : String(error));
  }
}

