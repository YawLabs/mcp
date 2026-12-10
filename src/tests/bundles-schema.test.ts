// The shipped JSON Schema for bundles.json (schemas/yaw-mcp.bundles.v1.json).
// Editors fetch it over its raw GitHub URL, so it is a second, user-visible
// spelling of what the loader accepts. Pinned here against the loader's own
// constants so the two cannot drift on the parts this file documents:
// `extends`, the per-server `disabled`, and the namespace shape.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CURRENT_BUNDLES_SCHEMA_VERSION, GIT_COMMIT_RE, NAMESPACE_RE } from "../local-bundles.js";

const SCHEMA_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "schemas", "yaw-mcp.bundles.v1.json");

interface Prop {
  type?: string;
  enum?: unknown[];
  pattern?: string;
  minimum?: number;
  description?: string;
  $ref?: string;
  items?: Prop;
  required?: string[];
  additionalProperties?: boolean | Prop;
  properties?: Record<string, Prop>;
}

const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as Prop & {
  $id?: string;
  $defs?: Record<string, Prop>;
};
const server = schema.$defs?.server as Prop;

describe("shipped bundles.json JSON schema", () => {
  it("is served from the repo's raw URL under the versioned file name", () => {
    expect(schema.$id).toBe("https://raw.githubusercontent.com/YawLabs/mcp/main/schemas/yaw-mcp.bundles.v1.json");
    expect(schema.properties?.version?.minimum).toBe(CURRENT_BUNDLES_SCHEMA_VERSION);
  });

  it("stays permissive about unknown keys, as the loader and the writers are", () => {
    // The loader ignores unknown top-level keys and add/remove round-trip
    // unknown per-server ones; `false` here would flag files that load fine.
    expect(schema.additionalProperties).toBe(true);
    expect(server.additionalProperties).toBe(true);
    expect(schema.required).toEqual(["servers"]);
    expect(server.required).toEqual(["namespace"]);
  });

  it('declares extends as exactly "user", and says it is opt-in and pinned', () => {
    const ext = schema.properties?.extends;
    expect(ext?.enum).toEqual(["user"]);
    expect(ext?.description).toContain("opt-in");
    expect(ext?.description).toContain("fully replaces");
    expect(ext?.description).toContain("yaw-mcp trust");
  });

  it("declares the per-server disabled tombstone, and where it is honoured", () => {
    const disabled = server.properties?.disabled;
    expect(disabled?.type).toBe("boolean");
    expect(disabled?.description).toContain('"extends": "user"');
    expect(disabled?.description).toContain("ignored with a warning");
    expect(disabled?.description).toContain("isActive: false");
    // isActive is the other switch, and the two must not be confused.
    expect(server.properties?.isActive?.type).toBe("boolean");
    expect(server.properties?.isActive?.description).toContain("disabled");
  });

  it("uses the loader's own namespace and commit shapes", () => {
    expect(schema.$defs?.namespace?.pattern).toBe(NAMESPACE_RE.source);
    expect(server.properties?.namespace?.$ref).toBe("#/$defs/namespace");
    // The loader lowercases before testing, so the schema admits either case.
    const commit = new RegExp(server.properties?.git?.properties?.commit?.pattern ?? "$^");
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(GIT_COMMIT_RE.test(sha)).toBe(true);
    expect(commit.test(sha)).toBe(true);
    expect(commit.test(sha.toUpperCase())).toBe(true);
    expect(commit.test(sha.slice(0, 12))).toBe(false);
  });

  it("names the launch and settable fields the loader reads", () => {
    for (const key of [
      "id",
      "name",
      "description",
      "type",
      "transport",
      "command",
      "args",
      "env",
      "url",
      "headers",
      "git",
      "isActive",
      "disabled",
      "pinned",
      "runtime",
      "connectTimeoutMs",
      "complianceGrade",
    ]) {
      expect(server.properties, key).toHaveProperty(key);
    }
    expect(schema.properties?.defaultRuntime?.enum).toEqual(["oam", "node"]);
    expect(server.properties?.runtime?.enum).toEqual(["oam", "node"]);
    expect(server.properties?.type?.enum).toEqual(["local", "remote"]);
  });
});
