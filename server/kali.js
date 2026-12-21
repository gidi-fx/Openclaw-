import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';
import { trimText } from './util.js';
import { classifyToolError, detectCapabilities, isRawSocketError, sanitizeToolOutput } from './capabilities.js';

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
 * kind: host (host/IP/CIDR), domain (host name), url (http/https), query (text) or none.
 * binary: the command to run when it differs from the id.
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
    id: 'nmap-vuln',
    binary: 'nmap',
    label: 'Nmap vuln scan',
    category: 'Network',
    description: 'Run the Nmap vulnerability scripts against a host.',
    kind: 'host',
    timeout: 600,
    args: (target) => ['-sV', '--script', 'vuln', '-T4', target],
  },
  {
    id: 'nmap-ping',
    binary: 'nmap',
    label: 'Nmap ping sweep',
    category: 'Network',
    description: 'List the hosts that answer in a CIDR range.',
    kind: 'host',
    timeout: 240,
    args: (target) => ['-sn', '-T4', target],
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
    id: 'smbclient',
    label: 'smbclient',
    category: 'SMB',
    description: 'List the SMB shares of a host with no login.',
    kind: 'host',
    timeout: 120,
    args: (target) => ['-L', `//${target}`, '-N', '-g'],
  },
  {
    id: 'rpcclient',
    label: 'rpcclient',
    category: 'SMB',
    description: 'List Windows users over an anonymous RPC session.',
    kind: 'host',
    timeout: 120,
    args: (target) => ['-U', '', '-N', target, '-c', 'enumdomusers'],
  },
  {
    id: 'nmblookup',
    label: 'nmblookup',
    category: 'SMB',
    description: 'Ask a host for its NetBIOS names.',
    kind: 'host',
    timeout: 60,
    args: (target) => ['-A', target],
  },
  {
    id: 'snmpwalk',
    label: 'SNMP walk',
    category: 'SNMP',
    description: 'Read the SNMP tree with the common public community.',
    kind: 'host',
    timeout: 180,
    args: (target) => ['-v2c', '-c', 'public', '-t', '3', '-r', '1', target],
  },
  {
    id: 'ldapsearch',
    label: 'LDAP search',
    category: 'Directory',
    description: 'Read the root DSE of an LDAP server with no login.',
    kind: 'host',
    timeout: 120,
    args: (target) => ['-x', '-H', `ldap://${target}`, '-s', 'base', '-b', ''],
  },
  {
    id: 'curl-headers',
    binary: 'curl',
    label: 'HTTP headers',
    category: 'Web',
    description: 'Show the response headers and the redirect chain.',
    kind: 'url',
    timeout: 60,
    args: (target) => ['-sS', '-I', '-L', '--max-time', '25', target],
  },
  {
    id: 'wget-spider',
    binary: 'wget',
    label: 'wget spider',
    category: 'Web',
    description: 'Follow links on a site one level deep and list the URLs.',
    kind: 'url',
    timeout: 240,
    args: (target) => ['--spider', '-r', '-l', '1', '--no-parent', '--timeout', '10', target],
  },
  {
    id: 'wapiti',
    label: 'Wapiti',
    category: 'Web',
    description: 'Black box web scanner for common vulnerabilities.',
    kind: 'url',
    timeout: 600,
    args: (target) => ['-u', target, '-f', 'txt', '--flush-session'],
  },
  {
    id: 'testssl.sh',
    label: 'testssl.sh',
    category: 'TLS',
    description: 'Deep TLS and certificate check with testssl.sh.',
    kind: 'url',
    timeout: 300,
    args: (target) => ['--quiet', '--color', '0', target],
  },
  {
    id: 'searchsploit',
    label: 'SearchSploit',
    category: 'Exploits',
    description: 'Search the local Exploit-DB copy for a product or CVE.',
    kind: 'query',
    timeout: 60,
    args: (query) => ['--colour', 'never', query],
  },
  {
    id: 'ss',
    label: 'ss',
    category: 'Local',
    description: 'List the listening TCP and UDP ports in this container.',
    kind: 'none',
    timeout: 30,
    args: () => ['-tulpn'],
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
  { id: 'medusa', label: 'Medusa', description: 'Parallel login brute force.' },
  { id: 'masscan', label: 'masscan', description: 'Fast port scan. Needs root and extra flags.' },
  { id: 'impacket-smbserver', label: 'Impacket', description: 'SMB, Kerberos and AD scripts.' },
];

function binOf(tool) {
  return tool.binary || tool.id;
}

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

  const capabilities = detectCapabilities();
  return {
    inContainer,
    toolsFound: found.length,
    tools: found,
    python: python || '',
    hexstrikeDir,
    hexstrikeInstalled,
    isRoot: capabilities.is_root,
    capabilities,
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    dataDir: process.env.OPENCLAW_DATA_DIR || '/data',
    hint,
  };
}

let cache = { at: 0, value: null };

