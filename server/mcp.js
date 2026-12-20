import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadDoc, paths, saveDoc } from './store.js';
import { sleep, trimText } from './util.js';

const HEXSTRIKE_DIR = process.env.HEXSTRIKE_DIR || '/opt/hexstrike';
const HEXSTRIKE_URL = process.env.HEXSTRIKE_SERVER_URL || 'http://127.0.0.1:8888';
const ENABLED = process.env.HEXSTRIKE_ENABLED !== '0';
const LOCAL_BRIDGE_PATH = path.resolve(process.cwd(), 'server', 'hexstrike-mcp-local.js');

const runtime = new Map();
const startedAt = { hexstrike: 0 };

const HEXSTRIKE_START_TIMEOUT_SEC = Math.max(20, Number(process.env.HEXSTRIKE_START_TIMEOUT_SEC) || 180);
let upgradeTimer = null;

function stopUpgradeWatch() {
  if (upgradeTimer) {
    clearInterval(upgradeTimer);
    upgradeTimer = null;
  }
}

function stripAnsi(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/\[\d+(?:;\d+)*m/g, '')
    .replace(/[─━═╭╮╰╯│┃]{3,}/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function resolveHexstrikePython(dir = HEXSTRIKE_DIR) {
  const candidates = [
    process.env.HEXSTRIKE_PYTHON,
    path.join(dir, 'hexstrike-env', 'bin', 'python3'),
    path.join(dir, 'venv', 'bin', 'python3'),
    path.join(dir, '.venv', 'bin', 'python3'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || 'python3';
}

function readLogTail(filePath, maxChars = 600) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const content = stripAnsi(fs.readFileSync(filePath, 'utf8'));
    if (!content) return '';
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return '';
  }
}

function pythonUnavailableReason() {
  const mcpScript = path.join(HEXSTRIKE_DIR, 'hexstrike_mcp.py');
  const serverScript = path.join(HEXSTRIKE_DIR, 'hexstrike_server.py');
  const depsMarker = path.join(HEXSTRIKE_DIR, 'DEPS_FAILED');
  if (!fs.existsSync(mcpScript) || !fs.existsSync(serverScript)) {
    return `Python HexStrike files not found in ${HEXSTRIKE_DIR} (build with INSTALL_HEXSTRIKE=1 in Docker for all 150+ tools).`;
  }
  if (fs.existsSync(depsMarker)) {
    const detail = readLogTail(depsMarker, 300);
    return `Python HexStrike dependency install failed (${depsMarker})${detail ? `: ${detail}` : ''}.`;
  }
  return '';
}

function filesPresent() {
  return !pythonUnavailableReason();
}

function localBridgeConfig() {
  return {
    command: process.execPath,
    args: [LOCAL_BRIDGE_PATH],
    cwd: process.cwd(),
    env: {},
    enabled: ENABLED,
    kind: 'hexstrike-local',
    serverUrl: 'stdio://local',
    autostartServer: false,
  };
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

async function waitForHexstrike(url, child, timeoutSec) {
  for (let i = 0; i < timeoutSec; i += 1) {
    if (await serverHealthy(url)) return true;
    if (child && (child.exitCode !== null || !child.pid)) break;
    await sleep(1000);
  }
  return serverHealthy(url);
}

function scheduleHexstrikeUpgrade(url) {
  stopUpgradeWatch();
  let checks = 0;
  upgradeTimer = setInterval(async () => {
    checks += 1;
    const entry = runtime.get('hexstrike');
    if (!entry || entry.mode === 'python' || checks > 60) {
      stopUpgradeWatch();
      return;
    }
    if (entry.serverProcess && entry.serverProcess.exitCode !== null && !await serverHealthy(url)) {
      stopUpgradeWatch();
      return;
    }
    if (await serverHealthy(url)) {
      stopUpgradeWatch();
      console.log('[mcp] Python HexStrike server is now healthy; auto-upgrading from local bridge...');
      connectServer('hexstrike', { force: true }).catch((err) => {
        console.warn(`[mcp] auto-upgrade failed: ${err.message}`);
      });
    }
  }, 5000);
  upgradeTimer.unref?.();
}

async function startHexstrikeServer(cfg) {
  if (process.env.HEXSTRIKE_AUTOSTART === '0') return false;
  if (!filesPresent()) return false;
  const url = cfg?.serverUrl || HEXSTRIKE_URL;
  if (await serverHealthy(url)) return true;
  const running = runtime.get('hexstrike');
  if (running?.serverProcess && running.serverProcess.exitCode === null) {
    return waitForHexstrike(url, running.serverProcess, HEXSTRIKE_START_TIMEOUT_SEC);
  }
  const log = fs.createWriteStream(path.join(paths.data, 'hexstrike-server.log'), { flags: 'a' });
  const serverArgs = ['hexstrike_server.py', '--port', String(portOf(url))];

  const pyBin = resolveHexstrikePython(cfg?.cwd || HEXSTRIKE_DIR);
  const child = spawn(pyBin, serverArgs, {
    cwd: cfg?.cwd || HEXSTRIKE_DIR,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      NO_COLOR: '1',
      TERM: 'dumb',
      HOST: '127.0.0.1',
      FLASK_RUN_HOST: '127.0.0.1',
      HEXSTRIKE_HOST: '127.0.0.1',
    },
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
  return waitForHexstrike(url, child, HEXSTRIKE_START_TIMEOUT_SEC);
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
    const list = await this.request('tools/list', {}, 60000);
    this.tools = (list.tools || []).map((tool) => ({
      name: this.id === 'hexstrike' ? tool.name : `${this.id}__${tool.name}`,
      rawName: tool.name,
      description: trimText(tool.description || `${this.id} tool ${tool.name}`, 180),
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
    return trimText(text || JSON.stringify(result), 4000);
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

async function connectServer(id, { force = false } = {}) {
  const cfg = (await loadMcpConfig()).mcpServers[id];
  if (!cfg) throw new Error(`Unknown MCP server: ${id}`);
  if (cfg.enabled === false) throw new Error(`MCP server "${id}" is off. Turn it on first.`);
  const previous = runtime.get(id);
  if (previous?.connected && !force) return previous;
  if (previous?.client) previous.client.close();

  const entry = {
    id,
    client: null,
    connected: false,
    toolCount: 0,
    lastError: '',
    fallbackReason: '',
    mode: cfg.kind === 'hexstrike' ? 'python' : 'custom',
    serverProcess: previous?.serverProcess || null,
  };
  runtime.set(id, entry);

  let activeCfg = cfg;
  if (cfg.kind === 'hexstrike') {
    let pythonReady = false;
    let reason = pythonUnavailableReason();
    if (!reason) {
      if (cfg.autostartServer !== false) {
        startedAt.hexstrike = Date.now();
        pythonReady = await startHexstrikeServer(cfg);
        entry.serverProcess = runtime.get('hexstrike')?.serverProcess || null;
        if (!pythonReady) {
          const tail = readLogTail(path.join(paths.data, 'hexstrike-server.log'), 280);
          const stillAlive = entry.serverProcess && entry.serverProcess.exitCode === null;
          reason = process.env.HEXSTRIKE_AUTOSTART === '0'
            ? 'HEXSTRIKE_AUTOSTART=0 is set and external HexStrike server is not reachable.'
            : stillAlive
              ? `Python HexStrike is still warming up on ${cfg.serverUrl || HEXSTRIKE_URL} after ${HEXSTRIKE_START_TIMEOUT_SEC}s and will auto-upgrade when ready.${tail ? ` Log: ${tail}` : ''}`
              : `Python HexStrike server did not respond on ${cfg.serverUrl || HEXSTRIKE_URL} within ${HEXSTRIKE_START_TIMEOUT_SEC}s.${tail ? ` Log: ${tail}` : ''}`;
          if (stillAlive) scheduleHexstrikeUpgrade(cfg.serverUrl || HEXSTRIKE_URL);
        }
      } else {
        pythonReady = await serverHealthy(cfg.serverUrl || HEXSTRIKE_URL);
        if (!pythonReady) {
          reason = `External HexStrike server is unreachable at ${cfg.serverUrl || HEXSTRIKE_URL}.`;
        }
      }
    }
    if (pythonReady) {
      stopUpgradeWatch();
      const pyBin = resolveHexstrikePython(cfg.cwd || HEXSTRIKE_DIR);
      if (!cfg.command || cfg.command === 'python3') {
        activeCfg = { ...cfg, command: pyBin };
      }
    } else {
      console.warn(`[mcp] Python HexStrike unavailable (${reason}); starting built-in local HexStrike MCP bridge (33 Kali tools).`);
      activeCfg = localBridgeConfig();
      entry.mode = 'local-bridge';
      entry.fallbackReason = reason;
    }
  }

  let client = new McpClient(id, activeCfg);
  try {
    await client.connect();
    entry.client = client;
    entry.connected = true;
    entry.toolCount = client.tools.length;
    entry.lastError = '';
    console.log(`[mcp] ${id} connected (${entry.mode}) with ${client.tools.length} tools`);
  } catch (err) {
    client.close();
    if (cfg.kind === 'hexstrike' && entry.mode !== 'local-bridge') {
      const tail = readLogTail(path.join(paths.data, 'mcp-hexstrike.log'), 320);
      const reason = `Python HexStrike MCP connect failed (${err.message}).${tail ? ` Log: ${tail}` : ''}`;
      console.warn(`[mcp] ${reason} Falling back to local bridge (33 Kali tools).`);
      activeCfg = localBridgeConfig();
      entry.mode = 'local-bridge';
      entry.fallbackReason = reason;
      client = new McpClient(id, activeCfg);
      try {
        await client.connect();
        entry.client = client;
        entry.connected = true;
        entry.toolCount = client.tools.length;
        entry.lastError = '';
        console.log(`[mcp] ${id} connected (local-bridge) with ${client.tools.length} tools`);
        return entry;
      } catch (bridgeErr) {
        client.close();
        entry.connected = false;
        entry.lastError = bridgeErr.message;
        throw bridgeErr;
      }
    }
    entry.connected = false;
    entry.lastError = err.message;
    throw err;
  }
  return entry;
}

async function disconnectServer(id) {
  if (id === 'hexstrike') stopUpgradeWatch();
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

export async function connectMcp(id, options) {
  return connectServer(id, options);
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
  const hexstrikeEntry = runtime.get('hexstrike');
  const hexstrikeUrl = hexstrikeEntry?.mode === 'local-bridge'
    ? 'Built-in Local MCP Bridge'
    : (cfg.mcpServers.hexstrike?.serverUrl || HEXSTRIKE_URL);
  const healthy = hexstrikeEntry?.connected || (filesPresent() ? await serverHealthy(cfg.mcpServers.hexstrike?.serverUrl || HEXSTRIKE_URL) : false);
  return {
    configured: servers.length,
    connected: servers.some((s) => s.connected),
    toolCount: tools.length,
    tools,
    servers,
    enabled: !(cfg.mcpServers.hexstrike?.enabled === false),
    installed: filesPresent() || fs.existsSync(LOCAL_BRIDGE_PATH),
    mode: hexstrikeEntry?.mode || (filesPresent() ? 'python' : 'local-bridge'),
    path: filesPresent() ? HEXSTRIKE_DIR : LOCAL_BRIDGE_PATH,
    serverUrl: hexstrikeUrl,
    serverHealthy: healthy,
    startedAt: startedAt.hexstrike || null,
    lastError: hexstrike.lastError || '',
    fallbackReason: hexstrikeEntry?.fallbackReason || '',
    serverLogTail: readLogTail(path.join(paths.data, 'hexstrike-server.log'), 600),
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
  stopUpgradeWatch();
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
