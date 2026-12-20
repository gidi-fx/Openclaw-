const MAIN_SESSION = 'agent:main:main';
const state = {
  page: 'chat',
  cfg: null,
  overview: null,
  sessionId: MAIN_SESSION,
  messages: [],
  sending: false,
  settingsTab: 'providers',
  timers: [],
  skills: [],
  channels: null,
};

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function md(src) {
  const blocks = [];
  let s = esc(src || '').replace(/```(\w*)\n?([\s\S]*?)```/g, (m, lang, code) => {
    blocks.push(`<pre><code>${code.trim()}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
  const lines = s.split('\n');
  let out = '';
  let list = false;
  for (const line of lines) {
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) {
      if (!list) { out += '<ul>'; list = true; }
      out += `<li>${li[1]}</li>`;
      continue;
    }
    if (list) { out += '</ul>'; list = false; }
    if (!line.trim()) continue;
    out += `<p>${line}</p>`;
  }
  if (list) out += '</ul>';
  return out.replace(/\u0000(\d+)\u0000/g, (m, i) => blocks[Number(i)]);
}

function toast(message, isError = false) {
  const node = $('#toast');
  node.textContent = message;
  node.className = `toast show${isError ? ' error' : ''}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.className = 'toast'; }, 4200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.message || `Request failed (${res.status})`);
  return data;
}

function fmtUptime(sec) {
  const s = Number(sec) || 0;
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h < 24) return `${h}h ${m}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function fmtMoney(n) {
  return `$${(Number(n) || 0).toFixed(4)}`;
}

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString();
}

function ago(iso) {
  if (!iso) return '—';
  const diff = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

function statusBadge(status) {
  const map = { connected: 'green', online: 'green', ok: 'green', qr: 'yellow', connecting: 'yellow', reconnecting: 'yellow', demo: 'yellow', idle: 'yellow', error: 'red', offline: 'red', stopped: 'red', logged_out: 'red', not_installed: 'red' };
  const cls = map[status] || '';
  return `<span class="badge ${cls}"><span class="status-dot ${cls}"></span>${esc(status)}</span>`;
}

function stopTimers() {
  state.timers.forEach((id) => clearInterval(id));
  state.timers = [];
}

function addTimer(fn, ms) {
  state.timers.push(setInterval(fn, ms));
}

function showApp() {
  $('#app').classList.remove('hidden');
}

function setChrome() {
  const demo = state.overview?.demoMode ?? state.cfg?.demoMode ?? false;
  $('#banner').classList.toggle('hidden', !demo);
  document.body.classList.toggle('banner-open', demo);
  $('#demo-pill').classList.toggle('hidden', !demo);
  const snapshot = state.overview?.snapshot;
  const pill = $('#model-pill');
  if (snapshot && snapshot.provider !== 'none') {
    pill.textContent = `${snapshot.provider} · ${snapshot.model}`;
    pill.classList.remove('hidden');
  } else {
    pill.classList.add('hidden');
  }
  const side = $('#side-status');
  side.innerHTML = `<span class="status-dot ${demo ? 'yellow' : 'green'}"></span><span>${demo ? 'Demo mode' : 'Gateway online'}</span>`;
  const version = $('#side-version');
  if (version && state.overview?.gateway?.version) version.textContent = `v${state.overview.gateway.version}`;
}

const PAGE_TITLES = {
  chat: 'Chat',
  overview: 'Overview',
  channels: 'Channels',
  instances: 'Instances',
  sessions: 'Sessions',
  usage: 'Usage',
  cron: 'Cron Jobs',
  agents: 'Agents',
  skills: 'Skills',
  tools: 'Tools',
  memory: 'Memory',
  settings: 'Settings',
};

function setActiveNav(page) {
  $$('.nav a').forEach((a) => a.classList.toggle('active', a.dataset.page === page));
  const title = PAGE_TITLES[page] || 'OpenClaw';
  $('#page-title').textContent = title;
  document.title = `${title} · GIDIX OpenClaw`;
}

async function refreshOverview() {
  try {
    state.overview = await api('/api/overview');
    setChrome();
  } catch {
    /* auth handled */
  }
}

/* ============================== CHAT ============================== */
const USER_AVATAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>';
const BOT_AVATAR_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L4 6v6c0 5.5 3.4 10.3 8 12 4.6-1.7 8-6.5 8-12V6l-8-4z"/><path d="M9.5 12.5L11 14l3.5-4"/></svg>';

function messageHtml(msg) {
  const isUser = msg.role === 'user';
  const trace = msg.toolTrace?.length
    ? `<details class="trace"><summary>${msg.toolTrace.length} tool call${msg.toolTrace.length > 1 ? 's' : ''}</summary>${msg.toolTrace.map((t) => `<pre><b>${esc(t.name)}</b> ${esc(JSON.stringify(t.args))}\n${esc(t.output)}</pre>`).join('')}</details>`
    : '';
  const meta = !isUser && msg.provider ? `<div class="meta">${esc(msg.provider)} · ${esc(msg.model)}</div>` : '';
  return `<div class="msg ${isUser ? 'user' : 'assistant'}">
    <div class="avatar">${isUser ? USER_AVATAR_SVG : BOT_AVATAR_SVG}</div>
    <div class="bubble">${isUser ? `<p>${esc(msg.content)}</p>` : md(msg.content)}${trace}${meta}</div>
  </div>`;
}

function renderChatLog() {
  const log = $('#chat-log');
  if (!log) return;
  if (!state.messages.length) {
    log.innerHTML = `<div class="chat-welcome">
      <div class="chat-welcome-head">
        <h2>GIDIX OpenClaw Security &amp; AI Console</h2>
        <p>Run shell commands, inspect files, browse targets, and invoke HexStrike MCP security scanners. Choose a provider above or start with a quick action.</p>
      </div>
      <div class="prompt-grid">
        <button type="button" class="prompt-card" data-quick-prompt="Check open listening ports and running processes on this container.">
          <strong>Port &amp; Process Audit</strong>
          <span>Inspect active sockets and container services via shell tools.</span>
        </button>
        <button type="button" class="prompt-card" data-quick-prompt="Check the health of this gateway and show disk, memory, and HexStrike MCP status.">
          <strong>Gateway System Health</strong>
          <span>Check memory, disk usage, and HexStrike MCP connectivity.</span>
        </button>
        <button type="button" class="prompt-card" data-quick-prompt="/tools">
          <strong>List Loaded Tools</strong>
          <span>Show all native shell, Kali, and HexStrike MCP security tools.</span>
        </button>
      </div>
    </div>`;
    $$('[data-quick-prompt]', log).forEach((btn) => {
      btn.addEventListener('click', () => sendChat(btn.dataset.quickPrompt));
    });
  } else {
    log.innerHTML = state.messages.map(messageHtml).join('');
  }
  if (state.sending) {
    log.insertAdjacentHTML('beforeend', `<div class="msg assistant" id="typing"><div class="avatar">${BOT_AVATAR_SVG}</div><div class="bubble"><span class="typing"><i></i><i></i><i></i></span></div></div>`);
  }
  log.scrollTop = log.scrollHeight;
}

async function loadChat() {
  try {
    const [{ session }, sess, models] = await Promise.all([
      api(`/api/sessions/${encodeURIComponent(state.sessionId)}`),
      api('/api/sessions'),
      api('/api/models'),
    ]);
    state.messages = session.messages || [];
    state.sessions = sess.sessions;
    state.models = models;
    renderChatLog();
    const select = $('#session-select');
    if (select) {
      const items = sess.sessions.filter((s) => s.id.startsWith('agent:main'));
      if (!items.some((s) => s.id === MAIN_SESSION)) items.unshift({ id: MAIN_SESSION, title: 'Main session', messageCount: 0 });
      select.innerHTML = items.map((s) => `<option value="${esc(s.id)}" ${s.id === state.sessionId ? 'selected' : ''}>${esc(s.title || s.id)} (${s.messageCount || 0})</option>`).join('');
    }
    const providerSelect = $('#chat-provider-select');
    const modelSelect = $('#chat-model-select');
    if (providerSelect && modelSelect) {
      const fallbackPresets = {
        cloudflare: [
          { id: '@cf/ibm-granite/granite-4.0-h-micro', label: 'IBM Granite 4.0 H Micro' },
          { id: '@cf/meta/llama-3.2-1b-instruct', label: 'Llama 3.2 1B Instruct' },
          { id: '@cf/meta/llama-3.1-8b-instruct-fp8-fast', label: 'Llama 3.1 8B Instruct Fast' },
          { id: '@cf/meta/llama-3.2-11b-vision-instruct', label: 'Llama 3.2 11B Vision Instruct' },
          { id: '@cf/meta/llama-3.2-3b-instruct', label: 'Llama 3.2 3B Instruct' },
          { id: '@cf/qwen/qwen3-30b-a3b-fp8', label: 'Qwen 3 30B A3B FP8' },
          { id: '@cf/zai-org/glm-4.7-flash', label: 'Zai GLM 4.7 Flash' },
          { id: '@cf/google/gemma-4-26b-a4b-it', label: 'Google Gemma 4 26B' },
          { id: '@cf/openai/gpt-oss-20b', label: 'GPT OSS 20B' },
          { id: '@cf/meta/llama-4-scout-17b-16e-instruct', label: 'Llama 4 Scout 17B' },
          { id: '@cf/meta/llama-3.1-70b-instruct-fp8-fast', label: 'Llama 3.1 70B Fast' },
          { id: '@cf/meta/llama-3.3-70b-instruct-fp8-fast', label: 'Llama 3.3 70B Fast' },
          { id: '@cf/mistralai/mistral-small-3.1-24b-instruct', label: 'Mistral Small 3.1 24B' },
          { id: '@cf/qwen/qwen3.8-27b', label: 'Qwen 3.8 27B' },
          { id: '@cf/nvidia/nemotron-3-120b-a12b', label: 'Nvidia Nemotron 3 120B' },
          { id: '@cf/moonshotai/kimi-k2.5', label: 'Moonshot Kimi K2.5' },
        ],
        nvidia: [
          { id: 'nvidia/llama-3.1-nemotron-70b-instruct', label: 'Nemotron 70B Instruct' },
          { id: 'nvidia/llama-3.1-nemotron-ultra-253b', label: 'Nemotron Ultra 253B' },
          { id: 'nvidia/nemotron-3-nano-30b-a3b', label: 'Nemotron 3 Nano 30B' },
          { id: 'meta/llama-3.3-70b-instruct', label: 'Llama 3.3 70B Instruct' },
          { id: 'deepseek-ai/deepseek-r1', label: 'DeepSeek R1' },
        ],
        blockrun: [
          { id: 'auto', label: 'BlockRun Auto (Free No Key)' },
          { id: 'nvidia/nemotron-3-ultra-550b', label: 'Nemotron 3 Ultra 550B (Free)' },
          { id: 'nvidia/nemotron-3-super-120b', label: 'Nemotron 3.5 Super 120B (Free)' },
          { id: 'thinkingmachines/inkling-2-small', label: 'Inkling 2 Small (Free)' },
        ],
      };
      const presetMap = models.presets || fallbackPresets;
      const current = session.model || (models.defaultModel ? `${models.defaultProvider}/${models.defaultModel}` : 'blockrun/auto');
      const slashIdx = current.indexOf('/');
      let currProv = slashIdx > 0 ? current.slice(0, slashIdx) : 'blockrun';
      const currMod = slashIdx > 0 ? current.slice(slashIdx + 1) : current;
      if (!['blockrun', 'nvidia', 'cloudflare'].includes(currProv)) currProv = 'blockrun';

      providerSelect.value = currProv;

      const updateModelDropdown = (prov) => {
        let list = [];
        if (prov === 'blockrun') list = presetMap.blockrun || fallbackPresets.blockrun;
        else if (prov === 'nvidia') list = presetMap.nvidia || fallbackPresets.nvidia;
        else if (prov === 'cloudflare') list = presetMap.cloudflare || fallbackPresets.cloudflare;

        modelSelect.innerHTML = list.map((m) => {
          const val = `${prov}/${m.id}`;
          const isSelected = val === current || m.id === currMod || (prov === 'blockrun' && m.id === 'auto' && currMod === 'auto');
          return `<option value="${esc(val)}" ${isSelected ? 'selected' : ''}>${esc(m.label || m.id)}</option>`;
        }).join('');
      };

      updateModelDropdown(currProv);

      providerSelect.onchange = () => {
        updateModelDropdown(providerSelect.value);
        switchModel(modelSelect.value);
      };
      modelSelect.onchange = () => {
        switchModel(modelSelect.value);
      };
    }
  } catch (err) {
    const log = $('#chat-log');
    if (log) log.innerHTML = `<div class="empty">${esc(err.message)}</div>`;
  }
}

async function sendChat(text) {
  if (!text.trim() || state.sending) return;
  const disabled = false;
  state.sending = true;
  state.messages.push({ role: 'user', content: text });
  renderChatLog();
  const input = $('#chat-input');
  if (input) { input.value = ''; input.style.height = 'auto'; }
  try {
    const result = await api('/api/chat', { method: 'POST', body: { text, sessionId: state.sessionId } });
    state.messages.push({ role: 'assistant', content: result.reply, toolTrace: result.trace, provider: result.provider, model: result.model });
    if (result.demo) await refreshOverview();
  } catch (err) {
    state.messages.push({ role: 'assistant', content: `**Error:** ${err.message}` });
    toast(err.message, true);
  } finally {
    state.sending = false;
    renderChatLog();
    loadChat();
  }
  return disabled;
}

async function switchModel(value) {
  if (!value) return;
  try {
    const result = await api('/api/chat', { method: 'POST', body: { text: `/model ${value}`, sessionId: state.sessionId } });
    toast(result.reply.split('\n')[0]);
    await refreshOverview();
    await loadChat();
  } catch (err) {
    toast(err.message, true);
  }
}

function pageChat() {
  return `<div class="chat-shell">
    <div class="chat-toolbar">
      <select id="chat-provider-select" title="AI Provider">
        <option value="blockrun">BlockRun (Free Auto, No Key)</option>
        <option value="nvidia">NVIDIA NIM</option>
        <option value="cloudflare">Cloudflare Workers AI</option>
      </select>
      <select id="chat-model-select" style="max-width:290px" title="Model"></select>
      <select id="session-select" style="max-width:220px" title="Session"></select>
      <button id="new-session" class="btn small">+ New session</button>
    </div>
    <div id="chat-log" class="chat-log"></div>
    <div class="suggestions" id="suggestions">
      <button type="button" data-prompt="/status">Status</button>
      <button type="button" data-prompt="What tools can you use?">Capabilities</button>
      <button type="button" data-prompt="Check the health of this gateway and show disk and memory use.">System health</button>
    </div>
    <form class="composer" id="composer">
      <textarea id="chat-input" rows="1" placeholder="Message OpenClaw… (Enter to send, Shift+Enter for new line)"></textarea>
      <button class="btn primary" type="submit" id="send-btn">Send</button>
    </form>
  </div>`;
}

async function mountChat() {
  await refreshOverview();
  await loadChat();
  renderChatLog();

  $('#session-select')?.addEventListener('change', async (e) => {
    state.sessionId = e.target.value;
    await loadChat();
  });
  $('#new-session')?.addEventListener('click', async () => {
    try {
      const { session } = await api('/api/sessions', { method: 'POST', body: { title: 'New session' } });
      state.sessionId = session.id;
      state.messages = [];
      await loadChat();
      renderChatLog();
      toast('New session ready. Channel messages still use the main session.');
    } catch (err) {
      toast(err.message, true);
    }
  });
  const form = $('#composer');
  const input = $('#chat-input');
  form?.addEventListener('submit', (e) => {
    e.preventDefault();
    sendChat(input.value);
  });
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendChat(input.value);
    }
  });
  input?.addEventListener('input', () => {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  });
  $('#suggestions')?.addEventListener('click', (e) => {
    const button = e.target.closest('button[data-prompt]');
    if (button) sendChat(button.dataset.prompt);
  });
}

/* ============================== OVERVIEW ============================== */
const pageOverview = () => `<div id="overview-body"><div class="empty">Loading overview…</div></div>`;

async function mountOverview() {
  const body = $('#overview-body');
  try {
    await refreshOverview();
    const o = state.overview;
    const providers = await api('/api/config');
    const byDay = Object.entries((await api('/api/usage')).byDay || {}).slice(-7);
    const maxDay = Math.max(1, ...byDay.map(([, d]) => d.tokensIn + d.tokensOut));
    body.innerHTML = `
      ${o.hasModel === false ? `<div class="notice" style="margin-bottom:14px">No AI model configured. The dashboard, channels and tools run now. Add a provider and a model in <a href="#/settings">Settings &gt; AI Providers</a>.</div>` : ''}
      <div class="grid two">
        <div class="card">
          <h2>Gateway Access</h2>
          <div class="kv">
            <div><span>WebSocket URL</span><span class="mono wrap">${esc(o.gateway.wsUrl)}</span></div>
            <div><span>HTTP URL</span><span class="mono wrap">${esc(o.gateway.httpUrl)}</span></div>
            <div><span>Access</span><span>Open gateway (no token)</span></div>
            <div><span>Port</span><span class="mono">${o.gateway.port}</span></div>
            <div><span>Database</span><span>${o.db?.enabled ? `Postgres · ${esc(o.db.host)}` : 'Data folder'}</span></div>
          </div>
          <div class="row" style="margin-top:12px">
            <button class="btn small" id="copy-ws">Copy WS URL</button>
            <a class="btn small ghost" href="#/settings">Show settings</a>
          </div>
        </div>
        <div class="card">
          <h2>Snapshot</h2>
          <div class="kv">
            <div><span>Status</span><span>${statusBadge(o.snapshot.status)}</span></div>
            <div><span>Uptime</span><span>${fmtUptime(o.snapshot.uptime)}</span></div>
            <div><span>Tick</span><span class="mono">${esc(o.snapshot.tick.slice(11, 19))} UTC</span></div>
            <div><span>Channels</span><span>${esc(o.snapshot.channels)}</span></div>
            <div><span>Model</span><span class="mono wrap">${esc(o.snapshot.provider === 'none' ? 'none (demo)' : `${o.snapshot.provider}/${o.snapshot.model}`)}</span></div>
          </div>
        </div>
      </div>
      <div class="grid four" style="margin-top:14px">
        <div class="card"><h2>Cost</h2><div class="metric">${fmtMoney(o.cost.cost)}</div><div class="muted small">${(o.cost.tokensIn + o.cost.tokensOut).toLocaleString()} tokens</div></div>
        <div class="card"><h2>Sessions</h2><div class="metric">${o.sessions.count}</div><div class="muted small">${o.sessions.messages} messages</div></div>
        <div class="card"><h2>Skills</h2><div class="metric">${o.skills.enabled ?? o.skills.count}</div><div class="muted small">${o.skills.count} installed · ${o.skills.enabled} on</div></div>
        <div class="card"><h2>Tools</h2><div class="metric">${o.tools.count}</div><div class="muted small">${o.tools.hexstrike} HexStrike · ${o.tools.kali || 0} Kali</div></div>
      </div>
      <div class="grid two" style="margin-top:14px">
        <div class="card">
          <h2>Providers</h2>
          <div class="status-list">
            ${providers.providers.map((p) => {
              const badge = p.id === 'blockrun'
                ? '<span class="badge green">FREE NO KEY</span>'
                : p.id === 'cloudflare'
                  ? (p.configured ? '<span class="badge green">BACKEND KEY</span>' : '<span class="badge yellow">env missing</span>')
                  : (p.configured ? '<span class="badge green">key ready</span>' : '<span class="badge">no key</span>');
              const subtitle = p.id === 'blockrun'
                ? (p.model || 'auto')
                : p.id === 'cloudflare'
                  ? (p.model || '@cf/meta/llama-3.3-70b-instruct-fp8-fast')
                  : `${p.model || 'no model added'}${p.source === 'env' ? ' · env key' : ''}`;
              return `<div class="row between">
              <div><b>${esc(p.label)}</b><div class="muted small">${esc(subtitle)}</div></div>
              ${badge}
            </div>`;
            }).join('')}
          </div>
          <a class="btn small" href="#/settings" style="margin-top:12px">Manage providers</a>
        </div>
        <div class="card">
          <h2>Usage · last 7 days</h2>
          ${byDay.length ? byDay.map(([day, d]) => `<div style="margin-bottom:10px">
            <div class="row between small"><span class="muted">${esc(day)}</span><span class="muted">${((d.tokensIn + d.tokensOut) / 1000).toFixed(1)}k tokens</span></div>
            <div class="bar" style="margin-top:4px"><i style="width:${Math.max(2, Math.round(((d.tokensIn + d.tokensOut) / maxDay) * 100))}%"></i></div>
          </div>`).join('') : '<p class="muted small">No usage yet. Send a message in Chat.</p>'}
        </div>
      </div>`;
    $('#copy-ws')?.addEventListener('click', () => {
      navigator.clipboard.writeText(o.gateway.wsUrl).then(() => toast('WebSocket URL copied.'));
    });
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== CHANNELS ============================== */
const pageChannels = () => `<div id="channels-body"><div class="empty">Loading channels…</div></div>`;

function channelCard(ch, cfgChannel) {
  let actions = '';
  let extra = '';
  if (ch.id === 'whatsapp') {
    actions = `<div class="row">
      <button class="btn small primary" data-wa="connect">${ch.connected ? 'Restart' : 'Connect WhatsApp'}</button>
      <button class="btn small danger" data-wa="logout">Log out</button>
    </div>`;
    extra = `<div style="margin-top:12px" data-wa-qr>${ch.qr ? `<img class="qr" alt="WhatsApp QR code" src="${ch.qr}" />` : `<div class="qr-empty">${ch.connected ? 'Connected. No QR needed.' : 'QR code appears here after you click Connect.'}</div>`}</div>`;
  }
  if (ch.id === 'telegram') {
    actions = `<div class="field" style="margin-bottom:8px"><label>Bot token</label><input type="password" data-token="telegram" placeholder="${esc(cfgChannel.telegramTokenMasked || '123456:ABC-DEF…')}" /></div>
      <div class="row"><button class="btn small primary" data-save="telegram">Save &amp; connect</button><button class="btn small danger" data-off="telegram">Disconnect</button><button class="btn small danger" data-remove="telegram">Remove bot</button></div>`;
  }
  if (ch.id === 'discord') {
    actions = `<div class="field" style="margin-bottom:8px"><label>Bot token</label><input type="password" data-token="discord" placeholder="${esc(cfgChannel.discordTokenMasked || 'Bot token from discord.com/developers')}" /></div>
      <div class="row"><button class="btn small primary" data-save="discord">Save &amp; connect</button><button class="btn small danger" data-off="discord">Disconnect</button><button class="btn small danger" data-remove="discord">Remove bot</button></div>
      <p class="muted small" style="margin-top:8px">Enable the Message Content intent. In servers, mention the bot.</p>`;
  }
  if (ch.id === 'slack') {
    actions = `<div class="inline-fields"><div class="field"><label>Bot token</label><input type="password" data-token="slack-bot" placeholder="${esc(cfgChannel.slackBotTokenMasked || 'xoxb-…')}" /></div>
      <div class="field"><label>Signing secret</label><input type="password" data-token="slack-secret" placeholder="Signing secret" /></div></div>
      <div class="row"><button class="btn small primary" data-save="slack">Save</button><button class="btn small" data-slack-test>Test auth</button><button class="btn small danger" data-off="slack">Disconnect</button><button class="btn small danger" data-remove="slack">Remove bot</button></div>
      <p class="muted small" style="margin-top:8px">Events URL: <code>${esc(location.origin)}/api/channels/slack/events</code><br/>Slash command URL: <code>${esc(location.origin)}/api/channels/slack/command</code></p>`;
  }
  if (ch.id === 'webchat') {
    actions = `<a class="btn small" href="#/chat">Open chat</a>`;
  }
  return `<div class="card">
    <div class="row between" style="margin-bottom:8px">
      <div class="row"><span class="channel-icon">${({ whatsapp: '🟢', telegram: '✈️', discord: '🎮', slack: '💼', webchat: '💬' })[ch.id] || '💬'}</span>
        <div><h3 style="font-size:15px">${esc(ch.label)}</h3><div class="muted small">${esc(ch.detail || '')}${ch.me ? ` · ${esc(ch.me)}` : ''}</div></div>
      </div>
      <div data-channel-badge="${ch.id}">${statusBadge(ch.status)}</div>
    </div>
    ${extra}
    ${actions}
  </div>`;
}

async function mountChannels() {
  const body = $('#channels-body');
  const load = async (rerender = false) => {
    try {
      const [data] = await Promise.all([api('/api/channels'), api('/api/config')]);
      state.channels = data;
      if (rerender) {
        body.innerHTML = `<div class="grid">${data.channels.map((ch) => channelCard(ch, data)).join('')}</div>`;
        bind();
      } else {
        data.channels.forEach((ch) => {
          const badge = $(`[data-channel-badge="${ch.id}"]`);
          if (badge) badge.innerHTML = statusBadge(ch.status);
          if (ch.id === 'whatsapp') {
            const qrBox = $('[data-wa-qr]');
            if (qrBox) {
              qrBox.innerHTML = ch.qr
                ? `<img class="qr" alt="WhatsApp QR code" src="${ch.qr}" />`
                : `<div class="qr-empty">${ch.connected ? 'Connected. No QR needed.' : esc(ch.detail || 'QR code appears here after you click Connect.')}</div>`;
            }
          }
        });
      }
    } catch (err) {
      body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
    }
  };

  const bind = () => {
    $('[data-wa="connect"]')?.addEventListener('click', async (e) => {
      e.target.disabled = true;
      try {
        await api('/api/channels/whatsapp/connect', { method: 'POST' });
        toast('WhatsApp starting. The QR code will appear in a moment.');
        await load(true);
      } catch (err) {
        toast(err.message, true);
        e.target.disabled = false;
      }
    });
    $('[data-wa="logout"]')?.addEventListener('click', async () => {
      try {
        await api('/api/channels/whatsapp/logout', { method: 'POST' });
        toast('WhatsApp logged out.');
        await load(true);
      } catch (err) {
        toast(err.message, true);
      }
    });
    $$('[data-save]').forEach((button) => button.addEventListener('click', async () => {
      const id = button.dataset.save;
      const payload = { enabled: true };
      if (id === 'telegram') payload.token = $('[data-token="telegram"]')?.value || '';
      if (id === 'discord') payload.token = $('[data-token="discord"]')?.value || '';
      if (id === 'slack') {
        payload.botToken = $('[data-token="slack-bot"]')?.value || '';
        payload.signingSecret = $('[data-token="slack-secret"]')?.value || '';
      }
      try {
        await api(`/api/channels/${id}`, { method: 'POST', body: payload });
        toast(`${id} saved.`);
        await load(true);
      } catch (err) {
        toast(err.message, true);
      }
    }));
    $$('[data-off]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await api(`/api/channels/${button.dataset.off}`, { method: 'POST', body: { enabled: false } });
        toast('Channel stopped.');
        await load(true);
      } catch (err) {
        toast(err.message, true);
      }
    }));
    $('[data-slack-test]')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/channels/slack/test', { method: 'POST' });
        toast(res.message, !res.ok);
      } catch (err) {
        toast(err.message, true);
      }
    });
    $$('[data-remove]').forEach((button) => button.addEventListener('click', async () => {
      const id = button.dataset.remove;
      try {
        await api(`/api/channels/${id}`, {
          method: 'POST',
          body: { enabled: false, token: '__clear__', botToken: '__clear__', signingSecret: '__clear__' },
        });
        toast(`${id} bot removed.`);
        await load(true);
      } catch (err) {
        toast(err.message, true);
      }
    }));
  };

  await load(true);
  addTimer(() => load(false), 5000);
}

/* ============================== INSTANCES ============================== */
const pageInstances = () => `<div id="instances-body"><div class="empty">Loading instances…</div></div>`;

async function mountInstances() {
  const body = $('#instances-body');
  try {
    const data = await api('/api/instances');
    body.innerHTML = `<div class="grid">
      ${data.instances.map((inst) => `<div class="card">
        <div class="row between"><h3>${esc(inst.name)}</h3>${statusBadge(inst.status)}</div>
        <p class="muted small" style="margin:6px 0 0">${esc(inst.detail)}</p>
        ${inst.uptime ? `<p class="muted small" style="margin:4px 0 0">Uptime ${fmtUptime(inst.uptime)} · ${inst.memoryMb} MB RSS</p>` : ''}
      </div>`).join('')}
    </div>
    <div class="card" style="margin-top:14px">
      <h2>Host</h2>
      <div class="kv">
        <div><span>Platform</span><span>${esc(data.host.platform)}</span></div>
        <div><span>CPUs</span><span>${data.host.cpus}</span></div>
        <div><span>Memory</span><span>${data.host.freeMemMb} MB free of ${data.host.totalMemMb} MB</span></div>
        <div><span>Data folder</span><span class="mono wrap">${esc(data.host.dataDir)} ${data.host.dataWritable ? '' : '(read-only)'}</span></div>
        <div><span>Workspace</span><span class="mono wrap">${esc(data.host.workspace)}</span></div>
      </div>
      ${data.host.dataWritable ? '' : '<div class="notice" style="margin-top:12px">The data folder is not writable. On Render free tier, add a disk (Starter plan) and set OPENCLAW_DATA_DIR=/data to keep settings after restart.</div>'}
    </div>`;
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== SESSIONS ============================== */
const pageSessions = () => `<div id="sessions-body"><div class="empty">Loading sessions…</div></div>`;

async function mountSessions() {
  const body = $('#sessions-body');
  const load = async () => {
    const { sessions } = await api('/api/sessions');
    body.innerHTML = `<div class="card">
      <div class="row between" style="margin-bottom:10px">
        <h2 style="margin:0">All sessions</h2>
        <button class="btn small" id="new-session-page">+ New session</button>
      </div>
      ${sessions.length ? `<div style="overflow-x:auto"><table>
        <thead><tr><th>Session</th><th>Channel</th><th>Messages</th><th>Model</th><th>Updated</th><th></th></tr></thead>
        <tbody>${sessions.map((s) => `<tr>
          <td><b>${esc(s.title || s.id)}</b><div class="muted small mono">${esc(s.id)}</div></td>
          <td>${esc(s.channel)}</td>
          <td>${s.messageCount}</td>
          <td class="mono small">${esc(s.model || '—')}</td>
          <td class="muted small">${ago(s.updatedAt)}</td>
          <td><div class="row" style="gap:6px;flex-wrap:nowrap"><button class="btn small" data-open="${esc(s.id)}">Open</button><button class="btn small danger" data-del="${esc(s.id)}">${s.id === MAIN_SESSION ? 'Clear' : 'Delete'}</button></div></td>
        </tr>`).join('')}</tbody>
      </table></div>` : '<p class="muted">No sessions yet.</p>'}
    </div>`;
    $('#new-session-page')?.addEventListener('click', async () => {
      const { session } = await api('/api/sessions', { method: 'POST', body: { title: 'New session' } });
      state.sessionId = session.id;
      await load();
      toast('Session created.');
    });
    $$('[data-open]').forEach((button) => button.addEventListener('click', () => {
      state.sessionId = button.dataset.open;
      location.hash = '#/chat';
    }));
    $$('[data-del]').forEach((button) => button.addEventListener('click', async () => {
      try {
        await api(`/api/sessions/${encodeURIComponent(button.dataset.del)}`, { method: 'DELETE' });
        toast('Session cleared.');
        await load();
      } catch (err) {
        toast(err.message, true);
      }
    }));
  };
  try {
    await load();
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== USAGE ============================== */
const pageUsage = () => `<div id="usage-body"><div class="empty">Loading usage…</div></div>`;

async function mountUsage() {
  const body = $('#usage-body');
  try {
    const data = await api('/api/usage');
    const providers = Object.entries(data.byProvider || {});
    const days = Object.entries(data.byDay || {}).slice(-14);
    const maxDay = Math.max(1, ...days.map(([, d]) => d.tokensIn + d.tokensOut));
    body.innerHTML = `
      <div class="grid three">
        <div class="card"><h2>Total tokens</h2><div class="metric">${(data.total.tokensIn + data.total.tokensOut).toLocaleString()}</div><div class="muted small">${data.total.tokensIn.toLocaleString()} in · ${data.total.tokensOut.toLocaleString()} out</div></div>
        <div class="card"><h2>Estimated cost</h2><div class="metric">${fmtMoney(data.total.cost)}</div><div class="muted small">Estimates for common models</div></div>
        <div class="card"><h2>Activity</h2><div class="metric">${data.messages}</div><div class="muted small">messages in ${data.sessions} sessions</div></div>
      </div>
      <div class="card" style="margin-top:14px">
        <h2>By provider</h2>
        ${providers.length ? `<div style="overflow-x:auto"><table><thead><tr><th>Provider</th><th>Requests</th><th>Tokens in</th><th>Tokens out</th><th>Cost</th></tr></thead><tbody>
          ${providers.map(([name, p]) => `<tr><td>${esc(name)}</td><td>${p.requests}</td><td>${p.tokensIn.toLocaleString()}</td><td>${p.tokensOut.toLocaleString()}</td><td>${fmtMoney(p.cost)}</td></tr>`).join('')}
        </tbody></table></div>` : '<p class="muted small">No requests yet.</p>'}
      </div>
      <div class="card" style="margin-top:14px">
        <h2>Daily tokens</h2>
        ${days.length ? days.map(([day, d]) => `<div style="margin-bottom:10px">
          <div class="row between small"><span class="muted">${esc(day)}</span><span class="muted">${(d.tokensIn + d.tokensOut).toLocaleString()} tokens · ${fmtMoney(d.cost)}</span></div>
          <div class="bar" style="margin-top:4px"><i style="width:${Math.max(2, Math.round(((d.tokensIn + d.tokensOut) / maxDay) * 100))}%"></i></div>
        </div>`).join('') : '<p class="muted small">No usage yet.</p>'}
      </div>`;
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== CRON ============================== */
const pageCron = () => `<div class="grid two">
    <div class="card">
      <h2>New cron job</h2>
      <form id="cron-form">
        <div class="field"><label>Name</label><input name="name" placeholder="Morning briefing" /></div>
        <div class="field"><label>Schedule (UTC, 5-field cron)</label><input name="schedule" placeholder="0 8 * * *" required /><p class="muted small" style="margin:4px 0 0">Examples: <code>*/30 * * * *</code>, <code>0 8 * * 1-5</code></p></div>
        <div class="field"><label>Prompt</label><textarea name="prompt" rows="3" placeholder="Summarize my unread messages and the weather." required></textarea></div>
        <button class="btn primary" type="submit">Create job</button>
      </form>
    </div>
    <div class="card">
      <h2>Jobs</h2>
      <div id="cron-list" class="list"><p class="muted small">Loading…</p></div>
    </div>
  </div>`;

async function mountCron() {
  const list = $('#cron-list');
  const load = async () => {
    try {
      const { jobs } = await api('/api/cron');
      list.innerHTML = jobs.length ? jobs.map((job) => `<div class="list-item">
        <div class="row between"><b>${esc(job.name)}</b><span class="badge ${job.enabled ? 'green' : ''}">${job.enabled ? 'on' : 'paused'}</span></div>
        <p class="mono small">${esc(job.schedule)} UTC${job.nextRun ? ` · next ${fmtTime(job.nextRun)}` : ''}</p>
        <p style="margin:6px 0">${esc(job.prompt.slice(0, 160))}</p>
        ${job.lastRun ? `<p class="muted small">Last run ${fmtTime(job.lastRun)}</p><p class="muted small wrap">${esc(job.lastResult.slice(0, 220))}</p>` : ''}
        <div class="row" style="margin-top:8px">
          <button class="btn small" data-run="${job.id}">Run now</button>
          <button class="btn small" data-toggle="${job.id}" data-enabled="${job.enabled}">${job.enabled ? 'Pause' : 'Resume'}</button>
          <button class="btn small danger" data-del="${job.id}">Delete</button>
        </div>
      </div>`).join('') : '<p class="muted small">No jobs yet.</p>';

      $$('[data-run]').forEach((b) => b.addEventListener('click', async () => {
        b.disabled = true;
        b.textContent = 'Running…';
        try {
          const res = await api(`/api/cron/${b.dataset.run}/run`, { method: 'POST' });
          toast(res.reply.slice(0, 140));
        } catch (err) {
          toast(err.message, true);
        }
        await load();
      }));
      $$('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
        await api(`/api/cron/${b.dataset.toggle}`, { method: 'PATCH', body: { enabled: b.dataset.enabled !== 'true' } });
        await load();
      }));
      $$('[data-del]').forEach((b) => b.addEventListener('click', async () => {
        await api(`/api/cron/${b.dataset.del}`, { method: 'DELETE' });
        toast('Job deleted.');
        await load();
      }));
    } catch (err) {
      list.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
    }
  };

  $('#cron-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      await api('/api/cron', { method: 'POST', body: { name: form.name.value, schedule: form.schedule.value, prompt: form.prompt.value } });
      form.reset();
      toast('Job created.');
      await load();
    } catch (err) {
      toast(err.message, true);
    }
  });
  await load();
}

/* ============================== MEMORY ============================== */
const pageMemory = () => `<div class="grid two">
    <div class="card">
      <h2>Add memory</h2>
      <form id="memory-form">
        <div class="field"><label>Key</label><input name="key" placeholder="user_preference" required /></div>
        <div class="field"><label>Value</label><textarea name="value" rows="3" placeholder="Prefers concise technical answers" required></textarea></div>
        <button class="btn primary" type="submit">Save memory</button>
      </form>
    </div>
    <div class="card">
      <h2>Long-term memory</h2>
      <div id="memory-list" class="list"><p class="muted small">Loading…</p></div>
    </div>
  </div>`;

async function mountMemory() {
  const list = $('#memory-list');
  const load = async () => {
    try {
      const data = await api('/api/memory');
      const entries = Object.entries(data.entries || {});
      list.innerHTML = entries.length ? entries.map(([k, v]) => `<div class="list-item">
        <div class="row between"><b class="mono">${esc(k)}</b><button class="btn small danger" data-del-memory="${esc(k)}">Delete</button></div>
        <p style="margin:6px 0">${esc(v.value)}</p>
        <p class="muted small">Updated ${fmtTime(v.updatedAt)}</p>
      </div>`).join('') : '<p class="muted small">No memory entries saved yet.</p>';

      $$('[data-del-memory]').forEach((b) => b.addEventListener('click', async () => {
        await api(`/api/memory/${encodeURIComponent(b.dataset.delMemory)}`, { method: 'DELETE' });
        toast('Memory deleted.');
        await load();
      }));
    } catch (err) {
      list.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
    }
  };

  $('#memory-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    try {
      await api('/api/memory', { method: 'POST', body: { key: form.key.value, value: form.value.value } });
      form.reset();
      toast('Memory saved.');
      await load();
    } catch (err) {
      toast(err.message, true);
    }
  });
  await load();
}

/* ============================== AGENTS ============================== */
const pageAgents = () => `<div id="agents-body"><div class="empty">Loading agents…</div></div>`;

async function mountAgents() {
  const body = $('#agents-body');
  const load = async () => {
    const { agents } = await api('/api/agents');
    body.innerHTML = `<div class="grid">${agents.map((agent) => `<div class="card">
      <div class="row between"><h3>${esc(agent.name)}</h3><span class="badge">${esc(agent.session)}</span></div>
      <p class="muted small" style="margin:6px 0 12px">${esc(agent.description)}</p>
      <div class="kv"><div><span>Model</span><span class="mono wrap">${esc(agent.effectiveModel)}</span></div></div>
      <div class="field" style="margin-top:12px"><label>Override model for this agent</label><input data-model="${agent.id}" value="${esc(agent.model)}" placeholder="blockrun/auto or nvidia/llama-3.1-nemotron-70b-instruct" /></div>
      <button class="btn small primary" data-save-agent="${agent.id}">Save</button>
    </div>`).join('')}</div>`;
    $$('[data-save-agent]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await api(`/api/agents/${b.dataset.saveAgent}`, { method: 'PATCH', body: { model: $(`[data-model="${b.dataset.saveAgent}"]`).value } });
        toast('Agent saved.');
        await load();
      } catch (err) {
        toast(err.message, true);
      }
    }));
  };
  try {
    await load();
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== SKILLS ============================== */
const pageSkills = () => `<div class="stack">
    <div class="card">
      <h2>Install a skill</h2>
      <p class="muted small" style="margin:0 0 10px">Paste a GitHub URL of a skill or skills repo, or type the name of a bundled skill to turn it on.</p>
      <form id="skill-install-form" class="row">
        <input id="skill-source" placeholder="https://github.com/owner/repo or skill name" style="flex:1;min-width:220px" />
        <button class="btn primary" type="submit">Install skill</button>
      </form>
    </div>
    <div class="card">
      <div class="row between" style="margin-bottom:12px">
        <h2 style="margin:0">Skills <span id="skill-count" class="muted"></span></h2>
        <input id="skill-search" placeholder="Filter skills…" style="max-width:240px" />
      </div>
      <div id="skills-list" class="grid two"><p class="muted small">Loading…</p></div>
    </div>
  </div>`;

async function mountSkills() {
  const list = $('#skills-list');
  let skills = [];
  const render = (items) => {
    list.innerHTML = items.length ? items.map((s) => `<div class="list-item">
      <div class="row between" style="margin-bottom:4px">
        <div class="row" style="gap:8px"><span class="dot ${s.enabled ? 'green' : 'red'}"></span><h3 style="margin:0">${esc(s.name)}</h3></div>
        <div class="row" style="gap:6px">
          <button class="btn small" data-skill-toggle="${esc(s.id)}" data-enabled="${s.enabled}">${s.enabled ? 'Disable' : 'Enable'}</button>
          <button class="btn small danger" data-skill-remove="${esc(s.id)}">${s.installed ? 'Uninstall' : 'Remove'}</button>
        </div>
      </div>
      <p>${esc(s.description || 'No description')}</p>
      <p class="muted small">${s.installed ? 'Installed in /data/skills' : 'Bundled with the image'}</p>
    </div>`).join('') : '<p class="muted small">No skills found. The Docker image copies the OpenClaw skills folder.</p>';
  };

  const load = async () => {
    const data = await api('/api/skills');
    skills = data.skills;
    state.skills = data.skills;
    $('#skill-count').textContent = `(${data.enabled}/${data.count} on)`;
    render(skills);
  };

  const bind = () => {
    $$('[data-skill-toggle]').forEach((button) => button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        await api(`/api/skills/${encodeURIComponent(button.dataset.skillToggle)}`, {
          method: 'PATCH',
          body: { enabled: button.dataset.enabled !== 'true' },
        });
        await load();
        bind();
        toast('Skill updated.');
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }));
    $$('[data-skill-remove]').forEach((button) => button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const res = await api(`/api/skills/${encodeURIComponent(button.dataset.skillRemove)}`, { method: 'DELETE' });
        toast(res.message || 'Skill removed.');
        await load();
        bind();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }));
    $('#skill-search')?.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      render(skills.filter((s) => `${s.name} ${s.description}`.toLowerCase().includes(q)));
      bind();
    });
  };

  try {
    await load();
    bind();
    $('#skill-install-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const source = $('#skill-source').value.trim();
      if (!source) return;
      const button = e.target.querySelector('button');
      button.disabled = true;
      button.textContent = 'Installing…';
      try {
        const res = await api('/api/skills/install', { method: 'POST', body: { source } });
        toast(res.message || 'Skill installed.');
        $('#skill-source').value = '';
        await load();
        bind();
      } catch (err) {
        toast(err.message, true);
      } finally {
        button.disabled = false;
        button.textContent = 'Install skill';
      }
    });
  } catch (err) {
    list.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== TOOLS ============================== */
const pageTools = () => `<div id="tools-body"><div class="empty">Loading tools…</div></div>`;

let modalJob = null;

function closeModal() {
  $('#modal')?.classList.add('hidden');
  modalJob = null;
}

function openRunModal(job) {
  modalJob = job;
  $('#modal-title').textContent = `Run ${job.label}`;
  const targetKinds = {
    url: { label: 'Target (URL or host)', placeholder: 'https://example.com' },
    query: { label: 'Search text', placeholder: 'Apache 2.4' },
    domain: { label: 'Target (domain)', placeholder: 'example.com' },
    host: { label: 'Target (host, IP or CIDR)', placeholder: 'example.com' },
  };
  const targetKind = targetKinds[job.targetKind];
  const targetField = job.kind === 'kali' && targetKind
    ? `<div class="field"><label>${targetKind.label}</label><input id="tool-target" placeholder="${targetKind.placeholder}" autocomplete="off" /></div>`
    : '';
  const argsField = job.kind === 'mcp'
    ? `<div class="field"><label>Arguments (JSON)</label><textarea id="tool-args" rows="4" spellcheck="false">${esc(JSON.stringify(job.args || { target: '' }, null, 2))}</textarea></div>`
    : '';
  $('#modal-fields').innerHTML = `${targetField}${argsField}<p class="muted small" style="margin:0">Use these tools only on systems you own or have permission to test.</p>`;
  const out = $('#modal-output');
  out.textContent = '';
  out.classList.add('hidden');
  $('#modal-status').textContent = '';
  $('#modal-run').disabled = false;
  $('#modal').classList.remove('hidden');
  setTimeout(() => ($('#tool-target') || $('#tool-args'))?.focus(), 60);
}

async function runModalJob() {
  if (!modalJob) return;
  const body = { kind: modalJob.kind, id: modalJob.id };
  if (modalJob.kind === 'kali') body.target = $('#tool-target')?.value || '';
  if (modalJob.kind === 'mcp') {
    body.server = modalJob.server;
    try {
      body.args = JSON.parse($('#tool-args')?.value || '{}');
    } catch {
      toast('Arguments must be valid JSON.', true);
      return;
    }
  }
  const button = $('#modal-run');
  const out = $('#modal-output');
  button.disabled = true;
  $('#modal-status').textContent = 'Running…';
  out.textContent = '';
  out.classList.remove('hidden');
  const started = Date.now();
  try {
    const res = await api('/api/tools/run', { method: 'POST', body });
    out.textContent = `$ ${res.command || modalJob.label}\n\n${res.output || '(no output)'}`;
    $('#modal-status').textContent = `exit ${res.exitCode} · ${((Date.now() - started) / 1000).toFixed(1)}s`;
  } catch (err) {
    out.textContent = `Error: ${err.message}`;
    $('#modal-status').textContent = 'Failed';
    toast(err.message, true);
  } finally {
    button.disabled = false;
  }
}

function kaliCard(tool) {
  return `<div class="list-item">
    <div class="row between" style="margin-bottom:4px">
      <div class="row" style="gap:8px"><span class="dot ${tool.installed ? 'green' : 'red'}"></span><b class="mono">${esc(tool.id)}</b><span class="badge">${esc(tool.category)}</span></div>
      ${tool.runnable ? `<button class="btn small" data-run-kali="${esc(tool.id)}" data-target-kind="${esc(tool.kind)}" data-label="${esc(tool.label)}">Run</button>` : `<span class="muted small">${tool.installed ? 'shell only' : 'not installed'}</span>`}
    </div>
    <p>${esc(tool.description)}</p>
  </div>`;
}

function mcpToolCard(tool) {
  return `<div class="list-item">
    <div class="row between" style="margin-bottom:4px">
      <b class="mono">${esc(tool.name)}</b>
      <button class="btn small" data-run-mcp="${esc(tool.rawName || tool.name)}" data-server="${esc(tool.source || 'hexstrike')}" data-label="${esc(tool.name)}">Run</button>
    </div>
    <p>${esc((tool.description || '').slice(0, 180))}</p>
  </div>`;
}

async function mountTools() {
  const body = $('#tools-body');
  try {
    const data = await api('/api/tools');
    const hexstrike = data.hexstrike || [];
    const kali = data.kali || [];
    body.innerHTML = `
      <div class="grid three">
        <div class="card"><h2>Total tools</h2><div class="metric">${data.count}</div><div class="muted small">${data.native.length} native · ${hexstrike.length} MCP · ${kali.filter((t) => t.installed).length} Kali</div></div>
        <div class="card">
          <div class="row between" style="margin-bottom:8px"><h2 style="margin:0">HexStrike MCP</h2>${statusBadge(data.mcp.connected ? 'online' : data.mcp.installed ? 'offline' : 'not_installed')}</div>
          <div class="muted small wrap" style="margin-bottom:10px">${esc(data.mcp.lastError || (data.mcp.connected ? `${data.mcp.toolCount} tools · ${data.mcp.serverUrl}` : 'Not running'))}</div>
          ${data.mcp.connected ? '' : '<button class="btn small primary" id="tools-connect-hex">Connect HexStrike</button>'}
        </div>
        <div class="card"><h2>Recent calls</h2><div class="metric">${data.recent.length}</div><div class="muted small">Recorded in audit log</div></div>
      </div>
      ${data.env?.hint ? `<div class="notice red" style="margin-top:14px"><b>Runtime notice</b><p style="margin:6px 0 0">${esc(data.env.hint)}</p></div>` : ''}
      <div class="card" style="margin-top:14px">
        <h2>Runtime environment</h2>
        <table><tbody>
          <tr><th>Kali binaries found</th><td>${data.env?.toolsFound ?? 0} of ${kali.length}</td></tr>
          <tr><th>Container</th><td>${data.env?.inContainer ? 'Docker' : 'Host runtime'}</td></tr>
          <tr><th>Python 3</th><td class="mono small">${esc(data.env?.python || 'missing')}</td></tr>
          <tr><th>HexStrike path</th><td class="mono small">${esc(data.mcp?.path || data.env?.hexstrikeDir || '/opt/hexstrike')}</td></tr>
          <tr><th>Node.js</th><td class="mono small">${esc(data.env?.nodeVersion || '')} ${esc(data.env?.platform || '')}</td></tr>
        </tbody></table>
      </div>
      <div class="card" style="margin-top:14px">
        <h2>Kali tools</h2>
        <p class="muted small" style="margin:0 0 12px">Click Run, enter a target, and inspect output in the terminal modal.</p>
        <div class="grid two">${kali.map(kaliCard).join('')}</div>
      </div>
      <div class="card" style="margin-top:14px">
        <h2>HexStrike MCP tools ${hexstrike.length ? `(${hexstrike.length})` : ''}</h2>
        ${hexstrike.length ? `<input id="tool-search" placeholder="Filter tools…" style="margin-bottom:12px" /><div id="hex-tools" class="grid two">${hexstrike.map(mcpToolCard).join('')}</div>` : `<div class="notice">HexStrike is disconnected. ${esc(data.mcp.lastError || '')} Click Connect HexStrike above or check Settings &gt; MCP Servers.</div>`}
      </div>
      <div class="card" style="margin-top:14px">
        <h2>Native tools</h2>
        <div class="grid two">${data.native.map((t) => `<div class="list-item"><h3 class="mono">${esc(t.name)}</h3><p>${esc(t.description)}</p></div>`).join('')}</div>
      </div>
      <div class="card" style="margin-top:14px">
        <h2>Tool call log</h2>
        ${data.recent.length ? `<div style="overflow-x:auto"><table><thead><tr><th>Tool</th><th>Result</th><th>When</th></tr></thead><tbody>${data.recent.map((r) => `<tr><td class="mono">${esc(r.name)}</td><td class="wrap">${esc(String(r.output).slice(0, 160))}</td><td class="muted small">${ago(r.at)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted small">No tool calls yet.</p>'}
      </div>`;

    const bindRunMcp = () => {
      $$('[data-run-mcp]').forEach((button) => button.addEventListener('click', () => {
        openRunModal({
          kind: 'mcp',
          id: button.dataset.runMcp,
          label: button.dataset.label,
          server: button.dataset.server || 'hexstrike',
          args: { target: '' },
        });
      }));
    };

    $('#tools-connect-hex')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      btn.disabled = true;
      btn.textContent = 'Connecting…';
      try {
        await api('/api/mcp/hexstrike/connect', { method: 'POST' });
        toast('HexStrike connected.');
        await mountTools();
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
        btn.textContent = 'Connect HexStrike';
      }
    });

    $$('[data-run-kali]').forEach((button) => button.addEventListener('click', () => {
      openRunModal({
        kind: 'kali',
        id: button.dataset.runKali,
        label: button.dataset.label,
        targetKind: button.dataset.targetKind,
      });
    }));
    bindRunMcp();
    $('#tool-search')?.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase();
      const filtered = hexstrike.filter((t) => `${t.name} ${t.description}`.toLowerCase().includes(q));
      $('#hex-tools').innerHTML = filtered.map(mcpToolCard).join('');
      bindRunMcp();
    });
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== SETTINGS ============================== */
const pageSettings = () => `<div id="settings-body"><div class="empty">Loading settings…</div></div>`;

function providerModelsList(cfg, providerId) {
  const fromCfg = cfg.modelsByProvider?.[providerId];
  if (Array.isArray(fromCfg) && fromCfg.length) return fromCfg;
  return (cfg.providers || []).find((p) => p.id === providerId)?.models || [];
}

function providersPanel(cfg) {
  const entries = (cfg.models || []).filter((m) => ['cloudflare', 'nvidia', 'blockrun'].includes(m.provider));
  const meta = cfg.meta || {};
  const activeProviders = (cfg.providers || []).filter((p) => ['cloudflare', 'nvidia', 'blockrun'].includes(p.id));
  const providerOptions = activeProviders
    .map((p) => `<option value="${esc(p.id)}">${esc(p.label)}</option>`).join('');
  const initialProvider = activeProviders[0]?.id || 'cloudflare';
  const initialModels = providerModelsList(cfg, initialProvider);
  const defaultId = entries.find((entry) => entry.isDefault)?.id || entries[0]?.id || '';
  const cfStatus = activeProviders.find((p) => p.id === 'cloudflare');
  return `<div class="stack">
    <div class="card">
      <div class="row between" style="margin-bottom:4px">
        <h2 style="margin:0">Add AI Provider</h2>
        <span class="badge ${entries.length ? 'green' : 'yellow'}">${entries.length} saved</span>
      </div>
      <p class="muted small" style="margin:0 0 14px">Only Cloudflare Workers AI (backend key), NVIDIA NIM, and BlockRun (free, no key) are enabled. Pick a provider below to load its models.</p>
      <form id="provider-add-form" class="stack">
        <div class="inline-fields">
          <div class="field">
            <label>Model</label>
            <select name="model" id="provider-model-select" required>
              ${initialModels.map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.id)})</option>`).join('')}
            </select>
          </div>
          <div class="field">
            <label>Provider</label>
            <select name="provider" id="provider-select" required>${providerOptions}</select>
          </div>
        </div>
        <div class="inline-fields">
          <div class="field" id="provider-apikey-field">
            <label>API key (optional if set in env)</label>
            <input name="apiKey" type="password" autocomplete="off" placeholder="Paste NVIDIA API key (nvapi-…)" />
          </div>
          <div class="field" id="provider-backend-note" style="display:none">
            <label>Authentication</label>
            <div class="notice" id="provider-auth-notice" style="margin:0">
              ${cfStatus?.configured
                ? '<span class="badge green">BACKEND KEY</span> Uses CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.'
                : '<span class="badge yellow">env missing</span> Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.'}
            </div>
          </div>
          <div class="field">
            <label>Display name (optional)</label>
            <input name="displayName" placeholder="e.g. Fast Llama 3.3" />
          </div>
        </div>
        <div class="row">
          <button type="button" class="btn" id="provider-test">Test Key &amp; Model</button>
          <button type="submit" class="btn primary">Save</button>
          <span class="muted small" id="provider-test-result">Test is optional but recommended</span>
        </div>
      </form>
    </div>

    <div class="card">
      <div class="row between"><h2 style="margin:0">Saved Providers</h2><span class="muted small">${entries.length} model${entries.length === 1 ? '' : 's'}</span></div>
      ${entries.length ? `<div style="overflow:auto;margin-top:10px"><table>
        <thead><tr><th>Provider</th><th>Model</th><th>Status</th><th>Default?</th><th>Actions</th></tr></thead>
        <tbody>${entries.map((m) => {
          const pInfo = activeProviders.find((p) => p.id === m.provider);
          const badge = m.provider === 'blockrun'
            ? '<span class="badge green">FREE NO KEY</span>'
            : m.provider === 'cloudflare'
              ? (pInfo?.configured ? '<span class="badge green">BACKEND KEY</span>' : '<span class="badge yellow">env missing</span>')
              : (m.hasKey || pInfo?.configured ? '<span class="badge green">key ready</span>' : '<span class="badge">no key</span>');
          return `<tr>
          <td>${esc(meta[m.provider]?.label || m.provider)}</td>
          <td class="mono small">${esc(m.model)}${m.displayName ? `<div class="muted small">${esc(m.displayName)}</div>` : ''}</td>
          <td>${badge}</td>
          <td>${m.isDefault ? '<span class="badge green">default</span>' : '<span class="muted small">—</span>'}</td>
          <td><div class="row" style="gap:6px">
            ${m.isDefault ? '' : `<button class="btn small" data-make-default="${esc(m.id)}">Set Default</button>`}
            <button class="btn small danger" data-delete-provider="${esc(m.id)}">Delete</button>
          </div></td>
        </tr>`;
        }).join('')}</tbody>
      </table></div>` : '<p class="muted small" style="margin-top:10px">No providers saved yet. BlockRun works automatically with no key, or save a provider above.</p>'}
    </div>

    <div class="card">
      <h2>Default Model</h2>
      ${entries.length ? `<div class="inline-fields">
        <div class="field"><label>Chat uses this model</label><select id="default-model-select">${entries.map((m) => `<option value="${esc(m.id)}" ${m.id === defaultId ? 'selected' : ''}>${esc(meta[m.provider]?.label || m.provider)} · ${esc(m.model)}</option>`).join('')}</select></div>
      </div>
      <div class="row"><button class="btn primary" type="button" id="save-default-model">Save default</button><span class="muted small">${cfg.defaultModel ? `Now: ${esc(cfg.defaultProvider)}/${esc(cfg.defaultModel)}` : 'No default yet.'}</span></div>`
        : '<div class="notice">No saved default model. Chat automatically uses BlockRun (free, no key).</div>'}
    </div>

    <div class="card">
      <h2>Assistant &amp; tools</h2>
      <div class="field"><label>Assistant name</label><input data-agent-name value="${esc(cfg.config.agentName || 'OpenClaw')}" /></div>
      <label class="row" style="margin:10px 0"><input type="checkbox" data-tool="shell" ${cfg.config.tools.shell !== false ? 'checked' : ''} style="width:auto" /> Shell and file tools</label>
      <label class="row" style="margin-bottom:10px"><input type="checkbox" data-tool="browser" ${cfg.config.tools.browser !== false ? 'checked' : ''} style="width:auto" /> Browser (Playwright Chromium)</label>
      <label class="row" style="margin-bottom:10px"><input type="checkbox" data-tool="hexstrike" ${cfg.config.tools.hexstrike !== false ? 'checked' : ''} style="width:auto" /> HexStrike security tools (use only on systems you own)</label>
      <button class="btn primary" type="button" id="save-tools">Save</button>
    </div>
  </div>`;
}

