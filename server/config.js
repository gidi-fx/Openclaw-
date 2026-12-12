import { loadAgents, loadDoc, saveBotTokens, saveDoc } from './store.js';
import { maskKey } from './util.js';

function envName(provider) {
  return {
    anthropic: 'ANTHROPIC_API_KEY',
    openai: 'OPENAI_API_KEY',
    gemini: 'GEMINI_API_KEY',
    openrouter: 'OPENROUTER_API_KEY',
    groq: 'GROQ_API_KEY',
    ollama: 'OLLAMA_BASE_URL',
  }[provider];
}

export const PROVIDER_IDS = ['openrouter', 'anthropic', 'openai', 'gemini', 'groq', 'ollama'];

export const PROVIDER_META = {
  openrouter: {
    label: 'OpenRouter',
    defaultModel: 'openrouter/auto',
    keyEnv: 'OPENROUTER_API_KEY',
    hint: 'One key for all models. Recommended.',
    url: 'https://openrouter.ai/keys',
  },
  anthropic: {
    label: 'Anthropic',
    defaultModel: 'claude-sonnet-4-5',
    keyEnv: 'ANTHROPIC_API_KEY',
    hint: 'Claude models.',
    url: 'https://console.anthropic.com/settings/keys',
  },
  openai: {
    label: 'OpenAI',
    defaultModel: 'gpt-4o',
    keyEnv: 'OPENAI_API_KEY',
    hint: 'GPT models.',
    url: 'https://platform.openai.com/api-keys',
  },
  gemini: {
    label: 'Google Gemini',
    defaultModel: 'gemini-2.0-flash',
    keyEnv: 'GEMINI_API_KEY',
    hint: 'Free tier available.',
    url: 'https://aistudio.google.com/apikey',
  },
  groq: {
    label: 'Groq',
    defaultModel: 'llama-3.3-70b-versatile',
    keyEnv: 'GROQ_API_KEY',
    hint: 'Very fast open models.',
    url: 'https://console.groq.com/keys',
  },
  ollama: {
    label: 'Ollama',
    defaultModel: 'llama3',
    keyEnv: 'OLLAMA_BASE_URL',
    hint: 'Local server. On Render set a public Ollama URL.',
    url: 'https://ollama.com',
  },
};

const OLLAMA_DEFAULT_URL = 'http://127.0.0.1:11434';

function emptyConfig() {
  return {
    defaultProvider: process.env.DEFAULT_PROVIDER || 'openrouter',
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
 * Merge saved config with environment variables.
 * Saved values win only when present. Returns every provider, keys may be empty.
 */
export async function getAiConfig() {
  const config = await loadConfig();
  const providers = {};
  for (const id of PROVIDER_IDS) {
    const saved = config.providers?.[id] || {};
    const envKey = process.env[envName(id)] || '';
    const apiKey = saved.apiKey || (id === 'ollama' ? '' : envKey);
    const savedBaseUrl = saved.baseUrl || (id === 'ollama' ? process.env.OLLAMA_BASE_URL || '' : '');
    const baseUrl = savedBaseUrl || (id === 'ollama' ? OLLAMA_DEFAULT_URL : '');
    providers[id] = {
      apiKey,
      baseUrl,
      model: saved.model || PROVIDER_META[id].defaultModel,
      configured: id === 'ollama' ? Boolean(savedBaseUrl) : Boolean(apiKey),
      source: saved.apiKey ? 'config' : envKey ? 'env' : savedBaseUrl ? 'config' : 'none',
    };
  }
  const defaultProvider = config.defaultProvider && PROVIDER_IDS.includes(config.defaultProvider)
    ? config.defaultProvider
    : 'openrouter';
  return {
    providers,
    defaultProvider,
    demoMode: !PROVIDER_IDS.some((id) => providers[id].configured),
  };
}

export async function providerStatus() {
  const ai = await getAiConfig();
  return {
    demoMode: ai.demoMode,
    defaultProvider: ai.defaultProvider,
    providers: PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDER_META[id].label,
      hint: PROVIDER_META[id].hint,
      url: PROVIDER_META[id].url,
      configured: ai.providers[id].configured,
      source: ai.providers[id].source,
      keyMasked: maskKey(ai.providers[id].apiKey),
      model: ai.providers[id].model,
      defaultModel: PROVIDER_META[id].defaultModel,
      baseUrl: ai.providers[id].baseUrl,
    })),
  };
}

export function publicConfig(config) {
  return {
    defaultProvider: config.defaultProvider,
    agentName: config.agentName,
    channels: config.channels,
    tools: config.tools,
    providers: Object.fromEntries(PROVIDER_IDS.map((id) => {
      const p = config.providers?.[id] || {};
      return [id, { apiKeyMasked: maskKey(p.apiKey || process.env[envName(id)] || ''), model: p.model || PROVIDER_META[id].defaultModel, baseUrl: p.baseUrl || '' }];
    })),
  };
}

export async function agentsWithModels() {
  const config = await loadConfig();
  const data = await loadAgents();
  const ai = await getAiConfig();
  return data.agents.map((agent) => ({
    ...agent,
    effectiveModel: agent.model || `${ai.defaultProvider}/${ai.providers[ai.defaultProvider].model}`,
  }));
}
