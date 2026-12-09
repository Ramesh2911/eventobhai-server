// Mock notification adapters — swap with real SMS/Email/WhatsApp providers later.
const env = require('../config/env');

function log(channel, to, subject, body) {
  console.log(`[notify:${channel}] -> ${to} | ${subject} | ${body}`);
}

const sms = {
  async send(phone, message) {
    if (env.notifyProvider === 'mock') return log('sms', phone, 'sms', message);
    // integrate MSG91 / Twilio here
    log('sms', phone, 'sms', message);
  },
};

const email = {
  async send(to, subject, body) {
    if (env.notifyProvider === 'mock') return log('email', to, subject, body);
    // integrate nodemailer / SES here
    log('email', to, subject, body);
  },
};

const whatsapp = {
  async send(phone, message, pdfPath = null) {
    if (env.notifyProvider === 'mock') return log('whatsapp', phone, message, pdfPath || '');
    // integrate Meta WhatsApp Cloud API / Twilio here
    log('whatsapp', phone, message, pdfPath || '');
  },
};

const push = {
  async send(tokens, title, body, data = {}) {
    if (!tokens || !tokens.length) return;
    if (env.notifyProvider === 'mock') return log('push', tokens.join(','), title, body);
    // integrate FCM admin SDK here
    log('push', tokens.join(','), title, body);
  },
};

function renderTemplate(body, vars = {}) {
  return String(body || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ''));
}

async function notifyUser(userId, templateCode, channel, vars = {}, titleFallback = '') {
  const { query } = require('../config/db');
  try {
    const tpl = await getOneSafe('SELECT subject, body FROM notification_templates WHERE code=? AND channel=? AND is_active=1', [
      templateCode,
      channel,
    ]);
    const subject = renderTemplate(tpl ? tpl.subject : titleFallback || templateCode, vars);
    const body = renderTemplate(tpl ? tpl.body : '', vars);
    // store in-app
    await query('INSERT INTO notifications (user_id, title, body, data) VALUES (?,?,?,?)', [
      userId,
      subject,
      body,
      JSON.stringify(vars),
    ]);
    const user = await getOneSafe('SELECT phone, email FROM users WHERE id=?', [userId]);
    if (!user) return;
    if (channel === 'sms') await sms.send(user.phone, body || subject);
    if (channel === 'email') await email.send(user.email || user.phone + '@eventobhai.local', subject, body);
    if (channel === 'whatsapp') await whatsapp.send(user.phone, `${subject}\n${body}`);
  } catch (e) {
    console.error('[notify] error:', e.message);
  }
}

async function getOneSafe(sql, params) {
  const { getOne } = require('../config/db');
  try {
    return await getOne(sql, params);
  } catch {
    return null;
  }
}

module.exports = { sms, email, whatsapp, push, renderTemplate, notifyUser };