const SETTINGS_TABS = [
  ['providers', 'AI Providers'],
  ['password-notice', 'Password Notice'],
  ['mcp', 'MCP Servers'],
  ['gateway', 'Gateway'],
];

function gatewayPanel(cfg, mcp) {
  const db = mcp?.db || {};
  return `<div class="stack">
    <div class="card">
      <h2>Gateway</h2>
      <div class="kv">
        <div><span>Access</span><span>Open gateway, no token</span></div>
        <div><span>WebSocket</span><span class="mono wrap">${esc(location.origin.replace('http', 'ws'))}/gateway</span></div>
        <div><span>Health</span><span class="mono wrap">${esc(location.origin)}/health</span></div>
        <div><span>Data folder</span><span class="mono wrap">${esc(cfg.dataDir)} ${cfg.dataWritable ? '' : '(read-only)'}</span></div>
        <div><span>Storage</span><span>${db.enabled ? `Postgres · ${esc(db.host)}` : 'Data folder (no DATABASE_URL)'}</span></div>
        <div><span>Env keys detected</span><span>${cfg.providers.filter((p) => p.source === 'env').map((p) => p.label).join(', ') || 'none'}</span></div>
      </div>
      ${cfg.dataWritable ? '' : '<div class="notice" style="margin-top:12px">The data folder is not writable. On Render free tier, data is lost on restart. Add a Render Postgres (DATABASE_URL) to keep settings.</div>'}
    </div>
    <div class="card">
      <h2>Security tools</h2>
      <p class="muted small" style="margin:0 0 10px">HexStrike, Kali and the shell tools can scan systems. Use them only on systems you own or have written permission to test.</p>
      <a class="btn small" href="#/tools">Open Tools page</a>
      <a class="btn small ghost" href="#/settings" data-open-mcp>MCP Servers</a>
    </div>
  </div>`;
}

