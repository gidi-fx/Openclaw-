import fs from 'node:fs/promises';
import QRCode from 'qrcode';
import pino from 'pino';
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from '@whiskeysockets/baileys';
import { paths } from '../store.js';

const logger = pino({ level: process.env.BAILEYS_LOG_LEVEL || 'silent' });

export function createWhatsApp({ onMessage }) {
  const state = {
    sock: null,
    status: 'stopped',
    qr: '',
    me: '',
    error: '',
    reconnect: null,
    stopped: false,
    starting: false,
  };

  function textOf(message) {
    if (!message) return '';
    return message.conversation
      || message.extendedTextMessage?.text
      || message.imageMessage?.caption
      || message.videoMessage?.caption
      || message.documentMessage?.caption
      || message.buttonsResponseMessage?.selectedDisplayText
      || message.listResponseMessage?.title
      || '';
  }

  async function start() {
    if (state.sock || state.starting) return;
    state.starting = true;
    state.stopped = false;
    try {
      const { state: authState, saveCreds } = await useMultiFileAuthState(paths.whatsapp);
      let version;
      try {
        ({ version } = await fetchLatestBaileysVersion());
      } catch {
        version = undefined;
      }
      const sock = makeWASocket({
        version,
        auth: authState,
        logger,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: false,
        browser: ['GIDIX OpenClaw', 'Chrome', '1.0.0'],
      });
      state.sock = sock;
      state.status = 'connecting';

      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('connection.update', async (update) => {
        const { connection, lastDisconnect, qr } = update;
        if (qr) {
          try {
            state.qr = await QRCode.toDataURL(qr, { margin: 1, width: 320 });
          } catch {
            state.qr = '';
          }
          state.status = 'qr';
        }
        if (connection === 'open') {
          state.status = 'connected';
          state.qr = '';
          state.error = '';
          state.me = sock.user?.id || '';
          console.log('[whatsapp] connected');
        }
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          state.sock = null;
          state.me = '';
          if (code === DisconnectReason.loggedOut) {
            state.status = 'logged_out';
            state.error = 'WhatsApp logged out. Scan the QR code again.';
            await fs.rm(paths.whatsapp, { recursive: true, force: true });
            return;
          }
          state.status = state.stopped ? 'stopped' : 'reconnecting';
          if (!state.stopped) {
            clearTimeout(state.reconnect);
            state.reconnect = setTimeout(() => start().catch(() => {}), 3000);
          }
        }
      });

      sock.ev.on('messages.upsert', async ({ messages, type }) => {
        if (type !== 'notify') return;
        for (const msg of messages) {
          if (!msg.message || msg.key.fromMe || msg.key.remoteJid === 'status@broadcast') continue;
          if (msg.key.remoteJid?.endsWith('@newsletter')) continue;
          const text = textOf(msg.message).trim();
          if (!text) continue;
          try {
            await sock.readMessages([msg.key]).catch(() => {});
            const reply = await onMessage({
              channel: 'whatsapp',
              userId: msg.key.remoteJid,
              text,
            });
            if (reply) await sock.sendMessage(msg.key.remoteJid, { text: reply }, { quoted: msg });
          } catch (err) {
            console.error(`[whatsapp] message failed: ${err.message}`);
          }
        }
      });
    } catch (err) {
      state.status = 'error';
      state.error = err.message;
      console.error(`[whatsapp] start failed: ${err.message}`);
    } finally {
      state.starting = false;
    }
  }

  async function stop(logout = false) {
    state.stopped = true;
    clearTimeout(state.reconnect);
    try {
      if (logout && state.sock) await state.sock.logout();
      else state.sock?.end(undefined);
    } catch {
      /* already closed */
    }
    state.sock = null;
    state.status = 'stopped';
    state.me = '';
    state.qr = '';
    if (logout) await fs.rm(paths.whatsapp, { recursive: true, force: true }).catch(() => {});
  }

  async function send(jid, text) {
    if (!state.sock) throw new Error('WhatsApp is not connected.');
    await state.sock.sendMessage(jid, { text });
  }

  function status() {
    return {
      id: 'whatsapp',
      label: 'WhatsApp',
      status: state.status,
      connected: state.status === 'connected',
      qr: state.qr,
      me: state.me,
      error: state.error,
      detail: state.status === 'qr' ? 'Scan the QR code with WhatsApp > Linked devices.' : state.error,
    };
  }

  return { start, stop, send, status, isRunning: () => Boolean(state.sock) };
}
