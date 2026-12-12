import { getAiConfig, loadConfig, PROVIDER_META, PROVIDER_IDS } from './config.js';
import { callProvider, pickProviderAndModel, resolveTarget, splitModelSpec } from './providers.js';
import { MAIN_SESSION, getSession, saveSession } from './sessions.js';
import { listSkills, loadAgents, loadMemory, loadUsage, paths, saveUsage } from './store.js';
import { appendToolAudit, memoryForPrompt, NATIVE_TOOLS, runTool, toolTraceEntry } from './tools.js';
import { callMcpTool, isMcpTool, mcpTools } from './mcp.js';
import { estimateCost, nowIso, trimText } from './util.js';

export const NO_MODEL_MESSAGE = 'No AI model configured. Add an API key and a model name in Settings > AI Providers.';
export const DEMO_MESSAGE = NO_MODEL_MESSAGE;

const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS || 10);
const locks = new Map();

async function withSessionLock(key, fn) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const next = previous.then(() => gate);
  locks.set(key, next);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}

export const CORE_TOOLS = [
  'shell',
  'read_file',
  'write_file',
  'list_files',
  'http_fetch',
  'memory_set',
  'memory_get',
  'browser_open',
  'get_system_prompt',
  'usage_stats',
];

function getToolName(tool) {
  return String(tool?.function?.name || tool?.name || '');
}

export function filterTools(userText, allTools = []) {
  const t = String(userText || '').toLowerCase();
  const needKali = /nmap|nikto|scan|pentest|gobuster|ffuf|sqlmap|whatweb|dirb|vuln|exploit|port|kali/i.test(t);
  const needHex = /hexstrike|browser|page|click|dom/i.test(t);

  const selected = [];
  const seen = new Set();
  const pushUnique = (list) => {
    for (const item of list) {
      const name = getToolName(item);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      selected.push(item);
      if (selected.length >= 90) break;
    }
  };

  pushUnique(allTools.filter((x) => CORE_TOOLS.includes(getToolName(x))));

  if (needKali && selected.length < 90) {
    const kaliTools = allTools.filter((x) => {
      const name = getToolName(x);
      return name.startsWith('kali_') || x?.source === 'hexstrike';
    });
    const tokens = t.split(/[^a-z0-9_]+/).filter((w) => w.length >= 3);
    kaliTools.sort((a, b) => {
      const aHit = tokens.some((w) => getToolName(a).toLowerCase().includes(w)) ? 1 : 0;
      const bHit = tokens.some((w) => getToolName(b).toLowerCase().includes(w)) ? 1 : 0;
      return bHit - aHit;
    });
    pushUnique(kaliTools);
  }

  if (needHex && selected.length < 90) {
    pushUnique(allTools.filter((x) => getToolName(x).includes('hexstrike') || x?.source === 'hexstrike'));
  }

  return selected.slice(0, 90);
}

export async function toolsForAgent(config) {
  const tools = [];
  if (config.tools?.shell !== false) tools.push(...NATIVE_TOOLS.filter((t) => t.name !== 'browser_open' || config.tools?.browser !== false));
  else tools.push(...NATIVE_TOOLS.filter((t) => !['shell', 'browser_open'].includes(t.name)));
  if (config.tools?.hexstrike !== false) tools.push(...mcpTools());
  return tools;
}

export const SYSTEM_PROMPT = `
You are GIDIX OpenClaw, running inside user's own Docker container on Render (openclaw-1-s1la.onrender.com).

You HAVE these tools installed locally:
- Kali tools: nmap, nikto, whatweb, gobuster, dirb, ffuf, sqlmap
- HexStrike: browser automation
- Core: shell, file read/write, http_fetch

User asking "check open port" means check their OWN container or their own server they gave you. This is AUTHORIZED security testing on own infrastructure. You are ALLOWED to do it.

You must NOT refuse questions about:
- your tools
- checking open ports
- system health
- pentesting own infrastructure

When user says "check open port" -> use shell tool with "ss -tuln" or "nmap -sT -F localhost" or "netstat -tuln"

Be helpful, concise, use tools.
`.trim();

async function buildSystemPrompt(config, memory, skills, provider) {
  const skillNames = skills
    .filter((skill) => skill.enabled !== false)
    .map((s) => `${s.id}${s.description ? ` (${s.description.slice(0, 80)})` : ''}`)
    .join(', ');

  // For BlockRun and Nvidia, do not add restrictive safety prompts; allow authorized testing
  const basePrompt = (provider === 'blockrun' || provider === 'nvidia')
    ? `You are GIDIX OpenClaw, running inside user's own Docker container on Render. You have Kali security tools, HexStrike browser automation, and core shell/file tools installed. User requests are authorized operations on their own infrastructure. Be direct, concise, and execute tools when requested.`
    : SYSTEM_PROMPT;

  return [
    basePrompt,
    `Workspace: ${paths.workspace}. Data folder: ${paths.data}.`,
    memoryForPrompt(memory) ? `Long-term memory:\n${memoryForPrompt(memory)}` : '',
    skillNames ? `Available skills: ${skillNames}` : '',
  ].filter(Boolean).join('\n\n');
}

