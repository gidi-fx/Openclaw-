import { sleep } from '../util.js';

const API = 'https://api.telegram.org';

export function createTelegram({ onMessage }) {
  const state = {
    token: '',
    running: false,
    offset: 0,
    me: '',
    error: '',
    lastPoll: 0,
    stopRequested: false,
  };

  async function api(method, body) {
    const res = await fetch(`${API}/bot${state.token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: AbortSignal.timeout(40000),
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(data.description || `Telegram ${method} failed (HTTP ${res.status})`);
    return data.result;
  }

  async function start(token) {
    if (token) state.token = token;
    if (!state.token) {
      state.error = 'No bot token.';
      return;
    }
    state.stopRequested = false;
    if (state.running) return;
    state.running = true;
    state.error = '';
    try {
      await api('deleteWebhook', { drop_pending_updates: false }).catch(() => {});
      const me = await api('getMe');
      state.me = me.username ? `@${me.username}` : String(me.id);
      console.log(`[telegram] polling as ${state.me}`);
    } catch (err) {
      state.running = false;
      state.error = err.message;
      return;
    }

    (async () => {
      while (!state.stopRequested) {
        try {
          state.lastPoll = Date.now();
          const updates = await api('getUpdates', {
            offset: state.offset || undefined,
            timeout: 25,
            allowed_updates: ['message'],
          });
          for (const update of updates) {
            state.offset = update.update_id + 1;
            const message = update.message;
            const text = message?.text?.trim();
            if (!text || message.from?.is_bot) continue;
            const chatId = message.chat.id;
            try {
              await api('sendChatAction', { chat_id: chatId, action: 'typing' }).catch(() => {});
              const reply = await onMessage({ channel: 'telegram', userId: String(chatId), text });
              if (reply) {
                const chunks = reply.match(/[\s\S]{1,4000}/g) || [];
                for (const chunk of chunks) await api('sendMessage', { chat_id: chatId, text: chunk });
              }
            } catch (err) {
              state.error = err.message;
            }
          }
        } catch (err) {
          state.error = err.message;
          await sleep(5000);
        }
      }
      state.running = false;
    })();
  }

  async function stop() {
    state.stopRequested = true;
    state.running = false;
    state.me = '';
    state.token = '';
  }

  async function send(chatId, text) {
    await api('sendMessage', { chat_id: chatId, text });
  }

  function status() {
    return {
      id: 'telegram',
      label: 'Telegram',
      status: state.running ? (state.error ? 'error' : 'connected') : 'stopped',
      connected: state.running && !state.error,
      me: state.me,
      error: state.error,
      detail: state.error || (state.running ? 'Long polling active.' : 'Add a bot token.'),
    };
  }

  return { start, stop, send, status, isRunning: () => state.running };
}
