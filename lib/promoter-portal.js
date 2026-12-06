// Portal de promotores (paradisioclub.com/promotor).
//
// Cada promotor entra con usuario y contraseña y genera sus propios códigos
// de invitación, uno por invitado, hasta su cupo de la fecha (80 por defecto;
// el admin lo sube). El invitado abre el link del código, se registra con
// todos sus datos y queda PENDIENTE: el QR sale cuando el admin lo aprueba
// ("Enviar QRs pendientes"). El promotor ve sus códigos, quién se registró
// con cada uno y si ya se le mandó el QR; nunca ve DNI, correo ni celular,
// ni si su invitado entró (eso sólo lo ve el admin).
//
// Llaves en Redis:
//   promoter_login:{CODE}                 -> { salt, hash, createdAt }
//   promoter_session:{token}              -> { code, at }   (expira en 30 días)
//   promoter_login_fail:{CODE}            -> intentos fallidos (expira en 15 min)
//   promoter_quota:{eventId}:{CODE}       -> { quota }
//   promoter_gen:{eventId}:{CODE}         -> contador de códigos generados
//   promoter_invites:{eventId}:{CODE}     -> set con sus códigos de la fecha
//   invite:{CODE}                          -> el código (lib/invites.js), con portal: true
//
// El repo es público: las contraseñas NUNCA se escriben en el código. Se
// generan en el servidor (admin → Promotores → "Crear accesos"). Se guardan
// dos veces: como hash scrypt (para validar el login) y cifradas con
// AES-256-GCM con una llave derivada de STAFF_PASSCODE, para que el admin
// pueda verlas. Sin STAFF_PASSCODE nadie puede descifrarlas; si se cambia
// STAFF_PASSCODE, las claves dejan de verse (siguen funcionando) y se rehacen
// con "Nueva clave".
const crypto = require('crypto');
const { redis } = require('./tickets');
const { CURRENT_EVENT_ID } = require('./events');
const { getPromoter, listPromoters, normalizeCode } = require('./promoters');
const { ALPHABET, CODE_LENGTH, cleanCode } = require('./invites');

const DEFAULT_QUOTA = parseInt(process.env.PROMOTER_DEFAULT_QUOTA || '80', 10);
// Hasta cuándo se pueden generar y usar los códigos de la fecha: sábado 5/12
// a las 8 p.m. (hora de Lima).
// Reabierto el 5/12 a las 8:17 p. m.: los códigos de promotor funcionan
// hasta las 4:00 a. m. del 6/12 (gana la fecha más tardía entre esta y la
// variable de entorno).
const INVITE_DEADLINE_MIN = new Date('2026-12-06T04:00:00-05:00');
const INVITE_DEADLINE_ENV = new Date(process.env.INVITE_DEADLINE || '2026-12-05T20:00:00-05:00');
const INVITE_DEADLINE = isNaN(INVITE_DEADLINE_ENV.getTime()) || INVITE_DEADLINE_ENV < INVITE_DEADLINE_MIN ? INVITE_DEADLINE_MIN : INVITE_DEADLINE_ENV;
const SESSION_TTL = 60 * 60 * 24 * 30;
const MAX_FAILS = 10;
const FAIL_WINDOW = 60 * 15;
const SITE_URL = (process.env.SITE_URL || 'https://paradisioclub.com').replace(/\/$/, '');

function invitesOpen(now = new Date()) {
  if (require('./config').emissionClosed(now.getTime())) return false;
  return isNaN(INVITE_DEADLINE.getTime()) || now.getTime() < INVITE_DEADLINE.getTime();
}

function usernameOf(code) { return String(code || '').toLowerCase(); }
function codeFromUsername(u) { return normalizeCode(String(u || '').replace(/\s+/g, '')); }

