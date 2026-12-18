import { defaultEntry, listModelEntries, publicModelEntry } from './models.js';
import { loadAgents, loadDoc, saveBotTokens, saveDoc } from './store.js';
import { maskKey } from './util.js';

export const DEFAULT_MODEL = 'openai/gpt-oss-20b';

function envName(provider) {
  return {
    blockrun: '',
    nvidia: 'NVIDIA_API_KEY',
    cloudflare: 'CLOUDFLARE_API_KEY',
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    gemini: 'GEMINI_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    groq: 'GROQ_API_KEY',
    ollama: 'OLLAMA_BASE_URL',
  }[provider];
}

export const PROVIDER_IDS = ['blockrun', 'nvidia', 'cloudflare', 'groq', 'openrouter', 'anthropic', 'openai', 'gemini', 'ollama'];

// Provider metadata for UI and configuration
export const PROVIDER_META = {
  blockrun: {
    label: 'BlockRun (Free Auto)',
    keyEnv: '',
    hint: 'Free, no API key needed. Auto-routes to uncensored models (Nemotron/Qwen/DeepSeek).',
    url: 'https://blockrun.ai',
  },
  nvidia: {
    label: 'NVIDIA NIM',
    keyEnv: 'NVIDIA_API_KEY',
    hint: 'Free build tier. Nemotron models allow security testing.',
    url: 'https://build.nvidia.com',
  },
  cloudflare: {
    label: 'Cloudflare Workers AI',
    keyEnv: 'CLOUDFLARE_API_KEY',
    hint: 'Cloudflare free neuron models (Llama 3.3 70B, DeepSeek R1). Requires Account ID and API Key.',
    url: 'https://dash.cloudflare.com',
  },
  groq: {
    label: 'Groq',
    keyEnv: 'GROQ_API_KEY',
    hint: 'Very fast open models.',
    url: 'https://console.groq.com/keys',
  },
  openrouter: {
    label: 'OpenRouter',
    keyEnv: 'OPENROUTER_API_KEY',
    hint: 'One key for many models.',
    url: 'https://openrouter.ai/keys',
  },
  anthropic: {
    label: 'Anthropic',
    keyEnv: 'ANTHROPIC_API_KEY',
    hint: 'Claude models.',
    url: 'https://console.anthropic.com/settings/keys',
  },
  openai: {
    label: 'OpenAI',
    keyEnv: 'OPENAI_API_KEY',
    hint: 'GPT models.',
    url: 'https://platform.openai.com/api-keys',
  },
  gemini: {
    label: 'Google Gemini',
    keyEnv: 'GEMINI_API_KEY',
    hint: 'Free tier available.',
    url: 'https://aistudio.google.com/apikey',
  },
  ollama: {
    label: 'Ollama',
    keyEnv: 'OLLAMA_BASE_URL',
    hint: 'Local server. On Render set a public Ollama URL.',
    url: 'https://ollama.com',
  },
};

const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';

function emptyConfig() {
  return {
    providers: {},
    channels: {
      webchat: { enabled: true },
      whatsapp: { enabled: false, session: 'agent:main:main' },
      telegram: { enabled: false, token: '', session: 'agent:main:main' },
      discord: { enabled: false, token: '', session: 'agent:main:main' },
      slack: { enabled: false, botToken: '', signingSecret: '', session: 'agent:main:main' },
    },
    tools: { shell: true, browser: true, hexstrike: true, http: true },
    agentName: 'OpenClaw',
  };
}

function mergeConfig(base, loaded) {
  if (!loaded || typeof loaded !== 'object') return base;
  const merged = { ...base, ...loaded };
  merged.providers = { ...(loaded.providers || {}) };
  merged.channels = { ...base.channels, ...(loaded.channels || {}) };
  for (const id of ['whatsapp', 'telegram', 'discord', 'slack']) {
    merged.channels[id] = { ...base.channels[id], ...(loaded.channels?.[id] || {}) };
  }
  merged.tools = { ...base.tools, ...(loaded.tools || {}) };
  return merged;
}

