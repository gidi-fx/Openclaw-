import { PROVIDER_IDS, PROVIDER_MODELS, getAiConfig } from './config.js';
import { fetchJson, sleep } from './util.js';

export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_MODELS = PROVIDER_MODELS.nvidia.map((m) => m.id);

export const BLOCKRUN_BASE = 'https://blockrun.ai/api/v1';
export const BLOCKRUN_FREE_MODELS = [
  'nvidia/nemotron-3-ultra-550b',
  'nvidia/nemotron-3-super-120b',
  'thinkingmachines/inkling-2-small',
];

export const CLOUDFLARE_BASE = 'https://api.cloudflare.com/client/v4/accounts';

const REQUEST_MAX_TOKENS = Number(process.env.AGENT_MAX_TOKENS) || 1200;
const RETRY_BACKOFF_MS = Number(process.env.AGENT_RETRY_BACKOFF_MS) || 1500;
const MAX_FALLBACK_CANDIDATES = Math.max(1, Number(process.env.AGENT_MAX_FALLBACK_MODELS) || 2);

const CLOUDFLARE_MODEL_ALIASES = {
  '@cf/meta/llama-3.3-70b-instruct': '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/qwen/qwen2.5-72b-instruct': '@cf/qwen/qwen2.5-coder-32b-instruct',
};

let blockrunCache = { at: 0, ids: [] };

/**
 * Fetch live free available models from BlockRun (cached for 5 minutes).
 * BlockRun requires a concrete model string (never undefined or "auto").
 */
export async function getBlockRunFreeModels() {
  if (blockrunCache.ids.length && Date.now() - blockrunCache.at < 5 * 60 * 1000) {
    return blockrunCache.ids;
  }
  try {
    const data = await fetchJson(`${BLOCKRUN_BASE}/models`, { headers: {} }, 12000);
    const list = Array.isArray(data?.data) ? data.data : [];
    const free = list
      .filter((m) => m?.id && (m.billing_mode === 'free' || (m.pricing?.input === 0 && m.pricing?.output === 0)))
      .sort((a, b) => {
        const aAvail = a.available !== false ? 0 : 1;
        const bAvail = b.available !== false ? 0 : 1;
        if (aAvail !== bAvail) return aAvail - bAvail;
        const aPref = BLOCKRUN_FREE_MODELS.indexOf(a.id);
        const bPref = BLOCKRUN_FREE_MODELS.indexOf(b.id);
        return (aPref === -1 ? 99 : aPref) - (bPref === -1 ? 99 : bPref);
      })
      .map((m) => m.id);
    if (free.length) {
      blockrunCache = { at: Date.now(), ids: free };
      return free;
    }
  } catch (err) {
    console.warn(`[blockrun] Failed to refresh free model list: ${err.message}`);
  }
  return [...BLOCKRUN_FREE_MODELS];
}

/** True when the BlockRun model is in the free pool (or "auto" picks from it). */
export function isFreeBlockRunModel(model) {
  const m = String(model || '').trim();
  if (!m || ['auto', 'default', 'undefined', 'null'].includes(m.toLowerCase())) return true;
  if (BLOCKRUN_FREE_MODELS.includes(m)) return true;
  return blockrunCache.ids.includes(m);
}

/** Paid providers and paid models must respect the daily spending cap. */
export function isPaidModel(provider, model) {
  if (provider === 'blockrun') return !isFreeBlockRunModel(model);
  return provider === 'nvidia' || provider === 'cloudflare';
}

export function pickProviderAndModel() {
  return {
    provider: 'blockrun',
    model: BLOCKRUN_FREE_MODELS[0],
    base: BLOCKRUN_BASE,
    key: 'none',
  };
}

function openAiBase(provider, baseUrl) {
  switch (provider) {
    case 'nvidia':
      return NVIDIA_BASE;
    case 'blockrun':
      return BLOCKRUN_BASE;
    case 'cloudflare': {
      const accountId = baseUrl || process.env.CLOUDFLARE_ACCOUNT_ID || '';
      return `${CLOUDFLARE_BASE}/${accountId}/ai/v1`;
    }
    default:
      return BLOCKRUN_BASE;
  }
}

