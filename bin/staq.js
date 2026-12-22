#!/usr/bin/env node
// The `staq` command. Checks the Node version before anything else loads,
// so an old Node gets a sentence instead of a syntax error.

const major = Number(process.versions.node.split(".")[0]);
if (!(major >= 22)) {
  process.stderr.write("The Staq CLI needs Node.js 22 or newer. This is Node.js " + process.versions.node + ".\n");
  process.exit(2);
}

const { main } = await import("../src/main.js");
process.exitCode = await main(process.argv.slice(2));
