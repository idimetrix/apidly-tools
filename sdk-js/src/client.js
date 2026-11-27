import { DEFAULT_BASE_URL, SDK_VERSION } from "./constants.js";
import { ApidlyError, ConnectionError, errorFromResponse } from "./errors.js";
import { OPERATIONS } from "./operations.js";

/** The value and, when it is percent-encoded text, its decoded form (a server decodes it once). */
function forms(/** @type {string} */ s) {
  try {
    return [s, decodeURIComponent(s)];
  } catch {
    return [s];
  }
}
const DOTS = new Set([".", ".."]);
/** True for a value that would move a URL path once placed in it: empty, `.`, `..`, or a slash (also once decoded). */
const movesPath = (/** @type {string} */ s) =>
  forms(s).some((v) => v === "" || DOTS.has(v) || /[/\\]/.test(v));

/**
 * One URL path segment (an id) for a request, encoded. An id of `.` or `..`, an empty one, or one with a slash (also
 * after percent-decoding) is refused before any request: placed in the path it would address another endpoint
 * (`sshKeys.get("..")` would ask for `/api/v1/`).
 * @param {unknown} value @param {string} [name] @returns {string}
 */
export function pathSegment(value, name = "id") {
  const s = String(value ?? "");
  if (movesPath(s)) {
    throw new ApidlyError(
      `Invalid ${name} ${JSON.stringify(s)}: it cannot be empty, "." or "..", or contain a slash.`
    );
  }
  return encodeURIComponent(s);
}

/**
 * A sub-path forwarded as is (an endpoint's proxied path, `a/b`): each part encoded; a `.` or `..` part (also once
 * decoded) is refused, since it would climb out of the endpoint's path. Empty parts are kept (`a//b`, a trailing slash).
 * @param {unknown} value @param {string} [name] @returns {string}
 */
export function subPath(value, name = "path") {
  const parts = String(value ?? "").split("/");
  for (const part of parts) {
    if (forms(part).some((v) => v.split(/[/\\]/).some((x) => DOTS.has(x)))) {
      throw new ApidlyError(
        `Invalid ${name} ${JSON.stringify(String(value))}: it cannot contain a "." or ".." part.`
      );
    }
  }
  return parts.map(encodeURIComponent).join("/");
}

/** @typedef {import("./types.js").RequestOptions} RequestOptions */
/** @typedef {import("./types.js").PageParams} PageParams */

/**
 * Walk every page of a list call.
 * @template T
 * @param {(params: any) => Promise<any>} listFn
 * @param {string} key array property of the response
 * @param {any} params
 * @returns {AsyncGenerator<T, void, undefined>}
 */
async function* iterate(listFn, key, params = {}) {
  let cursor = params.cursor;
  const seen = new Set();
  do {
    const page = await listFn({ ...params, cursor });
    yield* page[key] ?? [];
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) {
      // A cursor that comes back would loop forever; stop with an error instead.
      throw new ApidlyError(
        `The list returned the cursor ${JSON.stringify(cursor)} twice.`
      );
    }
    seen.add(cursor);
  } while (cursor);
}

const env = (/** @type {string} */ name) =>
  typeof process === "undefined" ? undefined : process.env?.[name];

/** A random UUID v4 for an Idempotency-Key, also on runtimes without `crypto.randomUUID`. */
function newIdempotencyKey() {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === "function") {
    return c.randomUUID();
  }
  const b = new Uint8Array(16);
  if (typeof c?.getRandomValues === "function") {
    c.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) {
      b[i] = Math.floor(Math.random() * 256);
    }
  }
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * The signal of one attempt: its own timeout plus the caller's signal. Uses `AbortSignal.any`/`timeout` where the
 * runtime has them and a plain AbortController elsewhere. Call `done()` after the attempt.
 * @param {number} ms @param {AbortSignal | undefined} outer
 * @returns {{ signal: AbortSignal, done: () => void }}
 */
function attemptSignal(ms, outer) {
  const S = /** @type {any} */ (AbortSignal);
  if (typeof S.any === "function" && typeof S.timeout === "function") {
    const timeout = /** @type {AbortSignal} */ (S.timeout(ms));
    return {
      signal: outer ? S.any([timeout, outer]) : timeout,
      done: () => undefined,
    };
  }
  const ctl = new AbortController();
  const onAbort = () => ctl.abort(outer?.reason);
  const timer = setTimeout(
    () => ctl.abort(new Error(`The request timed out after ${ms} ms.`)),
    ms
  );
  if (outer?.aborted) {
    onAbort();
  } else {
    outer?.addEventListener("abort", onAbort, { once: true });
  }
  return {
    signal: ctl.signal,
    done: () => {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    },
  };
}

/** Longest wait between two attempts, in seconds; a longer `retry-after` is returned to the caller instead. */
const MAX_RETRY_WAIT_S = 30;

/** `waitJob`: the pause after a look that came back before the time it asked the server to hold it, and its cap. */
const WAIT_MIN_PAUSE_MS = 1000;
const WAIT_MAX_PAUSE_MS = 10_000;

/** The Apidly Cloud API client. Every method returns the API's own JSON; list methods have an `iter*` twin. */
export class Apidly {
  /** @param {import("./types.js").ClientOptions} [options] */
  constructor(options = {}) {
    this.apiKey = options.apiKey ?? env("APIDLY_API_KEY") ?? "";
    // Readable, but left out of console.log, util.inspect and JSON.stringify so a logged client does not leak the key.
    Object.defineProperty(this, "apiKey", { enumerable: false });
    this.baseUrl = String(
      options.baseUrl ?? env("APIDLY_API_URL") ?? DEFAULT_BASE_URL
    )
      .trim()
      .replace(/\/+$/, "")
      .replace(/\/api\/v1$/, "");
    this.fetch = options.fetch ?? globalThis.fetch;
    this.maxRetries = options.maxRetries ?? 2;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.sleep =
      options.sleep ??
      ((/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)));
    if (typeof this.fetch !== "function") {
      throw new ApidlyError(
        "No fetch available: use Node 20+ or pass the `fetch` option."
      );
    }

    /** @param {string} name @param {Record<string, string | number>} [params] path parameters */
    const call = (name, params = {}, /** @type {any} */ extra = {}) =>
      this.#call(name, params, extra);
    /** @param {RequestOptions | undefined} o */
    const withKey = (o) => ({
      ...o,
      idempotencyKey: o?.idempotencyKey ?? newIdempotencyKey(),
    });
    /** @type {(name: string, key: string) => (params?: any, o?: RequestOptions) => AsyncGenerator<any, void, undefined>} */
    const iter = (name, key) => (params, o) =>
      iterate((p) => call(name, {}, { query: p, ...o }), key, params);
    const iterIn =
      (/** @type {string} */ name, /** @type {string} */ key) =>
      (
        /** @type {string} */ id,
        /** @type {any} */ params,
        /** @type {RequestOptions | undefined} */ o
      ) =>
        iterate((p) => call(name, { id }, { query: p, ...o }), key, params);

    /** The organization, the key in use and the wallet. @param {RequestOptions} [o] @returns {Promise<{ org: any, key: any, balance: import("./types.js").Balance }>} */
    this.me = (o) => call("me", {}, o);
    /** The OpenAPI document (no key needed). @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
    this.openapi = (o) => call("openapi", {}, o);
    /**
     * The template and plan the console's Quick start would choose for a goal (`chat`, `images`, `train`, `notebook`,
     * `transcribe`, `api`, `server`), with the price per running hour, what the disk costs while stopped and, with
     * `hours`, the running cost for that long. Read only: nothing is launched. Without a goal (`undefined`) the answer is the
     * goal menu: `status: "choose_goal"` and `goalOptions`, each goal with its title and all-in price per running hour.
     * @param {string | undefined} goal @param {{ maxHourlyUsd?: string, hours?: number }} [q] @param {RequestOptions} [o]
     * @returns {Promise<{ goal: string | null, goals: string[], goalOptions?: { id: string, title: string, description: string, status: "ok" | "no_capacity" | "no_template", template: { slug: string, name: string } | null, fromHourlyMicros: string | null, fromHourlyUsd: string | null }[], status: "ok" | "no_capacity" | "no_template" | "choose_goal", template: { id: string, slug: string, name: string, launchMode: string, use: "page" | "api" | "ssh" } | null, plan: import("./types.js").Plan | null, diskGb: number | null, reason: { code: string } | null, budget: "within" | "over" | null, hourlyMicros: string | null, hourlyUsd: string | null, stoppedHourlyMicros: string | null, stoppedHourlyUsd: string | null, hours: number | null, totalMicros: string | null, totalUsd: string | null, faster: { plan: import("./types.js").Plan, hourlyMicros: string, hourlyUsd: string } | null }>}
     */
    this.quickstart = (goal, q, o) =>
      call("quickstart", {}, { query: { goal, ...q }, ...o });

    this.team = {
      /** One page of the organization's members. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ members: import("./types.js").Member[], nextCursor: string | null }>} */
      listMembers: (q, o) => call("team.listMembers", {}, { query: q, ...o }),
      /** Every member, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Member, void, undefined>} */
      iterMembers: (q, o) => iter("team.listMembers", "members")(q, o),
      /** Built-in and custom roles with their permissions (needs the `team.manage` permission). @param {RequestOptions} [o] @returns {Promise<{ roles: import("./types.js").TeamRole[] }>} */
      listRoles: (o) => call("team.listRoles", {}, o),
      /** Pending invitations (needs `team.manage`). @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ invitations: import("./types.js").Invitation[], nextCursor: string | null }>} */
      listInvitations: (q, o) =>
        call("team.listInvitations", {}, { query: q, ...o }),
      /** Every pending invitation, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Invitation, void, undefined>} */
      iterInvitations: (q, o) =>
        iter("team.listInvitations", "invitations")(q, o),
      /** Invite by email; `role` is `admin`, `member` (default) or a custom role id. Needs scope `full` and `team.manage`. A random Idempotency-Key is sent unless you pass one. @param {{ email: string, role?: string }} body @param {RequestOptions} [o] @returns {Promise<{ invitation: import("./types.js").Invitation }>} */
      invite: (body, o) => call("team.invite", {}, { body, ...withKey(o) }),
      /** Revoke a pending invitation. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, id: string }>} */
      revokeInvitation: (id, o) => call("team.revokeInvitation", { id }, o),
      /** Create a custom role (owner key, at most 10). `permissions` are names from `listRoles`. Needs scope `full`. @param {{ name: string, description?: string, permissions: string[] }} body @param {RequestOptions} [o] @returns {Promise<{ role: import("./types.js").TeamRole }>} */
      createRole: (body, o) => call("team.createRole", {}, { body, ...o }),
      /** Replace name, description and permissions of a custom role (owner key). @param {string} id @param {{ name: string, description?: string, permissions: string[] }} body @param {RequestOptions} [o] @returns {Promise<{ role: import("./types.js").TeamRole }>} */
      updateRole: (id, body, o) =>
        call("team.updateRole", { id }, { body, ...o }),
      /** Delete a custom role; 409 `role_in_use` while members or invitations hold it. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      deleteRole: (id, o) => call("team.deleteRole", { id }, o),
      /** Send an invitation again with a fresh link (valid 7 days). @param {string} id @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      resendInvitation: (id, o) => call("team.resendInvitation", { id }, o),
      /** Change a member's role (`admin`, `member` or a custom role id). @param {string} userId @param {string} role @param {RequestOptions} [o] @returns {Promise<{ userId: string, role: string, roleKey: string, roleName: string }>} */
      updateMember: (userId, role, o) =>
        call("team.updateMember", { userId }, { body: { role }, ...o }),
      /** Remove a member (not the key's own creator). @param {string} userId @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, userId: string }>} */
      removeMember: (userId, o) => call("team.removeMember", { userId }, o),
      /**
       * Set (US cents) or remove (`null`) a member's monthly spending limit over the servers they launch. At the limit
       * their launches and starts answer 403 `member_limit_reached`; nothing running is stopped. Needs `team.manage` and
       * `billing.manage`; only where spending limits are available (404 `feature_unavailable` otherwise).
       * @param {string} userId @param {number | null} monthlyLimitCents @param {RequestOptions} [o]
       * @returns {Promise<{ userId: string, spendingLimit: { monthlyLimitMicros: string | null, monthlyLimitUsd: string | null, monthToDateMicros: string, monthToDateUsd: string } }>}
       */
      setMemberSpendingLimit: (userId, monthlyLimitCents, o) =>
        call(
          "team.setMemberSpendingLimit",
          { userId },
          { body: { monthlyLimitCents }, ...o }
        ),
    };

