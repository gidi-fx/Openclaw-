import { dbEnabled, dbListModels, dbReplaceModels } from './db.js';
import { decryptSecret, encryptSecret } from './secrets.js';
import { loadDoc, saveDoc } from './store.js';
import { fetchJson, maskKey, newId, nowIso } from './util.js';

/**
 * Saved provider + model pairs. Only Cloudflare, NVIDIA, and BlockRun are supported.
 * Storage: table openclaw_models when Postgres is ready, else data/aiProviders.json.
 */

const PROVIDERS = ['cloudflare', 'nvidia', 'blockrun'];

export const CLOUDFLARE_MODEL_IDS = [
  '@cf/ibm-granite/granite-4.0-h-micro',
  '@cf/meta/llama-3.2-1b-instruct',
  '@cf/meta/llama-3.1-8b-instruct-fp8-fast',
  '@cf/meta/llama-3.2-11b-vision-instruct',
  '@cf/meta/llama-3.2-3b-instruct',
  '@cf/qwen/qwen3-30b-a3b-fp8',
  '@cf/zai-org/glm-4.7-flash',
  '@cf/google/gemma-4-26b-a4b-it',
  '@cf/openai/gpt-oss-20b',
  '@cf/meta/llama-4-scout-17b-16e-instruct',
  '@cf/meta/llama-3.1-70b-instruct-fp8-fast',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
  '@cf/qwen/qwen3.8-27b',
  '@cf/nvidia/nemotron-3-120b-a12b',
  '@cf/moonshotai/kimi-k2.5',
];

export const BLOCKRUN_FALLBACK_FREE_MODELS = [
  'nvidia/nemotron-3-ultra-550b',
  'nvidia/nemotron-3-super-120b',
  'thinkingmachines/inkling-2-small',
];

