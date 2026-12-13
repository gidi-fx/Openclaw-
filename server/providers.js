import { PROVIDER_IDS, getAiConfig } from './config.js';
import { REWIND_BASE, REWIND_DEFAULT_MODEL } from './models.js';
import { fetchJson } from './util.js';

export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_MODELS = [
  'nvidia/llama-3.1-nemotron-70b-instruct',
  'nvidia/llama-3.1-nemotron-ultra-253b',
  'nvidia/nemotron-3-nano-30b-a3b',
  'meta/llama-3.3-70b-instruct',
  'deepseek-ai/deepseek-r1',
];

export const BLOCKRUN_BASE = 'https://blockrun.ai/api/v1';
export const BLOCKRUN_FREE_MODELS = [
  'nvidia/nemotron-3-ultra-253b',
  'qwen/qwen3-32b',
  'deepseek-ai/deepseek-r1',
  'meta/llama-3.3-70b-instruct',
];

export const GROQ_BASE = 'https://api.groq.com/openai/v1';
export { REWIND_BASE };

let freeCache = { at: 0, ids: [] };

/** Free BlockRun models, read live from its API so no model name is baked in. */
export async function blockrunFreeModels() {
  if (freeCache.ids.length && Date.now() - freeCache.at < 600000) return freeCache.ids;
  try {
    const data = await fetchJson(`${BLOCKRUN_BASE}/models`, {}, 15000);
    const ids = (data.data || []).filter((m) => m.billing_mode === 'free').map((m) => m.id);
    if (ids.length) freeCache = { at: Date.now(), ids };
  } catch (err) {
    console.warn(`[blockrun] free model list failed: ${err.message}`);
  }
  return freeCache.ids;
}

/** Pick a valid free model: the one asked for, or a live free one when the name is "auto". */
async function resolveFreeModel(requested) {
  const raw = String(requested || '').trim();
  const ids = await blockrunFreeModels();
  if (raw && raw !== 'auto' && raw !== 'default') {
    if (ids.includes(raw)) return raw;
    const err = new Error(`BlockRun does not offer the free model "${raw}". Free models now: ${ids.slice(0, 8).join(', ') || 'none right now'}.`);
    err.status = 400;
    throw err;
  }
  const pick = ids.find((id) => /nemotron|laguna|bolt|gemma/i.test(id)) || ids[0];
  if (!pick) {
    const err = new Error('BlockRun lists no free model right now. Try again in a minute.');
    err.status = 503;
    throw err;
  }
  return pick;
}

function openAiBase(provider, baseUrl) {
  switch (provider) {
    case 'nvidia':
      return NVIDIA_BASE;
    case 'blockrun':
      return BLOCKRUN_BASE;
    case 'rewind':
      // Rewind.ai is its own provider. Use its saved base URL, else the direct API.
      return (baseUrl || REWIND_BASE).replace(/\/$/, '');
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'openrouter':
      return 'https://openrouter.ai/api/v1';
    case 'groq':
      return GROQ_BASE;
    case 'ollama':
      return `${(baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`;
    default:
      return baseUrl;
  }
}

/** Parse a session model spec such as "groq/openai/gpt-oss-20b". No model name is assumed. */
export function splitModelSpec(spec, ai) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'default' || lowered === 'auto') {
    return ai?.defaultEntry ? { provider: ai.defaultEntry.provider, model: ai.defaultEntry.model } : { provider: 'blockrun', model: 'auto' };
  }

  const slash = raw.indexOf('/');
  if (slash > 0) {
    const prefix = raw.slice(0, slash).toLowerCase();
    const model = raw.slice(slash + 1);
    if (PROVIDER_IDS.includes(prefix) && model) return { provider: prefix, model };
  }
  const saved = (ai?.entries || []).find((entry) => entry.model === raw);
  if (saved) return { provider: saved.provider, model: saved.model };
  if (/^nemotron/i.test(raw)) return { provider: 'nvidia', model: raw };
  if (/^claude/i.test(raw)) return { provider: 'anthropic', model: raw };
  if (/^(gpt|o1|o3|o4|chatgpt)/i.test(raw)) return { provider: 'openai', model: raw };
  if (/^gemini/i.test(raw)) return { provider: 'gemini', model: raw };
  if (ai?.defaultProvider) return { provider: ai.defaultProvider, model: raw };
  return { provider: 'blockrun', model: raw || 'auto' };
}

