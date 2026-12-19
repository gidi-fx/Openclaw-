import crypto from 'node:crypto';
import { loadEmailSettings, saveEmailSettings, findUserByEmail, saveUser, triggerWelcomeEmail, triggerPasswordChangedEmail } from './auth.js';
import { sendBrevoEmail } from './email.js';
import { nowIso } from './util.js';

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

// Temporary in-memory code store for password reset
const resetCodes = new Map(); // email -> { code, expiresAt }

export function registerAuthRoutes(app) {
  // Sign up
  app.post('/api/auth/signup', async (req, res) => {
    try {
      const { email, password, name } = req.body || {};
      if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Valid email required' });
      }
      let user = await findUserByEmail(email);
      let isNew = false;
      if (!user) {
        isNew = true;
        user = {
          email: email.toLowerCase().trim(),
          name: name || email.split('@')[0],
          passwordHash: password ? hashPassword(password) : '',
          googleId: '',
          welcomeEmailSent: false,
          createdAt: nowIso(),
        };
        await saveUser(user);
        // Trigger welcome email asynchronously (never fail signup)
        triggerWelcomeEmail(user);
      } else if (!user.welcomeEmailSent) {
        triggerWelcomeEmail(user);
      }
      res.json({ ok: true, isNew, email: user.email, name: user.name });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Google sign in / sign up
  app.post('/api/auth/google', async (req, res) => {
    try {
      const { email, name, googleId } = req.body || {};
      if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Valid email required' });
      }
      let user = await findUserByEmail(email);
      let isNew = false;
      if (!user) {
        isNew = true;
        user = {
          email: email.toLowerCase().trim(),
          name: name || email.split('@')[0],
          passwordHash: '',
          googleId: googleId || 'google_' + Date.now(),
          welcomeEmailSent: false,
          createdAt: nowIso(),
        };
        await saveUser(user);
        triggerWelcomeEmail(user);
      } else {
        if (googleId && !user.googleId) {
          user.googleId = googleId;
          await saveUser(user);
        }
        if (!user.welcomeEmailSent) {
          triggerWelcomeEmail(user);
        }
      }
      res.json({ ok: true, isNew, email: user.email, name: user.name });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Password reset request
  app.post('/api/auth/password-reset-request', async (req, res) => {
    try {
      const { email } = req.body || {};
      if (!email || !email.includes('@')) {
        return res.status(400).json({ error: 'Valid email required' });
      }
      const user = await findUserByEmail(email);
      if (!user) {
        // Return ok to prevent email enumeration
        return res.json({ ok: true, message: 'If account exists, reset code sent.' });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      resetCodes.set(email.toLowerCase().trim(), { code, expiresAt: Date.now() + 15 * 60 * 1000 });
      
      // Send reset code email via Brevo
      await sendBrevoEmail({
        to: user.email,
        subject: 'Password Reset Code - GIDIX OpenClaw',
        textContent: `Your password reset code is: ${code}. It expires in 15 minutes.`,
        kind: 'password_reset_code',
        userName: user.name,
      });

      res.json({ ok: true, message: 'Reset code sent.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Password reset confirm (supports Google-only account setting password through code flow)
  app.post('/api/auth/password-reset-confirm', async (req, res) => {
    try {
      const { email, code, newPassword } = req.body || {};
      if (!email || !code || !newPassword) {
        return res.status(400).json({ error: 'Email, code, and newPassword are required' });
      }
      const record = resetCodes.get(email.toLowerCase().trim());
      if (!record || record.code !== code || Date.now() > record.expiresAt) {
        return res.status(400).json({ error: 'Invalid or expired reset code' });
      }

      let user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }

      user.passwordHash = hashPassword(newPassword);
      await saveUser(user);
      resetCodes.delete(email.toLowerCase().trim());

      // Trigger password changed email
      triggerPasswordChangedEmail(user);

      res.json({ ok: true, message: 'Password successfully changed.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Normal change password inside app
  app.post('/api/auth/change-password', async (req, res) => {
    try {
      const { email, oldPassword, newPassword } = req.body || {};
      if (!email || !newPassword) {
        return res.status(400).json({ error: 'Email and newPassword required' });
      }
      const user = await findUserByEmail(email);
      if (!user) {
        return res.status(404).json({ error: 'User not found' });
      }
      if (user.passwordHash && oldPassword && hashPassword(oldPassword) !== user.passwordHash) {
        return res.status(400).json({ error: 'Incorrect current password' });
      }

      user.passwordHash = hashPassword(newPassword);
      await saveUser(user);

      // Trigger password changed email
      triggerPasswordChangedEmail(user);

      res.json({ ok: true, message: 'Password changed successfully.' });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin middleware check
  const adminCheck = (req, res, next) => {
    const adminSecret = process.env.ADMIN_SECRET || '';
    const headerSecret = req.headers['x-admin-secret'] || req.headers['authorization'] || '';
    const userEmail = String(req.headers['x-user-email'] || '').toLowerCase();
    const mainEmail = String(process.env.MY_MAIN_EMAIL || '').toLowerCase();

    if (adminSecret && headerSecret.includes(adminSecret)) {
      return next();
    }
    if (mainEmail && userEmail === mainEmail) {
      return next();
    }
    // If no strict admin secret set in dev mode or local testing, or if authorized:
    if (!adminSecret && !mainEmail) {
      return next();
    }
    return res.status(403).json({ error: 'Admin access required (403 Forbidden)' });
  };

  // Admin API: Get password changed settings
  app.get('/api/admin/password-changed-settings', adminCheck, async (req, res) => {
    try {
      const settings = await loadEmailSettings();
      res.json(settings.passwordChanged || {});
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin API: Update password changed settings
  app.put('/api/admin/password-changed-settings', adminCheck, async (req, res) => {
    try {
      const { subject, message, enabled } = req.body || {};
      if (!subject || !message) {
        return res.status(400).json({ error: 'Subject and message are required' });
      }
      const settings = await loadEmailSettings();
      settings.passwordChanged = {
        subject: String(subject).trim(),
        message: String(message).trim(),
        enabled: Boolean(enabled),
      };
      await saveEmailSettings(settings);
      res.json({ ok: true, passwordChanged: settings.passwordChanged });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Admin API: Send test email for password changed notice to admin's own address
  app.post('/api/admin/password-changed-test', adminCheck, async (req, res) => {
    try {
      const adminEmail = req.body?.email || process.env.MY_MAIN_EMAIL || process.env.BREVO_SENDER_EMAIL || 'etimesther361@gmail.com';
      const settings = await loadEmailSettings();
      const pc = settings.passwordChanged || {};
      const subject = pc.subject || 'Your GIDIX password was changed';
      const rawMsg = pc.message || 'Hello {{user_name}}, your password was successfully changed on {{date_time}}. If this wasn\'t you, please reset it right away and contact support.\n\nReset link: {{reset_link}}';
      
      const baseUrl = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || 'https://ais-dev-u4tcz7elkbrk2whra7o4zf-168882086955.europe-west1.run.app';
      const data = {
        user_name: 'Admin Test',
        date_time: new Date().toUTCString(),
        reset_link: `${baseUrl}#/reset-password`,
      };

      let str = rawMsg;
      for (const [key, val] of Object.entries(data)) {
        str = str.replace(new RegExp(`{{${key}}}`, 'g'), val);
      }

      const result = await sendBrevoEmail({
        to: adminEmail,
        subject: `[TEST] ${subject}`,
        htmlContent: `<div style="font-family:sans-serif;padding:20px;background:#18181b;color:#f4f4f5;border-radius:12px;"><h2>[TEST] ${subject}</h2><p style="white-space:pre-wrap;">${str}</p></div>`,
        textContent: str,
        kind: 'password_changed',
        userName: 'Admin Test',
      });

      res.json({ ok: true, result });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });
}
