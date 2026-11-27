/**
 * The tools the server offers. Each wraps one SDK call. A tool that changes anything (spends money, stops or deletes a
 * server) is marked as such in its description, needs `confirm: true` where it is hard to undo or costs money, and is
 * not offered at all in read-only mode.
 */

import { randomUUID } from "node:crypto";
import { asErrorData } from "./protocol.js";

/** @typedef {import("./protocol.js").Tool} Tool */

/** The schemas made by `id()`: their argument goes into a URL path, so `run` checks it with `pathIdProblem`. */
const ID_SCHEMAS = new WeakSet();
const id = (/** @type {string} */ what) => {
  const s = {
    type: "string",
    minLength: 1,
    maxLength: 128,
    description: what,
  };
  ID_SCHEMAS.add(s);
  return s;
};

/**
 * Why an id cannot be placed in a URL path, or null when it can: `.`, `..`, empty, or a slash (also after
 * percent-decoding) would make the request address another endpoint (`get_ssh_key` with `..` would ask for
 * `/api/v1/`). Pure.
 * @param {unknown} value @returns {string | null}
 */
export function pathIdProblem(value) {
  const s = String(value ?? "");
  /** @type {string[]} */
  const forms = [s];
  try {
    forms.push(decodeURIComponent(s));
  } catch {
    // Not percent-encoded text: only the raw value counts.
  }
  return forms.some(
    (v) => v === "" || v === "." || v === ".." || /[/\\]/.test(v)
  )
    ? `${JSON.stringify(s)} is not a valid id: an id cannot be empty, "." or "..", or contain a slash.`
    : null;
}
const limit = (/** @type {number} */ max, /** @type {number} */ dflt) => ({
  type: "integer",
  minimum: 1,
  maximum: max,
  description: `How many rows to return (1 to ${max}, default ${dflt}).`,
});
const date = (/** @type {string} */ what) => ({
  type: "string",
  maxLength: 40,
  description: `${what} (ISO 8601 date or date-time).`,
});
/** The `cursor` of a paged list: the API's opaque nextCursor, passed back unchanged. */
const cursorProp = {
  type: "string",
  minLength: 1,
  maxLength: 300,
  description:
    "Optional. The nextCursor of the previous answer, to read the next page; leave out for the first page. A null nextCursor means there is no more.",
};
const confirmProp = {
  type: "boolean",
  description:
    "Must be true. Set it only after the person you act for has said they want this exact action.",
};

/** @param {Record<string, any>} properties @param {string[]} [required] */
const schema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const idempotencyKeyProp = {
  type: "string",
  pattern: "^[!-~]{1,128}$",
  description:
    "Optional. Leave it out on a first try. To repeat a call whose answer was lost, pass the idempotencyKey the error named: the API then runs it at most once.",
};

/** Thrown for a refused call; shown to the model as the tool's error text. */
export class ToolRefusal extends Error {}

/** Dollars with two to four decimals (`$0.4375`), from micros. @param {bigint} m */
const usdOf = (m) => `$${(Number(m) / 1e6).toFixed(4).replace(/0{1,2}$/, "")}`;
/** @param {unknown} v */
const big = (v) => {
  try {
    return BigInt(/** @type {any} */ (v) ?? 0);
  } catch {
    return 0n;
  }
};

/**
 * `get_endpoint`'s answer with a `price` summary in dollars: one worker per hour (compute, disk and the model cache,
 * the cache billed at the disk rate for as long as the worker exists, running or stopped). Read only; an answer without
 * `workerHourlyMicros` is passed through unchanged.
 * @param {any} r
 */
export function endpointPrice(r) {
  if (!r || typeof r !== "object" || r.workerHourlyMicros === undefined) {
    return r;
  }
  const cache = r.endpoint?.modelCache;
  const cacheMicros = cache ? big(cache.hourlyPriceMicros) : 0n;
  return {
    ...r,
    price: {
      workerHourlyUsd: usdOf(big(r.workerHourlyMicros)),
      ...(cache
        ? {
            modelCacheSizeGb: cache.sizeGb,
            modelCacheHourlyUsd: usdOf(cacheMicros),
          }
        : {}),
      note: cache
        ? "Per worker per hour while it runs, at today's plan price; the model cache is part of it and, like the rest of the disk, is also billed while a worker is stopped. A new worker on another machine starts with an empty cache."
        : "Per worker per hour while it runs, at today's plan price; the disk part is also billed while a worker is stopped.",
    },
  };
}

/**
 * @param {any} client an `Apidly` instance (or anything with the same methods)
 * @param {{ readOnly?: boolean, allowWrites?: boolean, maxHourlyUsd?: number, writeClient?: any }} [options]
 *   `allowWrites: false` leaves out every tool that changes anything (the `apidly-mcp` binary passes it unless started
 *   with `--allow-writes`); `readOnly: true` does the same and wins. `maxHourlyUsd` caps the quoted price per running
 *   hour of every launch. `writeClient` makes the changing calls (the binary passes one that never retries).
 * @returns {Tool[]}
 */