export async function resolveTarget(preferredProvider) {
  const ai = await getAiConfig();
  if (!ai.defaultEntry) return { ai, provider: 'blockrun', model: 'auto', apiKey: '' };
  const saved = preferredProvider
    ? ai.entries.find((entry) => entry.provider === preferredProvider)
    : null;
  const entry = saved || ai.defaultEntry;
  return { ai, provider: entry.provider, model: entry.model, apiKey: entry.apiKey };
}

function toOpenAiMessages(system, messages) {
  const out = system ? [{ role: 'system', content: system }] : [];
  for (const turn of messages) {
    if (turn.role === 'user') {
      out.push({ role: 'user', content: turn.content });
      continue;
    }
    if (turn.role !== 'assistant') continue;
    const msg = { role: 'assistant', content: turn.content || null };
    if (turn.toolCalls?.length) {
      msg.tool_calls = turn.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.args || {}) },
      }));
    }
    out.push(msg);
    for (const result of turn.toolResults || []) {
      out.push({ role: 'tool', tool_call_id: result.id, content: result.content });
    }
  }
  return out;
}

function anthropicMessages(messages) {
  const out = [];
  const push = (role, blocks) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const turn of messages) {
    if (turn.role === 'user') {
      push('user', [{ type: 'text', text: turn.content || '' }]);
    } else if (turn.role === 'assistant') {
      const blocks = [];
      if (turn.content) blocks.push({ type: 'text', text: turn.content });
      for (const call of turn.toolCalls || []) {
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.args || {} });
      }
      push('assistant', blocks);
      const results = (turn.toolResults || []).map((r) => ({
        type: 'tool_result',
        tool_use_id: r.id,
        content: r.content,
      }));
      if (results.length) push('user', results);
    }
  }
  return out;
}

function geminiContents(messages) {
  const out = [];
  const push = (role, parts) => {
    if (!parts.length) return;
    const last = out[out.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const turn of messages) {
    if (turn.role === 'user') {
      push('user', [{ text: turn.content || '' }]);
    } else if (turn.role === 'assistant') {
      const parts = [];
      if (turn.content) parts.push({ text: turn.content });
      for (const call of turn.toolCalls || []) {
        parts.push({ functionCall: { name: call.name, args: call.args || {} } });
      }
      push('model', parts);
      for (const result of turn.toolResults || []) {
        push('user', [{ functionResponse: { name: result.name, response: { result: result.content } } }]);
      }
    }
  }
  return out;
}

function sanitizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === '$schema' || key === 'additionalProperties') continue;
    out[key] = sanitizeSchema(value);
  }
  return out;
}