let cache = null;

export async function loadConfig() {
  if (cache) return cache;
  const base = emptyConfig();
  const loaded = await loadDoc('config', null);
  cache = mergeConfig(base, loaded);
  if (!loaded) await saveDoc('config', cache);
  return cache;
}

export async function reloadConfig() {
  cache = null;
  return loadConfig();
}

export async function saveConfig(config) {
  cache = config;
  await saveDoc('config', config);
  await saveBotTokens(config);
  return config;
}

/**
 * Saved provider + model pairs, plus a key per provider.
 * The model always comes from the user's saved list.
 */
export async function getAiConfig() {
  const config = await loadConfig();
  const entries = await listModelEntries();
  const def = defaultEntry(entries);
  const providers = {};
  for (const id of PROVIDER_IDS) {
    const saved = config.providers?.[id] || {};
    const envKey = process.env[envName(id)] || '';
    const entry = entries.find((item) => item.provider === id) || null;
    const apiKey = entry?.apiKey || saved.apiKey || (id === 'ollama' ? '' : envKey);
    const savedBaseUrl = saved.baseUrl || (id === 'ollama' ? process.env.OLLAMA_BASE_URL || '' : '');
    const baseUrl = savedBaseUrl || (id === 'ollama' ? OLLAMA_DEFAULT_URL : '');
    providers[id] = {
      apiKey,
      baseUrl: savedBaseUrl || (id === 'cloudflare' ? process.env.CLOUDFLARE_ACCOUNT_ID || '' : baseUrl),
      model: entry?.model || (id === 'blockrun' ? 'auto' : id === 'cloudflare' ? '@cf/meta/llama-3.3-70b-instruct' : ''),
      configured: id === 'blockrun' ? true : id === 'cloudflare' ? Boolean(apiKey && (savedBaseUrl || process.env.CLOUDFLARE_ACCOUNT_ID)) : id === 'ollama' ? Boolean(savedBaseUrl) : Boolean(apiKey),
      source: id === 'blockrun' ? 'free' : saved.apiKey || (id === 'cloudflare' && envKey) ? 'config' : envKey ? 'env' : savedBaseUrl ? 'config' : 'none',
    };
  }
  return {
    providers,
    entries,
    defaultEntry: def,
    defaultProvider: def?.provider || 'blockrun',
    defaultModel: def?.model || 'auto',
    demoMode: false,
  };
}

export async function providerStatus() {
  const ai = await getAiConfig();
  return {
    demoMode: ai.demoMode,
    defaultProvider: ai.defaultProvider,
    defaultModel: ai.defaultModel,
    hasModel: Boolean(ai.defaultEntry),
    models: ai.entries.map(publicModelEntry),
    providers: PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDER_META[id].label,
      hint: PROVIDER_META[id].hint,
      url: PROVIDER_META[id].url,
      configured: ai.providers[id].configured,
      source: ai.providers[id].source,
      keyMasked: maskKey(ai.providers[id].apiKey),
      model: ai.providers[id].model,
      baseUrl: ai.providers[id].baseUrl,
    })),
  };
}

export function publicConfig(config) {
  return {
    agentName: config.agentName,
    channels: config.channels,
    tools: config.tools,
    providers: Object.fromEntries(PROVIDER_IDS.map((id) => {
      const p = config.providers?.[id] || {};
      return [id, {
        apiKeyMasked: maskKey(p.apiKey || process.env[envName(id)] || ''),
        model: p.model || '',
        baseUrl: p.baseUrl || '',
      }];
    })),
  };
}

export async function agentsWithModels() {
  const data = await loadAgents();
  const ai = await getAiConfig();
  return data.agents.map((agent) => ({
    ...agent,
    effectiveModel: agent.model || (ai.defaultModel ? `${ai.defaultProvider}/${ai.defaultModel}` : 'openai/gpt-oss-20b'),
  }));
}
