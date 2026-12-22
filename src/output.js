// @ts-check
// What the person sees. Lines go to stdout; the one-line progress goes to
// stderr, only in a terminal. With --json nothing is printed until the one
// JSON answer at the end.

/** @param {{json: boolean}} options */
export function createOutput({ json }) {
  const color = !json && Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const paint = (code, text) => (color ? "\u001b[" + code + "m" + text + "\u001b[0m" : text);
  const live = !json && Boolean(process.stderr.isTTY);
  let progressShown = false;

  const clear = () => {
    if (progressShown) {
      process.stderr.write("\r\u001b[2K");
      progressShown = false;
    }
  };
  const line = text => {
    if (json) {
      return;
    }
    clear();
    process.stdout.write(text + "\n");
  };

  return {
    json,
    ok: text => line(paint("32", "✓") + " " + text),
    fail: text => line(paint("31", "✗") + " " + text),
    warn: text => line(paint("33", "!") + " " + text),
    say: text => line(text),
    dim: text => line(paint("2", text)),
    progress: text => {
      if (live) {
        process.stderr.write("\r\u001b[2K" + text);
        progressShown = true;
      }
    },
    endProgress: clear,
    /** The one JSON answer of --json. */
    result: value => {
      if (json) {
        process.stdout.write(JSON.stringify(value, null, 2) + "\n");
      }
    }
  };
}

/** Bytes as people read them. */
export function size(bytes) {
  if (bytes < 1024) {
    return bytes + " B";
  }
  if (bytes < 1024 * 1024) {
    return (bytes / 1024).toFixed(1) + " KB";
  }
  return (bytes / 1024 / 1024).toFixed(1) + " MB";
}

/** "1 file", "22 files". */
export function count(n, word) {
  return n + " " + word + (n === 1 ? "" : "s");
}
