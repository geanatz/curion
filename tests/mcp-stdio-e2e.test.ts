import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
/**
 * Permanent tracked MCP stdio E2E test suite.
 *
 * Goal: exercise the real built MCP stdio server (`dist/index.js`)
 * over JSON-RPC and verify the public wire contract end-to-end.
 *
 * Why a real subprocess (not the in-process McpServer):
 *   - The stdio transport is the only transport the production
 *     entrypoint uses. The contracts in
 *     `tests/contracts.test.ts`, `tests/structured-content.test.ts`,
 *     `tests/strict-tool-input-schemas.test.ts`, and
 *     `tests/public-message-no-ids.test.ts` all drive the
 *     in-process `buildServer()` builder or the controllers
 *     directly. Those tests do not cover the JSON-RPC framing
 *     layer, the `initialize` handshake, the `tools/list` wire
 *     schema, or the stderr-only logging guarantee. This file
 *     closes that gap.
 *   - A regression in the stdio entrypoint, the logger's
 *     write-target, the SDK's input/output validation, the
 *     newline-delimited JSON framing, or the McpServer
 *     `registerCapabilities` path would slip past the
 *     in-process tests. This suite catches all of those.
 *
 * Local / offline / no external provider guarantee:
 *   - The server is spawned in an isolated temp cwd so the
 *     project-local `.curion/` lives under that temp dir and
 *     the test does not touch the repo root, the developer's
 *     `.env`, or any real on-disk state.
 *   - The server's env is restricted to a known-safe set
 *     (PATH, HOME, TMPDIR, NODE_*); every CURION_* provider
 *     key is removed so the provider adapter short-circuits
 *     to `missing-config` and never opens a socket. The
 *     recall pipeline that needs to traverse the provider
 *     path is reached by pre-seeding a single memory row
 *     into the project's `.curion/curion.sqlite` *before*
 *     the server starts, so the controller's relevance
 *     ranking finds a hit and the provider is consulted
 *     — but the adapter's `missing-config` early-return
 *     means no network is ever contacted.
 *   - The success-path round trip explicitly supplies dummy configuration
 *     and an ephemeral loopback-only fake provider; no external calls.
 *   - The pre-seeded memory uses a controller-safe
 *     summary that does not contain any secret-shaped
 *     fragment.
 *
 * Coverage scenarios (mapped to the user-approved list):
 *   1. `initialize` handshake returns server identity and
 *      capabilities (`serverInfo.name`, `serverInfo.version`,
 *      `capabilities.tools`, `protocolVersion`).
 *   2. `tools/list` returns exactly `remember` and `recall`.
 *   3. Both tools' `inputSchema` expose only `text`, with
 *      `required: ["text"]` and `additionalProperties: false`.
 *   4. Both tools' `outputSchema` are strict objects with a
 *      `status` enum covering every user-approved variant.
 *   5. `recall` against an empty DB returns text
 *      `"No relevant memory found."` and
 *      `structuredContent: { status: "no_memory" }`, with
 *      no ids, no `message` field, no `Note:` prefix.
 *   6. `recall` with a secret-shaped query returns text
 *      `"Rejected: ..."` and
 *      `structuredContent: { status: "rejected", reason }`,
 *      the secret fragment must not appear in the response,
 *      the `recall` provider must not be called (we assert
 *      by structural property: the `text` and `structured`
 *      surface both lack a `notes`/`answer` field).
 *   7. `recall` with an unknown extra top-level key is
 *      rejected at the SDK boundary with `isError: true`
 *      and no `structuredContent` payload.
 *   8. `remember` with a vague input returns
 *      `structuredContent: { status: "rejected", reason }`
 *      and no raw echo of the input.
 *   9. `remember` with an unknown extra top-level key is
 *      rejected at the SDK boundary with `isError: true`.
 *  10. stdout carries only newline-delimited JSON-RPC
 *      frames; all logging travels on stderr. We verify
 *      this by capturing both streams and asserting that
 *      the only stdout content is parseable JSON-RPC
 *      messages, while stderr contains at least one
 *      `[curion]` log line.
 *  11. Optional: `provider_error` path is reached by
 *      pre-seeding one memory row and querying for a
 *      term that matches the row's summary, in a
 *      no-API-key env. The provider adapter's
 *      `missing-config` short-circuit is local — no
 *      network — and the public surface is
 *      `structuredContent: { status: "provider_error",
 *      reason }`.
 *
 * Additional coverage:
 *   - The success-path round trip below uses an isolated
 *     loopback-only fake provider, not a real provider.
 *   - The `clarification_needed` path on `remember` remains
 *     covered by in-process tests.
 *
 * The tests are sequential within the file. They are
 * stable: no live network, no real API keys, and each
 * test cleans up its temp dir and its subprocess. The
 * cumulative runtime is bounded by the cold-start cost of
 * `node dist/index.js` (one process per test) plus the
 * JSON-RPC round-trips — well under a few seconds on a
 * developer laptop.
 */
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { initStorage, insertMemoryRecord } from "../src/storage/storage.ts";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");
const SERVER_ENTRY = path.join(REPO_ROOT, "dist", "index.js");

// ---------------------------------------------------------------------------
// JSON-RPC client helpers
// ---------------------------------------------------------------------------

/**
 * A single JSON-RPC message. We keep this minimal — only the
 * fields the test code reads. The server returns standard
 * `result` / `error` envelopes; notifications carry no `id`.
 */
