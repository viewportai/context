#!/usr/bin/env node
// Fetch verbatim MCP tool schemas for the benchmark corpus.
//
// Spawns each server at a pinned version over stdio, sends `initialize`,
// `notifications/initialized` and `tools/list` (following `nextCursor`), and
// writes bench/corpus/tools/<id>.json. Tool objects are written exactly as the
// server reported them; the only key we add to each tool is `corpus_name`
// (the unique name used by skills and tasks; equals `name` unless two servers
// report the same name, in which case both become `<server>__<name>`).
//
// Usage:
//   node bench/corpus/fetch_tools.mjs            # fetch every server
//   node bench/corpus/fetch_tools.mjs git time   # fetch only these ids
//
// No real credentials are used. Servers that refuse to start without one get
// an obvious placeholder value (listing tools needs no account).

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, "tools");
const PROTOCOL_VERSION = "2025-06-18";
const TIMEOUT_MS = 180_000;
const PLACEHOLDER = "placeholder-not-a-real-credential";

const SANDBOX = mkdtempSync(join(tmpdir(), "vp-bench-mcp-"));
mkdirSync(join(SANDBOX, "files"), { recursive: true });

const MCP_REF = "https://github.com/modelcontextprotocol/servers";
const MCP_ARCHIVED = "https://github.com/modelcontextprotocol/servers-archived";
const MCP_LICENSE_NOTE =
  "Package metadata or README states MIT. The repository LICENSE describes a transition from MIT to Apache-2.0 (new contributions Apache-2.0). Both are permissive.";

/** Pinned servers. `license` was verified from the published package (package.json and LICENSE/README). */
export const SERVERS = [
  {
    id: "filesystem",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-filesystem",
    version: "2.4.0",
    args: [join(SANDBOX, "files")],
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/filesystem`,
  },
  {
    id: "memory",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-memory",
    version: "2.2.1",
    env: { MEMORY_FILE_PATH: join(SANDBOX, "memory.jsonl") },
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/memory`,
  },
  {
    id: "sequential-thinking",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-sequential-thinking",
    version: "2.2.0",
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/sequentialthinking`,
  },
  {
    id: "everything",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-everything",
    version: "2.3.1",
    args: ["stdio"],
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/everything`,
  },
  {
    id: "git",
    runner: "uvx",
    pkg: "mcp-server-git",
    version: "2026.11.18",
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/git`,
  },
  {
    id: "fetch",
    runner: "uvx",
    pkg: "mcp-server-fetch",
    version: "2026.11.18",
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/fetch`,
  },
  {
    id: "time",
    runner: "uvx",
    pkg: "mcp-server-time",
    version: "2026.11.18",
    args: ["--local-timezone", "UTC"],
    license: "MIT",
    license_note: MCP_LICENSE_NOTE,
    source: `${MCP_REF}/tree/main/src/time`,
  },
  {
    id: "github",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-github",
    version: "2025.4.8",
    env: { GITHUB_PERSONAL_ACCESS_TOKEN: PLACEHOLDER },
    license: "MIT",
    license_note: "Archived reference server (superseded by github/github-mcp-server). package.json: MIT.",
    source: `${MCP_ARCHIVED}/tree/main/src/github`,
  },
  {
    id: "slack",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-slack",
    version: "2025.4.25",
    env: { SLACK_BOT_TOKEN: PLACEHOLDER, SLACK_TEAM_ID: PLACEHOLDER },
    license: "MIT",
    license_note: "Archived reference server. package.json: MIT.",
    source: `${MCP_ARCHIVED}/tree/main/src/slack`,
  },
  {
    id: "brave-search",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-brave-search",
    version: "0.6.2",
    env: { BRAVE_API_KEY: PLACEHOLDER },
    license: "MIT",
    license_note: "Archived reference server. package.json: MIT.",
    source: `${MCP_ARCHIVED}/tree/main/src/brave-search`,
  },
  {
    id: "playwright",
    runner: "npx",
    pkg: "@playwright/mcp",
    version: "0.0.86",
    args: ["--headless", "--isolated"],
    license: "Apache-2.0",
    source: "https://github.com/microsoft/playwright-mcp",
  },
  {
    id: "notion",
    runner: "npx",
    pkg: "@notionhq/notion-mcp-server",
    version: "2.6.1",
    env: { NOTION_TOKEN: PLACEHOLDER },
    license: "MIT",
    source: "https://github.com/makenotion/notion-mcp-server",
  },
  {
    id: "context7",
    runner: "npx",
    pkg: "@upstash/context7-mcp",
    version: "4.8.0",
    license: "MIT",
    source: "https://github.com/upstash/context7",
  },
  {
    id: "google-maps",
    runner: "npx",
    pkg: "@modelcontextprotocol/server-google-maps",
    version: "0.6.2",
    env: { GOOGLE_MAPS_API_KEY: PLACEHOLDER },
    license: "MIT",
    license_note: "Archived reference server. package.json: MIT.",
    source: `${MCP_ARCHIVED}/tree/main/src/google-maps`,
  },
];