export function buildTools(client, options = {}) {
  const writesOff = Boolean(options.readOnly) || options.allowWrites === false;
  const writer = options.writeClient ?? client;
  const cap =
    typeof options.maxHourlyUsd === "number" &&
    Number.isFinite(options.maxHourlyUsd)
      ? options.maxHourlyUsd
      : undefined;

  /**
   * @param {string} name
   * @param {string} description
   * @param {Record<string, any>} inputSchema
   * @param {(args: any, ctx: { key: string, o: { idempotencyKey: string } }) => Promise<unknown>} run
   * @param {{ write?: boolean, destructive?: boolean, idempotent?: boolean, confirm?: boolean, keyed?: boolean, trusted?: boolean, title?: string, aliases?: string[] }} [kind]
   *   `keyed`: the API route honours Idempotency-Key, so a lost answer can be repeated safely with the same key.
   *   `trusted`: the answer holds only the platform's own data (prices, catalogue, metrics, balances). Every other
   *   answer can carry text that customers, their software or third parties wrote, so `tools/call` sends it inside an
   *   `<untrusted-data>` block (protocol.js `asData`).
   * @returns {Tool & { write: boolean, untrusted: boolean }}
   */
  const tool = (name, description, inputSchema, run, kind = {}) => {
    const write = Boolean(kind.write);
    const tail = kind.confirm
      ? " CHANGES THINGS: needs the argument confirm=true, and is not run without it."
      : write
        ? " CHANGES THINGS (offered only when writes are allowed)."
        : "";
    if (kind.confirm) {
      inputSchema.properties.confirm = confirmProp;
    }
    if (kind.keyed) {
      inputSchema.properties.idempotencyKey = idempotencyKeyProp;
    }
    return {
      name,
      description: `${description}${tail}`,
      inputSchema,
      annotations: {
        // The title is what a client shows; a tool whose name is kept for compatibility can carry its own.
        title: kind.title ?? name.replace(/_/g, " "),
        readOnlyHint: !write,
        destructiveHint: write && Boolean(kind.destructive),
        idempotentHint: write ? Boolean(kind.idempotent) : true,
        openWorldHint: false,
      },
      write,
      untrusted: !kind.trusted,
      ...(kind.aliases ? { aliases: kind.aliases } : {}),
      run: async (args) => {
        // Ids go into URL paths: refuse one that would move the path before anything is sent.
        for (const [k, prop] of Object.entries(inputSchema.properties ?? {})) {
          const problem =
            ID_SCHEMAS.has(prop) && args?.[k] !== undefined
              ? pathIdProblem(args[k])
              : null;
          if (problem) {
            throw new ToolRefusal(`Not done. ${k}: ${problem}`);
          }
        }
        if (kind.confirm && args.confirm !== true) {
          throw new ToolRefusal(
            `Not done. ${name} changes things; ask the person to confirm, then call again with confirm=true.`
          );
        }
        if (write && writesOff) {
          throw new ToolRefusal(
            "This server does not allow changes (start it with --allow-writes and without --read-only)."
          );
        }
        // Every change carries an Idempotency-Key. The write client never retries, so a lost answer is reported, not
        // repeated: only the model, told the key, may repeat a call whose route honours it.
        const key =
          typeof args.idempotencyKey === "string"
            ? args.idempotencyKey
            : randomUUID();
        try {
          return await run(args, { key, o: { idempotencyKey: key } });
        } catch (e) {
          if (write && /** @type {any} */ (e)?.name === "ConnectionError") {
            throw new ToolRefusal(
              `${/** @type {Error} */ (e).message}. No answer arrived, so it is not known whether ${name} happened, and it was not tried again. Check first (list_servers, get_server, list_transactions)${kind.keyed ? `; if it did not happen, calling ${name} again with idempotencyKey "${key}" is safe: the API runs one key at most once.` : " before calling it again."}`
            );
          }
          throw e;
        }
      },
    };
  };

  /**
   * Runs `fn`; a 404 `feature_unavailable` becomes a plain explanation that keeps the API's code and message.
   * @template T @param {string} what @param {() => Promise<T>} fn
   */
  const gated = async (what, fn) => {
    try {
      return await fn();
    } catch (e) {
      if (/** @type {any} */ (e)?.code === "feature_unavailable") {
        throw new ToolRefusal(
          `${formatError(e)} ${what} is switched off on the platform right now, so nothing was done. Tell the person; it may be offered later.`
        );
      }
      throw e;
    }
  };

  /** A plan by id or slug from the live list (the API has no single-plan read). @param {string} planId */
  const findPlan = async (planId) => {
    for await (const p of client.plans.iter({ limit: 100 })) {
      if (p.id === planId || p.slug === planId) {
        return p;
      }
    }
    return null;
  };

  /**
   * Price per running hour of a launch, from the current list price: compute plus the disk at the storage rate. Nothing
   * is created. `plan` may be passed when already read (Quick start answers with it).
   * @param {{ planId: string, templateId: string, diskGb?: number, pricing?: "on_demand" | "interruptible", plan?: any }} p
   */
  const quote = async (p) => {
    const [plan, tpl] = await Promise.all([
      p.plan ?? findPlan(p.planId),
      client.templates
        .get(p.templateId)
        .then((/** @type {any} */ r) => r?.template ?? r),
    ]);
    if (!plan) {
      throw new ToolRefusal(
        `No plan "${p.planId}" in the current list (it may be gone or sold out). Pick one with list_plans. Nothing was created.`
      );
    }
    const floor = Math.max(
      Number(plan.diskGb) || 10,
      Number(tpl?.defaultDiskGb) || 0,
      Number(tpl?.constraints?.minDiskGb) || 0
    );
    const diskGb = p.diskGb ?? Math.min(4000, floor);
    const pricing = p.pricing ?? "on_demand";
    const compute =
      pricing === "interruptible" && plan.interruptibleHourlyPriceMicros
        ? big(plan.interruptibleHourlyPriceMicros)
        : big(plan.hourlyPriceMicros);
    const disk = big(plan.storageHourlyMicrosPerGb) * BigInt(diskGb);
    const hourly = compute + disk;
    return {
      planId: plan.id,
      planName: plan.name,
      gpu: plan.gpuCount ? `${plan.gpuCount}x ${plan.gpuModel}` : plan.gpuModel,
      availability: plan.availability,
      templateId: tpl?.id ?? p.templateId,
      templateName: tpl?.name ?? null,
      diskGb,
      pricing,
      hourlyMicros: hourly.toString(),
      hourlyUsd: usdOf(hourly),
      computeHourlyUsd: usdOf(compute),
      diskHourlyUsd: usdOf(disk),
      stoppedHourlyUsd: usdOf(disk),
      note:
        pricing === "interruptible"
          ? "Estimate from the current list price; an interruptible server can be paused when demand rises. Nothing was created."
          : "Estimate from the current list price; it is charged while the server runs, and the disk part also while it is stopped. Nothing was created.",
    };
  };

  /**
   * Refuses when the quoted hourly price is above the lowest of `asked` and the server's `--max-hourly-usd`.
   * @param {{ hourlyMicros: string, hourlyUsd: string }} q @param {number | undefined} asked
   */
  const guardPrice = (q, asked) => {
    const limits = [
      ...(asked === undefined ? [] : [{ usd: asked, from: "maxHourlyUsd" }]),
      ...(cap === undefined
        ? []
        : [{ usd: cap, from: "the server's --max-hourly-usd" }]),
    ].sort((a, b) => a.usd - b.usd);
    const limit = limits[0];
    if (limit && big(q.hourlyMicros) > BigInt(Math.round(limit.usd * 1e6))) {
      throw new ToolRefusal(
        `Not launched: the quoted price is ${q.hourlyUsd}/h, above the limit of ${usdOf(BigInt(Math.round(limit.usd * 1e6)))}/h set by ${limit.from}. Nothing was created. Offer a cheaper plan (list_plans, quote_launch) or ask the person for a higher limit.`
      );
    }
  };

  /** With a server cap, a launch whose price cannot be read is refused rather than run unpriced. @param {() => Promise<any>} read */
  const capCheck = async (read) => {
    if (cap === undefined) {
      return null;
    }
    const q = await read();
    guardPrice(q, undefined);
    return q;
  };

  const lifecycle = (
    /** @type {"start" | "stop" | "restart"} */ action,
    /** @type {string} */ what
  ) =>
    tool(
      `${action}_server`,
      `${what} A server you did not create or that is not yours is refused by the API.`,
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }, { o }) => writer.servers[action](serverId, o),
      {
        write: true,
        confirm: true,
        destructive: action !== "start",
        // Starting a running server or stopping a stopped one changes nothing more; each restart ends processes again.
        idempotent: action !== "restart",
      }
    );

  /** @type {(Tool & { write: boolean, untrusted: boolean })[]} */
  const all = [
    tool(
      "list_plans",
      "List the GPU plans that can be rented, with live hourly price and availability. Filter by GPU text, memory, GPU count, region or price, or write the filters as one `query` line; sorted by `sort`.",
      schema({
        gpu: {
          type: "string",
          maxLength: 60,
          description: "Text in the GPU model or plan name, e.g. RTX 4090.",
        },
        minVramGb: {
          type: "number",
          minimum: 0,
          description: "Memory of each GPU, in GB.",
        },
        maxVramGb: {
          type: "number",
          minimum: 0,
          description: "Most memory of each GPU, in GB.",
        },
        minDiskGb: {
          type: "number",
          minimum: 0,
          description: "Least disk the server comes with, in GB.",
        },
        minRamGb: {
          type: "number",
          minimum: 0,
          description: "Least system memory of the server, in GB.",
        },
        minVcpus: {
          type: "number",
          minimum: 0,
          description: "Least number of CPU cores (vCPUs).",
        },
        region: {
          type: "string",
          enum: ["na", "eu", "ap", "other"],
          description:
            "Where the server runs: na (North America), eu (Europe), ap (Asia-Pacific) or other.",
        },
        hosting: {
          type: "string",
          enum: ["datacenter", "independent", "any"],
          description:
            "Kind of host: datacenter (commercial data centres), independent, or any (default).",
        },
        maxPriceUsd: {
          type: "number",
          minimum: 0,
          description: "Most per hour, in US dollars.",
        },
        minPerfIndex: {
          type: "number",
          minimum: 0,
          description:
            "Lowest Apidly performance index (one GPU of the reference model = 100; higher is faster).",
        },
        availability: {
          type: "string",
          enum: ["available", "limited", "unavailable"],
          description:
            "Only plans in this stock state: available, limited or unavailable.",
        },
        sort: {
          type: "string",
          enum: ["recommended", "price", "perf", "perf_per_dollar", "vram"],
          description:
            "Order: recommended (default), price (cheapest first), perf (highest Apidly performance index first), perf_per_dollar (index per dollar), or vram (most GPU memory first).",
        },
        minGpus: {
          type: "integer",
          minimum: 0,
          maximum: 64,
          description: "Least GPUs per server.",
        },
        maxGpus: {
          type: "integer",
          minimum: 0,
          maximum: 64,
          description: "Most GPUs per server.",
        },
        query: {
          type: "string",
          maxLength: 300,
          description:
            "All filters as one line of KEY OP VALUE terms that must all hold, e.g. `vram>=24 gpus>=2 price<1.5 region=eu sort=perf_per_dollar`. Keys: gpu, gpus, vram, ram, cpu, disk, price, perf, region, hosting, availability, sort. The API explains a line it cannot read.",
        },
        limit: limit(100, 20),
        cursor: cursorProp,
      }),
      (a) => client.plans.list(a),
      { trusted: true }
    ),
    tool(
      "list_templates",
      "List server templates (the software a server starts with: image, ports, start command). Use a template id in deploy_server. Filter with q (text in the name, slug, summary, image or category), category, source (builtin or own) and vramGb (only templates that run on a GPU with that much memory).",
      schema({
        q: {
          type: "string",
          maxLength: 60,
          description:
            "Text to find in the name, slug, summary, image or category, for example llama or comfyui.",
        },
        category: {
          type: "string",
          enum: ["base", "llm", "image", "notebook", "training", "custom"],
          description: "Only this category.",
        },
        source: {
          type: "string",
          enum: ["builtin", "own"],
          description:
            "builtin: the public catalogue only; own: the organization's own templates only.",
        },
        vramGb: {
          type: "integer",
          minimum: 1,
          maximum: 2048,
          description:
            "Only templates that run on a GPU with this much memory in GB.",
        },
        limit: limit(100, 50),
        cursor: cursorProp,
      }),
      (a) => client.templates.list(a)
    ),
    tool(
      "resolve_model",
      "Plan a server for an open model by its name, without starting anything: what the model is (chat, embeddings, image, speech), the GPU memory, disk and time to ready it needs (an estimate), the template and the cheapest plan that fits with its hourly price, and `launch` (templateId, diskGb, env) to pass to deploy_server with plan.id. `status` other than `ok` explains why it cannot run as is (needs_token: a gated model needs an access token stored as the secret HF_TOKEN; no_capacity: see `alternatives`).",
      schema(
        {
          model: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description:
              "A Hub id (Qwen/Qwen2.5-7B-Instruct, org/repo-GGUF:Q4_K_M), a model page address or an Ollama tag (llama3.2:3b).",
          },
          maxHourlyUsd: {
            type: "string",
            pattern: "^\\d{1,7}(\\.\\d{1,6})?$",
            description: "Most per running hour, US dollars, disk included.",
          },
        },
        ["model"]
      ),
      ({ model, maxHourlyUsd }) =>
        client.models.resolve(
          model,
          maxHourlyUsd === undefined ? {} : { maxHourlyUsd }
        )
    ),
    tool(
      "deploy_server",
      "Rent a new GPU server from a plan and a template. It starts costing money at the plan's hourly price until it is stopped or destroyed; our team reviews some new servers before they start (the answer then has server: null and nothing is charged until it runs). Check the price with list_plans and the balance with get_balance first.",
      schema(
        {
          planId: id("Plan id from list_plans."),
          templateId: id("Template id from list_templates."),
          label: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "A name for the server.",
          },
          diskGb: {
            type: "integer",
            minimum: 1,
            maximum: 4000,
            description: "Disk size in GB.",
          },
          pricing: {
            type: "string",
            enum: ["on_demand", "interruptible"],
            description:
              "Default on_demand. interruptible costs less and can be taken away.",
          },
          sshKeyIds: {
            type: "array",
            items: { type: "string" },
            maxItems: 20,
            description: "Ids of saved SSH keys to install.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            maxItems: 10,
            description:
              "Up to 10 tags to put on the server (to filter lists and group spend, e.g. team-a).",
          },
          env: {
            type: "object",
            description:
              "Environment variables (names to string values). Never put secrets you were not given for this purpose.",
          },
          automation: {
            type: "object",
            description:
              'Optional automation rules kept with the request, the fields of set_server_automation, for example {"maxRuntimeHours": 2} to stop the server after 2 running hours. Kept while our team reviews the request and applied once the server exists.',
          },
          maxHourlyUsd: {
            type: "number",
            minimum: 0.01,
            description:
              "Optional. Most per running hour in US dollars (compute and disk): the launch is priced first and refused above it.",
          },
        },
        ["planId", "templateId", "label", "diskGb"]
      ),
      async (a, { o }) => {
        const { confirm: _c, idempotencyKey: _k, maxHourlyUsd, ...body } = a;
        if (maxHourlyUsd !== undefined || cap !== undefined) {
          guardPrice(
            await quote({
              planId: body.planId,
              templateId: body.templateId,
              diskGb: body.diskGb,
              pricing: body.pricing,
            }),
            maxHourlyUsd
          );
        }
        return writer.servers.create(body, o);
      },
      { write: true, confirm: true, keyed: true }
    ),
    tool(
      "clone_server",
      'Launch a copy of a server: a new server with the same plan, template, disk size, SSH keys, variables and secret values, ports and pricing mode, and its current tags, labelled "<label> copy" unless a label is given. It costs money like deploy_server (and may be reviewed first). Not copied: the volume, automation rules and files on the disk.',
      schema(
        {
          serverId: id("Server id to copy, as listed by list_servers."),
          label: {
            type: "string",
            minLength: 1,
            maxLength: 60,
            description: "A name for the copy.",
          },
        },
        ["serverId"]
      ),
      async ({ serverId, label }, { o }) => {
        await capCheck(async () => {
          const { server: s } = await client.servers.get(serverId);
          if (!s?.templateId) {
            throw new ToolRefusal(
              "Not launched: this server has no template to price, and this server caps launches with --max-hourly-usd."
            );
          }
          return quote({
            planId: s.planId,
            templateId: s.templateId,
            diskGb: s.diskGb,
            pricing: s.pricing,
          });
        });
        return writer.servers.clone(serverId, label ? { label } : {}, o);
      },
      { write: true, confirm: true, keyed: true }
    ),
    tool(
      "launch_again",
      "Request a new server with the settings of an earlier request (failed, cancelled, declined, or one whose server is gone), at today's price. It costs money like deploy_server.",
      schema(
        {
          deploymentId: id(
            "Request id (dep_...), from a server's deploymentId or a failed request."
          ),
          label: {
            type: "string",
            minLength: 1,
            maxLength: 60,
            description: "A name for the new server (default: the same).",
          },
        },
        ["deploymentId"]
      ),
      async ({ deploymentId, label }, { o }) => {
        await capCheck(async () => {
          const { deployment: d } = await client.deployments.get(deploymentId);
          return quote({
            planId: d.planId,
            templateId: d.templateId,
            diskGb: d.diskGb,
            pricing: d.pricing,
          });
        });
        return writer.deployments.launchAgain(
          deploymentId,
          label ? { label } : {},
          o
        );
      },
      { write: true, confirm: true, keyed: true }
    ),
    tool(
      "tag_servers",
      "Add and/or remove tags on up to 100 servers at once. Each server gets its own result; one that cannot take the change (destroyed, already at 10 tags) does not stop the others.",
      schema(
        {
          serverIds: {
            type: "array",
            items: { type: "string", maxLength: 64 },
            minItems: 1,
            maxItems: 100,
            description:
              "Ids of the servers to change (1 to 100), as listed by list_servers.",
          },
          addTags: {
            type: "array",
            items: { type: "string" },
            maxItems: 10,
            description:
              "Tags to add to each server (a server holds at most 10).",
          },
          removeTags: {
            type: "array",
            items: { type: "string" },
            maxItems: 10,
            description:
              "Tags to take off each server; a tag a server does not carry is ignored.",
          },
        },
        ["serverIds"]
      ),
      (a, { o }) => writer.servers.tagMany(a, o),
      { write: true, idempotent: true }
    ),
    tool(
      "list_servers",
      "List your servers with status and price. Destroyed servers are left out unless includeDestroyed is true.",
      schema({
        status: {
          type: "string",
          maxLength: 80,
          description:
            "One status or several separated by commas: provisioning, starting, running, stopping, stopped, restarting, error, suspended, interrupted, destroyed.",
        },
        q: {
          type: "string",
          maxLength: 80,
          description: "Text in the label or id.",
        },
        pricing: {
          type: "string",
          enum: ["on_demand", "interruptible"],
          description: "Only on_demand servers, or only interruptible ones.",
        },
        tag: {
          type: "string",
          maxLength: 200,
          description:
            "Tags separated by commas; keeps servers that carry every one of them, e.g. team-a,batch.",
        },
        includeDestroyed: {
          type: "boolean",
          description: "true also lists destroyed servers (default false).",
        },
        limit: limit(100, 50),
        cursor: cursorProp,
      }),
      (a) => client.servers.list(a)
    ),
    tool(
      "get_server",
      "Show one server: status, plan, address, price, the reason for any error and the team's own note on it (plain text, `note`).",
      schema({ serverId: id("Server id.") }, ["serverId"]),
      ({ serverId }) => client.servers.get(serverId)
    ),
    tool(
      "get_launch_defaults",
      "The organization's launch defaults: SSH keys preselected on every launch (also used when deploy_server names none), the automatic stop for new servers in hours (0 = none, null = not chosen) and the preferred region for plan suggestions.",
      schema({}),
      () => client.organization.defaults(),
      { trusted: true }
    ),
    lifecycle("start", "Start a stopped server; it bills again while it runs."),
    lifecycle(
      "stop",
      "Stop a running server. Processes end; the disk is kept and still billed at the storage rate."
    ),
    lifecycle("restart", "Restart a server. Running processes end."),
    tool(
      "destroy_server",
      "Permanently destroy a server and its disk. DESTRUCTIVE and cannot be undone: files not backed up elsewhere are lost. Needs the server's exact name (its label, as get_server shows it) as serverName, typed or confirmed by the person.",
      schema(
        {
          serverId: id("Server id."),
          serverName: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description:
              "The server's exact name (label). The server is not destroyed when it differs.",
          },
        },
        ["serverId", "serverName"]
      ),
      async ({ serverId, serverName }, { o }) => {
        const { server: s } = await client.servers.get(serverId);
        if (s?.label !== serverName) {
          throw new ToolRefusal(
            `Not destroyed: server ${serverId} is named "${s?.label ?? ""}", not "${serverName}". Ask the person to confirm the exact name.`
          );
        }
        return writer.servers.delete(serverId, o);
      },
      { write: true, confirm: true, destructive: true, idempotent: true }
    ),
    tool(
      "recreate_server",
      "Recreate a running server from a freshly pulled copy of the same image, variables and start script. DESTRUCTIVE and cannot be undone: every file on the server is erased, /workspace included. Attached volumes and cloud copies are not affected. The SSH and app ports change, so read the new ones with get_server afterwards. Only the owner, an admin or the member who launched the server may do it.",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }, { o }) => writer.servers.recreate(serverId, o),
      // `recycle_server` is the old name: still accepted by tools/call, not listed.
      {
        write: true,
        confirm: true,
        destructive: true,
        aliases: ["recycle_server"],
      }
    ),
    tool(
      "get_server_logs",
      "Read the last lines of a server's log (what its start command and software printed). `since` / `until` keep only lines that start with a date-time and its zone; `after` (the `cursor` of an earlier answer) returns only newer lines.",
      schema(
        {
          serverId: id("Server id."),
          tail: {
            type: "integer",
            minimum: 1,
            maximum: 1000,
            description: "Lines from the end (default 100).",
          },
          since: {
            type: "string",
            maxLength: 40,
            description:
              "Only lines timed at or after this: ISO 8601 with a zone, or 15m, 2h, 1d back. Lines without a time at their start are left out and counted.",
          },
          until: {
            type: "string",
            maxLength: 40,
            description: "Only lines timed before this (same forms as since).",
          },
          after: {
            type: "string",
            maxLength: 40,
            description:
              "The cursor of an earlier answer: only lines written since.",
          },
        },
        ["serverId"]
      ),
      ({ serverId, tail, since, until, after }) =>
        client.servers.logs(serverId, {
          tail: tail ?? 100,
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
          ...(after ? { after } : {}),
        })
    ),
    tool(
      "get_server_usage",
      "Hourly charges of one server (compute, storage and data transfer above the included amount) with a total for each.",
      schema(
        { serverId: id("Server id."), from: date("Start"), to: date("End") },
        ["serverId"]
      ),
      ({ serverId, from, to }) => client.servers.usage(serverId, { from, to })
    ),
    tool(
      "list_server_benchmarks",
      "Benchmarks run on one server (newest first): each figure (FP16/FP32 matrix multiply, ResNet-50, transformer, GPU memory copy) next to our measured median for the same GPU class and as a percentage of it, to tell whether the machine performs normally. Runs are recorded from the CLI (`apidly servers benchmark ID`), which needs SSH; this tool only reads them.",
      schema({ serverId: id("Server id.") }, ["serverId"]),
      ({ serverId }) => client.servers.benchmarks(serverId)
    ),
    tool(
      "get_usage",
      "Spend over a period for the whole account, grouped by server, day, GPU model, member, template or tag (under tag a server with several tags counts under each; the total counts every charge once).",
      schema({
        from: date("Start"),
        to: date("End (exclusive)"),
        groupBy: {
          type: "string",
          enum: ["instance", "day", "gpu", "member", "template", "tag"],
          description:
            "Group the spend by instance (server, the default), day, gpu, member, template or tag.",
        },
        serverId: id(
          "Only this server's compute and disk charges (groupBy instance or day; with day it is that server's spend per day)."
        ),
        limit: limit(200, 50),
      }),
      (a) => client.billing.usage(a)
    ),
    tool(
      "get_balance",
      "Show the wallet balance (what is left to spend).",
      schema({}),
      () => client.billing.balance(),
      { trusted: true }
    ),
    tool(
      "list_sub_accounts",
      "List the organization's sub-accounts (child organizations with their own wallet): status, balance, this month's usage and monthly limit. Answers that sub-accounts are not available when the platform has them off.",
      schema({}),
      () => client.children.list()
    ),
    tool(
      "get_sub_account_usage",
      "Show this month's usage and the balances of the organization and every sub-account, with the total.",
      schema({}),
      () => client.children.usage()
    ),
    tool(
      "list_credit_transfers",
      "List credit moved between the organization and its sub-accounts, with how much paid credit can move now and the transfer limits. Read-only: moving credit is not offered here.",
      schema({ limit: limit(100, 20) }),
      (a) => client.creditTransfers.list(a.limit ? { limit: a.limit } : {})
    ),
    tool(
      "get_budget_status",
      "Show this month's spend against the monthly budget: level (none, ok, warn, critical, reached), percent used and whether servers stop at the budget.",
      schema({}),
      () => client.budget.status(),
      { trusted: true }
    ),
    tool(
      "get_server_cost",
      "Show what one server has cost: compute, storage, data transfer above the included amount and total since it was created and for the current month.",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.billing(serverId),
      { trusted: true }
    ),
    tool(
      "check_server_ports",
      "Check whether each mapped port of a running server answers (for example after starting a web app on it).",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.portalHealth(serverId),
      { trusted: true }
    ),
    tool(
      "list_saved_filters",
      "List the organization's saved plan filters (saved searches of the deploy wizard).",
      schema({}),
      () => client.planFilters.list()
    ),
    tool(
      "list_watched_plans",
      "List the plans the person is watching for availability.",
      schema({}),
      () => client.plans.listWatches(),
      { trusted: true }
    ),
    tool(
      "watch_plan",
      "Watch a plan that is out of stock for 14 days: the person gets one email when it is available again. Call it only when they asked to be told. Spends nothing.",
      schema({ planId: id("Plan id, as listed by list_plans.") }, ["planId"]),
      ({ planId }, { o }) => writer.plans.watch(planId, o),
      { write: true, idempotent: true }
    ),
    tool(
      "volumes_for_plan",
      "List the person's free volumes that a server of this plan could mount (a volume stays on one machine, so the plan must be offered there).",
      schema(
        {
          plan: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "Plan slug, as listed by list_plans.",
          },
        },
        ["plan"]
      ),
      ({ plan }) => client.volumes.fit(plan)
    ),
    tool(
      "request_refund",
      "Ask our staff for a refund: opens a billing ticket with the amount and the reason. No money moves until a person decides.",
      schema(
        {
          amountCents: {
            type: "integer",
            minimum: 1,
            maximum: 10_000_000,
            description: "Amount asked back, in US cents.",
          },
          reason: {
            type: "string",
            minLength: 10,
            maxLength: 2000,
            description: "Why, in the person's words.",
          },
        },
        ["amountCents", "reason"]
      ),
      ({ amountCents, reason }, { o }) =>
        writer.billing.requestRefund({ amountCents, reason }, o),
      { write: true, confirm: true, keyed: true }
    ),
    tool(
      "list_endpoints",
      "List serverless endpoints (workers that scale with requests). Answers an error when the feature is not available to the account.",
      schema({}),
      () => client.endpoints.list()
    ),
    tool(
      "get_endpoint",
      "Show one serverless endpoint with its workers and recent scaling events, and `price`: what one worker costs per hour at today's plan price (compute and disk), with the model cache's share when the endpoint has one.",
      schema({ endpointId: id("Endpoint id, as listed by list_endpoints.") }, [
        "endpointId",
      ]),
      async ({ endpointId }) =>
        endpointPrice(await client.endpoints.get(endpointId))
    ),
    // Read-only views of the rest of the API (wave 59 surfaces sweep). Nothing here changes anything or spends money.
    tool(
      "list_webhooks",
      "List the organization's webhooks: format (json, slack, discord, teams), URL, events, whether each is on and its last delivery (event types include server.*, endpoint.created, paused, resumed, stopped, deleted, scaled and job.completed, balance.*, volume.* and more; the response lists them all). Never shows a signing secret. Needs an owner or admin key with scope full.",
      schema({}),
      () => client.webhooks.list()
    ),
    tool(
      "list_webhook_deliveries",
      "Show the delivery log of one webhook (status, response code, attempts), newest first, kept 14 days.",
      schema(
        {
          webhookId: id("Webhook id, as listed by list_webhooks."),
          limit: limit(100, 20),
        },
        ["webhookId"]
      ),
      ({ webhookId, limit: n }) =>
        client.webhooks.listDeliveries(webhookId, { limit: n ?? 20 })
    ),
    tool(
      "list_server_requests",
      "List launch requests (pending, approved, declined, failed, cancelled), newest first, with the reason a request failed.",
      schema({
        status: {
          type: "string",
          enum: [
            "pending_approval",
            "approved",
            "provisioning",
            "active",
            "rejected",
            "failed",
            "cancelled",
          ],
          description: "Only requests in this state.",
        },
        limit: limit(100, 20),
        cursor: cursorProp,
      }),
      (a) => client.deployments.list({ ...a, limit: a.limit ?? 20 })
    ),
    tool(
      "get_server_request",
      "Show one launch request with its status and reason.",
      schema(
        { requestId: id("Request id, as listed by list_server_requests.") },
        ["requestId"]
      ),
      ({ requestId }) => client.deployments.get(requestId)
    ),
    tool(
      "get_server_events",
      "Show a server's lifecycle events (started, stopped, failed and so on), newest first.",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.listEvents(serverId, {})
    ),
    tool(
      "get_server_metrics",
      "Show a server's GPU, CPU, memory and disk use over a time range.",
      schema(
        {
          serverId: id("Server id, as listed by list_servers."),
          range: {
            type: "string",
            enum: ["1h", "6h", "24h", "48h"],
            description: "Time range (default 1h).",
          },
        },
        ["serverId"]
      ),
      ({ serverId, range }) =>
        client.servers.metrics(serverId, range ? { range } : {}),
      { trusted: true }
    ),
    tool(
      "get_server_automation",
      "Show a server's automation rules (idle stop, maximum run time, stop or destroy at a time, spend cap, weekly schedule).",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.getAutomation(serverId)
    ),
    tool(
      "list_groups",
      "List server groups (pools that keep a number of servers running).",
      schema({}),
      () => client.groups.list()
    ),
    tool(
      "list_volumes",
      "List storage volumes that outlive a server, with size, place and attached server.",
      schema({}),
      () => client.volumes.list({})
    ),
    tool(
      "list_transfers",
      "List copies of folders between servers (and cloud backups when available), newest first, with their status.",
      schema({}),
      () => client.transfers.list({})
    ),
    tool(
      "list_ssh_keys",
      "List the organization's saved SSH public keys (names and fingerprints).",
      schema({}),
      () => client.sshKeys.list({})
    ),
    tool(
      "get_ssh_key",
      "Show one saved SSH public key: name, fingerprint, the public key line and when it was added.",
      schema({ keyId: id("SSH key id, as listed by list_ssh_keys.") }, [
        "keyId",
      ]),
      ({ keyId }) => client.sshKeys.get(keyId)
    ),
    tool(
      "get_template",
      "Show one template: image, ports, variables (names only for secrets), readme and hardware needs.",
      schema(
        { templateId: id("Template id or slug, as listed by list_templates.") },
        ["templateId"]
      ),
      ({ templateId }) => client.templates.get(templateId)
    ),
    tool(
      "list_gpus",
      "List GPU models with their lowest price and availability.",
      schema({}),
      () => client.gpus.list({}),
      { trusted: true }
    ),
    tool(
      "list_regions",
      "List the regions where servers can run.",
      schema({}),
      () => client.regions.list({}),
      { trusted: true }
    ),
    tool(
      "list_benchmarks",
      "List measured benchmark results per GPU model.",
      schema({
        gpu: {
          type: "string",
          maxLength: 80,
          description: "Text in the GPU model, e.g. RTX 4090.",
        },
        limit: limit(200, 50),
        cursor: cursorProp,
      }),
      (a) => client.benchmarks.list(a),
      { trusted: true }
    ),
    tool(
      "get_plan_history",
      "Show 30 days of price and availability history of one plan.",
      schema({ planId: id("Plan id, as listed by list_plans.") }, ["planId"]),
      ({ planId }) => client.plans.history(planId),
      { trusted: true }
    ),
    tool(
      "list_transactions",
      "List balance movements (top-ups, charges, refunds), newest first.",
      schema({
        type: {
          type: "string",
          enum: [
            "topup",
            "usage",
            "refund",
            "adjustment",
            "subscription_credit",
            "promo",
            "reservation",
            "transfer",
          ],
          description: "Only movements of this kind.",
        },
        from: date("From, inclusive"),
        to: date("Until, exclusive"),
        serverId: id("Only the movements of this server."),
        limit: limit(100, 20),
        cursor: cursorProp,
      }),
      (a) => client.billing.listLedger({ ...a, limit: a.limit ?? 20 })
    ),
    tool(
      "list_invoices",
      "List invoices, receipts and statements, newest first.",
      schema({
        kind: {
          type: "string",
          enum: ["topup", "subscription", "statement"],
          description: "Only documents of this kind.",
        },
        from: date("From, inclusive"),
        to: date("Until, exclusive"),
        limit: limit(100, 20),
        cursor: cursorProp,
      }),
      (a) => client.billing.listInvoices({ ...a, limit: a.limit ?? 20 })
    ),
    tool(
      "list_activity",
      "Show the organization's activity log (who changed what), newest first.",
      schema({
        category: {
          type: "string",
          enum: ["signIn", "team", "keys", "servers", "billing", "settings"],
          description: "Only entries of this kind (leave out for every kind).",
        },
        actor: id("Exactly one actor: a member user id or an API key id."),
        from: {
          type: "string",
          maxLength: 10,
          description: "First day, YYYY-MM-DD (UTC).",
        },
        to: {
          type: "string",
          maxLength: 10,
          description: "Last day, YYYY-MM-DD (UTC), inclusive.",
        },
        limit: limit(100, 20),
        cursor: cursorProp,
      }),
      (a) => client.activity.list({ ...a, limit: a.limit ?? 20 })
    ),
    tool(
      "list_endpoint_jobs",
      "List the latest async jobs of a serverless endpoint with their status.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          limit: limit(100, 20),
        },
        ["endpointId"]
      ),
      ({ endpointId, limit: n }) =>
        client.endpoints.listJobs(endpointId, { limit: n ?? 20 })
    ),
    tool(
      "get_endpoint_logs",
      "Show the latest log lines of each worker of a serverless endpoint.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          tail: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "Lines per worker (1 to 500, default 100).",
          },
          worker: {
            type: "string",
            maxLength: 64,
            description:
              "Only this worker (its server id, as get_endpoint lists the workers).",
          },
        },
        ["endpointId"]
      ),
      ({ endpointId, tail, worker }) =>
        client.endpoints.logs(endpointId, {
          ...(tail ? { tail } : {}),
          ...(worker ? { worker } : {}),
        })
    ),
    tool(
      "get_endpoint_job_logs",
      "Show the log tail of the worker that ran one async job of a serverless endpoint (for a failed job: what the worker printed). The lines are that worker's log read now and may include other jobs; there is none once the worker was released.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          jobId: id("Job id, as listed by list_endpoint_jobs."),
          tail: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "Lines (1 to 500, default 200).",
          },
        },
        ["endpointId", "jobId"]
      ),
      ({ endpointId, jobId, tail }) =>
        client.endpoints.jobLogs(endpointId, jobId, tail ? { tail } : {})
    ),
    tool(
      "get_account",
      "Show the organization behind the key, the key's scope and permissions, the balance and the runway at the current burn rate.",
      schema({}),
      () => client.me()
    ),
    tool(
      "list_team_members",
      "List the organization's members with their roles. `email` is null for other members when the owner hides addresses and this key may not manage the team.",
      schema({ limit: limit(200, 50), cursor: cursorProp }),
      (a) => client.team.listMembers({ ...a, limit: a.limit ?? 50 })
    ),
    tool(
      "list_api_keys",
      "List the organization's API keys: name, prefix, scope, last use and expiry. Never shows a key itself.",
      schema({}),
      () => client.apiKeys.list()
    ),
    tool(
      "get_billing_summary",
      "Show the billing summary: balance, auto top-up, default card (brand and last 4 digits only), subscription and top-up limits.",
      schema({}),
      () => client.billing.summary(),
      { trusted: true }
    ),
    tool(
      "get_budget",
      "Show the monthly budget and its alert thresholds.",
      schema({}),
      () => client.budget.get(),
      { trusted: true }
    ),
    tool(
      "list_statements",
      "List the monthly statements, newest first.",
      schema({ limit: limit(200, 12), cursor: cursorProp }),
      (a) => client.billing.listStatements({ ...a, limit: a.limit ?? 12 }),
      { trusted: true }
    ),
    tool(
      "list_reservations",
      "List reserved terms (prepaid months on a server) with their status. Answers an error when reserved pricing is not available to the account.",
      schema({
        status: {
          type: "string",
          enum: [
            "pending",
            "active",
            "expired",
            "ended_early",
            "machine_failed",
            "failed",
          ],
          description: "Only terms in this state.",
        },
      }),
      (a) => client.reservations.list(a)
    ),
    tool(
      "get_server_max_price",
      "Show a server's maximum hourly price (the price it may never exceed).",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.getMaxPrice(serverId),
      { trusted: true }
    ),
    tool(
      "get_volume",
      "Show one volume with its size, place, charge and attached server.",
      schema({ volumeId: id("Volume id, as listed by list_volumes.") }, [
        "volumeId",
      ]),
      ({ volumeId }) => client.volumes.get(volumeId)
    ),
    tool(
      "get_transfer",
      "Show one copy between servers with its status and progress.",
      schema({ transferId: id("Transfer id, as listed by list_transfers.") }, [
        "transferId",
      ]),
      ({ transferId }) => client.transfers.get(transferId)
    ),
    tool(
      "list_registries",
      "List saved private image registries (host and user name; never the token).",
      schema({}),
      () => client.registries.list({})
    ),
    tool(
      "check_registry_login",
      "Try a saved private registry login against the registry's own sign-in before a launch (nothing is pulled or launched): result accepted, refused, or unchecked with the reason. Needs a key with scope full.",
      schema({ registryId: id("Registry login id (from list_registries).") }, [
        "registryId",
      ]),
      ({ registryId }) => client.registries.check(registryId)
    ),
    tool(
      "list_cloud_connections",
      "List saved cloud storage connections (names and kinds; never the credentials). Answers an error when cloud backup is not available to the account.",
      schema({}),
      () => client.cloudConnections.list({})
    ),
    tool(
      "get_endpoint_metrics",
      "Show a serverless endpoint's requests, errors, latency and workers over a time range.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          range: {
            type: "string",
            enum: ["1h", "24h", "7d"],
            description: "Time range (default 1h).",
          },
        },
        ["endpointId"]
      ),
      ({ endpointId, range }) =>
        client.endpoints.metrics(endpointId, { window: range ?? "1h" }),
      { trusted: true }
    ),
    tool(
      "get_endpoint_presets",
      "Show the scaling presets of a serverless endpoint (scale_to_zero, always_warm, burst): the settings each sets and what it costs per hour with no traffic and at full load, at the plan's live price.",
      schema({ endpointId: id("Endpoint id, as listed by list_endpoints.") }, [
        "endpointId",
      ]),
      ({ endpointId }) => client.endpoints.presets(endpointId),
      { trusted: true }
    ),
    tool(
      "list_endpoint_releases",
      "List the past configurations of a serverless endpoint, newest first: version, who changed it and when, and what changed (environment variables by name only). Read only; restoring one is done in the console, CLI or API.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          limit: limit(50, 20),
        },
        ["endpointId"]
      ),
      ({ endpointId, limit: n }) =>
        client.endpoints.releases(endpointId, { limit: n ?? 20 })
    ),
    tool(
      "list_endpoint_requests",
      "List the latest requests and jobs through a serverless endpoint (kept 7 days) with status, latency and worker.",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          status: {
            type: "string",
            enum: ["all", "2xx", "4xx", "5xx", "queued_out"],
            description: "Only these answers (default all).",
          },
          kind: {
            type: "string",
            enum: ["all", "proxy", "job"],
            description: "Only requests (proxy) or only jobs (default all).",
          },
          before: {
            type: "string",
            maxLength: 40,
            description:
              "Rows older than this instant (ISO 8601 date-time in UTC), to read further back.",
          },
          limit: limit(500, 50),
        },
        ["endpointId"]
      ),
      ({ endpointId, status, kind, before, limit: n }) =>
        client.endpoints.listRequests(endpointId, {
          limit: n ?? 50,
          ...(status ? { status } : {}),
          ...(kind ? { kind } : {}),
          ...(before ? { before } : {}),
        })
    ),
    tool(
      "get_endpoint_job",
      "Show one async job of a serverless endpoint with its status and, once done, its answer (kept 24 hours).",
      schema(
        {
          endpointId: id("Endpoint id, as listed by list_endpoints."),
          jobId: id("Job id, as listed by list_endpoint_jobs."),
        },
        ["endpointId", "jobId"]
      ),
      ({ endpointId, jobId }) => client.endpoints.getJob(endpointId, jobId)
    ),
    tool(
      "get_endpoint_health",
      "Show one health summary of a serverless endpoint: status (ok, degraded, down or paused) with the reasons, workers by state, the queue and the age of its oldest job, results of the last 15 minutes, the rolling update, the pause reason and the last scaling event. Read only; no worker is contacted.",
      schema({ endpointId: id("Endpoint id, as listed by list_endpoints.") }, [
        "endpointId",
      ]),
      ({ endpointId }) => client.endpoints.health(endpointId)
    ),
    tool(
      "list_notifications",
      "List the latest notifications of the key's creator (the console's bell), newest first.",
      schema({ limit: limit(100, 20) }),
      (a) => client.notifications.inbox({ limit: a.limit ?? 20 })
    ),
    tool(
      "get_support_ticket",
      "Show one support ticket with its messages.",
      schema(
        { ticketId: id("Ticket id, as listed by list_support_tickets.") },
        ["ticketId"]
      ),
      ({ ticketId }) => client.support.getTicket(ticketId)
    ),
    tool(
      "list_team_roles",
      "List the roles of the organization (built-in and custom) with their permissions.",
      schema({}),
      () => client.team.listRoles()
    ),
    tool(
      "get_group",
      "Show one server group with its servers and target count.",
      schema({ groupId: id("Group id, as listed by list_groups.") }, [
        "groupId",
      ]),
      ({ groupId }) => client.groups.get(groupId)
    ),
    tool(
      "get_endpoint_groups",
      "Show a serverless endpoint's worker groups (GPU fallbacks in order).",
      schema({ endpointId: id("Endpoint id, as listed by list_endpoints.") }, [
        "endpointId",
      ]),
      ({ endpointId }) => client.endpoints.groups(endpointId)
    ),
    tool(
      "list_volume_offers",
      "List where a new volume of a size could be placed, with its monthly price. Nothing is created.",
      schema(
        {
          sizeGb: {
            type: "integer",
            minimum: 10,
            maximum: 2000,
            description: "Volume size in GB (10 to 2000).",
          },
        },
        ["sizeGb"]
      ),
      ({ sizeGb }) => client.volumes.options(sizeGb),
      { trusted: true }
    ),
    tool(
      "get_volume_availability",
      "Say whether a server with this volume can start now, and on which plans.",
      schema({ volumeId: id("Volume id, as listed by list_volumes.") }, [
        "volumeId",
      ]),
      ({ volumeId }) => client.volumes.availability(volumeId),
      { trusted: true }
    ),
    tool(
      "list_template_revisions",
      "List the saved revisions of one of your templates.",
      schema({ templateId: id("Template id, as listed by list_templates.") }, [
        "templateId",
      ]),
      ({ templateId }) => client.templates.listRevisions(templateId)
    ),
    tool(
      "list_server_ssh_keys",
      "List the SSH keys installed on one server.",
      schema({ serverId: id("Server id, as listed by list_servers.") }, [
        "serverId",
      ]),
      ({ serverId }) => client.servers.listSshKeys(serverId)
    ),
    tool(
      "list_transfer_schedules",
      "List scheduled copies (backups that repeat).",
      schema({}),
      () => client.transfers.listSchedules({})
    ),
    tool(
      "get_sub_account",
      "Show one sub-account with its balance, usage and limit.",
      schema(
        { subAccountId: id("Sub-account id, as listed by list_sub_accounts.") },
        ["subAccountId"]
      ),
      ({ subAccountId }) => client.children.get(subAccountId)
    ),
    tool(
      "list_support_tickets",
      "List the organization's support tickets, most recent activity first.",
      schema({
        status: {
          type: "string",
          enum: ["open", "pending", "closed"],
          description:
            "Only tickets in this state: open, pending (waiting for your answer) or closed.",
        },
      }),
      (a) => client.support.listTickets(a)
    ),
    tool(
      "list_alerts",
      "List the organization's notify-only alerts (GPU idle, disk or GPU memory full, server stopped, spend today): kind, threshold, on or off, last triggered. With serverId, that server's and the organization-wide ones. Only while the platform offers alerts.",
      schema({ serverId: id("Server id (leave out for every alert).") }),
      ({ serverId }) =>
        gated("Alerts", () => client.alerts.list(serverId ? { serverId } : {}))
    ),
    tool(
      "get_alert",
      "Show one alert in detail. Only while the platform offers alerts.",
      schema({ alertId: id("Alert id, as listed by list_alerts.") }, [
        "alertId",
      ]),
      ({ alertId }) => gated("Alerts", () => client.alerts.get(alertId))
    ),
    tool(
      "list_scheduled_actions",
      "List one-off scheduled actions (for example a server stop at a set time): pending first, then the latest finished, with the reason one failed. Filter by status or serverId. Only while the platform offers scheduled actions.",
      schema({
        status: {
          type: "string",
          enum: ["pending", "running", "done", "failed", "cancelled"],
          description:
            "Only actions in this state (leave out for every state).",
        },
        serverId: id("Server id (leave out for every server)."),
      }),
      ({ status, serverId }) =>
        gated("Scheduled actions", () =>
          client.scheduledActions.list({
            ...(status ? { status } : {}),
            ...(serverId ? { serverId } : {}),
          })
        )
    ),
    tool(
      "set_server_auto_stop",
      "Set rules that stop a server by itself so it cannot run up a bill: after a number of hours, at a time, when the GPU stays idle, or after a spend cap. Rules not named stay as they are. Needs at least one rule. Does not stop anything now.",
      schema(
        {
          serverId: id("Server id."),
          maxRuntimeHours: {
            type: "number",
            minimum: 0.1,
            maximum: 8760,
            description: "Stop after the server has run this many hours.",
          },
          stopAfterHours: {
            type: "number",
            minimum: 0.1,
            maximum: 8760,
            description: "Stop this many hours from now.",
          },
          stopAt: date("Stop at this time, in the future"),
          idleThresholdPct: {
            type: "number",
            minimum: 0,
            maximum: 100,
            description:
              "GPU use below this percent counts as idle. Give together with idleMinutes.",
          },
          idleMinutes: {
            type: "integer",
            minimum: 1,
            maximum: 10_080,
            description:
              "Stop after this many idle minutes. Give together with idleThresholdPct.",
          },
          spendCapUsd: {
            type: "number",
            minimum: 0.1,
            description: "Stop after this much spend, in US dollars.",
          },
        },
        ["serverId"]
      ),
      (
        {
          serverId,
          maxRuntimeHours,
          stopAfterHours,
          stopAt,
          idleThresholdPct,
          idleMinutes,
          spendCapUsd,
        },
        { o }
      ) => {
        /** @type {Record<string, unknown>} */
        const body = {};
        if (maxRuntimeHours !== undefined) {
          body.maxRuntimeHours = maxRuntimeHours;
        }
        if (stopAfterHours !== undefined && stopAt !== undefined) {
          throw new ToolRefusal("Give stopAt or stopAfterHours, not both.");
        }
        if (stopAfterHours !== undefined) {
          body.stopAt = new Date(
            Date.now() + stopAfterHours * 3_600_000
          ).toISOString();
        }
        if (stopAt !== undefined) {
          const t = new Date(stopAt);
          if (Number.isNaN(t.getTime())) {
            throw new ToolRefusal("stopAt is not a valid date.");
          }
          body.stopAt = t.toISOString();
        }
        if ((idleThresholdPct === undefined) !== (idleMinutes === undefined)) {
          throw new ToolRefusal(
            "Give idleThresholdPct and idleMinutes together."
          );
        }
        if (idleMinutes !== undefined) {
          body.idle = { thresholdPct: idleThresholdPct, minutes: idleMinutes };
        }
        if (spendCapUsd !== undefined) {
          body.spendCapCents = Math.round(spendCapUsd * 100);
        }
        if (Object.keys(body).length === 0) {
          throw new ToolRefusal("Give at least one rule.");
        }
        return writer.servers.setAutomation(serverId, body, o);
      },
      { write: true }
    ),
    ...runTools(),
    ...controlTools(),
  ];
  return all.filter((t) => !(writesOff && t.write));

  /** Tools for an assistant that runs servers for a beginner: price, launch, stop all, name, alert, schedule, pay link. */
  function runTools() {
    return [
      tool(
        "quote_launch",
        "Price a launch without creating anything: the price per running hour (compute and disk) of a plan with a template, and what the disk alone costs while stopped. Use it before launch_server.",
        schema(
          {
            planId: id("Plan id or slug, as listed by list_plans."),
            templateId: id("Template id or slug, as listed by list_templates."),
            diskGb: {
              type: "integer",
              minimum: 1,
              maximum: 4000,
              description:
                "Disk size in GB (default: the larger of the plan's and the template's smallest disk).",
            },
            pricing: {
              type: "string",
              enum: ["on_demand", "interruptible"],
              description:
                "Default on_demand. interruptible costs less and can be taken away.",
            },
          },
          ["planId", "templateId"]
        ),
        (a) => quote(a),
        { trusted: true }
      ),
      tool(
        "launch_server",
        "Start a new GPU server for the person, either from a Quick start goal (chat, images such as ComfyUI, train, notebook, transcribe, api, server) or from planId and templateId. It prices the launch first and refuses when the price per running hour is above maxHourlyUsd (or the server's own limit); then it costs that price while it runs, until it is stopped or destroyed. Some new servers are reviewed by our team before they start (server: null, nothing charged until it runs). Tell the person the quoted price and ask before setting confirm=true.",
        schema(
          {
            goal: {
              type: "string",
              enum: [
                "chat",
                "images",
                "train",
                "notebook",
                "transcribe",
                "api",
                "server",
              ],
              description:
                "What the person wants to do; the template and the cheapest fitting plan are chosen like the console's Quick start. Give goal, or planId and templateId.",
            },
            planId: id("Plan id from list_plans (with templateId)."),
            templateId: id("Template id from list_templates (with planId)."),
            maxHourlyUsd: {
              type: "number",
              minimum: 0.01,
              description:
                "Most per running hour in US dollars, compute and disk, as agreed with the person. Required.",
            },
            label: {
              type: "string",
              minLength: 1,
              maxLength: 60,
              description: "A name for the server (default: the template's).",
            },
            diskGb: {
              type: "integer",
              minimum: 1,
              maximum: 4000,
              description:
                "Disk size in GB (default: the larger of the plan's and the template's smallest disk).",
            },
            pricing: {
              type: "string",
              enum: ["on_demand", "interruptible"],
              description:
                "Default on_demand. interruptible costs less and can be taken away.",
            },
            maxRuntimeHours: {
              type: "number",
              minimum: 0.1,
              maximum: 8760,
              description:
                "Optional: stop the server by itself after this many running hours, so a forgotten server cannot run up a bill.",
            },
            sshKeyIds: {
              type: "array",
              items: { type: "string" },
              maxItems: 20,
              description:
                "Saved SSH keys to install (default: the organization's launch defaults).",
            },
          },
          ["maxHourlyUsd"]
        ),
        async (a, { o, key }) => {
          if (a.goal ? a.planId || a.templateId : !(a.planId && a.templateId)) {
            throw new ToolRefusal(
              "Give either goal, or both planId and templateId. Nothing was created."
            );
          }
          const limit =
            cap === undefined ? a.maxHourlyUsd : Math.min(cap, a.maxHourlyUsd);
          /** @type {{ planId: string, templateId: string, diskGb?: number, plan?: any }} */
          let pick = { planId: a.planId, templateId: a.templateId };
          if (a.goal) {
            const qs = await client.quickstart(a.goal, {
              maxHourlyUsd: limit.toFixed(6).replace(/\.?0+$/, ""),
            });
            if (qs?.status !== "ok" || !qs.plan || !qs.template) {
              throw new ToolRefusal(
                qs?.status === "no_template"
                  ? `Not launched: the goal "${a.goal}" has no template available right now. Nothing was created.`
                  : `Not launched: no plan in stock for "${a.goal}" fits within ${usdOf(BigInt(Math.round(limit * 1e6)))}/h right now (status ${qs?.status ?? "unknown"}). Nothing was created. Try again later or ask the person for a higher limit.`
              );
            }
            pick = {
              planId: qs.plan.id,
              templateId: qs.template.id,
              diskGb: qs.diskGb ?? undefined,
              plan: qs.plan,
            };
          }
          const q = await quote({
            ...pick,
            ...(a.diskGb === undefined ? {} : { diskGb: a.diskGb }),
            ...(a.pricing ? { pricing: a.pricing } : {}),
          });
          guardPrice(q, a.maxHourlyUsd);
          const res = await writer.servers.create(
            {
              planId: q.planId,
              templateId: q.templateId,
              label: (a.label ?? q.templateName ?? "server").slice(0, 60),
              diskGb: q.diskGb,
              ...(a.pricing ? { pricing: a.pricing } : {}),
              ...(a.sshKeyIds ? { sshKeyIds: a.sshKeyIds } : {}),
              ...(a.maxRuntimeHours === undefined
                ? {}
                : { automation: { maxRuntimeHours: a.maxRuntimeHours } }),
            },
            o
          );
          return { quote: q, ...res, idempotencyKey: key };
        },
        { write: true, confirm: true, keyed: true }
      ),
      tool(
        "stop_all_servers",
        "Stop every server that is running or starting (for example when the person says stop everything). Disks are kept and still billed at the storage rate; nothing is deleted. Each server gets its own result.",
        schema({}),
        async (_a, { key }) => {
          const results = [];
          for await (const s of client.servers.iter({
            status: ["running", "starting", "restarting"],
            limit: 100,
          })) {
            try {
              await writer.servers.stop(s.id, {
                idempotencyKey: `${key}-${s.id}`.slice(0, 128),
              });
              results.push({ id: s.id, label: s.label, ok: true });
            } catch (e) {
              results.push({
                id: s.id,
                label: s.label,
                ok: false,
                error: formatError(e),
              });
            }
          }
          return {
            stopped: results.filter((r) => r.ok).length,
            failed: results.filter((r) => !r.ok).length,
            results,
          };
        },
        { write: true, confirm: true, destructive: true, idempotent: true }
      ),
      tool(
        "set_server_label",
        "Rename a server and/or set its note (plain text kept with us, never sent to the host; an empty note clears it).",
        schema(
          {
            serverId: id("Server id, as listed by list_servers."),
            label: {
              type: "string",
              minLength: 1,
              maxLength: 60,
              description: "New name of the server (leave out to keep it).",
            },
            note: {
              type: "string",
              maxLength: 2000,
              description:
                "Your note on the server, plain text; an empty string clears it (leave out to keep it).",
            },
          },
          ["serverId"]
        ),
        async ({ serverId, label, note }, { o }) => {
          if (label === undefined && note === undefined) {
            throw new ToolRefusal("Give label, note or both.");
          }
          let res;
          if (label !== undefined) {
            res = await writer.servers.rename(serverId, label, o);
          }
          if (note !== undefined) {
            res = await writer.servers.setNote(
              serverId,
              note === "" ? null : note,
              o
            );
          }
          return res;
        },
        { write: true, idempotent: true }
      ),
      tool(
        "create_idle_alert",
        "Email the person when a server's GPU stays idle (default: 30 minutes), so they remember to stop it. Notify-only: never stops anything. Without serverId it covers every server. Only while the platform offers alerts.",
        schema({
          serverId: id("Server id (leave out for every server)."),
          minutes: {
            type: "integer",
            enum: [10, 15, 30, 60, 120, 240, 480, 720, 1440],
            description: "Idle minutes before the email (default 30).",
          },
        }),
        ({ serverId, minutes }, { o }) =>
          gated("Alerts", () =>
            writer.alerts.create(
              {
                kind: "gpu_idle",
                ...(serverId ? { serverId } : {}),
                ...(minutes === undefined ? {} : { minutes }),
              },
              o
            )
          ),
        { write: true }
      ),
      tool(
        "schedule_server_stop",
        "Stop a server once, a number of hours from now (1 minute to 90 days). It runs once; a refusal at that time is recorded and mailed, never retried. Only while the platform offers scheduled actions.",
        schema(
          {
            serverId: id("Server id, as listed by list_servers."),
            hours: {
              type: "number",
              minimum: 0.02,
              maximum: 2160,
              description: "Stop this many hours from now.",
            },
          },
          ["serverId", "hours"]
        ),
        ({ serverId, hours }, { o, key }) =>
          gated("Scheduled actions", async () => ({
            ...(await writer.scheduledActions.create(
              {
                action: "stop",
                serverId,
                runAt: new Date(Date.now() + hours * 3_600_000).toISOString(),
              },
              o
            )),
            idempotencyKey: key,
          })),
        { write: true, keyed: true }
      ),
      tool(
        "add_ssh_key",
        "Save an SSH PUBLIC key (the one line of a .pub file) so new servers can install it. Never pass a private key.",
        schema(
          {
            name: {
              type: "string",
              minLength: 1,
              maxLength: 60,
              description: "A name for the key, e.g. laptop.",
            },
            publicKey: {
              type: "string",
              minLength: 20,
              maxLength: 8192,
              description:
                "The public key line, e.g. ssh-ed25519 AAAA... me@laptop.",
            },
          },
          ["name", "publicKey"]
        ),
        ({ name, publicKey }, { o }) => {
          if (/PRIVATE KEY/.test(publicKey)) {
            throw new ToolRefusal(
              "Not saved: that is a PRIVATE key. It must never be shared, also not here. Ask the person for the public key (the .pub file) instead."
            );
          }
          return writer.sshKeys.create({ name, publicKey }, o);
        },
        { write: true }
      ),
      tool(
        "get_topup_bonus",
        "Show the bonus tiers for adding credit: promotional credit a paid top-up earns (amounts in US cents; the amount charged never changes). Only while the platform offers the bonus.",
        schema({}),
        () => gated("The top-up bonus", () => client.billing.topupBonus()),
        { trusted: true }
      ),
      tool(
        "create_topup_link",
        "Make a payment link to add prepaid credit. It returns checkoutUrl, a hosted payment page for the PERSON to open in their browser and pay; this tool never pays, never charges a saved card and moves no money. Setting confirm=true states that the person asked for this top-up and accepts the terms shown on that page.",
        schema(
          {
            amountUsd: {
              type: "number",
              minimum: 1,
              maximum: 5000,
              description: "Amount to add, in US dollars.",
            },
          },
          ["amountUsd"]
        ),
        async ({ amountUsd }, { o, key }) => {
          const res = await writer.billing.topup(
            { amountCents: Math.round(amountUsd * 100), acceptTerms: true },
            o
          );
          return {
            ...res,
            idempotencyKey: key,
            next: "Give the person the checkoutUrl to open and pay. Nothing is charged until they pay there; the credit lands when the payment completes.",
          };
        },
        { write: true, confirm: true, keyed: true, trusted: true }
      ),
    ];
  }

  /**
   * Since 0.1.30: the API's own launch check, save a server as a template, endpoint settings, pause and resume, async
   * jobs (submit with priority and time limits, cancel), and undoing pending things (a scheduled action, a request
   * waiting for review, an alert, a plan watch). Answers are cut down to what a model needs to tell the person.
   */
  function controlTools() {
    /** Only the named keys of `o` that are present. @param {any} o @param {string[]} keys */
    const pick = (o, keys) =>
      o && typeof o === "object"
        ? Object.fromEntries(
            keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])
          )
        : o;
    const ENDPOINT_KEYS = [
      "id",
      "name",
      "status",
      "pausedReason",
      "minWorkers",
      "maxWorkers",
      "idleSeconds",
      "targetConcurrency",
      "maxHourlySpendUsd",
      "monthlySpendCapUsd",
      "resumeAtNewMonth",
      "releaseStoppedAtCap",
      "maxQueueSeconds",
      "jobTimeoutSeconds",
      "rateLimitPerMinute",
      "autoRollback",
      "rollout",
    ];
    const JOB_KEYS = [
      "id",
      "endpointId",
      "status",
      "retryOf",
      "retryable",
      "mode",
      "priority",
      "queueTtlSeconds",
      "resultTtlSeconds",
      "timeoutSeconds",
      "errorCode",
      "createdAt",
      "startedAt",
      "finishedAt",
      "expiresAt",
    ];
    const endpointAnswer = (/** @type {any} */ r) => ({
      endpoint: pick(r?.endpoint ?? r, ENDPOINT_KEYS),
    });
    const jobAnswer = (/** @type {any} */ r) => ({
      job: pick(r?.job ?? r, JOB_KEYS),
    });
    const endpointId = id("Endpoint id, as listed by list_endpoints.");
    return [
      tool(
        "check_launch",
        "Ask the API to check a server launch without creating anything: the price per running hour it would lock (compute, disk and the total; with fallback plans, the highest total) and `blockers`, every reason a real launch would be refused today (insufficient_balance, budget_reached, key_limit_reached) with what to do. Use it after quote_launch and before deploy_server or launch_server. Spends nothing and creates nothing, but needs a key that may launch servers.",
        schema(
          {
            planId: id("Plan id, as listed by list_plans."),
            templateId: id("Template id, as listed by list_templates."),
            diskGb: {
              type: "integer",
              minimum: 1,
              maximum: 4000,
              description: "Disk size in GB.",
            },
            pricing: {
              type: "string",
              enum: ["on_demand", "interruptible"],
              description:
                "Default on_demand. interruptible costs less and can be taken away.",
            },
          },
          ["planId", "templateId", "diskGb"]
        ),
        async (a) => {
          const { quote: q } = await client.servers.estimate({
            label: "launch check",
            ...a,
          });
          const blockers = Array.isArray(q?.blockers) ? q.blockers : [];
          return {
            planId: q?.planId,
            templateId: q?.templateId,
            diskGb: q?.diskGb,
            pricing: q?.pricing,
            computeHourlyUsd: q?.hourlyPriceUsd,
            diskHourlyUsd: q?.storageHourlyUsd,
            totalHourlyUsd: q?.totalHourlyUsd,
            ...(q?.consentHourlyUsd
              ? { highestWithFallbacksHourlyUsd: q.consentHourlyUsd }
              : {}),
            ...(q?.balanceUsd === undefined
              ? {}
              : {
                  balanceUsd: q.balanceUsd,
                  requiredBalanceUsd: q.requiredBalanceUsd,
                }),
            wouldLaunch: blockers.length === 0,
            blockers: blockers.map((/** @type {any} */ b) => ({
              code: b.code,
              message: b.message,
            })),
            note: "A check only: nothing was created and nothing was charged.",
          };
        },
        { trusted: true }
      ),
      tool(
        "save_server_as_template",
        "Save the settings a server was launched with (image, start script, ports, variables) as a new private template of the organization, to launch the same setup again with deploy_server. Secret values are never copied: each secret is saved by name with an empty value (secretsToFill) that must be filled before use. Spends nothing. 409 name_taken when another template has the name.",
        schema(
          {
            serverId: id("Server id, as listed by list_servers."),
            name: {
              type: "string",
              minLength: 1,
              maxLength: 60,
              description:
                "Name of the new template (default: the server's label).",
            },
            summary: {
              type: "string",
              maxLength: 280,
              description: "One line on what the template is for.",
            },
          },
          ["serverId"]
        ),
        async ({ serverId, name, summary }, { o, key }) => {
          const r = await writer.servers.saveAsTemplate(
            serverId,
            {
              ...(name === undefined ? {} : { name }),
              ...(summary === undefined ? {} : { summary }),
            },
            o
          );
          return {
            template: pick(r?.template, ["id", "slug", "name", "summary"]),
            secretsToFill: r?.secretsToFill ?? [],
            secretRefs: r?.secretRefs ?? [],
            ...(r?.valuesCopied === undefined
              ? {}
              : { valuesCopied: r.valuesCopied }),
            idempotencyKey: key,
          };
        },
        { write: true, keyed: true }
      ),
      tool(
        "update_endpoint_settings",
        "Change a serverless endpoint's scaling and safety settings: workers kept and allowed, idle time, concurrency, the hourly spend cap, the hard monthly spending cap and what happens at it (resume at a new month or stay paused; release a stopped endpoint's workers so their disks stop billing), the queue and job time limits, its own request rate limit, and automatic rollback of a failing rolling update. Only the fields given change. More minimum workers or a higher cap cost more money; tell the person. The image, disk and variables are not changed here (that starts a rolling update: use the console).",
        schema(
          {
            endpointId,
            name: {
              type: "string",
              minLength: 1,
              maxLength: 40,
              description: "New name of the endpoint.",
            },
            minWorkers: {
              type: "integer",
              minimum: 0,
              maximum: 10,
              description:
                "Workers kept running even with no traffic (0 to 10); each one bills while it runs.",
            },
            maxWorkers: {
              type: "integer",
              minimum: 1,
              maximum: 20,
              description: "Most workers at once (1 to 20).",
            },
            idleSeconds: {
              type: "integer",
              minimum: 60,
              maximum: 86_400,
              description:
                "Seconds without requests before a worker above the minimum is released (60 to 86400).",
            },
            targetConcurrency: {
              type: "integer",
              minimum: 1,
              maximum: 256,
              description:
                "Requests one worker handles at once before another is started (1 to 256).",
            },
            maxHourlySpendUsd: {
              type: "number",
              minimum: 0,
              maximum: 100_000,
              description:
                "Most all workers together may cost per hour, US dollars (0.01 to 100000); 0 removes the cap (then only maxWorkers limits it).",
            },
            monthlySpendCapUsd: {
              type: "number",
              minimum: 0,
              maximum: 100_000,
              description:
                "Hard spending cap per UTC month, US dollars (0.01 to 100000); 0 removes it. At the cap an active endpoint pauses itself and releases its workers.",
            },
            resumeAtNewMonth: {
              type: "boolean",
              description:
                "true: an endpoint paused by its monthly cap resumes by itself when a new UTC month starts below the cap (the owner is mailed). false (default): it stays paused. Never resumes an endpoint paused for another reason.",
            },
            releaseStoppedAtCap: {
              type: "boolean",
              description:
                "true: a stopped endpoint releases its stopped workers at the monthly cap, so their disks and model cache stop billing (the next start is cold). false (default): they are kept and keep billing; the endpoint detail's spendCap.afterCap shows how much per hour.",
            },
            maxQueueSeconds: {
              type: "integer",
              minimum: 0,
              maximum: 900,
              description:
                "Longest a request waits for a worker before it is refused (0 to 900 seconds).",
            },
            jobTimeoutSeconds: {
              type: "integer",
              minimum: 10,
              maximum: 3600,
              description:
                "Longest one async job may run (10 to 3600 seconds).",
            },
            rateLimitPerMinute: {
              type: "integer",
              minimum: 0,
              maximum: 1200,
              description:
                "Requests per minute through the endpoint, every key together (1 to 1200); 0 returns to the platform limit of 1200. Over it callers get 429 rate_limited.",
            },
            autoRollback: {
              type: "boolean",
              description:
                "true: a rolling update whose new worker fails its health check rolls back by itself instead of pausing (default false).",
            },
          },
          ["endpointId"]
        ),
        async ({ endpointId: e, ...fields }, { o }) => {
          const { confirm: _c, idempotencyKey: _k, ...body } = fields;
          if (Object.keys(body).length === 0) {
            throw new ToolRefusal(
              "Not changed: give at least one setting to change."
            );
          }
          if (
            body.minWorkers !== undefined &&
            body.maxWorkers !== undefined &&
            body.minWorkers > body.maxWorkers
          ) {
            throw new ToolRefusal(
              "Not changed: minWorkers must not exceed maxWorkers."
            );
          }
          if (body.maxHourlySpendUsd !== undefined) {
            if (body.maxHourlySpendUsd > 0 && body.maxHourlySpendUsd < 0.01) {
              throw new ToolRefusal(
                "Not changed: maxHourlySpendUsd is at least 0.01 (or 0 to remove the cap)."
              );
            }
            body.maxHourlySpendUsd =
              body.maxHourlySpendUsd === 0 ? null : body.maxHourlySpendUsd;
          }
          if (body.monthlySpendCapUsd !== undefined) {
            if (body.monthlySpendCapUsd > 0 && body.monthlySpendCapUsd < 0.01) {
              throw new ToolRefusal(
                "Not changed: monthlySpendCapUsd is at least 0.01 (or 0 to remove the cap)."
              );
            }
            body.monthlySpendCapUsd =
              body.monthlySpendCapUsd === 0 ? null : body.monthlySpendCapUsd;
          }
          if (body.rateLimitPerMinute === 0) {
            body.rateLimitPerMinute = null;
          }
          return endpointAnswer(await writer.endpoints.update(e, body, o));
        },
        { write: true, confirm: true, idempotent: true }
      ),
      tool(
        "pause_endpoint",
        "Pause a serverless endpoint: it refuses new requests and releases its workers, so it stops costing compute. Requests and jobs in progress may fail. resume_endpoint brings it back.",
        schema({ endpointId }, ["endpointId"]),
        async ({ endpointId: e }, { o }) =>
          endpointAnswer(await writer.endpoints.pause(e, o)),
        { write: true, confirm: true, destructive: true, idempotent: true }
      ),
      tool(
        "resume_endpoint",
        "Resume a paused or stopped serverless endpoint: it takes requests again and its workers come back on the next scaling pass, billing again while they run.",
        schema({ endpointId }, ["endpointId"]),
        ({ endpointId: e }, { o }) =>
          gated("Serverless endpoints", async () =>
            endpointAnswer(await writer.endpoints.resume(e, o))
          ),
        { write: true, confirm: true, idempotent: true }
      ),
      tool(
        "submit_endpoint_job",
        "Queue one async job on a serverless endpoint: the request is stored and sent to a worker (one is started when none is ready, which costs money while it runs). Answers at once with the job id; read the answer later with get_endpoint_job (kept 24 hours unless resultTtlSeconds is shorter). At most 100 jobs wait per endpoint.",
        schema(
          {
            endpointId,
            path: {
              type: "string",
              minLength: 1,
              maxLength: 512,
              pattern: "^/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$",
              description:
                "Path on the worker's HTTP server, starting with / and without a query, e.g. /v1/chat/completions.",
            },
            method: {
              type: "string",
              enum: ["POST", "PUT", "GET"],
              description: "HTTP method (default POST).",
            },
            query: {
              type: "string",
              maxLength: 2000,
              description: "Query string without the ?, e.g. a=1&b=2.",
            },
            input: {
              description:
                "The JSON body sent to the worker (any JSON value). The encoded request may be at most 1 MB.",
            },
            priority: {
              type: "integer",
              minimum: -10,
              maximum: 10,
              description:
                "Dispatch order within the endpoint (-10 to 10, default 0): higher first, oldest first within one priority. A lower one waits while higher ones wait.",
            },
            queueTtlSeconds: {
              type: "integer",
              minimum: 60,
              maximum: 3600,
              description:
                "Longest the job may wait for a worker before it expires with no_worker (60 to 3600 seconds, default 3600).",
            },
            resultTtlSeconds: {
              type: "integer",
              minimum: 60,
              maximum: 86_400,
              description:
                "How long the finished job and its answer are kept (60 to 86400 seconds, default 86400).",
            },
            cost: {
              type: "integer",
              minimum: 1,
              maximum: 100,
              description:
                "Load units the job counts for while it runs (1 to 100, default 1).",
            },
            webhook: {
              type: "boolean",
              description:
                "true sends the endpoint.job.completed webhook event when the job ends (default false).",
            },
          },
          ["endpointId", "path"]
        ),
        async ({ endpointId: e, ...fields }, { o }) => {
          const { confirm: _c, idempotencyKey: _k, ...body } = fields;
          if (body.path.split("/").includes("..")) {
            throw new ToolRefusal(
              "Not queued: path may not contain a .. segment."
            );
          }
          if (
            body.input !== undefined &&
            (JSON.stringify(body.input) ?? "").length > 1_000_000
          ) {
            throw new ToolRefusal(
              "Not queued: input is larger than 1 MB. Send a smaller request or a link to the data."
            );
          }
          return jobAnswer(await writer.endpoints.createJob(e, body, o));
        },
        { write: true, confirm: true }
      ),
      tool(
        "cancel_endpoint_job",
        "Cancel an async job of a serverless endpoint that has not finished; work already done on it is lost. A job that already finished is returned unchanged.",
        schema(
          {
            endpointId,
            jobId: id("Job id, as listed by list_endpoint_jobs."),
          },
          ["endpointId", "jobId"]
        ),
        async ({ endpointId: e, jobId }, { o }) =>
          jobAnswer(await writer.endpoints.cancelJob(e, jobId, o)),
        { write: true, confirm: true, destructive: true, idempotent: true }
      ),
      tool(
        "retry_endpoint_job",
        "Send an async job that failed, was cancelled or expired again as a NEW job with the same request (it may start a worker, which costs money while it runs). Answers with the new job; its retryOf names the original. Refused with job_request_gone when the original's request is no longer stored (only jobs submitted with keepRequest keep it, or jobs without a body).",
        schema(
          {
            endpointId,
            jobId: id(
              "Job id of the job to send again, as listed by list_endpoint_jobs."
            ),
            priority: {
              type: "integer",
              minimum: -10,
              maximum: 10,
              description: "Priority of the new job (default: the original's).",
            },
          },
          ["endpointId", "jobId"]
        ),
        async ({ endpointId: e, jobId, priority }, { o }) =>
          jobAnswer(
            await writer.endpoints.retryJob(
              e,
              jobId,
              priority === undefined ? {} : { priority },
              o
            )
          ),
        { write: true, confirm: true, keyed: true, idempotent: true }
      ),
      tool(
        "purge_endpoint_queue",
        "Cancel every async job of a serverless endpoint that is still waiting for a worker; running jobs are not touched. Their work is lost. Answers with the number cancelled. Call it first with dryRun=true to learn how many would be cancelled, and tell the person that number before confirming. Needs a key with the full scope.",
        schema(
          {
            endpointId,
            olderThanSeconds: {
              type: "integer",
              minimum: 0,
              maximum: 3600,
              description:
                "Only jobs that have waited at least this many seconds (default: every waiting job).",
            },
            dryRun: {
              type: "boolean",
              description: "true only counts the jobs, changing nothing.",
            },
          },
          ["endpointId"]
        ),
        async ({ endpointId: e, olderThanSeconds, dryRun }, { o }) =>
          writer.endpoints.purgeJobs(
            e,
            {
              ...(olderThanSeconds === undefined ? {} : { olderThanSeconds }),
              dryRun: dryRun === true,
            },
            o
          ),
        { write: true, confirm: true, destructive: true, idempotent: true }
      ),
      tool(
        "cancel_scheduled_action",
        "Cancel a pending one-off scheduled action (for example a scheduled stop). Then it never runs: a server it would have stopped keeps running and billing. 409 not_cancellable once it ran, failed or was cancelled. Only while the platform offers scheduled actions.",
        schema(
          {
            actionId: id(
              "Scheduled action id, as listed by list_scheduled_actions."
            ),
          },
          ["actionId"]
        ),
        ({ actionId }, { o }) =>
          gated("Scheduled actions", () =>
            writer.scheduledActions.cancel(actionId, o)
          ),
        { write: true, confirm: true }
      ),
      tool(
        "cancel_server_request",
        "Cancel a launch request that still waits for our team's review (status pending_approval). Nothing was charged for it; launching later needs a new request. 409 when the request is no longer waiting.",
        schema(
          { requestId: id("Request id, as listed by list_server_requests.") },
          ["requestId"]
        ),
        async ({ requestId }, { o }) => {
          const r = await writer.deployments.cancel(requestId, o);
          return {
            deployment: pick(r?.deployment, [
              "id",
              "status",
              "label",
              "planId",
              "templateId",
            ]),
          };
        },
        { write: true, confirm: true }
      ),
      tool(
        "create_alert",
        "Create a notify-only alert of any kind: gpu_idle, disk_full, gpu_memory, server_stopped (the server stopped, failed or was paused and nobody of the organization stopped it) or spend_today (the day's usage charges reach amountUsd; required for that kind). Emails once per episode; never stops anything. Without serverId it covers every server (spend_today: the organization's total). Spends nothing. Only while the platform offers alerts.",
        schema(
          {
            kind: {
              type: "string",
              enum: [
                "gpu_idle",
                "disk_full",
                "gpu_memory",
                "server_stopped",
                "spend_today",
              ],
              description: "What to watch for.",
            },
            serverId: id("Server id (leave out for every server)."),
            thresholdPercent: {
              type: "integer",
              minimum: 1,
              maximum: 99,
              description:
                "gpu_idle: GPU use under this percent counts as idle (1 to 50, default 5); disk_full and gpu_memory: at or above this percent (50 to 99, default 90). Not for server_stopped or spend_today.",
            },
            minutes: {
              type: "integer",
              enum: [10, 15, 30, 60, 120, 240, 480, 720, 1440],
              description:
                "gpu_idle only: idle minutes before the email (default 30).",
            },
            amountUsd: {
              type: "number",
              minimum: 1,
              maximum: 100_000,
              description:
                "spend_today only (required): the day's spend that sends the email, US dollars (1 to 100000).",
            },
          },
          ["kind"]
        ),
        ({ kind, serverId, thresholdPercent, minutes, amountUsd }, { o }) => {
          if (kind === "spend_today" && amountUsd === undefined) {
            throw new ToolRefusal("Not created: spend_today needs amountUsd.");
          }
          return gated("Alerts", () =>
            writer.alerts.create(
              {
                kind,
                ...(serverId ? { serverId } : {}),
                ...(thresholdPercent === undefined ? {} : { thresholdPercent }),
                ...(minutes === undefined ? {} : { minutes }),
                ...(amountUsd === undefined
                  ? {}
                  : { amountCents: Math.round(amountUsd * 100) }),
              },
              o
            )
          );
        },
        { write: true }
      ),
      tool(
        "update_alert",
        "Change a notify-only alert's level or switch it on or off; its kind and server never change (delete it and create another instead). A changed level, or switching it off, starts the alert afresh. Spends nothing. Only while the platform offers alerts.",
        schema(
          {
            alertId: id("Alert id, as listed by list_alerts."),
            thresholdPercent: {
              type: "integer",
              minimum: 1,
              maximum: 99,
              description:
                "gpu_idle: GPU use under this percent counts as idle (1 to 50); disk_full and gpu_memory: at or above this percent (50 to 99).",
            },
            minutes: {
              type: "integer",
              enum: [10, 15, 30, 60, 120, 240, 480, 720, 1440],
              description: "gpu_idle only: idle minutes before the email.",
            },
            amountUsd: {
              type: "number",
              minimum: 1,
              maximum: 100_000,
              description:
                "spend_today only: the day's spend that sends the email, US dollars (1 to 100000).",
            },
            enabled: {
              type: "boolean",
              description: "false switches the alert off, true on again.",
            },
          },
          ["alertId"]
        ),
        ({ alertId, thresholdPercent, minutes, amountUsd, enabled }, { o }) => {
          const body = {
            ...(thresholdPercent === undefined ? {} : { thresholdPercent }),
            ...(minutes === undefined ? {} : { minutes }),
            ...(amountUsd === undefined
              ? {}
              : { amountCents: Math.round(amountUsd * 100) }),
            ...(enabled === undefined ? {} : { enabled }),
          };
          if (Object.keys(body).length === 0) {
            throw new ToolRefusal(
              "Not changed: give thresholdPercent, minutes, amountUsd or enabled."
            );
          }
          return gated("Alerts", () => writer.alerts.update(alertId, body, o));
        },
        { write: true, idempotent: true }
      ),
      tool(
        "delete_alert",
        "Delete a notify-only alert: no more emails for it. Nothing is stopped or charged. Only while the platform offers alerts.",
        schema({ alertId: id("Alert id, as listed by list_alerts.") }, [
          "alertId",
        ]),
        ({ alertId }, { o }) =>
          gated("Alerts", () => writer.alerts.delete(alertId, o)),
        { write: true, confirm: true, destructive: true, idempotent: true }
      ),
      tool(
        "unwatch_plan",
        "Stop watching a plan: no email when it is available again. Spends nothing.",
        schema({ planId: id("Plan id, as listed by list_watched_plans.") }, [
          "planId",
        ]),
        ({ planId }, { o }) => writer.plans.unwatch(planId, o),
        { write: true, idempotent: true }
      ),
      tool(
        "test_webhook",
        "Send one webhook.test event to a webhook's address now (one attempt, not counted against it), to check that the receiving side works. The answer is that delivery's status and response code. Spends nothing.",
        schema({ webhookId: id("Webhook id, as listed by list_webhooks.") }, [
          "webhookId",
        ]),
        ({ webhookId }, { o }) => writer.webhooks.test(webhookId, o),
        { write: true }
      ),
    ];
  }
}

