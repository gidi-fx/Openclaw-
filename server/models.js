import { dbEnabled, dbListModels, dbReplaceModels } from './db.js';
import { decryptSecret, encryptSecret } from './secrets.js';
import { loadDoc, saveDoc } from './store.js';
import { fetchJson, maskKey, newId, nowIso } from './util.js';

/**
 * The list of provider + model pairs the user added in Settings > AI Providers.
 * No model name is built into the backend. When the list is empty there is no model.
 *
 * Storage: table openclaw_models when Postgres is ready, else data/aiProviders.json.
 * The default pair is also written to openclaw_config under the key "default_model".
 */

const PROVIDERS = ['blockrun', 'nvidia', 'rewind', 'groq', 'openrouter', 'anthropic', 'openai', 'gemini', 'ollama'];

const blockrunList = () => ({
  url: 'https://blockrun.ai/api/v1/models',
  headers: {},
  pick: (data) => (data.data || []).map((m) => m.id),
});

const MODEL_LIST = {
  blockrun: blockrunList,
  // Rewind's own API blocks servers with Cloudflare, so it runs on the free BlockRun pool.
  rewind: blockrunList,
  nvidia: (apiKey) => ({
    url: 'https://integrate.api.nvidia.com/v1/models',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  groq: (apiKey) => ({
    url: 'https://api.groq.com/openai/v1/models',
    headers: { Authorization: `Bearer ${apiKey}` },
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  openrouter: (apiKey) => ({
    url: 'https://openrouter.ai/api/v1/models',
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  openai: (apiKey) => ({
    url: 'https://api.openai.com/v1/models',
    headers: { Authorization: `Bearer ${apiKey}` },
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  anthropic: (apiKey) => ({
    url: 'https://api.anthropic.com/v1/models',
    headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    pick: (data) => (data.data || []).map((m) => m.id),
  }),
  gemini: (apiKey) => ({
    url: `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`,
    headers: {},
    pick: (data) => (data.models || []).map((m) => String(m.name || '').replace(/^models\//, '')),
  }),
  ollama: (apiKey, baseUrl) => ({
    url: `${(baseUrl || 'http://127.0.0.1:11434').replace(/\/$/, '')}/api/tags`,
    headers: {},
    pick: (data) => (data.models || []).map((m) => m.name),
  }),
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
      if (rows) return rows.map(fromRow);
    } catch (err) {
      console.warn(`[models] Postgres read failed: ${err.message}`);
    }
  }
  const doc = await loadDoc('aiProviders', { models: [] });
  const models = Array.isArray(doc?.models) ? doc.models : [];
  return models.map((m) => ({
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
  const encrypted = entries.map((entry) => ({ ...entry, apiKey: encryptSecret(entry.apiKey) }));
  await saveDoc('aiProviders', { models: encrypted });
  if (dbEnabled()) {
    try {
      await dbReplaceModels(encrypted);
    } catch (err) {
      console.warn(`[models] Postgres write failed: ${err.message}`);
    }
  }
  const def = entries.find((entry) => entry.isDefault) || null;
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
  return {
    id: entry.id,
    provider: entry.provider,
    model: entry.model,
    displayName: entry.displayName || '',
    keyMasked: maskKey(entry.apiKey),
    hasKey: Boolean(entry.apiKey),
    isDefault: Boolean(entry.isDefault),
    createdAt: entry.createdAt,
    value: `${entry.provider}/${entry.model}`,
  };
}

export function defaultEntry(entries) {
  return entries.find((entry) => entry.isDefault) || entries[0] || null;
}

export async function addModelEntry({ provider, model, apiKey = '', displayName = '' }) {
  const entries = await listModelEntries();
  const entry = {
    id: newId('m_'),
    provider,
    model: String(model).trim(),
    apiKey: String(apiKey || '').trim(),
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

/** Model ids that the provider lists for this key. Throws on a bad key or network error. */
export async function listModelsForProvider(provider, apiKey, baseUrl) {
  const spec = MODEL_LIST[provider]?.(apiKey, baseUrl);
  if (!spec) throw new Error(`Unknown provider "${provider}".`);
  const data = await fetchJson(spec.url, { headers: spec.headers }, 20000);
  return spec.pick(data);
}

/** Check the provider model list. If the list cannot be read, the model is not rejected. */
export async function checkModelExists({ provider, model, apiKey, baseUrl }) {
  // The free pool picks a live model when the name is "auto", so there is nothing to check.
  if ((provider === 'blockrun' || provider === 'rewind') && ['auto', 'default'].includes(String(model || '').toLowerCase())) {
    return { checked: false, ok: true, warning: `${provider} picks a free model at request time.` };
  }
  let ids;
  try {
    ids = await listModelsForProvider(provider, apiKey, baseUrl);
  } catch (err) {
    if (err.status === 401 || err.status === 403) {
      const noKey = provider === 'blockrun' || provider === 'rewind';
      return {
        checked: true,
        ok: false,
        error: noKey ? `${provider} refused the request: ${err.message}` : `${provider} rejected the API key. Check the key and try again.`,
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