// ---------- Contraseñas ----------
// Fáciles de dictar y de escribir en el celular: palabra + 3 dígitos
// ("luna473"). Con el límite de intentos de abajo no se pueden adivinar.
const WORDS = ['luna', 'disco', 'ritmo', 'fuego', 'palma', 'mango', 'coco', 'salsa', 'neon', 'playa', 'verano', 'cielo',
  'brisa', 'ola', 'sol', 'tango', 'mambo', 'conga', 'samba', 'bongo', 'lima', 'rumba', 'piña', 'cereza', 'menta',
  'trueno', 'estrella', 'cometa', 'jazz', 'groove', 'vinilo', 'faro', 'puma', 'condor', 'tigre', 'loro', 'delfin'];
function easyPassword() {
  const w = WORDS[crypto.randomInt(WORDS.length)].replace('ñ', 'n');
  return w + String(crypto.randomInt(100, 1000));
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 32).toString('hex');
}

async function getLogin(code) {
  return await redis.get('promoter_login:' + code);
}

function revealKey() {
  return crypto.createHash('sha256').update('paradisio-promoter-pw:' + (process.env.STAFF_PASSCODE || '')).digest();
}
function encryptPassword(password) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', revealKey(), iv);
  const data = Buffer.concat([c.update(String(password), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}
// La clave en texto plano para el admin, o null si se creó antes de que se
// guardaran cifradas (o si cambió STAFF_PASSCODE).
function revealPassword(rec) {
  if (!rec || !rec.enc) return null;
  try {
    const [iv, tag, data] = rec.enc.split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', revealKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch (e) { return null; }
}

async function setPassword(code, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  await redis.set('promoter_login:' + code, {
    salt, hash: hashPassword(password, salt), enc: encryptPassword(password), createdAt: new Date().toISOString(),
  });
}

// Crea (o rehace) el acceso de un promotor y devuelve la clave en texto plano
// UNA sola vez, para que el admin la copie.
async function resetPassword(rawCode) {
  const p = await getPromoter(rawCode);
  if (!p || p.removed) return { ok: false, reason: 'not_found' };
  const password = easyPassword();
  await setPassword(p.code, password);
  return { ok: true, code: p.code, name: p.name, username: usernameOf(p.code), password };
}

// Accesos para todos los promotores activos que todavía no tienen uno.
// onlyHidden: rehace también las claves que existen pero no se pueden ver
// (creadas antes de guardarse cifradas). Eso cambia su clave.
async function createMissingLogins({ onlyHidden = false } = {}) {
  const list = (await listPromoters()).filter((p) => p.active);
  const created = [];
  for (const p of list) {
    const rec = await getLogin(p.code);
    if (rec && (!onlyHidden || revealPassword(rec))) continue;
    const r = await resetPassword(p.code);
    if (r.ok) created.push(r);
  }
  return created;
}

async function login(username, password) {
  const code = codeFromUsername(username);
  if (!code) return { ok: false, reason: 'invalid' };
  const failKey = 'promoter_login_fail:' + code;
  const fails = parseInt(await redis.get(failKey), 10) || 0;
  if (fails >= MAX_FAILS) return { ok: false, reason: 'locked' };
  const p = await getPromoter(code);
  const rec = p && p.active ? await getLogin(p.code) : null;
  const ok = !!rec && crypto.timingSafeEqual(Buffer.from(hashPassword(password, rec.salt), 'hex'), Buffer.from(rec.hash, 'hex'));
  if (!ok) {
    const n = await redis.incr(failKey);
    if (n === 1) await redis.expire(failKey, FAIL_WINDOW);
    return { ok: false, reason: 'invalid' };
  }
  await redis.del(failKey);
  const token = crypto.randomBytes(32).toString('hex');
  await redis.set('promoter_session:' + token, { code: p.code, at: new Date().toISOString() }, { ex: SESSION_TTL });
  return { ok: true, token, promoter: { code: p.code, name: p.name } };
}

async function logout(token) {
  if (token) await redis.del('promoter_session:' + token);
}

// Devuelve el promotor de la sesión, o null si la sesión no existe, venció o
// el promotor fue desactivado/eliminado (lo saca al instante).
async function sessionPromoter(token) {
  if (!token || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return null;
  const s = await redis.get('promoter_session:' + token);
  if (!s || !s.code) return null;
  const p = await getPromoter(s.code);
  return p && p.active ? p : null;
}

// ---------- Cupos ----------
function quotaKey(code, eventId = CURRENT_EVENT_ID) { return `promoter_quota:${eventId}:${code}`; }
function genKey(code, eventId = CURRENT_EVENT_ID) { return `promoter_gen:${eventId}:${code}`; }
function setKey(code, eventId = CURRENT_EVENT_ID) { return `promoter_invites:${eventId}:${code}`; }

// Sin límite de códigos (general y VIP): la cuenta de Bruno.
const UNLIMITED_CODES = new Set(['PARADISIOC']);
const UNLIMITED_QUOTA = 1000000;
function isUnlimited(code) { return UNLIMITED_CODES.has(code) || ALL_UNLIMITED_EVENTS_NOW(); }
function ALL_UNLIMITED_EVENTS_NOW() { return CURRENT_EVENT_ID === '2026-12-05'; }

// Para la fecha del 5/12 todos los promotores tienen códigos sin límite.
const ALL_UNLIMITED_EVENTS = new Set(['2026-12-05']);

async function getQuota(code, eventId = CURRENT_EVENT_ID) {
  if (isUnlimited(code) || ALL_UNLIMITED_EVENTS.has(eventId)) return UNLIMITED_QUOTA;
  const q = await redis.get(quotaKey(code, eventId));
  return q && Number.isFinite(q.quota) ? q.quota : DEFAULT_QUOTA;
}

// Suma (o resta) cupo. Nunca baja de lo que ya generó.
async function addQuota(rawCode, delta) {
  const p = await getPromoter(rawCode);
  if (!p || p.removed) return { ok: false, reason: 'not_found' };
  const d = parseInt(delta, 10);
  if (!d || Math.abs(d) > 1000) return { ok: false, reason: 'invalid_amount' };
  const [current, generated] = await Promise.all([getQuota(p.code), generatedCount(p.code)]);
  const quota = Math.max(generated, current + d);
  await redis.set(quotaKey(p.code), { quota });
  return { ok: true, code: p.code, quota, generated };
}

async function generatedCount(code, eventId = CURRENT_EVENT_ID) {
  return parseInt(await redis.get(genKey(code, eventId)), 10) || 0;
}

function randomCode() {
  const bytes = crypto.randomBytes(CODE_LENGTH);
  let s = '';
  for (let i = 0; i < CODE_LENGTH; i++) s += ALPHABET[bytes[i] % ALPHABET.length];
  return s;
}

function inviteLink(code) { return `${SITE_URL}/i/${code}`; }

// Máximo de códigos por clic (p. ej. 5 para un grupo de amigos).
const MAX_PER_CLICK = 10;

// Crea un código ya reservado contra el cupo.
async function createOne(promoter) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const code = randomCode();
    const invite = {
      code, eventId: CURRENT_EVENT_ID, promoterCode: promoter.code, portal: true,
      createdAt: new Date().toISOString(), usedAt: null, ticketId: null, revoked: false,
    };
    const res = await redis.set('invite:' + code, invite, { nx: true });
    if (res !== 'OK') continue;
    await redis.sadd('invite_codes', code);
    await redis.sadd(setKey(promoter.code), code);
    return { ...invite, link: inviteLink(code) };
  }
  return null;
}

// Códigos VIP: los genera el admin y se los asigna a un promotor. No cuentan
// contra el cupo del promotor, pero quedan en su lista (tracking) y el
// invitado que lo usa entra como VIP, a nombre de ese promotor.
const MAX_VIP_BATCH = 50;
async function generateVipInvites(promoter, count = 1, { issuedBy = null, house = false, tier = 'vip' } = {}) {
  const want = Math.max(1, Math.min(MAX_VIP_BATCH, parseInt(count, 10) || 1));
  const out = [];
  for (let i = 0; i < want; i++) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const code = randomCode();
      const invite = {
        code, eventId: CURRENT_EVENT_ID, promoterCode: promoter.code, portal: true, tier, issuedBy, ...(house ? { house: true } : {}),
        createdAt: new Date().toISOString(), usedAt: null, ticketId: null, revoked: false,
      };
      const res = await redis.set('invite:' + code, invite, { nx: true });
      if (res !== 'OK') continue;
      await redis.sadd('invite_codes', code);
      if (!house) await redis.sadd(setKey(promoter.code), code);
      out.push({ ...invite, link: inviteLink(code) });
      break;
    }
  }
  return out;
}

