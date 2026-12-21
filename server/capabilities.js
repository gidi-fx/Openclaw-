import fs from 'node:fs';

const CAP_NET_RAW_BIT = 1n << 13n;

const RAW_SOCKET_ERROR_RE = /couldn'?t open a raw socket|operation not permitted|raw socket|\beperm\b|socket\(\) failed|requires root privileges|you requested a scan type which requires root/i;
const HASHCAT_GPU_RE = /clGetPlatformIDs|no opencl|no devices found|cuda|nvidia-smi|device #\d+|opencl|nvrtc|hip|driver|failed to load/i;
const NOT_INSTALLED_RE = /command not found|not installed|no such file or directory|enoent/i;
const SETCAP_SUGGESTION_RE = /^[^\n]*(?:sudo\s+setcap|setcap\s+['"]?cap_net_raw|cap_net_raw=\+ep)[^\n]*$/gim;

const NETWORK_RAW_TOOLS = new Set([
  'nmap',
  'nmap-vuln',
  'nmap-ping',
  'masscan',
  'tcpdump',
  'hping3',
  'arp-scan',
  'rustscan',
]);

const OFFLINE_CRACK_TOOLS = new Set([
  'hashcat',
  'john',
  'hydra',
  'medusa',
]);

let cachedCaps = null;

function readCapEffBit(bit) {
  try {
    const status = fs.readFileSync('/proc/self/status', 'utf8');
    const match = status.match(/^CapEff:\s*([0-9a-fA-F]+)$/m);
    if (!match) return null;
    const capEff = BigInt(`0x${match[1]}`);
    return (capEff & bit) !== 0n;
  } catch {
    return null;
  }
}

function isContainerized() {
  if (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv')) return true;
  try {
    const cgroup = fs.readFileSync('/proc/1/cgroup', 'utf8');
    if (/docker|containerd|kubepods|lxc|podman/i.test(cgroup)) return true;
  } catch {
    /* ignore */
  }
  return Boolean(process.env.RENDER || process.env.KUBERNETES_SERVICE_HOST);
}

/**
 * Detect actual kernel/runtime capabilities without executing privileged commands.
 */
export function detectCapabilities({ refresh = false } = {}) {
  if (cachedCaps && !refresh) return cachedCaps;
  const effective_uid = typeof process.geteuid === 'function' ? process.geteuid() : -1;
  const is_root = effective_uid === 0;
  const containerized = isContainerized();
  const capBit = readCapEffBit(CAP_NET_RAW_BIT);
  // If kernel CapEff is readable, trust it directly (containers often run uid=0 without CAP_NET_RAW).
  const can_raw_socket = capBit !== null ? capBit : is_root && !containerized;
  const allow_sudo_setcap = process.env.ALLOW_PRIVILEGE_ESCALATION_HINTS === '1';

  cachedCaps = {
    effective_uid,
    is_root,
    containerized,
    can_raw_socket,
    allow_sudo_setcap,
    platform: process.platform,
    arch: process.arch,
  };
  return cachedCaps;
}

export function normalizeToolId(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^hexstrike_/, '')
    .replace(/^kali:/, '')
    .replace(/^hexstrike:/, '')
    .replace(/_/g, '-')
    .trim();
}

export function isNetworkRawTool(name) {
  const id = normalizeToolId(name);
  return NETWORK_RAW_TOOLS.has(id) || id.startsWith('nmap');
}

export function isOfflineCrackTool(name) {
  const id = normalizeToolId(name);
  return OFFLINE_CRACK_TOOLS.has(id) || id.includes('hashcat') || id.includes('john');
}

export function isRawSocketError(text) {
  return RAW_SOCKET_ERROR_RE.test(String(text || ''));
}

export function stripSetcapHints(text, { allow = false } = {}) {
  const input = String(text || '');
  if (allow) return input;
  return input
    .replace(SETCAP_SUGGESTION_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Classify a tool execution failure and return structured capability/remediation metadata.
 * Never suggests `sudo setcap` unless deployment policy explicitly enables it,
 * and never emits `cap_net_raw` for non-network tools like hashcat.
 */
export function classifyToolError(toolName, rawOutput) {
  const caps = detectCapabilities();
  const text = String(rawOutput || '');
  const id = normalizeToolId(toolName);
  const netTool = isNetworkRawTool(id);
  const crackTool = isOfflineCrackTool(id);

  if (crackTool) {
    let reason = 'tool_error';
    let recommendation = 'Check the tool binary, hash mode/format, input file paths, and available CPU/GPU runtime.';
    if (NOT_INSTALLED_RE.test(text)) {
      reason = 'binary_missing';
      recommendation = `Binary "${id}" is not installed in this runtime image.`;
    } else if (HASHCAT_GPU_RE.test(text)) {
      reason = 'opencl_or_gpu_error';
      recommendation = 'No usable GPU/OpenCL/CUDA device was detected. On CPU-only containers, use a CPU OpenCL runtime (e.g. pocl-opencl-icd) or run with "-D 1" / "--force". Raw-socket capabilities do not apply to offline cracking tools.';
    } else if (/permission denied|eperm/i.test(text)) {
      reason = 'file_permission_error';
      recommendation = 'Check read/write permissions on the hash file, wordlist, and potfile directory. Raw-socket network privileges do not apply to offline cracking tools.';
    }
    return {
      category: 'offline_tool',
      tool: id,
      reason,
      recommendation,
      capabilities: caps,
    };
  }

  if (netTool && isRawSocketError(text)) {
    const isNmap = id.startsWith('nmap');
    return {
      category: 'network_raw_socket',
      tool: id,
      reason: 'raw_socket_not_permitted',
      recommendation: isNmap
        ? `Raw sockets (CAP_NET_RAW) are not available in this ${caps.containerized ? 'restricted container' : 'runtime'} (uid=${caps.effective_uid}). Use unprivileged TCP connect scanning: "nmap --unprivileged -sT" (or "--unprivileged -sn" for host discovery).`
        : `Raw sockets (CAP_NET_RAW) are not available in this ${caps.containerized ? 'restricted container' : 'runtime'} (uid=${caps.effective_uid}). Switch to an unprivileged TCP-based alternative where supported.`,
      capabilities: caps,
    };
  }

  if (NOT_INSTALLED_RE.test(text)) {
    return {
      category: 'missing_binary',
      tool: id,
      reason: 'binary_missing',
      recommendation: `Binary "${id}" is not installed in this runtime image.`,
      capabilities: caps,
    };
  }

  return null;
}

/**
 * Strip bogus setcap/cap_net_raw hints and attach structured, accurate remediation when applicable.
 */
export function sanitizeToolOutput(toolName, rawOutput) {
  const caps = detectCapabilities();
  const crackTool = isOfflineCrackTool(toolName);
  const cleaned = stripSetcapHints(rawOutput, {
    allow: caps.allow_sudo_setcap && !crackTool && isNetworkRawTool(toolName),
  });
  const classification = classifyToolError(toolName, cleaned);
  if (!classification) return cleaned;

  const meta = JSON.stringify({
    reason: classification.reason,
    can_raw_socket: caps.can_raw_socket,
    effective_uid: caps.effective_uid,
    containerized: caps.containerized,
  });
  const note = `\n\n[capability] ${classification.recommendation}\n[capability_meta] ${meta}`;
  return cleaned ? `${cleaned}${note}` : note.trim();
}