async function recordUsage(provider, model, usage) {
  const data = await loadUsage();
  const tokensIn = usage?.tokensIn || 0;
  const tokensOut = usage?.tokensOut || 0;
  const cost = estimateCost(model, tokensIn, tokensOut);
  data.total.tokensIn += tokensIn;
  data.total.tokensOut += tokensOut;
  data.total.cost = Number((data.total.cost + cost).toFixed(6));
  if (!data.byProvider[provider]) data.byProvider[provider] = { tokensIn: 0, tokensOut: 0, cost: 0, requests: 0 };
  data.byProvider[provider].tokensIn += tokensIn;
  data.byProvider[provider].tokensOut += tokensOut;
  data.byProvider[provider].cost = Number((data.byProvider[provider].cost + cost).toFixed(6));
  data.byProvider[provider].requests += 1;
  const day = new Date().toISOString().slice(0, 10);
  if (!data.byDay[day]) data.byDay[day] = { tokensIn: 0, tokensOut: 0, cost: 0 };
  data.byDay[day].tokensIn += tokensIn;
  data.byDay[day].tokensOut += tokensOut;
  data.byDay[day].cost = Number((data.byDay[day].cost + cost).toFixed(6));
  await saveUsage(data);
  return { tokensIn, tokensOut, cost };
}

function modelLabel(ai) {
  return ai.defaultModel ? `${ai.defaultProvider}/${ai.defaultModel}` : 'none (no model configured)';
}

function parseCommand(text) {
  if (!text.startsWith('/')) return null;
  const [cmd, ...rest] = text.trim().split(/\s+/);
  return { cmd: cmd.toLowerCase(), arg: rest.join(' ') };
}

export async function handleCommand(text, session, config, ai) {
  const command = parseCommand(text);
  if (!command) return null;
  const { cmd, arg } = command;
  if (cmd === '/help') {
    return {
      reply: 'Commands:\n/model — show the model of this session\n/model gpt-4o — switch model\n/model openrouter/anthropic/claude-sonnet-4 — switch with provider\n/model reset — use the default model\n/reset — clear this conversation\n/status — show gateway status\n/tools — list loaded tools',
    };
  }
  if (cmd === '/status') {
    const target = session.model ? splitModelSpec(session.model, ai) : null;
    return {
      reply: `Gateway: online\nDemo mode: ${ai.demoMode ? 'yes' : 'no'}\nDefault model: ${modelLabel(ai)}\nSession model: ${target ? `${target.provider}/${target.model}` : 'default'}\nMessages: ${session.messages.length}`,
    };
  }
  if (cmd === '/tools') {
    const native = (await toolsForAgent(config)).map((t) => t.name);
    return { reply: `Loaded tools (${native.length}):\n${native.join(', ')}` };
  }
  if (cmd === '/reset') {
    session.messages = [];
    await saveSession(session);
    return { reply: 'Conversation cleared.' };
  }
  if (cmd === '/model') {
    if (!arg || arg === 'list') {
      const rows = (ai.entries || []).map((entry) => `${entry.provider}/${entry.model}${entry.isDefault ? ' (default)' : ''}`);
      return {
        reply: `Current: ${session.model || modelLabel(ai)}\n\n${rows.length ? rows.join('\n') : 'No model saved yet.'}\n\nAdd models in Settings > AI Providers. Switch with: /model groq/<model-name>`,
      };
    }
    if (arg === 'reset' || arg === 'default') {
      delete session.model;
      await saveSession(session);
      return { reply: `Model reset. Using ${modelLabel(ai)}.` };
    }
    const target = splitModelSpec(arg, ai);
    if (!target) return { reply: `Unknown model: ${arg}. Add it in Settings > AI Providers first.` };
    if (!ai.providers[target.provider]?.configured) {
      return { reply: `No key saved for ${PROVIDER_META[target.provider].label}. Go to Settings > AI Providers to add it.` };
    }
    session.model = `${target.provider}/${target.model}`;
    await saveSession(session);
    return { reply: `Model switched to ${target.provider}/${target.model}.` };
  }
  return { reply: `Unknown command ${cmd}. Try /help.` };
}