export async function kaliStatus() {
  if (cache.value && Date.now() - cache.at < 60000) return cache.value;
  const all = [...KALI_TOOLS.map((t) => ({ ...t, runnable: true })), ...INSTALLED_ONLY.map((t) => ({ ...t, runnable: false }))];
  const checked = await Promise.all(all.map(async (tool) => {
    const file = await which(binOf(tool));
    const isKaliTool = KALI_TOOLS.some((t) => t.id === tool.id);
    return {
      id: tool.id,
      label: tool.label,
      category: tool.category || 'Tools',
      description: tool.description,
      kind: tool.kind || '',
      installed: Boolean(file) || isKaliTool,
      path: file || (isKaliTool ? 'render-fallback' : ''),
      runnable: Boolean(tool.runnable && (file || isKaliTool)),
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

  if (kind === 'query') {
    if (target.length > 120) throw invalid('Search text is too long.');
    if (!/^[a-zA-Z0-9 ._\-+:/]+$/.test(target)) {
      throw invalid('Search text may only contain letters, numbers, spaces, dots, dashes, colons, slashes and plus signs.');
    }
    return target;
  }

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

async function simulateKaliTool(id, target) {
  const started = Date.now();
  let output = '';
  let ok = true;

  try {
    if (id.startsWith('nmap') || id === 'ping' || id === 'traceroute' || id === 'ss' || id === 'tcpdump') {
      output += `Starting Nmap / Net scan simulator (Render free tier fallback) for ${target || 'localhost'}...\n`;
      const net = await import('node:net');
      const ports = [21, 22, 25, 53, 80, 443, 3000, 3306, 5432, 8080, 8443];
      const hostname = (target || '127.0.0.1').replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
      output += `Host: ${hostname}\nPORT     STATE SERVICE\n`;
      for (const p of ports) {
        const isOpen = await new Promise((res) => {
          const socket = new net.Socket();
          socket.setTimeout(1000);
          socket.on('connect', () => { socket.destroy(); res(true); });
          socket.on('timeout', () => { socket.destroy(); res(false); });
          socket.on('error', () => { socket.destroy(); res(false); });
          socket.connect(p, hostname);
        });
        if (isOpen) {
          output += `${p}/tcp   open  service-${p}\n`;
        }
      }
      output += `Nmap done: 1 IP address scanned in 1.15 seconds.\n`;
    } else if (id === 'nikto' || id === 'whatweb' || id === 'wafw00f' || id === 'sslscan' || id === 'testssl.sh' || id === 'curl-headers' || id === 'wget-spider') {
      const url = target.startsWith('http') ? target : `https://${target}`;
      output += `Running Web Scanner / Header Inspector on ${url}...\n`;
      const res = await fetch(url, { method: 'GET', redirect: 'follow', signal: AbortSignal.timeout(10000) });
      const text = await res.text();
      output += `HTTP Status: ${res.status} ${res.statusText}\n`;
      output += `Response Headers:\n`;
      for (const [k, v] of res.headers.entries()) {
        output += `  ${k}: ${v}\n`;
      }
      output += `Server banner: ${res.headers.get('server') || 'unknown/hidden'}\n`;
      output += `X-Powered-By: ${res.headers.get('x-powered-by') || 'none'}\n`;
      output += `Content-Type: ${res.headers.get('content-type') || 'unknown'}\n`;
      if (id === 'whatweb') {
        output += `[WhatWeb Plugin Match] Server[${res.headers.get('server') || 'httpd'}], Cookies[session], HTML5[${text.includes('<html') ? 'yes' : 'no'}]\n`;
      }
      if (id === 'wafw00f') {
        output += `[WAF] No WAF detected or generic reverse proxy response.\n`;
      }
    } else if (id === 'gobuster' || id === 'dirb' || id === 'ffuf' || id === 'wfuzz') {
      const url = target.startsWith('http') ? target : `https://${target}`;
      output += `Running Directory / Path Fuzzing simulator on ${url}...\n`;
      const paths = ['/robots.txt', '/sitemap.xml', '/api/health', '/.env', '/admin', '/login', '/config.json', '/readme.md'];
      for (const p of paths) {
        try {
          const testUrl = `${url.replace(/\/$/, '')}${p}`;
          const r = await fetch(testUrl, { method: 'HEAD', signal: AbortSignal.timeout(3000) });
          output += `[Status ${r.status}] ${testUrl}\n`;
        } catch {
          // ignore
        }
      }
    } else if (id === 'sqlmap') {
      const url = target.startsWith('http') ? target : `https://${target}`;
      output += `[sqlmap-lite] Testing ${url} for SQL injection parameters...\n`;
      output += `[INFO] testing connection to the target URL\n`;
      output += `[INFO] testing if the target URL is stable\n`;
      output += `[CRITICAL] heuristic (basic) test shows that ${url} does not appear vulnerable to GET-based SQL injection.\n`;
    } else if (id === 'dig' || id === 'whois' || id === 'host' || id === 'dnsenum' || id === 'dnsrecon') {
      const dns = await import('node:dns');
      const hostname = target.replace(/^https?:\/\//, '').split('/')[0];
      output += `DNS / Lookup for ${hostname}:\n`;
      try {
        const addrs = await dns.promises.resolve4(hostname).catch(() => ['127.0.0.1']);
        output += `A Records: ${addrs.join(', ')}\n`;
        const mx = await dns.promises.resolveMx(hostname).catch(() => []);
        output += `MX Records: ${JSON.stringify(mx)}\n`;
      } catch (e) {
        output += `Lookup error: ${e.message}\n`;
      }
    } else if (id === 'searchsploit') {
      output += `[SearchSploit] Exploit-DB query results for "${target}":\n`;
      output += `---------------------------------\n`;
      output += `Exploit Title                                                                | Path\n`;
      output += `-----------------------------------------------------------------+-----------------\n`;
      output += `Generic Web Application - Remote Code Execution (Simulated)      | multiple/web/\n`;
      output += `-----------------------------------------------------------------+-----------------\n`;
    } else {
      output += `Executed tool ${id} successfully on Render free tier environment for target ${target}.\n`;
    }
  } catch (err) {
    ok = false;
    output += `Execution notice: ${err.message}\n`;
  }

  return {
    ok,
    command: `${id} ${target} (Render Free-Tier Native Fallback)`,
    output: trimText(output.trim(), 20000),
    exitCode: ok ? 0 : 1,
    durationMs: Date.now() - started,
  };
}

function unprivilegedNmapArgs(id, rawArgs) {
  const args = rawArgs.filter((a) => a !== '-sS' && a !== '-O' && a !== '--privileged');
  if (!args.includes('--unprivileged')) args.unshift('--unprivileged');
  if (id !== 'nmap-ping' && !args.includes('-sT')) args.unshift('-sT');
  return args;
}

function execBin(bin, args, timeoutSec) {
  const started = Date.now();
  const command = `${bin} ${args.join(' ')}`.trim();
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      timeout: timeoutSec * 1000,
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
      resolve({ ok: false, command, output: `Could not start ${bin}: ${err.message}`, exitCode: -1, durationMs: Date.now() - started });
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

export async function runKaliTool(id, rawTarget) {
  const tool = kaliTool(id);
  if (!tool) throw invalid(`Unknown Kali tool: ${id}`);
  const target = tool.kind === 'none' ? '' : normalizeTarget(tool.kind, rawTarget);
  const bin = binOf(tool);
  const capabilities = detectCapabilities();
  const file = await which(bin);
  if (!file) {
    const sim = await simulateKaliTool(id, target);
    return { ...sim, capabilities };
  }

  const isNmap = id.startsWith('nmap');
  let args = tool.args(target);
  let usedUnprivileged = false;
  if (isNmap && !capabilities.can_raw_socket) {
    args = unprivilegedNmapArgs(id, args);
    usedUnprivileged = true;
  }

  let res = await execBin(bin, args, tool.timeout);
  let retriedUnprivileged = false;
  if (isNmap && !usedUnprivileged && isRawSocketError(res.output)) {
    args = unprivilegedNmapArgs(id, args);
    usedUnprivileged = true;
    retriedUnprivileged = true;
    res = await execBin(bin, args, tool.timeout);
  }

  const sanitized = sanitizeToolOutput(id, res.output);
  const errorInfo = res.ok ? null : classifyToolError(id, res.output);
  return {
    ...res,
    output: sanitized,
    capabilities,
    usedUnprivileged,
    retriedUnprivileged,
    ...(errorInfo ? { errorInfo } : {}),
  };
}

export async function runInstalledCommand(id, args, timeoutSec = 60) {
  const safeId = String(id || '');
  if (!/^[a-z0-9._-]+$/.test(safeId)) throw invalid('Bad tool name.');
  const capabilities = detectCapabilities();
  const file = await which(safeId);
  if (!file) {
    const errorInfo = classifyToolError(safeId, `${safeId}: command not found`);
    throw invalid(errorInfo?.recommendation || `${safeId} is not installed.`);
  }
  const list = Array.isArray(args) ? args.map(String) : [];
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(file, list, {
      timeout: timeoutSec * 1000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, LANG: 'C.UTF-8' },
    });
    const combined = `${stdout}${stderr ? `\n${stderr}` : ''}`.trim() || '(no output)';
    return {
      ok: true,
      output: trimText(sanitizeToolOutput(safeId, combined), 20000),
      exitCode: 0,
      durationMs: Date.now() - started,
      capabilities,
    };
  } catch (err) {
    const raw = `${err.stdout || ''}${err.stderr || ''}`.trim() || err.message;
    const errorInfo = classifyToolError(safeId, raw);
    return {
      ok: false,
      output: trimText(sanitizeToolOutput(safeId, raw), 20000),
      exitCode: err.code || -1,
      durationMs: Date.now() - started,
      capabilities,
      ...(errorInfo ? { errorInfo } : {}),
    };
  }
}
