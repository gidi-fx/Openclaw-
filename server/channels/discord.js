import { sleep } from '../util.js';

const API = 'https://discord.com/api/v10';
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

export function createDiscord({ onMessage }) {
  const state = {
    token: '',
    ws: null,
    status: 'stopped',
    botName: '',
    botId: '',
    error: '',
    heartbeat: null,
    seq: null,
    stopRequested: false,
    retry: 0,
  };

  async function api(method, endpoint, body) {
    const res = await fetch(`${API}${endpoint}`, {
      method,
      headers: {
        Authorization: `Bot ${state.token}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(`Discord ${method} ${endpoint} failed: ${res.status} ${text.slice(0, 200)}`);
    return data;
  }

  function sendHeartbeat() {
    try {
      state.ws?.send(JSON.stringify({ op: 1, d: state.seq }));
    } catch {
      /* socket closed */
    }
  }

  async function connect() {
    if (state.stopRequested) return;
    try {
      state.status = 'connecting';
      const me = await api('GET', '/users/@me');
      state.botName = me.username;
      state.botId = me.id;
      const gateway = await api('GET', '/gateway/bot');
      const ws = new WebSocket(`${gateway.url}/?v=10&encoding=json`);
      state.ws = ws;

      ws.addEventListener('message', async (event) => {
        let payload;
        try {
          payload = JSON.parse(typeof event.data === 'string' ? event.data : await event.data.text());
        } catch {
          return;
        }
        const { op, d, t } = payload;
        if (op === 10) {
          clearInterval(state.heartbeat);
          state.heartbeat = setInterval(sendHeartbeat, d.heartbeat_interval);
          sendHeartbeat();
          ws.send(JSON.stringify({
            op: 2,
            d: {
              token: state.token,
              intents: INTENTS,
              properties: { os: 'linux', browser: 'gidix-openclaw', device: 'gidix-openclaw' },
            },
          }));
        } else if (op === 0) {
          state.seq = d.s;
          if (t === 'READY') {
            state.status = 'connected';
            state.error = '';
            state.retry = 0;
            console.log(`[discord] connected as ${state.botName}`);
          }
          if (t === 'MESSAGE_CREATE') {
            handleMessage(d).catch((err) => {
              state.error = err.message;
            });
          }
        } else if (op === 7) {
          ws.close();
        } else if (op === 9) {
          state.error = 'Discord rejected the token or intents.';
          state.status = 'error';
          state.stopRequested = true;
        }
      });

      ws.addEventListener('close', () => {
        clearInterval(state.heartbeat);
        state.ws = null;
        if (state.stopRequested) {
          state.status = 'stopped';
          return;
        }
        state.status = 'reconnecting';
        state.retry = Math.min(state.retry + 1, 6);
        setTimeout(() => connect().catch(() => {}), 2000 * state.retry);
      });

      ws.addEventListener('error', () => {
        state.error = 'Discord connection error.';
      });
    } catch (err) {
      state.status = 'error';
      state.error = err.message;
      state.ws = null;
      if (!state.stopRequested) {
        state.retry = Math.min(state.retry + 1, 6);
        setTimeout(() => connect().catch(() => {}), 3000 * state.retry);
      }
    }
  }

  async function handleMessage(message) {
    if (!message || message.author?.bot) return;
    const text = String(message.content || '').trim();
    if (!text) return;
    if (state.botId && message.mentions?.some((m) => m.id === state.botId)) {
      // fine: bot was mentioned
    } else if (message.guild_id) {
      return;
    }
    const cleaned = text.replace(new RegExp(`<@!?${state.botId}>`, 'g'), '').trim();
    if (!cleaned) return;
    try {
      const reply = await onMessage({
        channel: 'discord',
        userId: message.channel_id,
        text: cleaned,
      });
      if (reply) {
        const chunks = reply.match(/[\s\S]{1,1900}/g) || [];
        for (const chunk of chunks) await api('POST', `/channels/${message.channel_id}/messages`, { content: chunk });
      }
    } catch (err) {
      console.error(`[discord] reply failed: ${err.message}`);
    }
  }

  async function start(token) {
    if (token) state.token = token;
    if (!state.token) {
      state.error = 'No bot token.';
      return;
    }
    if (state.ws) return;
    state.stopRequested = false;
    await connect();
    await sleep(10);
  }

  async function stop() {
    state.stopRequested = true;
    clearInterval(state.heartbeat);
    try {
      state.ws?.close();
    } catch {
      /* noop */
    }
    state.ws = null;
    state.status = 'stopped';
    state.me = '';
    state.botName = '';
    state.token = '';
  }

  async function send(channelId, text) {
    await api('POST', `/channels/${channelId}/messages`, { content: text });
  }

  function status() {
    return {
      id: 'discord',
      label: 'Discord',
      status: state.status,
      connected: state.status === 'connected',
      me: state.botName,
      error: state.error,
      detail: state.error || (state.status === 'connected' ? `Connected as ${state.botName}.` : 'Add a bot token. Enable the Message Content intent.'),
    };
  }

  return { start, stop, send, status, isRunning: () => Boolean(state.ws) };
}
