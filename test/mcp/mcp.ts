// The one MCP harness for every stdio-server suite: a credential env var scrubbed here is
// scrubbed for all of them, so no test can pick up an ambient credential and reach the network.
import { agentHomeEnv } from "../helpers/env.ts";
import { bunRunArgs, CLI_ENTRY, ROOT, spawnChild } from "../helpers/run.ts";
import { expect, removeDir, tempDir } from "../helpers/testing.ts";

let dirs: string[] = [];

/** Remove every temp dir handed out since the last call; suites call this in afterEach. */
export function cleanupTmpDirs(): void {
  for (const d of dirs) removeDir(d);
  dirs = [];
}

export function mcpEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // Hermetic stores + no ambient credential: the no-credential tool error is the point.
  const home = tempDir("copilot-mcp-home-");
  dirs.push(home);
  Object.assign(env, agentHomeEnv(home));
  env.CONSOLA_LEVEL = "5"; // consola self-silences under test otherwise
  delete env.COPILOT_GITHUB_TOKEN;
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  return env;
}

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** Drives the server over newline-delimited JSON-RPC: the stdio MCP framing has no
 *  Content-Length headers. `exitCode` reads null while the server is still running. */
export class McpClient {
  private readonly proc: Bun.Subprocess;

  private readonly decoder = new TextDecoder();

  private readonly encoder = new TextEncoder();

  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;

  private readonly writer: Bun.FileSink;

  private exit: number | null = null;

  private buffer = "";

  readonly stdoutLines: string[] = [];

  /** `agent profile [<name>] mcp --serve <args>`: a named profile's server resolves that profile's
   *  credential and never falls back to the default's. */
  constructor(args: string[] = [], profile?: string) {
    // clearEnv matters: mcpEnv() scrubs the credential trio by DELETING keys, and spawnChild
    // merges `env` over this process's environment otherwise, which would quietly restore an
    // ambient GH_TOKEN.
    this.proc = spawnChild(process.execPath, {
      args: [
        ...bunRunArgs(),
        CLI_ENTRY,
        "profile",
        ...(profile === undefined ? [] : [profile]),
        "mcp",
        "--serve",
        ...args,
      ],
      cwd: ROOT,
      clearEnv: true,
      env: mcpEnv(),
      stdin: "pipe",
      stdout: "pipe",
      // An unread pipe would backpressure a chatty server into a deadlock.
      stderr: "ignore",
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
    this.writer = this.proc.stdin as Bun.FileSink;
    this.proc.exited.then((code) => {
      this.exit = code;
    });
  }

  get exitCode(): number | null {
    return this.exit;
  }

  sendRaw(line: string | Uint8Array): void {
    const bytes = typeof line === "string" ? this.encoder.encode(line) : line;
    const payload = new Uint8Array(bytes.length + 1);
    payload.set(bytes);
    payload[bytes.length] = 0x0a;
    // Fire-and-forget: the sink queues in order, and a write refused by an already-exited server
    // surfaces on the read side, not here.
    try {
      this.writer.write(payload);
    } catch {
      // the server already exited
    }
  }

  private send(msg: Record<string, unknown>): void {
    this.sendRaw(JSON.stringify(msg));
  }

  async request(id: number | string, method: string, params?: unknown): Promise<JsonRpcMessage> {
    this.send({ jsonrpc: "2.0", id: id, method: method, params: params });
    return await this.waitFor(id);
  }

  async waitFor(id: number | string): Promise<JsonRpcMessage> {
    for (;;) {
      const msg = JSON.parse(await this.nextLine()) as JsonRpcMessage;
      if (msg.id === id) return msg;
    }
  }

  notify(method: string): void {
    this.send({ jsonrpc: "2.0", method: method });
  }

  private async nextLine(): Promise<string> {
    for (;;) {
      const nl = this.buffer.indexOf("\n");
      if (nl >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        if (line.trim() === "") continue;
        this.stdoutLines.push(line);
        return line;
      }
      // No clock of its own: the test deadline is the one budget for a slow server, and the
      // harness kills this child when it fires, which closes stdout and ends a blocked read.
      const chunk = await this.reader.read();
      if (chunk.done) throw new Error("server stdout closed early");
      this.buffer += this.decoder.decode(chunk.value);
    }
  }

  /** A client disconnect, as the server sees it. */
  async closeAndWait(): Promise<number> {
    try {
      await this.writer.end();
    } catch {
      // already closed by the server's exit
    }
    return await this.proc.exited;
  }

  kill(): void {
    this.proc.kill();
  }
}

/** Error responses pass; a corrupted frame fails. Only lines a request consumed are recorded,
 *  so output after the last awaited response is never checked. */
export function expectStdoutPurity(client: McpClient): void {
  for (const line of client.stdoutLines) {
    expect(() => JSON.parse(line)).not.toThrow();
  }
}
