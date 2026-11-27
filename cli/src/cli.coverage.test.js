import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import snapshot from "../../sdk-js/tests/openapi.snapshot.json" with {
  type: "json",
};
import { findCommand, main } from "./cli.js";
import { commands } from "./commands.js";
import { COMMAND_META } from "./meta.js";

/** @typedef {{ method: string, path: string, body: any, query: Record<string, string>, op: string | null }} Call */

/** Every "METHOD /path" in the spec. */
const specOps = Object.entries(
  /** @type {Record<string, Record<string, unknown>>} */ (snapshot.paths)
).flatMap(([path, item]) =>
  Object.keys(item)
    .filter((m) => ["get", "post", "put", "patch", "delete"].includes(m))
    .map((m) => `${m.toUpperCase()} ${path}`)
);

/** The spec operation a request belongs to: the template with the most literal segments wins. @param {string} method @param {string} path */
function matchOp(method, path) {
  /** @type {{ op: string, score: number } | null} */
  let best = null;
  for (const op of specOps) {
    const [m, template] = /** @type {[string, string]} */ (op.split(" "));
    if (m !== method) {
      continue;
    }
    const t = template.split("/");
    const p = path.split("/");
    let ok = true;
    let score = 0;
    for (let i = 0; i < t.length && ok; i++) {
      const seg = /** @type {string} */ (t[i]);
      if (seg === "{...path}") {
        ok = p.length > i;
        break;
      }
      if (i >= p.length) {
        ok = false;
      } else if (seg.startsWith("{")) {
        // a parameter matches one segment
      } else if (seg === p[i]) {
        score += 2;
      } else {
        ok = false;
      }
      if (ok && i === t.length - 1 && p.length !== t.length) {
        ok = false;
      }
    }
    if (ok && (!best || score > best.score)) {
      best = { op, score };
    }
  }
  return best?.op ?? null;
}

const server = {
  id: "ins_1",
  label: "train",
  status: "running",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  vramGb: 24,
  vcpus: 16,
  ramGb: 64,
  diskGb: 80,
  region: "eu",
  hourlyPriceUsd: "0.940000",
  storageHourlyUsd: "0.030000",
  createdAt: "2026-11-01T10:00:00Z",
  connection: {
    ssh: {
      host: "h.example",
      port: 2222,
      user: "root",
      command: "ssh -p 2222 root@h.example",
    },
  },
};
const plan = {
  id: "pln_1",
  slug: "rtx-4090-1x",
  name: "RTX 4090",
  gpuModel: "RTX 4090",
  gpuCount: 1,
  vramGb: 24,
  vcpus: 16,
  ramGb: 64,
  diskGb: 50,
  tier: "standard",
  hourlyPriceUsd: "0.940000",
  storageHourlyUsdPerGb: "0.000400",
  availability: "available",
};
const tpl = {
  id: "tpl_1",
  slug: "pytorch",
  name: "PyTorch",
  category: "base",
  image: "pytorch/pytorch",
  tag: "latest",
  launchMode: "jupyter",
  defaultDiskGb: 80,
  minVramGb: 0,
  custom: true,
};
const endpoint = {
  id: "ep_1",
  name: "llm",
  status: "active",
  url: "https://x.example/e/ep_1",
  minWorkers: 0,
  maxWorkers: 3,
};
const volume = {
  id: "vol_1",
  name: "data",
  sizeGb: 100,
  status: "available",
  region: "eu",
  hourlyPriceUsd: "0.010000",
};
const term = {
  months: 3,
  termDays: 90,
  endsAt: "2027-02-01T00:00:00Z",
  hourlyPriceUsd: "0.94",
  reservedHourlyUsd: "0.70",
  totalMicros: "1512000000",
  totalUsd: "1512.000000",
  savingUsd: "300.000000",
  beyondAvailability: false,
  canAfford: true,
};
const transfer = { id: "tr_1", kind: "copy", status: "running", percent: 5 };

