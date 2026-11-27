import { MCP_VERSION, SERVER_NAME } from "./constants.js";
import { createServer, UNTRUSTED_HINT } from "./protocol.js";
import { loadSdk } from "./sdk.js";
import { buildTools, formatError } from "./tools.js";

const HELP = `apidly-mcp ${MCP_VERSION}: Model Context Protocol server for Apidly Cloud (stdio)

Usage: apidly-mcp [--allow-writes] [--max-hourly-usd N] [--read-only] [--base-url URL]

  By default only the tools that read are offered: nothing can be launched, stopped, deleted or paid.

  --allow-writes      also offer the tools that change things (launch, start, stop, restart, destroy, labels, alerts,
                      schedules, SSH keys, top-up links). Money-spending and destructive ones still need confirm=true.
  --max-hourly-usd N  refuse any launch whose quoted price per running hour is above N US dollars
  --read-only         offer only the tools that read, even with --allow-writes
  --base-url URL      API address (default https://apidly.com; env APIDLY_API_URL)
  --version           print the version
  --help              this text

Environment:
  APIDLY_API_KEY             the API key to act with (required). Use a read-only key to make changes impossible.
  APIDLY_MCP_ALLOW_WRITES    1 or true: same as --allow-writes
  APIDLY_MCP_MAX_HOURLY_USD  same as --max-hourly-usd
  APIDLY_MCP_READ_ONLY       1 or true: same as --read-only

The server speaks JSON-RPC on stdin and stdout; logs go to stderr and never contain the key.
`;

/**
 * @param {string[]} argv
 * @param {{ env?: NodeJS.ProcessEnv, stdin?: NodeJS.ReadableStream, stdout?: { write: (s: string) => unknown }, stderr?: { write: (s: string) => unknown }, fetch?: typeof fetch }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv, io = {}) {
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const on = (/** @type {unknown} */ v) =>
    ["1", "true", "yes"].includes(String(v ?? "").toLowerCase());
  let readOnly = on(env.APIDLY_MCP_READ_ONLY);
  let allowWrites = on(env.APIDLY_MCP_ALLOW_WRITES);
  /** @type {string | undefined} */
  let maxHourly = env.APIDLY_MCP_MAX_HOURLY_USD || undefined;
  /** @type {string | undefined} */
  let baseUrl;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      stdout.write(HELP);
      return 0;
    }
    if (a === "--version" || a === "-v") {
      stdout.write(`${MCP_VERSION}\n`);
      return 0;
    }
    if (a === "--read-only") {
      readOnly = true;
    } else if (a === "--allow-writes") {
      allowWrites = true;
    } else if (a === "--max-hourly-usd") {
      maxHourly = argv[++i];
      if (!maxHourly) {
        stderr.write("apidly-mcp: --max-hourly-usd needs a value\n");
        return 2;
      }
    } else if (a === "--base-url") {
      baseUrl = argv[++i];
      if (!baseUrl) {
        stderr.write("apidly-mcp: --base-url needs a value\n");
        return 2;
      }
    } else {
      stderr.write(`apidly-mcp: unknown option ${a}\n${HELP}`);
      return 2;
    }
  }
  /** @type {number | undefined} */
  let maxHourlyUsd;
  if (maxHourly !== undefined) {
    maxHourlyUsd = Number(maxHourly);
    if (!(/^\d{1,7}(\.\d{1,6})?$/.test(maxHourly) && maxHourlyUsd > 0)) {
      stderr.write(
        "apidly-mcp: --max-hourly-usd needs a positive US dollar amount such as 1.50\n"
      );
      return 2;
    }
  }
  const writes = allowWrites && !readOnly;
  const apiKey = (env.APIDLY_API_KEY ?? "").trim();
  if (!apiKey) {
    stderr.write(
      "apidly-mcp: set APIDLY_API_KEY (create a key in the console under API keys).\n"
    );
    return 2;
  }
  const { Apidly } = await loadSdk();
  const opts = {
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(io.fetch ? { fetch: io.fetch } : {}),
  };
  const client = new Apidly(opts);
  // Changes go through a client that never retries: a lost answer is reported to the model, never repeated blindly.
  const writeClient = new Apidly({ ...opts, maxRetries: 0 });
  const server = createServer({
    name: SERVER_NAME,
    version: MCP_VERSION,
    tools: buildTools(client, {
      readOnly,
      allowWrites: writes,
      writeClient,
      ...(maxHourlyUsd === undefined ? {} : { maxHourlyUsd }),
    }),
    // The key never reaches the model, even if an error's text were to carry it.
    formatError: (e) =>
      apiKey.length >= 8
        ? formatError(e).split(apiKey).join("[api key]")
        : formatError(e),
    instructions: `${
      writes
        ? `Manage an Apidly Cloud account. Tools that spend money or stop or delete things need confirm=true; tell the person the price (quote_launch) and ask before setting it. Never pay: create_topup_link only returns a link for the person.${maxHourlyUsd === undefined ? "" : ` Launches above $${maxHourlyUsd}/h are refused.`}`
        : "Read-only access to an Apidly Cloud account: plans, templates, servers, logs, usage, balance and endpoints. Changes are off; the person can start the server with --allow-writes to allow them."
    } ${UNTRUSTED_HINT}`,
  });
  stderr.write(
    `apidly-mcp ${MCP_VERSION} ready${writes ? ` (writes allowed${maxHourlyUsd === undefined ? "" : `, launches up to $${maxHourlyUsd}/h`})` : " (read-only)"}\n`
  );
  await server.serve(io.stdin ?? process.stdin, stdout);
  return 0;
}
