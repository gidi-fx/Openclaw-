import fetch from 'node-fetch';

const recentEmails = new Map(); // key: `${kind}:${to}`, value: timestamp

function maskEmail(email) {
  if (!email || typeof email !== 'string') return 'unknown';
  const parts = email.split('@');
  if (parts.length !== 2) return '***';
  const name = parts[0];
  const domain = parts[1];
  const maskedName = name.length <= 2 ? name[0] + '*' : name.slice(0, 2) + '*'.repeat(name.length - 2);
  return `${maskedName}@${domain}`;
}

export async function sendBrevoEmail({ to, subject, htmlContent, textContent, kind = 'welcome', userName = '' }) {
  if (!to || !to.includes('@')) {
    console.warn(`[email] kind=${kind} to=invalid status=400 messageId=none ok=false error="Invalid recipient email"`);
    return { ok: false, error: 'Invalid recipient email' };
  }

  // Deduplication: skip duplicate of the same kind to the same user within 60 seconds
  const dedupKey = `${kind}:${to.toLowerCase().trim()}`;
  const lastSent = recentEmails.get(dedupKey) || 0;
  const now = Date.now();
  if (now - lastSent < 60 * 1000) {
    console.log(`[email] kind=${kind} to=${maskEmail(to)} status=304 messageId=skipped_dedup ok=true (skipped duplicate within 60s)`);
    return { ok: true, skipped: true };
  }
  recentEmails.set(dedupKey, now);

  const apiKey = process.env.BREVO_API_KEY || process.env.BREVO_KEY || '';
  const senderEmail = process.env.MY_MAIN_EMAIL || process.env.BREVO_SENDER_EMAIL || 'noreply@gidix.ai';
  const senderName = process.env.BREVO_SENDER_NAME || 'GIDIX OpenClaw';

  if (!apiKey) {
    console.warn(`[email] kind=${kind} to=${maskEmail(to)} status=0 messageId=none ok=false error="Missing BREVO_API_KEY"`);
    return { ok: false, error: 'Missing BREVO_API_KEY' };
  }

  const payload = {
    sender: { name: senderName, email: senderEmail },
    to: [{ email: to, name: userName || to.split('@')[0] }],
    subject: subject || 'Notification from GIDIX',
    htmlContent: htmlContent || `<p>${textContent || ''}</p>`,
    textContent: textContent || subject,
  };

  let lastStatus = 0;
  let lastError = null;
  let messageId = 'none';
  let success = false;

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'accept': 'application/json',
          'api-key': apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
        timeout: 15000,
      });

      lastStatus = res.status;
      const responseText = await res.text();
      let data = {};
      try {
        data = JSON.parse(responseText);
      } catch {
        data = { raw: responseText };
      }

      if (res.ok) {
        messageId = data.messageId || data.message_id || 'sent';
        success = true;
        console.log(`[email] kind=${kind} to=${maskEmail(to)} status=${lastStatus} messageId=${messageId} ok=true`);
        return { ok: true, status: lastStatus, messageId };
      } else {
        lastError = data;
        console.warn(`[email] kind=${kind} to=${maskEmail(to)} status=${lastStatus} messageId=none ok=false error=${JSON.stringify(data)} (attempt ${attempt}/3)`);
      }
    } catch (err) {
      lastError = { message: err.message };
      lastStatus = err.status || 500;
      console.warn(`[email] kind=${kind} to=${maskEmail(to)} status=${lastStatus} messageId=none ok=false error=${JSON.stringify(err.message)} (attempt ${attempt}/3)`);
    }

    if (attempt < 3) {
      await new Promise((r) => setTimeout(r, attempt * 500)); // short backoff: 500ms, 1000ms
    }
  }

  console.error(`[email] kind=${kind} to=${maskEmail(to)} status=${lastStatus} messageId=none ok=false error=${JSON.stringify(lastError)}`);
  return { ok: false, status: lastStatus, error: lastError };
}
