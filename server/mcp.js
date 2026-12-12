import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadDoc, paths, saveDoc } from './store.js';
import { sleep, trimText } from './util.js';

const HEXSTRIKE_DIR = process.env.HEXSTRIKE_DIR || '/opt/hexstrike';
const HEXSTRIKE_URL = process.env.HEXSTRIKE_SERVER_URL || 'http://127.0.0.1:8888';
const ENABLED = process.env.HEXSTRIKE_ENABLED !== '0';

const runtime = new Map();
const startedAt = { hexstrike: 0 };

function filesPresent() {
  return fs.existsSync(path.join(HEXSTRIKE_DIR, 'hexstrike_mcp.py'))
    && fs.existsSync(path.join(HEXSTRIKE_DIR, 'hexstrike_server.py'));
}

function defaultConfig() {
  return {
    mcpServers: {
      hexstrike: {
        command: 'python3',
        args: ['/opt/hexstrike/hexstrike_mcp.py', '--server', HEXSTRIKE_URL],
        cwd: HEXSTRIKE_DIR,
        env: {},
        enabled: ENABLED,
        kind: 'hexstrike',
        serverUrl: HEXSTRIKE_URL,
        autostartServer: true,
      },
    },
  };
}

export async function loadMcpConfig() {
  let cfg = await loadDoc('mcp', null);
  const fallback = defaultConfig();
  if (!cfg || !cfg.mcpServers || typeof cfg.mcpServers !== 'object') {
    await saveDoc('mcp', fallback);
    return fallback;
  }
  if (!cfg.mcpServers.hexstrike) {
    cfg.mcpServers.hexstrike = fallback.mcpServers.hexstrike;
    await saveDoc('mcp', cfg);
  }
  return cfg;
}

