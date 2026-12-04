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
  'club-2026-12-05-invitados': {
    id: 'club-2026-12-05-invitados',
    name: 'Paradisio Club · 4 invitaciones (sáb 5 dic)',
    kind: 'list',           // la base es una lista de correos que se carga en el admin
    perPerson: 4,           // invitaciones por correo (de la casa)
    tier: 'free',           // Free Entry (no VIP)
    render: 'club',
    from: 'Paradisio Club <info@paradisioclub.com>',
    replyTo: 'info@paradisioclub.com',
    subject: 'Sábado 05/12 | Invitación Opening Paradisio Club',
    preheader: 'Este sábado abrimos Paradisio Club. Tus 4 invitaciones adentro.',
    instagram: 'https://www.instagram.com/paradisioclub/',
  },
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

function renderHtml(c, { firstName, email, codes }) {
  if (c.render === 'club') return renderClubHtml(c, { firstName, email, codes });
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

function renderText(c, { firstName, email, codes }) {
  if (c.render === 'club') return renderClubText(c, { firstName, email, codes });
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


// --- Paradisio Club: invitación con 4 links (estilo carta, texto primero,
// pensado para caer en Principal). Sin hora límite ni edad.
function clubFacts() {
  const T = require('./tickets');
  return { address: T.EVENT_ADDRESS, maps: T.EVENT_MAPS_URL, doors: process.env.DOORS_OPEN_LABEL || '11:00 p.m.', dress: process.env.DRESS_CODE || 'Sport Elegante' };
}
function renderClubHtml(c, { firstName, email, codes }) {
  const f = clubFacts();
  const F = "font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;";
  const B = 'font-weight:600;color:#FFFFFF;';
  const rule = '<tr><td style="padding:0;"><div style="border-top:1px solid #3a3634;height:1px;line-height:1px;font-size:1px;">&nbsp;</div></td></tr>';
  const list = (codes && codes.length ? codes : Array.from({ length: c.perPerson || 4 }, () => 'XXXXXX'))
    .map((code, i) => `Invitado #${i + 1}: <a href="${SITE_URL}/i/${code}" style="color:#F4F0EA;text-decoration:underline;">paradisioclub.com/i/${code}</a>`).join('<br>');
  return `<!DOCTYPE html>
<html lang="es"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"><title>${esc(c.subject)}</title></head>
<body style="margin:0;padding:0;background:#000000;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(c.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#000000;"><tr><td align="center" style="padding:36px 18px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
<tr><td align="center" style="padding:0 0 30px;"><img src="${SITE_URL}/paradisio-logo.png" width="150" alt="Paradisio" style="display:block;width:150px;height:auto;border:0;"></td></tr>
<tr><td style="${F}font-size:22px;${B}padding:0 0 22px;">Sábado 05/12</td></tr>
${rule}
<tr><td style="${F}font-weight:300;color:#F4F0EA;font-size:16px;line-height:1.65;padding:22px 0;">
<p style="margin:0 0 16px;">${firstName ? 'Hola ' + esc(firstName) + ',' : 'Hola,'}</p>
<p style="margin:0 0 16px;">Este <strong style="${B}">sábado 5 de diciembre</strong> abrimos <strong style="${B}">Paradisio Club</strong> y queremos que nos acompañes.</p>
<p style="margin:0;">Te dejamos <strong style="${B}">4 invitaciones</strong>, una por persona. Cada invitado se registra en su link y le llega su <strong style="${B}">QR personal</strong> al correo, que se pide en la puerta.</p>
</td></tr>
${rule}
<tr><td style="${F}font-weight:300;color:#F4F0EA;font-size:15px;line-height:1.8;padding:22px 0;">
<strong style="${B}">Tus invitaciones</strong><br>${list}
</td></tr>
${rule}
<tr><td style="${F}font-weight:300;color:#F4F0EA;font-size:15px;line-height:1.7;padding:22px 0;">
<strong style="${B}">Dirección</strong><br><a href="${f.maps}" style="color:#F4F0EA;text-decoration:none;">${esc(f.address)}</a><br><br>
<strong style="${B}">Puertas</strong><br>${esc(f.doors)}<br><br>
<strong style="${B}">Dress code</strong><br>${esc(f.dress)}
</td></tr>
${rule}
<tr><td style="${F}font-weight:300;font-size:12px;line-height:1.6;color:#6f6a64;padding:18px 0 0;">
Paradisio · Barranco, Lima · <a href="mailto:info@paradisioclub.com" style="color:#8C877F;">info@paradisioclub.com</a><br>
<a href="${unsubUrl(email)}" style="color:#8C877F;">No quiero recibir más correos de Paradisio</a>
</td></tr>
</table></td></tr></table></body></html>`;
}
function renderClubText(c, { firstName, email, codes }) {
  const f = clubFacts();
  const list = (codes || []).map((code, i) => `Invitado #${i + 1}: ${SITE_URL}/i/${code}`).join('\n');
  return `Sábado 05/12

${firstName ? 'Hola ' + firstName + ',' : 'Hola,'}

Este sábado 5 de diciembre abrimos Paradisio Club y queremos que nos acompañes.

Te dejamos 4 invitaciones, una por persona. Cada invitado se registra en su link y le llega su QR personal al correo, que se pide en la puerta.

Tus invitaciones
${list}

Dirección: ${f.address}
Puertas: ${f.doors}
Dress code: ${f.dress}

Paradisio · Barranco, Lima · info@paradisioclub.com
Para no recibir más correos: ${unsubUrl(email)}`;
}

function firstNameOf(name) {
  const w = String(name || '').trim().split(/\s+/)[0] || '';
  return w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : '';
}

// Base única (por correo) de las fechas de origen, sin anulados ni bajas.
async function audience(c) {
  if (c.kind === 'list') {
    const unsub = new Set(((await redis.smembers(UNSUB_KEY)) || []).map((e) => String(e).toLowerCase()));
    const list = ((await redis.smembers(`campaign:${c.id}:list`)) || []).map((e) => String(e).trim().toLowerCase());
    const given = (await redis.get(`campaign:${c.id}:names`)) || {};
    // Nombre: el que vino con la lista; si no, el de su registro más reciente en la web.
    const { listAllTickets } = require('./tickets');
    const known = new Map();
    (await listAllTickets()).filter((t) => t.email && t.name).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
      .forEach((t) => known.set(String(t.email).trim().toLowerCase(), t.name));
    const people = [...new Set(list)].filter((e) => sendable(e) && !unsub.has(e)).sort()
      .map((email) => ({ email, firstName: firstNameOf(given[email] || known.get(email) || '') }));
    return { people, unsubscribed: unsub.size };
  }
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

// Lista de correos de una campaña 'list' (se reemplaza entera).
// Acepta un correo por línea, opcionalmente con nombre: "Ana Pérez <ana@x.com>",
// "Ana Pérez, ana@x.com" o "ana@x.com Ana Pérez".
async function setList(c, raw) {
  const names = {};
  const emails = [];
  for (const line of String(raw || '').split(/\n+/)) {
    const found = line.match(/[^\s<>,;"']+@[^\s<>,;"']+/g) || [];
    const rest = line.replace(/[^\s<>,;"']+@[^\s<>,;"']+/g, ' ').replace(/[<>,;"'\t]/g, ' ').replace(/\s+/g, ' ').trim();
    for (const f of found) {
      const e = f.trim().toLowerCase(); emails.push(e);
      if (rest && found.length === 1 && !/\d/.test(rest)) names[e] = rest;
    }
  }
  await redis.set(`campaign:${c.id}:names`, names);
  const uniq = [...new Set(emails)];
  const valid = uniq.filter(sendable);
  const invalid = uniq.filter((e) => !sendable(e));
  await redis.del(`campaign:${c.id}:list`);
  if (valid.length) await redis.sadd(`campaign:${c.id}:list`, ...valid);
  return { saved: valid.length, invalid };
}
async function getList(c) { return ((await redis.smembers(`campaign:${c.id}:list`)) || []).sort(); }

// Invitaciones VIP de la casa por persona: se crean una sola vez y se
// guardan, así un reenvío o una prueba repetida mandan los mismos códigos.
async function ensureCodes(c, p) {
  if (!c.perPerson) return p;
  const tier = c.tier || 'vip';
  const key = `campaign:${c.id}:codes:${tier}`;
  let codes = await redis.get(`${key}:${p.email}`);
  if (!Array.isArray(codes) || codes.length < c.perPerson) {
    const { generateVipInvites } = require('./promoter-portal');
    // Si ya tenía códigos de otro tipo (pruebas anteriores), se anulan.
    const old = await redis.get(`campaign:${c.id}:codes:${p.email}`);
    if (Array.isArray(old)) {
      for (const oc of old) { const inv = await redis.get('invite:' + oc); if (inv && !inv.ticketId && !inv.revoked) await redis.set('invite:' + oc, { ...inv, revoked: true }); }
      await redis.del(`campaign:${c.id}:codes:${p.email}`);
    }
    const made = await generateVipInvites({ code: 'PARADISIO', name: 'Paradisio Club' }, c.perPerson, { issuedBy: 'CAMPAIGN:' + c.id, house: true, tier });
    codes = made.map((m) => m.code);
    await redis.set(`${key}:${p.email}`, codes);
  }
  return { ...p, codes };
}

// Seguimiento de una campaña con invitaciones: por cada correo de la lista,
// sus links y quién usó cada uno (nombre, si le llegó el QR, si entró).
async function tracking(c) {
  if (!c.perPerson) return { rows: [] };
  const tier = c.tier || 'vip';
  const emails = await getList(c);
  const sent = new Set((await redis.smembers(`campaign:${c.id}:sent`)) || []);
  const codesBy = emails.length ? await redis.mget(...emails.map((e) => `campaign:${c.id}:codes:${tier}:${e}`)) : [];
  const allCodes = codesBy.flatMap((x) => (Array.isArray(x) ? x : []));
  const invites = new Map();
  for (let i = 0; i < allCodes.length; i += 200) {
    const chunk = allCodes.slice(i, i + 200);
    (await redis.mget(...chunk.map((k) => 'invite:' + k))).forEach((inv, j) => { if (inv) invites.set(chunk[j], inv); });
  }
  const tids = [...invites.values()].filter((i) => i.ticketId).map((i) => i.ticketId);
  const tickets = new Map();
  for (let i = 0; i < tids.length; i += 200) {
    (await redis.mget(...tids.slice(i, i + 200).map((t) => 'ticket:' + t))).forEach((t) => { if (t) tickets.set(t.id, t); });
  }
  const rows = emails.map((email, idx) => {
    const codes = Array.isArray(codesBy[idx]) ? codesBy[idx] : [];
    const guests = codes.map((code) => {
      const inv = invites.get(code) || {};
      const t = inv.ticketId ? tickets.get(inv.ticketId) : null;
      return {
        code,
        status: inv.revoked ? 'anulado' : !t ? 'sin_usar' : t.voided ? 'anulado' : t.checkedIn ? 'entro' : t.emailStatus === 'failed' || t.emailStatus === 'bounced' ? 'correo_fallo' : 'qr_enviado',
        name: t ? t.name : null, guestEmail: t ? t.email : null,
        registeredAt: t ? t.createdAt : null, checkedInAt: t && t.checkedIn ? t.checkedInAt || null : null,
      };
    });
    return { email, emailSent: sent.has(email), guests };
  });
  const flat = rows.flatMap((r) => r.guests);
  return {
    rows,
    totals: {
      correos: rows.length, enviados: rows.filter((r) => r.emailSent).length,
      links: flat.length, usados: flat.filter((g) => g.name).length, entraron: flat.filter((g) => g.status === 'entro').length,
      correosConAlguien: rows.filter((r) => r.guests.some((g) => g.name)).length,
    },
  };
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
  let firstName = 'Bruno';
  if (c.kind === 'list') {
    const given = (await redis.get(`campaign:${c.id}:names`)) || {};
    const { listAllTickets } = require('./tickets');
    const t = (await listAllTickets()).filter((x) => String(x.email || '').trim().toLowerCase() === email && x.name)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
    firstName = firstNameOf(given[email] || (t && t.name) || '');
  }
  const p = await ensureCodes(c, { email, firstName });
  const { error } = await resend.emails.send(message(c, p));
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
    const chunk = [];
    for (const p of todo.slice(i, i + 100)) chunk.push(await ensureCodes(c, p));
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

module.exports = { sendable, setList, getList, tracking, CAMPAIGNS, status, sendTest, sendPending, unsubscribe, validUnsub, renderHtml };
