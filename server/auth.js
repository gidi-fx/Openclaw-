import crypto from 'node:crypto';
import { dbEnabled, dbQuery } from './db.js';
import { loadDoc, saveDoc } from './store.js';
import { sendBrevoEmail } from './email.js';
import { nowIso } from './util.js';

// In-memory fallback if DB not used for users/settings
let memoryUsers = [];
let memorySettings = {
  welcome: {
    subject: 'Welcome to GIDIX OpenClaw',
    message: 'Hello {{user_name}}, welcome to GIDIX OpenClaw! Your account is successfully created.',
    enabled: true,
  },
  passwordChanged: {
    subject: 'Your GIDIX password was changed',
    message: 'Hello {{user_name}}, your password was successfully changed on {{date_time}}. If this wasn\'t you, please reset it right away and contact support.\n\nReset link: {{reset_link}}',
    enabled: true,
  },
};

export async function loadEmailSettings() {
  const doc = await loadDoc('emailSettings', null);
  if (doc) {
    memorySettings = { ...memorySettings, ...doc };
  }
  return memorySettings;
}

export async function saveEmailSettings(settings) {
  memorySettings = { ...memorySettings, ...settings };
  await saveDoc('emailSettings', memorySettings);
  return memorySettings;
}

// Reset password tokens store
const resetTokens = new Map(); // token -> { email, expiresAt }

export async function findUserByEmail(email) {
  const norm = String(email || '').toLowerCase().trim();
  if (!norm) return null;
  const doc = await loadDoc('usersData', { users: [] });
  const users = doc.users || memoryUsers;
  return users.find((u) => u.email.toLowerCase() === norm) || null;
}

export async function saveUser(user) {
  const doc = await loadDoc('usersData', { users: [] });
  const users = doc.users || memoryUsers;
  const index = users.findIndex((u) => u.email.toLowerCase() === user.email.toLowerCase());
  if (index >= 0) {
    users[index] = { ...users[index], ...user };
  } else {
    users.push(user);
  }
  doc.users = users;
  memoryUsers = users;
  await saveDoc('usersData', doc);
  return user;
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

function renderTemplate(template, data) {
  let str = String(template || '');
  for (const [key, val] of Object.entries(data)) {
    str = str.replace(new RegExp(`{{${key}}}`, 'g'), val != null ? String(val) : '');
  }
  return str;
}

export async function triggerWelcomeEmail(user) {
  if (!user || !user.email || user.welcomeEmailSent) return;
  try {
    const settings = await loadEmailSettings();
    if (settings.welcome && settings.welcome.enabled === false) return;

    const subject = settings.welcome?.subject || 'Welcome to GIDIX OpenClaw';
    const rawMsg = settings.welcome?.message || 'Hello {{user_name}}, welcome to GIDIX OpenClaw!';
    const userName = user.name || user.email.split('@')[0];
    const data = {
      user_name: userName,
      date_time: new Date().toUTCString(),
      reset_link: process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://ais-dev-u4tcz7elkbrk2whra7o4zf-168882086955.europe-west1.run.app',
    };

    const textContent = renderTemplate(rawMsg, data);
    const htmlContent = `<div style="font-family:sans-serif;padding:20px;max-width:600px;margin:auto;background:#18181b;color:#f4f4f5;border-radius:12px;">
      <h2 style="color:#f97316;">${subject}</h2>
      <p style="white-space:pre-wrap;line-height:1.6;">${textContent}</p>
      <hr style="border:0;border-top:1px solid #27272a;margin:20px 0;"/>
      <p style="font-size:12px;color:#a1a1aa;">GIDIX OpenClaw Security Gateway</p>
    </div>`;

    // Send in background (never block or fail caller)
    setImmediate(async () => {
      try {
        const res = await sendBrevoEmail({
          to: user.email,
          subject,
          htmlContent,
          textContent,
          kind: 'welcome',
          userName,
        });
        if (res.ok && !res.skipped) {
          user.welcomeEmailSent = true;
          await saveUser(user);
        }
      } catch (err) {
        console.warn(`[email] welcome send error: ${err.message}`);
      }
    });
  } catch (err) {
    console.warn(`[email] triggerWelcomeEmail error: ${err.message}`);
  }
}

export async function triggerPasswordChangedEmail(user) {
  if (!user || !user.email) return;
  try {
    const settings = await loadEmailSettings();
    if (settings.passwordChanged && settings.passwordChanged.enabled === false) return;

    const subject = settings.passwordChanged?.subject || 'Your GIDIX password was changed';
    const rawMsg = settings.passwordChanged?.message || 'Hello {{user_name}}, your password was successfully changed on {{date_time}}. If this wasn\'t you, please reset it right away and contact support.\n\nReset link: {{reset_link}}';
    const userName = user.name || user.email.split('@')[0];
    const baseUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://ais-dev-u4tcz7elkbrk2whra7o4zf-168882086955.europe-west1.run.app';
    const data = {
      user_name: userName,
      date_time: new Date().toUTCString(),
      reset_link: `${baseUrl}#/reset-password`,
    };

    const textContent = renderTemplate(rawMsg, data);
    const htmlContent = `<div style="font-family:sans-serif;padding:20px;max-width:600px;margin:auto;background:#18181b;color:#f4f4f5;border-radius:12px;">
      <h2 style="color:#f97316;">${subject}</h2>
      <p style="white-space:pre-wrap;line-height:1.6;">${textContent}</p>
      <div style="margin-top:24px;">
        <a href="${data.reset_link}" style="background:#f97316;color:#fff;padding:10px 20px;text-decoration:none;border-radius:6px;font-weight:bold;display:inline-block;">Reset Password</a>
      </div>
      <hr style="border:0;border-top:1px solid #27272a;margin:20px 0;"/>
      <p style="font-size:12px;color:#a1a1aa;">GIDIX OpenClaw Security Gateway</p>
    </div>`;

    // Send in background
    setImmediate(async () => {
      try {
        await sendBrevoEmail({
          to: user.email,
          subject,
          htmlContent,
          textContent,
          kind: 'password_changed',
          userName,
        });
      } catch (err) {
        console.warn(`[email] password_changed send error: ${err.message}`);
      }
    });
  } catch (err) {
    console.warn(`[email] triggerPasswordChangedEmail error: ${err.message}`);
  }
}