async function serverHealthy(url) {
  try {
    const res = await fetch(`${url.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

function portOf(url) {
  try {
    const parsed = new URL(url);
    return Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
  } catch {
    return 8888;
  }
}

async function startHexstrikeServer(cfg) {
  if (process.env.HEXSTRIKE_AUTOSTART === '0') return false;
  if (!filesPresent()) return false;
  const url = cfg?.serverUrl || HEXSTRIKE_URL;
  if (await serverHealthy(url)) return true;
  const running = runtime.get('hexstrike');
  if (running?.serverProcess) return true;
  const log = fs.createWriteStream(path.join(paths.data, 'hexstrike-server.log'), { flags: 'a' });
  const child = spawn('python3', ['hexstrike_server.py', '--port', String(portOf(url))], {
    cwd: cfg?.cwd || HEXSTRIKE_DIR,
    env: { ...process.env, PYTHONUNBUFFERED: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(log);
  child.stderr.pipe(log);
  child.on('exit', () => {
    const entry = runtime.get('hexstrike');
    if (entry && entry.serverProcess === child) entry.serverProcess = null;
  });
  const entry = runtime.get('hexstrike') || {};
  entry.serverProcess = child;
  runtime.set('hexstrike', entry);
  for (let i = 0; i < 25; i += 1) {
    await sleep(1000);
    if (await serverHealthy(url)) return true;
    if (!child.pid) break;
  }
  return false;
}

class McpClient {
  constructor(id, cfg) {
    this.id = id;
    this.cfg = cfg;
    this.child = null;
    this.pending = new Map();
    this.nextId = 1;
    this.tools = [];
  }

  async connect() {
    if (this.child) return;
    const log = fs.createWriteStream(path.join(paths.data, `mcp-${this.id}.log`), { flags: 'a' });
    const command = String(this.cfg.command || '');
    const args = Array.isArray(this.cfg.args) ? this.cfg.args.map(String) : [];
    this.child = spawn(command, args, {
      cwd: this.cfg.cwd || process.cwd(),
      env: { ...process.env, ...(this.cfg.env || {}), PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.on('error', (err) => {
      log.write(`spawn error: ${err.message}\n`);
    });
    this.child.stderr.pipe(log);
    this.child.on('exit', () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error(`MCP server "${this.id}" exited.`));
      }
      this.pending.clear();
      this.child = null;
      const entry = runtime.get(this.id);
      if (entry) entry.connected = false;
    });
    const rl = readline.createInterface({ input: this.child.stdout });
    rl.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let msg;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject, timer } = this.pending.get(msg.id);
        clearTimeout(timer);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || 'MCP error'));
        else resolve(msg.result);
      }
    });

    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'openclaw-gateway', version: '1.0.0' },
    }, 20000);
    this.notify('notifications/initialized', {});
    const list = await this.request('tools/list', {}, 30000);
    this.tools = (list.tools || []).map((tool) => ({
      name: this.id === 'hexstrike' ? tool.name : `${this.id}__${tool.name}`,
      rawName: tool.name,
      description: trimText(tool.description || `${this.id} tool ${tool.name}`, 600),
      parameters: tool.inputSchema?.properties ? tool.inputSchema : { type: 'object', properties: {} },
      source: this.id,
    }));
  }

  notify(method, params) {
    try {
      this.child?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      /* process is gone */
    }
  }

  request(method, params, timeoutMs = 60000) {
    if (!this.child) return Promise.reject(new Error(`MCP server "${this.id}" is not connected.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  async callTool(rawName, args) {
    const result = await this.request('tools/call', { name: rawName, arguments: args || {} }, 300000);
    const text = (result.content || [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    if (result.isError) throw new Error(text || 'MCP tool failed.');
    return trimText(text || JSON.stringify(result), 20000);
  }

  close() {
    try {
      this.child?.kill('SIGTERM');
    } catch {
      /* noop */
    }
    this.child = null;
  }
}

async function connectServer(id) {
  const cfg = (await loadMcpConfig()).mcpServers[id];
  if (!cfg) throw new Error(`Unknown MCP server: ${id}`);
  if (cfg.enabled === false) throw new Error(`MCP server "${id}" is off. Turn it on first.`);
  const previous = runtime.get(id);
  if (previous?.connected) return previous;
  if (previous?.client) previous.client.close();

  const entry = {
    id,
    client: null,
    connected: false,
    toolCount: 0,
    lastError: '',
    serverProcess: previous?.serverProcess || null,
  };
  runtime.set(id, entry);

  if (cfg.kind === 'hexstrike') {
    if (!filesPresent()) throw new Error(`HexStrike files are not installed at ${HEXSTRIKE_DIR}.`);
    if (cfg.autostartServer !== false) {
      startedAt.hexstrike = Date.now();
      const up = await startHexstrikeServer(cfg);
      entry.serverProcess = runtime.get('hexstrike')?.serverProcess || null;
      if (!up) {
        throw new Error(`HexStrike server did not answer on ${cfg.serverUrl || HEXSTRIKE_URL}. Check /data/hexstrike-server.log.`);
      }
    }
  }

  const client = new McpClient(id, cfg);
  try {
    await client.connect();
    entry.client = client;
    entry.connected = true;
    entry.toolCount = client.tools.length;
    entry.lastError = '';
    console.log(`[mcp] ${id} connected with ${client.tools.length} tools`);
  } catch (err) {
    client.close();
    entry.connected = false;
    entry.lastError = err.message;
    throw err;
  }
  return entry;
}

async function disconnectServer(id) {
  const entry = runtime.get(id);
  if (!entry) return;
  entry.client?.close();
  entry.connected = false;
  entry.client = null;
  entry.toolCount = 0;
  runtime.delete(id);
}

export async function initMcp() {
  const cfg = await loadMcpConfig();
  const enabledIds = Object.entries(cfg.mcpServers)
    .filter(([, server]) => server.enabled !== false)
    .map(([id]) => id);
  if (!enabledIds.length) return [];
  const results = await Promise.allSettled(enabledIds.map((id) => connectServer(id)));
  return results;
}

export async function connectMcp(id) {
  return connectServer(id);
}

export async function setMcpEnabled(id, enabled) {
  const cfg = await loadMcpConfig();
  if (!cfg.mcpServers[id]) throw new Error(`Unknown MCP server: ${id}`);
  cfg.mcpServers[id].enabled = Boolean(enabled);
  await saveDoc('mcp', cfg);
  if (enabled) {
    await connectServer(id);
  } else {
    await disconnectServer(id);
  }
  return mcpStatus();
}

export async function addMcpServer({ id, command, args, env, enabled = true }) {
  const name = String(id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
    throw new Error('Server name must be 1-32 characters: letters, numbers, - and _.');
  }
  if (!String(command || '').trim()) throw new Error('Command is required.');
  if (args !== undefined && (!Array.isArray(args) || args.some((a) => typeof a !== 'string'))) {
    throw new Error('Args must be a JSON array of strings.');
  }
  if (env !== undefined && (typeof env !== 'object' || env === null || Array.isArray(env))) {
    throw new Error('Env must be a JSON object of string values.');
  }
  const cfg = await loadMcpConfig();
  if (cfg.mcpServers[name]) throw new Error(`MCP server "${name}" already exists.`);
  cfg.mcpServers[name] = {
    command: String(command).trim(),
    args: (args || []).map(String),
    env: Object.fromEntries(Object.entries(env || {}).map(([k, v]) => [k, String(v)])),
    enabled: Boolean(enabled),
    kind: 'custom',
  };
  await saveDoc('mcp', cfg);
  if (enabled) {
    try {
      await connectServer(name);
    } catch (err) {
      const saved = await mcpStatus();
      return { ...saved, warning: `Saved, but the connection failed: ${err.message}` };
    }
  }
  return mcpStatus();
}

export async function removeMcpServer(id) {
  if (id === 'hexstrike') throw new Error('HexStrike is built in. Turn it off instead.');
  const cfg = await loadMcpConfig();
  if (!cfg.mcpServers[id]) throw new Error(`Unknown MCP server: ${id}`);
  await disconnectServer(id);
  delete cfg.mcpServers[id];
  await saveDoc('mcp', cfg);
  return mcpStatus();
}

export function mcpTools() {
  const tools = [];
  for (const entry of runtime.values()) {
    if (entry.connected && entry.client) tools.push(...entry.client.tools);
  }
  return tools;
}

function findTool(name) {
  for (const entry of runtime.values()) {
    if (!entry.connected || !entry.client) continue;
    const tool = entry.client.tools.find((item) => item.name === name);
    if (tool) return { entry, tool };
  }
  return null;
}

export async function callMcpTool(name, args) {
  const found = findTool(name);
  if (!found) throw new Error(`MCP tool "${name}" is not loaded. Connect the MCP server first.`);
  return found.entry.client.callTool(found.tool.rawName, args);
}

export function isMcpTool(name) {
  return Boolean(findTool(name));
}

export async function mcpStatus() {
  const cfg = await loadMcpConfig();
  const servers = Object.entries(cfg.mcpServers).map(([id, server]) => {
    const entry = runtime.get(id);
    return {
      id,
      enabled: server.enabled !== false,
      connected: Boolean(entry?.connected),
      toolCount: entry?.connected ? entry.client.tools.length : 0,
      command: server.command,
      args: server.args || [],
      kind: server.kind || 'custom',
      serverUrl: server.serverUrl || '',
      lastError: entry?.lastError || '',
    };
  });
  const tools = mcpTools();
  const hexstrike = servers.find((s) => s.id === 'hexstrike') || {};
  const hexstrikeUrl = cfg.mcpServers.hexstrike?.serverUrl || HEXSTRIKE_URL;
  const healthy = filesPresent() ? await serverHealthy(hexstrikeUrl) : false;
  return {
    configured: servers.length,
    connected: servers.some((s) => s.connected),
    toolCount: tools.length,
    tools,
    servers,
    enabled: !(cfg.mcpServers.hexstrike?.enabled === false),
    installed: filesPresent(),
    path: HEXSTRIKE_DIR,
    serverUrl: hexstrikeUrl,
    serverHealthy: healthy,
    startedAt: startedAt.hexstrike || null,
    lastError: hexstrike.lastError || (filesPresent() ? '' : `HexStrike files are not installed at ${HEXSTRIKE_DIR}.`),
  };
}

export async function callMcpToolFromUi(serverId, toolName, args) {
  const entry = runtime.get(serverId);
  if (!entry?.connected) throw new Error(`MCP server "${serverId}" is not connected.`);
  const tool = entry.client.tools.find((t) => t.rawName === toolName || t.name === toolName);
  if (!tool) throw new Error(`Tool "${toolName}" was not found on ${serverId}.`);
  return entry.client.callTool(tool.rawName, args);
}

export async function shutdownMcp() {
  for (const entry of runtime.values()) {
    entry.client?.close();
    if (entry.serverProcess) {
      try {
        entry.serverProcess.kill('SIGTERM');
      } catch {
        /* noop */
      }
    }
  }
  runtime.clear();
}
