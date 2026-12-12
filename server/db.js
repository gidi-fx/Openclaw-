import pg from 'pg';

/**
 * Optional Postgres storage.
 * When DATABASE_URL is set and reachable, data is stored in Postgres.
 * Otherwise the gateway uses the data folder (and works with no database).
 */
const state = {
  pool: null,
  ready: false,
  lastError: '',
  urlHost: '',
  tables: [],
};

function sslFor(url) {
  if (/localhost|127\.0\.0\.1|\.internal/i.test(url)) return false;
  return { rejectUnauthorized: false };
}

const MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS openclaw_config (
     key TEXT PRIMARY KEY,
     value JSONB NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS openclaw_sessions (
     id TEXT PRIMARY KEY,
     data JSONB NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS whatsapp_auth (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS bot_tokens (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS installed_skills (
     id TEXT PRIMARY KEY,
     data JSONB NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS openclaw_models (
     id TEXT PRIMARY KEY,
     provider TEXT NOT NULL,
     model_name TEXT NOT NULL,
     api_key_encrypted TEXT NOT NULL DEFAULT '',
     display_name TEXT NOT NULL DEFAULT '',
     is_default BOOLEAN NOT NULL DEFAULT false,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

export async function initDb() {
  const url = process.env.DATABASE_URL || '';
  if (!url) {
    state.lastError = 'DATABASE_URL is not set. Using the data folder.';
    console.log('[db] no DATABASE_URL - using the data folder');
    return false;
  }
  try {
    const parsed = new URL(url);
    state.urlHost = parsed.host;
    const pool = new pg.Pool({
      connectionString: url,
      ssl: sslFor(url),
      max: 4,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
    });
    pool.on('error', (err) => {
      console.warn(`[db] pool error: ${err.message}`);
    });
    await pool.query('SELECT 1');
    for (const sql of MIGRATIONS) await pool.query(sql);
    state.pool = pool;
    state.ready = true;
    state.lastError = '';
    state.tables = ['openclaw_config', 'openclaw_sessions', 'whatsapp_auth', 'bot_tokens', 'installed_skills', 'openclaw_models'];
    console.log(`[db] Postgres ready at ${state.urlHost}`);
    return true;
  } catch (err) {
    state.pool = null;
    state.ready = false;
    state.lastError = err.message;
    console.warn(`[db] Postgres unavailable (${err.message}). Using the data folder.`);
    return false;
  }
}

export function dbEnabled() {
  return state.ready && Boolean(state.pool);
}

export async function query(text, params = []) {
  if (!dbEnabled()) throw new Error('Postgres is not connected.');
  return state.pool.query(text, params);
}

export async function dbGetDoc(name) {
  if (!dbEnabled()) return null;
  const { rows } = await query('SELECT value FROM openclaw_config WHERE key = $1', [name]);
  return rows.length ? rows[0].value : null;
}

export async function dbSetDoc(name, value) {
  if (!dbEnabled()) return;
  await query(
    `INSERT INTO openclaw_config (key, value, updated_at) VALUES ($1, $2, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [name, JSON.stringify(value)],
  );
}

export async function dbLoadSessions() {
  if (!dbEnabled()) return null;
  const { rows } = await query('SELECT data FROM openclaw_sessions ORDER BY updated_at DESC');
  return rows.map((row) => row.data);
}

export async function dbSaveSessions(sessions) {
  if (!dbEnabled()) return;
  const ids = sessions.map((s) => s.id);
  await query('DELETE FROM openclaw_sessions WHERE NOT (id = ANY($1::text[]))', [ids]);
  for (const session of sessions) {
    await query(
      `INSERT INTO openclaw_sessions (id, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [session.id, JSON.stringify(session)],
    );
  }
}

export async function dbSaveBotTokens(tokens) {
  if (!dbEnabled()) return;
  for (const [key, value] of Object.entries(tokens)) {
    if (!value) {
      await query('DELETE FROM bot_tokens WHERE key = $1', [key]);
      continue;
    }
    await query(
      `INSERT INTO bot_tokens (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, value],
    );
  }
}

export async function dbSaveInstalledSkills(skills) {
  if (!dbEnabled()) return;
  for (const skill of skills) {
    await query(
      `INSERT INTO installed_skills (id, data, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`,
      [skill.id, JSON.stringify(skill)],
    );
  }
}

export async function dbListModels() {
  if (!dbEnabled()) return null;
  const { rows } = await query(
    `SELECT id, provider, model_name, api_key_encrypted, display_name, is_default, created_at
     FROM openclaw_models ORDER BY created_at ASC`,
  );
  return rows;
}

export async function dbReplaceModels(models) {
  if (!dbEnabled()) return;
  const client = await state.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM openclaw_models');
    for (const model of models) {
      await client.query(
        `INSERT INTO openclaw_models (id, provider, model_name, api_key_encrypted, display_name, is_default)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [model.id, model.provider, model.model, model.apiKey || '', model.displayName || '', Boolean(model.isDefault)],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export function dbStatus() {
  return {
    enabled: dbEnabled(),
    host: state.urlHost,
    tables: state.tables,
    lastError: state.lastError,
  };
}

export async function closeDb() {
  if (state.pool) await state.pool.end().catch(() => {});
  state.pool = null;
  state.ready = false;
}
