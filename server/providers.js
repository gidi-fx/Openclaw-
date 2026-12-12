import { PROVIDER_IDS, PROVIDER_META, getAiConfig } from './config.js';
import { fetchJson } from './util.js';

function openAiBase(provider, baseUrl) {
  switch (provider) {
    case 'openai':
      return 'https://api.openai.com/v1';
    case 'openrouter':
      return 'https://openrouter.ai/api/v1';
    case 'groq':
      return 'https://api.groq.com/openai/v1';
    case 'ollama':
      return `${(baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '')}/v1`;
    default:
      return baseUrl;
  }
}

export function splitModelSpec(spec, defaultProvider, ai) {
  const raw = String(spec || '').trim();
  if (!raw) return null;
  const lowered = raw.toLowerCase();
  if (lowered === 'default' || lowered === 'auto' && defaultProvider) {
    return { provider: defaultProvider, model: ai.providers[defaultProvider].model };
  }
  if (lowered === 'auto') return { provider: 'openrouter', model: 'openrouter/auto' };

  const slash = raw.indexOf('/');
  if (slash > 0) {
    const prefix = raw.slice(0, slash).toLowerCase();
    if (PROVIDER_IDS.includes(prefix)) {
      return { provider: prefix, model: raw.slice(slash + 1) || PROVIDER_META[prefix].defaultModel };
    }
  }
  if (/^claude/i.test(raw)) return { provider: 'anthropic', model: raw };
  if (/^(gpt|o1|o3|o4|chatgpt)/i.test(raw)) return { provider: 'openai', model: raw };
  if (/^gemini/i.test(raw)) return { provider: 'gemini', model: raw };
  if (/^(llama|mixtral|qwen|deepseek|gemma)/i.test(raw)) {
    const provider = ai.providers.groq.configured ? 'groq' : 'openrouter';
    return { provider, model: raw };
  }
  return { provider: defaultProvider, model: raw };
}

export async function resolveTarget(preferredProvider) {
  const ai = await getAiConfig();
  // Priority: OpenRouter (one key, many models), then Groq (fast and free), then the rest.
  const order = ['openrouter', 'groq', 'anthropic', 'openai', 'gemini', 'ollama'].sort((a, b) => {
    if (a === ai.defaultProvider) return -1;
    if (b === ai.defaultProvider) return 1;
    return 0;
  });
  const provider = order.find((id) => ai.providers[id].configured);
  if (!provider) return { ai, provider: null, model: null };
  const chosen = preferredProvider && ai.providers[preferredProvider]?.configured ? preferredProvider : provider;
  return { ai, provider: chosen, model: ai.providers[chosen].model };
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
    model,
    messages: toOpenAiMessages(system, messages),
    temperature: 0.7,
  };
  if (tools?.length) {
    body.tools = tools.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    body.tool_choice = 'auto';
  }
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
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
    usage: { tokensIn: data.usage?.prompt_tokens || 0, tokensOut: data.usage?.completion_tokens || 0 },
  };
}

async function callAnthropic({ model, apiKey, system, messages, tools }) {
  const body = {
    model,
    max_tokens: 4096,
    messages: anthropicMessages(messages),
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
    generationConfig: { temperature: 0.7, maxOutputTokens: 4096 },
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

export async function testProvider(providerId, keyOverride) {
  const ai = await getAiConfig();
  const provider = PROVIDER_IDS.includes(providerId) ? providerId : ai.defaultProvider;
  const apiKey = keyOverride || ai.providers[provider].apiKey;
  if (provider !== 'ollama' && !apiKey) {
    return { ok: false, provider, message: 'No key saved for this provider.' };
  }
  const model = ai.providers[provider].model;
  try {
    const result = await callProvider({
      provider,
      model,
      apiKey,
      baseUrl: ai.providers[provider].baseUrl,
      system: 'Reply with one word: ok',
      messages: [{ role: 'user', content: 'ping' }],
      tools: [],
    });
    return {
      ok: true,
      provider,
      model,
      message: result.text?.trim() ? `Provider answered: ${result.text.trim().slice(0, 80)}` : 'Provider answered.',
    };
  } catch (err) {
    return { ok: false, provider, model, message: err.message.slice(0, 400) };
  }
}
