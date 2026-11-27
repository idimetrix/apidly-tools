/**
 * Deprecated error codes an older API may still send, mapped to the current code, so hints and `--json` output use the
 * current one.
 * @type {Readonly<Record<string, string>>}
 */
export const LEGACY_ERROR_CODES = Object.freeze({
  contract_expired: "rental_ended",
});

/** Error carrying the API error envelope: `{ error: { code, message } }`. */
export class ApiError extends Error {
  /**
   * @param {{ status: number, code: string, message: string, retryAfter?: number | null, requestId?: string | null, fields?: { path: string, message: string }[] | null, docsUrl?: string | null, alternatives?: { planId: string, name: string, hourlyPriceMicros: string, hourlyPriceUsd?: string, withinAgreed: boolean }[] | null, raw?: { method: string, url: string, status: number, headers: Record<string, string>, body: string } | null }} p
   */
  constructor(p) {
    super(p.message);
    this.name = "ApiError";
    this.status = p.status;
    this.code = Object.hasOwn(LEGACY_ERROR_CODES, p.code)
      ? /** @type {string} */ (LEGACY_ERROR_CODES[p.code])
      : p.code;
    this.retryAfter = p.retryAfter ?? null;
    this.requestId = p.requestId ?? null;
    /** One entry per invalid field on validation errors. */
    this.fields = p.fields ?? null;
    this.docsUrl = p.docsUrl ?? null;
    /** In-stock plans offered instead (409 `plan_unavailable`). */
    this.alternatives = p.alternatives ?? null;
    /** The HTTP exchange as received, printed by `--debug`. */
    this.raw = p.raw ?? null;
    /** Lines a command adds after the API's sentence, for example the exact command to try instead. */
    /** @type {string[]} */
    this.hints = [];
  }
}

/** The API accepted the connection but did not answer within the request timeout. Exit code 1. */
export class RequestTimeoutError extends Error {
  /** @param {{ url: string, seconds: number, write: boolean }} p */
  constructor(p) {
    super(`No answer from ${p.url} after ${p.seconds} seconds.`);
    this.name = "RequestTimeoutError";
    this.code = "timeout";
    this.seconds = p.seconds;
    /** True for a request that changes something: it may have taken effect before the timeout. */
    this.write = p.write;
  }
}

/** A mistake in how the command was typed. Exit code 2. */
export class UsageError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/** A failure that is not an HTTP error (no key, user declined, ...). Exit code 1. */
export class CliError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = "CliError";
  }
}

/**
 * Not a failure: the command finished and its output is printed, but it ends with this exit code and no error line
 * (`apidly plan --detailed-exitcode` exits 3 when apply would change something).
 */
export class ExitStatus extends Error {
  /** @param {number} code */
  constructor(code) {
    super(`exit code ${code}`);
    this.name = "ExitStatus";
    this.exitCode = code;
  }
}

/**
 * The command to run next, per API error code. The API's own sentence (from its error catalogue) says what happened and
 * usually what to do; this names the CLI command that does it.
 * @type {Record<string, string>}
 */
export const NEXT_STEPS = {
  unauthenticated: "Run `apidly init` to save a working key.",
  insufficient_scope:
    "Create a key with a wider scope in the console under API keys, then run `apidly init`.",
  not_found:
    "Check the id: `apidly status` lists your servers, `apidly <command> --help` the others.",
  invalid_state: "See the current state with `apidly status`.",
  plan_unavailable:
    "See what is in stock with `apidly plans --sort price`, or let `apidly up GOAL` choose.",
  constraint_unavailable:
    "Relax a placement flag, or let `apidly up GOAL` choose a plan that fits.",
  rental_ended:
    "Deploy a new server with `apidly up GOAL`; `apidly status` shows what is still running.",
  template_hardware:
    "Let `apidly up GOAL` choose a plan that fits the template.",
  insufficient_balance:
    "Add credit in the console under Billing, or run `apidly topup 20 --accept-terms`, then try again. `apidly balance` shows what is left.",
  budget_reached: "See or raise the monthly budget with `apidly budget`.",
  too_many_alerts:
    "See your alerts with `apidly alerts` and delete one with `apidly alerts rm ID`.",
  key_limit_reached:
    "Raise or remove this key's monthly limit with `apidly api-keys limit ID --monthly-limit USD|none` (using another key or the console). Servers, endpoints and volumes launched with the key all count toward it.",
  member_limit_reached:
    "This team member reached their monthly spending limit. Servers already running keep running. An owner or admin can raise or remove the limit on the Team page in the console, or you can use another member's key.",
  ownership_debt:
    "Ownership cannot move while this organization owes money. Add credit with `apidly topup 20 --accept-terms` (`apidly balance` shows the balance) until it is zero or above, then try again.",
  owner_debt_elsewhere:
    "The owner of this organization has an unpaid balance on another organization they own. Add credit to that organization in the console (the one you pay from here does not clear it), then try again.",
  no_capacity:
    "No machine is free for this right now. Try again in a few minutes, or let `apidly up GOAL` choose another plan (`apidly plans --sort price` shows what is in stock).",
  invalid_body: "Run the command with --help to see the accepted values.",
  invalid_query: "Run the command with --help to see the accepted values.",
  idempotency_key_reused:
    "Use a new --idempotency-key, or leave it out for a random one.",
  feature_unavailable: "Run `apidly status` to see what your account can use.",
};