type JsonRpcId = number | string;
type JsonRpcMessage = {
  jsonrpc?: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

interface PendingRequest {
  resolve: (msg: JsonRpcMessage) => void;
  reject: (err: Error) => void;
}

/**
 * A connected MCP stdio client. Wraps a child process running
 * `dist/index.js`, frames writes as newline-delimited JSON,
 * and routes responses to the matching pending request by
 * `id`. Notifications (no `id`) are dispatched to a
 * notification handler. stderr is captured verbatim so the
 * suite can assert the "logs on stderr, not stdout"
 * invariant.
 */
class StdioMcpClient {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<JsonRpcId, PendingRequest>();
  private nextId = 1;
  private buffer = "";
  private stdoutLines: string[] = [];
  private stderrChunks: string[] = [];
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private notificationHandler: ((msg: JsonRpcMessage) => void) | null = null;
  private closed = false;
  /** Temp HOME directory for the subprocess, so ~/.curion/registry.json is hermetic. */
  private tmpHome: string | null = null;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    const rlOut = readline.createInterface({ input: child.stdout });
    rlOut.on("line", (line) => this.handleStdoutLine(line));
    const rlErr = readline.createInterface({ input: child.stderr });
    rlErr.on("line", (line) => {
      this.stderrChunks.push(line);
    });
    child.on("exit", (code, signal) => {
      this.exitInfo = { code, signal };
      // Reject any outstanding requests so the test sees a
      // clean failure instead of a hang.
      for (const [, p] of this.pending) {
        p.reject(new Error(`server exited before responding (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
    child.on("error", (err) => {
      for (const [, p] of this.pending) {
        p.reject(err);
      }
      this.pending.clear();
    });
  }

  /**
   * Spawn the real built server in `cwd`, with `env` exposed
   * to the child. The default `env` strips every CURION_*
   * provider key so the test is hermetic.
   *
   * The subprocess HOME is set to an isolated temp directory so
   * `~/.curion/registry.json` (written by the registry module)
   * is never the developer's real registry. The temp HOME is
   * cleaned up when the client is closed.
   */
  static async start(opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    serverEntry?: string;
  }): Promise<StdioMcpClient> {
    const entry = opts.serverEntry ?? SERVER_ENTRY;
    if (!fs.existsSync(entry)) {
      throw new Error(`server entry not found at ${entry}; run \`npm run build\` first`);
    }
    // Create an isolated HOME for the subprocess so the global
    // registry at ~/.curion/ is never touched.
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "curion-mcp-e2e-home-"));

    const env = opts.env ?? StdioMcpClient.isolatedEnv();
    // Always override HOME so the subprocess uses the temp dir.
    env.HOME = tmpHome;

    const child = spawn(process.execPath, [entry], {
      cwd: opts.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const client = new StdioMcpClient(child);
    client.tmpHome = tmpHome;
    // Wait for the very first stderr line (the
    // `[curion] ... starting` info log) so we know the
    // server is up and listening on stdin. This is a
    // signal-only check; we do not block forever — if the
    // server never logs, the subsequent request will time
    // out and fail loudly.
    await client.waitForFirstStderrLine(5_000);
    return client;
  }

  /**
   * Build a hermetic env for the child: every CURION_*
   * provider key is removed so the provider adapter
   * short-circuits to `missing-config` and never opens
   * a socket. PATH / HOME / TMPDIR / NODE_* are kept so
   * `node` can resolve and load modules.
   */
  static isolatedEnv(parentEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    const allowed = new Set([
      "PATH",
      "SystemRoot",
      "WINDIR",
      "COMSPEC",
      "PATHEXT",
      "TMP",
      "TEMP",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "TZ",
    ]);
    for (const [k, v] of Object.entries(parentEnv)) {
      if (v === undefined) continue;
      if (allowed.has(k)) env[k] = v;
    }
    // Force a deterministic log level: `info` so the
    // cold-start `starting` line is emitted on stderr
    // (the test asserts stderr is non-empty).
    env.CURION_LOG_LEVEL = "info";
    return env;
  }

  onNotification(handler: (msg: JsonRpcMessage) => void): void {
    this.notificationHandler = handler;
  }

  /**
   * Send a JSON-RPC request and resolve with the matching
   * response. Rejects on server exit, parse error, or
   * timeout. The server response is typed structurally —
   * we surface whatever JSON-RPC returned (including
   * `error` envelopes and notification echoes).
   */
  async request(
    method: string,
    params: unknown,
    opts: { timeoutMs?: number } = {}
  ): Promise<JsonRpcMessage> {
    if (this.closed) throw new Error("client is closed");
    const id = this.nextId++;
    const msg: JsonRpcMessage = {
      jsonrpc: "2.0",
      id,
      method,
      params,
    };
    const line = JSON.stringify(msg);
    return await new Promise<JsonRpcMessage>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(line + "\n", (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
      const timeoutMs = opts.timeoutMs ?? 10_000;
      const t = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`request ${method} (id=${id}) timed out`));
        }
      }, timeoutMs);
      // Clear the timeout once the request resolves.
      const origResolve = this.pending.get(id)!.resolve;
      this.pending.set(id, {
        resolve: (m) => {
          clearTimeout(t);
          origResolve(m);
        },
        reject: (e) => {
          clearTimeout(t);
          reject(e);
        },
      });
    });
  }

  /**
   * Send a JSON-RPC notification (no `id`, no response
   * expected). Used to send `notifications/initialized`
   * after the `initialize` handshake.
   */
  notify(method: string, params: unknown): void {
    if (this.closed) return;
    const msg: JsonRpcMessage = {
      jsonrpc: "2.0",
      method,
      params,
    };
    this.child.stdin.write(JSON.stringify(msg) + "\n");
  }

  /**
   * Send a `tools/call` request and return the
   * decoded result envelope. Throws on JSON-RPC
   * error envelopes; returns the raw `result` (the
   * `CallToolResult`) on success.
   */
  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts: { timeoutMs?: number } = {}
  ): Promise<{
    content: Array<{ type: string; text?: string; [k: string]: unknown }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
    [k: string]: unknown;
  }> {
    const resp = await this.request("tools/call", { name, arguments: args }, opts);
    if (resp.error) {
      throw new Error(
        `tools/call ${name} returned JSON-RPC error ${resp.error.code}: ${resp.error.message}`
      );
    }
    return resp.result as ReturnType<StdioMcpClient["callTool"]> extends Promise<infer T>
      ? T
      : never;
  }

  /** Read everything written to stdout so far. */
  stdoutSnapshot(): string {
    return this.stdoutLines.join("\n");
  }

  /** Read everything written to stderr so far. */
  stderrSnapshot(): string {
    return this.stderrChunks.join("\n");
  }

  /** Exit info, or null if the child is still running. */
  exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | null {
    return this.exitInfo;
  }

  /**
   * Close the client: send EOF on stdin, wait for the
   * child to exit (or kill it after a short grace
   * period), and resolve. Safe to call multiple times.
   * The default grace period is short (1500 ms) so the
   * test's `finally` block can release the temp dir
   * quickly and avoid leftover WAL files in /tmp.
   *
   * After the subprocess exits, the temp HOME directory
   * (used for hermetic registry access) is also cleaned up.
   */
  async close(opts: { killAfterMs?: number } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    const killAfterMs = opts.killAfterMs ?? 1_500;
    if (this.exitInfo === null) {
      await new Promise<void>((resolve) => {
        let resolved = false;
        const finish = (): void => {
          if (resolved) return;
          resolved = true;
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          resolve();
        };
        const termTimer = setTimeout(() => {
          try {
            this.child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }, killAfterMs);
        const killTimer = setTimeout(() => {
          try {
            this.child.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }, killAfterMs + 1_000);
        this.child.once("exit", () => {
          finish();
        });
      });
    }
    // Clean up the temp HOME directory used for hermetic registry.
    if (this.tmpHome !== null) {
      rmTempHome(this.tmpHome);
      this.tmpHome = null;
    }
  }

  private handleStdoutLine(line: string): void {
    if (line.length === 0) return;
    this.stdoutLines.push(line);
    let parsed: JsonRpcMessage;
    try {
      parsed = JSON.parse(line) as JsonRpcMessage;
    } catch (err) {
      // Non-JSON line on stdout is a fatal protocol
      // violation. Reject all pending requests so the
      // test surfaces this loudly.
      const err2 = new Error(
        `server emitted non-JSON line on stdout: ${JSON.stringify(line.slice(0, 200))}`
      );
      for (const [, p] of this.pending) p.reject(err2);
      this.pending.clear();
      throw err2;
    }
    if (parsed.id !== undefined) {
      const p = this.pending.get(parsed.id);
      if (p) {
        this.pending.delete(parsed.id);
        p.resolve(parsed);
      }
      // Unmatched ids are tolerated (the test only
      // cares that the protocol is well-formed).
    } else if (parsed.method) {
      this.notificationHandler?.(parsed);
    }
  }

  private async waitForFirstStderrLine(timeoutMs: number): Promise<void> {
    const start = Date.now();
    while (this.stderrChunks.length === 0) {
      if (this.exitInfo !== null) {
        throw new Error(
          `server exited before producing any stderr; code=${this.exitInfo.code}, signal=${this.exitInfo.signal}`
        );
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error(
          `timed out waiting for first stderr line from server (cwd=${this.child.spawnargs?.[2] ?? "?"})`
        );
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

// ---------------------------------------------------------------------------
// Storage / temp dir helpers
// ---------------------------------------------------------------------------

/**
 * Create a fresh isolated project dir under os.tmpdir() and
 * seed a single memory record at the matching `.curion/`
 * location. Returns the temp dir (already containing the
 * SQLite DB). The temp dir is safe to spawn the server in:
 * the project's `.curion/` will live there.
 */
function seedProject(opts: { preSeedMemory?: boolean } = {}): {
  tmp: string;
  curionDir: string;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "curion-mcp-e2e-"));
  const curionDir = path.join(tmp, ".curion");
  // initStorage creates .curion/ if missing, opens the
  // SQLite file, and applies the schema migrations. We
  // run it once here so the directory and DB exist
  // *before* the server starts; the server's stdio
  // entrypoint will then re-open the same handle.
  const handle = initStorage({ projectRoot: tmp });
  if (opts.preSeedMemory) {
    insertMemoryRecord(handle, {
      kind: "fact",
      state: "active",
      // Phase 1 internal naming cleanup: the internal
      // `MemoryRecordInput` field is `memoryContent`
      // (TS-side). The DB column on disk is still
      // `summary`.
      memoryContent: "The project uses Postgres 16 for the primary data store.",
      providerId: "minimax",
      modelId: "MiniMax-M3",
      confidence: 0.9,
      safetyFlags: ["controller-normalized"],
      metadata: { tags: ["postgres", "storage"], classification: "fact" },
    });
  }
  try {
    handle.db.close();
  } catch {
    // ignore
  }
  return { tmp, curionDir };
}

function rmProject(tmp: string): void {
  // SQLite WAL files can be briefly held open by the
  // child process during shutdown. Retry a few times
  // with a short backoff so the test's finally block
  // can clean up the temp dir even if the child is in
  // the middle of exiting. Failures are ignored — a
  // leftover /tmp dir is harmless and the next test
  // gets a fresh one.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EACCES") {
        return;
      }
      // brief synchronous-ish wait
      const until = Date.now() + 50;
      while (Date.now() < until) {
        // spin
      }
    }
  }
}