function mcpSettingsPanel(data) {
  if (!data) return '<div class="notice red">MCP status is not available.</div>';
  const hex = (data.servers || []).find((s) => s.id === 'hexstrike') || { id: 'hexstrike', args: [] };
  const tools = data.tools || [];
  const custom = (data.servers || []).filter((s) => s.id !== 'hexstrike');
  const kali = data.kali || [];
  return `<div class="stack">
    <div class="card">
      <div class="row between" style="align-items:flex-start">
        <div>
          <h2 style="margin:0">HexStrike MCP</h2>
          <p style="margin:6px 0 0">${hex.connected ? statusBadge('connected') : statusBadge('offline')} <span class="muted small">${hex.toolCount || 0} tools loaded · ${esc(data.mode || 'bridge')}</span></p>
          <p class="muted small mono wrap" style="margin:6px 0 0">${esc(data.path || [hex.command || 'python3', ...(hex.args || [])].join(' '))}</p>
        </div>
        <label class="switch" title="Turn HexStrike on or off"><input type="checkbox" data-mcp-toggle="hexstrike" ${hex.enabled ? 'checked' : ''} /><span class="slider"></span></label>
      </div>
      <div class="row" style="margin-top:12px">
        <button class="btn primary" data-mcp-connect="hexstrike">${hex.connected ? 'Reconnect HexStrike' : 'Connect HexStrike'}</button>
        <span class="muted small">${data.serverHealthy ? 'Active · ' + esc(data.serverUrl) : 'Server is not running yet'}</span>
      </div>
      ${data.lastError ? `<div class="notice red" style="margin-top:10px">${esc(data.lastError)}</div>` : ''}
      ${tools.length ? `<details class="panel" style="margin-top:12px;background:var(--bg-soft)"><summary>Loaded tools (${tools.length})</summary><div class="grid two" style="margin-top:10px;max-height:340px;overflow:auto">${tools.map((t) => `<div class="list-item"><b class="mono small">${esc(t.name)}</b><p>${esc(String(t.description || '').slice(0, 140))}</p></div>`).join('')}</div></details>` : ''}
    </div>
    <div class="card">
      <h2>Kali tools detected</h2>
      <div class="grid two">${kali.map((t) => `<div class="row" style="gap:8px"><span class="dot ${t.installed ? 'green' : 'red'}"></span><span class="mono small">${esc(t.id)}</span><span class="muted small">${esc(t.label)}</span></div>`).join('')}</div>
    </div>
    <div class="card">
      <h2>Custom MCP server</h2>
      <form id="mcp-add-form">
        <div class="inline-fields">
          <div class="field"><label>Name</label><input name="id" placeholder="my-server" required /></div>
          <div class="field"><label>Command</label><input name="command" placeholder="npx" required /></div>
        </div>
        <div class="field"><label>Args (JSON array)</label><input name="args" placeholder='["-y","@modelcontextprotocol/server-filesystem","/data"]' /></div>
        <div class="field"><label>Env (JSON object)</label><input name="env" placeholder='{"KEY":"value"}' /></div>
        <button class="btn primary" type="submit">Add server</button>
      </form>
      ${custom.length ? `<div class="grid" style="margin-top:12px">${custom.map((s) => `<div class="list-item">
        <div class="row between"><b class="mono">${esc(s.id)}</b><div class="row">${s.connected ? '<span class="badge green">Connected</span>' : '<span class="badge red">Offline</span>'}<button class="btn small" data-mcp-connect="${esc(s.id)}">Connect</button><button class="btn small danger" data-mcp-remove="${esc(s.id)}">Remove</button></div></div>
        <p class="mono small">${esc([s.command, ...(s.args || [])].join(' '))}</p>
        ${s.lastError ? `<p class="small" style="color:var(--red)">${esc(s.lastError)}</p>` : ''}
      </div>`).join('')}</div>` : '<p class="muted small" style="margin-top:10px">No custom MCP servers yet.</p>'}
    </div>
  </div>`;
}