/** An alternative plan's hourly price in dollars (`$0.99/h`), never raw micros. @param {any} a */
function perHour(a) {
  const usd =
    typeof a.hourlyPriceUsd === "string" && a.hourlyPriceUsd !== ""
      ? Number(a.hourlyPriceUsd)
      : Number(a.hourlyPriceMicros) / 1e6;
  // Up to four decimals (rates can be fractions of a cent), at least two.
  return Number.isFinite(usd)
    ? `$${usd.toFixed(4).replace(/0{1,2}$/, "")}/h`
    : "price not shown";
}

/**
 * Turns an error into text for the model. Never includes the API key. An API error's own text (its message and field
 * messages, which can quote names people chose) goes in an `<untrusted-data>` block; the status, code, request id,
 * alternatives and wait stay outside it, readable as before.
 * @param {any} e
 */
export function formatError(e) {
  if (e instanceof ToolRefusal) {
    return e.message;
  }
  const status = typeof e?.status === "number" ? e.status : null;
  const message = e instanceof Error ? e.message : String(e);
  const code = typeof e?.code === "string" && e.code ? `, ${e.code}` : "";
  if (status === null) {
    return message;
  }
  const said = asErrorData(
    JSON.stringify({
      message,
      ...(Array.isArray(e.fields)
        ? {
            fields: e.fields.map((/** @type {any} */ f) => ({
              path: String(f?.path ?? ""),
              message: String(f?.message ?? ""),
            })),
          }
        : {}),
    })
  );
  if (status === 401) {
    return `HTTP 401${code}: the API key was refused; check APIDLY_API_KEY.\n${said}`;
  }
  if (status === 403) {
    const why =
      e.code === "key_limit_reached"
        ? "this key reached its monthly spending limit (servers, endpoints and volumes all count). Do not retry: ask the person to raise the key's limit in the console under API keys, or to use another key."
        : e.code === "member_limit_reached"
          ? "the team member behind this key reached their monthly spending limit (servers, reserved terms, sub-accounts, endpoints and volumes all count). Servers already running keep running. Do not retry: ask the person to have an owner or admin raise the member's limit on the Team page in the console, or to use another key."
          : e.code === "org_suspended"
            ? "this organization is suspended. Do not retry: ask the person to contact support."
            : "this key may not do that; a read-only key cannot change anything.";
    return `HTTP 403${code}: ${why}\n${said}`;
  }
  const next =
    e.code === "owner_debt_elsewhere"
      ? " Do not retry: the owner has an unpaid balance on another organization they own, and adding credit here does not clear it. Ask the person to settle it in the console."
      : e.code === "ownership_debt"
        ? " Do not retry yet: the organization owes money, so ownership cannot move. Ask the person to add credit in the console under Billing until the balance is zero or above (get_balance shows it), then try again."
        : status === 402
          ? " Do not retry: the wallet cannot cover this. Ask the person to add credit in the console under Billing (get_balance shows what is left)."
          : e.code === "no_capacity"
            ? " No machine has room right now and nothing was created or charged. Retry later, or pick another plan with list_plans."
            : "";
  const fields = Array.isArray(e.fields) && e.fields.length > 0;
  // 409 plan_unavailable names in-stock plans like the one asked for: the model can retry with one of them.
  const alternatives = Array.isArray(e.alternatives)
    ? e.alternatives
        .map(
          (/** @type {any} */ a) =>
            ` ${a.name} (planId ${a.planId}, ${perHour(a)}${a.withinAgreed === false ? ", above the price agreed" : ""})`
        )
        .join(";")
    : "";
  const wait =
    status === 429 && typeof e.retryAfter === "number" && e.retryAfter > 0
      ? ` Retry after ${e.retryAfter} seconds.`
      : "";
  return `HTTP ${status}${code}${e.requestId ? `, request ${e.requestId}` : ""}.${fields ? " Invalid fields are listed below." : ""}${alternatives ? ` Try instead:${alternatives}` : ""}${wait}${next}\n${said}`;
}
