// The vault step of `yaw-mcp import`: an inline credential is offered to the
// encrypted vault BEFORE the entry is written, so the plain value never
// reaches bundles.json. These tests pin what counts as a credential, the three
// answers (prompt / --yes / --no-vault), that nothing already in the vault is
// replaced, that a failed vault write leaves the import intact, and that no
// value is ever printed.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { looksLikeSecretToken } from "../foundry.js";
import { type ImportCommandOptions, runImport } from "../import-cmd.js";
import { findCredentialFields } from "../import-vault.js";
import { CONFIG_DIRNAME } from "../paths.js";
import { runSecrets } from "../secrets-cmd.js";
import { lock } from "../secrets-vault.js";

// A vault created here must never wait on a recovery-code confirmation, and
// the env passphrase must not leak in from the developer's shell.
let savedAiAgent: string | undefined;
let savedPassphrase: string | undefined;
beforeAll(() => {
  savedAiAgent = process.env.AI_AGENT;
  savedPassphrase = process.env.YAW_MCP_VAULT_PASSPHRASE;
  process.env.AI_AGENT = "import-vault.test";
  delete process.env.YAW_MCP_VAULT_PASSPHRASE;
});
afterAll(() => {
  if (savedAiAgent === undefined) delete process.env.AI_AGENT;
  else process.env.AI_AGENT = savedAiAgent;
  if (savedPassphrase !== undefined) process.env.YAW_MCP_VAULT_PASSPHRASE = savedPassphrase;
});

const PASS = "correct-horse-battery";
const GH_TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ012345";
const LIN_TOKEN = "lin_api_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

let synthHome: string;
let synthCwd: string;

beforeEach(() => {
  lock();
  synthHome = mkdtempSync(join(tmpdir(), "yaw-import-vault-"));
  synthCwd = mkdtempSync(join(synthHome, "cwd-"));
});

