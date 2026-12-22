// @ts-check
// One error type for everything the CLI reports: a sentence for the person,
// Staq's refusal code and guide topic when it sent them, and the exit code.

import { EXIT } from "./config.js";

export class StaqError extends Error {
  /**
   * @param {string} message
   * @param {{exit?: number, code?: string|null, guide?: string|null, status?: number|null, extra?: Record<string, unknown>}} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.exit = options.exit ?? EXIT.REFUSED;
    this.code = options.code ?? null;
    this.guide = options.guide ?? null;
    this.status = options.status ?? null;
    this.extra = options.extra ?? {};
  }
}

/** Wrong usage: exit 2. */
export function usage(message) {
  return new StaqError(message, { exit: EXIT.USAGE, code: "usage" });
}

/** Not signed in, or the sign-in ended: exit 3. */
export function signedOut(message) {
  return new StaqError(message, { exit: EXIT.SIGNED_OUT, code: "signed_out" });
}