/**
 * Readable message for any error thrown by a command.
 * @param {unknown} err
 * @param {{ apiUrl?: string, billingUrl?: string }} [ctx]
 * @returns {string}
 */
export function describeError(err, ctx = {}) {
  if (err instanceof ApiError) {
    const id = err.requestId ? `\n(request id ${err.requestId})` : "";
    // The API's own sentence ends with a full stop (older servers left it off).
    const said = /[.!?]\)?$/.test(err.message)
      ? err.message
      : `${err.message}.`;
    const extra = err.hints.length ? `\n${err.hints.join("\n")}` : "";
    if (err.status === 401) {
      return `${said} Run \`apidly init\` (or \`apidly login\`), or set APIDLY_API_KEY.${extra}${id}`;
    }
    if (err.status === 402 && err.code === "owner_debt_elsewhere") {
      // Adding credit to THIS organization does not clear it: the unpaid balance is on another one the owner has.
      return `${said} (owner_debt_elsewhere)\nNext: ${NEXT_STEPS.owner_debt_elsewhere}${id}`;
    }
    if (err.status === 402) {
      const link = ctx.billingUrl ? ` Add credit: ${ctx.billingUrl}` : "";
      return `Not enough balance. ${said}${link} Or from here: \`apidly topup 20 --accept-terms\`.${id}`;
    }
    if (err.status === 429) {
      const wait = err.retryAfter
        ? ` Retry in ${err.retryAfter} seconds.`
        : " Try again shortly.";
      return `${err.code === "too_many_pending" ? "Too many requests are waiting for review." : "Rate limit reached."}${wait}${id}`;
    }
    if (err.status === 403 && err.code === "org_suspended") {
      return `This organization is suspended. Contact support.${id}`;
    }
    if (err.status === 403 && err.code === "forbidden") {
      // The API's sentence says which rule refused (role, key permissions, server key); keep it and add the usual causes.
      return `${said} (forbidden)${extra}\nNext: check that the key's creator still has a role that may do this, and that the key was not created with fewer permissions than this call needs.${id}`;
    }
    if (err.status === 404 && err.code === "feature_unavailable") {
      return `${said} (feature_unavailable)${id}`;
    }
    if (err.status === 405 && err.code === "method_not_allowed") {
      // The API's own sentence names the method and what the path allows; a request this CLI built itself only gets
      // here when the CLI is older than the API, which the hint covers without claiming it.
      return `${said} (method_not_allowed) If an apidly command sent this, update the apidly CLI.${id}`;
    }
    if (err.code === "no_capacity") {
      return `${said} (no_capacity)\nNext: ${NEXT_STEPS.no_capacity}${id}`;
    }
    if (err.status >= 500) {
      return `The service had a problem. Retry in a moment; if it keeps happening, contact support with the request id. (${err.code})${id}`;
    }
    const fields = (err.fields ?? [])
      .map((f) => `\n  - ${f.path}: ${f.message}`)
      .join("");
    // A code this CLI does not know yet still gets the usual next step of its status.
    const step =
      NEXT_STEPS[err.code] ??
      (err.status === 404 && !err.code.startsWith("http_")
        ? NEXT_STEPS.not_found
        : err.status === 409
          ? NEXT_STEPS.invalid_state
          : undefined);
    const next = !err.hints.length && step ? `\nNext: ${step}` : "";
    const docs = err.docsUrl ? `\nMore help: ${err.docsUrl}` : "";
    return `${err.message} (${err.code})${fields}${extra}${next}${docs}${id}`;
  }
  if (err instanceof RequestTimeoutError) {
    return `The API did not answer within ${err.seconds} seconds (${ctx.apiUrl ?? "the API"}). ${
      err.write
        ? "The request may still have taken effect: check with `apidly status` before you repeat it."
        : "Try again in a moment."
    } Set APIDLY_TIMEOUT (seconds) to wait longer; check your connection and --api-url.`;
  }
  if (err instanceof Error) {
    const cause = /** @type {{ cause?: { code?: string } }} */ (err).cause;
    if (err.name === "TypeError" && err.message === "fetch failed") {
      return `Could not reach ${ctx.apiUrl ?? "the API"}${cause?.code ? ` (${cause.code})` : ""}. Check your connection and --api-url.`;
    }
    return err.message;
  }
  return String(err);
}

/** @param {unknown} err */
export function exitCodeFor(err) {
  return err instanceof UsageError ? 2 : 1;
}
