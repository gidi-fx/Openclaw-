import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { trimText } from './util.js';

const execFileAsync = promisify(execFile);
const WORDLISTS = [
  '/usr/share/wordlists/dirb/common.txt',
  '/usr/share/dirb/wordlists/common.txt',
  '/usr/share/seclists/Discovery/Web-Content/common.txt',
  '/usr/share/wfuzz/wordlist/general/common.txt',
];

function wordlist() {
  return WORDLISTS.find((file) => fs.existsSync(file)) || WORDLISTS[0];
}

/**
 * Kali tools the gateway can run from the Tools page.
 * kind: host (host/IP/CIDR), domain (host name) or url (http/https).
 */
export const KALI_TOOLS = [
  {
    id: 'nmap',
    label: 'Nmap',
    category: 'Network',
    description: 'Port and service scan of a host, IP or CIDR range.',
    kind: 'host',
    timeout: 300,
    args: (target) => ['-sV', '-T4', '--top-ports', '200', target],
  },
  {
    id: 'nikto',
    label: 'Nikto',
    category: 'Web',
    description: 'Web server scanner for common misconfigurations.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['-host', target, '-nointeractive', '-maxtime', '120s'],
  },
  {
    id: 'gobuster',
    label: 'Gobuster',
    category: 'Web',
    description: 'Directory and file brute force with a wordlist.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['dir', '-u', target, '-w', wordlist(), '-t', '20', '-q', '--no-error'],
  },
  {
    id: 'ffuf',
    label: 'ffuf',
    category: 'Web',
    description: 'Fast web fuzzing for paths and files.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['-u', `${target}/FUZZ`, '-w', wordlist(), '-mc', '200,204,301,302,307,403', '-t', '30', '-s'],
  },
  {
    id: 'whatweb',
    label: 'WhatWeb',
    category: 'Web',
    description: 'Find web servers, frameworks and versions.',
    kind: 'url',
    timeout: 180,
    args: (target) => ['--color=never', '--no-errors', target],
  },
  {
    id: 'dirb',
    label: 'DIRB',
    category: 'Web',
    description: 'Find hidden paths on a web server.',
    kind: 'url',
    timeout: 300,
    args: (target) => [target, wordlist(), '-S', '-w'],
  },
  {
    id: 'wfuzz',
    label: 'Wfuzz',
    category: 'Web',
    description: 'Fuzz parameters and paths on a web server.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['-w', wordlist(), `${target}/FUZZ`, '--hc', '404', '-t', '20'],
  },
  {
    id: 'sqlmap',
    label: 'sqlmap',
    category: 'Web',
    description: 'Check a URL for SQL injection. Safe batch mode.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['-u', target, '--batch', '--smart', '--level', '1', '--risk', '1', '--timeout', '10'],
  },
  {
    id: 'dnsenum',
    label: 'DNSenum',
    category: 'DNS',
    description: 'DNS records, zone transfer and subdomain lookup.',
    kind: 'domain',
    timeout: 240,
    args: (target) => [target],
  },
  {
    id: 'dig',
    label: 'dig',
    category: 'DNS',
    description: 'Short DNS answer for a host name.',
    kind: 'domain',
    timeout: 60,
    args: (target) => ['+short', target],
  },
  {
    id: 'whois',
    label: 'Whois',
    category: 'DNS',
    description: 'Registration data for a domain.',
    kind: 'domain',
    timeout: 60,
    args: (target) => [target],
  },
  {
    id: 'host',
    label: 'host',
    category: 'DNS',
    description: 'Resolve a host name to addresses.',
    kind: 'domain',
    timeout: 60,
    args: (target) => [target],
  },
  {
    id: 'sslscan',
    label: 'sslscan',
    category: 'TLS',
    description: 'Check TLS versions, ciphers and certificate details.',
    kind: 'url',
    timeout: 180,
    args: (target) => ['--no-colour', target],
  },
  {
    id: 'wafw00f',
    label: 'wafw00f',
    category: 'Web',
    description: 'Detect a web application firewall in front of a site.',
    kind: 'url',
    timeout: 180,
    args: (target) => [target],
  },
  {
    id: 'dnsrecon',
    label: 'DNSRecon',
    category: 'DNS',
    description: 'Standard DNS records and subdomain scan.',
    kind: 'domain',
    timeout: 240,
    args: (target) => ['-d', target, '-t', 'std'],
  },
  {
    id: 'traceroute',
    label: 'traceroute',
    category: 'Network',
    description: 'Show the network path to a host.',
    kind: 'host',
    timeout: 120,
    args: (target) => ['-n', '-m', '20', '-w', '2', target],
  },
  {
    id: 'ping',
    label: 'ping',
    category: 'Network',
    description: 'Send four ICMP echo requests to a host.',
    kind: 'host',
    timeout: 60,
    args: (target) => ['-c', '4', '-W', '2', target],
  },
  {
    id: 'nbtscan',
    label: 'NBTScan',
    category: 'Network',
    description: 'NetBIOS name scan of a host or range.',
    kind: 'host',
    timeout: 120,
    args: (target) => [target],
  },
  {
    id: 'enum4linux',
    label: 'Enum4linux',
    category: 'Network',
    description: 'SMB and NetBIOS enumeration of a Windows host.',
    kind: 'host',
    timeout: 300,
    args: (target) => ['-a', target],
  },
  {
    id: 'tcpdump',
    label: 'tcpdump',
    category: 'Network',
    description: 'List network interfaces. Packet capture needs extra flags.',
    kind: 'none',
    timeout: 30,
    args: () => ['-D'],
  },
];

