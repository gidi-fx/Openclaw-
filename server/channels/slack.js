import crypto from 'node:crypto';

const API = 'https://slack.com/api';

export function createSlack({ onMessage, getConfig }) {
  const state = {
    error: '',
    lastEvent: '',
    connected: false,
  };

  async function api(method, body) {
    const config = await getConfig();
    const token = config.channels?.slack?.botToken;
    if (!token) throw new Error('Slack bot token is not set.');
    const res = await fetch(`${API}/${method}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(`Slack ${method}: ${data.error}`);
    return data;
  }

  function verifySignature(rawBody, timestamp, signature) {
    return getConfig().then((config) => {
      const secret = config.channels?.slack?.signingSecret;
      if (!secret) return false;
      if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
      const base = `v0:${timestamp}:${rawBody}`;
      const expected = `v0=${crypto.createHmac('sha256', secret).update(base).digest('hex')}`;
      const a = Buffer.from(expected);
      const b = Buffer.from(signature || '');
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
  }

  async function events(req, res) {
    const raw = req.rawBody || '';
    const valid = await verifySignature(raw, req.headers['x-slack-request-timestamp'], req.headers['x-slack-signature']);
    if (!valid) {
      res.status(401).json({ error: 'invalid signature' });
      return;
    }
    const body = req.body || {};
    if (body.type === 'url_verification') {
      res.json({ challenge: body.challenge });
      return;
    }
    res.json({ ok: true });
    const event = body.event || {};
    if (event.bot_id || event.subtype) return;
    const text = String(event.text || '').replace(/<@[A-Z0-9]+>/g, '').trim();
    if (!text) return;
    try {
      const reply = await onMessage({ channel: 'slack', userId: event.channel, text });
      if (reply) {
        state.lastEvent = new Date().toISOString();
        state.connected = true;
        await api('chat.postMessage', { channel: event.channel, text: reply });
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  async function command(req, res) {
    const raw = req.rawBody || '';
    const valid = await verifySignature(raw, req.headers['x-slack-request-timestamp'], req.headers['x-slack-signature']);
    if (!valid) {
      res.status(401).send('invalid signature');
      return;
    }
    const text = String(req.body?.text || '').trim() || 'status';
    const responseUrl = req.body?.response_url;
    res.json({ response_type: 'in_channel', text: 'Working on it…' });
    try {
      const reply = await onMessage({ channel: 'slack', userId: req.body.channel_id, text });
      if (responseUrl) {
        await fetch(responseUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ response_type: 'in_channel', text: reply }),
        });
      } else if (reply) {
        await api('chat.postMessage', { channel: req.body.channel_id, text: reply });
      }
    } catch (err) {
      state.error = err.message;
    }
  }

  async function test() {
    try {
      const auth = await api('auth.test');
      state.connected = true;
      state.error = '';
      return { ok: true, message: `Connected to ${auth.team} as ${auth.user}` };
    } catch (err) {
      state.connected = false;
      state.error = err.message;
      return { ok: false, message: err.message };
    }
  }

  function status() {
    return {
      id: 'slack',
      label: 'Slack',
      status: state.connected ? 'connected' : 'stopped',
      connected: state.connected,
      error: state.error,
      detail: state.error || 'Add a bot token and signing secret, then set the Events URL.',
    };
  }

  return { events, command, test, status };
}
