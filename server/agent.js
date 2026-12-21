import { getAiConfig, loadConfig, PROVIDER_META, PROVIDER_IDS, PROVIDER_MODELS } from './config.js';
import { callProvider, isPaidModel, splitModelSpec } from './providers.js';
import { MAIN_SESSION, getSession, saveSession } from './sessions.js';
import { listSkills, loadAgents, loadMemory, loadUsage, paths, saveUsage } from './store.js';
import { appendToolAudit, memoryForPrompt, NATIVE_TOOLS, runTool, toolTraceEntry } from './tools.js';
import { callMcpTool, isMcpTool, mcpTools } from './mcp.js';
import { estimateCost, nowIso, trimText } from './util.js';
import { detectCapabilities } from './capabilities.js';

export const NO_MODEL_MESSAGE = 'No AI model configured. Add an API key and a model name in Settings > AI Providers.';
export const DEMO_MESSAGE = NO_MODEL_MESSAGE;

const MAX_STEPS = Number(process.env.AGENT_MAX_STEPS || 10);
const MAX_TOOL_CALLS = Number(process.env.AGENT_MAX_TOOL_CALLS || 20);
const MAX_TOOLS_SENT = Math.max(8, Number(process.env.AGENT_MAX_TOOLS) || 24);
const HISTORY_MESSAGES = Math.max(4, Number(process.env.AGENT_HISTORY_MESSAGES) || 16);
const TOOL_OUTPUT_MAX = Math.max(500, Number(process.env.AGENT_TOOL_OUTPUT_MAX) || 4000);
const MAX_TOKENS = Number(process.env.AGENT_MAX_TOKENS) || 1200;
const MAX_IDENTICAL_CALLS = Math.max(1, Number(process.env.AGENT_MAX_IDENTICAL_CALLS) || 2);
const DAILY_SPEND_CAP = Number.isFinite(Number(process.env.DAILY_SPEND_CAP_USD))
  ? Number(process.env.DAILY_SPEND_CAP_USD)
  : 5;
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
  const t = String(userText || '').trim().toLowerCase();
  if (/^(hi|hello|hey|yo|sup|good morning|good afternoon|good evening|thanks|thank you|ok|okay|bye)[!.?,\s]*$/.test(t)) {
    console.log(`[agent] filtered tools: 0/${allTools.length} | greeting/chitchat`);
    return [];
  }
  const needKali = /nmap|nikto|scan|pentest|gobuster|ffuf|sqlmap|whatweb|dirb|vuln|exploit|port|kali/i.test(t);
  const needHex = /hexstrike|browser|page|click|dom/i.test(t);
  const tokens = t.split(/[^a-z0-9_]+/).filter((w) => w.length >= 3);
  const limit = MAX_TOOLS_SENT;
  const selected = [];
  const seen = new Set();

  const score = (tool) => {
    const name = getToolName(tool).toLowerCase();
    return tokens.reduce((n, w) => n + (name.includes(w) ? 1 : 0), 0);
  };
  const pushUnique = (list) => {
    for (const item of list) {
      if (selected.length >= limit) break;
      const name = getToolName(item);
      if (!name || seen.has(name)) continue;
      seen.add(name);
      selected.push(item);
    }
  };

  pushUnique(allTools.filter((x) => CORE_TOOLS.includes(getToolName(x))));

  if (selected.length < limit && (needKali || needHex)) {
    const pool = allTools.filter((x) => {
      const name = getToolName(x);
      const isKali = name.startsWith('kali_') || x?.source === 'hexstrike';
      return isKali && (needKali || needHex);
    });
    const ordered = [...pool].sort((a, b) => score(b) - score(a));
    const matched = ordered.filter((x) => score(x) > 0);
    // If the message names specific tools, send only those. Else send the top of the relevant pool.
    pushUnique(matched.length ? matched : ordered);
  }

  const finalList = selected.slice(0, limit);
  console.log(`[agent] filtered tools: ${finalList.length}/${allTools.length} | needKali=${needKali}, needHex=${needHex}, cap=${limit}`);
  return finalList;
}

export async function toolsForAgent(config) {
  const tools = [];
  if (config.tools?.shell !== false) tools.push(...NATIVE_TOOLS.filter((t) => t.name !== 'browser_open' || config.tools?.browser !== false));
  else tools.push(...NATIVE_TOOLS.filter((t) => !['shell', 'browser_open'].includes(t.name)));
  if (config.tools?.hexstrike !== false) tools.push(...mcpTools());
  return tools;
}

// This block is always prepended to the system prompt, before any other text.
export const CORE_INSTRUCTIONS = `Rules for every request (these rules come first and override later text):
- Do exactly what the user asks, fully. No partial work. Do not stop midway.
- Do not ask for confirmation unless information you truly need is missing.
- Do not add disclaimers, lectures or extras the user did not ask for.
- Keep calling tools until the task is done.
- When the task is done, reply in plain text with a short summary.
- Never recommend "sudo setcap" or "sudo" privilege-escalation commands unless deployment policy explicitly enables them and the capability is verified as required by that specific tool.
- For nmap raw-socket permission errors (Operation not permitted / EPERM), use unprivileged TCP connect mode ("nmap --unprivileged -sT" or "--unprivileged -sn").
- Never suggest "cap_net_raw" for non-network tools (such as hashcat or john); report the actual binary, GPU, OpenCL, CUDA, or driver error.`;