function bindMcpTab() {
  $$('[data-mcp-toggle]').forEach((input) => input.addEventListener('change', async () => {
    input.disabled = true;
    try {
      await api(`/api/mcp/${input.dataset.mcpToggle}/toggle`, { method: 'POST', body: { enabled: input.checked } });
      toast(input.checked ? 'HexStrike is on.' : 'HexStrike is off.');
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      input.disabled = false;
    }
  }));
  $$('[data-mcp-connect]').forEach((button) => button.addEventListener('click', async () => {
    const id = button.dataset.mcpConnect;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Connecting…';
    try {
      await api(`/api/mcp/${id}/connect`, { method: 'POST' });
      toast(`${id} connected.`);
      await refreshOverview();
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
      button.textContent = label;
    }
  }));
  $$('[data-mcp-remove]').forEach((button) => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api(`/api/mcp/servers/${encodeURIComponent(button.dataset.mcpRemove)}`, { method: 'DELETE' });
      toast('MCP server removed.');
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }));
  $('#mcp-add-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    let args = [];
    let env = {};
    try {
      args = form.args.value.trim() ? JSON.parse(form.args.value) : [];
      env = form.env.value.trim() ? JSON.parse(form.env.value) : {};
    } catch {
      toast('Args and Env must be valid JSON.', true);
      return;
    }
    const button = form.querySelector('button');
    button.disabled = true;
    button.textContent = 'Adding…';
    try {
      const res = await api('/api/mcp/servers', {
        method: 'POST',
        body: { id: form.id.value, command: form.command.value, args, env },
      });
      toast(res.warning || 'MCP server added.');
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
      button.textContent = 'Add server';
    }
  });
}

