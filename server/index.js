import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import express from 'express';
import { WebSocketServer } from 'ws';
import { DEMO_MESSAGE, runAgent, toolsForAgent } from './agent.js';
import { createDiscord } from './channels/discord.js';
import { createSlack } from './channels/slack.js';
import { createTelegram } from './channels/telegram.js';
import { createWhatsApp } from './channels/whatsapp.js';
import {
  PROVIDER_IDS,
  PROVIDER_META,
  PROVIDER_MODELS,
  agentsWithModels,
  getAiConfig,
  loadConfig,
  providerStatus,
  publicConfig,
  saveConfig,
} from './config.js';
import { addJob, deleteJob, listJobs, runJob, startScheduler, updateJob } from './cron.js';
import { closeDb, dbStatus, initDb } from './db.js';
import { kaliEnvironment, kaliStatus, runKaliTool } from './kali.js';
import {
  addMcpServer,
  callMcpToolFromUi,
  connectMcp,
  initMcp,
  mcpStatus,
  mcpTools,
  removeMcpServer,
  setMcpEnabled,
  shutdownMcp,
} from './mcp.js';
import {
  addModelEntry,
  checkModelExists,
  deleteModelEntry,
  publicModelEntry,
  setDefaultModelEntry,
} from './models.js';
import {
  MAIN_SESSION,
  createSession,
  deleteSession,
  getSession,
  listSessions,
  saveSession,
} from './sessions.js';
import { installSkill, setSkillEnabled, uninstallSkill } from './skills.js';
import { dataDirWritable, loadAgents, loadUsage, paths, saveAgents, listSkills, loadMemory, saveMemory } from './store.js';
import { NATIVE_TOOLS, appendToolAudit, readToolAudit } from './tools.js';
import { maskKey, nowIso, trimText } from './util.js';
import { testProvider } from './providers.js';
import { registerAuthRoutes } from './authRoutes.js';

const PORT = Number(process.env.PORT || process.env.OPENCLAW_GATEWAY_PORT || 3000);
const HOST = '0.0.0.0';
const VERSION = '1.0.0';
const startedAt = Date.now();
let tickAt = nowIso();

export const NVIDIA_BASE = 'https://integrate.api.nvidia.com/v1';
export const NVIDIA_MODELS = [
  'nvidia/llama-3.1-nemotron-70b-instruct',
  'nvidia/llama-3.1-nemotron-ultra-253b',
  'nvidia/nemotron-3-nano-30b-a3b',
  'meta/llama-3.3-70b-instruct',
  'deepseek-ai/deepseek-r1',
];

