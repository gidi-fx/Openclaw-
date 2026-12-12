import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  dbEnabled,
  dbGetDoc,
  dbLoadSessions,
  dbSaveBotTokens,
  dbSaveInstalledSkills,
  dbSaveSessions,
  dbSetDoc,
} from './db.js';
import { readJson, writeJson } from './util.js';

const DATA_DIR = process.env.OPENCLAW_DATA_DIR || path.join(process.cwd(), 'data');
const WORKSPACE_DIR = process.env.OPENCLAW_WORKSPACE_DIR || path.join(DATA_DIR, 'workspace');

for (const dir of [DATA_DIR, WORKSPACE_DIR, path.join(DATA_DIR, 'screenshots')]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    console.error(`[store] cannot create ${dir}: ${err.message}`);
  }
}

export const paths = {
  data: DATA_DIR,
  workspace: WORKSPACE_DIR,
  config: path.join(DATA_DIR, 'config.json'),
  sessions: path.join(DATA_DIR, 'sessions.json'),
  usage: path.join(DATA_DIR, 'usage.json'),
  cron: path.join(DATA_DIR, 'cron.json'),
  memory: path.join(DATA_DIR, 'memory.json'),
  agents: path.join(DATA_DIR, 'agents.json'),
  mcp: path.join(DATA_DIR, 'mcp.json'),
  skillsState: path.join(DATA_DIR, 'skills.json'),
  skillsDir: path.join(DATA_DIR, 'skills'),
  screenshots: path.join(DATA_DIR, 'screenshots'),
  whatsapp: path.join(DATA_DIR, 'whatsapp-auth'),
};

export const dataDirWritable = (() => {
  try {
    fs.accessSync(DATA_DIR, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
})();

function docPath(name) {
  return paths[name] || path.join(DATA_DIR, `${name}.json`);
}

/** Read a saved document from Postgres, else from the data folder. */
export async function loadDoc(name, fallback) {
  if (dbEnabled()) {
    try {
      const value = await dbGetDoc(name);
      if (value !== null && value !== undefined) return value;
    } catch (err) {
      console.warn(`[store] Postgres read failed for ${name}: ${err.message}`);
    }
  }
  return readJson(docPath(name), fallback);
}

/** Save a document to Postgres (when ready) and to the data folder. */
export async function saveDoc(name, value) {
  if (dbEnabled()) {
    try {
      await dbSetDoc(name, value);
    } catch (err) {
      console.warn(`[store] Postgres write failed for ${name}: ${err.message}`);
    }
  }
  try {
    await writeJson(docPath(name), value);
  } catch (err) {
    if (!dbEnabled()) throw err;
    console.warn(`[store] file write failed for ${name}: ${err.message}`);
  }
  return value;
}

export async function loadSessions() {
  if (dbEnabled()) {
    try {
      const sessions = await dbLoadSessions();
      if (Array.isArray(sessions)) return sessions;
    } catch (err) {
      console.warn(`[store] session read failed: ${err.message}`);
    }
  }
  const data = await readJson(paths.sessions, { sessions: [] });
  return Array.isArray(data.sessions) ? data.sessions : [];
}

export async function saveSessions(sessions) {
  const trimmed = sessions.slice(0, 200);
  if (dbEnabled()) {
    try {
      await dbSaveSessions(trimmed);
    } catch (err) {
      console.warn(`[store] session write failed: ${err.message}`);
    }
  }
  await writeJson(paths.sessions, { sessions: trimmed }).catch(() => {});
}

export async function saveBotTokens(config) {
  if (!dbEnabled()) return;
  const channels = config.channels || {};
  await dbSaveBotTokens({
    'telegram.token': channels.telegram?.token || '',
    'discord.token': channels.discord?.token || '',
    'slack.botToken': channels.slack?.botToken || '',
    'slack.signingSecret': channels.slack?.signingSecret || '',
  }).catch((err) => console.warn(`[store] bot token write failed: ${err.message}`));
}

export async function loadUsage() {
  return loadDoc('usage', { total: { tokensIn: 0, tokensOut: 0, cost: 0 }, byProvider: {}, byDay: {} });
}

export async function saveUsage(usage) {
  await saveDoc('usage', usage);
}

export async function loadCron() {
  const data = await loadDoc('cron', { jobs: [] });
  return Array.isArray(data.jobs) ? data.jobs : [];
}

export async function saveCron(jobs) {
  await saveDoc('cron', { jobs });
}

export async function loadMemory() {
  return loadDoc('memory', { entries: {} });
}

export async function saveMemory(memory) {
  await saveDoc('memory', memory);
}

export async function loadAgents() {
  return loadDoc('agents', {
    agents: [
      { id: 'main', name: 'Main', session: 'agent:main:main', model: '', description: 'Default assistant for every channel.' },
      { id: 'cron', name: 'Cron', session: 'agent:main:cron', model: '', description: 'Runs scheduled prompts.' },
      { id: 'channels', name: 'Channels', session: 'agent:main:main', model: '', description: 'Answers WhatsApp, Telegram, Discord, Slack and WebChat.' },
    ],
  });
}

export async function saveAgents(data) {
  await saveDoc('agents', data);
}

export async function loadSkillsState() {
  return loadDoc('skillsState', { disabled: [], installed: [] });
}

export async function saveSkillsState(state) {
  await saveDoc('skillsState', state);
  if (dbEnabled()) {
    await dbSaveInstalledSkills(state.installed || [])
      .catch((err) => console.warn(`[store] skills write failed: ${err.message}`));
  }
}

export async function listSkills() {
  const state = await loadSkillsState();
  const disabled = new Set(state.disabled || []);
  const dirs = [
    process.env.OPENCLAW_SKILLS_DIR || path.join(process.cwd(), 'skills'),
    paths.skillsDir,
  ];
  const seen = new Set();
  const skills = [];
  for (const dir of dirs) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      if (seen.has(entry.name)) continue;
      const file = path.join(dir, entry.name, 'SKILL.md');
      let text = '';
      try {
        text = await fsp.readFile(file, 'utf8');
      } catch {
        continue;
      }
      const front = text.match(/^---\n([\s\S]*?)\n---/);
      const description = (front?.[1].match(/description:\s*(.+)/)?.[1]
        || text.split('\n').find((l) => l.trim() && !l.startsWith('#'))
        || '')
        .replace(/^["']|["']$/g, '')
        .trim()
        .slice(0, 200);
      const name = front?.[1].match(/name:\s*(.+)/)?.[1]?.trim() || entry.name;
      seen.add(entry.name);
      skills.push({
        id: entry.name,
        name,
        description,
        path: file,
        enabled: !disabled.has(entry.name),
        installed: dir === paths.skillsDir,
      });
    }
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}