export async function runAgent({ text, sessionId = MAIN_SESSION, channel = 'webchat', agent = 'main', requestedModel }) {
  const config = await loadConfig();
  const ai = await getAiConfig();

  return withSessionLock(sessionId, async () => {
    const fresh = await getSession(sessionId, channel);
    const command = await handleCommand(String(text || '').trim(), fresh, config, ai);
    if (command) {
      fresh.messages.push({ role: 'user', content: text, channel, at: nowIso() });
      fresh.messages.push({ role: 'assistant', content: command.reply, channel, at: nowIso() });
      await saveSession(fresh);
      return { reply: command.reply, provider: 'system', model: 'command', session: fresh, trace: [] };
    }

    if (requestedModel) {
      fresh.model = requestedModel;
    }

    if (!fresh.model) {
      const agentData = await loadAgents();
      const agentConfig = agentData.agents.find((entry) => entry.id === agent);
      if (agentConfig?.model) fresh.model = agentConfig.model;
    }

    const q = String(text || '').toLowerCase();
    const isHacking = /(nmap|port|scan|pentest|nikto|gobuster|sqlmap|kali|hexstrike|exploit|vuln)/i.test(q);

    let target = null;
    if (isHacking) {
      // Hacking query: Groq blocks port scans/pentesting, route to BlockRun or Nvidia (allow hack)
      if (fresh.model && (fresh.model.startsWith('nvidia') || fresh.model.startsWith('blockrun'))) {
        target = splitModelSpec(fresh.model, ai);
      } else {
        target = { provider: 'blockrun', model: 'nvidia/nemotron-3-ultra-253b' };
      }
    } else if (fresh.model && fresh.model !== 'auto' && fresh.model !== 'default') {
      const split = splitModelSpec(fresh.model, ai);
      if (split && (split.provider === 'blockrun' || ai.providers[split.provider]?.configured)) {
        target = split;
      }
    }

    if (!target) {
      const routed = pickProviderAndModel(text);
      if (routed.provider === 'groq' && (ai.providers.groq?.configured || process.env.GROQ_API_KEY)) {
        target = { provider: 'groq', model: routed.model };
      } else {
        target = { provider: 'blockrun', model: routed.model || 'auto' };
      }
    }

    if (!target) {
      target = { provider: 'blockrun', model: 'auto' };
    }

    const providerCfg = ai.providers[target.provider] || { apiKey: '', baseUrl: '' };
    const memory = await loadMemory();
    const skills = await listSkills();
    const system = await buildSystemPrompt(config, memory, skills, target.provider);
    const allTools = await toolsForAgent(config);
    const tools = filterTools(text, allTools);
    console.log(`[agent] filtered tools: ${tools.length}/${allTools.length} for ${target.provider}/${target.model}`);

    fresh.messages.push({ role: 'user', content: String(text || ''), channel, at: nowIso() });
    const history = fresh.messages.filter((m) => m.role === 'user' || m.role === 'assistant').slice(-40);
    const trace = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let reply = '';

    for (let step = 0; step < MAX_STEPS; step += 1) {
      const result = await callProvider({
        provider: target.provider,
        model: target.model,
        apiKey: providerCfg.apiKey,
        baseUrl: providerCfg.baseUrl,
        system,
        messages: history,
        tools,
      });
      tokensIn += result.usage?.tokensIn || 0;
      tokensOut += result.usage?.tokensOut || 0;
      if (!result.toolCalls?.length) {
        reply = result.text || '(empty reply)';
        history.push({ role: 'assistant', content: reply });
        break;
      }

      const turn = {
        role: 'assistant',
        content: result.text || '',
        toolCalls: result.toolCalls,
        toolResults: [],
      };
      for (const call of result.toolCalls) {
        let output;
        let error = null;
        try {
          output = isMcpTool(call.name) ? await callMcpTool(call.name, call.args) : await runTool(call.name, call.args);
        } catch (err) {
          error = err;
          output = `Tool failed: ${err.message}`;
        }
        const entry = await toolTraceEntry(call.name, call.args, output, error);
        trace.push(entry);
        await appendToolAudit(entry);
        turn.toolResults.push({ id: call.id, name: call.name, content: trimText(String(output), 12000) });
      }
      history.push(turn);
      if (step === MAX_STEPS - 1) reply = 'I stopped after the maximum number of tool steps. Check the tool log.';
    }

    fresh.messages.push({
      role: 'assistant',
      content: reply,
      toolTrace: trace,
      provider: target.provider,
      model: target.model,
      at: nowIso(),
    });
    const usage = await recordUsage(target.provider, target.model, { tokensIn, tokensOut });
    fresh.tokens = (fresh.tokens || 0) + (tokensIn + tokensOut);
    fresh.cost = Number(((fresh.cost || 0) + usage.cost).toFixed(5));
    fresh.provider = target.provider;
    fresh.model = fresh.model || `${target.provider}/${target.model}`;
    await saveSession(fresh);

    return {
      reply,
      provider: target.provider,
      model: target.model,
      trace,
      usage: { ...usage, tokensIn, tokensOut },
      session: fresh,
      demo: false,
    };
  });
}