    this.plans = {
      /** Filters and sort run on the server; keep them the same while paging. @param {import("./types.js").PlanListParams} [q] @param {RequestOptions} [o] @returns {Promise<{ plans: import("./types.js").Plan[], nextCursor: string | null }>} */
      list: (q, o) => call("plans.list", {}, { query: q, ...o }),
      /** Every plan matching the filters, following `nextCursor` across pages. @param {import("./types.js").PlanListParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Plan, void, undefined>} */
      iter: (q, o) => iter("plans.list", "plans")(q, o),
      /** 30-day price and availability of one plan as seen in our catalogue (`days` holds `null` where there is no snapshot). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ planId: string, days: (Record<string, any> | null)[], minMicros: string | null, maxMicros: string | null, observedDays: number }>} */
      history: (id, o) => call("plans.history", { id }, o),
      /** Plans the key's member is watching. @param {RequestOptions} [o] @returns {Promise<{ planIds: string[] }>} */
      listWatches: (o) => call("plans.listWatches", {}, o),
      /** Watch an unavailable plan for 14 days: one email to the key's member when it is back. `consent: true` is their request for that email. @param {string} planId @param {RequestOptions} [o] @returns {Promise<{ watch: { planId: string, expiresAt: string } }>} */
      watch: (planId, o) =>
        call("plans.watch", {}, { body: { planId, consent: true }, ...o }),
      /** Stop watching a plan (needs scope `servers`, like `watch`). @param {string} planId @param {RequestOptions} [o] @returns {Promise<{ removed: boolean, planId: string }>} */
      unwatch: (planId, o) => call("plans.unwatch", { planId }, o),
    };
    this.planFilters = {
      /** The organization's saved plan filters (the deploy wizard's saved searches). @param {RequestOptions} [o] @returns {Promise<{ presets: { id: string, name: string, filters: { core: Record<string, any>, hw: Record<string, any> }, createdAt: string }[] }>} */
      list: (o) => call("planFilters.list", {}, o),
      /** Save a filter set under a name (at most 10). A random Idempotency-Key is sent unless you pass one. @param {{ name: string, filters: { core: Record<string, any>, hw: Record<string, any> } }} body @param {RequestOptions} [o] @returns {Promise<{ preset: Record<string, any> }>} */
      create: (body, o) =>
        call("planFilters.create", {}, { body, ...withKey(o) }),
      /** Delete a saved filter (needs scope `servers`, like saving one). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, id: string }>} */
      delete: (id, o) => call("planFilters.delete", { id }, o),
    };
    this.gpus = {
      /** One page of GPU models with their lowest hourly price and availability. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ gpus: import("./types.js").GpuModel[], nextCursor: string | null }>} */
      list: (q, o) => call("gpus.list", {}, { query: q, ...o }),
      /** Every GPU model, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").GpuModel, void, undefined>} */
      iter: (q, o) => iter("gpus.list", "gpus")(q, o),
    };
    this.benchmarks = {
      /** Measured performance per GPU class (medians over our own benchmark runs). Optional `gpu` filter (exact model name). @param {PageParams & { gpu?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ benchmarks: import("./types.js").GpuBenchmark[], nextCursor: string | null }>} */
      list: (q, o) => call("benchmarks.list", {}, { query: q, ...o }),
      /** Every benchmark row, following `nextCursor` across pages. @param {PageParams & { gpu?: string }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").GpuBenchmark, void, undefined>} */
      iter: (q, o) => iter("benchmarks.list", "benchmarks")(q, o),
    };
    this.regions = {
      /** One page of the regions your servers run in, with a server count each. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ regions: { region: string, servers: number }[], nextCursor: string | null }>} */
      list: (q, o) => call("regions.list", {}, { query: q, ...o }),
      /** Every region, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<{ region: string, servers: number }, void, undefined>} */
      iter: (q, o) => iter("regions.list", "regions")(q, o),
    };

    this.templates = {
      /** One page of templates (built-in and your organization's own). Optional filters: `q` (text in the name, slug, summary, image or category), `category`, `source` (`builtin` or `own`) and `vramGb` (only templates that run on a GPU with that much memory). @param {PageParams & { q?: string, category?: "base" | "llm" | "image" | "notebook" | "training" | "custom", source?: "builtin" | "own", vramGb?: number }} [q] @param {RequestOptions} [o] @returns {Promise<{ templates: import("./types.js").Template[], nextCursor: string | null }>} */
      list: (q, o) => call("templates.list", {}, { query: q, ...o }),
      /** Every template, following `nextCursor` across pages (same filters as `list`). @param {PageParams & { q?: string, category?: "base" | "llm" | "image" | "notebook" | "training" | "custom", source?: "builtin" | "own", vramGb?: number }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Template, void, undefined>} */
      iter: (q, o) => iter("templates.list", "templates")(q, o),
      /** One template by id or slug. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      get: (id, o) => call("templates.get", { id }, o),
      /** Needs an owner or admin key with scope `full`. @param {Record<string, any>} body see the API reference @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      create: (body, o) => call("templates.create", {}, { body, ...o }),
      /** Change one of your organization's templates (only the fields given). @param {string} id @param {Record<string, any>} body only the fields to change @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      update: (id, body, o) => call("templates.update", { id }, { body, ...o }),
      /** Deletes the template, or hides it when servers still use it. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, hidden: boolean }>} */
      delete: (id, o) => call("templates.delete", { id }, o),
      /** Creates a public share link (`/t/{token}`); secrets, registry logins and (by default) the start script are never shared. Needs scope `full`. @param {string} id @param {{ displayName?: string | null, includeStartScript?: boolean, expiresInDays?: number | null }} [body] @param {RequestOptions} [o] @returns {Promise<{ share: Record<string, any> }>} */
      share: (id, body, o) =>
        call("templates.share", { id }, { body: body ?? {}, ...o }),
      /** Revokes one link (`shareId`) or every active link of the template. @param {string} id @param {{ shareId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ revoked: number }>} */
      unshare: (id, q, o) =>
        call("templates.unshare", { id }, { query: q, ...o }),
      /** Copies one of your organization's templates under a new id. Needs scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      duplicate: (id, o) => call("templates.duplicate", { id }, o),
      /** Revision history, newest first (secret values are never included). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ revisions: Record<string, any>[] }>} */
      listRevisions: (id, o) => call("templates.listRevisions", { id }, o),
      /** Restores an older revision as a new one; history is never rewritten. Needs scope `full`. @param {string} id @param {number} rev @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      restoreRevision: (id, rev, o) =>
        call("templates.restoreRevision", { id, rev }, o),
      /** The template's share links with status and counts (needs scope `full`). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ shares: import("./types.js").TemplateShare[] }>} */
      listShares: (id, o) => call("templates.listShares", { id }, o),
      /** The portable template file (no secret values, no registry login). @param {string} id @param {RequestOptions} [o] @returns {Promise<import("./types.js").PortableTemplate>} */
      export: (id, o) => call("templates.export", { id }, o),
      /** Create a template from an exported file (an object from `export`, or its text). A random Idempotency-Key is sent unless you pass one. @param {string | Record<string, any>} file @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      import: (file, o) =>
        call(
          "templates.import",
          {},
          {
            body: {
              json: typeof file === "string" ? file : JSON.stringify(file),
            },
            ...withKey(o),
          }
        ),
      /** Copy a shared template (share link token) into your organization. @param {string} token @param {RequestOptions} [o] @returns {Promise<{ template: import("./types.js").Template }>} */
      importShared: (token, o) =>
        call("templates.importShared", { token }, withKey(o)),
      /** Report a shared template to our staff; opens a support ticket. @param {string} token @param {{ reason: "malware" | "illegal" | "secrets" | "other", details?: string }} body @param {RequestOptions} [o] @returns {Promise<{ ticketId: string }>} */
      reportShared: (token, body, o) =>
        call("templates.reportShared", { token }, { body, ...withKey(o) }),
    };

    this.referrals = {
      /** Your referral code and programme statistics. @param {RequestOptions} [o] @returns {Promise<{ referrals: Record<string, any> }>} */
      get: (o) => call("referrals.get", {}, o),
    };

    this.sshKeys = {
      /** One page of the organization's saved SSH keys. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ keys: import("./types.js").SshKey[], nextCursor: string | null }>} */
      list: (q, o) => call("sshKeys.list", {}, { query: q, ...o }),
      /** Every saved SSH key, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").SshKey, void, undefined>} */
      iter: (q, o) => iter("sshKeys.list", "keys")(q, o),
      /** One key of the organization, the same fields as a list item. 404 `not_found` for an id that is not yours. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ key: import("./types.js").SshKey }>} */
      get: (id, o) => call("sshKeys.get", { id }, o),
      /** Save a public SSH key for new servers. @param {{ name: string, publicKey: string }} body @param {RequestOptions} [o] @returns {Promise<{ key: import("./types.js").SshKey }>} */
      create: (body, o) => call("sshKeys.create", {}, { body, ...o }),
      /** Only the name changes; servers that carry the key are untouched. Needs scope `full`. @param {string} id @param {string} name 1 to 60 characters @param {RequestOptions} [o] @returns {Promise<{ key: import("./types.js").SshKey }>} */
      rename: (id, name, o) =>
        call("sshKeys.rename", { id }, { body: { name }, ...o }),
      /** Delete a saved SSH key (servers that carry it keep it). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, id: string }>} */
      delete: (id, o) => call("sshKeys.delete", { id }, o),
    };