const MODEL_LIST = {
  blockrun: () => ({
    url: 'https://blockrun.ai/api/v1/models',
    headers: {},
    pick: (data) => (data.data || []).map((m) => m.id),
    fallback: BLOCKRUN_FALLBACK_FREE_MODELS,
  }),
  nvidia: (apiKey) => ({
    url: 'https://integrate.api.nvidia.com/v1/models',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  cloudflare: (apiKey, accountId) => {
    const acct = accountId || process.env.CLOUDFLARE_ACCOUNT_ID || '';
    const key = apiKey || process.env.CLOUDFLARE_API_KEY || '';
    return {
      url: `https://api.cloudflare.com/client/v4/accounts/${acct}/ai/v1/models`,
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      pick: (data) => (data.data || data.result || []).map((m) => m.id || m.name).filter(Boolean),
      fallback: CLOUDFLARE_MODEL_IDS,
    };
  },
};

export function isProvider(provider) {
  return PROVIDERS.includes(provider);
}

function fromRow(row) {
  return {
    id: row.id,
    provider: row.provider,
    model: row.model_name,
    apiKey: decryptSecret(row.api_key_encrypted),
    displayName: row.display_name || '',
    isDefault: Boolean(row.is_default),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at || nowIso()),
  };
}

async function readEntries() {
  if (dbEnabled()) {
    try {
      const rows = await dbListModels();
      if (rows) return rows.map(fromRow).filter((m) => PROVIDERS.includes(m.provider));
    } catch (err) {
      console.warn(`[models] Postgres read failed: ${err.message}`);
    }
  }
  const doc = await loadDoc('aiProviders', { models: [] });
  const models = Array.isArray(doc?.models) ? doc.models : [];
  return models
    .filter((m) => PROVIDERS.includes(m.provider))
    .map((m) => ({
      id: m.id,
      provider: m.provider,
      model: m.model,
      apiKey: decryptSecret(m.apiKey),
      displayName: m.displayName || '',
      isDefault: Boolean(m.isDefault),
      createdAt: m.createdAt || nowIso(),
    }));
}

async function writeEntries(entries) {
  const clean = entries.filter((entry) => PROVIDERS.includes(entry.provider));
  const encrypted = clean.map((entry) => ({ ...entry, apiKey: encryptSecret(entry.apiKey) }));
  await saveDoc('aiProviders', { models: encrypted });
  if (dbEnabled()) {
    try {
      await dbReplaceModels(encrypted);
    } catch (err) {
      console.warn(`[models] Postgres write failed: ${err.message}`);
    }
  }
  const def = clean.find((entry) => entry.isDefault) || null;
  await saveDoc('default_model', {
    provider: def?.provider || null,
    model_name: def?.model || null,
    is_default: Boolean(def),
    updated_at: nowIso(),
  });
}

function withDefault(entries) {
  if (!entries.length) return entries;
  if (entries.some((entry) => entry.isDefault)) return entries;
  return entries.map((entry, index) => ({ ...entry, isDefault: index === 0 }));
}

/** Decrypted entries, in the order the user added them. */
export async function listModelEntries() {
  return withDefault(await readEntries());
}

export function publicModelEntry(entry) {
  const isBackend = entry.provider === 'cloudflare';
  return {
    id: entry.id,
    provider: entry.provider,
    model: entry.model,
    displayName: entry.displayName || '',
    keyMasked: isBackend ? '' : maskKey(entry.apiKey),
    hasKey: isBackend ? Boolean(process.env.CLOUDFLARE_API_KEY && process.env.CLOUDFLARE_ACCOUNT_ID) : Boolean(entry.apiKey),
    backendOnly: isBackend,
    isDefault: Boolean(entry.isDefault),
    createdAt: entry.createdAt,
    value: `${entry.provider}/${entry.model}`,
  };
}

export function defaultEntry(entries) {
  return entries.find((entry) => entry.isDefault) || entries[0] || null;
}

export async function addModelEntry({ provider, model, apiKey = '', displayName = '' }) {
  if (!PROVIDERS.includes(provider)) {
    const err = new Error(`Unsupported provider "${provider}". Choose cloudflare, nvidia, or blockrun.`);
    err.status = 400;
    throw err;
  }
  const entries = await listModelEntries();
  const entry = {
    id: newId('m_'),
    provider,
    model: String(model).trim(),
    apiKey: provider === 'cloudflare' || provider === 'blockrun' ? '' : String(apiKey || '').trim(),
    displayName: String(displayName || '').trim().slice(0, 60),
    isDefault: entries.length === 0,
    createdAt: nowIso(),
  };
  entries.push(entry);
  await writeEntries(entries);
  return entry;
}

export async function deleteModelEntry(id) {
  const entries = await listModelEntries();
  const index = entries.findIndex((entry) => entry.id === id);
  if (index === -1) return null;
  const [removed] = entries.splice(index, 1);
  if (removed.isDefault && entries.length) entries[0].isDefault = true;
  await writeEntries(entries);
  return removed;
}

export async function setDefaultModelEntry(id) {
  const entries = await listModelEntries();
  if (!entries.some((entry) => entry.id === id)) return null;
  const updated = entries.map((entry) => ({ ...entry, isDefault: entry.id === id }));
  await writeEntries(updated);
  return updated.find((entry) => entry.id === id);
}

/** Model ids that the provider lists for this key. */
export async function listModelsForProvider(provider, apiKey, baseUrl) {
  const spec = MODEL_LIST[provider]?.(apiKey, baseUrl);
  if (!spec) throw new Error(`Unknown provider "${provider}".`);
  let data;
  try {
    data = await fetchJson(spec.url, { headers: spec.headers }, 20000);
  } catch (err) {
    if (spec.fallback) {
      console.warn(`[models] ${provider} model list unavailable (${err.message}). Using known ${provider} ids.`);
      return [...spec.fallback];
    }
    throw err;
  }
  const picked = spec.pick(data);
  return picked.length ? picked : (spec.fallback ? [...spec.fallback] : []);
}

/** Check the provider model list. */
export async function checkModelExists({ provider, model, apiKey, baseUrl }) {
  if (provider === 'blockrun' && ['auto', 'default', ''].includes(String(model || '').toLowerCase())) {
    return { checked: false, ok: true, warning: 'BlockRun automatically selects a live free model.' };
  }
  if (provider === 'cloudflare' && CLOUDFLARE_MODEL_IDS.includes(model)) {
    return { checked: false, ok: true, warning: '' };
  }
  let ids;
  try {
    ids = await listModelsForProvider(provider, apiKey, baseUrl);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      return {
        checked: true,
        ok: false,
        error: provider === 'blockrun'
          ? `BlockRun refused the request: ${err.message}`
          : `${provider} rejected the API key. Check the key and try again.`,
      };
    }
    return {
      checked: false,
      ok: true,
      warning: `Could not read the ${provider} model list (${err.message.slice(0, 200)}). The model was not checked.`,
    };
  }
  if (!Array.isArray(ids) || !ids.length) {
    return { checked: false, ok: true, warning: `The ${provider} model list is empty. The model was not checked.` };
  }
  if (ids.includes(model)) return { checked: true, ok: true, count: ids.length };
  const needle = String(model).split('/').pop().slice(0, 6).toLowerCase();
  const similar = needle ? ids.filter((id) => String(id).toLowerCase().includes(needle)).slice(0, 6) : [];
  return {
    checked: true,
    ok: false,
    count: ids.length,
    suggestions: similar.length ? similar : ids.slice(0, 6),
  };
}

export function providerIds() {
  return [...PROVIDERS];
}