/**
 * Remove the temp HOME directory used for hermetic registry isolation.
 * The directory should be empty (the subprocess only writes to
 * `~/.curion/registry.json` inside it), but we use the same retry
 * pattern as rmProject for safety.
 */
function rmTempHome(tmpHome: string): void {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "EACCES") {
        return;
      }
      // brief synchronous-ish wait
      const until = Date.now() + 50;
      while (Date.now() < until) {
        // spin
      }
    }
  }
}

test("e2e: isolatedEnv uses only safe OS variables and excludes inherited settings", () => {
  const inherited = {
    PATH: "/synthetic-path",
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    COMSPEC: "C:\\Windows\\system32\\cmd.exe",
    PATHEXT: ".COM;.EXE",
    TMP: "/synthetic-tmp",
    TEMP: "/synthetic-temp",
    TMPDIR: "/synthetic-tmpdir",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    HOME: "/synthetic-home",
    NODE_OPTIONS: "--require /tmp/unexpected.cjs",
    CURION_PRIMARY_API_KEY: "synthetic-primary",
    CURION_PRIMARY_BASE_URL: "https://example.invalid",
    CURION_PRIMARY_MODEL: "synthetic-model",
    CURION_FALLBACK_API_KEY: "synthetic-fallback",
    CURION_FALLBACK_BASE_URL: "https://example.invalid",
    CURION_FALLBACK_MODEL: "synthetic-model",
    CURION_SEMANTIC_ALLOW_REMOTE: "1",
    CURION_PROVIDER_PRIMARY_KEY: "legacy-primary",
    CURION_LOG_LEVEL: "debug",
    MINIMAX_API_KEY: "synthetic-minimax",
    NVIDIA_NIM_API_KEY: "synthetic-nvidia",
    GROQ_API_KEY: "synthetic-groq",
    UNEXPECTED_RUNTIME_SETTING: "unexpected",
  };
  const env = StdioMcpClient.isolatedEnv(inherited);
  for (const key of [
    "HOME",
    "NODE_OPTIONS",
    "UNEXPECTED_RUNTIME_SETTING",
    "CURION_PRIMARY_API_KEY",
    "CURION_PRIMARY_BASE_URL",
    "CURION_PRIMARY_MODEL",
    "CURION_FALLBACK_API_KEY",
    "CURION_FALLBACK_BASE_URL",
    "CURION_FALLBACK_MODEL",
    "CURION_SEMANTIC_ALLOW_REMOTE",
    "CURION_PROVIDER_PRIMARY_KEY",
    "MINIMAX_API_KEY",
    "NVIDIA_NIM_API_KEY",
    "GROQ_API_KEY",
  ])
    assert.equal(env[key], undefined, key + " must not leak into the child");
  assert.equal(env.PATH, inherited.PATH);
  assert.equal(env.SystemRoot, inherited.SystemRoot);
  assert.equal(env.WINDIR, inherited.WINDIR);
  assert.equal(env.COMSPEC, inherited.COMSPEC);
  assert.equal(env.PATHEXT, inherited.PATHEXT);
  assert.equal(env.TMPDIR, inherited.TMPDIR);
  assert.equal(env.LANG, inherited.LANG);
  assert.equal(env.CURION_LOG_LEVEL, "info");
});

