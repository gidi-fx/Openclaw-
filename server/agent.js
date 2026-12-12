import { getAiConfig, loadConfig, PROVIDER_META, PROVIDER_IDS } from './config.js';
import { callProvider, resolveTarget, splitModelSpec } from './providers.js';
import { MAIN_SESSION, getSession, saveSession } from './sessions.js';
import { listSkills, loadAgents, loadMemory, loadUsage, paths, saveUsage } from './store.js';
import { appendToolAudit, memoryForPrompt, NATIVE_TOOLS, runTool, toolTraceEntry } from './tools.js';
import { callMcpTool, isMcpTool, mcpTools } from './mcp.js';
import { estimateCost, nowIso, trimText } from './util.js';

export const DEMO_MESSAGE = '⚠️ No AI key set. Go to Settings > AI Providers to add Anthropic/OpenAI/Gemini/OpenRouter/Groq key to activate.';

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

export async function toolsForAgent(config) {
  const tools = [];
  if (config.tools?.shell !== false) tools.push(...NATIVE_TOOLS.filter((t) => t.name !== 'browser_open' || config.tools?.browser !== false));
  else tools.push(...NATIVE_TOOLS.filter((t) => !['shell', 'browser_open'].includes(t.name)));
  if (config.tools?.hexstrike !== false) tools.push(...mcpTools());
  return tools;
}

async function buildSystemPrompt(config, memory, skills) {
  const skillNames = skills
    .filter((skill) => skill.enabled !== false)
    .map((s) => `${s.id}${s.description ? ` (${s.description.slice(0, 80)})` : ''}`)
    .join(', ');
  return [
    `You are ${config.agentName || 'OpenClaw'}, a personal AI assistant that really does things.`,
    `You run inside a Gateway on ${process.env.PUBLIC_URL || 'Render'}. The date is ${new Date().toISOString().slice(0, 10)}.`,
    'You can use tools: shell, files in the data folder, HTTP fetch, long-term memory, a headless browser, cron jobs and security tools from HexStrike MCP.',
    'Use tools when the user asks for real work. Never invent tool results. When a tool fails, say what failed and try a safe alternative.',
    'Answer in the language of the user. Keep answers short unless the user asks for detail.',
    `Workspace: ${paths.workspace}. Data folder: ${paths.data}.`,
    memoryForPrompt(memory) ? `Long-term memory:\n${memoryForPrompt(memory)}` : '',
    skillNames ? `Available skills: ${skillNames}` : '',
    'Only run security tools on systems the user owns or is authorized to test.',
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

function modelLabel(provider, ai) {
  const model = ai.providers[provider].model;
  return model.startsWith(`${provider}/`) ? model : `${provider}/${model}`;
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
    const target = session.model ? splitModelSpec(session.model, ai.defaultProvider, ai) : null;
    const defaultModel = modelLabel(ai.defaultProvider, ai);
    return {
      reply: `Gateway: online\nDemo mode: ${ai.demoMode ? 'yes' : 'no'}\nDefault provider: ${ai.defaultProvider}\nSession model: ${target ? `${target.provider}/${target.model}` : defaultModel}\nMessages: ${session.messages.length}`,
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
      const rows = PROVIDER_IDS.map((id) => `${id}: ${ai.providers[id].model}${ai.providers[id].configured ? '' : ' (no key)'}`);
      return {
        reply: `Current: ${session.model || modelLabel(ai.defaultProvider, ai)}\n\n${rows.join('\n')}\n\nSwitch with: /model gpt-4o or /model anthropic/claude-sonnet-4-5`,
      };
    }
    if (arg === 'reset' || arg === 'default') {
      delete session.model;
      await saveSession(session);
      return { reply: `Model reset. Using ${modelLabel(ai.defaultProvider, ai)}.` };
    }
    const target = splitModelSpec(arg, ai.defaultProvider, ai);
    if (!target) return { reply: `Unknown model: ${arg}` };
    if (!ai.providers[target.provider]?.configured) {
      return { reply: `No key saved for ${PROVIDER_META[target.provider].label}. Go to Settings > AI Providers to add it.` };
    }
    session.model = `${target.provider}/${target.model}`;
    await saveSession(session);
    return { reply: `Model switched to ${target.provider}/${target.model}.` };
  }
  return { reply: `Unknown command ${cmd}. Try /help.` };
}

export async function runAgent({ text, sessionId = MAIN_SESSION, channel = 'webchat', agent = 'main' }) {
  const config = await loadConfig();
  const ai = await getAiConfig();
  const session = await getSession(sessionId, channel);

  return withSessionLock(sessionId, async () => {
    const fresh = await getSession(sessionId, channel);
    const command = await handleCommand(String(text || '').trim(), fresh, config, ai);
    if (command) {
      fresh.messages.push({ role: 'user', content: text, channel, at: nowIso() });
      fresh.messages.push({ role: 'assistant', content: command.reply, channel, at: nowIso() });
      await saveSession(fresh);
      return { reply: command.reply, provider: 'system', model: 'command', session: fresh, trace: [] };
    }

    if (ai.demoMode) {
      fresh.messages.push({ role: 'user', content: text, channel, at: nowIso() });
      fresh.messages.push({ role: 'assistant', content: DEMO_MESSAGE, channel, at: nowIso() });
      await saveSession(fresh);
      return { reply: DEMO_MESSAGE, provider: 'demo', model: 'demo', demo: true, session: fresh, trace: [] };
    }

    if (!fresh.model) {
      const agentData = await loadAgents();
      const agentConfig = agentData.agents.find((entry) => entry.id === agent);
      if (agentConfig?.model) fresh.model = agentConfig.model;
    }

    let target = null;
    if (fresh.model) {
      const split = splitModelSpec(fresh.model, ai.defaultProvider, ai);
      if (split && ai.providers[split.provider]?.configured) target = split;
    }
    if (!target) {
      const resolved = await resolveTarget();
      if (resolved.provider) target = { provider: resolved.provider, model: resolved.model };
    }
    if (!target) {
      fresh.messages.push({ role: 'user', content: text, channel, at: nowIso() });
      fresh.messages.push({ role: 'assistant', content: DEMO_MESSAGE, channel, at: nowIso() });
      await saveSession(fresh);
      return { reply: DEMO_MESSAGE, provider: 'demo', model: 'demo', demo: true, session: fresh, trace: [] };
    }

    const providerCfg = ai.providers[target.provider];
    const memory = await loadMemory();
    const skills = await listSkills();
    const system = await buildSystemPrompt(config, memory, skills);
    const tools = await toolsForAgent(config);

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