/** Tools that are installed but need manual flags, so the Run button is hidden. */
const INSTALLED_ONLY = [
  { id: 'hydra', label: 'Hydra', description: 'Login brute force. Run it from the shell tool.' },
  { id: 'john', label: 'John the Ripper', description: 'Password hash cracking.' },
  { id: 'hashcat', label: 'Hashcat', description: 'GPU/CPU hash cracking.' },
  { id: 'nc', label: 'Netcat', description: 'TCP/UDP client and listener.' },
  { id: 'socat', label: 'Socat', description: 'Bidirectional data relay.' },
  { id: 'curl', label: 'curl', description: 'HTTP client.' },
  { id: 'wget', label: 'wget', description: 'File downloader.' },
  { id: 'smbclient', label: 'smbclient', description: 'SMB share and file access.' },
  { id: 'medusa', label: 'Medusa', description: 'Parallel login brute force.' },
  { id: 'masscan', label: 'masscan', description: 'Fast port scan. Needs root and extra flags.' },
  { id: 'searchsploit', label: 'SearchSploit', description: 'Search the local Exploit-DB copy.' },
  { id: 'impacket-smbserver', label: 'Impacket', description: 'SMB, Kerberos and AD scripts.' },
];

function which(binary) {
  return new Promise((resolve) => {
    execFile('sh', ['-c', `command -v ${binary}`], { timeout: 4000 }, (err, stdout) => {
      resolve(err ? '' : String(stdout).trim());
    });
  });
}

/**
 * Facts about the runtime, used to explain why the tools are missing.
 * Example cause: the app runs on the plain Node runtime, not the Docker image.
 */
export async function kaliEnvironment() {
  const tools = await kaliStatus();
  const found = tools.filter((tool) => tool.installed).map((tool) => tool.id);
  const inContainer = fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv');
  const python = await which('python3');
  const hexstrikeDir = process.env.HEXSTRIKE_DIR || '/opt/hexstrike';
  const hexstrikeInstalled = fs.existsSync(`${hexstrikeDir}/hexstrike_mcp.py`);

  let hint = '';
  if (!found.length) {
    hint = inContainer
      ? 'This container has no security tools. Rebuild from the Dockerfile with the apt step, or set the Docker build args INSTALL_TOOLS=1.'
      : 'This app is not running in the Docker image, so the package install step never ran. On Render, create the service as a Docker service from render.yaml (runtime: docker), not as a Node web service.';
  } else if (!hexstrikeInstalled) {
    hint = 'HexStrike is not in this image. Rebuild with INSTALL_HEXSTRIKE=1, or point HEXSTRIKE_SERVER_URL at a HexStrike server you host.';
  }

  return {
    inContainer,
    toolsFound: found.length,
    tools: found,
    python: python || '',
    hexstrikeDir,
    hexstrikeInstalled,
    isRoot: typeof process.getuid === 'function' && process.getuid() === 0,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    dataDir: process.env.OPENCLAW_DATA_DIR || '/data',
    hint,
  };
}