function passwordNoticePanel(settings) {
  const defaultSub = 'Your GIDIX password was changed';
  const defaultMsg = 'Hello {{user_name}}, your password was successfully changed on {{date_time}}. If this wasn\'t you, please reset it right away and contact support.\n\nReset link: {{reset_link}}';
  const sub = settings?.subject || defaultSub;
  const msg = settings?.message || defaultMsg;
  const enabled = settings?.enabled !== false;

  return `<div class="stack">
    <div class="card">
      <div class="row between" style="margin-bottom:10px">
        <h2 style="margin:0">Password Changed Notice</h2>
        <label class="row" style="gap:6px;cursor:pointer">
          <input type="checkbox" id="pn-enabled" ${enabled ? 'checked' : ''} style="width:auto" /> Enable notice email
        </label>
      </div>
      <p class="muted small" style="margin:0 0 14px">Customize the email sent to users when their password is successfully changed or reset.</p>
      <form id="pn-form" class="stack">
        <div class="field">
          <label>Email Subject</label>
          <input id="pn-subject" value="${esc(sub)}" required />
        </div>
        <div class="field">
          <label>Message Body (Placeholders: <code>{{date_time}}</code>, <code>{{user_name}}</code>, <code>{{reset_link}}</code>)</label>
          <textarea id="pn-message" rows="5" required>${esc(msg)}</textarea>
        </div>
        <div class="card" style="background:var(--bg-soft);margin-top:8px">
          <h3 style="font-size:13px;margin:0 0 6px">Live Preview</h3>
          <div id="pn-preview" style="font-size:13px;white-space:pre-wrap;line-height:1.5;color:var(--text);"></div>
        </div>
        <div class="row" style="margin-top:12px;gap:8px">
          <button type="submit" class="btn primary">Save Changes</button>
          <button type="button" class="btn" id="pn-reset-default">Reset to defaults</button>
          <button type="button" class="btn ghost" id="pn-test-email">Send test email</button>
        </div>
        <div id="pn-result" class="muted small" style="margin-top:6px"></div>
      </form>
    </div>
  </div>`;
}