export async function callNvidia(messages, model = 'nvidia/llama-3.1-nemotron-70b-instruct') {
  const apiKey = process.env.NVIDIA_API_KEY || '';
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const res = await fetch(`${NVIDIA_BASE}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: model || 'nvidia/llama-3.1-nemotron-70b-instruct',
      messages,
      temperature: 0.3,
      max_tokens: 2048,
    }),
  });
  if (!res.ok) {
    const err = await res.text().catch(() => '');
    throw new Error(`NVIDIA API error (${res.status}): ${err}`);
  }
  return res.json();
}

// Provider routing lives in providers.js (only cloudflare, nvidia, and blockrun).

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

app.use(express.json({
  limit: '2mb',
  verify: (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
  },
}));
app.use(express.urlencoded({
  extended: false,
  verify: (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
  },
}));

function wrap(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function uptimeSeconds() {
  return Math.floor((Date.now() - startedAt) / 1000);
}

// ---------- health (public) ----------
app.get(['/health', '/healthz', '/ready', '/readyz'], wrap(async (req, res) => {
  const ai = await getAiConfig();
  res.status(200).json({
    status: ai.demoMode ? 'demo' : 'ok',
    mode: ai.demoMode ? 'demo' : 'live',
    message: ai.demoMode ? 'Add an AI model in Settings' : 'OpenClaw gateway is ready',
    demoMode: ai.demoMode,
          provider: ai.defaultProvider,
    model: ai.defaultModel,
    uptime: uptimeSeconds(),
    version: VERSION,
    timestamp: nowIso(),
  });
}));

// ---------- session (open gateway, no token) ----------
app.get('/api/session', wrap(async (req, res) => {
  const ai = await getAiConfig();
  res.json({
    authenticated: true,
    demoMode: ai.demoMode,
    defaultProvider: ai.defaultProvider,
    defaultModel: ai.defaultModel,
    hasModel: Boolean(ai.defaultEntry),
    version: VERSION,
    db: dbStatus(),
  });
}));

// ---------- slack public webhooks ----------
const slack = createSlack({ onMessage: handleIncoming, getConfig: loadConfig });
app.post('/api/channels/slack/events', wrap(slack.events));
app.post('/api/channels/slack/command', wrap(slack.command));

// ---------- channels ----------
const whatsapp = createWhatsApp({ onMessage: handleIncoming });
const telegram = createTelegram({ onMessage: handleIncoming });
const discord = createDiscord({ onMessage: handleIncoming });

async function handleIncoming({ channel, userId, text }) {
  const config = await loadConfig();
  const sessionId = config.channels?.[channel]?.session || MAIN_SESSION;
  const result = await runAgent({ text, sessionId, channel });
  console.log(`[${channel}] ${userId} -> ${result.provider}/${result.model}`);
  return result.reply;
}

function channelList(config) {
  const items = [
    {
      id: 'webchat',
      label: 'WebChat',
      status: 'connected',
      connected: true,
      detail: 'Built-in chat in this dashboard.',
      me: '',
      error: '',
    },
    whatsapp.status(),
    telegram.status(),
    discord.status(),
    slack.status(),
  ];
  return items.map((item) => ({
    ...item,
    enabled: item.id === 'webchat' ? true : Boolean(config.channels?.[item.id]?.enabled),
  }));
}

app.get('/api/channels', wrap(async (req, res) => {
  const config = await loadConfig();
  const channels = channelList(config);
  res.json({
    channels,
    whatsappQr: whatsapp.status().qr,
    slack: {
      eventsUrl: '/api/channels/slack/events',
      commandUrl: '/api/channels/slack/command',
    },
    telegramTokenMasked: maskKey(config.channels?.telegram?.token || ''),
    discordTokenMasked: maskKey(config.channels?.discord?.token || ''),
    slackBotTokenMasked: maskKey(config.channels?.slack?.botToken || ''),
  });
}));

app.post('/api/channels/:id', wrap(async (req, res) => {
  const { id } = req.params;
  if (!['whatsapp', 'telegram', 'discord', 'slack', 'webchat'].includes(id)) {
    res.status(404).json({ error: 'Unknown channel' });
    return;
  }
  const config = await loadConfig();
  const channel = config.channels[id] || {};
  const body = req.body || {};
  if (typeof body.enabled === 'boolean') channel.enabled = body.enabled;
  for (const key of ['token', 'botToken', 'signingSecret']) {
    if (typeof body[key] === 'string' && body[key] && !body[key].includes('••')) channel[key] = body[key].trim();
    if (body[key] === '__clear__') channel[key] = '';
  }
  config.channels[id] = channel;
  await saveConfig(config);

  if (id === 'whatsapp') {
    if (channel.enabled) await whatsapp.start();
    else await whatsapp.stop(false);
  }
  if (id === 'telegram') {
    if (channel.enabled && channel.token) await telegram.start(channel.token);
    else await telegram.stop();
  }
  if (id === 'discord') {
    if (channel.enabled && channel.token) {
      if (!discord.isRunning()) await discord.start(channel.token);
    } else {
      await discord.stop();
    }
  }
  const channels = channelList(config);
  res.json({ ok: true, channels });
}));

app.post('/api/channels/whatsapp/connect', wrap(async (req, res) => {
  const config = await loadConfig();
  config.channels.whatsapp.enabled = true;
  await saveConfig(config);
  if (!whatsapp.isRunning()) await whatsapp.start();
  res.json({ ok: true, status: whatsapp.status() });
}));

app.post('/api/channels/whatsapp/logout', wrap(async (req, res) => {
  await whatsapp.stop(true);
  const config = await loadConfig();
  config.channels.whatsapp.enabled = false;
  await saveConfig(config);
  res.json({ ok: true, status: whatsapp.status() });
}));

app.post('/api/channels/slack/test', wrap(async (req, res) => {
  res.json(await slack.test());
}));

// ---------- config / providers ----------
app.get('/api/config', wrap(async (req, res) => {
  const status = await providerStatus();
  const config = await loadConfig();
  res.json({
    ...status,
    config: publicConfig(config),
    meta: PROVIDER_META,
    envKeys: {
      cloudflare: Boolean(process.env.CLOUDFLARE_API_KEY && process.env.CLOUDFLARE_ACCOUNT_ID),
      nvidia: Boolean(process.env.NVIDIA_API_KEY),
      blockrun: false,
    },
    dataDir: paths.data,
    dataWritable: dataDirWritable,
  });
}));

app.put('/api/config', wrap(async (req, res) => {
  const config = await loadConfig();
  const body = req.body || {};
  if (body.providers && typeof body.providers === 'object') {
    for (const id of PROVIDER_IDS) {
      if (id === 'cloudflare' || id === 'blockrun') continue;
      const incoming = body.providers[id];
      if (!incoming || typeof incoming !== 'object') continue;
      const current = config.providers[id] || {};
      if (typeof incoming.apiKey === 'string' && incoming.apiKey && !incoming.apiKey.includes('••')) {
        current.apiKey = incoming.apiKey.trim();
      }
      if (incoming.apiKey === '__clear__') current.apiKey = '';
      if (typeof incoming.baseUrl === 'string') current.baseUrl = incoming.baseUrl.trim();
      config.providers[id] = current;
    }
  }
  if (typeof body.agentName === 'string' && body.agentName.trim()) config.agentName = body.agentName.trim().slice(0, 40);
  if (body.tools && typeof body.tools === 'object') {
    config.tools = { ...config.tools, ...body.tools };
  }
  await saveConfig(config);
  const status = await providerStatus();
  res.json({ ok: true, ...status });
}));

app.post('/api/config/test', wrap(async (req, res) => {
  const result = await testSavedOrTypedProvider(req.body || {});
  res.json(result);
}));

app.get('/api/models', wrap(async (req, res) => {
  const ai = await getAiConfig();
  res.json({
    models: ai.entries
      .filter((entry) => PROVIDER_IDS.includes(entry.provider))
      .map((entry) => ({
        id: entry.id,
        provider: entry.provider,
        label: PROVIDER_META[entry.provider].label,
        model: entry.model,
        displayName: entry.displayName || '',
        configured: ai.providers[entry.provider]?.configured || false,
        isDefault: entry.isDefault,
        value: `${entry.provider}/${entry.model}`,
      })),
    presets: PROVIDER_MODELS,
    providers: PROVIDER_IDS.map((id) => ({
      id,
      label: PROVIDER_META[id].label,
      configured: Boolean(ai.providers[id]?.configured),
      backendOnly: Boolean(PROVIDER_META[id].backendOnly),
    })),
    defaultProvider: ai.defaultProvider,
    defaultModel: ai.defaultModel,
    hasModel: Boolean(ai.defaultEntry),
    demoMode: ai.demoMode,
  });
}));

// ---------- saved AI models (user adds provider + model) ----------
app.get('/api/providers', wrap(async (req, res) => {
  res.json(await providerStatus());
}));

async function providerInput(body) {
  const provider = String(body.provider || '').trim().toLowerCase();
  let model = String(body.model || '').trim();
  if (!PROVIDER_IDS.includes(provider)) {
    const err = new Error('Choose a provider: ' + PROVIDER_IDS.join(', ') + '.');
    err.status = 400;
    throw err;
  }
  if (provider === 'blockrun' && !model) {
    model = 'auto';
  }
  if (provider === 'cloudflare' && !model) {
    model = PROVIDER_MODELS.cloudflare[0].id;
  }
  if (provider === 'nvidia' && !model) {
    model = PROVIDER_MODELS.nvidia[0].id;
  }
  if (!model) {
    const err = new Error('Model name is required. Pick a model from the list.');
    err.status = 400;
    throw err;
  }
  if (model.length > 200 || !/^[\w.\-:/@+]+$/.test(model)) {
    const err = new Error('That model name has characters that are not allowed.');
    err.status = 400;
    throw err;
  }
  const ai = await getAiConfig();
  let apiKey = '';
  let baseUrl = '';
  if (provider === 'cloudflare') {
    apiKey = process.env.CLOUDFLARE_API_KEY || '';
    baseUrl = process.env.CLOUDFLARE_ACCOUNT_ID || '';
    if (!apiKey || !baseUrl) {
      const err = new Error('Cloudflare Workers AI runs on the backend. Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.');
      err.status = 400;
      throw err;
    }
  } else if (provider === 'nvidia') {
    apiKey = String(body.apiKey || '').trim() || ai.providers.nvidia?.apiKey || process.env.NVIDIA_API_KEY || '';
    if (!apiKey) {
      const err = new Error('Add an API key for NVIDIA NIM, or set NVIDIA_API_KEY on the backend.');
      err.status = 400;
      throw err;
    }
  }
  return { provider, model, apiKey, baseUrl, ai };
}

function modelError(provider, model, check) {
  const err = new Error(
    check?.error
      || (check?.suggestions?.length
        ? `Model "${model}" is not in the ${provider} model list. Try: ${check.suggestions.join(', ')}`
        : `Model "${model}" is not in the ${provider} model list.`),
  );
  err.status = 400;
  return err;
}

// Test the exact key + model the user typed, without saving.
app.post('/api/test-provider', wrap(async (req, res) => {
  const { provider, model, apiKey, baseUrl } = await providerInput(req.body || {});
  const check = await checkModelExists({ provider, model, apiKey, baseUrl });
  if (!check.ok) throw modelError(provider, model, check);
  const result = await testProvider({ provider, model, apiKey, baseUrl });
  res.json({ ...result, checked: check.checked, checkWarning: check.warning || '' });
}));

// Same test for the old Settings form (saved key, model from the request).
async function testSavedOrTypedProvider(body) {
  const { provider, model, apiKey, baseUrl } = await providerInput(body);
  const check = await checkModelExists({ provider, model, apiKey, baseUrl });
  if (!check.ok) throw modelError(provider, model, check);
  return testProvider({ provider, model, apiKey, baseUrl });
}

app.post('/api/providers', wrap(async (req, res) => {
  const { provider, model, apiKey, baseUrl } = await providerInput(req.body || {});
  const check = await checkModelExists({ provider, model, apiKey, baseUrl });
  if (!check.ok) throw modelError(provider, model, check);
  const entry = await addModelEntry({
    provider,
    model,
    apiKey: provider === 'nvidia' ? apiKey : '',
    displayName: req.body?.displayName || '',
  });
  res.status(201).json({
    ok: true,
    entry: publicModelEntry(entry),
    warning: check.warning || '',
    ...(await providerStatus()),
  });
}));

app.delete('/api/providers/:id', wrap(async (req, res) => {
  const removed = await deleteModelEntry(req.params.id);
  if (!removed) {
    res.status(404).json({ error: 'That saved model was not found.' });
    return;
  }
  res.json({ ok: true, ...(await providerStatus()) });
}));

app.put('/api/providers/default', wrap(async (req, res) => {
  const id = String(req.body?.id || '').trim();
  const entry = await setDefaultModelEntry(id);
  if (!entry) {
    res.status(404).json({ error: 'That saved model was not found. Add it in Settings > AI Providers.' });
    return;
  }
  res.json({ ok: true, entry: publicModelEntry(entry), ...(await providerStatus()) });
}));

// ---------- chat ----------
app.post('/api/chat', wrap(async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) {
    res.status(400).json({ error: 'Message is empty.' });
    return;
  }
  const sessionId = String(req.body?.sessionId || MAIN_SESSION);
  const model = req.body?.model ? String(req.body.model).trim() : undefined;
  const result = await runAgent({ text, sessionId, channel: 'webchat', requestedModel: model });
  res.json({
    reply: result.reply,
    provider: result.provider,
    model: result.model,
    demo: Boolean(result.demo),
    trace: result.trace || [],
    usage: result.usage || null,
    session: {
      id: result.session.id,
      title: result.session.title,
      messageCount: result.session.messages.length,
      model: result.session.model || '',
    },
  });
}));

app.get('/api/sessions', wrap(async (req, res) => {
  res.json({ sessions: await listSessions(), mainSession: MAIN_SESSION });
}));

app.post('/api/sessions', wrap(async (req, res) => {
  const session = await createSession({ title: String(req.body?.title || '').slice(0, 80) || 'New session' });
  res.json({ session });
}));

app.get('/api/sessions/:id', wrap(async (req, res) => {
  const session = await getSession(req.params.id);
  res.json({ session });
}));

app.delete('/api/sessions/:id', wrap(async (req, res) => {
  if (req.params.id === MAIN_SESSION) {
    const session = await getSession(MAIN_SESSION);
    session.messages = [];
    await saveSession(session);
    res.json({ ok: true, cleared: true });
    return;
  }
  await deleteSession(req.params.id);
  res.json({ ok: true });
}));

// ---------- usage ----------
app.get('/api/usage', wrap(async (req, res) => {
  const usage = await loadUsage();
  const sessions = await listSessions();
  res.json({
    ...usage,
    sessions: sessions.length,
    messages: sessions.reduce((sum, s) => sum + s.messageCount, 0),
  });
}));

// ---------- cron ----------
app.get('/api/cron', wrap(async (req, res) => {
  res.json({ jobs: await listJobs() });
}));

app.post('/api/cron', wrap(async (req, res) => {
  const job = await addJob({
    name: req.body?.name,
    schedule: req.body?.schedule,
    prompt: req.body?.prompt,
  });
  res.json({ job: (await listJobs()).find((j) => j.id === job.id) });
}));

app.patch('/api/cron/:id', wrap(async (req, res) => {
  const job = await updateJob(req.params.id, req.body || {});
  res.json({ job });
}));

app.delete('/api/cron/:id', wrap(async (req, res) => {
  await deleteJob(req.params.id);
  res.json({ ok: true });
}));

app.post('/api/cron/:id/run', wrap(async (req, res) => {
  const jobs = await listJobs();
  const job = jobs.find((j) => j.id === req.params.id);
  if (!job) {
    res.status(404).json({ error: 'Job not found' });
    return;
  }
  const result = await runJob(job, runAgent);
  res.json({ ok: true, reply: result.reply });
}));

// ---------- tools ----------
app.get('/api/tools', wrap(async (req, res) => {
  const config = await loadConfig();
  const native = (await toolsForAgent(config)).filter((t) => t.source !== 'hexstrike');
  const hex = mcpTools();
  const audit = await readToolAudit();
  const kali = await kaliStatus();
  const mcp = await mcpStatus();
  res.json({
    count: native.length + hex.length + kali.filter((t) => t.installed).length,
    native,
    hexstrike: hex,
    kali,
    kaliInstalled: kali.filter((t) => t.installed).length,
    env: await kaliEnvironment(),
    mcp,
    recent: audit.entries.slice(0, 30),
  });
}));

app.get('/api/doctor', wrap(async (req, res) => {
  res.json(await kaliEnvironment());
}));

app.post('/api/tools/run', wrap(async (req, res) => {
  const kind = String(req.body?.kind || '');
  const id = String(req.body?.id || '');
  const target = req.body?.target;
  try {
    if (kind === 'kali') {
      const result = await runKaliTool(id, target);
      await appendToolAudit({ name: `kali:${id}`, args: { target }, ok: result.ok, output: trimText(result.output, 4000), at: nowIso() });
      res.json(result);
      return;
    }
    if (kind === 'mcp') {
      const server = String(req.body?.server || 'hexstrike');
      const args = req.body?.args && typeof req.body.args === 'object' && !Array.isArray(req.body.args)
        ? req.body.args
        : { target: String(target || '') };
      const output = await callMcpToolFromUi(server, id, args);
      await appendToolAudit({ name: `${server}:${id}`, args, ok: true, output: trimText(output, 4000), at: nowIso() });
      res.json({ ok: true, output, command: `${server}:${id}`, exitCode: 0, durationMs: 0 });
      return;
    }
    res.status(400).json({ error: 'Unknown tool kind. Use "kali" or "mcp".' });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
}));

// ---------- memory ----------
app.get('/api/memory', wrap(async (req, res) => {
  const memory = await loadMemory();
  res.json(memory);
}));

app.post('/api/memory', wrap(async (req, res) => {
  const key = String(req.body?.key || '').trim();
  const value = String(req.body?.value || '').trim();
  if (!key) {
    res.status(400).json({ error: 'Memory key is required' });
    return;
  }
  const memory = await loadMemory();
  memory.entries[key] = { value, updatedAt: nowIso() };
  await saveMemory(memory);
  res.json({ ok: true, memory });
}));

app.delete('/api/memory/:key', wrap(async (req, res) => {
  const key = req.params.key;
  const memory = await loadMemory();
  delete memory.entries[key];
  await saveMemory(memory);
  res.json({ ok: true, memory });
}));

// ---------- auth & password changed notice routes ----------
registerAuthRoutes(app);

// ---------- MCP servers ----------
app.get('/api/mcp', wrap(async (req, res) => {
  res.json({ ...(await mcpStatus()), kali: await kaliStatus(), db: dbStatus() });
}));

app.post('/api/mcp/:id/connect', wrap(async (req, res) => {
  try {
    await connectMcp(req.params.id);
  } catch (err) {
    res.status(400).json({ error: err.message, ...(await mcpStatus()) });
    return;
  }
  res.json({ ok: true, ...(await mcpStatus()) });
}));

app.post('/api/mcp/:id/toggle', wrap(async (req, res) => {
  try {
    const status = await setMcpEnabled(req.params.id, Boolean(req.body?.enabled));
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

app.post('/api/mcp/servers', wrap(async (req, res) => {
  try {
    const status = await addMcpServer({
      id: req.body?.id,
      command: req.body?.command,
      args: req.body?.args,
      env: req.body?.env,
      enabled: req.body?.enabled !== false,
    });
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

app.delete('/api/mcp/servers/:id', wrap(async (req, res) => {
  try {
    const status = await removeMcpServer(req.params.id);
    res.json({ ok: true, ...status });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

// ---------- skills ----------
app.get('/api/skills', wrap(async (req, res) => {
  const skills = await listSkills();
  res.json({
    count: skills.length,
    enabled: skills.filter((s) => s.enabled).length,
    installed: skills.filter((s) => s.installed).length,
    skills,
  });
}));

app.post('/api/skills/install', wrap(async (req, res) => {
  try {
    const result = await installSkill(req.body?.source);
    res.json({ ...result, skills: await listSkills() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

app.patch('/api/skills/:id', wrap(async (req, res) => {
  try {
    const result = await setSkillEnabled(req.params.id, Boolean(req.body?.enabled));
    res.json({ ...result, skills: await listSkills() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

app.delete('/api/skills/:id', wrap(async (req, res) => {
  try {
    const result = await uninstallSkill(req.params.id);
    res.json({ ...result, skills: await listSkills() });
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

app.get('/api/agents', wrap(async (req, res) => {
  res.json({ agents: await agentsWithModels() });
}));

app.patch('/api/agents/:id', wrap(async (req, res) => {
  const data = await loadAgents();
  const agent = data.agents.find((a) => a.id === req.params.id);
  if (!agent) {
    res.status(404).json({ error: 'Agent not found' });
    return;
  }
  if (typeof req.body?.model === 'string') agent.model = req.body.model.trim();
  await saveAgents(data);
  res.json({ agents: await agentsWithModels() });
}));

// ---------- overview / instances ----------
app.get('/api/overview', wrap(async (req, res) => {
  const config = await loadConfig();
  const ai = await getAiConfig();
  const usage = await loadUsage();
  const sessions = await listSessions();
  const skills = await listSkills();
  const kali = await kaliStatus();
  const mcp = await mcpStatus();
  const channels = channelList(config);
  tickAt = nowIso();
  const external = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
  const isHttps = Boolean(external) || req.headers['x-forwarded-proto'] === 'https' || req.secure;
  const httpBase = external ? external.replace(/\/$/, '') : `${isHttps ? 'https' : 'http'}://${host}`;
  res.json({
    gateway: {
      wsUrl: `${httpBase.replace(/^http/, 'ws')}/gateway`,
      httpUrl: httpBase,
      auth: 'open',
      port: PORT,
      version: VERSION,
    },
    snapshot: {
      status: ai.demoMode ? 'demo' : 'online',
      uptime: uptimeSeconds(),
      tick: tickAt,
      channels: `${channels.filter((c) => c.connected).length}/${channels.length}`,
      provider: ai.defaultProvider || 'none',
      model: ai.defaultModel || 'none (no model configured)',
    },
    cost: usage.total,
    sessions: {
      count: sessions.length,
      messages: sessions.reduce((sum, s) => sum + s.messageCount, 0),
    },
    skills: { count: skills.length, enabled: skills.filter((s) => s.enabled).length },
    tools: {
      count: NATIVE_TOOLS.length + mcpTools().length + kali.filter((t) => t.installed).length,
      hexstrike: mcpTools().length,
      kali: kali.filter((t) => t.installed).length,
    },
    mcp: { connected: mcp.connected, toolCount: mcp.toolCount, servers: mcp.servers.length },
    db: dbStatus(),
    demoMode: ai.demoMode,
    hasModel: Boolean(ai.defaultEntry),
    dataDir: paths.data,
    dataWritable: dataDirWritable,
  });
}));