afterEach(() => {
  lock();
  rmSync(synthHome, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out: (s: string) => out.push(s),
    err: (s: string) => err.push(s),
    text: () => out.join(""),
    errText: () => err.join(""),
  };
}

function writeClaudeCode(content: unknown): string {
  const path = join(synthHome, ".claude.json");
  writeFileSync(path, JSON.stringify(content, null, 2));
  return path;
}

const bundlesPath = (): string => join(synthHome, CONFIG_DIRNAME, "bundles.json");
const vaultFile = (): string => join(synthHome, CONFIG_DIRNAME, "secrets.json");

function server(ns: string): Record<string, unknown> | undefined {
  const parsed = JSON.parse(readFileSync(bundlesPath(), "utf8")) as { servers: Array<Record<string, unknown>> };
  return parsed.servers.find((s) => s.namespace === ns);
}

/** A local server with a credential, a remote one with a bearer header, and
 *  one env value that is nobody's secret. */
const CLIENT = {
  mcpServers: {
    github: {
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: { GITHUB_TOKEN: GH_TOKEN, GH_HOST: "github.example.test" },
    },
    linear: { url: "https://mcp.linear.app/mcp", headers: { Authorization: `Bearer ${LIN_TOKEN}`, "X-Team": "eng" } },
  },
};

async function importClaude(extra: Partial<ImportCommandOptions> = {}) {
  const cap = capture();
  const result = await runImport({
    clientId: "claude-code",
    home: synthHome,
    cwd: synthCwd,
    keepOriginals: true,
    isTTY: false,
    env: { AI_AGENT: "import-vault.test" },
    out: cap.out,
    err: cap.err,
    ...extra,
  });
  return { result, out: cap.text(), err: cap.errText(), all: cap.text() + cap.errText() };
}

async function readBack(name: string): Promise<string | undefined> {
  lock();
  const out: string[] = [];
  const r = await runSecrets(
    { action: "get", name, passphrase: PASS, home: synthHome, json: true },
    { out: (s) => out.push(s), err: () => {} },
  );
  lock();
  if (r.exitCode !== 0) return undefined;
  return JSON.parse(out.join("").trim()).value as string;
}

describe("looksLikeSecretToken -- the one value rule", () => {
  it("matches a known prefix with real key material", () => {
    for (const v of [
      GH_TOKEN,
      "sk-proj-AbCdEf0123456789AbCdEf0123",
      `${"xoxb"}-123456789012-abcdefghijklmnop`,
      "AKIAIOSFODNN7EXAMPLE1",
    ]) {
      expect(looksLikeSecretToken(v), v).toBe(true);
    }
  });

  it("does not match ordinary config values, prefix-shaped or not", () => {
    for (const v of [
      "sk-learn",
      "pk_id",
      "/usr/local/bin/server",
      "github.example.test",
      "gpt-4o-mini",
      "true",
      "8080",
    ]) {
      expect(looksLikeSecretToken(v), v).toBe(false);
    }
  });
});

describe("findCredentialFields", () => {
  it("finds an env credential by NAME on a local server, and leaves its neighbours", () => {
    const found = findCredentialFields({ command: "npx", env: { GITHUB_TOKEN: "anything", GH_HOST: "h.test" } });
    expect(found.map((f) => [f.field, f.name, f.why])).toEqual([["env", "GITHUB_TOKEN", "name"]]);
  });

  it("finds a credential by VALUE under a name that gives nothing away", () => {
    const found = findCredentialFields({ command: "npx", env: { X_CONFIG: GH_TOKEN, MODE: "fast" } });
    expect(found.map((f) => [f.name, f.why])).toEqual([["X_CONFIG", "value"]]);
  });

  it("splits a header's scheme off, so only the token is the credential", () => {
    const found = findCredentialFields({
      type: "remote",
      url: "https://x.test/mcp",
      headers: { Authorization: `Bearer ${LIN_TOKEN}`, "X-Api-Key": "k-123" },
    });
    expect(found).toEqual([
      { field: "headers", name: "Authorization", scheme: "Bearer", value: LIN_TOKEN, why: "name" },
      { field: "headers", name: "X-Api-Key", scheme: undefined, value: "k-123", why: "name" },
    ]);
  });

  it("never touches a value that already carries a ${...} span, or a blank one", () => {
    const found = findCredentialFields({
      command: "npx",
      env: { API_KEY: "${secret:already}", OTHER_TOKEN: "${env:FROM_CLIENT}", EMPTY_TOKEN: "  " },
    });
    expect(found).toEqual([]);
  });

  it("reads headers on a remote entry and env on a local one, never the other", () => {
    expect(findCredentialFields({ type: "remote", url: "https://x.test", env: { API_KEY: "v" } } as never)).toEqual([]);
    expect(findCredentialFields({ command: "npx", headers: { Authorization: "Bearer v" } } as never)).toEqual([]);
  });
});

describe("runImport -- the vault offer", () => {
  it("--yes moves every credential, writes only references, and never prints a value", async () => {
    writeClaudeCode(CLIENT);
    const r = await importClaude({ vault: "yes", passphrase: PASS });
    expect(r.result.exitCode).toBe(0);
    expect(server("github")?.env).toEqual({
      GITHUB_TOKEN: "${secret:github_github_token}",
      GH_HOST: "github.example.test",
    });
    // The header keeps its scheme; only the token went to the vault.
    expect(server("linear")?.headers).toEqual({
      Authorization: "Bearer ${secret:linear_authorization}",
      "X-Team": "eng",
    });
    expect(await readBack("github_github_token")).toBe(GH_TOKEN);
    expect(await readBack("linear_authorization")).toBe(LIN_TOKEN);
    // No plaintext anywhere it could be read back from.
    const onDisk = readFileSync(bundlesPath(), "utf8");
    expect(onDisk).not.toContain(GH_TOKEN);
    expect(onDisk).not.toContain(LIN_TOKEN);
    expect(r.all).not.toContain(GH_TOKEN);
    expect(r.all).not.toContain(LIN_TOKEN);
    expect(r.out).toContain("moved 2 credential values into it");
    expect(r.out).toContain("github env.GITHUB_TOKEN -> ${secret:github_github_token}");
    // The closing hint names every key still holding a plain value (it has
    // always listed all of them, credential-named or not) -- and no longer
    // the two that are references now.
    expect(r.out).toContain("Credentials came across as plain values: GH_HOST.");
    expect(r.out).toContain("Header credentials came across as plain values: X-Team.");
  });

  it("--no-vault imports plain values and says so, without creating a vault", async () => {
    writeClaudeCode(CLIENT);
    const r = await importClaude({ vault: "no" });
    expect(r.result.exitCode).toBe(0);
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe(GH_TOKEN);
    expect(existsSync(vaultFile())).toBe(false);
    expect(r.out).toContain("Leaving 2 credential values as plain text in bundles.json (--no-vault).");
    expect(r.out).toContain("yaw-mcp set <server> env.KEY --secret");
  });

  it("off a terminal with no flag it moves nothing, and names --yes and the env var", async () => {
    writeClaudeCode(CLIENT);
    const r = await importClaude();
    expect(r.result.exitCode).toBe(0);
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe(GH_TOKEN);
    expect(existsSync(vaultFile())).toBe(false);
    expect(r.err).toContain("Not moving 2 credential values into the vault: there is no terminal to ask on");
    expect(r.err).toContain("--yes");
    expect(r.err).toContain("YAW_MCP_VAULT_PASSPHRASE");
    expect(r.all).not.toContain(GH_TOKEN);
  });

  it("asks on a terminal, and a bare Enter is NO", async () => {
    writeClaudeCode(CLIENT);
    const no = await importClaude({ isTTY: true, promptAnswer: "", passphrase: PASS });
    expect(no.result.exitCode).toBe(0);
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe(GH_TOKEN);
    expect(no.out).toContain("Left as plain values.");
    expect(existsSync(vaultFile())).toBe(false);
  });

  it("moves them on a yes", async () => {
    writeClaudeCode(CLIENT);
    const yes = await importClaude({ isTTY: true, promptAnswer: "y", passphrase: PASS });
    expect(yes.result.exitCode).toBe(0);
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe("${secret:github_github_token}");
    expect(await readBack("github_github_token")).toBe(GH_TOKEN);
  });

  it("a dry run names what it would offer and writes neither file", async () => {
    writeClaudeCode(CLIENT);
    const r = await importClaude({ dryRun: true, vault: "yes", passphrase: PASS });
    expect(r.result.exitCode).toBe(0);
    expect(r.out).toContain("Would offer to move 2 credential values into the encrypted vault");
    expect(r.out).toContain("github env.GITHUB_TOKEN -> ${secret:github_github_token}");
    expect(r.out).toContain("linear headers.Authorization -> ${secret:linear_authorization}");
    expect(r.all).not.toContain(GH_TOKEN);
    expect(existsSync(bundlesPath())).toBe(false);
    expect(existsSync(vaultFile())).toBe(false);
  });

  it("never replaces a secret the vault already holds: that key stays plain and is named", async () => {
    await runSecrets(
      { action: "set", name: "github_github_token", value: "someone-elses", passphrase: PASS, home: synthHome },
      { out: () => {}, err: () => {} },
    );
    writeClaudeCode(CLIENT);
    const r = await importClaude({ vault: "yes", passphrase: PASS });
    expect(r.result.exitCode).toBe(0);
    expect(r.err).toContain('the vault already has "github_github_token"');
    expect(await readBack("github_github_token")).toBe("someone-elses");
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe(GH_TOKEN);
    // The other one still moved.
    expect((server("linear")?.headers as Record<string, string>).Authorization).toBe(
      "Bearer ${secret:linear_authorization}",
    );
    expect(r.out).toContain("Moved 1 credential value into the vault;");
    expect(r.out).toContain("plain values: GITHUB_TOKEN, GH_HOST.");
  });

  it("keeps the plain value, and the import, when the vault write fails", async () => {
    // A vault that exists under ANOTHER passphrase: every write is refused.
    await runSecrets(
      { action: "set", name: "unrelated", value: "v", passphrase: "a-different-passphrase", home: synthHome },
      { out: () => {}, err: () => {} },
    );
    lock();
    writeClaudeCode(CLIENT);
    const r = await importClaude({ vault: "yes", passphrase: PASS });
    expect(r.result.exitCode).toBe(0);
    expect(r.err).toContain("Could not move github env.GITHUB_TOKEN into the vault");
    expect(r.err).toContain("imported as plain text");
    expect((server("github")?.env as Record<string, string>).GITHUB_TOKEN).toBe(GH_TOKEN);
    expect((server("linear")?.headers as Record<string, string>).Authorization).toBe(`Bearer ${LIN_TOKEN}`);
    expect(r.all).not.toContain(GH_TOKEN);
  });

  it("a second import keeps the stored reference instead of writing the plain value back", async () => {
    writeClaudeCode(CLIENT);
    await importClaude({ vault: "yes", passphrase: PASS });
    const first = readFileSync(bundlesPath(), "utf8");
    // The client config still holds the plain values (the originals were kept).
    const again = await importClaude();
    expect(again.result.exitCode).toBe(0);
    expect(again.out).toContain("keeps: env.GITHUB_TOKEN (bundles.json already holds the vault reference");
    expect(again.err).not.toContain("no terminal to ask on. Nothing was written");
    expect(JSON.parse(readFileSync(bundlesPath(), "utf8"))).toEqual(JSON.parse(first));
    expect(readFileSync(bundlesPath(), "utf8")).not.toContain(GH_TOKEN);
  });

  it("asks nothing and prints nothing when no value looks like a credential", async () => {
    mkdirSync(join(synthHome, CONFIG_DIRNAME), { recursive: true });
    writeClaudeCode({ mcpServers: { fs: { command: "npx", args: ["-y", "fs-mcp"], env: { ROOT: "/data" } } } });
    const r = await importClaude();
    expect(r.result.exitCode).toBe(0);
    // No offer, no refusal, no note: the step is silent when it finds nothing.
    expect(r.err).toBe("");
    expect(r.out).not.toContain("credential value");
    expect(existsSync(vaultFile())).toBe(false);
  });
});