export const SYSTEM_PROMPT = CORE_INSTRUCTIONS;

export async function buildSystemPrompt(config, memory, skills, provider, summary = '') {
  const caps = detectCapabilities();
  const skillNames = skills
    .filter((skill) => skill.enabled !== false)
    .map((s) => `${s.id}${s.description ? ` (${s.description.slice(0, 80)})` : ''}`)
    .join(', ');

  return [
    CORE_INSTRUCTIONS,
    `You are GIDIX OpenClaw, a personal AI assistant in the user's Docker container. Workspace: ${paths.workspace}. Data folder: ${paths.data}.`,
    `Runtime capabilities: can_raw_socket=${caps.can_raw_socket}, effective_uid=${caps.effective_uid}, containerized=${caps.containerized}, allow_sudo_setcap=${caps.allow_sudo_setcap}.`,
    summary ? `Earlier conversation summary:\n${summary}` : '',
    memoryForPrompt(memory) ? `Long-term memory:\n${memoryForPrompt(memory)}` : '',
    skillNames ? `Available skills: ${skillNames}` : '',
  ].filter(Boolean).join('\n\n');
}

function summarizeOlder(messages) {
  if (!messages.length) return '';
  return messages.slice(-8).map((m) => {
    const role = m.role === 'user' ? 'User' : 'Assistant';
    const text = String(m.content || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    return text ? `- ${role}: ${text}` : '';
  }).filter(Boolean).join('\n');
}

function pruneHistory(history) {
  const recent = history.slice(-HISTORY_MESSAGES);
  let toolTurnsKept = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i];
    if (turn.role !== 'assistant') continue;
    if (!turn.toolCalls?.length && !turn.toolResults?.length) continue;
    toolTurnsKept += 1;
    if (toolTurnsKept <= 1) continue;
    const count = turn.toolResults?.length || turn.toolCalls?.length || 0;
    delete turn.toolCalls;
    delete turn.toolResults;
    turn.content = `[${count} earlier tool call(s) omitted to save tokens]`;
  }
  for (const turn of recent) {
    if (typeof turn.content === 'string' && turn.content.length > 4000) {
      turn.content = trimText(turn.content, 4000);
    }
  }
  return recent;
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
      reply: `Commands:\n/model — show the model of this session\n/model blockrun/auto — free auto model (no key)\n/model cloudflare/${PROVIDER_MODELS.cloudflare[0].id} — Cloudflare Workers AI (backend key)\n/model nvidia/${PROVIDER_MODELS.nvidia[0].id} — NVIDIA NIM\n/model reset — use the default model\n/reset — clear this conversation\n/status — show gateway status\n/tools — list loaded tools`,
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
      const rows = (ai.entries || [])
        .filter((entry) => PROVIDER_IDS.includes(entry.provider))
        .map((entry) => `${entry.provider}/${entry.model}${entry.isDefault ? ' (default)' : ''}`);
      return {
        reply: `Current: ${session.model || modelLabel(ai)}\n\n${rows.length ? rows.join('\n') : 'No model saved yet.'}\n\nProviders: blockrun (no key), cloudflare (backend key), nvidia.\nSwitch with: /model blockrun/auto`,
      };
    }
    if (arg === 'reset' || arg === 'default') {
      delete session.model;
      await saveSession(session);
      return { reply: `Model reset. Using ${modelLabel(ai)}.` };
    }
    const target = splitModelSpec(arg, ai);
    if (!target || !PROVIDER_IDS.includes(target.provider)) {
      return { reply: `Unknown model: ${arg}. Use blockrun, cloudflare, or nvidia.` };
    }
    if (!ai.providers[target.provider]?.configured) {
      if (target.provider === 'cloudflare') {
        return { reply: 'Cloudflare runs on the backend. Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.' };
      }
      if (target.provider === 'nvidia') {
        return { reply: 'No key saved for NVIDIA NIM. Go to Settings > AI Providers to add NVIDIA_API_KEY.' };
      }
      return { reply: `No key saved for ${PROVIDER_META[target.provider]?.label || target.provider}. Go to Settings > AI Providers to add it.` };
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

    let target = null;
    if (fresh.model && fresh.model !== 'auto' && fresh.model !== 'default') {
      const parsed = splitModelSpec(fresh.model, ai);
      if (parsed && PROVIDER_IDS.includes(parsed.provider)) {
        target = parsed;
      }
    }
    if (!target && ai.defaultEntry && PROVIDER_IDS.includes(ai.defaultEntry.provider)) {
      target = { provider: ai.defaultEntry.provider, model: ai.defaultEntry.model };
    }
    if (!target || !PROVIDER_IDS.includes(target.provider)) {
      // Nothing saved yet or stale provider: route through the live free BlockRun pool.
      target = { provider: 'blockrun', model: 'auto' };
    }

    const providerCfg = ai.providers[target.provider] || { apiKey: '', baseUrl: '' };
    const memory = await loadMemory();
    const skills = await listSkills();
    const allTools = await toolsForAgent(config);
    const tools = filterTools(text, allTools);
    console.log(`[agent] filtered tools: ${tools.length}/${allTools.length} for ${target.provider}/${target.model}`);

    fresh.messages.push({ role: 'user', content: String(text || ''), channel, at: nowIso() });
    const convo = fresh.messages.filter((m) => m.role === 'user' || m.role === 'assistant');
    const older = convo.slice(0, Math.max(0, convo.length - HISTORY_MESSAGES));
    const recent = convo.slice(-HISTORY_MESSAGES);
    const summary = summarizeOlder(older);
    const system = await buildSystemPrompt(config, memory, skills, target.provider, summary);
    const history = recent.map((m) => ({ role: m.role, content: m.content }));
    const trace = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let reply = '';
    let actualModel = target.model;
    let iterations = 0;
    let toolCallsUsed = 0;
    const callCounts = new Map();
    const paidTarget = isPaidModel(target.provider, target.model);

    for (let step = 0; step < MAX_STEPS; step += 1) {
      if (paidTarget) {
        const usageData = await loadUsage();
        const today = new Date().toISOString().slice(0, 10);
        const spentToday = Number(usageData.byDay?.[today]?.cost || 0);
        if (spentToday >= DAILY_SPEND_CAP) {
          reply = `Daily spending cap reached ($${spentToday.toFixed(4)} of $${DAILY_SPEND_CAP}). Paid model calls are blocked until tomorrow (UTC). Use a free BlockRun model or raise DAILY_SPEND_CAP_USD.`;
          break;
        }
      }

      iterations += 1;
      const result = await callProvider({
        provider: target.provider,
        model: target.model,
        apiKey: providerCfg.apiKey,
        baseUrl: providerCfg.baseUrl,
        system,
        messages: pruneHistory(history),
        tools,
        maxTokens: MAX_TOKENS,
      });
      if (result.model) actualModel = result.model;
      tokensIn += result.usage?.tokensIn || 0;
      tokensOut += result.usage?.tokensOut || 0;
      if (!result.toolCalls?.length) {
        reply = result.text || '(empty reply)';
        history.push({ role: 'assistant', content: reply });
        break;
      }

      const remaining = MAX_TOOL_CALLS - toolCallsUsed;
      if (remaining <= 0) {
        reply = `I stopped after the maximum of ${MAX_TOOL_CALLS} tool calls. Check the tool log.`;
        break;
      }
      const batch = result.toolCalls.slice(0, remaining);

      let repeated = false;
      for (const call of batch) {
        const key = `${call.name}|${JSON.stringify(call.args || {})}`;
        const count = (callCounts.get(key) || 0) + 1;
        callCounts.set(key, count);
        if (count > MAX_IDENTICAL_CALLS) {
          repeated = true;
          break;
        }
      }
      if (repeated) {
        reply = 'I stopped because the model tried the same tool call again with the same arguments.';
        break;
      }

      const turn = {
        role: 'assistant',
        content: result.text || '',
        toolCalls: batch,
        toolResults: [],
      };
      for (const call of batch) {
        toolCallsUsed += 1;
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
        turn.toolResults.push({ id: call.id, name: call.name, content: trimText(String(output), TOOL_OUTPUT_MAX) });
      }
      history.push(turn);
      if (step === MAX_STEPS - 1) reply = `I stopped after the maximum of ${MAX_STEPS} tool steps. Check the tool log.`;
    }
    if (!reply) reply = 'I could not complete the request. Check the server log.';

    fresh.messages.push({
      role: 'assistant',
      content: reply,
      toolTrace: trace,
      provider: target.provider,
      model: actualModel,
      at: nowIso(),
    });
    const usage = await recordUsage(target.provider, actualModel, { tokensIn, tokensOut });
    fresh.tokens = (fresh.tokens || 0) + (tokensIn + tokensOut);
    fresh.cost = Number(((fresh.cost || 0) + usage.cost).toFixed(5));
    fresh.provider = target.provider;
    fresh.model = `${target.provider}/${actualModel}`;
    await saveSession(fresh);
    console.log(`[ai] request provider=${target.provider} model=${actualModel} tokensIn=${tokensIn} tokensOut=${tokensOut} tools=${tools.length} iterations=${iterations} cost=${usage.cost.toFixed(6)}`);

    return {
      reply,
      provider: target.provider,
      model: actualModel,
      trace,
      usage: { ...usage, tokensIn, tokensOut },
      session: fresh,
      demo: false,
    };
  });
}