app.get('/api/instances', wrap(async (req, res) => {
  const config = await loadConfig();
  const ai = await getAiConfig();
  const mcp = await mcpStatus();
  res.json({
    instances: [
      {
        id: 'gateway',
        name: 'Gateway (this process)',
        kind: 'gateway',
        status: 'online',
        detail: `Node ${process.version} • pid ${process.pid}`,
        uptime: uptimeSeconds(),
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      },
      {
        id: 'hexstrike',
        name: 'HexStrike MCP',
        kind: 'mcp',
        status: mcp.connected ? 'online' : mcp.installed ? 'offline' : 'not_installed',
        detail: mcp.connected ? `${mcp.toolCount} tools • ${mcp.serverUrl}` : mcp.lastError || 'Not started',
        uptime: null,
        memoryMb: null,
      },
      {
        id: 'database',
        name: 'Database',
        kind: 'database',
        status: dbStatus().enabled ? 'online' : 'idle',
        detail: dbStatus().enabled ? `Postgres at ${dbStatus().host}` : 'No DATABASE_URL. Data is in the data folder.',
        uptime: null,
        memoryMb: null,
      },
      {
        id: 'channels',
        name: 'Channel workers',
        kind: 'channels',
        status: channelList(config).some((c) => c.connected) ? 'online' : 'idle',
        detail: `${channelList(config).filter((c) => c.connected).length} channels connected`,
        uptime: null,
        memoryMb: null,
      },
      {
        id: 'provider',
        name: 'AI provider',
        kind: 'provider',
        status: ai.defaultEntry ? 'online' : 'demo',
        detail: ai.defaultEntry
          ? `${ai.defaultProvider} • ${ai.defaultModel}`
          : 'No model configured. Add one in Settings > AI Providers.',
        uptime: null,
        memoryMb: null,
      },
    ],
    host: {
      platform: `${os.type()} ${os.release()}`,
      cpus: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
      freeMemMb: Math.round(os.freemem() / 1024 / 1024),
      dataDir: paths.data,
      dataWritable: dataDirWritable,
      workspace: paths.workspace,
    },
  });
}));