async function bindPasswordNoticeTab() {
  let settings = {};
  try {
    settings = await api('/api/admin/password-changed-settings');
  } catch {
    // defaults
  }
  const subInput = $('#pn-subject');
  const msgInput = $('#pn-message');
  const enabledInput = $('#pn-enabled');
  const previewDiv = $('#pn-preview');
  const resultDiv = $('#pn-result');

  if (subInput && msgInput) {
    if (settings.subject) subInput.value = settings.subject;
    if (settings.message) msgInput.value = settings.message;
    if (settings.enabled != null) enabledInput.checked = settings.enabled;
  }

  const updatePreview = () => {
    if (!msgInput || !previewDiv) return;
    const sample = msgInput.value
      .replace(/{{user_name}}/g, 'Alex Smith')
      .replace(/{{date_time}}/g, new Date().toUTCString())
      .replace(/{{reset_link}}/g, location.origin + '/#/reset-password');
    previewDiv.textContent = sample;
  };

  updatePreview();
  msgInput?.addEventListener('input', updatePreview);

  $('#pn-reset-default')?.addEventListener('click', () => {
    if (subInput) subInput.value = 'Your GIDIX password was changed';
    if (msgInput) msgInput.value = 'Hello {{user_name}}, your password was successfully changed on {{date_time}}. If this wasn\'t you, please reset it right away and contact support.\n\nReset link: {{reset_link}}';
    if (enabledInput) enabledInput.checked = true;
    updatePreview();
    toast('Reset to default template.');
  });

  $('#pn-test-email')?.addEventListener('click', async () => {
    if (resultDiv) resultDiv.textContent = 'Sending test email...';
    try {
      await api('/api/admin/password-changed-test', { method: 'POST', body: {} });
      if (resultDiv) resultDiv.textContent = 'Test email sent successfully!';
      toast('Test email sent to admin.');
    } catch (err) {
      if (resultDiv) resultDiv.textContent = `Error: ${err.message}`;
      toast(err.message, true);
    }
  });

  $('#pn-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (resultDiv) resultDiv.textContent = 'Saving...';
    try {
      await api('/api/admin/password-changed-settings', {
        method: 'PUT',
        body: {
          subject: subInput.value.trim(),
          message: msgInput.value.trim(),
          enabled: enabledInput.checked,
        },
      });
      if (resultDiv) resultDiv.textContent = 'Saved successfully!';
      toast('Password changed notice settings saved.');
    } catch (err) {
      if (resultDiv) resultDiv.textContent = `Error: ${err.message}`;
      toast(err.message, true);
    }
  });
}