/** Parse a model spec such as "cloudflare/@cf/meta/llama-3.3-70b-instruct-fp8-fast", "nvidia/...", or "auto". */
export function splitModelSpec(spec, ai) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'default' || lowered === 'auto') {
    return { provider: 'blockrun', model: 'auto' };
  }

  const slash = raw.indexOf('/');
  if (slash > 0) {
    const prefix = raw.slice(0, slash).toLowerCase();
    const model = raw.slice(slash + 1);
    if (PROVIDER_IDS.includes(prefix) && model) return { provider: prefix, model };
  }
  if (raw.startsWith('@cf/')) {
    return { provider: 'cloudflare', model: raw };
  }
  const saved = (ai?.entries || []).find((entry) => entry.model === raw && PROVIDER_IDS.includes(entry.provider));
  if (saved) return { provider: saved.provider, model: saved.model };
  if (BLOCKRUN_FREE_MODELS.includes(raw)) return { provider: 'blockrun', model: raw };
  if (/^(nvidia|meta|deepseek-ai)\//i.test(raw) || /^nemotron/i.test(raw)) {
    return { provider: 'nvidia', model: raw };
  }
  return { provider: 'blockrun', model: raw };
}

export async function resolveTarget(preferredProvider) {
  const ai = await getAiConfig();
  if (preferredProvider && PROVIDER_IDS.includes(preferredProvider)) {
    const saved = ai.entries.find((entry) => entry.provider === preferredProvider);
    if (saved) return { ai, provider: saved.provider, model: saved.model, apiKey: saved.apiKey };
  }
  if (ai.defaultEntry && PROVIDER_IDS.includes(ai.defaultEntry.provider)) {
    return { ai, provider: ai.defaultEntry.provider, model: ai.defaultEntry.model, apiKey: ai.defaultEntry.apiKey };
  }
  return { ai, provider: 'blockrun', model: 'auto', apiKey: '' };
}

function flattenContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (typeof c === 'string' ? c : c?.text || JSON.stringify(c))).join('\n');
  }
  if (content && typeof content === 'object') {
    return content.text || JSON.stringify(content);
  }
  return String(content || '');
}

function toOpenAiMessages(system, messages) {
  const out = system ? [{ role: 'system', content: flattenContent(system) }] : [];
  for (const turn of messages) {
    if (turn.role === 'user') {
      out.push({ role: 'user', content: flattenContent(turn.content) });
      continue;
    }
    if (turn.role !== 'assistant') continue;
    const msg = { role: 'assistant', content: turn.content ? flattenContent(turn.content) : null };
    if (turn.toolCalls?.length) {
      msg.tool_calls = turn.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args || {}) },
      }));
    }
    out.push(msg);
    for (const result of turn.toolResults || []) {
      out.push({ role: 'tool', tool_call_id: result.id, content: flattenContent(result.content) });
    }
  }
  return out;
}

function normalizeModelForProvider(provider, model) {
  const raw = String(model || '').trim();
  if (!raw || raw === 'undefined' || raw === 'null') {
    if (provider === 'cloudflare') return PROVIDER_MODELS.cloudflare[0].id;
    if (provider === 'nvidia') return PROVIDER_MODELS.nvidia[0].id;
    return 'auto';
  }
  if (provider === 'cloudflare') {
    if (raw === 'auto' || raw === 'default') return PROVIDER_MODELS.cloudflare[0].id;
    return CLOUDFLARE_MODEL_ALIASES[raw] || raw;
  }
  if (provider === 'nvidia') {
    if (raw === 'auto' || raw === 'default') return PROVIDER_MODELS.nvidia[0].id;
    return raw;
  }
  return raw;
}

