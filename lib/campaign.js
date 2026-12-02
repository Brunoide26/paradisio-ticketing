// Campañas de correo a la base de una fecha pasada (ej. invitación de
// Paradisio Beats a la base de la Apertura). Va por la API de Resend en
// tandas de 100 (batch), desde un remitente propio, con link de baja y
// cabeceras List-Unsubscribe (ayudan a no caer en spam).
//
// - Idempotente: cada correo enviado queda en campaign:{id}:sent; si se
//   vuelve a apretar "Enviar", sólo sale a los que faltan.
// - Quien se da de baja queda en mkt:unsub y no recibe más campañas.
// - No toca los correos de QR de Paradisio Club (son envíos aparte).

const crypto = require('crypto');
const { Resend } = require('resend');
const { redis } = require('./tickets');
const { eventIdOfTicket } = require('./events');

const resend = new Resend(process.env.RESEND_API_KEY);
const SITE_URL = (process.env.SITE_URL || 'https://paradisioclub.com').replace(/\/$/, '');
const UNSUB_KEY = 'mkt:unsub';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function secret() { return process.env.UNSUB_SECRET || process.env.RESEND_API_KEY || 'paradisio'; }
function unsubToken(email) {
  return crypto.createHmac('sha256', secret()).update(String(email).toLowerCase()).digest('hex').slice(0, 24);
}
function unsubUrl(email) {
  return `${SITE_URL}/api/baja?e=${encodeURIComponent(email)}&t=${unsubToken(email)}`;
}
function validUnsub(email, token) {
  if (!email || !token) return false;
  const a = Buffer.from(unsubToken(email)), b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const CAMPAIGNS = {
  'beats-2026-12-03': {
    id: 'beats-2026-12-03',
    name: 'Paradisio Beats · Casa Bulbo (jue 3 dic)',
    sourceEvents: ['2026-08-28'],
    from: 'Bruno de Paradisio <bruno@paradisioclub.com>',
    replyTo: 'info@paradisioclub.com',
    subject: 'Tu invitación para Paradisio Beats en Casa Bulbo',
    personal: true,
    preheader: 'Este jueves 3 de diciembre, 10 PM · Bolognesi 660, Barranco.',
    url: 'https://tickets.bulbo.pe?cod=PARADIS',
    exclude: ['ivanbenito52@gmail.com'],
  },
};

function esc(s) { return String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

// Versión "personal": texto simple, sin imágenes ni botones, un solo link.
// Gmail la clasifica más seguido en Principal que la versión con flyer.
function renderPersonalHtml(c, { firstName, email }) {
  const hi = firstName ? `Hola ${esc(firstName)},` : 'Hola,';
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;">
<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#222;max-width:560px;padding:16px;">
<p>${hi}</p>
<p>Soy Bruno, de Paradisio. Te escribo porque estuviste en nuestra apertura en agosto.</p>
<p>Este jueves 3 de diciembre tocamos con Sandro en Casa Bulbo (Bolognesi 660, Barranco) desde las 10 PM. Es la primera fecha de Paradisio Beats, nuestra noche de electrónica: ¿Quién mató a Giorgio Moroder?</p>
<p>Te dejo tu invitación para registrarte, con el código PARADIS:<br><a href="${c.url}">${c.url.replace(/^https?:\/\//, '')}</a></p>
<p>Ojalá te vea ahí.</p>
<p>Bruno</p>
<p style="font-size:12px;color:#888;margin-top:28px;">Si no quieres recibir más correos de Paradisio, <a href="${unsubUrl(email)}" style="color:#888;">avísame aquí</a>.</p>
</div></body></html>`;
}
function renderPersonalText(c, { firstName, email }) {
  return `${firstName ? 'Hola ' + firstName + ',' : 'Hola,'}

Soy Bruno, de Paradisio. Te escribo porque estuviste en nuestra apertura en agosto.

Este jueves 3 de diciembre tocamos con Sandro en Casa Bulbo (Bolognesi 660, Barranco) desde las 10 PM. Es la primera fecha de Paradisio Beats, nuestra noche de electrónica: ¿Quién mató a Giorgio Moroder?

Te dejo tu invitación para registrarte, con el código PARADIS:
${c.url}

Ojalá te vea ahí.

Bruno

Si no quieres recibir más correos de Paradisio: ${unsubUrl(email)}`;
}

function renderHtml(c, { firstName, email }) {
  if (c.personal) return renderPersonalHtml(c, { firstName, email });
  const hi = firstName ? `Hola ${esc(firstName)},` : 'Hola,';
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#0A0909;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(c.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0A0909;"><tr><td align="center" style="padding:28px 14px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
<tr><td align="center" style="padding:6px 0 22px;"><img src="${SITE_URL}/email/paradisio-beats-logo-white.png" width="220" alt="Paradisio Beats" style="display:block;width:220px;height:auto;border:0;"></td></tr>
<tr><td style="font-family:Helvetica,Arial,sans-serif;color:#F4F0EA;font-size:16px;line-height:1.55;padding:0 6px 18px;">
<p style="margin:0 0 14px;">${hi}</p>
<p style="margin:0 0 14px;">Estuviste en la apertura de Paradisio. Este <strong>jueves 3 de diciembre</strong> llevamos <strong>Paradisio Beats</strong>, nuestra noche de electrónica, a <strong>Casa Bulbo</strong>: <em>¿Quién mató a Giorgio Moroder?</em></p>
<p style="margin:0;">Tunes: Bruno Espinoza &amp; Sandro Rodriguez.</p>
</td></tr>
<tr><td align="center" style="padding:4px 0 22px;"><a href="${c.url}" style="display:inline-block;background:#F4F0EA;color:#0A0909;font-family:Helvetica,Arial,sans-serif;font-size:15px;font-weight:bold;text-decoration:none;padding:14px 30px;border-radius:999px;">Regístrate aquí</a>
<p style="margin:10px 0 0;font-family:Helvetica,Arial,sans-serif;font-size:13px;color:#8C877F;">Código de invitación: <strong style="color:#F4F0EA;letter-spacing:1px;">PARADIS</strong></p></td></tr>
<tr><td style="padding:0 0 22px;"><a href="${c.url}"><img src="${SITE_URL}/email/beats-flyer-0312.jpg" width="560" alt="Paradisio Beats · ¿Quién mató a Giorgio Moroder? · Jueves 3 de diciembre, 10 PM · Bolognesi 660, Barranco · Casa Bulbo" style="display:block;width:100%;max-width:560px;height:auto;border:0;border-radius:6px;"></a></td></tr>
<tr><td style="font-family:Helvetica,Arial,sans-serif;font-size:14px;line-height:1.6;color:#F4F0EA;padding:0 6px 26px;">
<strong>Jueves 3 de diciembre · 10 PM</strong><br>Casa Bulbo · Bolognesi 660, Barranco
</td></tr>
<tr><td style="border-top:1px solid #2a2726;font-family:Helvetica,Arial,sans-serif;font-size:12px;line-height:1.6;color:#6f6a64;padding:16px 6px 0;">
Te escribimos porque te registraste en una fecha de Paradisio. Paradisio · Barranco, Lima · <a href="mailto:info@paradisioclub.com" style="color:#8C877F;">info@paradisioclub.com</a><br>
<a href="${unsubUrl(email)}" style="color:#8C877F;">No quiero recibir más correos de Paradisio</a>
</td></tr>
</table></td></tr></table></body></html>`;
}

function renderText(c, { firstName, email }) {
  if (c.personal) return renderPersonalText(c, { firstName, email });
  return `${firstName ? 'Hola ' + firstName + ',' : 'Hola,'}

Estuviste en la apertura de Paradisio. Este jueves 3 de diciembre llevamos Paradisio Beats, nuestra noche de electrónica, a Casa Bulbo: ¿Quién mató a Giorgio Moroder?
Tunes: Bruno Espinoza & Sandro Rodriguez.

Regístrate aquí: ${c.url}
Código de invitación: PARADIS

Jueves 3 de diciembre · 10 PM
Casa Bulbo · Bolognesi 660, Barranco

Paradisio · Barranco, Lima · info@paradisioclub.com
Para no recibir más correos: ${unsubUrl(email)}`;
}

function firstNameOf(name) {
  const w = String(name || '').trim().split(/\s+/)[0] || '';
  return w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '';
}

// Base única (por correo) de las fechas de origen, sin anulados ni bajas.
async function audience(c) {
  const { listAllTickets } = require('./tickets');
  const all = await listAllTickets();
  const unsub = new Set(((await redis.smembers(UNSUB_KEY)) || []).map((e) => String(e).toLowerCase()));
  const byEmail = new Map();
  for (const t of all) {
    if (t.voided || !c.sourceEvents.includes(eventIdOfTicket(t))) continue;
    const email = String(t.email || '').trim().toLowerCase();
    if (!EMAIL_RE.test(email) || unsub.has(email) || byEmail.has(email) || (c.exclude || []).includes(email)) continue;
    byEmail.set(email, { email, firstName: firstNameOf(t.name) });
  }
  return { people: [...byEmail.values()], unsubscribed: unsub.size };
}

function message(c, p) {
  return {
    from: c.from, to: p.email, reply_to: c.replyTo, subject: c.subject,
    html: renderHtml(c, p), text: renderText(c, p),
    headers: { 'List-Unsubscribe': `<${unsubUrl(p.email)}>, <mailto:info@paradisioclub.com?subject=baja>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    tags: [{ name: 'campaign', value: c.id.replace(/[^a-zA-Z0-9_-]/g, '_') }],
  };
}

async function status(c) {
  const { people, unsubscribed } = await audience(c);
  const sent = new Set((await redis.smembers(`campaign:${c.id}:sent`)) || []);
  return { id: c.id, name: c.name, subject: c.subject, url: c.url, total: people.length, sent: people.filter((p) => sent.has(p.email)).length, pending: people.filter((p) => !sent.has(p.email)).length, unsubscribed };
}

async function sendTest(c, to) {
  const email = String(to || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new Error('invalid_email');
  const { error } = await resend.emails.send(message(c, { email, firstName: 'Bruno' }));
  if (error) throw new Error(error.message || 'send_failed');
  return { ok: true };
}

// Manda a los que faltan, de a 100 por llamada, con tope por request
// (para no pasar el tiempo de la función). Se puede volver a llamar.
async function sendPending(c, { maxPerRun = 800 } = {}) {
  const { people } = await audience(c);
  const key = `campaign:${c.id}:sent`;
  const sent = new Set((await redis.smembers(key)) || []);
  const todo = people.filter((p) => !sent.has(p.email)).slice(0, maxPerRun);
  let ok = 0; const errors = [];
  for (let i = 0; i < todo.length; i += 100) {
    const chunk = todo.slice(i, i + 100);
    const { error } = await resend.batch.send(chunk.map((p) => message(c, p)));
    if (error) { errors.push(error.message || String(error)); break; }
    await redis.sadd(key, ...chunk.map((p) => p.email));
    ok += chunk.length;
  }
  const st = await status(c);
  return { sentNow: ok, errors, ...st };
}

async function unsubscribe(email) { await redis.sadd(UNSUB_KEY, String(email).toLowerCase()); }

module.exports = { CAMPAIGNS, status, sendTest, sendPending, unsubscribe, validUnsub, renderHtml };
