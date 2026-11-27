import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/**
 * Ask one question on the terminal. With `secret` the typed text is not echoed.
 * Returns "" when stdin is not a terminal and has no data.
 * @param {string} question
 * @param {{ secret?: boolean, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [opts]
 */
export function ask(question, opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stderr;
  return new Promise((resolve) => {
    output.write(question);
    let muted = false;
    const sink = new Writable({
      write(chunk, _enc, cb) {
        if (!muted) {
          output.write(chunk);
        }
        cb();
      },
    });
    const rl = createInterface({
      input,
      output: sink,
      terminal: Boolean(opts.secret && /** @type {any} */ (input).isTTY),
    });
    muted = Boolean(opts.secret);
    let answered = false;
    rl.question("", (answer) => {
      answered = true;
      if (opts.secret) {
        output.write("\n");
      }
      rl.close();
      resolve(answer.trim());
    });
    rl.on("close", () => {
      if (!answered) {
        resolve("");
      }
    });
  });
}

/** @param {NodeJS.ReadableStream} stream */
export async function readAll(stream) {
  let text = "";
  for await (const chunk of stream) {
    text += chunk;
  }
  return text;
}
