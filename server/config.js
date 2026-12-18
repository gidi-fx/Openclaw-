import { defaultEntry, listModelEntries, publicModelEntry } from './models.js';
import { loadAgents, loadDoc, saveBotTokens, saveDoc } from './store.js';
import { maskKey } from './util.js';

export const DEFAULT_MODEL = 'nvidia/nemotron-3-ultra-550b';

export const PROVIDER_IDS = ['cloudflare', 'nvidia', 'blockrun'];

function envName(provider) {
  return {
    cloudflare: 'CLOUDFLARE_API_KEY',
    nvidia: 'NVIDIA_API_KEY',
    blockrun: '',
  }[provider] || '';
}

// Only Cloudflare, NVIDIA, and BlockRun are enabled.
export const PROVIDER_META = {
  cloudflare: {
    label: 'Cloudflare Workers AI',
    keyEnv: 'CLOUDFLARE_API_KEY',
    accountEnv: 'CLOUDFLARE_ACCOUNT_ID',
    backendOnly: true,
    hint: 'Runs on the backend using CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY.',
    url: 'https://dash.cloudflare.com',
  },
  nvidia: {
    label: 'NVIDIA NIM',
    keyEnv: 'NVIDIA_API_KEY',
    backendOnly: false,
    hint: 'Use your NVIDIA API key or set NVIDIA_API_KEY on the backend.',
    url: 'https://build.nvidia.com',
  },
  blockrun: {
    label: 'BlockRun (No Key)',
    keyEnv: '',
    backendOnly: false,
    hint: 'Free, no API key needed. Automatically routes to a live free model.',
    url: 'https://blockrun.ai',
  },
};

export const PROVIDER_MODELS = {
  cloudflare: [
    { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B Fast' },
    { id: '@cf/deepseek-ai/deepseek-r1-distill-qwen-32b', label: 'DeepSeek R1 32B' },
    { id: '@cf/meta/llama-3.1-8b-instruct', label: 'Llama 3.1 8B' },
    { id: '@cf/qwen/qwen2.5-coder-32b-instruct', label: 'Qwen 2.5 Coder 32B' },
  ],
  nvidia: [
    { id: 'nvidia/llama-3.1-nemotron-70b-instruct', label: 'Nemotron 70B Instruct' },
    { id: 'nvidia/llama-3.1-nemotron-ultra-253b', label: 'Nemotron Ultra 253B' },
    { id: 'nvidia/nemotron-3-nano-30b-a3b', label: 'Nemotron 3 Nano 30B' },
    { id: 'meta/llama-3.3-70b-instruct', label: 'Llama 3.3 70B Instruct' },
    { id: 'deepseek-ai/deepseek-r1', label: 'DeepSeek R1' },
  ],
  blockrun: [
    { id: 'auto', label: 'Auto (Live Free Model)' },
    { id: 'nvidia/nemotron-3-ultra-550b', label: 'Nemotron 3 Ultra 550B (Free)' },
    { id: 'nvidia/nemotron-3-super-120b', label: 'Nemotron 3.5 Super 120B (Free)' },
    { id: 'thinkingmachines/inkling-2-small', label: 'Inkling 2 Small (Free)' },
  ],
};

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
  merged.providers = {};
  for (const id of PROVIDER_IDS) {
    if (loaded.providers?.[id]) merged.providers[id] = { ...loaded.providers[id] };
  }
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
 * Only Cloudflare (backend env), NVIDIA, and BlockRun (free, no key) are active.
 */
export async function getAiConfig() {
  const config = await loadConfig();
  const rawEntries = await listModelEntries();
  const entries = rawEntries.filter((item) => PROVIDER_IDS.includes(item.provider));
  const def = defaultEntry(entries);
  const providers = {};

  for (const id of PROVIDER_IDS) {
    const saved = config.providers?.[id] || {};
    const entry = entries.find((item) => item.provider === id) || null;
    if (id === 'cloudflare') {
      const apiKey = process.env.CLOUDFLARE_API_KEY || '';
      const accountId = process.env.CLOUDFLARE_ACCOUNT_ID || '';
      const configured = Boolean(apiKey && accountId);
      providers.cloudflare = {
        apiKey,
        baseUrl: accountId,
        model: entry?.model || PROVIDER_MODELS.cloudflare[0].id,
        configured,
        accountConfigured: Boolean(accountId),
        keyConfigured: Boolean(apiKey),
        backendOnly: true,
        source: configured ? 'backend' : 'none',
      };
    } else if (id === 'nvidia') {
      const envKey = process.env.NVIDIA_API_KEY || '';
      const apiKey = entry?.apiKey || saved.apiKey || envKey;
      providers.nvidia = {
        apiKey,
        baseUrl: '',
        model: entry?.model || PROVIDER_MODELS.nvidia[0].id,
        configured: Boolean(apiKey),
        backendOnly: false,
        source: entry?.apiKey || saved.apiKey ? 'config' : envKey ? 'env' : 'none',
      };
    } else {
      providers.blockrun = {
        apiKey: '',
        baseUrl: '',
        model: entry?.model || 'auto',
        configured: true,
        backendOnly: false,
        source: 'free',
      };
    }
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
    modelsByProvider: PROVIDER_MODELS,
    providers: PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDER_META[id].label,
      hint: PROVIDER_META[id].hint,
      url: PROVIDER_META[id].url,
      backendOnly: Boolean(PROVIDER_META[id].backendOnly),
      configured: ai.providers[id].configured,
      accountConfigured: id === 'cloudflare' ? Boolean(ai.providers.cloudflare.accountConfigured) : undefined,
      keyConfigured: id === 'cloudflare' ? Boolean(ai.providers.cloudflare.keyConfigured) : undefined,
      source: ai.providers[id].source,
      keyMasked: id === 'cloudflare' ? '' : maskKey(ai.providers[id].apiKey),
      model: ai.providers[id].model,
      baseUrl: id === 'cloudflare' ? '' : ai.providers[id].baseUrl,
      models: PROVIDER_MODELS[id] || [],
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
      if (id === 'cloudflare') {
        return [id, { apiKeyMasked: '', model: p.model || '', baseUrl: '', backendOnly: true }];
      }
      return [id, {
        apiKeyMasked: maskKey(p.apiKey || (envName(id) ? process.env[envName(id)] : '') || ''),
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
    effectiveModel: agent.model || (ai.defaultModel ? `${ai.defaultProvider}/${ai.defaultModel}` : 'blockrun/auto'),
  }));
}
