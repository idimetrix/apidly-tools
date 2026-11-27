import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { canAsk, main } from "./cli.js";
import { toYaml } from "./format.js";
import { choosePlan, computePlan, runnable } from "./iac-plan.js";
import { loadSpec, SCHEMA } from "./iac-validate.js";
import { parseYaml } from "./iac-yaml.js";

const PLAN = {
  id: "pln_1",
  slug: "gpu-24",
  name: "G24",
  gpuModel: "Model A",
  gpuCount: 1,
  vramGb: 24,
  diskGb: 50,
  hourlyPriceMicros: "900000",
  hourlyPriceUsd: "0.900000",
  storageHourlyMicrosPerGb: "100",
  storageHourlyUsdPerGb: "0.000100",
  interruptibleHourlyPriceMicros: null,
  availability: "available",
};
const PLAN_BIG = {
  ...PLAN,
  id: "pln_2",
  slug: "gpu-48",
  gpuModel: "Model B",
  vramGb: 48,
  hourlyPriceMicros: "1500000",
  hourlyPriceUsd: "1.500000",
};
const PLAN_CHEAP_OUT = {
  ...PLAN,
  id: "pln_3",
  slug: "gpu-24-out",
  hourlyPriceMicros: "100000",
  availability: "unavailable",
};
const TPL = { id: "tpl_1", slug: "pytorch", defaultDiskGb: 80 };

/** @returns {import("./iac-plan.js").State} */
const emptyState = () => ({
  servers: [],
  pending: [],
  plans: [PLAN, PLAN_BIG, PLAN_CHEAP_OUT],
  templates: [TPL],
  sshKeys: [],
  secrets: ["HF_TOKEN"],
  volumes: [],
  endpoints: [],
  automation: {},
  volumeOffers: {},
  publicKeys: {},
});

const server = (/** @type {Record<string, unknown>} */ o = {}) => ({
  id: "ins_1",
  label: "train",
  status: "running",
  planId: "pln_1",
  templateId: "tpl_1",
  gpuModel: "Model A",
  gpuCount: 1,
  vramGb: 24,
  diskGb: 80,
  pricing: "on_demand",
  hourlyPriceUsd: "0.900000",
  tags: ["apidly-stack:demo"],
  ...o,
});

const BASIC = `version: 1
stack: demo
servers:
  - label: train
    template: pytorch
    plan: gpu-24
`;

describe("YAML subset", () => {
  it("reads maps, lists, scalars by the YAML 1.2 core rules, and keeps lines", () => {
    const { value, lines } = parseYaml(
      `# comment
version: 1
name: "two words" # trailing comment
single: 'it''s'
plain: hello world
url: https://x.example/a#frag
yes_is_text: yes
bools: [true, false, null, ~]
nums: [1, -2, 0.5, 1e3, 0x10, "7"]
empty_list: []
empty_map: {}
nothing:
list:
  - a
  - b: 1
    c:
      - x
-  # a comment line is ignored
top: end
`.replace("-  # a comment line is ignored\n", "")
    );
    expect(value).toEqual({
      version: 1,
      name: "two words",
      single: "it's",
      plain: "hello world",
      url: "https://x.example/a#frag",
      yes_is_text: "yes",
      bools: [true, false, null, null],
      nums: [1, -2, 0.5, 1000, "0x10", "7"],
      empty_list: [],
      empty_map: {},
      nothing: null,
      list: ["a", { b: 1, c: ["x"] }],
      top: "end",
    });
    expect(lines.get("list[1].c[0]")).toBe(17);
    expect(lines.get("name")).toBe(3);
  });

  it("accepts a list at the same indentation as its key, CRLF, a BOM and one leading ---", () => {
    expect(parseYaml("\uFEFF---\r\nk:\r\n- 1\r\n- 2\r\n").value).toEqual({
      k: [1, 2],
    });
  });

  it.each([
    ["a:\n\tb: 1\n", 2, "tabs"],
    ["a: &x 1\n", 1, "anchors"],
    ["a: *x\n", 1, "anchors"],
    ["a: !!str 1\n", 1, "tags"],
    ["a: |\n  text\n", 1, "block text"],
    ["a: { b: 1 }\n", 1, "one-line mappings"],
    ["a: 1\na: 2\n", 2, "twice"],
    ["a: 1\n  b: 2\n", 2, "indentation"],
    ["a: x: y\n", 1, ": "],
    ['a: "open\n', 1, "not closed"],
    ["a: 1\n---\nb: 2\n", 2, "one document"],
    ["<<: x\n", 1, "merge keys"],
    ["a:\n  - 1\n   - 2\n", 3, "indentation"],
    ["a: [1, [2]]\n", 1, "lists inside lists"],
  ])("refuses %j at line %i (%s)", (text, line, words) => {
    let err;
    try {
      parseYaml(text);
    } catch (e) {
      err = /** @type {any} */ (e);
    }
    expect(err?.line).toBe(line);
    expect(err?.message).toContain(words);
  });

  it("reads back what the CLI's YAML writer writes", () => {
    const doc = {
      version: 1,
      stack: "demo",
      servers: [
        {
          label: 'with: colon and "quotes"',
          template: "pytorch",
          tags: ["a:b", "true", "007"],
          auto_stop: { after_hours: 0.5 },
          env: { EMPTY: "", PATH_LIKE: "/data/x", MULTI: "a\nb" },
        },
      ],
      volumes: [],
    };
    expect(parseYaml(toYaml(doc)).value).toEqual(doc);
  });
});