    /** @param {string} name */
    const action =
      (name) =>
      /** @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      (id, o) =>
        call(name, { id }, o);
    this.servers = {
      /** Optional filters: `status` (one or several of provisioning, starting, running, stopping, stopped, restarting, error, suspended, interrupted, destroyed), `pricing` and `q` (text in the id, label, GPU model, note or any tag). @param {PageParams & { includeDestroyed?: boolean, status?: string | string[], pricing?: "on_demand" | "interruptible", q?: string, tag?: string | string[] }} [q] @param {RequestOptions} [o] @returns {Promise<{ servers: import("./types.js").Server[], nextCursor: string | null }>} */
      list: (q, o) => {
        const { includeDestroyed, status, tag, ...rest } = q ?? {};
        return call(
          "servers.list",
          {},
          {
            query: {
              ...rest,
              status: Array.isArray(status) ? status.join(",") : status,
              tag: Array.isArray(tag) ? tag.join(",") : tag,
              includeDestroyed: includeDestroyed ? 1 : undefined,
            },
            ...o,
          }
        );
      },
      /** Every server matching the filters, following `nextCursor` across pages. @param {PageParams & { includeDestroyed?: boolean, status?: string | string[], pricing?: "on_demand" | "interruptible", q?: string, tag?: string | string[] }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Server, void, undefined>} */
      iter: (q, o) => iterate((p) => this.servers.list(p, o), "servers", q),
      /**
       * Request a server. Resolves with `{ deployment, server, automation }`; `server` is null while our team reviews the
       * request (some new servers are reviewed before they start). `automation` is null unless `body.automation` was sent.
       * A random Idempotency-Key is sent unless you pass `idempotencyKey`.
       * @param {import("./types.js").CreateServerParams} body @param {RequestOptions} [o]
       * @returns {Promise<{ deployment: import("./types.js").Deployment, server: import("./types.js").Server | null, automation?: { saved: boolean, rules: Record<string, any>, fromDefaults?: boolean } | null }>}
       */
      create: (body, o) => call("servers.create", {}, { body, ...withKey(o) }),
      /**
       * Check a server request and price it without creating anything (`POST /servers?dryRun=1`, same body as `create`).
       * `quote.hourlyPriceUsd` is compute per running hour, `quote.storageHourlyUsd` the disk while the server exists,
       * `quote.totalHourlyUsd` both; `quote.blockers` lists why a real request would be refused today (for example
       * `insufficient_balance`), empty when it would pass. A request that cannot work at all (unknown plan, disk out of
       * range) rejects as `create` would.
       * @param {import("./types.js").CreateServerParams} body @param {RequestOptions} [o]
       * @returns {Promise<{ dryRun: true, quote: import("./types.js").ServerQuote }>}
       */
      estimate: (body, o) =>
        call("servers.create", {}, { body, ...o, query: { dryRun: "1" } }),
      /** One server by id, with its connection details while it runs. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      get: (id, o) => call("servers.get", { id }, o),
      /** Change a server's label. @param {string} id @param {string} label @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      rename: (id, label, o) =>
        call("servers.rename", { id }, { body: { label }, ...o }),
      /** Set the server's note (plain text, up to 2,000 characters; stays with us, never sent to the host), or clear it with null. @param {string} id @param {string | null} note @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      setNote: (id, note, o) =>
        call("servers.tag", { id }, { body: { note }, ...o }),
      /**
       * Switch "move me automatically" on or off: shortly before the machine's `availableUntil` the server is replaced
       * on a new machine (same plan, template, variables and SSH keys). Disk contents are NOT moved. 404
       * `feature_unavailable` while the platform has it off; 409 `auto_extend_unavailable` for a server with a volume or a
       * reserved term.
       * @param {string} id @param {boolean} enabled @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>}
       */
      autoExtend: (id, enabled, o) =>
        call("servers.tag", { id }, { body: { autoExtend: enabled }, ...o }),
      /**
       * Switch "never close this server automatically on start errors" on or off. While on, a fatal error the app prints
       * while starting is reported in `startWarning` and the server keeps running (and charged). 409 `invalid_state` for a
       * destroyed server.
       * @param {string} id @param {boolean} enabled @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>}
       */
      keepOnStartError: (id, enabled, o) =>
        call(
          "servers.tag",
          { id },
          { body: { keepOnStartError: enabled }, ...o }
        ),
      /**
       * Edit a server's tags: `set` replaces the list, `add` and `remove` edit it (remove first). Up to 10 tags of
       * 1 to 32 characters (`a-z`, `0-9`, `-`, `_`, `.`, `:`). Tags stay with Apidly; nothing else changes.
       * @param {string} id @param {{ set?: string[], add?: string[], remove?: string[] }} change @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>}
       */
      tag: (id, change, o) =>
        call(
          "servers.tag",
          { id },
          {
            body: {
              ...(change.set ? { tags: change.set } : {}),
              ...(change.add ? { addTags: change.add } : {}),
              ...(change.remove ? { removeTags: change.remove } : {}),
            },
            ...o,
          }
        ),
      /** Deletes the server and its disk. Needs an owner or admin key with scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      delete: (id, o) => call("servers.delete", { id }, o),
      /** Start a stopped server. Not retried: it is a bare POST. */
      start: action("servers.start"),
      /** Stop a running server; its disk is kept (and billed while stopped). Not retried. */
      stop: action("servers.stop"),
      /** Restart a running server. Not retried. */
      restart: action("servers.restart"),
      /**
       * Recent log lines of a server. `since` / `until` (ISO 8601 with a zone, or `15m`, `2h`, `1d` back) keep only lines
       * that start with a date-time and its zone (`timeFilter.untimedLines` counts the others); `after` (a previous
       * answer's `cursor`) returns only lines written since, `gap: true` when some may have been missed.
       * @param {string} id @param {{ tail?: number, since?: string, until?: string, after?: string }} [q] @param {RequestOptions} [o]
       * @returns {Promise<{ logs: string, cursor: string | null, gap: boolean, timeFilter: { since: string | null, until: string | null, matchedLines: number, untimedLines: number, mayBeIncomplete: boolean } | null }>}
       */
      logs: (id, q, o) => call("servers.logs", { id }, { query: q, ...o }),
      /** The last 1000 log lines as plain text (the same file the console downloads). @param {string} id @param {RequestOptions} [o] @returns {Promise<string>} */
      downloadLogs: (id, o) =>
        call("servers.downloadLogs", { id }, { text: true, ...o }),
      /** The server's planned starts and stops (weekly schedule windows, a scheduled stop or destroy) as iCalendar text for a calendar app. `weeks` 1 to 12, default 4. @param {string} id @param {{ weeks?: number }} [q] @param {RequestOptions} [o] @returns {Promise<string>} */
      automationCalendar: (id, q, o) =>
        call(
          "servers.automationCalendar",
          { id },
          { query: q, text: true, ...o }
        ),
      /**
       * Run one command through the constrained command runner and wait up to 60 seconds. Works only while the server is
       * stopped (409 `exec_needs_stopped` on a running one: use SSH) and only for `ls`, `du` and `rm`. Not an interactive shell.
       * `timedOut: true` means no result arrived in time and the command may still be running.
       * @param {string} id @param {string} command up to 512 characters @param {RequestOptions} [o]
       * @returns {Promise<{ output: string, truncated: boolean, timedOut: boolean }>}
       */
      exec: (id, command, o) =>
        call("servers.exec", { id }, { body: { command }, ...o }),
      /**
       * Address and password of the browser terminal of a running server that was created with `webTerminal: true`. The page
       * is served by the machine itself over HTTPS with a self-made certificate (browsers warn). 404 `feature_unavailable` while
       * the platform does not offer it; 404 `terminal_not_enabled` for a server created without it. `reachable: false` means
       * it did not answer a check just now (still starting, or it could not start: the server itself is unaffected).
       * @param {string} id @param {RequestOptions} [o]
       * @returns {Promise<{ terminal: { url: string, host: string, port: number, username: string, password: string, secure: boolean, selfSigned: boolean, reachable: boolean | null } }>}
       */
      terminal: (id, o) => call("servers.terminal", { id }, o),
      /**
       * Script (and a one-line `command`) that saves a running server as an image in your own registry. Nothing runs from
       * the API: paste `command` into the server's terminal; the script asks for the registry token there (or reads
       * `REGISTRY_TOKEN`), so no token passes through this call. 404 `feature_unavailable` while the platform does not
       * offer it; 409 `invalid_state` unless the server is running. Launch the result with a template using `template`.
       * @param {string} id
       * @param {{ registryId: string, repository: string, tag?: string, includeWorkspace?: boolean }} body
       * @param {RequestOptions} [o]
       * @returns {Promise<{ imageSave: { target: string, base: string, baseLoginNeeded: boolean, includeWorkspace: boolean, registry: { id: string, host: string, username: string }, command: string, script: string, template: { image: string, tag: string, registryId: string } } }>}
       */
      saveImage: (id, body, o) =>
        call("servers.saveImage", { id }, { body, ...o }),
      /** One page of a server's events, newest first. @param {string} id @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ events: import("./types.js").ServerEvent[], nextCursor: string | null }>} */
      listEvents: (id, q, o) =>
        call("servers.listEvents", { id }, { query: q, ...o }),
      /** Every event of a server, following `nextCursor` across pages. @param {string} id @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").ServerEvent, void, undefined>} */
      iterEvents: (id, q, o) =>
        iterIn("servers.listEvents", "events")(id, q, o),
      /** Saved keys of the organization, each flagged `attached` on this server. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ keys: { id: string, name: string, fingerprint: string, attached: boolean }[], live: boolean }>} */
      listSshKeys: (id, o) => call("servers.listSshKeys", { id }, o),
      /** Attach a saved key to a running server. Needs scope `full`. @param {string} id @param {string} keyId @param {RequestOptions} [o] @returns {Promise<{ keys: { id: string, name: string, fingerprint: string, attached: boolean }[], live: boolean }>} */
      attachSshKey: (id, keyId, o) =>
        call("servers.attachSshKey", { id }, { body: { keyId }, ...o }),
      /** Remove a saved key from a running server (it stays saved). Needs scope `full`. @param {string} id @param {string} keyId @param {RequestOptions} [o] @returns {Promise<{ keys: { id: string, name: string, fingerprint: string, attached: boolean }[], live: boolean }>} */
      detachSshKey: (id, keyId, o) =>
        call("servers.detachSshKey", { id, keyId }, o),
      /** HTTPS addresses of a server: one route per exposed port, `available` ports that can still get one; `enabled` is false while the gateway is off. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ enabled: boolean, baseDomain: string | null, customDomains: boolean, routes: { id: string, port: number, host: string, url: string, access: "public" | "private", isApp: boolean, domains: { id: string, status: "pending" | "verified" | "active" | "failed", verifiedAt: string | null, txt: { name: string, value: string }, cname: { name: string, value: string } }[] }[], available: number[] }>} */
      gateway: (id, o) => call("servers.gateway", { id }, o),
      /** Give a mapped port of a running server an HTTPS address (private unless `access` is "public"). Needs scope `servers`. @param {string} id @param {number} port @param {"public" | "private"} [access] @param {RequestOptions} [o] @returns {Promise<{ id: string, port: number, host: string, url: string, access: "public" | "private", isApp: boolean, domains: { id: string, status: "pending" | "verified" | "active" | "failed", verifiedAt: string | null, txt: { name: string, value: string }, cname: { name: string, value: string } }[] }>} */
      exposePort: (id, port, access, o) =>
        call("servers.exposePort", { id }, { body: { port, access }, ...o }),
      /** Make an address public or private. Needs scope `servers`. @param {string} id @param {number} port @param {"public" | "private"} access @param {RequestOptions} [o] @returns {Promise<{ id: string, port: number, host: string, url: string, access: "public" | "private", isApp: boolean, domains: { id: string, status: "pending" | "verified" | "active" | "failed", verifiedAt: string | null, txt: { name: string, value: string }, cname: { name: string, value: string } }[] }>} */
      setPortAccess: (id, port, access, o) =>
        call("servers.setPortAccess", { id, port }, { body: { access }, ...o }),
      /**
       * Inbound IP allowlist of an address: only visitors from these CIDR blocks or addresses (IPv4 or IPv6, up to 20)
       * reach the port; anyone else gets 403 from the edge. `null` or `[]` lets anyone in again. Needs scope `servers`.
       * @param {string} id @param {number} port @param {string[] | null} allowedIps @param {RequestOptions} [o]
       * @returns {Promise<{ id: string, port: number, host: string, url: string, access: "public" | "private", allowedIps: string[] | null, isApp: boolean }>}
       */
      setPortAllowedIps: (id, port, allowedIps, o) =>
        call(
          "servers.setPortAccess",
          { id, port },
          { body: { allowedIps }, ...o }
        ),
      /** Remove the HTTPS address of a port (the app address cannot be removed). Needs scope `full`. @param {string} id @param {number} port @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      removePort: (id, port, o) => call("servers.removePort", { id, port }, o),
      /** A signed link that opens a private address for one hour. `domain` picks one of the port's active custom domains instead of its gateway address (request options may also come third, as before). @param {string} id @param {number} port @param {string | RequestOptions} [domain] @param {RequestOptions} [o] @returns {Promise<{ url: string, expiresAt: string }>} */
      portLink: (id, port, domain, o) => {
        const opts = typeof domain === "string" ? o : (domain ?? o);
        const body = typeof domain === "string" ? { domain } : {};
        return call("servers.portLink", { id, port }, { body, ...opts });
      },
      /** Attach a customer domain; answers with the DNS records to create (TXT to prove ownership, CNAME to point traffic). Needs scope `full`. @param {string} id @param {number} port @param {string} domain @param {RequestOptions} [o] @returns {Promise<{ domainId: string, txt: { name: string, value: string }, cname: { name: string, value: string } }>} */
      attachDomain: (id, port, domain, o) =>
        call("servers.attachDomain", { id, port }, { body: { domain }, ...o }),
      /** Re-check a domain's DNS records and ask for its certificate; call until `status` is "active". Needs scope `full`. @param {string} id @param {number} port @param {string} domainId @param {RequestOptions} [o] @returns {Promise<{ status: "pending" | "verified" | "active" | "failed", checks: { txt: boolean, cname: boolean } }>} */
      verifyDomain: (id, port, domainId, o) =>
        call("servers.verifyDomain", { id, port, domainId }, o),
      /** Detach a customer domain. Needs scope `full`. @param {string} id @param {number} port @param {string} domainId @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      detachDomain: (id, port, domainId, o) =>
        call("servers.detachDomain", { id, port, domainId }, o),
      /** Utilisation samples, oldest first. @param {string} id @param {{ range?: "1h" | "6h" | "24h" | "48h" }} [q] @param {RequestOptions} [o] @returns {Promise<{ samples: import("./types.js").MetricSample[], current: import("./types.js").MetricSample | null }>} */
      metrics: (id, q, o) =>
        call("servers.metrics", { id }, { query: q, ...o }),
      /** Interruptible servers: the maximum price per hour of compute and the highest it may be raised to (micros as decimal strings, null when the server is not interruptible). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ maxHourlyPriceMicros: string | null, maxHourlyPriceUsd?: string, limitHourlyPriceMicros: string | null, limitHourlyPriceUsd?: string }>} */
      getMaxPrice: (id, o) => call("servers.getMaxPrice", { id }, o),
      /** Raise the maximum price of an interruptible server; it only goes up, never above the limit from `getMaxPrice`. Needs scope `full`. @param {string} id @param {string} maxHourlyPriceMicros whole micros, e.g. "1500000" is $1.50 @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      raiseMaxPrice: (id, maxHourlyPriceMicros, o) =>
        call(
          "servers.raiseMaxPrice",
          { id },
          { body: { maxHourlyPriceMicros }, ...o }
        ),
      /** Stop a running server and start it again (a cleaner restart than `restart`). Files, `/workspace` included, are kept. 409 unless the server is running. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      hardReboot: (id, o) => call("servers.hardReboot", { id }, o),
      /**
       * Launch a copy: a new server with the settings this one was launched with (plan, template, disk, SSH keys,
       * variables and secret values, ports, pricing mode) and its current tags, labelled "<label> copy" unless `label` is
       * given. Not copied: the volume, automation rules and files on the disk. Same rules and answer as `create`.
       * A random Idempotency-Key is sent unless you pass `idempotencyKey`.
       * @param {string} id @param {{ label?: string }} [body] @param {RequestOptions} [o]
       * @returns {Promise<{ deployment: import("./types.js").Deployment, server: import("./types.js").Server | null, sourceServerId: string }>}
       */
      clone: (id, body, o) =>
        call("servers.clone", { id }, { body: body ?? {}, ...withKey(o) }),
      /**
       * Save this server's launch settings (image, start script, ports, disk, variable names) as a new private template
       * of your organization. Secret values are never copied: each secret is saved by name with an empty value
       * (`secretsToFill`) to fill in on the template or at launch; `secret:NAME` references to your secrets store are
       * kept (`secretRefs`). `name` defaults to the server's label; 409 `name_taken` when another template has it.
       * A random Idempotency-Key is sent unless you pass `idempotencyKey`.
       * @param {string} id @param {{ name?: string, summary?: string }} [body] @param {RequestOptions} [o]
       * @returns {Promise<{ template: import("./types.js").Template, sourceServerId: string, secretsToFill: string[], secretRefs: string[], secretRule: string }>}
       */
      saveAsTemplate: (id, body, o) =>
        call(
          "servers.saveAsTemplate",
          { id },
          { body: body ?? {}, ...withKey(o) }
        ),
      /**
       * Never place your organization's servers on this server's machine again (later launches, clones, endpoint
       * workers and group servers take the next offer). The server itself is untouched. 201 with the new entry, 200
       * with the existing one (`created: false`); 409 `volume_on_machine` while one of your volumes lives there.
       * @param {string} id @param {{ reason?: string }} [body] @param {RequestOptions} [o]
       * @returns {Promise<{ avoided: { id: string, serverId: string | null, serverLabel: string | null, reason: string | null, createdAt: string }, created: boolean }>}
       */
      avoidMachine: (id, body, o) =>
        call("servers.avoidMachine", { id }, { body: body ?? {}, ...o }),
      /** Machines your organization avoids, oldest first (each named by the server it was marked from). @param {RequestOptions} [o] @returns {Promise<{ avoided: { id: string, serverId: string | null, serverLabel: string | null, reason: string | null, createdAt: string }[], max: number }>} */
      listAvoidedMachines: (o) => call("servers.listAvoidedMachines", {}, o),
      /** Stop avoiding a machine (`entryId` from `listAvoidedMachines`). @param {string} entryId @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, avoided: { id: string, serverId: string | null, serverLabel: string | null, reason: string | null, createdAt: string } }>} */
      unavoidMachine: (entryId, o) =>
        call("servers.unavoidMachine", { id: entryId }, o),
      /**
       * The `POST /servers` body that launches a server like this one (`launchFile`), to keep and send to
       * `servers.create` later. Secret values are never in it: their names are in `secretsToFill`. Nothing is created.
       * @param {string} id @param {RequestOptions} [o]
       * @returns {Promise<{ launchFile: Record<string, unknown>, sourceServerId: string, secretsToFill: string[], secretRefs: string[], valuesCopied: boolean, notCopied: ("volume" | "one_off_times" | "port_overrides" | "start_command")[] }>}
       */
      launchFile: (id, o) => call("servers.launchFile", { id }, o),
      /**
       * Benchmarks run on this server, newest first (at most 20): each figure with our measured median of the same GPU
       * class (`reference`, null when not measured) and `percentOfReference`. Self-reported, seen only by your team.
       * @param {string} id @param {RequestOptions} [o]
       * @returns {Promise<{ runs: { id: string, serverId: string, suite: "gpu-bench", version: string, source: "self_reported", gpuName: string | null, environment: Record<string, string | number>, measuredAt: string, recordedAt: string, wallSeconds: number | null, results: { id: "fp16" | "fp32" | "resnet" | "transformer" | "vram", benchmark: string, metric: string, unit: string, value: number, sampleCount: number, reference: { median: number, runs: number } | null, percentOfReference: number | null }[], errors: string[] }[], max: number }>}
       */
      benchmarks: (id, o) => call("servers.benchmarks", { id }, o),
      /**
       * Records the JSON our benchmark script printed on the server (run it over your SSH; the CLI's
       * `apidly servers benchmark ID` does both). Only the five standard tests are accepted. 201 with the stored run.
       * @param {string} id @param {{ suite: "gpu-bench", version: string, startedAt: string, finishedAt?: string, wallSeconds?: number, environment?: Record<string, unknown>, results: { benchmark: string, metric: string, unit: string, value: number, sampleCount: number }[], errors?: string[] }} body @param {RequestOptions} [o]
       * @returns {Promise<{ run: Record<string, unknown> }>}
       */
      recordBenchmark: (id, body, o) =>
        call("servers.recordBenchmark", { id }, { body, ...o }),
      /**
       * Add and/or remove tags on up to 100 servers in one call. Each entry of `results` is `ok: true` with the new
       * `tags`, or `ok: false` with the `error` that server would have answered alone; the others still change.
       * @param {{ serverIds: string[], addTags?: string[], removeTags?: string[] }} body @param {RequestOptions} [o]
       * @returns {Promise<{ results: { id: string, ok: boolean, tags?: string[], error?: { code: string, message: string } }[], changed: number, failed: number }>}
       */
      tagMany: (body, o) => call("servers.tagMany", {}, { body, ...o }),
      /**
       * Start, stop, restart or destroy up to 100 servers in one call (while the platform offers it; 404
       * `feature_unavailable` otherwise). Each entry of `results` is `ok: true` with the server's new `status`, or
       * `ok: false` with the `error` that server would have answered alone; the others still change. `force` skips the
       * unfinished-transfer check. A destroy cannot be undone.
       * @param {{ action: "start" | "stop" | "restart" | "destroy", serverIds: string[], force?: boolean }} body @param {RequestOptions} [o]
       * @returns {Promise<{ action: string, results: { id: string, ok: boolean, status?: string, error?: { code: string, message: string } }[], changed: number, failed: number }>}
       */
      bulkAction: (body, o) => call("servers.bulkAction", {}, { body, ...o }),
      /** Hourly charges of one server (one row per hour and kind: `compute`, `storage` or `transfer`) with compute, storage, transfer and total in `totals` (micros as decimal strings). `from` and `to` are ISO dates. @param {string} id @param {{ from?: string, to?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ usage: Record<string, any>[], totals: Record<string, any> }>} */
      usage: (id, q, o) => call("servers.usage", { id }, { query: q, ...o }),
      /** What one server has cost: compute, storage, data transfer (`transferMicros`/`transferUsd`, `monthTransferMicros`/`monthTransferUsd`) and total since creation and this month. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ billing: Record<string, string> }>} */
      billing: (id, o) => call("servers.billing", { id }, o),
      /** Whether each mapped port of a running server answers, probed from our side. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ ports: { internal: number, reachable: boolean | null }[], checkedAt: string }>} */
      portalHealth: (id, o) => call("servers.portalHealth", { id }, o),
      /** DESTRUCTIVE: erases every file on the server, `/workspace` included, and recreates it from a freshly pulled image of the same configuration. Attached volumes and cloud copies are not affected; the SSH and app ports change. Ask the person before calling it. Owner, admin or the member who launched it. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>} */
      recreate: (id, o) => call("servers.recreate", { id }, o),
      /**
       * Same as `servers.recreate` (DESTRUCTIVE: erases every file on the server), through the deprecated path
       * `POST /servers/{id}/recycle`.
       * @deprecated Use `servers.recreate(id)`; this alias stays for existing code.
       * @param {string} id @param {RequestOptions} [o] @returns {Promise<{ server: import("./types.js").Server }>}
       */
      recycle: (id, o) => call("servers.recycle", { id }, o),
      /** Automation rules of a server (maximum runtime, idle stop, scheduled destroy, spend cap, schedule). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ rules: Record<string, any>, nextStopAt: string | null }>} */
      getAutomation: (id, o) => call("servers.getAutomation", { id }, o),
      /** Set or clear rules: a key sent as `null` clears that rule, a key left out is unchanged. @param {string} id @param {{ maxRuntimeHours?: number | null, idle?: { thresholdPct: number, minutes: number } | null, destroyAt?: string | null, stopAt?: string | null, spendCapCents?: number | null, schedule?: Record<string, any> | null }} body @param {RequestOptions} [o] @returns {Promise<{ rules: Record<string, any>, nextStopAt: string | null }>} */
      setAutomation: (id, body, o) =>
        call("servers.setAutomation", { id }, { body, ...o }),
      /** Clear every rule of the server. Needs scope `servers`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ rules: Record<string, any>, nextStopAt: string | null }>} */
      clearAutomation: (id, o) => call("servers.clearAutomation", { id }, o),
      /** Price the reserved terms (1, 3, 6 months) of a running server; nothing is charged. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ quote: Record<string, any> }>} */
      quoteReservation: (id, o) => call("servers.quoteReservation", { id }, o),
      /** Reserve a running server for a term; debits the whole term once. `acceptTerms: true` is your express request. A random Idempotency-Key is sent unless you pass one. @param {string} id @param {{ months: 1 | 3 | 6, expectedTotalMicros?: string, acceptTerms: true }} body @param {RequestOptions} [o] @returns {Promise<{ reservation: Record<string, any> }>} */
      reserve: (id, body, o) =>
        call("servers.reserve", { id }, { body, ...withKey(o) }),
      /** Add a 1, 3 or 6 month term to the server's active reservation (the quote of such a server prices the extension). Debits the added term once; 409 `extension_failed` when the platform does not accept it (nothing charged). A random Idempotency-Key is sent unless you pass one. @param {string} id @param {{ months: 1 | 3 | 6, expectedTotalMicros?: string, acceptTerms: true, acceptExpiry?: boolean }} body @param {RequestOptions} [o] @returns {Promise<{ reservation: Record<string, any> }>} */
      extendReservation: (id, body, o) =>
        call("servers.extendReservation", { id }, { body, ...withKey(o) }),
    };

    this.reservations = {
      /** One page of reservations. @param {PageParams & { status?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ reservations: Record<string, any>[], nextCursor: string | null }>} */
      list: (q, o) => call("reservations.list", {}, { query: q, ...o }),
      /** Every reservation, following `nextCursor` across pages. @param {PageParams & { status?: string }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<Record<string, any>, void, undefined>} */
      iter: (q, o) => iter("reservations.list", "reservations")(q, o),
      /** What ending a reservation now would refund (read only; 404 `feature_unavailable` while reserved pricing is off). Needs scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ quote: Record<string, any> }>} */
      quoteCancel: (id, o) => call("reservations.quoteCancel", { id }, o),
      /** End a reservation early at the quoted refund: send `refundMicros` and `quotedAt` of the quote as `expectedRefundMicros` and `quotedAt`. A random Idempotency-Key is sent unless you pass one. @param {string} id @param {{ expectedRefundMicros: string, quotedAt: string }} body @param {RequestOptions} [o] @returns {Promise<{ reservation: Record<string, any>, creditedMicros: string, creditedUsd: string }>} */
      cancel: (id, body, o) =>
        call("reservations.cancel", { id }, { body, ...withKey(o) }),
    };

    this.endpoints = {
      /** Serverless endpoints (404 `feature_unavailable` while the feature is off). @param {RequestOptions} [o] @returns {Promise<{ endpoints: Record<string, any>[] }>} */
      list: (o) => call("endpoints.list", {}, o),
      /** Create a serverless endpoint. Without `monthlySpendCapUsd` it gets the platform's default monthly cap for new endpoints, if one is set (`monthlySpendCapFromDefault: true`); `null` means no cap. @param {Record<string, any>} body see the API reference @param {RequestOptions} [o] @returns {Promise<{ endpoint: Record<string, any>, monthlySpendCapFromDefault: boolean }>} */
      create: (body, o) => call("endpoints.create", {}, { body, ...o }),
      /**
       * Create an endpoint from a model id in one call: the server picks the worker template, the cheapest plan in stock that fits,
       * the disk and the variables (`fromModel` in the answer). `dryRun: true` answers the choice and its hourly price without creating
       * anything. A gated model needs `hfTokenSecret`, the name of a stored secret holding a Hub access token.
       * `modelCache` (`{ enabled: true, sizeGb: 10 to 1000 }` or `{ enabled: false }`) adds `sizeGb` to each worker's disk (billed
       * at the plan's disk price) so a worker that starts again on its own machine finds the weights it downloaded; it is refused
       * with 404 `feature_unavailable` while the model cache is switched off for the account.
       * @param {string} model a Hub id (`Qwen/Qwen2.5-7B-Instruct`), a model page address or slug
       * @param {{ name?: string, hfTokenSecret?: string, minWorkers?: number, maxWorkers?: number, modelCache?: { enabled: boolean, sizeGb?: number }, dryRun?: boolean }} [opts]
       * @param {RequestOptions} [o]
       * @returns {Promise<{ endpoint?: Record<string, any>, fromModel: Record<string, any>, dryRun?: boolean }>}
       */
      createFromModel: (model, opts, o) => {
        const { dryRun, ...rest } = opts ?? {};
        return call(
          "endpoints.create",
          {},
          {
            body: { model, ...rest },
            ...o,
            ...(dryRun ? { query: { dryRun: "1" } } : {}),
          }
        );
      },
      /** The endpoint with its workers and recent scaling events. @param {string} id @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      get: (id, o) => call("endpoints.get", { id }, o),
      /** Change an endpoint's scaling settings (only the fields given), e.g. `{ monthlySpendCapUsd: 50, resumeAtNewMonth: true, releaseStoppedAtCap: true }`. @param {string} id @param {Record<string, any>} body only the fields to change @param {RequestOptions} [o] @returns {Promise<{ endpoint: Record<string, any> }>} */
      update: (id, body, o) => call("endpoints.update", { id }, { body, ...o }),
      /** Delete an endpoint: requests stop at once, workers are released within minutes. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      delete: (id, o) => call("endpoints.delete", { id }, o),
      /** Refuse requests and release workers. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ endpoint: Record<string, any> }>} */
      pause: (id, o) => call("endpoints.pause", { id }, o),
      /** Resume a paused endpoint. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ endpoint: Record<string, any> }>} */
      resume: (id, o) => call("endpoints.resume", { id }, o),
      /** Requests, jobs, queue wait and execution percentiles, job outcomes, workers, cold starts and cost per hour and per 1000 calls over time. @param {string} id @param {{ window?: "1h" | "24h" | "7d", range?: "1h" | "24h" | "7d" }} [q] @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      metrics: (id, q, o) =>
        call("endpoints.metrics", { id }, { query: q, ...o }),
      /** GET a path on a ready worker, e.g. `/v1/models`. The answer is parsed as JSON (null when it is not JSON). @param {string} id @param {string} path without a leading slash @param {Record<string, unknown>} [q] @param {RequestOptions} [o] @returns {Promise<any>} */
      proxyGet: (id, path, q, o) =>
        call(
          "endpoints.proxyGet",
          { id, "...path": path.replace(/^\/+/, "") },
          { query: q, ...o }
        ),
      /** POST a JSON body to a path on a ready worker. @param {string} id @param {string} path without a leading slash @param {unknown} [body] @param {RequestOptions} [o] @returns {Promise<any>} */
      proxy: (id, path, body, o) =>
        call(
          "endpoints.proxy",
          { id, "...path": path.replace(/^\/+/, "") },
          { body, ...o }
        ),
      /** Call the OpenAI-style base URL of a ready worker, e.g. `chat/completions` (POST, the default) or `models` (GET). @param {string} id @param {string} path under `/v1`, without a leading slash @param {{ method?: "GET" | "POST", body?: unknown, query?: Record<string, unknown> } & RequestOptions} [o] @returns {Promise<any>} */
      openai: (id, path, { method = "POST", body, query, ...o } = {}) =>
        method.toUpperCase() === "GET"
          ? this.endpoints.openaiGet(id, path, query, o)
          : call(
              "endpoints.openai",
              { id, "...path": path.replace(/^\/+/, "") },
              { body, ...o }
            ),
      /** GET a path under `/v1` on the OpenAI-style base URL of a ready worker, e.g. `models`. @param {string} id @param {string} path without a leading slash @param {Record<string, unknown>} [q] @param {RequestOptions} [o] @returns {Promise<any>} */
      openaiGet: (id, path, q, o) =>
        call(
          "endpoints.openaiGet",
          { id, "...path": path.replace(/^\/+/, "") },
          { query: q, ...o }
        ),
      /** Recent async jobs of an endpoint. @param {string} id @param {{ limit?: number }} [q] @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      listJobs: (id, q, o) =>
        call("endpoints.listJobs", { id }, { query: q, ...o }),
      /** Queue an async job (request up to 1 MB); `priority`, `queueTtlSeconds` and `resultTtlSeconds` are optional. A random Idempotency-Key is sent unless you pass `idempotencyKey`, so a retried submit never queues the job twice. @param {string} id @param {import("./types.js").EndpointJobInput} body @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      createJob: (id, body, o) =>
        call("endpoints.createJob", { id }, { body, ...withKey(o) }),
      /**
       * Status of one job, with its answer once finished. `q.waitSeconds` (up to 60) holds the answer until the job has
       * ended or that time has passed; `waitJob` loops it for longer waits.
       * @param {string} id @param {string} jobId @param {RequestOptions & { waitSeconds?: number }} [o] @returns {Promise<Record<string, any>>}
       */
      getJob: (id, jobId, o) => {
        const { waitSeconds, ...rest } = o ?? {};
        return call(
          "endpoints.getJob",
          { id, jobId },
          waitSeconds
            ? {
                ...rest,
                query: { waitSeconds },
                timeoutMs: Math.max(
                  rest.timeoutMs ?? this.timeoutMs,
                  (waitSeconds + 15) * 1000
                ),
              }
            : rest
        );
      },
      /**
       * Wait until a job has ended (succeeded, failed, cancelled or expired) and resolve with `{ job }`, answer included.
       * Each call waits up to 60 seconds on the server (`waitSeconds`); this repeats it until `timeoutSeconds` (default
       * 600) has passed, then resolves with the job as it is (check `job.status`).
       * @param {string} id @param {string} jobId @param {RequestOptions & { timeoutSeconds?: number }} [o] @returns {Promise<Record<string, any>>}
       */
      waitJob: async (id, jobId, o) => {
        const { timeoutSeconds = 600, ...rest } = o ?? {};
        const until = Date.now() + timeoutSeconds * 1000;
        const ended = ["succeeded", "failed", "cancelled", "expired"];
        // A server that does not hold the read (an older one ignores `waitSeconds`) answers at once: pause before the
        // next look, 1 s and doubling up to 10 s while it keeps answering early, so it is never polled in a tight loop.
        let pauseMs = WAIT_MIN_PAUSE_MS;
        while (true) {
          const left = Math.ceil((until - Date.now()) / 1000);
          const waitSeconds = Math.max(1, Math.min(60, left));
          const started = Date.now();
          const res = await this.endpoints.getJob(id, jobId, {
            ...rest,
            waitSeconds,
          });
          if (ended.includes(res?.job?.status) || left <= 60) {
            return res;
          }
          if (Date.now() - started < waitSeconds * 1000) {
            await this.sleep(pauseMs);
            pauseMs = Math.min(pauseMs * 2, WAIT_MAX_PAUSE_MS);
          } else {
            pauseMs = WAIT_MIN_PAUSE_MS;
          }
        }
      },
      /** Cancel a job that has not finished. @param {string} id @param {string} jobId @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      cancelJob: (id, jobId, o) =>
        call("endpoints.cancelJob", { id, jobId }, o),
      /**
       * Send a job that failed, was cancelled or expired again as a new job (`retryOf` names the original). Priority and
       * lifetimes are the original's unless `body` sets them. 409 `job_request_gone` when its request is no longer
       * stored (submit with `keepRequest: true` to keep it). A random Idempotency-Key is sent unless you pass `idempotencyKey`.
       * @param {string} id @param {string} jobId @param {{ priority?: number, queueTtlSeconds?: number, resultTtlSeconds?: number }} [body] @param {RequestOptions} [o] @returns {Promise<Record<string, any>>}
       */
      retryJob: (id, jobId, body, o) =>
        call(
          "endpoints.retryJob",
          { id, jobId },
          { body: body ?? {}, ...withKey(o) }
        ),
      /**
       * Cancel every job still waiting for a worker (running jobs are not touched); `olderThanSeconds` only those that
       * waited that long, `dryRun: true` only counts them. Resolves with `{ count, dryRun }`. Needs scope `full`.
       * @param {string} id @param {{ olderThanSeconds?: number, dryRun?: boolean }} [body] @param {RequestOptions} [o] @returns {Promise<{ count: number, dryRun: boolean }>}
       */
      purgeJobs: (id, body, o) =>
        call("endpoints.purgeJobs", { id }, { body: body ?? {}, ...o }),
      /** Health summary: workers by state, queue, recent results, update and pause state, `status` (ok, degraded, down, paused) and `reasons`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ health: Record<string, any> }>} */
      health: (id, o) => call("endpoints.health", { id }, o),
      /** Per-request log (kept 7 days, newest first). @param {string} id @param {{ status?: string, kind?: string, limit?: number, before?: string, format?: string }} [q] @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      listRequests: (id, q, o) =>
        call("endpoints.listRequests", { id }, { query: q, ...o }),
      /** Recent log lines of every worker server, or of one with `worker` (`{ workers: [{ serverId, label, status, logs, error }], skipped }`). @param {string} id @param {{ tail?: number, worker?: string }} [q] @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      logs: (id, q, o) => call("endpoints.logs", { id }, { query: q, ...o }),
      /** The log tail of the worker that ran a job (`{ job: { available, reason, logs, serverId, ... } }`; `reason` is `not_dispatched`, `worker_gone` or `unreadable` when there is none). @param {string} id @param {string} jobId @param {{ tail?: number }} [q] @param {RequestOptions} [o] @returns {Promise<{ job: Record<string, any> }>} */
      jobLogs: (id, jobId, q, o) =>
        call("endpoints.jobLogs", { id, jobId }, { query: q, ...o }),
      /** The scaling presets (`scale_to_zero`, `always_warm`, `burst`) with their settings and hourly cost idle and at full load (micros). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ presets: Record<string, any>[], workerHourlyMicros: string, warmWorkerHourlyMicros: string, hasGroups: boolean }>} */
      presets: (id, o) => call("endpoints.presets", { id }, o),
      /** Apply a scaling preset (never a rolling update). @param {string} id @param {"scale_to_zero" | "always_warm" | "burst"} preset @param {RequestOptions} [o] @returns {Promise<{ endpoint: import("./types.js").EndpointInfo }>} */
      applyPreset: (id, preset, o) =>
        call("endpoints.applyPreset", { id }, { body: { preset }, ...o }),
      /** Past configurations, newest first, with who, when, `changes` and `changesFromCurrent` (variable names only). @param {string} id @param {{ limit?: number }} [q] @param {RequestOptions} [o] @returns {Promise<{ releases: Record<string, any>[], hasMore: boolean }>} */
      releases: (id, q, o) =>
        call("endpoints.releases", { id }, { query: q, ...o }),
      /** Put release `version` back; a worker setup change starts a rolling update. `changed` is false when nothing differed. @param {string} id @param {number} version @param {RequestOptions} [o] @returns {Promise<{ endpoint: import("./types.js").EndpointInfo, changed: boolean }>} */
      restoreRelease: (id, version, o) =>
        call(
          "endpoints.restoreRelease",
          { id, version: String(version) },
          { body: {}, ...o }
        ),
      /**
       * Control the rolling update that follows a change of template, disk, environment or constraints (`update`): `resume` a paused one,
       * `cancel` a running one (workers keep running as they are), `start` it again for workers on an older setup, `rollback` to the settings from before.
       * @param {string} id @param {"resume" | "cancel" | "start" | "rollback"} action @param {RequestOptions} [o] @returns {Promise<{ endpoint: import("./types.js").EndpointInfo }>}
       */
      rollout: (id, action, o) =>
        call("endpoints.rollout", { id }, { body: { action }, ...o }),
      /** The endpoint's worker groups with plan prices and learned throughput. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ groups: import("./types.js").EndpointGroup[] }>} */
      groups: (id, o) => call("endpoints.groups", { id }, o),
      /** Replace the worker groups (up to 5, filled in the order given; `[]` returns to one implicit group). @param {string} id @param {import("./types.js").EndpointGroupInput[]} groups @param {RequestOptions} [o] @returns {Promise<{ groups: import("./types.js").EndpointGroup[] }>} */
      setGroups: (id, groups, o) =>
        call("endpoints.setGroups", { id }, { body: { groups }, ...o }),
    };

    this.volumes = {
      /** Mount one by passing `volumeId` to `servers.create`. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ volumes: Record<string, any>[], limits: { minGb: number, maxGb: number }, nextCursor: string | null }>} */
      list: (q, o) => call("volumes.list", {}, { query: q, ...o }),
      /** Every volume, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<Record<string, any>, void, undefined>} */
      iter: (q, o) => iter("volumes.list", "volumes")(q, o),
      /** Ids of your free volumes that a server of this plan (slug) can mount. @param {string} plan @param {RequestOptions} [o] @returns {Promise<{ fits: string[], checked: number }>} */
      fit: (plan, o) => call("volumes.fit", {}, { query: { plan }, ...o }),
      /** Regions and prices for a volume of this size (by region only; a volume is created with `optionsForPlan`). @param {number} sizeGb @param {RequestOptions} [o] @returns {Promise<{ sizeGb: number, regions: { region: string, hourlyMicros: string, hourlyUsd: string, monthlyMicros: string, monthlyUsd: string, maxSizeGb: number }[] }>} */
      options: (sizeGb, o) =>
        call("volumes.options", {}, { query: { sizeGb }, ...o }),
      /** The price of a volume for a GPU plan, on a machine that has the plan now (`option`; `offer` is its deprecated name, same object); pass its `hourlyMicros` to `create`. @param {string} planId @param {number} sizeGb @param {RequestOptions} [o] @returns {Promise<{ sizeGb: number, option: { planId: string, region: string, hourlyMicros: string, hourlyUsd: string, monthlyMicros: string, monthlyUsd: string, perGbMonthMicros: string, perGbMonthUsd: string, maxSizeGb: number }, offer: Record<string, any> }>} */
      optionsForPlan: (planId, sizeGb, o) =>
        call("volumes.options", {}, { query: { sizeGb, planId }, ...o }),
      /** @deprecated Use `options` (same call, new path). @param {number} sizeGb @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      offers: (sizeGb, o) =>
        call("volumes.options", {}, { query: { sizeGb }, ...o }),
      /** @deprecated Use `optionsForPlan` (same call, new path). @param {string} planId @param {number} sizeGb @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      offersForPlan: (planId, sizeGb, o) =>
        call("volumes.options", {}, { query: { sizeGb, planId }, ...o }),
      /** Needs scope `full`. Created on a machine that offers `planId`; servers with it run there. Billed per second while it exists. @param {{ name: string, sizeGb: number, planId: string, shownHourlyMicros: string }} body @param {RequestOptions} [o] @returns {Promise<{ volume: Record<string, any> }>} */
      create: (body, o) => call("volumes.create", {}, { body, ...o }),
      /** Whether a server with this volume can start now: `available_now` (with `plans`), `busy`, `no_fit`, `in_use` (a server or an import uses it), `legacy`, `unknown`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ availability: { volumeId: string, state: string, plans: { id: string, slug: string, name: string, gpuModel: string, gpuCount: number, hourlyPriceMicros: string, hourlyPriceUsd: string }[], checkedAt: string } }>} */
      availability: (id, o) => call("volumes.availability", { id }, o),
      /** One volume by id. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ volume: Record<string, any> }>} */
      get: (id, o) => call("volumes.get", { id }, o),
      /** Deletes the data for good; `confirm` must equal the volume's name. @param {string} id @param {string} confirm @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      delete: (id, confirm, o) =>
        call("volumes.delete", { id }, { query: { confirm }, ...o }),
      /** Needs scope `full` and `storage.manage`. Changes the name only; a mounted volume keeps working. @param {string} id @param {string} name @param {RequestOptions} [o] @returns {Promise<{ volume: Record<string, any> }>} */
      rename: (id, name, o) =>
        call("volumes.rename", { id }, { body: { name }, ...o }),
      /** Price of filling this volume (404 `feature_unavailable` while volume import is off). Nothing is launched. `source` is `{ type: "url", url, fileName?, sha256? }`, `{ type: "huggingface", repo, repoType?, revision?, tokenSecret? }` or `{ type: "bucket", connectionId, path }`. @param {string} id @param {{ source: Record<string, any>, folder?: string, expectedSizeGb?: number, maxMinutes?: number }} body @param {RequestOptions} [o] @returns {Promise<{ quote: Record<string, any> }>} */
      importQuote: (id, body, o) =>
        call("volumes.importQuote", { id }, { body, ...o }),
      /** Needs scope `full` and `storage.manage`. Starts the import: the same body as `importQuote` plus `shownMaxChargeMicros` from the quote. An import machine on the volume's machine downloads and is destroyed; follow it with `transfers.get` (kind `import`). @param {string} id @param {{ source: Record<string, any>, folder?: string, expectedSizeGb?: number, maxMinutes?: number, shownMaxChargeMicros: string }} body @param {RequestOptions} [o] @returns {Promise<{ transfer: Record<string, any>, quote: Record<string, any> }>} */
      import: (id, body, o) => call("volumes.import", { id }, { body, ...o }),
    };

    this.transfers = {
      /** One page of data transfers. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ transfers: Record<string, any>[], nextCursor: string | null }>} */
      list: (q, o) => call("transfers.list", {}, { query: q, ...o }),
      /** Every data transfer, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<Record<string, any>, void, undefined>} */
      iter: (q, o) => iter("transfers.list", "transfers")(q, o),
      /** Copy between two running servers (`kind: "copy"`), or back up or restore through a cloud connection (404 `feature_unavailable` while that is off). @param {{ kind: "copy", srcInstanceId: string, dstInstanceId: string, srcPath: string, dstPath: string } | { kind: "backup" | "restore", connectionId: string, instanceId: string, instancePath: string, cloudPath: string }} body @param {RequestOptions} [o] @returns {Promise<{ transfer: Record<string, any> }>} */
      start: (body, o) => call("transfers.start", {}, { body, ...o }),
      /** One data transfer by id. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ transfer: Record<string, any> }>} */
      get: (id, o) => call("transfers.get", { id }, o),
      /** Needs scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ transfer: Record<string, any> }>} */
      cancel: (id, o) => call("transfers.cancel", { id }, o),
      /** Restore a finished backup onto its own server, or onto `instanceId` (a running server of the organization). Files with the same name there are overwritten. 404 `feature_unavailable` while cloud storage is off. @param {string} id @param {{ instanceId?: string, acknowledgeInsecureHost?: boolean }} [body] @param {RequestOptions} [o] @returns {Promise<{ transfer: Record<string, any> }>} */
      restore: (id, body, o) =>
        call("transfers.restore", { id }, { body: body ?? {}, ...o }),
      /** Cloud backup schedules: hourly, daily or weekly (404 `feature_unavailable` while cloud storage is off). @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ schedules: Record<string, any>[], nextCursor: string | null }>} */
      listSchedules: (q, o) =>
        call("transfers.listSchedules", {}, { query: q, ...o }),
      /** `frequency` is `hourly`, `daily` (default) or `weekly`; times are UTC (`hourUtc` 0-23, `weekday` 0 = Sunday, required with `weekly`); `endsAt` is an optional ISO end time. @param {{ connectionId: string, instanceId: string, instancePath: string, cloudPath: string, frequency?: "hourly" | "daily" | "weekly", weekday?: number, hourUtc?: number, endsAt?: string }} body @param {RequestOptions} [o] @returns {Promise<{ schedule: Record<string, any> }>} */
      createSchedule: (body, o) =>
        call("transfers.createSchedule", {}, { body, ...o }),
      /** Delete a transfer schedule. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ id: string, deleted: boolean }>} */
      deleteSchedule: (id, o) => call("transfers.deleteSchedule", { id }, o),
    };

    this.cloudConnections = {
      /** Credentials are never returned. 404 `feature_unavailable` while the feature is off. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ connections: Record<string, any>[], nextCursor: string | null }>} */
      list: (q, o) => call("cloudConnections.list", {}, { query: q, ...o }),
      /** Owner or admin key with scope `full`. @param {{ kind: "s3" | "b2", name: string, bucket: string, accessKeyId: string, secretAccessKey: string, endpoint?: string, region?: string }} body @param {RequestOptions} [o] @returns {Promise<{ connection: Record<string, any> }>} */
      create: (body, o) => call("cloudConnections.create", {}, { body, ...o }),
      /** Delete a cloud storage connection. @param {string} id @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      delete: (id, o) => call("cloudConnections.delete", { id }, o),
    };

    this.registries = {
      /** Host, username and the last four characters of the token; never the token. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ registries: { id: string, host: string, username: string, last4: string, createdAt: string }[], nextCursor: string | null }>} */
      list: (q, o) => call("registries.list", {}, { query: q, ...o }),
      /** Owner or admin key with scope `full`; the token is write-only. @param {{ host: string, username: string, token: string }} body @param {RequestOptions} [o] @returns {Promise<{ registry: Record<string, any> }>} */
      create: (body, o) => call("registries.create", {}, { body, ...o }),
      /** Delete a saved registry login. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      delete: (id, o) => call("registries.delete", { id }, o),
      /** Rotate the username and/or token (the host does not change). @param {string} id @param {{ username?: string, token?: string }} body @param {RequestOptions} [o] @returns {Promise<{ registry: { id: string, host: string, username: string, last4: string, createdAt: string } }>} */
      update: (id, body, o) =>
        call("registries.update", { id }, { body, ...o }),
      /** Try a saved login against the registry's own sign-in (nothing is pulled): `result` `accepted`, `refused` or `unchecked` with `reason`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ check: { host: string, result: "accepted" | "refused" | "unchecked", reason: string | null } }>} */
      check: (id, o) => call("registries.check", { id }, o),
    };
    /**
     * Saved variable sets (behind `launch.variableSets`): named sets of environment variables, secret values included,
     * attached to a launch with `servers.create({ ..., variableSetIds: [...] })`. Values are write-only: every answer
     * carries the variable names only.
     */
    this.variableSets = {
      /** @param {RequestOptions} [o] @returns {Promise<{ variableSets: { id: string, name: string, variableNames: string[], createdAt: string, updatedAt: string }[] }>} */
      list: (o) => call("variableSets.list", {}, o),
      /** @param {{ name: string, variables: Record<string, string> }} body @param {RequestOptions} [o] @returns {Promise<{ variableSet: { id: string, name: string, variableNames: string[], createdAt: string, updatedAt: string } }>} */
      create: (body, o) => call("variableSets.create", {}, { body, ...o }),
      /** By id or name. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ variableSet: { id: string, name: string, variableNames: string[], createdAt: string, updatedAt: string } }>} */
      get: (id, o) => call("variableSets.get", { id }, o),
      /** `variables` are merged in: a value replaces, `null` removes. @param {string} id @param {{ name?: string, variables?: Record<string, string | null> }} body @param {RequestOptions} [o] @returns {Promise<{ variableSet: Record<string, any> }>} */
      update: (id, body, o) =>
        call("variableSets.update", { id }, { body, ...o }),
      /** @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      delete: (id, o) => call("variableSets.delete", { id }, o),
    };

    this.apiKeys = {
      /** Active keys (never the secrets) with their last use: `lastUsedAt`, `lastUsedNetwork` (the /24 or /48 of the last caller, never the full address) and `callCount` (approximate). Needs the `api_keys.manage` permission. @param {RequestOptions} [o] @returns {Promise<{ keys: Record<string, any>[] }>} */
      list: (o) => call("apiKeys.list", {}, o),
      /**
       * Create a key; the secret is in `key.key` of this response only. Needs a key with scope `full`; the new key acts as the same member.
       * `allowedCidrs` (up to 20 blocks) makes the key refuse calls from any other address with 401.
       * `endpointId` binds the key to one serverless endpoint: it can then only call that endpoint's proxy, OpenAI-style and jobs routes.
       * `monthlyLimitCents` sets a monthly spending limit (when spending limits per key are offered; 404 `feature_unavailable` otherwise).
       * @param {{ name: string, scope?: "read" | "servers" | "full", expiresAt?: string | null, allowedCidrs?: string[], permissions?: string[], endpointId?: string | null, monthlyLimitCents?: number | null }} body @param {RequestOptions} [o]
       * @returns {Promise<{ key: Record<string, any> }>}
       */
      create: (body, o) => call("apiKeys.create", {}, { body, ...o }),
      /** Revoke an API key; calls with it fail from then on. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ revoked: boolean, id: string }>} */
      revoke: (id, o) => call("apiKeys.revoke", { id }, o),
      /**
       * Edit a key: `name` freely; `scope`, `permissions` and `expiresAt` only narrow (403 `key_change_widens` otherwise);
       * `allowedCidrs` replaces the IP allowlist (`[]` removes it). The secret and id do not change.
       * @param {string} id @param {{ name?: string, scope?: "read" | "servers" | "full", permissions?: string[], expiresAt?: string, allowedCidrs?: string[] }} body @param {RequestOptions} [o]
       * @returns {Promise<{ key: Record<string, any> }>}
       */
      update: (id, body, o) => call("apiKeys.update", { id }, { body, ...o }),
      /**
       * New secret for a key, same settings and a new id; the secret is in `key.key` of this response only. `graceMinutes`
       * 0 (default) revokes the old secret at once, up to 1440 keeps it working that long (`previous.endsAt`).
       * @param {string} id @param {{ graceMinutes?: number }} [body] @param {RequestOptions} [o]
       * @returns {Promise<{ key: Record<string, any>, previous: { id: string, prefix: string, endsAt: string } }>}
       */
      rotate: (id, body, o) =>
        call("apiKeys.rotate", { id }, { body: body ?? {}, ...o }),
      /**
       * Set a key's monthly spending limit in US cents, or remove it with `null`. It counts this UTC month's usage of the
       * servers and endpoints launched with the key and the storage of volumes created with it; at the limit, new
       * launches, starts and volume creates with that key answer 403 `key_limit_reached`. Servers already running are
       * not stopped and volumes are not deleted.
       * @param {string} id @param {number | null} monthlyLimitCents @param {RequestOptions} [o]
       * @returns {Promise<{ key: { id: string, monthlyLimitMicros: string | null, monthlyLimitUsd: string | null, monthToDateMicros: string, monthToDateUsd: string } }>}
       */
      setSpendingLimit: (id, monthlyLimitCents, o) =>
        call(
          "apiKeys.setSpendingLimit",
          { id },
          { body: { monthlyLimitCents }, ...o }
        ),
    };

    /** Notify-only alerts (GPU idle, disk or GPU memory full, server stopped, spend today): one email and one `alert.triggered` webhook per episode; never stops a server. 404 `feature_unavailable` while the platform has alerts switched off. */
    this.alerts = {
      /** The organization's alerts; with `serverId`, that server's and the organization-wide ones. @param {{ serverId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ alerts: Record<string, any>[] }>} */
      list: (q, o) => call("alerts.list", {}, { query: q, ...o }),
      /** `{ kind: "gpu_idle" | "disk_full" | "gpu_memory" | "server_stopped" | "spend_today", serverId?, thresholdPercent?, minutes?, amountCents?, enabled? }`; without `serverId` it covers every server. `{ kind: "gpu_idle" }` alone is the "idle for 30 minutes" preset. @param {Record<string, any>} body @param {RequestOptions} [o] @returns {Promise<{ alert: Record<string, any> }>} */
      create: (body, o) => call("alerts.create", {}, { body, ...o }),
      /** One alert rule by id. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ alert: Record<string, any> }>} */
      get: (id, o) => call("alerts.get", { id }, o),
      /** Level or switch only (`thresholdPercent`, `minutes`, `amountCents`, `enabled`); kind and server never change. @param {string} id @param {Record<string, any>} body @param {RequestOptions} [o] @returns {Promise<{ alert: Record<string, any> }>} */
      update: (id, body, o) => call("alerts.update", { id }, { body, ...o }),
      /** Delete an alert rule. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean, id: string }>} */
      delete: (id, o) => call("alerts.delete", { id }, o),
    };
    this.budget = {
      /** Monthly budget, alert levels and this month's spend. @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      get: (o) => call("budget.get", {}, o),
      /** Amounts in cents; `null` clears an amount; `hardStop: true` needs `confirmHardStop: true`. @param {{ monthlyBudgetCents?: number | null, alertThresholds?: (50 | 80 | 100)[], hardStop?: boolean, lowBalanceCents?: number | null, confirmHardStop?: boolean }} body @param {RequestOptions} [o] @returns {Promise<Record<string, any>>} */
      set: (body, o) => call("budget.set", {}, { body, ...o }),
      /** This month's spend against the budget (the console banner's level and percent). @param {RequestOptions} [o] @returns {Promise<{ status: { month: string, level: "none" | "ok" | "warn" | "critical" | "reached", percent: number, hardStop: boolean, spentMicros: string, spentUsd: string, budgetMicros: string | null, budgetUsd: string | null } }>} */
      status: (o) => call("budget.status", {}, o),
    };

    this.notifications = {
      /** Email and in-app switches of the key's member, the organization's webhook switch, `runningReminderHours` (hours before the "still running" reminder; null = off) and `weeklySummary` (the weekly spend summary mail; off by default). @param {RequestOptions} [o] @returns {Promise<{ categories: Record<string, any>[], runningReminderHours?: number | null, weeklySummary?: boolean, canEditWebhooks: boolean }>} */
      get: (o) => call("notifications.get", {}, o),
      /** Change the notification switches. @param {{ user?: Record<string, { email: boolean, inApp: boolean }>, org?: Record<string, { webhook: boolean }>, runningReminderHours?: number | null, weeklySummary?: boolean }} body `runningReminderHours`: 1 to 720, or null to switch the reminder off; `weeklySummary`: the weekly spend summary mail @param {RequestOptions} [o] @returns {Promise<{ categories: Record<string, any>[], runningReminderHours?: number | null, weeklySummary?: boolean, canEditWebhooks: boolean }>} */
      set: (body, o) => call("notifications.set", {}, { body, ...o }),
      /** The in-app notifications of the member the key acts as, newest first, with the unread count. @param {{ limit?: number }} [q] 1 to 100, default 20 @param {RequestOptions} [o] @returns {Promise<{ items: Record<string, any>[], unread: number }>} */
      inbox: (q, o) => call("notifications.inbox", {}, { query: q, ...o }),
      /** Mark every in-app notification as read. @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      markRead: (o) => call("notifications.markRead", {}, o),
    };

    this.support = {
      /** Support tickets of the organization, latest activity first. @param {PageParams & { status?: "open" | "pending" | "closed" }} [q] @param {RequestOptions} [o] @returns {Promise<{ tickets: Record<string, any>[], nextCursor: string | null }>} */
      listTickets: (q, o) =>
        call("support.listTickets", {}, { query: q, ...o }),
      /** Every support ticket, following `nextCursor` across pages. @param {PageParams & { status?: "open" | "pending" | "closed" }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<Record<string, any>, void, undefined>} */
      iterTickets: (q, o) => iter("support.listTickets", "tickets")(q, o),
      /** Open a ticket. `priority` is low, normal (default) or high. @param {{ subject: string, message: string, category?: string, priority?: "low" | "normal" | "high", serverId?: string }} body @param {RequestOptions} [o] @returns {Promise<{ ticket: Record<string, any> }>} */
      createTicket: (body, o) =>
        call("support.createTicket", {}, { body, ...o }),
      /** One ticket with its messages, oldest first. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ ticket: Record<string, any> }>} */
      getTicket: (id, o) => call("support.getTicket", { id }, o),
      /** Reply to a ticket (reopens it; 409 `ticket_closed` on a closed one). @param {string} id @param {string} message @param {RequestOptions} [o] @returns {Promise<{ message: Record<string, any> }>} */
      reply: (id, message, o) =>
        call("support.reply", { id }, { body: { message }, ...o }),
      /** Close a ticket. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      close: (id, o) => call("support.close", { id }, o),
    };

    this.activity = {
      /** The organization's activity trail, newest first. Needs `activity.view`. @param {{ category?: "signIn" | "team" | "keys" | "servers" | "billing" | "settings", actor?: string, from?: string, to?: string, limit?: number, cursor?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ activity: Record<string, any>[], nextCursor: string | null }>} */
      list: (q, o) => call("activity.list", {}, { query: q, ...o }),
      /** Every activity entry, following `nextCursor` across pages. @param {{ category?: "signIn" | "team" | "keys" | "servers" | "billing" | "settings", actor?: string, from?: string, to?: string, limit?: number }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<Record<string, any>, void, undefined>} */
      iter: (q, o) => iter("activity.list", "activity")(q, o),
      /** The filtered trail as CSV text (at most 5,000 rows). @param {{ category?: "signIn" | "team" | "keys" | "servers" | "billing" | "settings", actor?: string, from?: string, to?: string }} [q] @param {RequestOptions} [o] @returns {Promise<string>} */
      export: (q, o) =>
        call("activity.export", {}, { query: q, text: true, ...o }),
      /** Networks (/24, /48) the organization was used from in the last 90 days, with first and last use. 404 `feature_unavailable` while the networks list is off. @param {RequestOptions} [o] @returns {Promise<{ networks: { network: string, firstSeenAt: string, lastSeenAt: string, events: number, signIns: number, keys: number, actors: number }[] }>} */
      networks: (o) => call("activity.networks", {}, o),
    };

    this.organization = {
      /** Rename the organization or change its billing email or country (send only what changes; needs scope `full`). @param {{ name?: string, billingEmail?: string | null, country?: string | null }} body @param {RequestOptions} [o] @returns {Promise<{ organization: { id: string, name: string, billingEmail: string | null, country: string | null } }>} */
      update: (body, o) => call("organization.update", {}, { body, ...o }),
      /** Launch defaults: SSH keys `servers.create` installs when the request names none, the automatic stop it adds when the request has no `automation` (0 = none), and a preferred region (soft, orders suggestions only); `null` = not chosen. @param {RequestOptions} [o] @returns {Promise<{ defaults: import("./types.js").OrgDefaults }>} */
      defaults: (o) => call("organization.defaults", {}, o),
      /** Change the launch defaults (send only what changes, `null` resets one). Needs scope `full` and `settings.manage`. @param {{ sshKeyIds?: string[] | null, autoStopHours?: number | null, region?: "na" | "eu" | "ap" | "other" | null }} body `autoStopHours`: 1 to 720, 0 = no automatic stop @param {RequestOptions} [o] @returns {Promise<{ defaults: import("./types.js").OrgDefaults }>} */
      setDefaults: (body, o) =>
        call("organization.setDefaults", {}, { body, ...o }),
    };

    this.profile = {
      /** Display name, language and time zone of the member the key acts for. Needs scope `full`. E-mail, password, two-factor and passkeys are never available through an API key. @param {RequestOptions} [o] @returns {Promise<{ profile: { name: string, locale: string, timeZone: string | null } }>} */
      get: (o) => call("profile.get", {}, o),
      /** Change the display name, language and/or time zone (IANA name, null = UTC). Needs scope `full`. @param {{ name?: string, locale?: string, timeZone?: string | null }} body @param {RequestOptions} [o] @returns {Promise<{ profile: { name: string, locale: string, timeZone: string | null } }>} */
      update: (body, o) => call("profile.update", {}, { body, ...o }),
      /** Sign-ins of the key's member in the last 90 days, newest first: time, method, network (/24 or /48, never the full address), browser and OS. Needs scope `full`. 404 `feature_unavailable` while the sign-in history is off. @param {RequestOptions} [o] @returns {Promise<{ signIns: { at: string, method: string, network: string | null, browser: string | null, os: string | null, commandLine: boolean }[] }>} */
      signIns: (o) => call("profile.signIns", {}, o),
    };

    this.children = {
      /** Sub-accounts of the organization with balance, this month's usage and limit. 404 `feature_unavailable` while sub-accounts are off. @param {RequestOptions} [o] @returns {Promise<{ children: import("./types.js").SubAccount[] }>} */
      list: (o) => call("children.list", {}, o),
      /** Create a sub-account (no card of its own; fund it with `creditTransfers.create`). Needs scope `full` and `children.manage`. A random Idempotency-Key is sent unless you pass `idempotencyKey`. @param {{ name: string, spendLimitCents?: number | null }} body @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      create: (body, o) => call("children.create", {}, { body, ...withKey(o) }),
      /** This month's usage and balances of the organization and every sub-account, with the sum. @param {RequestOptions} [o] @returns {Promise<{ usage: Record<string, any> }>} */
      usage: (o) => call("children.usage", {}, o),
      /** One sub-account by id. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      get: (id, o) => call("children.get", { id }, o),
      /** Rename or change the monthly limit (`spendLimitCents: null` removes it). Needs scope `full` and `children.manage`. @param {string} id @param {{ name?: string, spendLimitCents?: number | null }} body @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      update: (id, body, o) => call("children.update", { id }, { body, ...o }),
      /** Pause: writes there are refused and its servers stop. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      suspend: (id, o) => call("children.suspend", { id }, o),
      /** Resume a paused sub-account (its servers stay stopped). @param {string} id @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      resume: (id, o) => call("children.resume", { id }, o),
      /** Close: no servers, volumes, open requests or balance may be left. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ child: import("./types.js").SubAccount }>} */
      close: (id, o) => call("children.close", { id }, o),
    };

    this.creditTransfers = {
      /** Transfers of the organization, what can move now (`available`) and the limits. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ transfers: import("./types.js").CreditTransfer[], nextCursor: string | null, available: Record<string, any>, limits: Record<string, any> }>} */
      list: (q, o) => call("creditTransfers.list", {}, { query: q, ...o }),
      /** Move paid credit to (`to_child`) or from (`to_parent`) one of the organization's own sub-accounts. Needs scope `full`, `children.manage` and `billing.manage`. A random Idempotency-Key is sent unless you pass `idempotencyKey`: pass your own to make a retry safe. @param {{ childId: string, direction: "to_child" | "to_parent", amountCents: number, note?: string }} body @param {RequestOptions} [o] @returns {Promise<{ transfer: import("./types.js").CreditTransfer, created: boolean }>} */
      create: (body, o) =>
        call("creditTransfers.create", {}, { body, ...withKey(o) }),
    };

    this.models = {
      /**
       * Run a model by name, as data: what the model is, the GPU memory, disk and time it needs (an estimate), the template
       * and plan that fit, `launch` (the template, disk and variables to pass to `servers.create`) and the request to send
       * once it runs. Read only, any key scope; nothing is launched. 404 `feature_unavailable` while the feature is off.
       * @param {string} model a Hub id (`Qwen/Qwen2.5-7B-Instruct`, `org/repo-GGUF:Q4_K_M`), a Hub page address or an Ollama tag (`llama3.2:3b`)
       * @param {{ maxHourlyUsd?: string }} [q] most to pay per running hour, compute and disk
       * @param {RequestOptions} [o]
       * @returns {Promise<{ input: string, status: "ok" | "needs_token" | "no_capacity" | "unsupported" | "not_found" | "unavailable", model: { id: string, source: "hub" | "ollama", kind: "chat" | "embeddings" | "image" | "speech" | "unsupported", format: string, parametersB: number | null, precision: string | null, gated: boolean, license: { name: string, url: string } | null, maxContext: number | null, curated: boolean, page: string } | null, unsupportedReason: string | null, compat: "ok" | "unverified", estimate: { gpuMemoryGb: number, modelMemoryGb: number, weightsGb: number, kvCacheGb: number, overheadGb: number, contextTokens: number, kvFromLayers: boolean, diskGb: number, downloadGb: number | null, readyMinutes: number } | null, template: { id: string, slug: string, name: string } | null, useTemplate: string | null, launch: { templateId: string, diskGb: number, env: Record<string, string>, label: string } | null, plan: import("./types.js").Plan | null, hourlyMicros: string | null, hourlyUsd: string | null, reason: { code: string } | null, budget: "within" | "over" | null, faster: { plan: import("./types.js").Plan, hourlyMicros: string, hourlyUsd: string } | null, multiGpu: boolean, alternatives: { kind: "quantization" | "smaller" | "similar", model: string, gpuMemoryGb: number, hourlyMicros: string, hourlyUsd: string }[], access: { gated: boolean, secretName: string | null, tokenVariable: string | null }, usage: { api: "chat" | "embeddings" | "transcription" | "page", port: number, auth: { kind: "generated" | "variable" | "password", variable: string | null }, curl: string | null, python: string | null } | null }>}
       */
      resolve: (model, q, o) =>
        call("models.resolve", {}, { body: { model, ...q }, ...o }),
    };

    this.secrets = {
      /** Names only, never values. Reference one as an environment value `secret:NAME`. Needs scope `servers` or higher. @param {RequestOptions} [o] @returns {Promise<{ secrets: { name: string, last4: string, updatedAt: string }[] }>} */
      list: (o) => call("secrets.list", {}, o),
      /** Create a secret or rotate its value (write-only). Needs an owner or admin key with scope `full`. @param {string} name capitals, digits and underscores, starting with a letter @param {string} value @param {RequestOptions} [o] @returns {Promise<{ name: string, created: boolean }>} */
      set: (name, value, o) =>
        call("secrets.set", {}, { body: { name, value }, ...o }),
      /** 409 `secret_in_use` while a template or request references it. @param {string} name @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      delete: (name, o) =>
        call("secrets.delete", {}, { query: { name }, ...o }),
      /** Secrets limited to one template or endpoint (names only, never values). Filter with `templateId` or `endpointId`. Answers 404 `feature_unavailable` while the platform has them switched off. @param {{ templateId?: string, endpointId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ secrets: { id: string, name: string, scope: { type: "template" | "endpoint", id: string, name: string }, last4: string, updatedAt: string }[] }>} */
      listScoped: (q, o) => call("secrets.listScoped", {}, { query: q, ...o }),
      /** Create a secret that only launches of one template (`templateId`) or workers of one endpoint (`endpointId`) can use, or rotate its value. It wins over an organization-wide secret of the same name. Needs an owner or admin key with scope `full`. @param {{ name: string, value: string, templateId?: string, endpointId?: string }} body @param {RequestOptions} [o] @returns {Promise<{ id: string, name: string, scope: { type: string, id: string }, created: boolean }>} */
      setScoped: (body, o) => call("secrets.setScoped", {}, { body, ...o }),
      /** 409 `secret_in_use` while its template or endpoint references the name and no organization-wide secret would take over. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      deleteScoped: (id, o) => call("secrets.deleteScoped", { id }, o),
    };

    this.scheduledActions = {
      /** Scheduled actions: pending first, then the latest finished. Answers 404 `feature_unavailable` while the platform has them switched off. @param {{ status?: "pending" | "running" | "done" | "failed" | "cancelled", serverId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ scheduledActions: Record<string, any>[] }>} */
      list: (q, o) => call("scheduledActions.list", {}, { query: q, ...o }),
      /** Schedule one action: `start`, `stop` or `destroy` a server (`serverId`), or `launch` an earlier request again (`deploymentId`, optional `label`). `runAt` (ISO 8601 with a zone) must be 1 minute to 90 days away; it runs once, and a refusal at that time is recorded and mailed, never retried. Honours `idempotencyKey`. @param {{ action: "start" | "stop" | "destroy" | "launch", serverId?: string, deploymentId?: string, label?: string, runAt: string, timeZone?: string }} body @param {RequestOptions} [o] @returns {Promise<{ scheduledAction: Record<string, any> }>} */
      create: (body, o) => call("scheduledActions.create", {}, { body, ...o }),
      /** Cancel a pending action; 409 `not_cancellable` once it ran. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ scheduledAction: Record<string, any> }>} */
      cancel: (id, o) => call("scheduledActions.cancel", { id }, o),
    };

    this.deployments = {
      /** One page of server requests (deployments), newest first. @param {PageParams & { status?: import("./types.js").DeploymentStatus }} [q] @param {RequestOptions} [o] @returns {Promise<{ deployments: import("./types.js").Deployment[], nextCursor: string | null }>} */
      list: (q, o) => call("deployments.list", {}, { query: q, ...o }),
      /** Every deployment, following `nextCursor` across pages. @param {PageParams & { status?: import("./types.js").DeploymentStatus }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Deployment, void, undefined>} */
      iter: (q, o) => iter("deployments.list", "deployments")(q, o),
      /** One deployment by id. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deployment: import("./types.js").Deployment }>} */
      get: (id, o) => call("deployments.get", { id }, o),
      /** Cancel a request that waits for approval. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deployment: import("./types.js").Deployment }>} */
      cancel: (id, o) => call("deployments.cancel", { id }, o),
      /**
       * Launch again: a new request with the settings of this one, in any state (failed, cancelled, declined). Same rules
       * and answer as `servers.create`. A random Idempotency-Key is sent unless you pass `idempotencyKey`.
       * @param {string} id @param {{ label?: string }} [body] @param {RequestOptions} [o]
       * @returns {Promise<{ deployment: import("./types.js").Deployment, server: import("./types.js").Server | null, sourceDeploymentId: string }>}
       */
      launchAgain: (id, body, o) =>
        call(
          "deployments.launchAgain",
          { id },
          { body: body ?? {}, ...withKey(o) }
        ),
    };

    this.billing = {
      /** The wallet: balance, burn per hour and runway. @param {RequestOptions} [o] @returns {Promise<{ balance: import("./types.js").Balance }>} */
      balance: (o) => call("billing.balance", {}, o),
      /** Read-only billing summary: balance and runway, auto top-up, default card (brand, last 4), subscription and top-up limits. Needs `billing.view`. @param {RequestOptions} [o] @returns {Promise<{ summary: import("./types.js").BillingSummary }>} */
      summary: (o) => call("billing.summary", {}, o),
      /** Turns auto top-up off; amount and threshold are kept. The API never turns it on (that needs the console's consent). Needs `billing.manage` and scope `full`; 404 `feature_unavailable` while the switch is off. @param {RequestOptions} [o] @returns {Promise<{ autoTopup: { enabled: false, thresholdMicros: string, thresholdUsd: string, amountCents: number } }>} */
      disableAutoTopup: (o) =>
        call(
          "billing.disableAutoTopup",
          {},
          { body: { enabled: false }, ...o }
        ),
      /** Top-up bonus tiers: promotional credit a paid top-up earns (used for servers like any credit, never refunded or transferred; the amount charged never changes). Answers 404 `feature_unavailable` while the bonus is not offered. Needs `billing.view`. @param {RequestOptions} [o] @returns {Promise<{ topupBonus: import("./types.js").TopupBonus }>} */
      topupBonus: (o) => call("billing.topupBonus", {}, o),
      /** Optional filters: `type`, `from` (inclusive) and `to` (exclusive) as a date or date-time, and `serverId`. @param {PageParams & { type?: import("./types.js").LedgerType, from?: string, to?: string, serverId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ entries: import("./types.js").LedgerEntry[], nextCursor: string | null }>} */
      listLedger: (q, o) => call("billing.listLedger", {}, { query: q, ...o }),
      /** Every ledger entry, following `nextCursor` across pages. @param {PageParams & { type?: import("./types.js").LedgerType, from?: string, to?: string, serverId?: string }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").LedgerEntry, void, undefined>} */
      iterLedger: (q, o) => iter("billing.listLedger", "entries")(q, o),
      /** Optional filters: `kind` (topup, subscription or statement), `from` (inclusive) and `to` (exclusive) as a date or date-time. @param {PageParams & { kind?: "topup" | "subscription" | "statement", from?: string, to?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ invoices: import("./types.js").Invoice[], nextCursor: string | null }>} */
      listInvoices: (q, o) =>
        call("billing.listInvoices", {}, { query: q, ...o }),
      /** Every invoice, following `nextCursor` across pages. @param {PageParams & { kind?: "topup" | "subscription" | "statement", from?: string, to?: string }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").Invoice, void, undefined>} */
      iterInvoices: (q, o) => iter("billing.listInvoices", "invoices")(q, o),
      /** One page of charges, grouped by server (default), day, GPU, member, template, tag or API key (`apiKey`: the key each server was launched with, `none` for none). `serverId` (with `instance` or `day`) keeps one server's compute and disk charges: `{ groupBy: "day", serverId }` is that server's charges per UTC day. @param {PageParams & { from?: string, to?: string, groupBy?: "instance" | "day" | "gpu" | "member" | "template" | "tag" | "apiKey", serverId?: string }} [q] @param {RequestOptions} [o] @returns {Promise<{ from: string, to: string, groupBy: string, serverId: string | null, rows: import("./types.js").UsageRow[], nextCursor: string | null, totalMicros: string, totalUsd: string }>} */
      usage: (q, o) => call("billing.usage", {}, { query: q, ...o }),
      /** Every usage row, following `nextCursor` across pages. @param {PageParams & { from?: string, to?: string, groupBy?: "instance" | "day" | "gpu" | "member" | "template" | "tag" | "apiKey", serverId?: string }} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<import("./types.js").UsageRow, void, undefined>} */
      iterUsage: (q, o) => iter("billing.usage", "rows")(q, o),
      /** Monthly statements (UTC months), newest first. @param {PageParams} [q] @param {RequestOptions} [o] @returns {Promise<{ statements: { month: string, from: string, to: string, current: boolean }[], nextCursor: string | null }>} */
      listStatements: (q, o) =>
        call("billing.listStatements", {}, { query: q, ...o }),
      /** Every monthly statement, following `nextCursor` across pages. @param {PageParams} [q] @param {RequestOptions} [o] @returns {AsyncGenerator<{ month: string, from: string, to: string, current: boolean }, void, undefined>} */
      iterStatements: (q, o) =>
        iter("billing.listStatements", "statements")(q, o),
      /** One month's statement (`YYYY-MM`) with totals, servers, volumes and days. @param {string} month @param {RequestOptions} [o] @returns {Promise<{ statement: import("./types.js").Statement }>} */
      statement: (month, o) => call("billing.statement", { month }, o),
      /** The month's statement as CSV text. @param {string} month @param {RequestOptions} [o] @returns {Promise<string>} */
      statementCsv: (month, o) =>
        call(
          "billing.statementCsv",
          { month },
          {
            query: { format: "csv" },
            text: true,
            ...o,
          }
        ),
      /** The month's statement as a PDF file (bytes). `lang` is the label language (English when the PDF font cannot draw it). @param {string} month @param {{ lang?: string }} [q] @param {RequestOptions} [o] @returns {Promise<Uint8Array>} */
      statementPdf: (month, q, o) =>
        call(
          "billing.statementPdf",
          { month },
          { query: { format: "pdf", lang: q?.lang }, binary: true, ...o }
        ),
      /** The payment receipt of a top-up ledger entry (`id` of an entry of type `topup`) as a PDF file (bytes). @param {string} id @param {{ lang?: string }} [q] @param {RequestOptions} [o] @returns {Promise<Uint8Array>} */
      receiptPdf: (id, q, o) =>
        call(
          "billing.receiptPdf",
          { id },
          { query: { lang: q?.lang }, binary: true, ...o }
        ),
      /** One invoice as its printable HTML page. @param {string} id @param {{ lang?: string }} [q] @param {RequestOptions} [o] @returns {Promise<string>} */
      invoiceHtml: (id, q, o) =>
        call(
          "billing.invoiceHtml",
          { id },
          { query: { lang: q?.lang }, text: true, ...o }
        ),
      /** Usage (`kind: "usage"`, grouped by `groupBy`) or ledger (`kind: "ledger"`) of a whole range as CSV text. @param {{ kind?: "usage" | "ledger", groupBy?: "instance" | "day" | "gpu" | "member" | "template" | "tag" | "apiKey" | "detail", from?: string, to?: string, type?: string }} [q] @param {RequestOptions} [o] @returns {Promise<string>} */
      export: (q, o) =>
        call("billing.export", {}, { query: q, text: true, ...o }),
      /** Ask for a refund: opens a billing ticket; no money moves until a person decides. A random Idempotency-Key is sent unless you pass one. @param {{ amountCents: number, reason: string }} body @param {RequestOptions} [o] @returns {Promise<{ ticketId: string }>} */
      requestRefund: (body, o) =>
        call("billing.requestRefund", {}, { body, ...withKey(o) }),
      /** Redeem a promo code: adds its promotional credit (never refundable) to the balance. Answers `invalid_code`, `already_redeemed` or `not_new_account` when it cannot. @param {string} code @param {RequestOptions} [o] @returns {Promise<{ promo: { amountMicros: string, amountUsd: string, balanceMicros: string, balanceUsd: string } }>} */
      redeemPromo: (code, o) =>
        call("billing.redeemPromo", {}, { body: { code }, ...o }),
      /**
       * Start a hosted checkout to add credit. `acceptTerms: true` is your express request and acknowledgement, the same
       * the console asks for. Open `topup.checkoutUrl` in a browser; the API never charges a saved card.
       * @param {{ amountCents: number, acceptTerms: true }} body @param {RequestOptions} [o]
       * @returns {Promise<{ topup: import("./types.js").TopupStarted }>}
       */
      topup: (body, o) => call("billing.topup", {}, { body, ...withKey(o) }),
      /** Billing name, address and tax ID. @param {RequestOptions} [o] @returns {Promise<{ details: Record<string, any> }>} */
      getDetails: (o) => call("billing.getDetails", {}, o),
      /** Send every field (`country` is a two-letter code). Needs scope `full`. @param {{ billingName: string, line1: string, line2: string, city: string, state: string, postalCode: string, country: string, taxId: string }} body @param {RequestOptions} [o] @returns {Promise<{ details: Record<string, any>, stripeSynced: boolean }>} */
      setDetails: (body, o) => call("billing.setDetails", {}, { body, ...o }),
    };

    this.webhooks = {
      /** The endpoints and the event types you can subscribe to. Needs an owner or admin key with scope `full`. @param {RequestOptions} [o] @returns {Promise<{ webhooks: import("./types.js").Webhook[], events: string[], max: number }>} */
      list: (o) => call("webhooks.list", {}, o),
      /** The signing `secret` is in this response only. `format`: `json` (default, signed envelope) or `slack`, `discord`, `teams` (a short message posted to that app's incoming-webhook URL, no signature header). @param {{ url: string, events: string[], format?: "json" | "slack" | "discord" | "teams", description?: string }} body @param {RequestOptions} [o] @returns {Promise<{ webhook: import("./types.js").Webhook, endpoint: import("./types.js").Webhook, secret: string }>} */
      create: (body, o) => call("webhooks.create", {}, { body, ...o }),
      /** Change `url`, `format`, `description`, `events` or `active`; only the fields sent change. Needs scope `full`. @param {string} id @param {{ url?: string, format?: "json" | "slack" | "discord" | "teams", description?: string, events?: string[], active?: boolean }} body @param {RequestOptions} [o] @returns {Promise<{ webhook: import("./types.js").Webhook }>} */
      update: (id, body, o) => call("webhooks.update", { id }, { body, ...o }),
      /** Delete a webhook endpoint. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ ok: boolean }>} */
      delete: (id, o) => call("webhooks.delete", { id }, o),
      /** Issues a new signing secret (in this response only); the old one keeps signing for 24 hours. Needs scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ webhook: import("./types.js").Webhook, endpoint: import("./types.js").Webhook, secret: string }>} */
      rotateSecret: (id, o) => call("webhooks.rotateSecret", { id }, o),
      /** Sends a signed test event. Needs scope `full`. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ delivery: import("./types.js").WebhookDelivery }>} */
      test: (id, o) => call("webhooks.test", { id }, o),
      /** Sends one past delivery again. Needs scope `full`. @param {string} deliveryId @param {RequestOptions} [o] @returns {Promise<{ delivery: import("./types.js").WebhookDelivery }>} */
      redeliver: (deliveryId, o) =>
        call("webhooks.redeliver", { deliveryId }, o),
      /** Delivery log of one webhook endpoint, newest first. @param {string} id @param {{ limit?: number }} [q] 1 to 100 @param {RequestOptions} [o] @returns {Promise<{ deliveries: import("./types.js").WebhookDelivery[] }>} */
      listDeliveries: (id, q, o) =>
        call("webhooks.listDeliveries", { id }, { query: q, ...o }),
    };

    /** @param {string} name */
    const groupAction =
      (name) =>
      /** @param {string} id @param {RequestOptions} [o] @returns {Promise<{ group: import("./types.js").Group }>} */
      (id, o) =>
        call(name, { id }, o);
    this.groups = {
      /** The organization's server groups. @param {RequestOptions} [o] @returns {Promise<{ groups: import("./types.js").Group[], nextCursor?: string | null }>} */
      list: (o) => call("groups.list", {}, o),
      /** Create a server group that keeps a number of servers running. @param {Record<string, any>} body see the API reference (name, planId, templateId, diskGb, desiredCount, ...) @param {RequestOptions} [o] @returns {Promise<{ group: import("./types.js").Group }>} */
      create: (body, o) => call("groups.create", {}, { body, ...o }),
      /** The group with its member servers and events. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ group: import("./types.js").Group, effectiveDesired: number, members: Record<string, any>[], events: Record<string, any>[] }>} */
      get: (id, o) => call("groups.get", { id }, o),
      /** Change a server group (only the fields given). @param {string} id @param {Record<string, any>} body @param {RequestOptions} [o] @returns {Promise<{ group: import("./types.js").Group }>} */
      update: (id, body, o) => call("groups.update", { id }, { body, ...o }),
      /** Its servers keep running, unmanaged. @param {string} id @param {RequestOptions} [o] @returns {Promise<{ deleted: boolean }>} */
      delete: (id, o) => call("groups.delete", { id }, o),
      /** Pause a server group. */
      pause: groupAction("groups.pause"),
      /** Resume a paused group. */
      resume: groupAction("groups.resume"),
    };
  }

  /**
   * Low-level request for an endpoint the typed methods do not cover yet. Path is under /api/v1.
   * @param {string} method @param {string} path @param {{ query?: Record<string, unknown>, body?: unknown, idempotencyKey?: string, signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<any>}
   */
  request(method, path, opts = {}) {
    return this.#send(method.toUpperCase(), path, opts);
  }

  /** @param {string} name @param {Record<string, string | number>} params @param {any} extra */
  #call(name, params, extra) {
    const op = OPERATIONS[name];
    if (!op) {
      throw new ApidlyError(`Unknown operation ${name}`);
    }
    /** @type {Record<string, string | number>} */
    const values = { ...params, ...(op.action ? { action: op.action } : {}) };
    let path;
    try {
      path = op.path.replace(/\{([\w.]+)\}/g, (_, k) =>
        k === "...path" ? subPath(values[k]) : pathSegment(values[k], k)
      );
    } catch (e) {
      // A refused id rejects the returned promise, as any other failure of the call does; nothing was sent.
      return Promise.reject(e);
    }
    return this.#send(op.method.toUpperCase(), path, extra ?? {});
  }

  /** @param {string} method @param {string} path @param {any} opts */
  async #send(method, path, opts) {
    const url = new URL(`${this.baseUrl}/api/v1${path}`);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v !== undefined && v !== null && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }
    /** @type {Record<string, string>} */
    const headers = {
      accept: opts.binary
        ? "application/pdf"
        : opts.text
          ? "text/csv"
          : "application/json",
      "user-agent": `apidly-js/${SDK_VERSION}`,
    };
    if (this.apiKey) {
      headers.authorization = `Bearer ${this.apiKey}`;
    }
    if (opts.idempotencyKey) {
      headers["idempotency-key"] = opts.idempotencyKey;
    }
    if (opts.sessionId) {
      headers["x-session-id"] = opts.sessionId;
    }
    const body =
      opts.body === undefined ? undefined : JSON.stringify(opts.body);
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    const canRetry = method === "GET" || Boolean(opts.idempotencyKey);
    const attempts = canRetry ? this.maxRetries + 1 : 1;
    // Called unbound: a browser's or a worker's own `fetch` refuses to run with the client as `this`.
    const fetchFn = this.fetch;
    for (let n = 1; ; n++) {
      /** @type {Response} */
      let res;
      /** @type {ArrayBuffer | string} */
      let raw;
      const attempt = attemptSignal(
        opts.timeoutMs ?? this.timeoutMs,
        opts.signal
      );
      try {
        res = await fetchFn(url, {
          method,
          headers,
          body,
          signal: attempt.signal,
        });
        // The body is read under the same timeout: a connection cut mid-answer is a connection error too.
        raw =
          opts.binary && res.ok ? await res.arrayBuffer() : await res.text();
      } catch (cause) {
        if (opts.signal?.aborted) {
          throw cause;
        }
        if (n < attempts) {
          await this.sleep(Math.min(500 * 2 ** (n - 1), 8000));
          continue;
        }
        throw new ConnectionError(
          `Could not reach ${this.baseUrl}: ${/** @type {Error} */ (cause)?.message ?? cause}`,
          { cause }
        );
      } finally {
        attempt.done();
      }
      if (typeof raw !== "string") {
        return new Uint8Array(raw);
      }
      const text = raw;
      /** @type {any} */
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (res.ok) {
        return opts.text ? text : data;
      }
      const err = errorFromResponse(
        res.status,
        data,
        res.headers,
        res.statusText
      );
      const wait = err.retryAfter ?? 0.5 * 2 ** (n - 1);
      // A `retry-after` longer than the longest wait is the caller's to honour: retrying sooner would be refused again.
      if (
        n < attempts &&
        [429, 502, 503, 504].includes(res.status) &&
        wait <= MAX_RETRY_WAIT_S
      ) {
        await this.sleep(wait * 1000);
        continue;
      }
      throw err;
    }
  }
}

/** Same as `new Apidly(options)`. @param {import("./types.js").ClientOptions} [options] */
export const createClient = (options) => new Apidly(options);
