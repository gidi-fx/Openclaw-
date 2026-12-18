import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix = '') {
  return `${prefix}${crypto.randomBytes(8).toString('hex')}`;
}

export function maskKey(key) {
  if (!key) return '';
  if (key.length <= 8) return '••••••••';
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureDir(dir) {
  await fs.mkdir(dir, { recursive: true });
}

export async function readJson(file, fallback) {
  try {
    const raw = await fs.readFile(file, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function writeJson(file, value) {
  await ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await fs.rename(tmp, file);
}

/** Browser-like headers. Some hosts reject the default Node user agent. */
const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  Accept: 'application/json, text/plain, */*',
  'Accept-Language': 'en-US,en;q=0.9',
};

/** True when the answer is a Cloudflare browser check, not API data. */
function isCloudflareChallenge(text) {
  const s = String(text || '').slice(0, 6000).toLowerCase();
  return s.includes('just a moment')
    || s.includes('challenges.cloudflare')
    || s.includes('cf-chl')
    || s.includes('enable javascript and cookies to continue')
    || s.includes('attention required! | cloudflare');
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return String(url);
  }
}

export async function fetchJson(url, options = {}, timeoutMs = 120000) {
  const res = await fetch(url, {
    ...options,
    headers: { ...BROWSER_HEADERS, ...(options.headers || {}) },
    signal: options.signal ?? AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  if (!res.ok) {
    const host = hostOf(url);
    if (isCloudflareChallenge(text)) {
      const err = new Error(`${host} blocked the request with a Cloudflare browser check (HTTP ${res.status}). No header can pass it. Use a provider that accepts server calls: BlockRun (free, no key), Cloudflare Workers AI, or NVIDIA NIM.`);
      err.status = 403;
      err.code = 'CLOUDFLARE_CHALLENGE';
      err.host = host;
      throw err;
    }
    const detail = typeof body === 'string' ? body.slice(0, 500) : JSON.stringify(body).slice(0, 500);
    const err = new Error(`HTTP ${res.status} from ${host}: ${detail}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const PRICES = {
  'claude-sonnet-4-5': [3, 15],
  'claude-sonnet-4': [3, 15],
  'claude-opus-4-1': [15, 75],
  'claude-3-5-haiku-latest': [0.8, 4],
  'gpt-4o': [2.5, 10],
  'gpt-4o-mini': [0.15, 0.6],
  'gemini-2.5-flash': [0.3, 2.5],
  'gemini-2.0-flash': [0.1, 0.4],
};

export function estimateCost(model, tokensIn, tokensOut) {
  const key = String(model || '').replace(/^.*\//, '');
  const price = PRICES[key];
  if (!price) return 0;
  return ((tokensIn || 0) * price[0] + (tokensOut || 0) * price[1]) / 1_000_000;
}

export function trimText(text, max) {
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated ${s.length - max} chars]`;
}