describe("validation", () => {
  /** @param {string} text */
  const errorOf = (text) => {
    try {
      loadSpec(text, "apidly.yaml");
    } catch (e) {
      return /** @type {Error} */ (e).message;
    }
    return "";
  };

  it("names the line, the path and a near key", () => {
    const msg = errorOf(`${BASIC}    dsk_gb: 10\n`);
    expect(msg).toContain(
      'apidly.yaml:7: servers[0].dsk_gb: is not a key this file understands; did you mean "disk_gb"?'
    );
    expect(msg).toContain("Nothing was changed.");
  });

  it("reports types, ranges, missing keys and patterns, all at once", () => {
    const msg = errorOf(`version: 2
stack: Demo
servers:
  - label: a
    plan: gpu-24
    disk_gb: 99999
    tags: [Bad Tag]
`);
    expect(msg).toContain("5 problems");
    expect(msg).toContain("apidly.yaml:7: servers[0].tags[0]: is not a tag");
    expect(msg).toContain("apidly.yaml:1: version: must be 1");
    expect(msg).toContain("apidly.yaml:2: stack: use 1 to 19 characters");
    expect(msg).toContain('apidly.yaml:4: servers[0]: "template" is missing');
    expect(msg).toContain(
      "apidly.yaml:6: servers[0].disk_gb: must be a whole number from 1 to 2000"
    );
  });

  it("wants plan or gpu, not both and not neither", () => {
    expect(
      errorOf("version: 1\nstack: d\nservers:\n  - label: a\n    template: t\n")
    ).toContain('give either "plan"');
    expect(
      errorOf(
        `${BASIC}    gpu:\n      min_memory_gb: 24\n      max_hourly_usd: 1\n`
      )
    ).toContain('give "plan" or "gpu", not both');
  });

  it("refuses a password or token written as a value, and makes secrets references", () => {
    expect(errorOf(`${BASIC}    env:\n      HF_TOKEN: hf_abc\n`)).toContain(
      "looks like a password or token. Never write its value in this file"
    );
    expect(errorOf(`${BASIC}    env:\n      X: "secret:HF"\n`)).toContain(
      "list it under secrets instead"
    );
    expect(
      errorOf(`${BASIC}    secrets:\n      HF_TOKEN: hf_abc123\n`)
    ).toContain("must be the NAME of a stored secret");
    const spec = loadSpec(
      `${BASIC}    env:\n      MODE: train\n      PORT: 8080\n    secrets:\n      HF_TOKEN: HF_TOKEN\n`,
      "f"
    );
    expect(spec.servers[0]?.env).toEqual({
      MODE: "train",
      PORT: "8080",
      HF_TOKEN: "secret:HF_TOKEN",
    });
    expect(spec.tag).toBe("apidly-stack:demo");
  });

  it("refuses duplicate labels and reads JSON too", () => {
    expect(
      errorOf(`${BASIC}  - label: train\n    template: t\n    plan: p\n`)
    ).toContain('the label "train" is used twice');
    const spec = loadSpec(
      JSON.stringify({
        version: 1,
        stack: "j",
        servers: [{ label: "x", template: "t", plan: "p" }],
      }),
      "a.json"
    );
    expect(spec.servers[0]?.label).toBe("x");
  });

  it("ships a schema whose every object refuses unknown keys", () => {
    const objects = [SCHEMA, ...Object.values(SCHEMA.$defs)].filter(
      (/** @type {any} */ s) => s.type === "object" && s.properties
    );
    for (const s of objects) {
      expect(s.additionalProperties).toBe(false);
    }
  });
});