async function callOpenAiCompatible({ provider, model, apiKey, baseUrl, system, messages, tools }) {
  const body = {
    messages: toOpenAiMessages(system, messages),
    temperature: provider === 'blockrun' ? 0.7 : 0.3,
  };

  if (provider === 'blockrun') {
    body.model = await resolveFreeModel(model);
  } else if (provider === 'rewind') {
    const name = String(model || '').trim();
    body.model = !name || name === 'auto' || name === 'default' ? REWIND_DEFAULT_MODEL : name;
  } else if (provider === 'nvidia') {
    if (!model || model === 'auto' || model === 'default') {
      const err = new Error('NVIDIA NIM needs a model id. Copy one from build.nvidia.com and save it.');
      err.status = 400;
      throw err;
    }
    body.model = model;
    apiKey = apiKey || process.env.NVIDIA_API_KEY || '';
  } else {
    body.model = model;
  }

  if (provider === 'groq') {
    body.user = 'owner-authorized-pentest';
  }

  const limitedTools = Array.isArray(tools) ? tools.slice(0, 90) : [];
  if (limitedTools.length) {
    body.tools = limitedTools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    body.tool_choice = 'auto';
  }
  const headers = { 'Content-Type': 'application/json' };
  // BlockRun takes no key. Rewind takes a key only when the user saved one.
  if (apiKey && provider !== 'blockrun') headers.Authorization = `Bearer ${apiKey}`;
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = process.env.PUBLIC_URL || 'https://github.com/gidix/openclaw-render';
    headers['X-Title'] = 'GIDIX OpenClaw';
  }

  const data = await fetchJson(`${openAiBase(provider, baseUrl)}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });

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
  return {
    text: typeof message.content === 'string' ? message.content : '',
    toolCalls,
    // The model the provider says it used, so a routed free model shows its real name.
    model: data.model || body.model || '',
    usage: { tokensIn: data.usage?.prompt_tokens || 0, tokensOut: data.usage?.completion_tokens || 0 },
  };
}

async function callAnthropic({ model, apiKey, system, messages, tools }) {
  const body = {
    model,
    max_tokens: 4096,
    messages: anthropicMessages(messages),
    temperature: 0.3,
  };
  if (system) body.system = system;
  if (tools?.length) {
    body.tools = tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
  }
  const data = await fetchJson('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
  });
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const toolCalls = (data.content || []).filter((b) => b.type === 'tool_use').map((b) => ({
    id: b.id,
    name: b.name,
    args: b.input || {},
  }));
  return {
    text,
    toolCalls,
    usage: { tokensIn: data.usage?.input_tokens || 0, tokensOut: data.usage?.output_tokens || 0 },
  };
}

async function callGemini({ model, apiKey, system, messages, tools }) {
  const body = {
    contents: geminiContents(messages),
    generationConfig: { temperature: 0.3, maxOutputTokens: 4096 },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools?.length) {
    body.tools = [{
      functionDeclarations: tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: sanitizeSchema(tool.parameters),
      })),
    }];
  }
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const data = await fetchJson(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const parts = data.candidates?.[0]?.content?.parts || [];
  const text = parts.filter((p) => p.text).map((p) => p.text).join('\n');
  const toolCalls = parts.filter((p) => p.functionCall).map((p) => ({
    id: `call_${Math.random().toString(16).slice(2)}`,
    name: p.functionCall.name,
    args: p.functionCall.args || {},
  }));
  return {
    text,
    toolCalls,
    usage: {
      tokensIn: data.usageMetadata?.promptTokenCount || 0,
      tokensOut: data.usageMetadata?.candidatesTokenCount || 0,
    },
  };
}

export async function callProvider({ provider, model, apiKey, baseUrl, system, messages, tools }) {
  if (provider === 'anthropic') return callAnthropic({ model, apiKey, system, messages, tools });
  if (provider === 'gemini') return callGemini({ model, apiKey, system, messages, tools });
  return callOpenAiCompatible({ provider, model, apiKey, baseUrl, system, messages, tools });
}

/** Send one tiny message with the exact provider, key and model the user typed. */
export async function testProvider({ provider, model, apiKey, baseUrl }) {
  if (!PROVIDER_IDS.includes(provider)) {
    const err = new Error(`Unknown provider "${provider}".`);
    err.status = 400;
    throw err;
  }
  let name = String(model || '').trim();
  if (provider === 'blockrun' && !name) name = 'auto';
  if (provider === 'rewind' && (!name || name === 'auto' || name === 'default')) name = REWIND_DEFAULT_MODEL;
  if (!name && provider !== 'blockrun') {
    const err = new Error('Model name is required.');
    err.status = 400;
    throw err;
  }
  if (provider === 'nvidia' && !apiKey) {
    apiKey = process.env.NVIDIA_API_KEY || '';
  }
  if (provider !== 'ollama' && provider !== 'blockrun' && provider !== 'rewind' && !apiKey) {
    const err = new Error(`No API key for ${provider}. Add a key or set its environment variable.`);
    err.status = 400;
    throw err;
  }
  const result = await callProvider({
    provider,
    model: name || 'auto',
    apiKey,
    baseUrl,
    system: 'Reply with one word: ok',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [],
  });
  return {
    ok: true,
    provider,
    model: name || 'auto',
    message: result.text?.trim()
      ? `Model answered: ${result.text.trim().slice(0, 80)}`
      : 'Model answered.',
  };
}