function command(server) {
  const args = server.args ?? [];
  if (server.runner === "npx") {
    return { cmd: "npx", argv: ["-y", `${server.pkg}@${server.version}`, ...args] };
  }
  return { cmd: "uvx", argv: ["--from", `${server.pkg}==${server.version}`, server.pkg, ...args] };
}

function listTools(server) {
  const { cmd, argv } = command(server);
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, {
      cwd: SANDBOX,
      env: { ...process.env, ...(server.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buf = "";
    let stderr = "";
    let nextId = 1;
    const pending = new Map();
    const timer = setTimeout(() => finish(new Error(`timeout after ${TIMEOUT_MS} ms`)), TIMEOUT_MS);

    function finish(err, value) {
      clearTimeout(timer);
      child.kill("SIGTERM");
      if (err) reject(Object.assign(err, { stderr: stderr.slice(-2000) }));
      else resolve(value);
    }
    function send(msg) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    }
    function request(method, params) {
      const id = nextId++;
      send({ id, method, params });
      return new Promise((res, rej) => pending.set(id, { res, rej }));
    }

    child.on("error", (e) => finish(e));
    child.on("exit", (code) => finish(new Error(`server exited with code ${code}`)));
    child.stderr.on("data", (d) => {
      stderr += d.toString();
    });
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        nl = buf.indexOf("\n");
        if (!line.startsWith("{")) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined && pending.has(msg.id) && !msg.method) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) p.rej(new Error(`JSON-RPC error: ${JSON.stringify(msg.error)}`));
          else p.res(msg.result);
        } else if (msg.method && msg.id !== undefined) {
          // Server-to-client request (roots/list, ping, ...): answer minimally.
          const result = msg.method === "roots/list" ? { roots: [] } : {};
          send({ id: msg.id, result });
        }
      }
    });

    (async () => {
      const init = await request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "viewport-context-bench", version: "0.0.0" },
      });
      send({ method: "notifications/initialized" });
      const tools = [];
      let cursor;
      do {
        const page = await request("tools/list", cursor ? { cursor } : {});
        tools.push(...(page.tools ?? []));
        cursor = page.nextCursor;
      } while (cursor);
      return { init, tools };
    })().then(
      (v) => finish(null, v),
      (e) => finish(e),
    );
  });
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const only = process.argv.slice(2);
  const selected = only.length ? SERVERS.filter((s) => only.includes(s.id)) : SERVERS;
  for (const server of selected) {
    const started = Date.now();
    process.stdout.write(`${server.id} (${server.pkg}@${server.version}) ... `);
    try {
      const { init, tools } = await listTools(server);
      const { cmd, argv } = command(server);
      const record = {
        server: server.id,
        package: server.pkg,
        registry: server.runner === "npx" ? "npm" : "pypi",
        version: server.version,
        license: server.license,
        ...(server.license_note ? { license_note: server.license_note } : {}),
        source_url: server.source,
        fetched_at: new Date().toISOString(),
        command: [cmd, ...argv.map((a) => (a.startsWith(SANDBOX) ? "<tmpdir>" : a))].join(" "),
        placeholder_env: Object.keys(server.env ?? {}).filter((k) => server.env[k] === PLACEHOLDER),
        protocol_version: init.protocolVersion,
        server_info: init.serverInfo,
        tools,
      };
      writeFileSync(join(OUT, `${server.id}.json`), `${JSON.stringify(record, null, 2)}\n`);
      console.log(`${tools.length} tools in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (e) {
      console.log(`FAILED: ${e.message}`);
      if (e.stderr) console.log(e.stderr.split("\n").slice(-8).join("\n"));
    }
  }
  assignCorpusNames();
}

/** Give every tool a unique `corpus_name` across all files in tools/. */
function assignCorpusNames() {
  const files = readdirSync(OUT).filter((f) => f.endsWith(".json"));
  const records = files.map((f) => ({ f, r: JSON.parse(readFileSync(join(OUT, f), "utf8")) }));
  const owners = new Map();
  for (const { r } of records) {
    for (const t of r.tools) owners.set(t.name, (owners.get(t.name) ?? 0) + 1);
  }
  let collisions = 0;
  for (const { f, r } of records) {
    for (const t of r.tools) {
      const shared = owners.get(t.name) > 1;
      if (shared) collisions++;
      t.corpus_name = shared ? `${r.server}__${t.name}` : t.name;
    }
    writeFileSync(join(OUT, f), `${JSON.stringify(r, null, 2)}\n`);
  }
  const total = records.reduce((n, { r }) => n + r.tools.length, 0);
  console.log(`corpus: ${records.length} servers, ${total} tools, ${collisions} prefixed for collisions`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