describe("plan engine (pure)", () => {
  const spec = (/** @type {string} */ extra = "", head = BASIC) =>
    loadSpec(head + extra, "f");

  it("creates with the price the plan list quotes (compute plus disk)", () => {
    const p = computePlan(spec(), emptyState());
    expect(p.problems).toEqual([]);
    const [a] = p.actions;
    expect(a?.op).toBe("create");
    // 0.90 + 80 GB (template default) x 0.0001
    expect(a?.hourlyMicros).toBe(908_000n);
    expect(a?.call.body).toMatchObject({
      planId: "pln_1",
      templateId: "tpl_1",
      diskGb: 80,
      tags: ["apidly-stack:demo"],
    });
    expect(p.createMicros).toBe(908_000n);
  });

  it("chooses the cheapest in-stock plan within the price, and explains when none fits", () => {
    const g = { minMemoryGb: 40, maxHourlyUsd: 2, count: 1, model: null };
    const pick = choosePlan(emptyState().plans, g, TPL, null, "on_demand");
    expect("diskGb" in pick && pick.plan.id).toBe("pln_2");
    const cheap = choosePlan(
      emptyState().plans,
      { ...g, minMemoryGb: 20 },
      TPL,
      null,
      "on_demand"
    );
    expect(cheap.plan?.id).toBe("pln_1"); // the cheaper plan is out of stock
    const none = computePlan(
      spec(
        "",
        "version: 1\nstack: demo\nservers:\n  - label: a\n    template: pytorch\n    gpu:\n      min_memory_gb: 40\n      max_hourly_usd: 1\n"
      ),
      emptyState()
    );
    expect(none.problems[0]?.message).toContain(
      "the cheapest that fits is 1x Model B (gpu-48) at $1.508/h"
    );
  });

  it("leaves a matching server, changes tags and the automatic stop, and never recreates", () => {
    const st = emptyState();
    st.servers = [
      server({ tags: ["apidly-stack:demo", "old"], templateId: "tpl_other" }),
    ];
    st.automation = { ins_1: { maxRuntimeHours: null, idle: null } };
    const p = computePlan(
      spec("    tags: [team-a]\n    auto_stop:\n      after_hours: 4\n"),
      st
    );
    const [a] = p.actions;
    expect(a?.op).toBe("change");
    expect(a?.call).toEqual({
      id: "ins_1",
      tags: { addTags: ["team-a"], removeTags: ["old"] },
      automation: { maxRuntimeHours: 4 },
    });
    expect(a?.drift[0]).toContain("template is tpl_other");
    st.servers = [server()];
    expect(computePlan(spec(), st).actions[0]?.op).toBe("leave");
  });

  it("adopts a server with the label and no stack tag, but never one of another stack", () => {
    const st = emptyState();
    st.servers = [server({ tags: [] })];
    const p = computePlan(spec(), st);
    expect(p.actions[0]?.op).toBe("change");
    expect(p.actions[0]?.changes[0]).toContain("add the tag apidly-stack:demo");
    st.servers = [server({ tags: ["apidly-stack:other"] })];
    expect(computePlan(spec(), st).actions.map((a) => a.op)).toEqual([
      "create",
    ]);
  });

  it("does not ask again for a server whose request waits for review", () => {
    const st = emptyState();
    st.pending = [
      {
        id: "dep_1",
        label: "train",
        tags: ["apidly-stack:demo"],
        status: "pending_approval",
      },
    ];
    expect(computePlan(spec(), st).actions.map((a) => a.op)).toEqual(["leave"]);
  });

  it("marks for deletion only servers with this stack's tag that left the file, and runs them only with prune", () => {
    const st = emptyState();
    st.servers = [
      server(),
      server({ id: "ins_gone", label: "gone" }),
      server({ id: "ins_mine", label: "handmade", tags: [] }),
      server({
        id: "ins_other",
        label: "theirs",
        tags: ["apidly-stack:other"],
      }),
    ];
    const p = computePlan(spec(), st);
    const del = p.actions.filter((a) => a.op === "delete");
    expect(del.map((a) => a.id)).toEqual(["ins_gone"]);
    expect(runnable(p.actions, false).some((a) => a.op === "delete")).toBe(
      false
    );
    expect(runnable(p.actions, true).map((a) => a.id)).toEqual(["ins_gone"]);
  });

  it("checks secrets, SSH keys and volumes the file names", () => {
    const p = computePlan(
      spec(
        "    ssh_keys: [laptop]\n    secrets:\n      T: MISSING\n    volume:\n      name: data\n      mount_path: /data\n"
      ),
      emptyState()
    );
    expect(p.problems.map((x) => x.message).join("\n")).toMatch(
      /no stored secret named MISSING[\s\S]*no SSH key named "laptop"[\s\S]*no volume named "data"/
    );
  });

  it("counts endpoints at their most workers against the ceiling, at their least in the price", () => {
    const p = computePlan(
      spec(
        "endpoints:\n  - name: llm\n    plan: gpu-24\n    template: pytorch\n    min_workers: 0\n    max_workers: 3\n",
        "version: 1\nstack: demo\n"
      ),
      emptyState()
    );
    expect(p.createMicros).toBe(0n);
    expect(p.ceilingMicros).toBe(3n * 908_000n);
  });
});