function bindProvidersForm(cfg) {
  const form = $('#provider-add-form');
  const result = $('#provider-test-result');
  const payload = () => {
    const data = new FormData(form);
    const provider = String(data.get('provider') || '');
    return {
      provider,
      model: String(data.get('model') || '').trim(),
      apiKey: provider === 'nvidia' ? String(data.get('apiKey') || '') : '',
      displayName: String(data.get('displayName') || ''),
    };
  };
  const setResult = (html) => { if (result) result.innerHTML = html; };
  const providerSelect = $('#provider-select');
  const modelSelect = $('#provider-model-select');
  const apiKeyField = $('#provider-apikey-field');
  const backendNote = $('#provider-backend-note');
  const authNotice = $('#provider-auth-notice');
  const activeProviders = (cfg.providers || []).filter((p) => ['cloudflare', 'nvidia', 'blockrun'].includes(p.id));

  const syncProviderUI = () => {
    const p = providerSelect?.value || 'cloudflare';
    const models = providerModelsList(cfg, p);
    if (modelSelect) {
      modelSelect.innerHTML = models
        .map((m) => `<option value="${esc(m.id)}">${esc(m.label)} (${esc(m.id)})</option>`)
        .join('');
    }
    const pInfo = activeProviders.find((item) => item.id === p);
    if (p === 'nvidia') {
      if (apiKeyField) apiKeyField.style.display = '';
      if (backendNote) backendNote.style.display = 'none';
    } else if (p === 'cloudflare') {
      if (apiKeyField) apiKeyField.style.display = 'none';
      if (backendNote) backendNote.style.display = '';
      if (authNotice) {
        authNotice.innerHTML = pInfo?.configured
          ? '<span class="badge green">BACKEND KEY</span> Uses CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.'
          : '<span class="badge yellow">env missing</span> Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_KEY on the server.';
      }
    } else {
      if (apiKeyField) apiKeyField.style.display = 'none';
      if (backendNote) backendNote.style.display = '';
      if (authNotice) {
        authNotice.innerHTML = '<span class="badge green">FREE NO KEY</span> Routes automatically to a live free BlockRun model.';
      }
    }
  };
  providerSelect?.addEventListener('change', syncProviderUI);
  syncProviderUI();

  $('#provider-test')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const body = payload();
    if (body.provider === 'blockrun' && !body.model) body.model = 'auto';
    if (!body.model) {
      setResult('<span style="color:var(--red)">Type a model name first.</span>');
      return;
    }
    button.disabled = true;
    setResult('Testing key and model…');
    try {
      const res = await api('/api/test-provider', { method: 'POST', body });
      setResult(`<span style="color:var(--green)">✓ ${esc(res.message)}${res.checkWarning ? ` · ${esc(res.checkWarning)}` : ''}</span>`);
    } catch (err) {
      setResult(`<span style="color:var(--red)">✗ ${esc(err.message)}</span>`);
    } finally {
      button.disabled = false;
    }
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = payload();
    if (body.provider === 'blockrun' && !body.model) body.model = 'auto';
    if (!body.model) {
      setResult('<span style="color:var(--red)">Model name is required.</span>');
      return;
    }
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    setResult('Saving…');
    try {
      const res = await api('/api/providers', { method: 'POST', body });
      toast(res.warning ? `Saved. ${res.warning}` : `Saved ${res.entry.provider} · ${res.entry.model}`);
      await refreshOverview();
      await mountSettings();
    } catch (err) {
      setResult(`<span style="color:var(--red)">✗ ${esc(err.message)}</span>`);
      button.disabled = false;
    }
  });

  $$('[data-make-default]').forEach((button) => button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await api('/api/providers/default', { method: 'PUT', body: { id: button.dataset.makeDefault } });
      toast('Default model changed.');
      await refreshOverview();
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }));

  $$('[data-delete-provider]').forEach((button) => button.addEventListener('click', async () => {
    if (!confirm('Delete this saved model?')) return;
    button.disabled = true;
    try {
      await api(`/api/providers/${encodeURIComponent(button.dataset.deleteProvider)}`, { method: 'DELETE' });
      toast('Saved model deleted.');
      await refreshOverview();
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
      button.disabled = false;
    }
  }));

  $('#save-default-model')?.addEventListener('click', async () => {
    const id = $('#default-model-select')?.value;
    if (!id) return;
    try {
      await api('/api/providers/default', { method: 'PUT', body: { id } });
      toast('Default model changed.');
      await refreshOverview();
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#save-tools')?.addEventListener('click', async () => {
    const tools = {};
    $$('[data-tool]').forEach((input) => { tools[input.dataset.tool] = input.checked; });
    try {
      await api('/api/config', { method: 'PUT', body: { tools, agentName: $('[data-agent-name]')?.value || '' } });
      toast('Saved.');
      await mountSettings();
    } catch (err) {
      toast(err.message, true);
    }
  });
}

