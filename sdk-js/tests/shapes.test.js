// Every response typedef in src/types.js against its schema in the OpenAPI snapshot: no key the API does not send, and
// every key the schema has (except shapes documented as a partial view). A new typedef must be added to a map below.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import snapshot from "./openapi.snapshot.json" with { type: "json" };

/** @type {any} */
const spec = snapshot;
const source = readFileSync(
  new URL("../src/types.js", import.meta.url),
  "utf8"
);

/** @param {string} path */
const ok = (path) =>
  `/paths/${path.replaceAll("~", "~0").replaceAll("/", "~1")}/get/responses/200/content/application~1json/schema`;

/** Typedef name -> JSON pointer of its schema (a bare name is `/components/schemas/<name>`). */
const EXACT = {
  TeamRole: "Role",
  ServerEvent: "Event",
  GpuBenchmarkMetric:
    "/components/schemas/GpuBenchmark/properties/metrics/items",
  WebhookDelivery: `${ok("/webhooks/{id}/deliveries")}/properties/deliveries/items`,
  EndpointModelCache: "/components/schemas/Endpoint/properties/modelCache",
  TopupBonus: `${ok("/billing/topup-bonus")}/properties/topupBonus`,
  BillingSummary: `${ok("/billing/summary")}/properties/summary`,
  PortableTemplate: ok("/templates/{id}/export"),
  OrgDefaults: `${ok("/organization/defaults")}/properties/defaults`,
};
/** Shapes documented as a part of a larger object. */
const SUBSET = {
  EndpointInfo: "Endpoint",
  CreateServerParams:
    "/paths/~1servers/post/requestBody/content/application~1json/schema",
};
/** Request options, query parameters and free-form objects: not response shapes. */
const UNCHECKED = new Set([
  "TemplateConstraints",
  "PlanListParamsExtra",
  "RequestOptions",
  "ClientOptions",
  "EndpointGroupInput",
  "EndpointJobInput",
]);

/** @param {string} pointer @returns {any} */
function at(pointer) {
  const p = pointer.startsWith("/")
    ? pointer
    : `/components/schemas/${pointer}`;
  return p
    .split("/")
    .slice(1)
    .reduce(
      (node, part) => node[part.replaceAll("~1", "/").replaceAll("~0", "~")],
      spec
    );
}

/** @param {any} schema @returns {Set<string>} */
function props(schema) {
  if (schema.$ref) {
    return props(at(schema.$ref.slice(1)));
  }
  const keys = new Set(Object.keys(schema.properties ?? {}));
  for (const k of ["allOf", "anyOf", "oneOf"]) {
    for (const part of schema[k] ?? []) {
      for (const key of props(part)) {
        keys.add(key);
      }
    }
  }
  return keys;
}

/** `@typedef {object} Name` blocks with their `@property` names. */
function typedefs() {
  /** @type {Map<string, Set<string>>} */
  const out = new Map();
  for (const block of source.match(/\/\*\*[\s\S]*?\*\//g) ?? []) {
    const name = block.match(/@typedef \{object\} (\w+)/)?.[1];
    if (name) {
      const keys = [
        ...block.matchAll(
          /@property \{(?:[^{}]|\{(?:[^{}]|\{[^{}]*\})*\})*\} \[?(\w+)/g
        ),
      ].map((m) => /** @type {string} */ (m[1]));
      out.set(name, new Set(keys));
    }
  }
  return out;
}

describe("typedefs match the OpenAPI snapshot", () => {
  it("parses the typedefs", () => {
    expect(typedefs().get("Server")?.has("status")).toBe(true);
  });

  it("every response typedef has the keys of its schema", () => {
    /** @type {string[]} */
    const problems = [];
    for (const [name, have] of typedefs()) {
      if (UNCHECKED.has(name)) {
        continue;
      }
      const pointer =
        /** @type {Record<string, string>} */ (EXACT)[name] ??
        /** @type {Record<string, string>} */ (SUBSET)[name] ??
        (spec.components.schemas[name] ? name : undefined);
      if (!pointer) {
        problems.push(
          `${name}: no schema mapped (add it to EXACT, SUBSET or UNCHECKED)`
        );
        continue;
      }
      const want = props(at(pointer));
      expect(want.size, `${name}: no properties at ${pointer}`).toBeGreaterThan(
        0
      );
      const extra = [...have].filter((k) => !want.has(k));
      if (extra.length) {
        problems.push(
          `${name}: keys the API does not send: ${extra.join(", ")}`
        );
      }
      const missing = [...want].filter((k) => !have.has(k));
      if (missing.length && !(name in SUBSET)) {
        problems.push(
          `${name}: keys missing from the typedef: ${missing.join(", ")}`
        );
      }
    }
    expect(problems).toEqual([]);
  });
});
