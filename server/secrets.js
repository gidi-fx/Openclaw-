import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * API keys are stored encrypted with AES-256-GCM.
 * Key source, first match wins:
 *   1. ENCRYPTION_KEY (recommended)
 *   2. DATABASE_URL (stable while the database lives)
 *   3. a local secret.key file in the data folder
 */
const PREFIX = 'enc:v1:';
let cachedKey = null;

function deriveKey(material) {
  return crypto.createHash('sha256').update(`openclaw-models:${material}`).digest();
}

function loadKey() {
  if (cachedKey) return cachedKey;
  if (process.env.ENCRYPTION_KEY) {
    cachedKey = deriveKey(process.env.ENCRYPTION_KEY);
    return cachedKey;
  }
  if (process.env.DATABASE_URL) {
    cachedKey = deriveKey(process.env.DATABASE_URL);
    return cachedKey;
  }
  const dataDir = process.env.OPENCLAW_DATA_DIR || path.join(process.cwd(), 'data');
  const file = path.join(dataDir, 'secret.key');
  try {
    const saved = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'base64');
    if (saved.length !== 32) throw new Error('bad key length');
    cachedKey = saved;
  } catch {
    cachedKey = crypto.randomBytes(32);
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, cachedKey.toString('base64'), { mode: 0o600 });
    } catch (err) {
      console.warn(`[secrets] cannot save ${file}: ${err.message}`);
    }
  }
  return cachedKey;
}

export function encryptSecret(plain) {
  if (!plain) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', loadKey(), iv);
  const body = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return `${PREFIX}${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${body.toString('base64')}`;
}

export function decryptSecret(value) {
  if (!value) return '';
  if (!String(value).startsWith(PREFIX)) return String(value);
  try {
    const [iv, tag, body] = String(value).slice(PREFIX.length).split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', loadKey(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  } catch (err) {
    console.warn(`[secrets] cannot decrypt a saved key: ${err.message}`);
    return '';
  }
}