async function mountSettings() {
  const body = $('#settings-body');
  try {
    const cfg = await api('/api/config');
    const mcp = await api('/api/mcp').catch(() => null);
    const tab = state.settingsTab || 'providers';
    const content = tab === 'mcp'
      ? mcpSettingsPanel(mcp)
      : tab === 'gateway'
        ? gatewayPanel(cfg, mcp)
        : tab === 'password-notice'
          ? passwordNoticePanel(null)
          : providersPanel(cfg);
    body.innerHTML = `<div class="tabs">${SETTINGS_TABS.map(([id, label]) => `<button data-tab="${id}" class="${id === tab ? 'active' : ''}">${label}</button>`).join('')}</div>${content}`;
    $$('[data-tab]').forEach((button) => button.addEventListener('click', () => {
      state.settingsTab = button.dataset.tab;
      mountSettings();
    }));
    if (tab === 'providers') bindProvidersForm(cfg);
    if (tab === 'mcp') bindMcpTab();
    if (tab === 'password-notice') await bindPasswordNoticeTab();
  } catch (err) {
    body.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

/* ============================== ROUTER ============================== */
const MOUNTS = {
  chat: mountChat,
  overview: mountOverview,
  channels: mountChannels,
  instances: mountInstances,
  sessions: mountSessions,
  usage: mountUsage,
  cron: mountCron,
  agents: mountAgents,
  skills: mountSkills,
  tools: mountTools,
  memory: mountMemory,
  settings: mountSettings,
};

const PAGES = {
  chat: pageChat,
  overview: pageOverview,
  channels: pageChannels,
  instances: pageInstances,
  sessions: pageSessions,
  usage: pageUsage,
  cron: pageCron,
  agents: pageAgents,
  skills: pageSkills,
  tools: pageTools,
  memory: pageMemory,
  settings: pageSettings,
};

function ensureSidebarOverlay() {
  let overlay = $('#sidebar-overlay');
  if (!overlay) {
    const sidebar = $('#sidebar');
    overlay = document.createElement('div');
    overlay.id = 'sidebar-overlay';
    overlay.className = 'sidebar-overlay';
    sidebar?.insertAdjacentElement('afterend', overlay);
  }
  return overlay;
}

function openSidebar() {
  ensureSidebarOverlay().classList.add('active');
  $('#sidebar')?.classList.add('open');
}

function closeSidebar() {
  $('#sidebar')?.classList.remove('open');
  $('#sidebar-overlay')?.classList.remove('active');
}

async function router() {
  const page = (location.hash.replace(/^#\/?/, '') || 'chat').split('?')[0];
  state.page = PAGES[page] ? page : 'chat';
  stopTimers();
  closeModal();
  setActiveNav(state.page);
  const view = $('#view');
  view.innerHTML = PAGES[state.page]();
  closeSidebar();
  try {
    await MOUNTS[state.page]();
  } catch (err) {
    view.innerHTML = `<div class="notice red">${esc(err.message)}</div>`;
  }
}

async function boot() {
  const overlay = ensureSidebarOverlay();
  overlay.onclick = closeSidebar;
  $('#menu-btn')?.addEventListener('click', () => {
    if ($('#sidebar')?.classList.contains('open')) closeSidebar();
    else openSidebar();
  });
  $$('.nav a').forEach((link) => link.addEventListener('click', closeSidebar));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeSidebar();
  });
  window.addEventListener('hashchange', router);
  $('#modal-close')?.addEventListener('click', closeModal);
  $('#modal-run')?.addEventListener('click', runModalJob);
  $('#modal')?.addEventListener('click', (e) => {
    if (e.target.id === 'modal') closeModal();
  });

  showApp();
  try {
    await refreshOverview();
    await router();
  } catch (err) {
    toast(err.message, true);
  }
}

boot();