let cache = { at: 0, value: null };

export async function kaliStatus() {
  if (cache.value && Date.now() - cache.at < 60000) return cache.value;
  const all = [...KALI_TOOLS.map((t) => ({ ...t, runnable: t.kind !== 'none' })), ...INSTALLED_ONLY.map((t) => ({ ...t, runnable: false }))];
  const checked = await Promise.all(all.map(async (tool) => {
    const file = await which(tool.id === 'nc' ? 'nc' : tool.id);
    return {
      id: tool.id,
      label: tool.label,
      category: tool.category || 'Tools',
      description: tool.description,
      kind: tool.kind || '',
      installed: Boolean(file),
      path: file,
      runnable: Boolean(tool.runnable && file),
    };
  }));
  cache = { at: Date.now(), value: checked };
  return checked;
}

function invalid(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

export function normalizeTarget(kind, raw) {
  const target = String(raw || '').trim();
  if (!target) throw invalid('Enter a target host or URL.');
  if (target.length > 253) throw invalid('Target is too long.');
  if (target.startsWith('-')) throw invalid('Target cannot start with "-".');

  if (kind === 'url') {
    const withProto = /^https?:\/\//i.test(target) ? target : `https://${target}`;
    let parsed;
    try {
      parsed = new URL(withProto);
    } catch {
      throw invalid('Enter a valid URL, for example https://example.com');
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw invalid('Only http and https targets are allowed.');
    if (!/^[a-zA-Z0-9.\-:[\]]+$/.test(parsed.hostname)) throw invalid('Host name has characters that are not allowed.');
    if (parsed.username || parsed.password) throw invalid('Do not put login data in the URL.');
    return withProto.replace(/\/+$/, '');
  }

  if (!/^[a-zA-Z0-9.\-:[\]]+$/.test(target)) {
    throw invalid('Target may only contain letters, numbers, dots, colons, dashes and brackets.');
  }
  return target;
}

export function kaliTool(id) {
  return KALI_TOOLS.find((tool) => tool.id === id) || null;
}

export async function runKaliTool(id, rawTarget) {
  const tool = kaliTool(id);
  if (!tool) throw invalid(`Unknown Kali tool: ${id}`);
  const file = await which(id);
  if (!file) throw invalid(`${tool.label} is not installed in this image.`);
  const target = tool.kind === 'none' ? '' : normalizeTarget(tool.kind, rawTarget);
  const args = tool.args(target);
  const started = Date.now();
  const command = `${tool.id === 'nc' ? 'nc' : id} ${args.join(' ')}`.trim();

  return new Promise((resolve) => {
    const child = spawn(id === 'nc' ? 'nc' : id, args, {
      timeout: tool.timeout * 1000,
      env: { ...process.env, LANG: 'C.UTF-8', TERM: 'dumb' },
    });
    let output = '';
    const push = (chunk) => {
      output += chunk.toString();
      if (output.length > 400000) output = output.slice(-400000);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    child.on('error', (err) => {
      resolve({ ok: false, command, output: `Could not start ${id}: ${err.message}`, exitCode: -1, durationMs: Date.now() - started });
    });
    child.on('close', (code) => {
      resolve({
        ok: code === 0,
        command,
        output: trimText(output.trim() || `(no output) exit=${code}`, 20000),
        exitCode: code ?? -1,
        durationMs: Date.now() - started,
      });
    });
  });
}

export async function runInstalledCommand(id, args, timeoutSec = 60) {
  const safeId = String(id || '');
  if (!/^[a-z0-9_-]+$/.test(safeId)) throw invalid('Bad tool name.');
  const file = await which(safeId);
  if (!file) throw invalid(`${safeId} is not installed.`);
  const list = Array.isArray(args) ? args.map(String) : [];
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(file, list, {
      timeout: timeoutSec * 1000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LANG: 'C.UTF-8' },
    });
    return { ok: true, output: trimText(`${stdout}${stderr ? `\n${stderr}` : ''}`.trim() || '(no output)', 20000), exitCode: 0, durationMs: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      output: trimText(`${err.stdout || ''}${err.stderr || ''}`.trim() || err.message, 20000),
      exitCode: err.code || -1,
      durationMs: Date.now() - started,
    };
  }
}