app.get('/api/demo-message', (req, res) => {
  res.json({ message: DEMO_MESSAGE });
});

// ---------- static UI ----------
const publicDir = path.join(process.cwd(), 'public');
app.use(express.static(publicDir, { extensions: ['html'] }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  if (!fs.existsSync(path.join(publicDir, 'index.html'))) {
    res.status(500).send('UI files missing.');
    return;
  }
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error(`[error] ${req.method} ${req.path}: ${err.message}`);
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.message || 'Server error' });
});

const server = http.createServer(app);

const wss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname !== '/gateway') {
    socket.destroy();
    return;
  }
  // The gateway is open: no token check.
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAuthed = true;
    wss.emit('connection', ws, req);
  });
});

wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello', message: 'GIDIX OpenClaw gateway ready', demoMode: false }));
  ws.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
      return;
    }
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', at: nowIso() }));
      return;
    }
    if (msg.type !== 'chat') {
      ws.send(JSON.stringify({ type: 'error', error: 'Unknown message type' }));
      return;
    }
    try {
      const result = await runAgent({
        text: String(msg.text || ''),
        sessionId: String(msg.sessionId || MAIN_SESSION),
        channel: 'websocket',
      });
      ws.send(JSON.stringify({
        type: 'reply',
        reply: result.reply,
        provider: result.provider,
        model: result.model,
        demo: Boolean(result.demo),
        trace: result.trace || [],
      }));
    } catch (err) {
      ws.send(JSON.stringify({ type: 'error', error: err.message }));
    }
  });
});