async function postChat(url, headers, body) {
  return fetchJson(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

/** One retry with backoff on HTTP 429 only. Other errors go back to the caller. */
async function postChatWithRetry(url, headers, body) {
  try {
    return await postChat(url, headers, body);
  } catch (err) {
    if (err.status !== 429) throw err;
    console.warn(`[ai] HTTP 429 from ${new URL(url).host}. Waiting ${RETRY_BACKOFF_MS}ms, then one retry.`);
    await sleep(RETRY_BACKOFF_MS);
    return postChat(url, headers, body);
  }
}

/** Only HTTP 5xx may move to the next model candidate. 400/410/401/403/429 never fall back. */
function canFallback(err) {
  return err.status >= 500 && err.status < 600;
}

function parseCompletion(data, candidate, reqBody) {
  const message = data.choices?.[0]?.message || {};
  const toolCalls = (message.tool_calls || []).map((call) => {
    let args = {};
    try {
      args = JSON.parse(call.function?.arguments || '{}');
    } catch {
      args = { raw: call.function?.arguments };
    }
    return { id: call.id || `call_${Math.random().toString(16).slice(2)}`, name: call.function?.name, args };
  });
  const text = typeof message.content === 'string'
    ? message.content
    : (typeof data.result?.response === 'string' ? data.result.response : '');
  const estIn = reqBody ? Math.max(1, Math.ceil(JSON.stringify(reqBody).length / 4)) : 0;
  const estOut = text ? Math.max(1, Math.ceil((text.length + JSON.stringify(toolCalls).length) / 4)) : 0;
  return {
    model: data.model || candidate,
    text,
    toolCalls,
    usage: {
      tokensIn: Number(data.usage?.prompt_tokens) || estIn,
      tokensOut: Number(data.usage?.completion_tokens) || estOut,
    },
  };
}

async function callBlockRun({ model, system, messages, tools, maxTokens }) {
  const freeModels = await getBlockRunFreeModels();
  const requested = String(model || '').trim();
  const autoRequest = !requested || ['auto', 'default', 'undefined', 'null'].includes(requested.toLowerCase());
  const candidates = [];
  if (!autoRequest) candidates.push(requested);
  for (const id of freeModels) {
    if (!candidates.includes(id)) candidates.push(id);
  }
  if (!candidates.length) candidates.push(...BLOCKRUN_FREE_MODELS);

  const baseBody = {
    messages: toOpenAiMessages(system, messages),
    temperature: 0.7,
    max_tokens: Number(maxTokens) || REQUEST_MAX_TOKENS,
  };
  const limitedTools = Array.isArray(tools) ? tools.slice(0, 24) : [];
  if (limitedTools.length) {
    baseBody.tools = limitedTools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    baseBody.tool_choice = 'auto';
  }

  let lastErr = null;
  for (const candidate of candidates.slice(0, MAX_FALLBACK_CANDIDATES)) {
    try {
      const body = { ...baseBody, model: candidate };
      const data = await postChatWithRetry(
        `${BLOCKRUN_BASE}/chat/completions`,
        { 'Content-Type': 'application/json' },
        body,
      );
      return parseCompletion(data, candidate, body);
    } catch (err) {
      lastErr = err;
      console.warn(`[blockrun] model "${candidate}" failed (${err.status || 'err'}): ${err.message.slice(0, 180)}`);
      if (canFallback(err)) continue;
      throw err;
    }
  }
  throw lastErr || new Error('All BlockRun free models are currently at capacity. Try again shortly or switch to Cloudflare/NVIDIA.');
}

async function callOpenAiCompatible({ provider, model, apiKey, baseUrl, system, messages, tools, maxTokens }) {
  if (provider === 'blockrun') {
    return callBlockRun({ model, system, messages, tools, maxTokens });
  }

  let effectiveKey = apiKey || '';
  let effectiveBase = baseUrl || '';

  if (provider === 'cloudflare') {
    effectiveKey = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_KEY || effectiveKey;
    effectiveBase = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || effectiveBase;
    if (!effectiveBase || !effectiveKey) {
      const err = new Error('Cloudflare backend credentials are missing. Set CF_ACCOUNT_ID and CF_API_TOKEN (or CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY) on the server.');
      err.status = 400;
      throw err;
    }
  } else if (provider === 'nvidia') {
    effectiveKey = effectiveKey || process.env.NVIDIA_API_KEY || '';
    if (!effectiveKey) {
      const err = new Error('No key saved for NVIDIA NIM. Add your key in Settings > AI Providers or set NVIDIA_API_KEY.');
      err.status = 400;
      throw err;
    }
  }

  const modelToSend = normalizeModelForProvider(provider, model) || (provider === 'cloudflare' ? PROVIDER_MODELS.cloudflare[0].id : PROVIDER_MODELS.nvidia[0].id);
  const baseBody = {
    messages: toOpenAiMessages(system, messages),
    temperature: 0.3,
    max_tokens: Number(maxTokens) || REQUEST_MAX_TOKENS,
  };

  const limitedTools = Array.isArray(tools) ? tools.slice(0, 24) : [];
  if (limitedTools.length) {
    baseBody.tools = limitedTools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    baseBody.tool_choice = 'auto';
  }

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${effectiveKey}`,
  };

  const url = `${openAiBase(provider, effectiveBase)}/chat/completions`;

  // Try requested model first, then fallback across other models for that provider if 410 or 400/5xx occurs
  const providerModelList = (PROVIDER_MODELS[provider] || []).map((m) => m.id);
  const modelCandidates = [modelToSend, ...providerModelList.filter((m) => m !== modelToSend)]
    .slice(0, MAX_FALLBACK_CANDIDATES);

  let lastErr = null;
  for (const candidate of modelCandidates) {
    try {
      const body = { ...baseBody, model: candidate };
      const data = await postChatWithRetry(url, headers, body);
      return parseCompletion(data, candidate, body);
    } catch (err) {
      lastErr = err;
      console.warn(`[${provider}] model "${candidate}" failed (${err.status || 'err'}): ${err.message.slice(0, 180)}`);
      // Only 5xx may try the next model. Never retry or fall back on 400, 410, 401, 403 or 429.
      if (canFallback(err)) continue;
      throw err;
    }
  }

  throw lastErr || new Error(`All ${provider} models failed or returned deprecated/error statuses.`);
}

export async function callProvider({ provider, model, apiKey, baseUrl, system, messages, tools, maxTokens }) {
  if (!PROVIDER_IDS.includes(provider)) {
    const err = new Error(`Unsupported provider "${provider}". Choose cloudflare, nvidia, or blockrun.`);
    err.status = 400;
    throw err;
  }
  return callOpenAiCompatible({ provider, model, apiKey, baseUrl, system, messages, tools, maxTokens });
}

/** Send one tiny message to test the provider and model. */
export async function testProvider({ provider, model, apiKey, baseUrl }) {
  if (!PROVIDER_IDS.includes(provider)) {
    const err = new Error(`Unknown provider "${provider}". Choose cloudflare, nvidia, or blockrun.`);
    err.status = 400;
    throw err;
  }
  const name = normalizeModelForProvider(provider, model);
  let effectiveKey = apiKey || '';
  let effectiveBase = baseUrl || '';

  if (provider === 'cloudflare') {
    effectiveKey = process.env.CLOUDFLARE_API_KEY || '';
    effectiveBase = process.env.CLOUDFLARE_ACCOUNT_ID || '';
    if (!effectiveKey || !effectiveBase) {
      const err = new Error('Cloudflare backend credentials are missing. Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.');
      err.status = 400;
      throw err;
    }
  } else if (provider === 'nvidia') {
    effectiveKey = effectiveKey || process.env.NVIDIA_API_KEY || '';
    if (!effectiveKey) {
      const err = new Error('No API key for NVIDIA NIM. Add a key or set NVIDIA_API_KEY.');
      err.status = 400;
      throw err;
    }
  }

  const result = await callProvider({
    provider,
    model: name,
    apiKey: effectiveKey,
    baseUrl: effectiveBase,
    system: 'Reply with one word: ok',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [],
  });
  return {
    ok: true,
    provider,
    model: result.model || name,
    message: result.text?.trim()
      ? `Model answered (${result.model || name}): ${result.text.trim().slice(0, 80)}`
      : `Model answered (${result.model || name}).`,
  };
}