/** A small in-memory account behind the public API. */
function fakeApi(/** @type {Partial<Record<string, any>>} */ init = {}) {
  /** @type {any} */
  const db = {
    servers: [],
    deployments: [],
    keys: [],
    volumes: [],
    endpoints: [],
    automation: {},
    ...init,
  };
  /** @type {{ method: string, path: string, body: any, idem: string | null, query: Record<string, string> }[]} */
  const calls = [];
  let n = 0;
  /** @param {any} body @param {number} [status] */
  const res = (body, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const fetch = /** @type {typeof globalThis.fetch} */ (
    /** @type {unknown} */ (
      async (/** @type {any} */ url, /** @type {any} */ i) => {
        const u = new URL(String(url));
        const path = u.pathname.replace("/api/v1", "");
        const method = i?.method ?? "GET";
        const body = i?.body ? JSON.parse(i.body) : undefined;
        calls.push({
          method,
          path,
          body,
          idem: i?.headers?.["idempotency-key"] ?? null,
          query: Object.fromEntries(u.searchParams),
        });
        const sid = /^\/servers\/([^/]+)/.exec(path)?.[1];
        if (db.endpointsOff && path.startsWith("/endpoints")) {
          return res(
            {
              error: {
                code: "feature_unavailable",
                message:
                  "Serverless endpoints are switched off for this platform.",
              },
            },
            404
          );
        }
        if (method === "GET" && path === "/servers") {
          return res({ servers: db.servers, nextCursor: null });
        }
        if (method === "GET" && path === "/plans") {
          return res({ plans: [PLAN, PLAN_BIG], nextCursor: null });
        }
        if (method === "GET" && path === "/templates") {
          return res({ templates: [TPL], nextCursor: null });
        }
        if (method === "GET" && path === "/ssh-keys") {
          return res({ keys: db.keys, nextCursor: null });
        }
        if (method === "GET" && path === "/deployments") {
          return res({
            deployments: db.deployments.filter(
              (/** @type {any} */ d) =>
                d.status === u.searchParams.get("status")
            ),
            nextCursor: null,
          });
        }
        if (method === "GET" && path === "/secrets") {
          return res({
            secrets: [
              {
                name: "HF_TOKEN",
                last4: "abcd",
                updatedAt: "2026-11-01T00:00:00Z",
              },
            ],
          });
        }
        if (method === "GET" && path === "/volumes") {
          return res({ volumes: db.volumes, nextCursor: null });
        }
        if (method === "GET" && path === "/volumes/options") {
          return res({
            offer: {
              planId: "pln_1",
              region: "eu",
              hourlyMicros: "20000",
              hourlyUsd: "0.020000",
            },
          });
        }
        if (method === "GET" && path === "/endpoints") {
          return res({ endpoints: db.endpoints });
        }
        if (method === "GET" && sid && path.endsWith("/automation")) {
          return res({
            rules: db.automation[sid] ?? { maxRuntimeHours: null, idle: null },
            nextStopAt: null,
            nextStartAt: null,
          });
        }
        if (method === "GET" && sid) {
          const s = db.servers.find((/** @type {any} */ x) => x.id === sid);
          return s
            ? res({ server: s })
            : res(
                { error: { code: "not_found", message: "No such server." } },
                404
              );
        }
        if (method === "POST" && path === "/ssh-keys") {
          const key = {
            id: `ssh_${++n}`,
            name: body.name,
            fingerprint: "SHA256:x",
          };
          db.keys.push(key);
          return res({ key }, 201);
        }
        if (method === "POST" && path === "/volumes") {
          const volume = {
            id: `vol_${++n}`,
            name: body.name,
            sizeGb: body.sizeGb,
            planId: body.planId,
            status: "ready",
            hourlyPriceUsd: "0.020000",
          };
          db.volumes.push(volume);
          return res({ volume }, 201);
        }
        if (method === "POST" && path === "/servers") {
          const s = server({
            id: `ins_${++n}`,
            label: body.label,
            tags: body.tags,
            diskGb: body.diskGb,
            planId: body.planId,
          });
          db.servers.push(s);
          return res(
            { deployment: { id: `dep_${n}`, status: "active" }, server: s },
            201
          );
        }
        if (method === "PATCH" && sid) {
          const s = db.servers.find((/** @type {any} */ x) => x.id === sid);
          s.tags = [
            ...s.tags.filter(
              (/** @type {string} */ t) => !(body.removeTags ?? []).includes(t)
            ),
            ...(body.addTags ?? []),
          ];
          return res({ server: s });
        }
        if (method === "PUT" && sid && path.endsWith("/automation")) {
          db.automation[sid] = {
            maxRuntimeHours: null,
            idle: null,
            ...db.automation[sid],
            ...body,
          };
          return res({ rules: db.automation[sid] });
        }
        if (method === "DELETE" && sid) {
          db.servers = db.servers.filter(
            (/** @type {any} */ x) => x.id !== sid
          );
          return res({ ok: true });
        }
        if (method === "POST" && path === "/endpoints") {
          const endpoint = {
            id: `ep_${++n}`,
            ...body,
            status: "active",
            envKeys: Object.keys(body.env ?? {}),
          };
          db.endpoints.push(endpoint);
          return res({ endpoint }, 201);
        }
        return res(
          {
            error: { code: "not_found", message: `no route ${method} ${path}` },
          },
          404
        );
      }
    )
  );
  return { db, calls, fetch };
}

/** @param {string[]} argv @param {ReturnType<typeof fakeApi>} f @param {string} [stdin] */
async function cli(argv, f, stdin = "") {
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const dir = await mkdtemp(join(tmpdir(), "apidly-iac-"));
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    fetch: f.fetch,
    readStdin: async () => stdin,
    sleep: async () => {},
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

const writes = (/** @type {ReturnType<typeof fakeApi>} */ f) =>
  f.calls.filter((c) => c.method !== "GET");

describe("apidly plan / apply", () => {
  const FULL = `version: 1
stack: demo
ssh_keys:
  - name: laptop
volumes:
  - name: data
    size_gb: 100
    plan: gpu-24
servers:
  - label: train
    template: pytorch
    plan: gpu-24
    ssh_keys: [laptop]
    secrets:
      HF_TOKEN: HF_TOKEN
    volume:
      name: data
      mount_path: /data
    auto_stop:
      after_hours: 2
`;

  it("plan prints the diff and the quoted price, and writes nothing", async () => {
    const f = fakeApi({ keys: [{ id: "ssh_k", name: "laptop" }] });
    const r = await cli(["plan", "-f", "-"], f, FULL);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("+ create");
    expect(r.out).toContain("$0.02/h");
    expect(r.out).toContain("Price of what would be created: $0.928 per hour");
    expect(r.out).toContain("Plan: 2 to create, 0 to change, 1 to leave");
    expect(writes(f)).toEqual([]);
  });

  it("apply needs --yes without a terminal, then creates with Idempotency-Key and is idempotent", async () => {
    const f = fakeApi({ keys: [{ id: "ssh_k", name: "laptop" }] });
    const refused = await cli(["apply", "-f", "-"], f, FULL);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("Pass --yes");
    expect(writes(f)).toEqual([]);

    const r = await cli(["apply", "-f", "-", "--yes"], f, FULL);
    expect(r.err).toContain("[2/2] server train: created");
    expect(r.code).toBe(0);
    const posts = writes(f);
    expect(posts.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /volumes",
      "POST /servers",
    ]);
    for (const c of posts) {
      expect(c.idem).toMatch(/^apidly-apply-[0-9a-f-]{36}-\d+$/);
    }
    expect(posts[1]?.body).toMatchObject({
      label: "train",
      sshKeyIds: ["ssh_k"],
      volumeId: "vol_1",
      volumeMountPath: "/data",
      env: { HF_TOKEN: "secret:HF_TOKEN" },
      automation: { maxRuntimeHours: 2 },
      tags: ["apidly-stack:demo"],
    });
    expect(posts[0]?.body.shownHourlyMicros).toBe("20000");

    f.db.automation[f.db.servers[0].id] = { maxRuntimeHours: 2, idle: null };
    const again = await cli(["apply", "-f", "-", "--yes"], f, FULL);
    expect(again.out).toContain("Nothing to do");
    expect(writes(f)).toHaveLength(2);
  });

  it("plan --detailed-exitcode exits 3 with changes and 0 without, and --json says hasChanges", async () => {
    const f = fakeApi({ keys: [{ id: "ssh_k", name: "laptop" }] });
    const plain = await cli(["plan", "-f", "-"], f, FULL);
    expect(plain.code).toBe(0);
    const r = await cli(["plan", "-f", "-", "--detailed-exitcode"], f, FULL);
    expect(r.code).toBe(3);
    expect(r.err).toBe("");
    expect(r.out).toContain("Plan: 2 to create");
    const j = await cli(
      ["plan", "-f", "-", "--detailed-exitcode", "--json"],
      f,
      FULL
    );
    expect(j.code).toBe(3);
    expect(j.err).toBe("");
    expect(JSON.parse(j.out)).toMatchObject({
      stack: "demo",
      hasChanges: true,
    });
    await cli(["apply", "-f", "-", "--yes"], f, FULL);
    f.db.automation[f.db.servers[0].id] = { maxRuntimeHours: 2, idle: null };
    const same = await cli(
      ["plan", "-f", "-", "--detailed-exitcode", "--json"],
      f,
      FULL
    );
    expect(same.code).toBe(0);
    expect(JSON.parse(same.out).hasChanges).toBe(false);
    // A failure stays 1, a typing mistake 2: neither can be read as "has changes".
    const bad = await cli(
      ["plan", "-f", "-", "--detailed-exitcode"],
      fakeApi(),
      BASIC.replace("gpu-24", "nope")
    );
    expect(bad.code).toBe(1);
    const typo = await cli(["plan", "--detailed-exit-code"], f);
    expect(typo.code).toBe(2);
  });

  it("plan --detailed-exitcode counts a stack server left out of the file only with --prune", async () => {
    const f = fakeApi({
      servers: [server(), server({ id: "ins_gone", label: "gone" })],
    });
    const r = await cli(["plan", "-f", "-", "--detailed-exitcode"], f, BASIC);
    expect(r.out).toContain("would delete");
    expect(r.code).toBe(0);
    const pruned = await cli(
      ["plan", "-f", "-", "--detailed-exitcode", "--prune"],
      f,
      BASIC
    );
    expect(pruned.code).toBe(3);
  });

  it("never asks in a CI job, even on a terminal, so apply there needs --yes", () => {
    expect(canAsk(true, {})).toBe(true);
    expect(canAsk(false, {})).toBe(false);
    expect(canAsk(true, { CI: "true" })).toBe(false);
    expect(canAsk(true, { CI: "1" })).toBe(false);
    expect(canAsk(true, { CI: "false" })).toBe(true);
    expect(canAsk(true, { CI: "" })).toBe(true);
  });

  it("refuses an apply over --max-hourly-usd and sends nothing", async () => {
    const f = fakeApi({ keys: [{ id: "ssh_k", name: "laptop" }] });
    const r = await cli(
      ["apply", "-f", "-", "--yes", "--max-hourly-usd", "0.50"],
      f,
      FULL
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain(
      "would add $0.928 per hour, over --max-hourly-usd $0.50. Nothing was changed."
    );
    expect(writes(f)).toEqual([]);
    const ok = await cli(
      ["apply", "-f", "-", "--yes", "--max-hourly-usd", "1"],
      f,
      FULL
    );
    expect(ok.code).toBe(0);
  });

  it("never deletes without --prune, and with it only servers that still carry the stack tag", async () => {
    const f = fakeApi({
      servers: [
        server(),
        server({ id: "ins_gone", label: "gone" }),
        server({ id: "ins_hand", label: "hand", tags: [] }),
      ],
    });
    const keep = await cli(["apply", "-f", "-", "--yes"], f, BASIC);
    expect(keep.out).toContain("would delete");
    expect(keep.out).toContain("Nothing to do");
    expect(writes(f)).toEqual([]);

    const r = await cli(["apply", "-f", "-", "--yes", "--prune"], f, BASIC);
    expect(r.code).toBe(0);
    expect(writes(f).map((c) => `${c.method} ${c.path}`)).toEqual([
      "DELETE /servers/ins_gone",
    ]);
    expect(f.db.servers.map((/** @type {any} */ s) => s.id)).toEqual([
      "ins_1",
      "ins_hand",
    ]);
  });

  it("skips a delete when the server lost the stack tag after the plan", async () => {
    const f = fakeApi({
      servers: [server(), server({ id: "ins_gone", label: "gone" })],
    });
    const realFetch = f.fetch;
    f.fetch = /** @type {any} */ (
      async (/** @type {any} */ url, /** @type {any} */ i) => {
        if (
          String(url).endsWith("/servers/ins_gone") &&
          (i?.method ?? "GET") === "GET"
        ) {
          f.db.servers[1].tags = [];
        }
        return realFetch(url, i);
      }
    );
    const r = await cli(["apply", "-f", "-", "--yes", "--prune"], f, BASIC);
    expect(r.err).toContain("skipped: it no longer carries this stack's tag");
    expect(writes(f)).toEqual([]);
  });

  it("passes feature_unavailable through with a clear sentence", async () => {
    const f = fakeApi({ endpointsOff: true });
    const r = await cli(
      ["plan", "-f", "-", "--json"],
      f,
      "version: 1\nstack: demo\nendpoints:\n  - name: llm\n    plan: gpu-24\n    template: pytorch\n"
    );
    expect(r.code).toBe(1);
    const e = JSON.parse(r.err).error;
    expect(e.code).toBe("feature_unavailable");
    expect(e.message).toContain(
      "Serverless endpoints are not available on this account yet."
    );
  });

  it("stops with the line of the problem when the account lacks what the file names", async () => {
    const f = fakeApi();
    const r = await cli(
      ["plan", "-f", "-"],
      f,
      `${BASIC.replace("gpu-24", "nope")}`
    );
    expect(r.code).toBe(1);
    expect(r.err).toContain('stdin:6: servers[0].plan: no plan "nope"');
  });

  it("export writes a file that plan reads back as all leave", async () => {
    const f = fakeApi({
      servers: [server({ tags: ["team-a"] })],
      keys: [{ id: "ssh_k", name: "laptop" }],
    });
    const ex = await cli(["export", "--stack", "demo"], f);
    expect(ex.code).toBe(0);
    expect(ex.out).toContain("# yaml-language-server: $schema=");
    const plan = await cli(["plan", "-f", "-"], f, ex.out);
    expect(plan.err).toBe("");
    // The server had no stack tag: plan offers to take it in, nothing is created.
    expect(plan.out).toContain("Plan: 0 to create, 1 to change, 1 to leave");
    await cli(["apply", "-f", "-", "--yes"], f, ex.out);
    const again = await cli(
      ["plan", "-f", "-"],
      f,
      (await cli(["export", "--stack", "demo"], f)).out
    );
    expect(again.out).toContain("Plan: 0 to create, 0 to change, 2 to leave");
  });
});

describe("published schema", () => {
  it("is the same file on the site as in the package", async () => {
    const { readFileSync } = await import("node:fs");
    const pkg = readFileSync(
      new URL("../schema/apidly.schema.json", import.meta.url),
      "utf8"
    );
    const site = readFileSync(
      new URL(
        "../../../apps/web/public/schemas/apidly.schema.json",
        import.meta.url
      ),
      "utf8"
    );
    expect(site).toBe(pkg);
    expect(JSON.parse(pkg).$id).toBe(
      "https://apidly.com/schemas/apidly.schema.json"
    );
  });
});