function checkStartupEnv() {
  const cfToken = process.env.CF_API_TOKEN || process.env.CLOUDFLARE_API_KEY || '';
  const cfAcct = process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const brevoKey = process.env.BREVO_API_KEY || process.env.BREVO_KEY || '';
  const senderEmail = process.env.MY_MAIN_EMAIL || process.env.BREVO_SENDER_EMAIL || '';

  if (!brevoKey) {
    console.error('[startup] MISSING ENV VAR: BREVO_API_KEY is not set. Transactional emails (welcome & password changed) will fail.');
  }
  if (!senderEmail) {
    console.error('[startup] MISSING ENV VAR: MY_MAIN_EMAIL (or BREVO_SENDER_EMAIL) is not set. Brevo sender address must be verified.');
  }
  if (!cfToken || !cfAcct) {
    console.warn('[startup] ENV NOTICE: CF_API_TOKEN / CLOUDFLARE_API_KEY or CF_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID missing. Cloudflare Workers AI disabled until set.');
  }
  if (!process.env.NVIDIA_API_KEY) {
    console.warn('[startup] ENV NOTICE: NVIDIA_API_KEY not set in env (can still be added per-provider in Settings > AI Providers).');
  }
}

async function bootstrap() {
  checkStartupEnv();
  await initDb();
  const config = await loadConfig();
  const ai = await getAiConfig();
  if (!dataDirWritable) {
    console.warn(`[WARN] Data folder ${paths.data} is not writable. Settings will not persist.`);
  }
  if (!ai.defaultEntry) {
    console.log('[AI] No model configured. Dashboard and tools still work. Add one in Settings > AI Providers.');
  } else {
    console.log(`[gateway] AI model: ${ai.defaultProvider}/${ai.defaultModel}`);
  }

  server.listen(PORT, HOST, () => {
    console.log(`[gateway] listening on http://${HOST}:${PORT}`);
    console.log(`[gateway] health: http://${HOST}:${PORT}/health`);
    console.log(`[gateway] data: ${paths.data}`);
  });

  startScheduler(runAgent);

  initMcp().catch((err) => console.error(`[mcp] init failed: ${err.message}`));

  // Keep-alive: Render free services sleep after 15 idle minutes.
  setInterval(() => {
    const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://127.0.0.1:${PORT}`;
    fetch(`${base.replace(/\/$/, '')}/health`, { signal: AbortSignal.timeout(10000) }).catch(() => {});
  }, 14 * 60 * 1000).unref();

  if (config.channels.whatsapp?.enabled) whatsapp.start().catch((err) => console.error(`[whatsapp] ${err.message}`));
  if (config.channels.telegram?.enabled && config.channels.telegram.token) {
    telegram.start(config.channels.telegram.token).catch((err) => console.error(`[telegram] ${err.message}`));
  }
  if (config.channels.discord?.enabled && config.channels.discord.token) {
    discord.start(config.channels.discord.token).catch((err) => console.error(`[discord] ${err.message}`));
  }
}

bootstrap().catch((err) => {
  console.error(`[fatal] ${err.message}`);
  process.exit(1);
});

async function shutdown(signal) {
  console.log(`[gateway] ${signal} received, shutting down.`);
  try {
    await whatsapp.stop(false);
    await telegram.stop();
    await discord.stop();
    await shutdownMcp();
    await closeDb();
  } catch {
    /* ignore */
  }
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (err) => {
  console.error(`[unhandled] ${err?.message || err}`);
});