// ---------------------------------------------------------------------------
// 1. initialize handshake
// ---------------------------------------------------------------------------

test("e2e: initialize handshake returns server identity and capabilities", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    const resp = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    assert.equal(resp.error, undefined, `initialize returned error: ${JSON.stringify(resp.error)}`);
    const result = resp.result as {
      protocolVersion: string;
      serverInfo: { name: string; version: string };
      capabilities: Record<string, unknown>;
    };
    // serverInfo
    assert.ok(result.serverInfo, "initialize result must include serverInfo");
    assert.equal(result.serverInfo.name, "curion");
    assert.equal(typeof result.serverInfo.version, "string");
    assert.ok(result.serverInfo.version.length > 0);
    // protocolVersion
    assert.equal(typeof result.protocolVersion, "string");
    assert.ok(result.protocolVersion.length > 0);
    // capabilities: tools must be present; no resources / prompts.
    assert.ok(result.capabilities, "capabilities must be present");
    assert.ok(
      "tools" in result.capabilities,
      `capabilities must include tools; got ${JSON.stringify(result.capabilities)}`
    );
    assert.equal(
      "resources" in result.capabilities,
      false,
      "capabilities must not include resources"
    );
    assert.equal("prompts" in result.capabilities, false, "capabilities must not include prompts");
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 2. tools/list returns exactly remember + recall
// ---------------------------------------------------------------------------

test("e2e: tools/list returns exactly remember and recall, in that order", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    // Drive the initialize -> notifications/initialized
    // handshake so the server's `listChanged` notification
    // path is not relevant here. The tool list itself is
    // available after `initialize`, but the SDK requires
    // the initialized notification before `tools/call`.
    const init = await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    assert.equal(init.error, undefined);
    client.notify("notifications/initialized", {});

    const resp = await client.request("tools/list", {});
    assert.equal(resp.error, undefined);
    const result = resp.result as { tools: Array<{ name: string }> };
    assert.ok(Array.isArray(result.tools), "tools/list must return an array");
    const names = result.tools.map((t) => t.name);
    assert.deepEqual(names, ["remember", "recall"]);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 3. inputSchema for both tools (additionalProperties: false, required: text)
// ---------------------------------------------------------------------------

test("e2e: both tools expose inputSchema with only `text`, required, additionalProperties: false", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const resp = await client.request("tools/list", {});
    const tools = (resp.result as { tools: Array<Record<string, unknown>> }).tools;
    for (const name of ["remember", "recall"] as const) {
      const t = tools.find((x) => x["name"] === name);
      assert.ok(t, `${name} must be present in tools/list`);
      const inputSchema = t["inputSchema"] as Record<string, unknown>;
      assert.ok(inputSchema, `${name}.inputSchema must be present`);
      assert.equal(inputSchema["type"], "object");
      assert.deepEqual(inputSchema["additionalProperties"], false);
      assert.deepEqual(inputSchema["required"], ["text"]);
      const props = inputSchema["properties"] as Record<string, unknown>;
      assert.deepEqual(Object.keys(props), ["text"]);
      const text = props["text"] as Record<string, unknown>;
      assert.equal(text["type"], "string");
      // The schema carries the min(1) constraint.
      assert.equal(text["minLength"], 1);
    }
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 4. outputSchema for both tools (strict, status enum)
// ---------------------------------------------------------------------------

test("e2e: both tools expose outputSchema with a strict status enum", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const resp = await client.request("tools/list", {});
    const tools = (resp.result as { tools: Array<Record<string, unknown>> }).tools;
    const remember = tools.find((t) => t["name"] === "remember")!;
    const recall = tools.find((t) => t["name"] === "recall")!;
    const ro = remember["outputSchema"] as Record<string, unknown>;
    const co = recall["outputSchema"] as Record<string, unknown>;
    for (const [toolName, schema] of [
      ["remember", ro],
      ["recall", co],
    ] as const) {
      assert.ok(schema, `${toolName} must have an outputSchema`);
      assert.equal(schema["type"], "object");
      // The Zod strict object is wired through to the
      // wire as `additionalProperties: false` (the SDK
      // applies the strict-Union projection).
      assert.deepEqual(
        schema["additionalProperties"],
        false,
        `${toolName} outputSchema must have additionalProperties: false`
      );
      const props = schema["properties"] as Record<string, unknown>;
      assert.ok(props["status"], `${toolName} outputSchema must include \`status\``);
      const status = props["status"] as Record<string, unknown>;
      assert.equal(status["type"], "string");
      const values = (status["enum"] as string[]).slice().sort();
      const expected =
        toolName === "remember"
          ? ["provider_error", "rejected", "saved"]
          : ["answered", "no_memory", "provider_error", "rejected", "weak_match"];
      assert.deepEqual(values, expected);
    }
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 5. recall no_memory
// ---------------------------------------------------------------------------

test("e2e: recall with no stored memory -> { status: 'no_memory' } (no ids, no message, no Note: prefix)", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    // Use a specific query with content words that won't trigger the
    // vague-query clarification heuristic.
    const r = await client.callTool("recall", { text: "Curion project settings and preferences" });
    // No isError: the handler ran cleanly.
    assert.notEqual(r.isError, true);
    // structuredContent is the user-approved shape.
    assert.ok(r.structuredContent, "structuredContent must be present");
    assert.equal(r.structuredContent.status, "no_memory");
    // text content block: the exact public placeholder.
    assert.equal(r.content.length, 1);
    const block = r.content[0]!;
    assert.equal(block.type, "text");
    assert.equal((block as { text: string }).text, "No relevant memory found.");
    // Hard rules: no ids, no `message` field, no `Note:` prefix.
    for (const key of ["memoryId", "sourceIds", "memoryIds", "message"]) {
      assert.equal(
        key in (r.structuredContent as Record<string, unknown>),
        false,
        `recall.no_memory structuredContent must not include '${key}'`
      );
    }
    const text = (block as { text: string }).text;
    assert.ok(!/Note:/.test(text), `text must not contain "Note:"; got ${JSON.stringify(text)}`);
    assert.ok(!/#\d+/.test(text), `text must not contain #N id; got ${JSON.stringify(text)}`);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 6. recall rejected (secret-shaped query)
// ---------------------------------------------------------------------------

test("e2e: recall with a secret-shaped query -> { status: 'rejected', reason }, no provider call, no echo, no ids", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const SECRET = "AKIAIOSFODNN7EXAMPLE";
    const r = await client.callTool("recall", { text: SECRET });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    assert.equal(sc["status"], "rejected");
    assert.equal(typeof sc["reason"], "string");
    assert.ok((sc["reason"] as string).length > 0);
    // The raw secret must not appear anywhere on the
    // wire (text or structured).
    const wireText = JSON.stringify(r);
    assert.ok(
      !wireText.includes(SECRET),
      `raw secret must not appear on the wire; got ${wireText}`
    );
    // No `answer` / `notes` fields on a rejected response.
    assert.equal("answer" in sc, false);
    assert.equal("notes" in sc, false);
    // No ids.
    for (const k of ["memoryId", "sourceIds", "memoryIds", "message"]) {
      assert.equal(k in sc, false, `recall.rejected must not include '${k}'`);
    }
    // The text content block is the existing
    // `"Rejected: <reason>"` form; it is the calm-prose
    // version of the structured `reason`. The `text`
    // block is not part of the user-approved
    // structured payload, so the no-echo rule is the
    // only constraint on its content.
    assert.equal(r.content.length, 1);
    const text = (r.content[0]! as { text: string }).text;
    assert.ok(
      text.startsWith("Rejected: "),
      `text must be the 'Rejected: ...' form; got ${JSON.stringify(text)}`
    );
    assert.ok(
      !text.includes(SECRET),
      `text must not echo the raw secret; got ${JSON.stringify(text)}`
    );
    // No provider call means no `Note:` prefix, no
    // answered-style prose.
    assert.ok(!/Note:/.test(text), `text must not contain "Note:"; got ${JSON.stringify(text)}`);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 7. recall unknown extra top-level key rejected at SDK boundary
// ---------------------------------------------------------------------------

test("e2e: recall with an unknown extra top-level key -> isError: true (SDK boundary, no handler invocation)", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const r = await client.callTool("recall", {
      text: "anything",
      // The strict inputSchema must reject this.
      kind: "fact",
      // Other forbidden knobs in the same payload to
      // pin the rejection of the *set*, not just one
      // of them.
      provider: "minimax",
      modelId: "MiniMax-M3",
      debug: true,
    });
    assert.equal(
      r.isError,
      true,
      `SDK input validation must reject extra keys; got ${JSON.stringify(r)}`
    );
    // The handler was not invoked, so there is no
    // structuredContent payload.
    assert.equal(
      r.structuredContent,
      undefined,
      `isError responses must not include structuredContent; got ${JSON.stringify(r.structuredContent)}`
    );
    assert.equal(r.content.length, 1);
    const block = r.content[0]! as { type: string; text: string };
    assert.equal(block.type, "text");
    // The exact error text is owned by the SDK; we only
    // assert that it surfaces a "Invalid arguments"
    // style error (or, on newer SDK revisions, an
    // equivalent message).
    assert.match(block.text, /Invalid arguments/i);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 8. remember rejected (vague input)
// ---------------------------------------------------------------------------

test("e2e: remember with vague input -> { status: 'rejected', reason }, no raw echo, no ids", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const VAGUE = "asdf";
    const r = await client.callTool("remember", { text: VAGUE });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    assert.equal(sc["status"], "rejected");
    assert.equal(typeof sc["reason"], "string");
    assert.ok((sc["reason"] as string).length > 0);
    // The raw input must not appear anywhere on the
    // wire.
    const wireText = JSON.stringify(r);
    assert.ok(
      !wireText.includes(VAGUE),
      `raw vague input must not appear on the wire; got ${wireText}`
    );
    // No summary / kind / confidence / question / ids.
    for (const k of [
      "summary",
      "kind",
      "confidence",
      "question",
      "memoryId",
      "modelId",
      "providerId",
      "message",
    ]) {
      assert.equal(k in sc, false, `remember.rejected must not include '${k}'`);
    }
    // text content block: existing "Rejected: <reason>"
    // form, no raw echo.
    assert.equal(r.content.length, 1);
    const text = (r.content[0]! as { text: string }).text;
    assert.ok(
      text.startsWith("Rejected: "),
      `text must be the 'Rejected: ...' form; got ${JSON.stringify(text)}`
    );
    assert.ok(
      !text.includes(VAGUE),
      `text must not echo the raw vague input; got ${JSON.stringify(text)}`
    );
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: remember with a secret-shaped input -> { status: 'rejected', reason }, no raw echo", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const SECRET = "glpat-abcdefghijklmnopqrstuvwxyz0123456789";
    const r = await client.callTool("remember", { text: SECRET });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.equal(sc["status"], "rejected");
    assert.equal(typeof sc["reason"], "string");
    const wireText = JSON.stringify(r);
    assert.ok(
      !wireText.includes(SECRET),
      `raw secret must not appear on the wire; got ${wireText}`
    );
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 9. remember unknown extra top-level key rejected at SDK boundary
// ---------------------------------------------------------------------------

test("e2e: remember with an unknown extra top-level key -> isError: true (SDK boundary)", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const r = await client.callTool("remember", {
      text: "hello",
      kind: "fact",
      state: "active",
      provider: "minimax",
      modelId: "MiniMax-M3",
      debug: true,
      storage: ".curion",
    });
    assert.equal(
      r.isError,
      true,
      `SDK input validation must reject extra keys; got ${JSON.stringify(r)}`
    );
    assert.equal(r.structuredContent, undefined);
    assert.equal(r.content.length, 1);
    const block = r.content[0]! as { type: string; text: string };
    assert.equal(block.type, "text");
    assert.match(block.text, /Invalid arguments/i);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 10. stdout carries only JSON-RPC; logs go to stderr
// ---------------------------------------------------------------------------

test("e2e: stdout contains only newline-delimited JSON-RPC; logs travel on stderr", async () => {
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    // Drive a few requests so the server emits its
    // usual log lines and a few JSON-RPC responses.
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    await client.request("tools/list", {});
    await client.callTool("recall", { text: "anything" });
    await client.callTool("remember", { text: "asdf" });

    const stdout = client.stdoutSnapshot();
    const stderr = client.stderrSnapshot();

    // Every line on stdout must be parseable as JSON.
    const stdoutLines = stdout.split("\n").filter((l) => l.length > 0);
    assert.ok(stdoutLines.length > 0, "stdout should have at least one JSON-RPC response");
    for (const line of stdoutLines) {
      assert.doesNotThrow(
        () => JSON.parse(line) as unknown,
        `every stdout line must be valid JSON; got: ${line.slice(0, 200)}`
      );
    }
    // Every parsed line must look like a JSON-RPC envelope.
    for (const line of stdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string; id?: unknown; method?: string };
      assert.equal(
        parsed.jsonrpc,
        "2.0",
        `every stdout line must declare jsonrpc: "2.0"; got: ${line.slice(0, 200)}`
      );
      const hasId = parsed.id !== undefined;
      const hasMethod = typeof parsed.method === "string";
      assert.ok(
        hasId || hasMethod,
        `every stdout line must carry an id (response) or method (notification/signal); got: ${line.slice(0, 200)}`
      );
    }
    // No raw `[curion]` log lines on stdout.
    assert.ok(
      !stdout.includes("[curion]"),
      `stdout must not contain [curion] log lines; got: ${stdout.slice(0, 400)}`
    );
    // stderr is non-empty and carries the project
    // logger's `[curion]` prefix.
    assert.ok(
      stderr.length > 0,
      `stderr must be non-empty; the server's startup logs should travel there`
    );
    assert.match(
      stderr,
      /\[curion\]/,
      `stderr must contain the [curion] log prefix; got: ${stderr.slice(0, 400)}`
    );
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// 11. provider_error path (optional, no-network)
// ---------------------------------------------------------------------------

test("e2e: recall with a pre-seeded memory in a no-API-key env -> { status: 'provider_error', reason } (no network)", async () => {
  // Pre-seed a single memory record so the recall
  // controller finds a lexical hit and consults the
  // provider adapter. With no API key in the env, the
  // adapter's `missing-config` early-return never opens
  // a socket, and the controller surfaces
  // `provider_error`. The wire surface is the same as
  // the in-process projection: a single text content
  // block carrying `"Provider error: <reason>"` and
  // `structuredContent: { status: 'provider_error',
  // reason }`.
  const { tmp } = seedProject({ preSeedMemory: true });
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const r = await client.callTool("recall", {
      text: "What database does the project use?",
    });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    assert.equal(sc["status"], "provider_error");
    assert.equal(typeof sc["reason"], "string");
    assert.ok((sc["reason"] as string).length > 0);
    // The reason is short and redacted (no
    // network-bound endpoint, no API key, no model id).
    // We assert it is bounded and does not echo the
    // query or any id.
    const reason = sc["reason"] as string;
    assert.ok(
      reason.length > 0 && reason.length < 400,
      `reason must be bounded; got length=${reason.length}`
    );
    assert.ok(
      !reason.includes("What database does the project use?"),
      `reason must not echo the query; got ${JSON.stringify(reason)}`
    );
    // No `answer` / `notes` / ids.
    for (const k of ["answer", "notes", "memoryId", "sourceIds", "memoryIds", "message"]) {
      assert.equal(k in sc, false, `recall.provider_error must not include '${k}'`);
    }
    // text content block: "Provider error: <reason>".
    assert.equal(r.content.length, 1);
    const text = (r.content[0]! as { text: string }).text;
    assert.ok(
      text.startsWith("Provider error: "),
      `text must be the 'Provider error: ...' form; got ${JSON.stringify(text)}`
    );
    assert.ok(
      !text.includes("What database does the project use?"),
      `text must not echo the query; got ${JSON.stringify(text)}`
    );
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: remember with a safe input in a no-API-key env -> { status: 'provider_error', reason } (no network)", async () => {
  // Symmetric coverage on the remember side: a safe,
  // non-secret, non-vague input consults the provider
  // for analysis. With no API key, the adapter's
  // `missing-config` early-return never opens a
  // socket. The controller surfaces `provider_error`
  // without persisting the input.
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({ cwd: tmp });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    const SAFE_TEXT = "The project uses Postgres 16 for the primary data store.";
    const r = await client.callTool("remember", { text: SAFE_TEXT });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    assert.equal(sc["status"], "provider_error");
    assert.equal(typeof sc["reason"], "string");
    const reason = sc["reason"] as string;
    assert.ok(reason.length > 0);
    // The reason is short, redacted, and does not echo
    // the input.
    assert.ok(
      !reason.includes(SAFE_TEXT) && !reason.includes("Postgres 16"),
      `reason must not echo the input; got ${JSON.stringify(reason)}`
    );
    // No `summary` / `kind` / `confidence` / `question` / ids.
    for (const k of [
      "summary",
      "kind",
      "confidence",
      "question",
      "memoryId",
      "modelId",
      "providerId",
      "message",
    ]) {
      assert.equal(k in sc, false, `remember.provider_error must not include '${k}'`);
    }
    // text content block: "Provider error: <reason>".
    assert.equal(r.content.length, 1);
    const text = (r.content[0]! as { text: string }).text;
    assert.ok(
      text.startsWith("Provider error: "),
      `text must be the 'Provider error: ...' form; got ${JSON.stringify(text)}`
    );
    assert.ok(
      !text.includes(SAFE_TEXT),
      `text must not echo the raw input; got ${JSON.stringify(text)}`
    );
    // No memory was persisted: the controller
    // short-circuited before the storage write. We
    // assert the public surface is clean — the DB may
    // have no row matching the input summary.
    const dbPath = path.join(tmp, ".curion", "curion.sqlite");
    if (fs.existsSync(dbPath)) {
      // We do not import better-sqlite3 here to keep
      // the test pure; the contract is the wire
      // surface. A future test could open the DB and
      // verify zero rows match the input.
    }
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

// ---------------------------------------------------------------------------
// Semantic retrieval E2E (CURION_SEMANTIC_ENABLED=1)
// ---------------------------------------------------------------------------

/**
 * Build a hermetic env with semantic retrieval enabled but remote
 * downloads disabled. This uses the stub embedder (no network,
 * no model download). The provider keys are still stripped so
 * the provider adapter short-circuits to `missing-config`.
 */
function semanticIsolatedEnv(): NodeJS.ProcessEnv {
  const base = StdioMcpClient.isolatedEnv();
  // Enable semantic retrieval (stub embedder will be used since
  // allowRemote=false and no cache exists).
  base.CURION_SEMANTIC_ENABLED = "1";
  // Disable remote model download to keep the test hermetic.
  base.CURION_SEMANTIC_ALLOW_REMOTE = "0";
  return base;
}

test("e2e: semantic enabled server starts and handles remember (provider_error is fine since no API key)", async () => {
  // When semantic is enabled but the embedder falls back to stub
  // (no cache, remote disabled), remember should still work.
  // The provider adapter will still short-circuits to missing-config
  // since we stripped the API keys. So we expect provider_error
  // on remember, but the server should start and respond normally.
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({
    cwd: tmp,
    env: semanticIsolatedEnv(),
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});

    // remember should respond (provider_error expected since no API key).
    const r = await client.callTool("remember", {
      text: "The project uses Postgres 16 for the primary data store.",
    });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    // provider_error is fine — no API key in env.
    assert.equal(sc["status"], "provider_error");
    assert.equal(typeof sc["reason"], "string");
    // The reason must not echo the input.
    assert.ok(
      !((sc["reason"] as string) ?? "").includes("Postgres"),
      `reason must not echo input; got ${JSON.stringify(sc["reason"])}`
    );
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: semantic enabled server starts and handles recall (falls back gracefully when embedder unavailable)", async () => {
  // When semantic is enabled but the embedder falls back to stub
  // (no cache, remote disabled), recall should still return
  // no_memory or provider_error — both are valid graceful fallbacks.
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({
    cwd: tmp,
    env: semanticIsolatedEnv(),
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});

    // recall against empty DB should return no_memory.
    const r = await client.callTool("recall", { text: "anything" });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    // no_memory is the expected response on an empty DB.
    assert.equal(sc["status"], "no_memory");
    // provider_error is also acceptable (lexical hit + no API key).
    if (sc["status"] === "provider_error") {
      assert.equal(typeof sc["reason"], "string");
    }
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: semantic enabled with pre-seeded memory + no API key -> provider_error (no network, no model cache)", async () => {
  // Pre-seed a memory so recall finds a lexical hit. With semantic
  // enabled but remote disabled and no cache, the embedder will
  // fall back to stub. The provider adapter will still short-circuit
  // since we have no API key, so we expect provider_error.
  const { tmp } = seedProject({ preSeedMemory: true });
  const client = await StdioMcpClient.start({
    cwd: tmp,
    env: semanticIsolatedEnv(),
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});

    const r = await client.callTool("recall", {
      text: "What database does the project use?",
    });
    assert.notEqual(r.isError, true);
    const sc = r.structuredContent as Record<string, unknown>;
    assert.ok(sc, "structuredContent must be present");
    // With no API key, provider_error is the expected outcome.
    // This confirms the semantic path was attempted but fell back.
    assert.equal(sc["status"], "provider_error");
    assert.equal(typeof sc["reason"], "string");
    assert.ok((sc["reason"] as string).length > 0);
    // The reason must not echo the query.
    assert.ok(
      !(sc["reason"] as string).includes("database"),
      `reason must not echo query; got ${JSON.stringify(sc["reason"])}`
    );
    // No answer/notes fields on a provider_error response.
    for (const k of ["answer", "notes", "memoryId", "message"]) {
      assert.equal(k in sc, false, `recall.provider_error must not include '${k}'`);
    }
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: semantic enabled server keeps stdout JSON-RPC-safe and logs on stderr", async () => {
  // Verify that when semantic is enabled, the stdout/stderr
  // invariant still holds: stdout carries only JSON-RPC frames,
  // logs travel on stderr.
  const { tmp } = seedProject();
  const client = await StdioMcpClient.start({
    cwd: tmp,
    env: semanticIsolatedEnv(),
  });
  try {
    await client.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "curion-mcp-e2e-test", version: "0.0.0" },
    });
    client.notify("notifications/initialized", {});
    await client.request("tools/list", {});
    await client.callTool("recall", { text: "anything" });
    await client.callTool("remember", { text: "hello world" });

    const stdout = client.stdoutSnapshot();
    const stderr = client.stderrSnapshot();

    // Every line on stdout must be parseable as JSON.
    const stdoutLines = stdout.split("\n").filter((l) => l.length > 0);
    assert.ok(stdoutLines.length > 0, "stdout should have at least one JSON-RPC response");
    for (const line of stdoutLines) {
      assert.doesNotThrow(
        () => JSON.parse(line) as unknown,
        `every stdout line must be valid JSON; got: ${line.slice(0, 200)}`
      );
    }
    // Every parsed line must look like a JSON-RPC envelope.
    for (const line of stdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string; id?: unknown; method?: string };
      assert.equal(parsed.jsonrpc, "2.0");
      const hasId = parsed.id !== undefined;
      const hasMethod = typeof parsed.method === "string";
      assert.ok(hasId || hasMethod);
    }
    // No raw `[curion]` log lines on stdout.
    assert.ok(
      !stdout.includes("[curion]"),
      `stdout must not contain [curion] log lines; got: ${stdout.slice(0, 400)}`
    );
    // stderr is non-empty and carries the project
    // logger's `[curion]` prefix.
    assert.ok(stderr.length > 0, "stderr must be non-empty");
    assert.match(stderr, /\[curion]/);
  } finally {
    await client.close();
    rmProject(tmp);
  }
});

test("e2e: offline remember.saved and recall.answered round trip", async () => {
  const fact = "The project uses Postgres 16 for the primary store.";
  const query = "Which Postgres version does the project use for its primary store?";
  const answer = "Postgres 16 is the primary store.";
  const model = "fixture-model";
  const calls: string[] = [];
  const failures: string[] = [];
  // This fake server accepts only the expected two requests; never forwards them.
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers["content-type"], "application/json");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        const bytes = Buffer.from(chunk);
        size += bytes.length;
        assert.ok(size <= 128 * 1024, "fixture request exceeded limit");
        chunks.push(bytes);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      assert.equal(body.model, model);
      assert.ok(Array.isArray(body.messages) && body.messages.length > 0);
      const prompt = JSON.stringify(body.messages);
      const index = calls.length;
      calls.push(req.url!);
      assert.ok(index < 2, "unexpected retry or fallback");
      let content: string;
      if (index === 0) {
        assert.ok(prompt.includes(fact), "analysis missing supplied fact");
        content = JSON.stringify({
          summary: fact,
          confidence: 0.91,
          tags: ["postgres", "storage"],
          entities: [{ name: "Postgres", kind: "database" }],
          classification: "fact",
        });
      } else {
        assert.ok(prompt.includes(query), "recall missing query");
        assert.ok(prompt.includes(fact), "recall did not retrieve the saved fact");
        content = answer;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "fixture",
          model,
          choices: [{ message: { role: "assistant", content } }],
        })
      );
    } catch (error) {
      failures.push(String(error));
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "unexpected fixture request" }));
    }
  });
  const { tmp } = seedProject();
  let client: StdioMcpClient | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const startClient = async () => {
      client = await StdioMcpClient.start({
        cwd: tmp,
        env: {
          ...StdioMcpClient.isolatedEnv(),
          CURION_PRIMARY_API_KEY: "fixture-only",
          CURION_PRIMARY_BASE_URL: `http://127.0.0.1:${port}/v1`,
          CURION_PRIMARY_MODEL: model,
          CURION_SEMANTIC_ENABLED: "0",
          CURION_SEMANTIC_ALLOW_REMOTE: "0",
          CURION_ADAPTER_TIMEOUT_MS: "5000",
        },
      });
      await client.request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "curion-offline-roundtrip", version: "0.0.0" },
      });
      client.notify("notifications/initialized", {});
      return client;
    };
    const savingClient = await startClient();
    const saved = await savingClient.callTool("remember", { text: fact });
    assert.deepEqual(failures, []);
    assert.notEqual(saved.isError, true);
    assert.deepEqual(saved.structuredContent, {
      status: "saved",
      summary: fact,
      kind: "fact",
      confidence: 0.91,
    });
    assert.deepEqual(saved.content, [
      {
        type: "text",
        text: `Saved memory (fact, confidence 0.91): ${fact}`,
      },
    ]);
    assert.equal(calls.length, 1);

    // Reopen the subprocess: the recall must read the persisted memory, not
    // an in-memory object carried over from the remember call.
    await savingClient.close();
    const recallingClient = await startClient();
    const recalled = await recallingClient.callTool("recall", { text: query });
    assert.deepEqual(failures, []);
    assert.notEqual(recalled.isError, true);
    assert.deepEqual(recalled.structuredContent, {
      status: "answered",
      answer,
      source: "local",
    });
    assert.deepEqual(recalled.content, [{ type: "text", text: answer }]);
    await recallingClient.close();
    assert.deepEqual(failures, []);
    assert.deepEqual(calls, ["/v1/chat/completions", "/v1/chat/completions"]);
  } finally {
    await client?.close();
    server.closeAllConnections();
    if (server.listening) {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    }
    rmProject(tmp);
  }
});
