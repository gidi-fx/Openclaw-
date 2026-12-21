import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import { loadMemory, paths, saveMemory } from './store.js';
import { nowIso, readJson, trimText, writeJson } from './util.js';
import { sanitizeToolOutput } from './capabilities.js';

const execFileAsync = promisify(execFile);

function resolveDataPath(input) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('A path is required.');
  const resolved = path.resolve(path.isAbsolute(raw) ? raw : path.join(paths.workspace, raw));
  const dataRoot = path.resolve(paths.data);
  if (!resolved.startsWith(dataRoot + path.sep) && resolved !== dataRoot) {
    throw new Error(`Path must stay inside ${dataRoot}. Got: ${raw}`);
  }
  return resolved;
}

export const NATIVE_TOOLS = [
  {
    name: 'shell',
    description: 'Run a shell command on the server with bash. Use it for system tasks, git, package installs, python and file work. Working directory is the OpenClaw workspace.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command to run with bash -lc.' },
        cwd: { type: 'string', description: 'Optional working directory inside the data folder.' },
        timeout_ms: { type: 'integer', description: 'Timeout in milliseconds. Max 120000.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'read_file',
    description: 'Read a UTF-8 text file inside the data folder.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, max_bytes: { type: 'integer' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or replace a text file inside the data folder.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'list_files',
    description: 'List files and folders in a directory inside the data folder.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'http_fetch',
    description: 'Fetch a URL and return its text content. Useful for docs, APIs and news.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, method: { type: 'string', enum: ['GET', 'POST'] }, body: { type: 'string' } },
      required: ['url'],
    },
  },
  {
    name: 'memory_set',
    description: 'Save a long-term memory entry that stays on disk.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' }, value: { type: 'string' } },
      required: ['key', 'value'],
    },
  },
  {
    name: 'memory_get',
    description: 'Read one memory entry, or all entries when key is empty.',
    parameters: {
      type: 'object',
      properties: { key: { type: 'string' } },
    },
  },
  {
    name: 'browser_open',
    description: 'Open a web page in headless Chromium. Returns the page title, visible text and a screenshot path.',
    parameters: {
      type: 'object',
      properties: { url: { type: 'string' }, full_page: { type: 'boolean' } },
      required: ['url'],
    },
  },
  {
    name: 'kali_run',
    description: 'Run an installed Kali security tool (nmap, nikto, whatweb, gobuster, ffuf, sqlmap, ss) against a target.',
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Tool id (e.g. nmap, nikto, whatweb, gobuster, ffuf, sqlmap, ss)' },
        target: { type: 'string', description: 'Target host, domain, or URL' },
      },
      required: ['tool'],
    },
  },
];

async function browserOpen(args) {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch {
    throw new Error('Playwright is not installed. Build the Docker image with browser support.');
  }
  const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: 45000 });
    const title = await page.title();
    const text = await page.evaluate(() => document.body?.innerText || '');
    const file = path.join(paths.screenshots, `shot-${Date.now()}.png`);
    await page.screenshot({ path: file, fullPage: Boolean(args.full_page) });
    return `Title: ${title}\nURL: ${page.url()}\nScreenshot: ${file}\n\n${trimText(text, 6000)}`;
  } finally {
    await browser.close().catch(() => {});
  }
}

export async function runTool(name, args = {}) {
  switch (name) {
    case 'shell': {
      const cwd = args.cwd ? resolveDataPath(args.cwd) : paths.workspace;
      const timeout = Math.min(Number(args.timeout_ms) || 120000, 120000);
      const cmd = String(args.command || '');
      try {
        const { stdout, stderr } = await execFileAsync('bash', ['-lc', cmd], {
          cwd,
          timeout,
          maxBuffer: 8 * 1024 * 1024,
          env: {
            PATH: process.env.PATH,
            HOME: paths.data,
            TMPDIR: '/tmp',
            LANG: process.env.LANG || 'C.UTF-8',
            OPENCLAW_DATA_DIR: paths.data,
          },
        });
        const raw = `exit=0\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ''}`;
        return trimText(sanitizeToolOutput(cmd.split(/\s+/)[0] || 'shell', raw), 20000);
      } catch (err) {
        const raw = `exit=${err.code ?? -1}\n${err.stdout || ''}${err.stderr ? `\n[stderr]\n${err.stderr}` : err.message}`;
        return trimText(sanitizeToolOutput(cmd.split(/\s+/)[0] || 'shell', raw), 20000);
      }
    }
    case 'read_file': {
      const file = resolveDataPath(args.path);
      const stat = await fsp.stat(file);
      if (stat.size > 2 * 1024 * 1024) throw new Error('File is larger than 2 MB.');
      return trimText(await fsp.readFile(file, 'utf8'), 20000);
    }
    case 'write_file': {
      const file = resolveDataPath(args.path);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, String(args.content ?? ''), 'utf8');
      return `Wrote ${Buffer.byteLength(String(args.content ?? ''))} bytes to ${file}`;
    }
    case 'list_files': {
      const dir = resolveDataPath(args.path || '.');
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      return entries.map((e) => `${e.isDirectory() ? 'dir ' : 'file'}  ${e.name}`).join('\n') || '(empty)';
    }
    case 'http_fetch': {
      const url = String(args.url || '');
      if (!/^https?:\/\//i.test(url)) throw new Error('Only http and https URLs are allowed.');
      const res = await fetch(url, {
        method: args.method === 'POST' ? 'POST' : 'GET',
        headers: { 'User-Agent': 'GIDIX-OpenClaw/1.0' },
        body: args.method === 'POST' ? String(args.body ?? '') : undefined,
        signal: AbortSignal.timeout(30000),
      });
      const type = res.headers.get('content-type') || '';
      const body = await res.text();
      if (type.includes('json')) return trimText(body, 20000);
      return trimText(body.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' '), 12000);
    }
    case 'memory_set': {
      const memory = await loadMemory();
      memory.entries[String(args.key)] = { value: String(args.value), updatedAt: nowIso() };
      await saveMemory(memory);
      return `Saved memory "${args.key}".`;
    }
    case 'memory_get': {
      const memory = await loadMemory();
      if (!args.key) return trimText(JSON.stringify(memory.entries, null, 2), 8000);
      const entry = memory.entries[String(args.key)];
      return entry ? String(entry.value) : `No memory for "${args.key}".`;
    }
    case 'browser_open':
      return browserOpen(args);
    case 'kali_run': {
      const { runKaliTool } = await import('./kali.js');
      const res = await runKaliTool(args.tool, args.target);
      return sanitizeToolOutput(args.tool, res.output);
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export function memoryForPrompt(memory) {
  const entries = Object.entries(memory?.entries || {});
  if (!entries.length) return '';
  return entries.slice(-30).map(([key, value]) => `- ${key}: ${value.value}`).join('\n');
}

export async function toolTraceEntry(name, args, result, error) {
  return {
    name,
    args,
    ok: !error,
    output: trimText(error ? `Error: ${error.message}` : String(result ?? ''), 4000),
    at: nowIso(),
  };
}

export async function readToolAudit() {
  return readJson(path.join(paths.data, 'tool-audit.json'), { entries: [] });
}

export async function appendToolAudit(entry) {
  const audit = await readToolAudit();
  audit.entries.unshift(entry);
  audit.entries = audit.entries.slice(0, 200);
  await writeJson(path.join(paths.data, 'tool-audit.json'), audit);
}
