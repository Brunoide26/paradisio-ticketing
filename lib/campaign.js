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
// Más estricto que el de arriba: lo que Resend acepta en `to`. Una sola
// dirección mal escrita hace que Resend rechace la tanda completa.
const STRICT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9_%+-])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,24}$/;
function sendable(email) { return STRICT_RE.test(email) && !email.includes('..'); }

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
    from: 'Paradisio Beats <info@paradisioclub.com>',
    replyTo: 'info@paradisioclub.com',
    subject: 'Te invitamos a Paradisio Beats',
    preheader: 'Paradisio Beats · jueves 03 de diciembre, 10 PM · Bolognesi 660, Barranco.',
    instagram: 'https://www.instagram.com/paradisiobeats/',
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
  const F = "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;font-weight:300;";
  const hi = firstName ? `Hola ${esc(firstName)},` : 'Hola,';
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#000000;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(c.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000000;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
<tr><td align="center" style="padding:0 0 30px;"><img src="${SITE_URL}/email/paradisio-beats-logo-white.png" width="170" alt="Paradisio Beats" style="display:block;width:170px;height:auto;border:0;"></td></tr>
<tr><td style="${F}color:#F4F0EA;font-size:16px;line-height:1.65;padding:0 4px 26px;">
<p style="margin:0 0 16px;">${hi}</p>
<p style="margin:0 0 16px;"><strong style="font-weight:600;color:#FFFFFF;">Paradisio Beats</strong> presenta <strong style="font-weight:600;color:#FFFFFF;">¿Quién mató a Giorgio Moroder?</strong> en <strong style="font-weight:600;color:#FFFFFF;">Casa Bulbo</strong>, <strong style="font-weight:600;color:#FFFFFF;">mañana jueves 03 de diciembre</strong>.</p>
<p style="margin:0;">Te invitamos a una noche para reencontrarnos con los orígenes del house, el disco y los sonidos que lo empezaron todo.</p>
</td></tr>
<tr><td style="padding:0 4px;"><div style="border-top:1px solid #3a3634;height:1px;line-height:1px;font-size:1px;">&nbsp;</div></td></tr>
<tr><td style="${F}color:#F4F0EA;font-size:15px;line-height:1.7;padding:22px 4px 24px;">
<strong style="font-weight:600;color:#FFFFFF;">Fecha</strong><br>Jueves 03 de diciembre · 10 PM<br><br>
<strong style="font-weight:600;color:#FFFFFF;">Lugar</strong><br>Casa Bulbo · Bolognesi 660, Barranco
</td></tr>
<tr><td align="center" style="padding:0 0 30px;"><a href="${c.url}" style="display:inline-block;background:#F4F0EA;color:#0A0909;${F}font-weight:600;font-size:15px;letter-spacing:.3px;text-decoration:none;padding:13px 34px;border-radius:999px;">Canjea tu entrada</a></td></tr>
<tr><td style="padding:0 4px;"><div style="border-top:1px solid #3a3634;height:1px;line-height:1px;font-size:1px;">&nbsp;</div></td></tr>
<tr><td align="center" style="padding:30px 0 10px;"><a href="${c.instagram}"><img src="${SITE_URL}/email/beats-post-0312.jpg" width="340" alt="Paradisio Beats · ¿Quién mató a Giorgio Moroder? · Jueves 03 de diciembre, 10 PM · Bolognesi 660, Barranco · Casa Bulbo" style="display:block;width:340px;max-width:100%;height:auto;border:0;border-radius:14px;"></a></td></tr>
<tr><td align="center" style="${F}font-size:13px;color:#8C877F;padding:0 0 30px;">Síguenos en <a href="${c.instagram}" style="color:#F4F0EA;font-weight:600;text-decoration:none;">@paradisiobeats</a></td></tr>
<tr><td style="border-top:1px solid #2a2726;${F}font-size:12px;line-height:1.6;color:#6f6a64;padding:16px 4px 0;">
Te escribimos porque te registraste en una fecha de Paradisio. Paradisio · Barranco, Lima · <a href="mailto:info@paradisioclub.com" style="color:#8C877F;">info@paradisioclub.com</a><br>
<a href="${unsubUrl(email)}" style="color:#8C877F;">No quiero recibir más correos de Paradisio</a>
</td></tr>
</table></td></tr></table></body></html>`;
}

function renderText(c, { firstName, email }) {
  if (c.personal) return renderPersonalText(c, { firstName, email });
  return `${firstName ? 'Hola ' + firstName + ',' : 'Hola,'}

Paradisio Beats presenta ¿Quién mató a Giorgio Moroder? en Casa Bulbo, mañana jueves 03 de diciembre.

Te invitamos a una noche para reencontrarnos con los orígenes del house, el disco y los sonidos que lo empezaron todo.

Canjea tu entrada: ${c.url}

Jueves 03 dic · 10 PM · Bolognesi 660, Barranco
Instagram: ${c.instagram}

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
    if (!sendable(email) || unsub.has(email) || byEmail.has(email) || (c.exclude || []).includes(email)) continue;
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
  const bad = new Set((await redis.smembers(`campaign:${c.id}:bad`)) || []);
  people.splice(0, people.length, ...people.filter((p) => !bad.has(p.email)));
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isRate = (e) => !!e && (e.statusCode === 429 || /too many|rate.?limit/i.test(String(e.message || e.name || e)));
// Resend permite ~2 llamadas por segundo: se espera entre llamadas y, si
// igual responde 429, se reintenta con más pausa.
async function withRetry(fn) {
  for (let attempt = 0; ; attempt++) {
    const r = await fn();
    if (!isRate(r.error) || attempt >= 4) return r;
    await sleep(1500 * (attempt + 1));
  }
}

async function sendPending(c, { maxPerRun = 200 } = {}) {
  const { people } = await audience(c);
  const key = `campaign:${c.id}:sent`;
  const badKey = `campaign:${c.id}:bad`;
  const sent = new Set((await redis.smembers(key)) || []);
  const bad = new Set((await redis.smembers(badKey)) || []);
  const todo = people.filter((p) => !sent.has(p.email) && !bad.has(p.email)).slice(0, maxPerRun);
  let ok = 0; const errors = [];
  for (let i = 0; i < todo.length; i += 100) {
    const chunk = todo.slice(i, i + 100);
    if (i) await sleep(700);
    const { error } = await withRetry(() => resend.batch.send(chunk.map((p) => message(c, p))));
    if (!error) {
      await redis.sadd(key, ...chunk.map((p) => p.email));
      ok += chunk.length;
      continue;
    }
    // Si la tanda falla (p. ej. una dirección que Resend no acepta), se
    // manda uno por uno: las que fallan por formato quedan marcadas y no se
    // reintentan; cualquier otro error corta el envío.
    for (const p of chunk) {
      await sleep(550);
      const r = await withRetry(() => resend.emails.send(message(c, p)));
      if (!r.error) { await redis.sadd(key, p.email); ok++; continue; }
      const msg = String(r.error.message || r.error);
      if (/invalid|`to`|format/i.test(msg)) { await redis.sadd(badKey, p.email); continue; }
      errors.push(msg); break;
    }
    if (errors.length) break;
  }
  const st = await status(c);
  return { sentNow: ok, errors, ...st };
}

async function unsubscribe(email) { await redis.sadd(UNSUB_KEY, String(email).toLowerCase()); }

module.exports = { sendable, CAMPAIGNS, status, sendTest, sendPending, unsubscribe, validUnsub, renderHtml };