// Cabezas: promotores con rango que, desde su portal, generan códigos VIP
// para los promotores a su cargo (o para ellos mismos). Tienen un cupo de
// VIP por fecha. Se identifican por nombre (o código) y el cupo se puede
// cambiar por cabeza.
const CABEZAS = [
  { name: 'sebastian villafuerte', vip: 15 },
  { name: 'matias mifflin', vip: 15 },
  { name: 'gabriel duarez', vip: 15 },
  { name: 'mateo ruesta', code: 'MATEO', vip: 20 },
  { name: '-', code: 'PARADISIOC', vip: 1000000, unlimited: true },
];
const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function cabezaOf(promoter) {
  if (!promoter) return null;
  return CABEZAS.find((c) => c.name === normName(promoter.name) || (c.code && c.code === promoter.code)) || null;
}
const vipUsedKey = (code) => `vip_issued:${CURRENT_EVENT_ID}:${code}`;
async function vipUsed(code) { return (await redis.smembers(vipUsedKey(code)) || []).length; }

// Lo que ve el cabeza en su portal: cupo, a quién le puede dar VIP y los
// VIP que ya emitió con su estado.
async function cabezaPanel(promoter) {
  const cab = cabezaOf(promoter);
  if (!cab) return null;
  const issued = (await redis.smembers(vipUsedKey(promoter.code))) || [];
  const invites = issued.length ? (await redis.mget(...issued.map((c) => 'invite:' + c))).filter(Boolean) : [];
  const ticketIds = invites.filter((i) => i.ticketId).map((i) => 'ticket:' + i.ticketId);
  const tickets = new Map();
  if (ticketIds.length) (await redis.mget(...ticketIds)).forEach((t) => { if (t) tickets.set(t.id, t); });
  const team = (await listPromoters()).filter((p) => p.active).map((p) => ({ code: p.code, name: p.name }))
    .sort((a, b) => (a.code === promoter.code ? -1 : b.code === promoter.code ? 1 : a.name.localeCompare(b.name)));
  const names = new Map(team.map((p) => [p.code, p.name]));
  const codes = invites.map((i) => {
    const t = i.ticketId ? tickets.get(i.ticketId) : null;
    return {
      code: i.code, link: inviteLink(i.code), createdAt: i.createdAt, forCode: i.promoterCode, forName: names.get(i.promoterCode) || i.promoterCode,
      status: i.revoked ? 'revoked' : !t ? 'unused' : t.checkedIn ? 'checked_in' : 'approved',
      guest: t ? { name: t.name, registeredAt: t.createdAt } : null,
    };
  }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { quota: cab.vip, used: issued.length, unlimited: !!cab.unlimited, team, codes };
}

async function generateCabezaVip(cabeza, forCode, count) {
  if (!invitesOpen()) return { ok: false, reason: 'closed' };
  const cab = cabezaOf(cabeza);
  if (!cab) return { ok: false, reason: 'not_cabeza' };
  const target = forCode ? await getPromoter(forCode) : cabeza;
  if (!target || !target.active) return { ok: false, reason: 'invalid_promoter' };
  const used = await vipUsed(cabeza.code);
  const want = Math.max(1, Math.min(parseInt(count, 10) || 1, MAX_PER_CLICK));
  if (used + want > cab.vip) return { ok: false, reason: 'quota', left: Math.max(0, cab.vip - used) };
  const created = await generateVipInvites(target, want, { issuedBy: cabeza.code });
  if (created.length) await redis.sadd(vipUsedKey(cabeza.code), ...created.map((c) => c.code));
  return { ok: true, created, forName: target.name };
}

// Genera hasta `count` códigos (1 a 10) para el promotor. Cada uno se
// reserva contra el cupo con INCR (atómico): clics simultáneos nunca pasan
// el cupo. Si pide más de los que le quedan, recibe los que le quedan.
async function generateInvites(promoter, count = 1) {
  if (!invitesOpen()) return { ok: false, reason: 'closed' };
  const want = Math.max(1, Math.min(MAX_PER_CLICK, parseInt(count, 10) || 1));
  const quota = await getQuota(promoter.code);
  const invites = [];
  for (let i = 0; i < want; i++) {
    const n = await redis.incr(genKey(promoter.code));
    if (n > quota) { await redis.decr(genKey(promoter.code)); break; }
    const inv = await createOne(promoter);
    if (!inv) { await redis.decr(genKey(promoter.code)); break; }
    invites.push(inv);
  }
  if (!invites.length) return { ok: false, reason: 'quota_reached', quota };
  return { ok: true, invites, requested: want };
}

// Estado de un registro tal como lo ve el promotor.
function guestStatus(t) {
  if (!t) return 'registered';
  if (t.voided) return 'rejected';
  return t.pending ? 'registered' : 'approved';
}

// Códigos de la fecha de un promotor, con el invitado que usó cada uno.
async function promoterInvites(code, eventId = CURRENT_EVENT_ID) {
  const codes = (await redis.smembers(setKey(code, eventId))) || [];
  if (!codes.length) return [];
  const invites = [];
  for (let i = 0; i < codes.length; i += 200) {
    const rows = await redis.mget(...codes.slice(i, i + 200).map((c) => 'invite:' + c));
    rows.forEach((r) => { if (r) invites.push(r); });
  }
  const used = invites.filter((i) => i.ticketId);
  const tickets = new Map();
  for (let i = 0; i < used.length; i += 200) {
    const rows = await redis.mget(...used.slice(i, i + 200).map((u) => 'ticket:' + u.ticketId));
    rows.forEach((t) => { if (t) tickets.set(t.id, t); });
  }
  return invites
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .map((i) => ({ invite: i, ticket: i.ticketId ? tickets.get(i.ticketId) || null : null }));
}

// ¿Sirve este código para registrarse ahora? Sólo los códigos del portal, de
// la fecha vigente, sin usar, de un promotor activo y antes del cierre.
async function checkPortalInvite(raw) {
  const code = cleanCode(raw);
  if (!code) return { ok: false, reason: 'not_found' };
  const invite = await redis.get('invite:' + code);
  if (!invite || !invite.portal) return { ok: false, reason: 'not_found' };
  if (invite.eventId !== CURRENT_EVENT_ID) return { ok: false, reason: 'expired' };
  // Invitaciones de la casa (campañas de Paradisio): no dependen de un
  // promotor activo; quedan a nombre de PARADISIO.
  const promoter = invite.house ? { code: invite.promoterCode, name: 'Paradisio', active: true } : await getPromoter(invite.promoterCode);
  const who = promoter ? { code: promoter.code, firstName: String(promoter.name || '').split(' ')[0] } : null;
  if (invite.revoked || !promoter || !promoter.active) return { ok: false, reason: 'revoked', promoter: who };
  if (invite.ticketId) return { ok: false, reason: 'used', promoter: who };
  const tier = invite.tier === 'vip' ? 'vip' : 'free';
  // Los VIP los emite el admin: no dependen del cierre de la lista de promotores.
  // Las de la casa (campañas) tampoco: son invitaciones directas.
  if (tier !== 'vip' && !invite.house && !invitesOpen()) return { ok: false, reason: 'closed', promoter: who };
  return { ok: true, code, invite, promoter: who, tier };
}

// Resumen para el panel del promotor. Sólo los datos que le tocan.
// Jefes de promotores (ej. el jefe de marca): mismo login de /promotor, pero
// ven el panel del equipo completo. Se marcan desde el admin.
const LEADS_KEY = 'promoter_leads';
async function listLeads() { return new Set((await redis.smembers(LEADS_KEY)) || []); }
async function isLead(code) { return (await listLeads()).has(code); }
async function setLead(rawCode, lead) {
  const p = await getPromoter(rawCode);
  if (!p) return { ok: false, reason: 'not_found' };
  if (lead) await redis.sadd(LEADS_KEY, p.code); else await redis.srem(LEADS_KEY, p.code);
  return { ok: true, code: p.code, lead: !!lead };
}

async function promoterDashboard(promoter) {
  const [quota, generated, rows] = await Promise.all([getQuota(promoter.code), generatedCount(promoter.code), promoterInvites(promoter.code)]);
  const codes = rows.map(({ invite, ticket }) => {
    const out = { code: invite.code, link: inviteLink(invite.code), createdAt: invite.createdAt, revoked: !!invite.revoked, tier: invite.tier === 'vip' ? 'vip' : 'free' };
    if (invite.ticketId) {
      out.status = guestStatus(ticket);
      out.guest = ticket ? { name: ticket.name, instagram: ticket.instagram || '', registeredAt: ticket.createdAt } : null;
    } else {
      out.status = invite.revoked ? 'revoked' : 'unused';
    }
    return out;
  });
  const registered = codes.filter((c) => c.guest && c.status !== 'rejected').length;
  const approved = codes.filter((c) => c.status === 'approved').length;
  return {
    promoter: { code: promoter.code, name: promoter.name, username: usernameOf(promoter.code) },
    lead: await isLead(promoter.code),
    unlimited: isUnlimited(promoter.code),
    cabeza: await cabezaPanel(promoter),
    quota, generated, registered, approved,
    open: invitesOpen(), deadline: INVITE_DEADLINE.toISOString(),
    refLink: `${SITE_URL}/?ref=${promoter.code}`,
    codes,
  };
}

// Números por promotor para el admin (incluye si entró, que el promotor no ve).
async function adminPortalStats(code, eventId = CURRENT_EVENT_ID) {
  const [quota, generated, rows, login] = await Promise.all([
    getQuota(code, eventId), generatedCount(code, eventId), promoterInvites(code, eventId), getLogin(code),
  ]);
  const withGuest = rows.filter((r) => r.ticket && !r.ticket.voided);
  return {
    quota, generated,
    registrados: withGuest.length,
    aprobados: withGuest.filter((r) => !r.ticket.pending).length,
    entraronCodigo: withGuest.filter((r) => r.ticket.checkedIn).length,
    username: usernameOf(code),
    hasLogin: !!login,
    password: revealPassword(login),
  };
}

module.exports = {
  DEFAULT_QUOTA, INVITE_DEADLINE, invitesOpen, checkPortalInvite, usernameOf, inviteLink, cleanCode,
  login, logout, sessionPromoter, resetPassword, createMissingLogins, MAX_PER_CLICK,
  listLeads, isLead, setLead, cabezaOf, cabezaPanel, generateCabezaVip, getQuota, addQuota, generateInvites, generateVipInvites, MAX_VIP_BATCH, promoterDashboard, adminPortalStats,
};