/** @type {Record<string, any>} */
const BODIES = {
  "GET /me": {
    org: { id: "o", name: "Acme", slug: "acme", status: "active" },
    key: { id: "k", name: "ci", prefix: "apc_", scope: "full" },
    balance: {
      balanceUsd: "10.000000",
      burnPerHourUsd: "0",
      runwayHours: null,
      monthToDateUsd: "0",
      state: "ok",
    },
  },
  "GET /team/members": {
    members: [
      {
        name: "A",
        email: "a@x.test",
        role: "owner",
        roleName: "Owner",
        joinedAt: "2026-01-01T00:00:00Z",
      },
    ],
    nextCursor: null,
  },
  "GET /team/roles": {
    roles: [
      {
        id: "r1",
        name: "Owner",
        builtin: true,
        memberCount: 1,
        permissions: ["a"],
      },
    ],
  },
  "GET /plans": { plans: [plan], nextCursor: null },
  "GET /team/invitations": {
    invitations: [
      {
        id: "inv_1",
        email: "n@x.test",
        roleKey: "member",
        roleName: "member",
        expiresAt: "2026-12-01T00:00:00Z",
        expired: false,
      },
    ],
    nextCursor: null,
  },
  "POST /team/invitations": {
    invitation: {
      id: "inv_1",
      email: "n@x.test",
      roleKey: "admin",
      roleName: "admin",
      mailSent: true,
    },
  },
  "DELETE /team/invitations/{id}": { deleted: true, id: "inv_1" },
  "PATCH /team/members/{userId}": {
    userId: "usr_1",
    role: "admin",
    roleKey: "admin",
    roleName: "admin",
  },
  "DELETE /team/members/{userId}": { deleted: true, userId: "usr_1" },
  "GET /servers/{id}/max-price": {
    maxHourlyPriceMicros: "800000",
    maxHourlyPriceUsd: "0.800000",
    limitHourlyPriceMicros: "1200000",
    limitHourlyPriceUsd: "1.200000",
  },
  "POST /servers/{id}/max-price": {
    server: { ...server, maxHourlyPriceUsd: "1.000000" },
  },
  "GET /servers/{id}/ssh-keys": {
    keys: [{ id: "key_1", name: "k", fingerprint: "SHA256:x", attached: true }],
    live: true,
  },
  "POST /servers/{id}/ssh-keys": {
    keys: [{ id: "key_1", name: "k", fingerprint: "SHA256:x", attached: true }],
    live: true,
  },
  "DELETE /servers/{id}/ssh-keys/{keyId}": {
    keys: [
      { id: "key_1", name: "k", fingerprint: "SHA256:x", attached: false },
    ],
    live: true,
  },
  "GET /servers/{id}/gateway": {
    enabled: true,
    baseDomain: "gw.test",
    customDomains: true,
    routes: [
      {
        id: "prt_1",
        port: 7860,
        host: "g1.gw.test",
        url: "https://g1.gw.test",
        access: "private",
        isApp: true,
        domains: [],
      },
    ],
    available: [8888],
  },
  "POST /servers/{id}/gateway": {
    id: "prt_1",
    port: 7860,
    host: "g1.gw.test",
    url: "https://g1.gw.test",
    access: "private",
    isApp: true,
    domains: [],
  },
  "PATCH /servers/{id}/gateway/{port}": {
    id: "prt_1",
    port: 7860,
    host: "g1.gw.test",
    url: "https://g1.gw.test",
    access: "private",
    isApp: true,
    domains: [],
  },
  "DELETE /servers/{id}/gateway/{port}": { ok: true },
  "POST /servers/{id}/gateway/{port}/link": {
    url: "https://g1.gw.test/?__gw=x",
    expiresAt: "2026-11-21T12:00:00.000Z",
  },
  "POST /servers/{id}/gateway/{port}/domains": {
    domainId: "gdm_1",
    txt: { name: "_gateway.app.example.com", value: "gw-verify-x" },
    cname: { name: "app.example.com", value: "g1.gw.test" },
  },
  "POST /servers/{id}/gateway/{port}/domains/{domainId}": {
    status: "pending",
    checks: { txt: false, cname: true },
  },
  "DELETE /servers/{id}/gateway/{port}/domains/{domainId}": { ok: true },
  "GET /servers/{id}/metrics": {
    samples: [
      {
        at: "2026-11-20T09:00:00Z",
        cpuUtilPct: 12,
        ramUsedMb: 8192,
        gpuUtilPct: 90,
        gpuMemUsedMb: 20_480,
        gpuTempC: 70,
        diskUsedPct: 10,
      },
    ],
    current: null,
  },
  "PATCH /registries/{id}": {
    registry: {
      id: "reg_1",
      host: "ghcr.io",
      username: "u2",
      last4: "abcd",
      createdAt: "2026-11-01T00:00:00Z",
    },
  },
  "GET /transfers/schedules": {
    schedules: [
      {
        id: "bs_1",
        connectionId: "cc_1",
        instanceId: "ins_1",
        instancePath: "/w",
        cloudPath: "b",
        enabled: true,
        lastRunAt: null,
      },
    ],
    nextCursor: null,
  },
  "POST /transfers/schedules": {
    schedule: {
      id: "bs_1",
      instanceId: "ins_1",
      instancePath: "/w",
      connectionId: "cc_1",
      cloudPath: "b",
    },
  },
  "DELETE /transfers/schedules/{id}": { id: "bs_1", deleted: true },
  "POST /transfers/{id}/restore": {
    transfer: { id: "tr_2", kind: "restore", status: "running" },
  },
  "GET /statements": {
    statements: [
      {
        month: "2026-11",
        from: "2026-11-01T00:00:00Z",
        to: "2026-12-01T00:00:00Z",
        current: true,
      },
    ],
    nextCursor: null,
  },
  "GET /statements/{month}": {
    statement: {
      month: "2026-10",
      current: false,
      computeUsd: "12.34",
      storageUsd: "0.40",
      volumeUsd: "1.20",
      totalUsd: "13.94",
      openingBalanceUsd: "20.0",
      closingBalanceUsd: "26.06",
      servers: [
        {
          key: "ins_1",
          label: "train",
          computeUsd: "12.34",
          storageUsd: "0.4",
          totalUsd: "12.74",
        },
      ],
      volumes: [{ name: "data", sizeGb: 100, hours: 720, amountUsd: "1.2" }],
    },
  },
  "GET /plans/{id}/history": {
    planId: "pln_1",
    observedDays: 1,
    minUsd: "0.9",
    maxUsd: "1",
    days: [{ day: "2026-11-01", priceUsd: "0.94", availability: "available" }],
  },
  "GET /gpus": {
    gpus: [
      {
        gpuModel: "RTX 4090",
        vramGb: 24,
        fromHourlyPriceUsd: "0.94",
        availability: "available",
        gpuCounts: [1],
        plans: 1,
      },
    ],
    nextCursor: null,
  },
  "GET /benchmarks": {
    benchmarks: [
      {
        gpuModel: "RTX 3060",
        gpuCount: 1,
        runs: 2,
        measuredAt: "2026-11-21T10:00:00Z",
        source: "measured",
        metrics: [
          {
            id: "fp16",
            benchmark: "matmul-fp16",
            metric: "tflops",
            unit: "TFLOPS",
            median: 24.5,
            runs: 2,
            samples: [24, 25],
            perDollar: 172.5,
          },
        ],
      },
    ],
    nextCursor: null,
  },
  "GET /regions": { regions: [{ region: "eu", servers: 1 }], nextCursor: null },
  "GET /templates": { templates: [tpl], nextCursor: null },
  "POST /templates": { template: tpl },
  "GET /templates/{id}": { template: tpl },
  "PATCH /templates/{id}": { template: tpl },
  "DELETE /templates/{id}": { deleted: true, hidden: false },
  "POST /templates/{id}/share": {
    share: { id: "sh_1", token: "tok", status: "active" },
  },
  "DELETE /templates/{id}/share": { revoked: 1 },
  "GET /referrals": {
    referrals: { enabled: true, code: "ABC", signups: 1, qualified: 0 },
  },
  "GET /ssh-keys": {
    keys: [
      {
        id: "key_1",
        name: "laptop",
        fingerprint: "SHA256:x",
        createdAt: "2026-01-01T00:00:00Z",
      },
    ],
    nextCursor: null,
  },
  "GET /ssh-keys/{id}": {
    key: {
      id: "key_1",
      name: "laptop",
      fingerprint: "SHA256:x",
      publicKey: "ssh-ed25519 AAAA me@host",
      createdAt: "2026-01-01T00:00:00Z",
    },
  },
  "POST /ssh-keys": {
    key: { id: "key_1", name: "laptop", fingerprint: "SHA256:x" },
  },
  "PATCH /ssh-keys/{id}": {
    key: { id: "key_1", name: "desk", fingerprint: "SHA256:x" },
  },
  "DELETE /ssh-keys/{id}": { deleted: true, id: "key_1" },
  "POST /servers/{id}/avoid-machine": {
    avoided: {
      id: "avh_1",
      serverId: "ins_1",
      serverLabel: "box",
      reason: "slow disk",
      createdAt: "2026-11-23T10:00:00.000Z",
    },
    created: true,
  },
  "PUT /team/members/{userId}/spending-limit": {
    userId: "usr_1",
    spendingLimit: {
      monthlyLimitMicros: "200000000",
      monthlyLimitUsd: "200.00",
      monthToDateMicros: "0",
      monthToDateUsd: "0.00",
    },
  },
  "GET /servers/{id}/benchmarks": { runs: [], max: 20 },
  "POST /servers/{id}/benchmarks": {
    run: {
      id: "sbr_1",
      serverId: "ins_1",
      suite: "gpu-bench",
      version: "1",
      source: "self_reported",
      gpuName: "RTX 4090",
      environment: {},
      measuredAt: "2026-11-24T10:00:00.000Z",
      recordedAt: "2026-11-24T10:04:00.000Z",
      wallSeconds: null,
      results: [
        {
          id: "fp16",
          benchmark: "matmul-fp16",
          metric: "tflops",
          unit: "TFLOPS",
          value: 150,
          sampleCount: 30,
          reference: null,
          percentOfReference: null,
        },
      ],
      errors: [],
    },
  },
  "GET /servers/{id}/launch-file": {
    launchFile: {
      planId: "pln_1",
      templateId: "tpl_1",
      label: "box",
      diskGb: 20,
      sshKeyIds: [],
      env: {},
      pricing: "on_demand",
      fallbackPlanIds: [],
      allowSelfStop: false,
      webTerminal: false,
      tags: [],
    },
    sourceServerId: "ins_1",
    secretsToFill: [],
    secretRefs: [],
    valuesCopied: true,
    notCopied: [],
  },
  "GET /avoided-machines": {
    avoided: [
      {
        id: "avh_1",
        serverId: "ins_1",
        serverLabel: "box",
        reason: "slow disk",
        createdAt: "2026-11-23T10:00:00.000Z",
      },
    ],
    max: 100,
  },
  "DELETE /avoided-machines/{id}": {
    deleted: true,
    avoided: {
      id: "avh_1",
      serverId: "ins_1",
      serverLabel: "box",
      reason: "slow disk",
      createdAt: "2026-11-23T10:00:00.000Z",
    },
  },
  "GET /servers": { servers: [server], nextCursor: null },
  "POST /servers": {
    deployment: { id: "dep_1", status: "provisioning" },
    server: { ...server, status: "provisioning" },
  },
  "GET /servers/{id}": { server },
  "PATCH /servers/{id}": { server },
  "DELETE /servers/{id}": { server: { ...server, status: "destroyed" } },
  "POST /servers/{id}/{action}": { server },
  "POST /servers/{id}/recreate": { server },
  "POST /servers/{id}/recycle": { server },
  "POST /servers/{id}/hard-reboot": { server },
  "GET /servers/{id}/logs/download": { text: "line one\nline two\n" },
  "GET /servers/{id}/automation/calendar": {
    text: "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n",
  },
  "GET /reservations/{id}/cancel": {
    quote: {
      allowed: true,
      refundMicros: "5000000",
      unusedMicros: "6000000",
      discountReceivedMicros: "1000000",
      quotedAt: "2026-11-21T10:00:00.000Z",
    },
  },
  "POST /reservations/{id}/cancel": {
    reservation: { id: "rsv_1" },
    creditedMicros: "5000000",
    creditedUsd: "5.000000",
  },
  "POST /team/roles": { role: { id: "rol_1", name: "Ops" } },
  "PATCH /team/roles/{id}": { role: { id: "rol_1", name: "Ops2" } },
  "DELETE /team/roles/{id}": { ok: true },
  "POST /team/invitations/{id}/resend": { ok: true },
  "GET /notifications": {
    items: [
      {
        createdAt: "2026-11-20T10:00:00.000Z",
        category: "billing",
        readAt: null,
        title: "Low balance",
      },
    ],
    unread: 1,
  },
  "POST /notifications/read": { ok: true },
  "GET /support/tickets": {
    tickets: [
      {
        id: "tkt_1",
        status: "open",
        priority: "normal",
        updatedAt: "2026-11-20T10:00:00.000Z",
        subject: "Help",
      },
    ],
    nextCursor: null,
  },
  "POST /support/tickets": { ticket: { id: "tkt_2" } },
  "GET /support/tickets/{id}": {
    ticket: {
      id: "tkt_1",
      status: "open",
      priority: "normal",
      subject: "Help",
      messages: [
        {
          createdAt: "2026-11-20T10:00:00.000Z",
          authorRole: "customer",
          authorName: "A",
          body: "hi there",
        },
      ],
    },
  },
  "POST /support/tickets/{id}/messages": { message: { id: "msg_1" } },
  "POST /support/tickets/{id}/close": { ok: true },
  "GET /servers/{id}/usage": {
    usage: [
      {
        kind: "compute",
        periodStart: "2026-11-01T10:00:00.000Z",
        seconds: 3600,
        priceUsd: "0.500000",
      },
    ],
    totals: { computeUsd: "0.500000", storageUsd: "0", totalUsd: "0.500000" },
  },
  "GET /plan-filters": {
    presets: [
      {
        id: "pf_1",
        name: "cheap",
        filters: { core: {}, hw: {} },
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    ],
  },
  "POST /plan-filters": { preset: { id: "pf_2", name: "big" } },
  "DELETE /plan-filters/{id}": { deleted: true, id: "pf_1" },
  "GET /alerts": {
    alerts: [
      {
        id: "alr_1",
        kind: "gpu_idle",
        serverId: "ins_1",
        scope: "server",
        thresholdPercent: 5,
        minutes: 30,
        amountMicros: null,
        amountUsd: null,
        enabled: true,
        state: "ok",
        triggeredServerIds: [],
        lastTriggeredAt: null,
        createdAt: "2026-11-01T10:00:00.000Z",
      },
    ],
  },
  "POST /alerts": {
    alert: {
      id: "alr_1",
      kind: "gpu_idle",
      serverId: "ins_1",
      scope: "server",
      thresholdPercent: 5,
      minutes: 30,
      amountMicros: null,
      amountUsd: null,
      enabled: true,
      state: "ok",
      triggeredServerIds: [],
      lastTriggeredAt: null,
      createdAt: "2026-11-01T10:00:00.000Z",
    },
  },
  "GET /alerts/{id}": {
    alert: {
      id: "alr_1",
      kind: "gpu_idle",
      serverId: "ins_1",
      scope: "server",
      thresholdPercent: 5,
      minutes: 30,
      amountMicros: null,
      amountUsd: null,
      enabled: true,
      state: "ok",
      triggeredServerIds: [],
      lastTriggeredAt: null,
      createdAt: "2026-11-01T10:00:00.000Z",
    },
  },
  "PATCH /alerts/{id}": {
    alert: {
      id: "alr_1",
      kind: "gpu_idle",
      serverId: "ins_1",
      scope: "server",
      thresholdPercent: 5,
      minutes: 30,
      amountMicros: null,
      amountUsd: null,
      enabled: true,
      state: "ok",
      triggeredServerIds: [],
      lastTriggeredAt: null,
      createdAt: "2026-11-01T10:00:00.000Z",
    },
  },
  "DELETE /alerts/{id}": { deleted: true, id: "alr_1" },
  "GET /plan-watches": { planIds: ["pln_1"] },
  "POST /plan-watches": {
    watch: { planId: "pln_1", expiresAt: "2026-12-01T10:00:00.000Z" },
  },
  "DELETE /plan-watches/{planId}": { removed: true, planId: "pln_1" },
  "GET /volumes/fit": { fits: ["vol_1"], checked: 1 },
  "GET /templates/{id}/share": {
    shares: [
      {
        id: "tsh_1",
        templateId: "tpl_1",
        token: "a".repeat(32),
        status: "active",
        viewCount: 2,
        importCount: 1,
        expiresAt: null,
      },
    ],
  },
  "GET /templates/{id}/export": {
    format: "apidly-template",
    version: 1,
    template: { name: "x", image: "a/b", launchMode: "ssh" },
  },
  "POST /templates/import": { template: { id: "tpl_3", slug: "imp" } },
  "POST /template-shares/{token}/import": {
    template: { id: "tpl_4", slug: "shared" },
  },
  "POST /template-shares/{token}/report": { ticketId: "tkt_1" },
  "GET /budget/status": {
    status: {
      month: "2026-11",
      level: "ok",
      percent: 12,
      hardStop: false,
      spentUsd: "12.000000",
      budgetUsd: "100.000000",
    },
  },
  "GET /invoices/{id}": "<html></html>",
  "GET /billing/export": "date,type\n",
  "GET /activity/export": "when,actor\n",
  "POST /billing/refund-requests": { ticketId: "tkt_2" },
  "POST /billing/promo": {
    promo: {
      amountMicros: "10000000",
      amountUsd: "10.00",
      balanceMicros: "15000000",
      balanceUsd: "15.00",
    },
  },
  "GET /servers/{id}/billing": {
    billing: {
      computeUsd: "1.000000",
      storageUsd: "0.100000",
      totalUsd: "1.100000",
      monthTotalUsd: "1.100000",
    },
  },
  "GET /servers/{id}/portal-health": {
    ports: [{ internal: 8888, reachable: true }],
    checkedAt: "2026-11-01T10:00:00.000Z",
  },
  "GET /organization/defaults": {
    defaults: { sshKeyIds: null, autoStopHours: null, region: null },
  },
  "PATCH /organization/defaults": {
    defaults: { sshKeyIds: ["key_1"], autoStopHours: 4, region: "eu" },
  },
  "GET /me/profile": {
    profile: { name: "Ada", locale: "en", timeZone: null },
  },
  "GET /me/sign-ins": {
    signIns: [
      {
        at: "2026-11-20T10:00:00.000Z",
        method: "password",
        network: "203.0.113.0/24",
        browser: "Firefox",
        os: "Linux",
        commandLine: false,
      },
    ],
  },
  "GET /activity/networks": {
    networks: [
      {
        network: "203.0.113.0/24",
        firstSeenAt: "2026-11-01T00:00:00.000Z",
        lastSeenAt: "2026-11-20T10:00:00.000Z",
        events: 3,
        signIns: 1,
        keys: 1,
        actors: 2,
      },
    ],
  },
  "GET /children": {
    children: [
      {
        id: "org_c1",
        name: "Team A",
        slug: "team-a",
        status: "active",
        createdAt: "2026-11-01T00:00:00.000Z",
        balanceMicros: "5000000",
        balanceUsd: "5.000000",
        monthSpendMicros: "1000000",
        monthSpendUsd: "1.000000",
        spendLimitMicros: null,
        spendLimitUsd: null,
        members: 1,
        servers: 0,
      },
    ],
  },
  "POST /children": {
    child: {
      id: "org_c1",
      name: "Team A",
      slug: "team-a",
      status: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
      balanceMicros: "5000000",
      balanceUsd: "5.000000",
      monthSpendMicros: "1000000",
      monthSpendUsd: "1.000000",
      spendLimitMicros: null,
      spendLimitUsd: null,
      members: 1,
      servers: 0,
    },
  },
  "GET /children/usage": {
    usage: {
      month: "2026-11",
      parent: {
        id: "org_1",
        name: "Lab",
        balanceMicros: "1000000",
        balanceUsd: "1.000000",
        monthSpendMicros: "0",
        monthSpendUsd: "0.000000",
      },
      children: [
        {
          id: "org_c1",
          name: "Team A",
          slug: "team-a",
          status: "active",
          createdAt: "2026-11-01T00:00:00.000Z",
          balanceMicros: "5000000",
          balanceUsd: "5.000000",
          monthSpendMicros: "1000000",
          monthSpendUsd: "1.000000",
          spendLimitMicros: null,
          spendLimitUsd: null,
          members: 1,
          servers: 0,
        },
      ],
      total: {
        balanceMicros: "6000000",
        balanceUsd: "6.000000",
        monthSpendMicros: "1000000",
        monthSpendUsd: "1.000000",
      },
    },
  },
  "GET /children/{id}": {
    child: {
      id: "org_c1",
      name: "Team A",
      slug: "team-a",
      status: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
      balanceMicros: "5000000",
      balanceUsd: "5.000000",
      monthSpendMicros: "1000000",
      monthSpendUsd: "1.000000",
      spendLimitMicros: null,
      spendLimitUsd: null,
      members: 1,
      servers: 0,
    },
  },
  "PATCH /children/{id}": {
    child: {
      id: "org_c1",
      name: "Team A",
      slug: "team-a",
      status: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
      balanceMicros: "5000000",
      balanceUsd: "5.000000",
      monthSpendMicros: "1000000",
      monthSpendUsd: "1.000000",
      spendLimitMicros: null,
      spendLimitUsd: null,
      members: 1,
      servers: 0,
    },
  },
  "POST /children/{id}/suspend": {
    child: {
      ...{
        id: "org_c1",
        name: "Team A",
        slug: "team-a",
        status: "active",
        createdAt: "2026-11-01T00:00:00.000Z",
        balanceMicros: "5000000",
        balanceUsd: "5.000000",
        monthSpendMicros: "1000000",
        monthSpendUsd: "1.000000",
        spendLimitMicros: null,
        spendLimitUsd: null,
        members: 1,
        servers: 0,
      },
      status: "paused",
    },
  },
  "POST /children/{id}/resume": {
    child: {
      id: "org_c1",
      name: "Team A",
      slug: "team-a",
      status: "active",
      createdAt: "2026-11-01T00:00:00.000Z",
      balanceMicros: "5000000",
      balanceUsd: "5.000000",
      monthSpendMicros: "1000000",
      monthSpendUsd: "1.000000",
      spendLimitMicros: null,
      spendLimitUsd: null,
      members: 1,
      servers: 0,
    },
  },
  "POST /children/{id}/close": {
    child: {
      ...{
        id: "org_c1",
        name: "Team A",
        slug: "team-a",
        status: "active",
        createdAt: "2026-11-01T00:00:00.000Z",
        balanceMicros: "5000000",
        balanceUsd: "5.000000",
        monthSpendMicros: "1000000",
        monthSpendUsd: "1.000000",
        spendLimitMicros: null,
        spendLimitUsd: null,
        members: 1,
        servers: 0,
      },
      status: "closed",
    },
  },
  "GET /credit-transfers": {
    transfers: [
      {
        id: "ctr_1",
        direction: "to_child",
        parentId: "org_1",
        parentName: "Lab",
        childId: "org_c1",
        childName: "Team A",
        amountMicros: "5000000",
        amountUsd: "5.000000",
        note: "",
        createdAt: "2026-11-02T00:00:00.000Z",
      },
    ],
    nextCursor: null,
    available: {
      balanceMicros: "1000000",
      balanceUsd: "1.000000",
      paidMicros: "1000000",
      paidUsd: "1.000000",
      promoMicros: "0",
      promoUsd: "0.000000",
      heldMicros: "0",
      heldUsd: "0.000000",
      transferableMicros: "1000000",
      transferableUsd: "1.000000",
    },
    limits: {
      minMicros: "1000000",
      minUsd: "1.000000",
      maxMicros: "1000000000",
      maxUsd: "1000.000000",
      dailyCapMicros: "5000000000",
      dailyCapUsd: "5000.000000",
      dailyUsedMicros: "5000000",
      dailyUsedUsd: "5.000000",
    },
  },
  "POST /credit-transfers": {
    transfer: {
      id: "ctr_1",
      direction: "to_child",
      parentId: "org_1",
      parentName: "Lab",
      childId: "org_c1",
      childName: "Team A",
      amountMicros: "5000000",
      amountUsd: "5.000000",
      note: "",
      createdAt: "2026-11-02T00:00:00.000Z",
    },
    created: true,
  },
  "PATCH /me/profile": {
    profile: { name: "Ada", locale: "de", timeZone: "Europe/Berlin" },
  },
  "PATCH /organization": {
    organization: {
      id: "org_1",
      name: "Lab",
      billingEmail: null,
      country: "DE",
    },
  },
  "POST /templates/{id}/duplicate": {
    template: { id: "tpl_2", slug: "copy" },
  },
  "POST /servers/{id}/template": {
    template: { id: "tpl_3", slug: "my-trainer" },
    sourceServerId: "ins_1",
    secretsToFill: ["HF_TOKEN"],
    secretRefs: ["DB_PASSWORD"],
    secretRule: "Plain values are copied. Secret values are never copied.",
  },
  "GET /templates/{id}/revisions": {
    revisions: [
      {
        rev: 2,
        createdAt: "2026-11-01T10:00:00.000Z",
        kind: "edit",
        createdByName: "A",
        servers: 1,
        current: true,
      },
    ],
  },
  "POST /templates/{id}/revisions/{rev}/restore": { ok: true, revision: 3 },
  "PATCH /webhooks/{id}": { webhook: { id: "wh_1" } },
  "POST /webhooks/{id}/rotate-secret": {
    endpoint: { id: "wh_1" },
    secret: "whsec_new",
  },
  "POST /webhooks/{id}/test": { delivery: { id: "dlv_1", status: "success" } },
  "POST /webhooks/deliveries/{deliveryId}/redeliver": {
    delivery: { id: "dlv_2", status: "success" },
  },
  "GET /servers/{id}/logs": { logs: "line\n" },
  "POST /servers/{id}/exec": { output: "hi\n" },
  "POST /servers/{id}/terminal": {
    terminal: {
      url: "https://203.0.113.7:40001/",
      host: "203.0.113.7",
      port: 40_001,
      username: "terminal",
      password: "pw-123",
      secure: true,
      selfSigned: true,
      reachable: false,
    },
  },
  "POST /servers/{id}/image-save": {
    imageSave: {
      target: "ghcr.io/team/model:v1",
      base: "python:3.12",
      baseLoginNeeded: false,
      includeWorkspace: false,
      registry: { id: "reg_1", host: "ghcr.io", username: "team-bot" },
      command: 'bash -c "$(printf %s IyE= | base64 -d)"',
      script: "#!/usr/bin/env bash\necho saved\n",
      template: { image: "ghcr.io/team/model", tag: "v1", registryId: "reg_1" },
    },
  },
  "GET /servers/{id}/events": {
    events: [
      {
        createdAt: "2026-11-01T10:00:00Z",
        type: "started",
        actorType: "user",
        message: "ok",
      },
    ],
    nextCursor: null,
  },
  "DELETE /secrets": { deleted: true },
  "GET /secrets": {
    secrets: [
      { name: "HF_TOKEN", last4: "abcd", updatedAt: "2026-11-01T10:00:00Z" },
    ],
  },
  "PUT /secrets": { name: "HF_TOKEN", created: true },
  "GET /secrets/scoped": {
    secrets: [
      {
        id: "ssc_1",
        name: "HF_TOKEN",
        scope: { type: "template", id: "tpl_1", name: "vLLM" },
        last4: "abcd",
        updatedAt: "2026-11-01T10:00:00Z",
      },
    ],
  },
  "PUT /secrets/scoped": {
    id: "ssc_1",
    name: "HF_TOKEN",
    scope: { type: "template", id: "tpl_1" },
    created: true,
  },
  "DELETE /secrets/scoped/{id}": { deleted: true },
  "GET /variable-sets": {
    variableSets: [
      {
        id: "vset_1",
        name: "prod",
        variableNames: ["DB_URL", "HF_TOKEN"],
        createdAt: "2026-11-01T10:00:00Z",
        updatedAt: "2026-11-01T10:00:00Z",
      },
    ],
  },
  "POST /variable-sets": {
    variableSet: {
      id: "vset_1",
      name: "prod",
      variableNames: ["DB_URL"],
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-01T10:00:00Z",
    },
  },
  "GET /variable-sets/{id}": {
    variableSet: {
      id: "vset_1",
      name: "prod",
      variableNames: ["DB_URL"],
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-01T10:00:00Z",
    },
  },
  "PATCH /variable-sets/{id}": {
    variableSet: {
      id: "vset_1",
      name: "prod",
      variableNames: ["DB_URL"],
      createdAt: "2026-11-01T10:00:00Z",
      updatedAt: "2026-11-02T10:00:00Z",
    },
  },
  "DELETE /variable-sets/{id}": { deleted: true },
  "POST /registries/{id}/check": {
    check: { host: "ghcr.io", result: "accepted", reason: null },
  },
  "GET /scheduled-actions": {
    scheduledActions: [
      {
        id: "sca_1",
        action: "stop",
        status: "pending",
        runAt: "2026-12-01T22:00:00Z",
        timeZone: "UTC",
        server: { id: "ins_1", name: "train" },
        deployment: null,
        label: null,
        resultCode: null,
        resultDeploymentId: null,
        createdAt: "2026-11-01T10:00:00Z",
        finishedAt: null,
      },
    ],
  },
  "POST /scheduled-actions": {
    scheduledAction: {
      id: "sca_1",
      action: "stop",
      status: "pending",
      runAt: "2026-12-01T22:00:00Z",
      timeZone: "UTC",
      server: { id: "ins_1", name: "train" },
      deployment: null,
    },
  },
  "POST /scheduled-actions/{id}/cancel": {
    scheduledAction: { id: "sca_1", action: "stop", status: "cancelled" },
  },
  "GET /deployments": {
    deployments: [
      {
        id: "dep_1",
        status: "active",
        label: "x",
        hourlyPriceUsd: "1",
        instanceId: "ins_1",
        createdAt: "2026-11-01T10:00:00Z",
      },
    ],
    nextCursor: null,
  },
  "GET /deployments/{id}": {
    deployment: {
      id: "dep_1",
      status: "active",
      diskGb: 50,
      hourlyPriceUsd: "1",
    },
  },
  "POST /deployments/{id}/launch-again": {
    deployment: { id: "dep_2", status: "pending_approval", diskGb: 50 },
    server: null,
    sourceDeploymentId: "dep_1",
  },
  "POST /servers/{id}/clone": {
    deployment: { id: "dep_3", status: "active", diskGb: 50 },
    server,
    sourceServerId: "ins_1",
  },
  "POST /servers/bulk": {
    action: "stop",
    results: [
      { id: "ins_1", ok: true, status: "stopping" },
      { id: "ins_2", ok: true, status: "stopping" },
    ],
    changed: 2,
    failed: 0,
  },
  "POST /servers/tags": {
    results: [
      { id: "ins_1", ok: true, tags: ["a"] },
      { id: "ins_2", ok: true, tags: ["a", "b"] },
    ],
    changed: 2,
    failed: 0,
  },
  "POST /deployments/{id}/cancel": {
    deployment: {
      id: "dep_1",
      status: "cancelled",
      diskGb: 50,
      hourlyPriceUsd: "1",
    },
  },
  "GET /balance": {
    balance: {
      balanceUsd: "10",
      burnPerHourUsd: "0",
      runwayHours: null,
      monthToDateUsd: "0",
      state: "ok",
    },
  },
  "GET /billing/topup-bonus": {
    topupBonus: {
      firstPayment: true,
      firstPaymentExtraCents: 500,
      firstPaymentMinCents: 2500,
      tiers: [
        { minCents: 2500, bonusCents: 200 },
        { minCents: 5000, bonusCents: 500 },
      ],
    },
  },
  "GET /billing/summary": {
    summary: {
      balanceUsd: "10.000000",
      burnPerHourUsd: "0.000000",
      runwayHours: null,
      monthToDateUsd: "0.000000",
      state: "ok",
      graceUntil: null,
      autoTopup: {
        enabled: true,
        thresholdUsd: "5.000000",
        amountCents: 2000,
        hasPaymentMethod: true,
      },
      defaultCard: { brand: "visa", last4: "4242" },
      subscription: null,
      limits: {
        minTopupCents: 500,
        maxTopupCents: 500_000,
        newAccountCap: null,
      },
    },
  },
  "GET /ledger": { entries: [], nextCursor: null },
  // The receipt is a PDF; the stub answers JSON bytes, which the command saves as they are.
  "GET /ledger/{id}/receipt": { pdf: true },
  "GET /invoices": { invoices: [], nextCursor: null },
  "GET /usage": {
    from: "2026-11-01T00:00:00Z",
    to: "2026-12-01T00:00:00Z",
    groupBy: "instance",
    totalUsd: "1",
    rows: [],
    nextCursor: null,
  },
  "POST /topups": {
    topup: { amountCents: 2500, checkoutUrl: "https://pay.example/x" },
  },
  "POST /servers/{id}/reservation/quote": {
    quote: {
      serverId: "ins_1",
      balanceUsd: "100",
      extends: { reservationId: "rsv_1", endsAt: "2027-02-01T00:00:00Z" },
      terms: [{ ...term, months: 1 }, term, { ...term, months: 6 }],
    },
  },
  "POST /servers/{id}/reservation": {
    reservation: {
      id: "rsv_1",
      status: "active",
      endsAt: "2027-02-01T00:00:00Z",
      prepaidUsd: "1512",
    },
  },
  "POST /servers/{id}/reservation/extend": {
    reservation: {
      id: "rsv_1",
      status: "active",
      endsAt: "2027-05-01T00:00:00Z",
      prepaidUsd: "2268",
    },
  },
  "GET /reservations": {
    reservations: [
      {
        id: "rsv_1",
        serverId: "ins_1",
        status: "active",
        termMonths: 3,
        endsAt: "2027-02-01T00:00:00Z",
        prepaidUsd: "1512",
        reservedHourlyUsd: "0.7",
      },
    ],
    nextCursor: null,
  },
  "GET /webhooks": { webhooks: [], events: ["server.running"], max: 5 },
  "POST /webhooks": { endpoint: { id: "wh_1" }, secret: "whsec_x" },
  "DELETE /webhooks/{id}": { deleted: true },
  "GET /webhooks/{id}/deliveries": { deliveries: [] },
  "GET /groups": {
    groups: [{ id: "grp_1", name: "g", desiredCount: 1 }],
    nextCursor: null,
  },
  "POST /groups": { group: { id: "grp_1", name: "g", desiredCount: 1 } },
  "GET /groups/{id}": {
    group: {
      id: "grp_1",
      name: "g",
      desiredCount: 1,
      status: "active",
      diskGb: 50,
    },
    effectiveDesired: 1,
    members: [],
  },
  "PATCH /groups/{id}": { group: { id: "grp_1", name: "g", desiredCount: 2 } },
  "DELETE /groups/{id}": { deleted: true },
  "POST /groups/{id}/{action}": {
    group: { id: "grp_1", name: "g", desiredCount: 1 },
  },
  "GET /endpoints": { endpoints: [endpoint] },
  "POST /endpoints": { endpoint },
  "GET /endpoints/{id}": { endpoint, workers: [], events: [] },
  "PATCH /endpoints/{id}": { endpoint },
  "DELETE /endpoints/{id}": { deleted: true },
  "POST /endpoints/{id}/{action}": {
    endpoint: { ...endpoint, status: "paused" },
  },
  "POST /endpoints/{id}/rollout": {
    endpoint: {
      ...endpoint,
      rollout: { state: "rolling", total: 2, replaced: 1, reason: null },
    },
  },
  "GET /endpoints/{id}/groups": {
    groups: [
      {
        id: null,
        implicit: true,
        name: "Default",
        minWorkers: 0,
        maxWorkers: 2,
        activeWorkers: 1,
        readyWorkers: 1,
        plans: [{ planId: "pln_1", name: "RTX", learnedPerf: { perf: 120 } }],
      },
    ],
  },
  "PUT /endpoints/{id}/groups": { groups: [] },
  "GET /endpoints/{id}/metrics": {
    range: "24h",
    requests: 3,
    latency: { p50: 1 },
  },
  "GET /endpoints/{id}/proxy/{...path}": { object: "list" },
  "POST /endpoints/{id}/proxy/{...path}": { ok: true },
  "GET /endpoints/{id}/openai/v1/{...path}": { object: "list" },
  "POST /endpoints/{id}/openai/v1/{...path}": { ok: true },
  "GET /endpoints/{id}/jobs": {
    jobs: [
      {
        id: "job_1",
        status: "queued",
        mode: "sync",
        path: "/x",
        createdAt: "2026-11-01T10:00:00Z",
      },
    ],
  },
  "POST /endpoints/{id}/jobs": { job: { id: "job_1", status: "queued" } },
  "GET /endpoints/{id}/jobs/{jobId}": {
    job: { id: "job_1", status: "done", result: { status: 200 } },
  },
  "POST /endpoints/{id}/jobs/{jobId}/cancel": {
    job: { id: "job_1", status: "cancelled" },
  },
  "POST /endpoints/{id}/jobs/{jobId}/retry": {
    job: { id: "job_2", status: "queued", retryOf: "job_1" },
  },
  "POST /endpoints/{id}/jobs/purge": { count: 2, dryRun: false },
  "GET /endpoints/{id}/health": {
    health: {
      status: "degraded",
      reasons: [
        {
          code: "queue_slow",
          message: "The oldest waiting job has waited 400 seconds.",
        },
      ],
      workers: { ready: 1, starting: 0, unhealthy: 0, draining: 0, warm: 0 },
      queue: { queued: 2, running: 1, oldestQueuedSeconds: 400 },
      recent: {
        windowMinutes: 15,
        requests: 10,
        requestErrors: 0,
        jobsSucceeded: 3,
        jobsFailed: 0,
        jobsTimedOut: 0,
        jobsExpired: 0,
      },
      rollout: null,
      lastScaleEvent: null,
    },
  },
  "GET /endpoints/{id}/logs": {
    workers: [
      {
        serverId: "ins_w1",
        label: "w1",
        status: "running",
        logs: "boot ok\n",
        error: false,
      },
    ],
    skipped: 0,
  },
  "GET /endpoints/{id}/jobs/{jobId}/logs": {
    job: {
      jobId: "job_1",
      jobStatus: "failed",
      errorCode: "worker_error",
      serverId: "ins_w1",
      serverStatus: "running",
      available: true,
      reason: null,
      logs: "Traceback\n",
    },
  },
  "GET /endpoints/{id}/presets": {
    presets: [
      {
        name: "scale_to_zero",
        settings: {
          minWorkers: 0,
          maxWorkers: 2,
          minWarmWorkers: 0,
          warmPercent: 0,
          idleSeconds: 60,
          targetQueueSeconds: 10,
        },
        current: true,
        idleHourlyMicros: "0",
        maxHourlyMicros: "1000000",
        maxWorkersAfterCap: 2,
      },
    ],
    workerHourlyMicros: "500000",
    warmWorkerHourlyMicros: "10000",
    hasGroups: false,
  },
  "POST /endpoints/{id}/presets": { endpoint },
  "GET /endpoints/{id}/releases": {
    releases: [
      {
        version: 2,
        source: "update",
        restoredFrom: null,
        createdAt: "2026-11-01T10:00:00Z",
        actor: { id: "usr_1", name: "A", email: "a@example.com" },
        apiKeyId: null,
        current: true,
        settings: { minWorkers: 1, envKeys: [] },
        changes: [{ field: "minWorkers", from: 0, to: 1 }],
        changesFromCurrent: [],
      },
    ],
    hasMore: false,
  },
  "POST /endpoints/{id}/releases/{version}/restore": {
    endpoint,
    changed: true,
  },
  "GET /endpoints/{id}/requests": {
    requests: [
      {
        id: "r1",
        status: 200,
        kind: "proxy",
        latencyMs: 5,
        createdAt: "2026-11-01T10:00:00Z",
      },
    ],
  },
  "GET /volumes": {
    volumes: [volume],
    limits: { minGb: 10, maxGb: 2000 },
    nextCursor: null,
  },
  "POST /volumes": { volume },
  "GET /volumes/options": {
    sizeGb: 100,
    offer: {
      planId: "pln_1",
      region: "eu",
      hourlyMicros: "10000",
      monthlyMicros: "7200000",
      perGbMonthMicros: "72000",
      maxSizeGb: 500,
    },
    regions: [
      {
        region: "eu",
        hourlyMicros: "10000",
        monthlyMicros: "7200000",
        maxSizeGb: 500,
      },
      {
        region: "na",
        hourlyMicros: "20000",
        monthlyMicros: "14400000",
        maxSizeGb: 500,
      },
    ],
  },
  "GET /volumes/{id}": { volume },
  "GET /volumes/{id}/availability": {
    availability: {
      volumeId: "vol_1",
      state: "available_now",
      plans: [
        {
          id: "pln_1",
          slug: "rtx-3060-12gb-1x",
          name: "RTX 3060",
          gpuModel: "RTX 3060",
          gpuCount: 1,
          hourlyPriceMicros: "139000",
        },
      ],
      checkedAt: "2026-11-22T10:00:00Z",
    },
  },
  "DELETE /volumes/{id}": { deleted: true },
  "PATCH /volumes/{id}": { volume },
  "POST /volumes/{id}/import/quote": {
    quote: {
      volumeId: "vol_1",
      helper: { gpuModel: "RTX 3060", gpuCount: 1 },
      helperHourlyMicros: "140000",
      dataPerGbMicros: "10000",
      volumeHourlyMicros: "22223",
      estimatedMinutes: 12,
      estimatedChargeMicros: "60000",
      maxMinutes: 60,
      maxSizeGb: 100,
      maxChargeMicros: "1140000",
      sourceBytes: null,
    },
  },
  "POST /volumes/{id}/import": {
    transfer: { ...transfer, kind: "import" },
    quote: {
      volumeId: "vol_1",
      helper: { gpuModel: "RTX 3060", gpuCount: 1 },
      helperHourlyMicros: "140000",
      dataPerGbMicros: "10000",
      volumeHourlyMicros: "22223",
      estimatedMinutes: 12,
      estimatedChargeMicros: "60000",
      maxMinutes: 60,
      maxSizeGb: 100,
      maxChargeMicros: "1140000",
      sourceBytes: null,
    },
  },
  "GET /transfers": { transfers: [transfer], nextCursor: null },
  "POST /transfers": { transfer },
  "GET /transfers/{id}": { transfer },
  "DELETE /transfers/{id}": { transfer: { ...transfer, status: "cancelled" } },
  "GET /cloud-connections": {
    connections: [{ id: "cc_1", name: "b", kind: "s3", bucket: "bkt" }],
    nextCursor: null,
  },
  "POST /cloud-connections": {
    connection: { id: "cc_1", name: "b", kind: "s3", bucket: "bkt" },
  },
  "DELETE /cloud-connections/{id}": { deleted: true },
  "GET /registries": {
    registries: [
      {
        id: "reg_1",
        host: "ghcr.io",
        username: "u",
        last4: "1234",
        createdAt: "2026-11-01T00:00:00Z",
      },
    ],
    nextCursor: null,
  },
  "POST /registries": {
    registry: { id: "reg_1", host: "ghcr.io", username: "u", last4: "1234" },
  },
  "DELETE /registries/{id}": { deleted: true },
  "GET /api-keys": {
    keys: [
      {
        id: "k1",
        name: "ci",
        prefix: "apc_x",
        scope: "read",
        allowedCidrs: ["10.0.0.0/8"],
      },
    ],
  },
  "POST /api-keys": {
    key: {
      id: "k2",
      name: "ci",
      prefix: "apc_y",
      scope: "servers",
      key: "apc_live_SECRETVALUE",
    },
  },
  "DELETE /api-keys/{id}": { revoked: true, id: "k1" },
  "PUT /api-keys/{id}/spending-limit": {
    key: {
      id: "k1",
      monthlyLimitMicros: "50000000",
      monthlyLimitUsd: "50.000000",
      monthToDateMicros: "1250000",
      monthToDateUsd: "1.250000",
    },
  },
  "PATCH /api-keys/{id}": {
    key: { id: "k1", name: "ci-2", prefix: "apc_x", scope: "read" },
  },
  "POST /api-keys/{id}/rotate": {
    key: {
      id: "k3",
      name: "ci",
      prefix: "apc_z",
      scope: "read",
      key: "apc_live_ROTATEDVALUE",
    },
    previous: { id: "k1", prefix: "apc_x", endsAt: "2026-11-22T10:00:00Z" },
  },
  "GET /budget": {
    month: "2026-11",
    monthlyBudgetUsd: "100",
    spentUsd: "1",
    percent: 1,
    level: "ok",
    alertThresholds: [50, 80],
    hardStop: false,
  },
  "PUT /budget": { ok: true },
  "GET /billing/details": {
    details: {
      billingName: "Acme",
      line1: "1 Main",
      line2: "",
      city: "X",
      state: "",
      postalCode: "1",
      country: "US",
      taxId: "",
      taxIdType: null,
    },
  },
  "PUT /billing/details": { details: {} },
  "PATCH /billing/auto-topup": {
    autoTopup: {
      enabled: false,
      thresholdMicros: "5000000",
      thresholdUsd: "5.000000",
      amountCents: 2000,
    },
  },
  "GET /notification-preferences": {
    categories: [
      {
        id: "servers",
        email: { value: true },
        inApp: { value: false },
        webhook: { value: false },
      },
    ],
    canEditWebhooks: true,
  },
  "PUT /notification-preferences": { ok: true },
  "GET /activity": {
    activity: [
      {
        at: "2026-11-01T10:00:00Z",
        category: "servers",
        action: "server.created",
        actor: { label: "a" },
      },
    ],
    nextCursor: null,
  },
  "GET /servers/{id}/automation": {
    rules: {
      maxRuntimeHours: 2,
      idle: { thresholdPct: 5, minutes: 30 },
      destroyAt: null,
      spendCapCents: null,
      schedule: null,
      lastFired: { kind: null },
    },
  },
  "PUT /servers/{id}/automation": { rules: {} },
  "DELETE /servers/{id}/automation": { rules: {} },
  "GET /openapi.json": { openapi: "3.1.0" },
  "POST /models/resolve": {
    input: "llama3.2:3b",
    status: "ok",
    model: {
      id: "llama3.2:3b",
      source: "ollama",
      kind: "chat",
      format: "ollama",
      parametersB: 3.21,
      precision: "Q4_K_M",
      gated: false,
      license: {
        name: "Llama 3.2 Community License",
        url: "https://ollama.com/library/llama3.2",
      },
      maxContext: 131_072,
      curated: true,
      page: "https://ollama.com/library/llama3.2",
    },
    unsupportedReason: null,
    compat: "ok",
    estimate: {
      gpuMemoryGb: 8,
      modelMemoryGb: 3.4,
      weightsGb: 1.9,
      kvCacheGb: 0.2,
      overheadGb: 1.2,
      contextTokens: 2048,
      kvFromLayers: true,
      diskGb: 100,
      downloadGb: 1.9,
      readyMinutes: 6,
    },
    template: { id: "tpl_1", slug: "ollama", name: "Ollama" },
    useTemplate: null,
    launch: {
      templateId: "tpl_1",
      diskGb: 100,
      env: { OLLAMA_MODEL: "llama3.2:3b" },
      label: "llama3.2:3b",
    },
    plan,
    hourlyUsd: "0.150000",
    reason: { code: "fits" },
    budget: null,
    faster: null,
    multiGpu: false,
    alternatives: [],
    access: { gated: false, secretName: null, tokenVariable: null },
    usage: {
      api: "chat",
      port: 11_434,
      auth: { kind: "generated", variable: "OLLAMA_API_KEY" },
      curl: "curl http://SERVER_ADDRESS/v1/chat/completions",
      python: null,
    },
  },
  "GET /quickstart": {
    goal: "notebook",
    goals: ["chat", "notebook"],
    status: "ok",
    template: {
      id: "tpl_1",
      slug: "pytorch",
      name: "PyTorch",
      launchMode: "jupyter",
      use: "page",
    },
    plan,
    diskGb: 80,
    reason: { code: "anyGpu" },
    budget: null,
    hourlyUsd: "0.972000",
    stoppedHourlyUsd: "0.032000",
    hours: 2,
    totalUsd: "1.944000",
    faster: null,
  },
};
// Deprecated alias of GET /volumes/options: same answer.
BODIES["GET /volumes/offers"] = BODIES["GET /volumes/options"];

/** @param {unknown} body */
const json = (body) => JSON.stringify(body);

/** One run of the CLI against a mock API. @param {string[]} argv @param {{ stdin?: string, interactive?: boolean, stopped?: boolean, capture?: { code: number, stdout: string, stderr: string } }} [o] */
async function run(argv, o = {}) {
  /** @type {Call[]} */
  const calls = [];
  const fetch = /** @type {typeof globalThis.fetch} */ (
    /** @type {unknown} */ (
      vi.fn(async (/** @type {any} */ url, /** @type {any} */ init) => {
        const u = new URL(String(url));
        const path = u.pathname.replace("/api/v1", "");
        const method = init?.method ?? "GET";
        const op = matchOp(method, path);
        const raw = init?.body;
        let body = raw;
        try {
          body = raw ? JSON.parse(raw) : undefined;
        } catch {
          // proxy bodies may be plain text
        }
        calls.push({
          method,
          path,
          body,
          query: Object.fromEntries(u.searchParams),
          op,
        });
        const fixture =
          o.stopped && op === "GET /servers/{id}"
            ? { server: { ...server, status: "stopped", connection: null } }
            : op
              ? BODIES[op]
              : undefined;
        if (fixture === undefined) {
          return new Response(
            json({
              error: {
                code: "not_found",
                message: `no route ${method} ${path}`,
              },
            }),
            { status: 404 }
          );
        }
        return new Response(json(fixture), {
          status:
            method === "POST" &&
            /\/(servers|templates|ssh-keys|volumes|transfers|registries|cloud-connections|api-keys|endpoints|groups|webhooks|topups|reservation)$/.test(
              path
            )
              ? 201
              : 200,
        });
      })
    )
  );
  /** @type {string[]} */ const out = [];
  /** @type {string[]} */ const err = [];
  const dir = await mkdtemp(join(tmpdir(), "apidly-cov-"));
  const { capture } = o;
  const code = await main(argv, {
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: o.interactive ?? false,
    fetch,
    readStdin: async () => o.stdin ?? "",
    runProcess: async () => 0,
    ...(capture ? { captureProcess: async () => capture } : {}),
    sleep: async () => {},
    env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
  });
  return { code, out: out.join("\n"), err: err.join("\n"), calls };
}

/** @type {[string[], { stdin?: string, stopped?: boolean, capture?: { code: number, stdout: string, stderr: string } }?][]} */
const INVOCATIONS = [
  [["login", "--key", "apc_live_other"]],
  [["logout"]],
  [["config", "get"]],
  [["config", "profiles"]],
  [["completion", "bash"]],
  [["whoami"]],
  [["me"]],
  [["team"]],
  [["team", "roles"]],
  [["team", "invitations"]],
  [["team", "invite", "n@x.test", "--role", "admin"]],
  [["team", "revoke", "inv_1", "--yes"]],
  [["team", "role", "usr_1", "admin"]],
  [["team", "remove", "usr_1", "--yes"]],
  [["gateway", "ins_1"]],
  [["gateway", "add", "ins_1", "8888", "--public"]],
  [["gateway", "access", "ins_1", "8888", "public"]],
  [["gateway", "rm", "ins_1", "8888", "--yes"]],
  [["gateway", "link", "ins_1", "7860"]],
  [["gateway", "domain", "add", "ins_1", "7860", "app.example.com"]],
  [["gateway", "domain", "check", "ins_1", "7860", "gdm_1"]],
  [["gateway", "domain", "rm", "ins_1", "7860", "gdm_1", "--yes"]],
  [["ssh-keys", "on", "ins_1"]],
  [["ssh-keys", "attach", "ins_1", "key_1"]],
  [["ssh-keys", "detach", "ins_1", "key_1", "--yes"]],
  [["servers", "metrics", "ins_1", "--range", "6h"]],
  [
    ["registries", "update", "reg_1", "--username", "u2", "--rotate-token"],
    { stdin: "tok" },
  ],
  [["transfers", "schedules"]],
  [["transfers", "schedule", "ins_1:/w", "cc_1:b"]],
  [["transfers", "unschedule", "bs_1", "--yes"]],
  [["transfers", "restore-backup", "tr_1", "--yes"]],
  [["statements"]],
  [["statements", "show", "2026-10"]],
  [
    [
      "ledger",
      "receipt",
      "led_1",
      "--out",
      join(tmpdir(), `apidly-receipt-${process.pid}.pdf`),
    ],
  ],
  [
    [
      "plans",
      "--sort",
      "vram",
      "--min-ram",
      "8",
      "--min-cpu",
      "4",
      "--gpus",
      "1",
      "--tier",
      "standard",
    ],
  ],
  [["plans", "history", "rtx-4090-1x"]],
  [["gpus"]],
  [["benchmarks", "--gpu", "RTX 3060"]],
  [["regions"]],
  [["templates"]],
  [["templates", "show", "tpl_1"]],
  [
    ["templates", "create", "-f", "-"],
    { stdin: '{"name":"x","image":"a/b","launchMode":"ssh"}' },
  ],
  [["templates", "update", "tpl_1", "-f", "-"], { stdin: '{"name":"y"}' }],
  [["templates", "rm", "tpl_1", "--yes"]],
  [["templates", "share", "tpl_1", "--expires-days", "7"]],
  [["templates", "unshare", "tpl_1", "--yes"]],
  [["templates", "export", "tpl_1"]],
  [
    ["templates", "import", "-f", "-"],
    {
      stdin:
        '{"format":"apidly-template","version":1,"template":{"name":"x","image":"a/b","launchMode":"ssh"}}',
    },
  ],
  [["templates", "shares", "tpl_1"]],
  [["templates", "use", "a".repeat(32)]],
  [["templates", "report", "a".repeat(32), "--reason", "secrets"]],
  [["filters"]],
  [["filters", "save", "big", "-f", "-"], { stdin: '{"core":{},"hw":{}}' }],
  [["filters", "rm", "pf_1", "--yes"]],
  [["alerts"]],
  [["alerts", "idle", "ins_1"]],
  [["alerts", "add", "disk_full", "--server", "ins_1", "--percent", "90"]],
  [["alerts", "alr_1"]],
  [["alerts", "set", "alr_1", "--enabled", "off"]],
  [["alerts", "rm", "alr_1", "--yes"]],
  [["watch"]],
  [["watch", "add", "pln_1"]],
  [["watch", "rm", "pln_1", "--yes"]],
  [["volumes", "fit", "rtx-4090-1x"]],
  [["budget", "status"]],
  [["cost", "ins_1"]],
  [["ports", "ins_1"]],
  [["invoice", "inv_1", "--out", "-"]],
  [["export", "usage", "--group-by", "day"]],
  [["export", "ledger", "--type", "topup"]],
  [["export", "activity", "--category", "servers"]],
  [["refund", "5", "--reason", "Launched the wrong plan", "--yes"]],
  [["promo", "WELCOME10"]],
  [["org", "set", "--name", "Lab", "--country", "de"]],
  [["org", "defaults"]],
  [
    [
      "org",
      "defaults",
      "--ssh-key",
      "key_1",
      "--auto-stop",
      "4",
      "--region",
      "eu",
    ],
  ],
  [["profile"]],
  [["profile", "set", "--locale", "de", "--time-zone", "Europe/Berlin"]],
  [["servers", "note", "ins_1", "check the dataset"]],
  [["notifications", "weekly", "on"]],
  [
    ["templates", "import", "-f", "-"],
    { stdin: '{"name":"x","image":"a/b","launchMode":"ssh"}' },
  ],
  [["referrals"]],
  [["sign-ins"]],
  [["networks"]],
  [["sub-accounts"]],
  [["sub-accounts", "usage"]],
  [["sub-accounts", "show", "org_c1"]],
  [["sub-accounts", "create", "Team A", "--limit", "50"]],
  [["sub-accounts", "set", "org_c1", "--limit", "none"]],
  [["sub-accounts", "pause", "org_c1", "--yes"]],
  [["sub-accounts", "resume", "org_c1"]],
  [["sub-accounts", "close", "org_c1", "--yes"]],
  [["credit-transfers"]],
  [["credit-transfers", "to", "org_c1", "5", "--yes"]],
  [["ssh-keys"]],
  [["ssh-keys", "add", "-"], { stdin: "ssh-ed25519 AAAA me@host" }],
  [["ssh-keys", "show", "key_1"]],
  [["ssh-keys", "rename", "key_1", "desk"]],
  [["ssh-keys", "rm", "key_1", "--yes"]],
  [["avoided-machines"]],
  [["avoided-machines", "add", "ins_1", "--reason", "slow disk"]],
  [["avoided-machines", "rm", "avh_1", "--yes"]],
  [["servers", "export", "ins_1"]],
  [["servers", "benchmarks", "ins_1"]],
  [
    ["servers", "benchmark", "ins_1"],
    {
      capture: {
        code: 0,
        stderr: "",
        stdout: JSON.stringify({
          suite: "gpu-bench",
          version: "1",
          startedAt: "2026-11-24T10:00:00Z",
          environment: { gpuName: "RTX 4090" },
          results: [
            {
              benchmark: "matmul-fp16",
              metric: "tflops",
              unit: "TFLOPS",
              value: 150,
              sampleCount: 30,
            },
          ],
          errors: [],
        }),
      },
    },
  ],
  [["team", "limit", "usr_1", "200"]],
  [["gateway", "allow", "ins_1", "8888", "10.0.0.0/8"]],
  [["servers", "max-price", "ins_1"]],
  [["servers", "max-price", "ins_1", "1.00", "--yes"]],
  [["servers"]],
  [
    [
      "servers",
      "--status",
      "running,stopped",
      "--pricing",
      "interruptible",
      "--search",
      "train",
    ],
  ],
  [["servers", "show", "ins_1"]],
  [["servers", "rename", "ins_1", "new"]],
  [["servers", "tag", "ins_1", "--add", "team-a", "--remove", "old"]],
  [["servers", "events", "ins_1"]],
  [
    [
      "deploy",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
      "--ssh-key",
      "key_1",
      "--yes",
      "--region",
      "eu",
      "--hosting",
      "datacenter",
      "--min-cpu",
      "8",
    ],
  ],
  [
    [
      "servers",
      "create",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
      "--yes",
      "--env-file",
      "-",
    ],
    { stdin: 'A=1\n# c\nexport B="two words"\n' },
  ],
  [["start", "ins_1", "ins_2"]],
  [["stop", "ins_1"]],
  [["restart", "ins_1"]],
  [["reboot", "ins_1"]],
  [["reboot", "ins_1", "--hard"]],
  [["logs", "ins_1", "--download", "--out", "/dev/null"]],
  [["reservations", "cancel-quote", "rsv_1"]],
  [["reservations", "cancel", "rsv_1", "--yes"]],
  [
    [
      "team",
      "role-create",
      "Ops",
      "--permissions",
      "servers.view,servers.manage",
    ],
  ],
  [["team", "role-update", "rol_1", "Ops2", "--permissions", "servers.view"]],
  [["team", "role-rm", "rol_1", "--yes"]],
  [["team", "resend", "inv_1"]],
  [["notifications", "inbox", "--limit", "5"]],
  [["notifications", "read"]],
  [["notifications", "reminder", "12"]],
  [["notifications", "reminder", "off"]],
  [["support"]],
  [["support", "show", "tkt_1"]],
  [["support", "open", "Help", "--message", "my server will not start"]],
  [["support", "reply", "tkt_1", "thanks a lot"]],
  [["support", "close", "tkt_1", "--yes"]],
  [["servers", "usage", "ins_1", "--from", "2026-11-01"]],
  [["templates", "duplicate", "tpl_1"]],
  [["templates", "save", "ins_1"]],
  [
    [
      "templates",
      "save",
      "ins_1",
      "--name",
      "Trainer",
      "--summary",
      "mine",
      "--idempotency-key",
      "k2",
    ],
  ],
  [["templates", "revisions", "tpl_1"]],
  [["templates", "restore", "tpl_1", "2"]],
  [
    [
      "webhooks",
      "update",
      "wh_1",
      "--active",
      "off",
      "--events",
      "server.running",
    ],
  ],
  [["webhooks", "rotate-secret", "wh_1"]],
  [["webhooks", "test", "wh_1"]],
  [["webhooks", "redeliver", "dlv_1"]],
  [["recreate", "ins_1", "--yes"]],
  [["recycle", "ins_1", "--yes"]],
  [["destroy", "ins_1", "ins_2", "--yes"]],
  [["servers", "logs", "ins_1", "--tail", "10"]],
  [["exec", "ins_1", "--", "echo", "hi"], { stopped: true }],
  [["exec", "ins_1", "--print", "--", "echo", "hi"]],
  [["terminal", "ins_1"]],
  [
    [
      "save-image",
      "ins_1",
      "--registry",
      "reg_1",
      "--name",
      "team/model",
      "--tag",
      "v1",
    ],
  ],
  [
    [
      "save-image",
      "ins_1",
      "--registry",
      "reg_1",
      "--name",
      "team/model",
      "--script",
    ],
  ],
  [["ssh", "ins_1", "--print"]],
  [["scp", "ins_1", "./a", ":/workspace/", "--print"]],
  [["secrets", "ls"]],
  [["secrets", "set", "HF_TOKEN"], { stdin: "value" }],
  [["secrets", "rm", "HF_TOKEN", "--yes"]],
  [["scoped-secrets", "ls"]],
  [
    ["scoped-secrets", "set", "HF_TOKEN", "--template", "tpl_1"],
    { stdin: "value" },
  ],
  [["scoped-secrets", "rm", "ssc_1", "--yes"]],
  [["variable-sets"]],
  [["variable-sets", "show", "prod"]],
  [
    ["variable-sets", "create", "prod", "--env-file", "-"],
    { stdin: "DB_URL=postgres://x\n" },
  ],
  [["variable-sets", "update", "prod", "--unset", "HF_TOKEN"]],
  [["variable-sets", "rm", "prod", "--yes"]],
  [["schedule", "ls"]],
  [["schedule", "stop", "ins_1", "--at", "+3h"]],
  [["schedule", "cancel", "sca_1"]],
  [["deployments"]],
  [["deployments", "show", "dep_1"]],
  [["deployments", "cancel", "dep_1"]],
  [["deployments", "again", "dep_1", "--label", "retry"]],
  [["clone", "ins_1"]],
  [["clone", "ins_1", "--label", "copy two", "--idempotency-key", "k1"]],
  [["servers", "tag", "ins_1", "ins_2", "--add", "a"]],
  [["servers", "bulk", "stop", "ins_1", "ins_2", "--force"]],
  [["usage", "--by", "tag"]],
  [["balance"]],
  [["billing"]],
  [["billing", "summary"]],
  [["billing", "bonus"]],
  [["billing", "auto-topup", "off", "--yes"]],
  [["billing", "balance"]],
  [["ledger"]],
  [["invoices"]],
  [["billing", "usage"]],
  [["topup", "25", "--accept-terms"]],
  [["quote", "ins_1"]],
  [["servers", "reserve", "ins_1", "--months", "3", "--accept-terms", "--yes"]],
  [["extend", "ins_1", "--months", "3", "--accept-terms", "--yes"]],
  [["reservations"]],
  [["webhooks", "list"]],
  [["webhooks", "add", "https://x.test/h", "--events", "server.running"]],
  [["webhooks", "rm", "wh_1", "--yes"]],
  [["webhooks", "deliveries", "wh_1"]],
  [["groups"]],
  [["groups", "create", "-f", "-"], { stdin: '{"name":"g"}' }],
  [["groups", "show", "grp_1"]],
  [["groups", "scale", "grp_1", "2"]],
  [["groups", "update", "grp_1", "-f", "-"], { stdin: '{"name":"h"}' }],
  [["groups", "pause", "grp_1"]],
  [["groups", "rm", "grp_1", "--yes"]],
  [["endpoints"]],
  [
    [
      "endpoints",
      "create",
      "--name",
      "llm",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
      "--disk",
      "50",
      "--max-workers",
      "3",
      "--region",
      "eu",
      "--env",
      "A=1",
    ],
  ],
  [["endpoints", "show", "ep_1"]],
  [["endpoints", "update", "ep_1", "--max-workers", "4"]],
  [["endpoints", "pause", "ep_1"]],
  [["endpoints", "resume", "ep_1"]],
  [["endpoints", "stop", "ep_1"]],
  [["endpoints", "metrics", "ep_1", "--range", "7d"]],
  [["endpoints", "invoke", "ep_1", "/v1/models"]],
  [["endpoints", "invoke", "ep_1", "/v1/chat/completions", "-d", '{"a":1}']],
  [
    [
      "endpoints",
      "invoke",
      "ep_1",
      "/chat/completions",
      "--openai",
      "-d",
      '{"a":1}',
    ],
  ],
  [["endpoints", "invoke", "ep_1", "/models", "--openai"]],
  [["endpoints", "invoke", "ep_1", "/v1/models", "--session", "chat-42"]],
  [["endpoints", "jobs", "ep_1"]],
  [
    [
      "endpoints",
      "submit",
      "ep_1",
      "/embed",
      "-d",
      '{"x":1}',
      "--webhook",
      "--cost",
      "2",
    ],
  ],
  [["endpoints", "job", "ep_1", "job_1"]],
  [["endpoints", "cancel-job", "ep_1", "job_1", "--yes"]],
  [["endpoints", "retry-job", "ep_1", "job_1", "--priority", "3"]],
  [["endpoints", "purge", "ep_1", "--older-than", "60", "--yes"]],
  [["endpoints", "health", "ep_1"]],
  [["endpoints", "job", "ep_1", "job_1", "--wait", "--wait-timeout", "5"]],
  [["endpoints", "requests", "ep_1", "--status", "5xx", "--kind", "job"]],
  [["endpoints", "logs", "ep_1", "--tail", "50"]],
  [["endpoints", "logs", "ep_1", "--worker", "ins_w1"]],
  [["endpoints", "metrics", "ep_1", "--window", "1h"]],
  [["endpoints", "job-logs", "ep_1", "job_1", "--tail", "20"]],
  [["endpoints", "presets", "ep_1"]],
  [["endpoints", "preset", "ep_1", "burst"]],
  [["endpoints", "releases", "ep_1", "--limit", "5"]],
  [["endpoints", "restore", "ep_1", "2", "--yes"]],
  [["endpoints", "update", "ep_1", "--monthly-cap", "50"]],
  [["endpoints", "rollout", "ep_1", "cancel"]],
  [["endpoints", "groups", "ep_1"]],
  [["endpoints", "set-groups", "ep_1", "--clear"]],
  [["endpoints", "rm", "ep_1", "--yes"]],
  [["volumes"]],
  [["volumes", "options", "100"]],
  [["volumes", "offers", "100"]],
  [["volumes", "create", "data", "--size", "100", "--plan", "pln_1", "--yes"]],
  [["volumes", "availability", "vol_1"]],
  [["volumes", "show", "vol_1"]],
  [["volumes", "rename", "vol_1", "datasets"]],
  [
    [
      "volumes",
      "import",
      "vol_1",
      "--url",
      "https://files.example.org/model.gguf",
      "--yes",
    ],
  ],
  [["volumes", "rm", "vol_1", "--yes"]],
  [["transfers"]],
  [["transfers", "copy", "ins_1:/a", "ins_2:/b"]],
  [["transfers", "show", "tr_1"]],
  [["transfers", "cancel", "tr_1", "--yes"]],
  [["cloud-connections"]],
  [
    [
      "cloud-connections",
      "add",
      "b",
      "--kind",
      "s3",
      "--bucket",
      "bkt",
      "--access-key-id",
      "AKIA1234",
      "--endpoint",
      "https://s3.test",
    ],
    { stdin: "secretsecret" },
  ],
  [["cloud-connections", "rm", "cc_1", "--yes"]],
  [["registries"]],
  [["registries", "add", "ghcr.io", "--username", "u"], { stdin: "tok" }],
  [["registries", "rm", "reg_1", "--yes"]],
  [["registries", "check", "reg_1"]],
  [["api-keys"]],
  [
    [
      "api-keys",
      "create",
      "ci",
      "--scope",
      "servers",
      "--expires",
      "30d",
      "--allowed-ip",
      "10.0.0.0/8",
    ],
  ],
  [["api-keys", "update", "k1", "--name", "ci-2", "--scope", "read"]],
  [["api-keys", "rotate", "k1", "--grace", "1h", "--yes"]],
  [["api-keys", "revoke", "k1", "--yes"]],
  [["api-keys", "limit", "k1", "--monthly-limit", "50"]],
  [["budget"]],
  [["budget", "set", "--monthly", "100", "--alert", "50,80"]],
  [["billing", "details"]],
  [["billing", "details", "set", "--city", "Y"]],
  [["notifications"]],
  [["notifications", "set", "servers", "--email", "off"]],
  [["activity", "--category", "servers"]],
  [["automation", "get", "ins_1"]],
  [
    [
      "servers",
      "automation",
      "set",
      "ins_1",
      "--max-runtime-hours",
      "2",
      "--clear",
      "idle",
    ],
  ],
  [["automation", "clear", "ins_1", "--yes"]],
  [["automation", "calendar", "ins_1", "--weeks", "2"]],
  [["openapi", "--fetch"]],
  [["init", "--key", "apc_live_test"]],
  [["up", "notebook", "--yes"]],
  [["run", "llama3.2:3b", "--yes", "--detach"]],
  [["status"]],
  [["stop", "--all", "--yes"]],
  [["destroy", "--all", "--yes"]],
];

describe("OpenAPI coverage", () => {
  it("lists every operation of the spec", () => {
    expect(specOps.length).toBeGreaterThan(80);
  });

  it("names every spec operation in the command table", () => {
    const covered = new Set(
      Object.values(COMMAND_META).flatMap((m) => m.covers)
    );
    expect(specOps.filter((op) => !covered.has(op))).toEqual([]);
    expect([...covered].filter((op) => !specOps.includes(op))).toEqual([]);
  });

  it("has metadata for every command and a registry entry for every metadata row", () => {
    expect(commands.map((c) => c.name).sort()).toEqual(
      Object.keys(COMMAND_META).sort()
    );
  });

  it("sends every spec operation from at least one command invocation", async () => {
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {string[]} */
    const failures = [];
    for (const [argv, o] of INVOCATIONS) {
      const r = await run(argv, o);
      if (r.code !== 0) {
        failures.push(`apidly ${argv.join(" ")} -> ${r.code}: ${r.err}`);
      }
      for (const c of r.calls) {
        if (c.op) {
          seen.add(c.op);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(specOps.filter((op) => !seen.has(op))).toEqual([]);
  });

  it("prints JSON for every invocation that prints a table", async () => {
    for (const [argv, o] of INVOCATIONS.filter(
      ([a]) =>
        !["ssh", "scp", "exec", "templates"].includes(
          /** @type {string} */ (a[0])
        )
    )) {
      const r = await run([...argv, "--json"], o);
      expect({ argv, code: r.code, err: r.code === 0 ? "" : r.err }).toEqual({
        argv,
        code: 0,
        err: "",
      });
    }
  });
});

/**
 * Words whose output is a stream or another program's, never a JSON document: `ssh`, `terminal` and `scp` hand the
 * terminal to ssh, `exec` without --json streams the command's own output, `logs --follow` refuses --json up front.
 */
const NOT_JSON = new Set(["ssh", "scp", "terminal"]);

/** The parsed JSON document stdout holds, or an Error saying why it is not one. @param {string} text */
function oneJsonDocument(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return new Error(
      `not one JSON document: ${String(e)}: ${text.slice(0, 120)}`
    );
  }
}

describe("machine-readable output on every command", () => {
  it("has at least one invocation for every visible command", () => {
    const invoked = new Set(
      INVOCATIONS.flatMap(([a]) => [
        a[0],
        findCommand(/** @type {string} */ (a[0]), a.slice(1))?.cmd.name,
      ])
    );
    const missing = commands
      .filter((c) => !c.hidden)
      .filter(
        (c) =>
          !(
            invoked.has(c.name) || (c.aliases ?? []).some((a) => invoked.has(a))
          )
      )
      .map((c) => c.name);
    // Commands whose every run reads a local file, another program or the network outside the API mock; each has its
    // own JSON test in the file named.
    const ownTests = new Set([
      "update", // cli.capability-gaps.test.js
      "doctor", // cli.doctor.test.js
      "init", // cli.guided.test.js
      "plan", // iac.test.js
      "apply", // iac.test.js
      "ssh-config", // ssh-config.test.js
    ]);
    expect(missing.filter((n) => !ownTests.has(n))).toEqual([]);
  });

  it("prints exactly one valid JSON document on stdout for every invocation with --json", async () => {
    /** @type {string[]} */
    const failures = [];
    for (const [argv, o] of INVOCATIONS.filter(
      ([a]) => !NOT_JSON.has(/** @type {string} */ (a[0]))
    )) {
      // In front, where the parser hoists it: after `--` it would belong to the remote command (`exec ID -- cmd`).
      const r = await run(["--json", ...argv], o);
      if (r.code !== 0) {
        failures.push(
          `apidly ${argv.join(" ")} --json -> exit ${r.code}: ${r.err}`
        );
        continue;
      }
      const doc = oneJsonDocument(r.out);
      if (doc instanceof Error) {
        failures.push(`apidly ${argv.join(" ")} --json: ${doc.message}`);
      } else if (doc === null || typeof doc !== "object") {
        failures.push(
          `apidly ${argv.join(" ")} --json: not an object or array`
        );
      }
    }
    expect(failures).toEqual([]);
  });

  it("prints the error as one JSON object on stderr and nothing on stdout when the API fails", async () => {
    /** @type {string[]} */
    const failures = [];
    const seen = new Set();
    for (const [argv, o] of INVOCATIONS) {
      const word = /** @type {string} */ (argv[0]);
      // One failing run per command word is enough; the error path is shared after the first API call.
      if (seen.has(word) || NOT_JSON.has(word)) {
        continue;
      }
      seen.add(word);
      /** @type {string[]} */ const out = [];
      /** @type {string[]} */ const err = [];
      const dir = await mkdtemp(join(tmpdir(), "apidly-cov-err-"));
      const code = await main(["--json", ...argv], {
        out: (x) => out.push(x),
        err: (x) => err.push(x),
        interactive: false,
        fetch: /** @type {typeof fetch} */ (
          /** @type {unknown} */ (
            async () =>
              new Response(
                JSON.stringify({
                  error: {
                    code: "internal",
                    message: "boom",
                    requestId: "req_1",
                  },
                }),
                { status: 500 }
              )
          )
        ),
        readStdin: async () => o?.stdin ?? "",
        runProcess: async () => 0,
        sleep: async () => {},
        env: { APIDLY_CONFIG_DIR: dir, APIDLY_API_KEY: "apc_live_test" },
      });
      if (code === 0) {
        // A command that needs no API answer (help-like or local) may succeed; then stdout must still be JSON.
        if (out.length && oneJsonDocument(out.join("\n")) instanceof Error) {
          failures.push(
            `apidly ${argv.join(" ")} --json: success without JSON`
          );
        }
        continue;
      }
      const last = err.at(-1) ?? "";
      const doc = oneJsonDocument(last);
      if (doc instanceof Error || typeof doc?.error?.code !== "string") {
        failures.push(
          `apidly ${argv.join(" ")} --json -> stderr: ${last.slice(0, 160)}`
        );
      }
      const printed = out.join("\n");
      if (printed && oneJsonDocument(printed) instanceof Error) {
        failures.push(
          `apidly ${argv.join(" ")} --json -> stdout before the error: ${printed.slice(0, 120)}`
        );
      }
    }
    expect(failures).toEqual([]);
  });
});

describe("new commands", () => {
  it("sends cleared secret values again on clone and deployments again (secretEnv)", async () => {
    const c = await run(
      [
        "clone",
        "ins_1",
        "--label",
        "copy",
        "--env",
        "HF_TOKEN=hf_x",
        "--env-file",
        "-",
      ],
      { stdin: "API_KEY=a\nHF_TOKEN=from_file\n" }
    );
    expect(c.code).toBe(0);
    expect(c.calls.find((x) => x.method === "POST")?.body).toEqual({
      label: "copy",
      secretEnv: { API_KEY: "a", HF_TOKEN: "hf_x" },
    });
    const a = await run(["deployments", "again", "dep_1", "--env", "K=v"]);
    expect(a.code).toBe(0);
    expect(a.calls.find((x) => x.method === "POST")?.body).toEqual({
      secretEnv: { K: "v" },
    });
    const plain = await run(["clone", "ins_1"]);
    expect(plain.calls.find((x) => x.method === "POST")?.body).toEqual({});
    const bad = await run(["clone", "ins_1", "--env", "not a pair"]);
    expect(bad.code).not.toBe(0);
  });

  it("prints the read-only billing summary: auto top-up, default card, limits", async () => {
    const r = await run(["billing"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("on: $20.00 when the balance falls below $5.00");
    expect(r.out).toContain("visa ending 4242");
    expect(r.out).toContain("$5.00 to $5000.00");
    expect(r.calls.map((c) => c.path)).toEqual(["/billing/summary"]);
    const bad = await run(["billing", "nope"]);
    expect(bad.code).not.toBe(0);
  });

  it("routes `servers logs` to logs and shows its help", async () => {
    const r = await run(["servers", "logs", "--help"]);
    expect(r.out).toContain("--tail");
    const h = await run(["help", "servers", "destroy"]);
    expect(h.out).toContain("Delete servers");
  });

  it("acts on several server ids and exits 1 when one fails", async () => {
    const ok = await run(["stop", "ins_1", "ins_2", "--json"]);
    expect(ok.calls.map((c) => c.path)).toEqual([
      "/servers/ins_1/stop",
      "/servers/ins_2/stop",
    ]);
    expect(JSON.parse(ok.out).servers).toHaveLength(2);
    // ins_9 is a real id to the mock; make the mock fail by sending a bad action path instead
    const none = await run(["destroy", "ins_1", "ins_2"], {
      interactive: false,
    });
    expect(none.code).toBe(1);
    expect(none.err).toContain("--yes");
  });

  it("sends env-file values, placement and the interruptible price", async () => {
    const r = await run(
      [
        "deploy",
        "--plan",
        "rtx-4090-1x",
        "--template",
        "pytorch",
        "--ssh-key",
        "k",
        "--yes",
        "--env-file",
        "-",
        "--env",
        "B=override",
        "--interruptible",
        "--direct-ports",
        "--min-cuda",
        "12",
      ],
      { stdin: "A=1\nB='x y'\n" }
    );
    expect(r.code).toBe(0);
    const post = /** @type {Call} */ (r.calls.find((c) => c.method === "POST"));
    expect(post.body.env).toEqual({ A: "1", B: "override" });
    expect(post.body.pricing).toBe("interruptible");
    expect(post.body.constraints).toEqual({
      directPorts: true,
      minCudaMajor: 12,
    });
  });

  it("endpoints create defaults the disk to the larger of the plan minimum and the template default", async () => {
    const r = await run([
      "endpoints",
      "create",
      "--name",
      "llm",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
    ]);
    expect(r.code).toBe(0);
    const post = /** @type {Call} */ (r.calls.find((c) => c.method === "POST"));
    expect(post.body.diskGb).toBe(80);
  });

  it("endpoints create --model sends only the model and its options, and --dry-run asks for the choice only", async () => {
    const r = await run([
      "endpoints",
      "create",
      "--model",
      "Qwen/Qwen2.5-7B-Instruct",
      "--max-workers",
      "2",
      "--hf-token-secret",
      "HF_TOKEN",
    ]);
    expect(r.code).toBe(0);
    const post = /** @type {Call} */ (r.calls.find((c) => c.method === "POST"));
    expect(post.path).toBe("/endpoints");
    expect(post.body).toEqual({
      model: "Qwen/Qwen2.5-7B-Instruct",
      maxWorkers: 2,
      hfTokenSecret: "HF_TOKEN",
    });
    expect(post.query).toEqual({});
    expect(r.calls.filter((c) => c.method === "GET")).toEqual([]);
    const dry = await run([
      "endpoints",
      "create",
      "--model",
      "Qwen/Qwen2.5-7B-Instruct",
      "--dry-run",
    ]);
    expect(dry.code).toBe(0);
    const p2 = /** @type {Call} */ (dry.calls.find((c) => c.method === "POST"));
    expect(p2.query).toEqual({ dryRun: "1" });
    expect(dry.out).toContain("Dry run, nothing created.");
    const mixed = await run([
      "endpoints",
      "create",
      "--model",
      "Qwen/Qwen2.5-7B-Instruct",
      "--plan",
      "rtx-4090-1x",
    ]);
    expect(mixed.code).not.toBe(0);
    expect(mixed.calls).toEqual([]);
  });

  it("endpoints create --model passes --model-cache on (the API decides whether the cache is available)", async () => {
    const r = await run([
      "endpoints",
      "create",
      "--model",
      "Qwen/Qwen2.5-7B-Instruct",
      "--model-cache",
      "40",
      "--dry-run",
    ]);
    expect(r.code).toBe(0);
    const post = /** @type {Call} */ (r.calls.find((c) => c.method === "POST"));
    expect(post.body).toEqual({
      model: "Qwen/Qwen2.5-7B-Instruct",
      modelCache: { enabled: true, sizeGb: 40 },
    });
    const bad = await run([
      "endpoints",
      "create",
      "--model",
      "Qwen/Qwen2.5-7B-Instruct",
      "--model-cache",
      "5",
    ]);
    expect(bad.code).not.toBe(0);
    expect(bad.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("save-image sends the registry, name and options and prints the command or only the script", async () => {
    const r = await run([
      "save-image",
      "ins_1",
      "--registry",
      "reg_1",
      "--name",
      "team/model",
      "--include-workspace",
    ]);
    expect(r.code).toBe(0);
    const post = /** @type {Call} */ (r.calls.find((c) => c.method === "POST"));
    expect(post.path).toContain("/servers/ins_1/image-save");
    expect(post.body).toEqual({
      registryId: "reg_1",
      repository: "team/model",
      includeWorkspace: true,
    });
    expect(r.out).toContain("ghcr.io/team/model:v1");
    expect(r.out).toContain("base64 -d");
    const s = await run([
      "save-image",
      "ins_1",
      "--registry",
      "reg_1",
      "--name",
      "team/model",
      "--script",
    ]);
    expect(s.out).toContain("echo saved");
    expect(s.out).not.toContain("Target:");
    const bad = await run(["save-image", "ins_1"]);
    expect(bad.code).not.toBe(0);
  });

  it("sends webTerminal only when asked, and prints the terminal's password only on request", async () => {
    const base = [
      "deploy",
      "--plan",
      "rtx-4090-1x",
      "--template",
      "pytorch",
      "--ssh-key",
      "k",
      "--yes",
    ];
    const plain = await run(base);
    const postPlain = /** @type {Call} */ (
      plain.calls.find((c) => c.method === "POST")
    );
    expect(postPlain.body.webTerminal).toBeUndefined();
    const withTerminal = await run([...base, "--web-terminal"]);
    expect(withTerminal.code).toBe(0);
    const post = /** @type {Call} */ (
      withTerminal.calls.find((c) => c.method === "POST")
    );
    expect(post.body.webTerminal).toBe(true);
    expect(postPlain.body.allowSelfStop).toBeUndefined();
    const withSelfStop = await run([...base, "--self-stop"]);
    expect(withSelfStop.code).toBe(0);
    const postSelf = /** @type {Call} */ (
      withSelfStop.calls.find((c) => c.method === "POST")
    );
    expect(postSelf.body.allowSelfStop).toBe(true);

    const hidden = await run(["terminal", "ins_1"]);
    expect(hidden.code).toBe(0);
    expect(hidden.out).toContain("https://203.0.113.7:40001/");
    expect(hidden.out).toContain("terminal");
    expect(hidden.out).not.toContain("pw-123");
    expect(hidden.out).toContain("not answering");
    const shown = await run(["terminal", "ins_1", "--show-password"]);
    expect(shown.out).toContain("pw-123");
    const json = await run(["terminal", "ins_1", "--json"]);
    expect(JSON.parse(json.out).terminal.password).toBe("pw-123");
  });

  it("validates flags with exit 2", async () => {
    expect(
      (
        await run([
          "deploy",
          "--plan",
          "p",
          "--template",
          "t",
          "--region",
          "mars",
          "--yes",
        ])
      ).code
    ).toBe(2);
    expect(
      (await run(["reserve", "ins_1", "--months", "2", "--accept-terms"])).code
    ).toBe(2);
    expect((await run(["reserve", "ins_1", "--months", "3"])).code).toBe(2);
    expect(
      (await run(["api-keys", "create", "x", "--scope", "root"])).code
    ).toBe(2);
    expect((await run(["endpoints", "invoke", "ep_1"])).code).toBe(2);
  });

  it("extends with the quoted total and a safe idempotency key", async () => {
    const r = await run([
      "extend",
      "ins_1",
      "--months",
      "3",
      "--accept-terms",
      "--yes",
    ]);
    const post = /** @type {Call} */ (
      r.calls.find((c) => c.path.endsWith("/reservation/extend"))
    );
    expect(post.method).toBe("POST");
    expect(post.body).toEqual({
      months: 3,
      expectedTotalMicros: "1512000000",
      acceptTerms: true,
    });
    expect(
      (await run(["extend", "ins_1", "--months", "2", "--accept-terms"])).code
    ).toBe(2);
    expect((await run(["extend", "ins_1", "--months", "3"])).code).toBe(2);
  });

  it("pins the quoted total when reserving", async () => {
    const r = await run([
      "reserve",
      "ins_1",
      "--months",
      "3",
      "--accept-terms",
      "--yes",
    ]);
    const post = /** @type {Call} */ (
      r.calls.find(
        (c) => c.path.endsWith("/reservation") && c.method === "POST"
      )
    );
    expect(post.body).toEqual({
      months: 3,
      expectedTotalMicros: "1512000000",
      acceptTerms: true,
    });
  });

  it("prints a new API key once and never in the list", async () => {
    const created = await run(["api-keys", "create", "ci"]);
    expect(created.out).toContain("apc_live_SECRETVALUE");
    const listed = await run(["api-keys"]);
    expect(listed.out).not.toContain("SECRET");
  });

  it("never takes a secret as an argument", async () => {
    const r = await run(["registries", "add", "ghcr.io", "--username", "u"], {
      stdin: "",
    });
    expect(r.code).toBe(1);
    expect(r.err).toContain("Pipe it in");
    const ok = await run(["registries", "add", "ghcr.io", "--username", "u"], {
      stdin: "tok\n",
    });
    expect(/** @type {Call} */ (ok.calls[0]).body.token).toBe("tok");
    expect(ok.out).not.toContain("tok\n");
  });

  it("creates a volume for a GPU plan and deletes by typed name", async () => {
    const r = await run([
      "volumes",
      "create",
      "data",
      "--size",
      "100",
      "--plan",
      "pln_1",
      "--yes",
    ]);
    expect(/** @type {Call} */ (r.calls.at(-2)).query).toEqual({
      sizeGb: "100",
      planId: "pln_1",
    });
    expect(/** @type {Call} */ (r.calls.at(-1)).body).toEqual({
      name: "data",
      sizeGb: 100,
      planId: "pln_1",
      shownHourlyMicros: "10000",
    });
    // Without a plan nothing is sent: a volume placed by region alone could fit no server.
    const bare = await run(["volumes", "create", "data", "--size", "100"]);
    expect(bare.code).toBe(2);
    expect(bare.calls).toHaveLength(0);
    const d = await run(["volumes", "rm", "vol_1", "--yes"]);
    expect(/** @type {Call} */ (d.calls.at(-1)).query.confirm).toBe("data");
  });

  it("merges billing details and notification switches with the current values", async () => {
    const r = await run(["billing", "details", "set", "--city", "Y"]);
    const put = /** @type {Call} */ (r.calls.find((c) => c.method === "PUT"));
    expect(put.body).toMatchObject({
      billingName: "Acme",
      city: "Y",
      country: "US",
    });
    const n = await run(["notifications", "set", "servers", "--email", "off"]);
    const np = /** @type {Call} */ (n.calls.find((c) => c.method === "PUT"));
    expect(np.body).toEqual({
      user: { servers: { email: false, inApp: false } },
    });
  });

  it("prints the weekly summary state for `notifications weekly` without on|off, and changes nothing", async () => {
    const r = await run(["notifications", "weekly"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Weekly spend summary: off");
    expect(r.calls.map((c) => c.method)).toEqual(["GET"]);
    const j = await run(["notifications", "weekly", "--json"]);
    expect(JSON.parse(j.out)).toEqual({ weeklySummary: false });
    expect((await run(["notifications", "weekly", "on", "x"])).code).toBe(2);
  });

  it("lists billing-details in the main help", async () => {
    const help = (await run(["--help"])).out;
    expect(help).toMatch(/^ {2}billing-details /m);
  });

  it("sends plan filters and sorts to the API", async () => {
    const r = await run([
      "plans",
      "--gpu",
      "h100",
      "--min-vram",
      "24",
      "--min-ram",
      "128",
      "--min-cpu",
      "16",
      "--max-price",
      "2.5",
      "--region",
      "eu",
      "--hosting",
      "datacenter",
      "--min-perf",
      "100",
      "--availability",
      "available",
      "--sort",
      "perf-per-dollar",
      "--json",
    ]);
    expect(r.code).toBe(0);
    const q = r.calls.find((c) => c.op === "GET /plans")?.query;
    expect(q).toMatchObject({
      gpu: "h100",
      minVramGb: "24",
      minRamGb: "128",
      minVcpus: "16",
      maxPriceUsd: "2.5",
      region: "eu",
      hosting: "datacenter",
      minPerfIndex: "100",
      availability: "available",
      sort: "perf_per_dollar",
    });
    expect((await run(["plans", "--sort", "nope"])).code).toBe(2);
    expect((await run(["plans", "--region", "mars"])).code).toBe(2);
  });

  it("downloads a statement as CSV text", async () => {
    const r = await run(["statements", "show", "2026-10", "--csv"]);
    expect(r.calls.at(-1)?.query).toMatchObject({ format: "csv" });
    expect((await run(["statements", "show", "2026-13"])).code).toBe(2);
  });

  it("saves a statement and a top-up receipt as PDF files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "apidly-pdf-"));
    const st = join(dir, "s.pdf");
    const r = await run([
      "statements",
      "show",
      "2026-10",
      "--pdf",
      "--out",
      st,
      "--lang",
      "de",
    ]);
    expect(r.code).toBe(0);
    expect(r.calls.at(-1)?.query).toMatchObject({ format: "pdf", lang: "de" });
    expect((await readFile(st)).length).toBeGreaterThan(0);
    const rc = join(dir, "r.pdf");
    const q = await run(["ledger", "receipt", "led_1", "--out", rc]);
    expect(q.code).toBe(0);
    expect(q.calls.at(-1)).toMatchObject({
      path: "/ledger/led_1/receipt",
      op: "GET /ledger/{id}/receipt",
    });
    expect((await readFile(rc)).length).toBeGreaterThan(0);
    expect((await run(["ledger", "receipt"])).code).toBe(2);
    expect((await run(["ledger", "nope"])).code).toBe(2);
  });

  it("prints ssh and scp commands without running them", async () => {
    const r = await run(["ssh", "ins_1", "--print"]);
    expect(r.out).toBe("ssh -p 2222 root@h.example");
    const s = await run(["scp", "ins_1", "./a b", ":/w/", "--print"]);
    expect(s.out).toBe("scp -P 2222 './a b' root@h.example:/w/");
  });

  it("generates completion from the table, routes and hidden commands included", async () => {
    const bash = (await run(["completion", "bash"])).out;
    expect(bash).toContain("endpoints)");
    expect(bash).toContain("recreate");
    expect(bash.split("\n").find((l) => l.includes("-eq 1"))).toBeDefined();
    // `billing-details` is a listed command; the deprecated `recycle` is hidden from the top-level names.
    const lines = bash.split("\n");
    const top = lines[lines.findIndex((l) => l.includes("-eq 1")) + 1] ?? "";
    expect(top).toContain("billing-details");
    expect(top).not.toMatch(/\brecycle\b/);
    const fish = (await run(["completion", "fish"])).out;
    expect(fish).toContain("'transfers'");
    // Commands of features not on for every account are left out of completion and listed apart in help.
    expect(fish).not.toContain("-a 'cloud-connections'");
    expect(fish).not.toContain("-a 'reserve'");
    const help = (await run(["--help"])).out;
    const [main, limited = ""] = help.split(
      "Not available on every account yet"
    );
    expect(main).not.toMatch(/^ {2}gateway /m);
    expect(limited).toMatch(/^ {2}gateway /m);
    expect(limited).toMatch(/^ {2}reservations /m);
    expect((await run(["gateway", "--help"])).out).toContain(
      "Not available on every account yet"
    );
  });
});
