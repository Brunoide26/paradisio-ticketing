const { Redis } = require('@upstash/redis');
const { Resend } = require('resend');
const QRCode = require('qrcode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { CURRENT_EVENT_ID, eventIdOfTicket } = require('./events');
const { ticketTypeBySku } = require('./catalog');

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const resend = new Resend(process.env.RESEND_API_KEY);

const FREE_CAP = parseInt(process.env.FREE_CAP || '500', 10);
// Corte de puerta de la cortesía vieja (type 'free', sólo la apertura del
// 28/08). Las fechas nuevas usan PROMO_ENTRY_CUTOFF para el free entry.
const LEGACY_CORTESIA_ENTRY_CUTOFF = new Date('2026-08-29T00:00:00-05:00');
function isCortesiaEntryValid(now = new Date()) {
  return now.getTime() < LEGACY_CORTESIA_ENTRY_CUTOFF.getTime();
}
const PAID_CAP = parseInt(process.env.PAID_CAP || '150', 10);
// Datos de la fecha. Los valores por defecto son los del Opening Paradisio Club
// by Kick The Rules del 5 de diciembre; cualquiera se puede pisar con su variable de entorno en
// Vercel para la próxima fecha sin tocar código.
const EVENT_NAME = process.env.EVENT_NAME || 'Opening Paradisio Club by Kick The Rules';
const EVENT_DATE_LABEL = process.env.EVENT_DATE_LABEL || 'Sábado 5 de diciembre · 11 PM';
const EVENT_SHORT_DATE = process.env.EVENT_SHORT_DATE || '5 Diciembre';
const EVENT_ADDRESS = process.env.EVENT_ADDRESS || 'Catalino Miranda 162 - Barranco';
const EVENT_MAPS_URL = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(EVENT_ADDRESS.replace(/\s*-\s*/, ', ') + ', Lima, Perú');
const EVENT_DATE_ISO = process.env.EVENT_DATE_ISO || '2026-12-05';
const CONTACT_EMAIL = 'info@paradisioclub.com';
const FROM_EMAIL = process.env.FROM_EMAIL || `Paradisio <${CONTACT_EMAIL}>`;
const EMAIL_SUBJECT = process.env.EMAIL_SUBJECT || 'Opening Paradisio Club by Kick The Rules';
// Horario de las invitaciones de promotor: el texto que ven (correo, página,
// /entrada) y el corte real que aplica la puerta. Se configuran juntos.
// Free entry hasta las 12 a.m. (medianoche del sábado al domingo). Aplica a
// TODOS los QRs de free entry de la fecha, también los ya emitidos: la puerta
// lee este corte al escanear, no lo que se guardó en el ticket.
const PROMO_VALIDITY_LABEL = process.env.PROMO_VALIDITY_LABEL || 'hasta las 12:00 a.m.';
const PROMO_ENTRY_CUTOFF = new Date(process.env.PROMO_ENTRY_CUTOFF || '2026-12-06T00:00:00-05:00');
// Hora de apertura de puertas que va en el correo del QR de free entry.
const DOORS_OPEN_LABEL = process.env.DOORS_OPEN_LABEL || '11:00 p.m.';
// Dress code que va en el correo del QR (y en la portada).
const DRESS_CODE = process.env.DRESS_CODE || 'Sport Elegante';
// En el correo del QR la fecha va sin hora ("Sábado 5 de diciembre"): la
// hora ya está en "We open doors".
const EMAIL_DATE_LABEL = process.env.EMAIL_DATE_LABEL || EVENT_DATE_LABEL.split(' · ')[0];

// Hora del servidor, nunca la del celular que escanea.
function isPromoEntryValid(now = new Date()) {
  if (isNaN(PROMO_ENTRY_CUTOFF.getTime())) return true;
  return now.getTime() < PROMO_ENTRY_CUTOFF.getTime();
}
// Edad mínima de la fecha (se valida en el navegador y en el servidor).
const MIN_AGE = parseInt(process.env.MIN_AGE || '21', 10);
// Edad mínima para PODER registrarse o comprar. La fiesta es +21 (MIN_AGE,
// lo que se comunica), pero a quien tiene 18-20 no se le bloquea: Bruno lo
// filtra en el admin antes de aprobar y en la puerta. Menores de 18, nunca.
const REGISTER_MIN_AGE = parseInt(process.env.REGISTER_MIN_AGE || '18', 10);
const SITE_URL = (process.env.SITE_URL || 'https://paradisioclub.com').replace(/\/$/, '');

function genCode(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return prefix + '-' + s;
}

function genTicketId() {
  return genCode('PDS');
}

function genOrderId() {
  return genCode('ORD');
}

// Cryptographically random, 64 hex chars — well past the 32-char minimum,
// and never derived from (or convertible back to) the sequential PDS/ORD code.
function genSecureToken() {
  return crypto.randomBytes(32).toString('hex');
}

function entradaUrl(token) {
  return `${SITE_URL}/entrada?t=${token}`;
}

// Vercel sits in front of every function as a proxy, so the real client IP is
// the first entry of x-forwarded-for, not req.socket — only used for the
// duplicate-registration heuristic in the admin panel, never to block anyone.
function getClientIp(req) {
  const header = req.headers && req.headers['x-forwarded-for'];
  if (!header) return '';
  return String(header).split(',')[0].trim();
}

function ordenUrl(token) {
  return `${SITE_URL}/orden?t=${token}`;
}

async function getCounters() {
  const c = await redis.get('counters');
  return c || { free: 0, paid: 0, checkedin: 0 };
}

async function incrCounter(type) {
  const c = await getCounters();
  c[type] = (c[type] || 0) + 1;
  await redis.set('counters', c);
  return c;
}

// Mirrors incrCounter -- same get/mutate/set shape as every other counter
// write in this file, clamped so a counter can never go negative.
async function decrCounter(type) {
  const c = await getCounters();
  c[type] = Math.max(0, (c[type] || 0) - 1);
  await redis.set('counters', c);
  return c;
}

async function checkCapacity(type) {
  const c = await getCounters();
  if (type === 'free') return (c.free || 0) < FREE_CAP;
  if (type === 'paid') return (c.paid || 0) < PAID_CAP;
  return true;
}

// Returns why Cortesia registration is closed right now, or null if it's
// open: 'manual' (an admin forced it closed from the admin panel) or 'cap'
// (the PUBLIC portion of counters.free has ever reached FREE_CAP -- see
// below).
//
// cortesia_manual_state is a tri-state override: {state:'open'}, {state:
// 'closed'}, or absent (auto, the default before anyone ever touches the
// admin toggle). Once set, it's unconditional in BOTH directions -- 'open'
// keeps registration open no matter what counters.free says, and 'closed'
// keeps it closed no matter what -- because the admin toggle is meant to
// override the cap entirely, not just nudge it. Only while this key is
// absent does the automatic FREE_CAP latch below apply, exactly as before
// this admin control existed.
//
// counters.free counts every currently-active Cortesia ticket, manual
// admin issuances (api/admin-issue-ticket.js) included -- that's what the
// admin panel's "vigentes" numbers are meant to show. counters.free_manual
// tracks only the manual slice of that same total, so the cap check here
// can subtract it back out: (free - free_manual) is the public-registration
// count, and only THAT is compared against FREE_CAP. This is what keeps a
// manual issuance from ever being able to trigger the automatic closure --
// it moves counters.free and counters.free_manual together, so the
// difference the cap actually looks at never changes.
//
// Once the public count has ever reached FREE_CAP (and no manual override
// is set), the cap makes registration stay sold out permanently -- even
// after voids free up slots -- until an admin opens it from the panel
// (setCortesiaManualOverride) or clears cortesia_permanently_closed
// directly in Redis. That's deliberate: freed slots are meant to be
// re-offered manually, not auto-reopened the moment the count dips.
// Checked in the cheap order (manual first, cap latch second) so the
// common already-decided path costs just one or two GETs, never a KEYS
// scan -- reading free_manual off the same getCounters() call adds no
// extra Redis command.
// Abierto / cerrado del registro de Free Entry, POR FECHA: cada fecha
// arranca abierta. Antes el estado era global y el cierre por cap de la
// apertura (28/08) dejaba cerrada la lista de todas las fechas siguientes.
//   cortesia_manual_state:{eventId}  -> {state:'open'|'closed'} (botones del admin)
// Sin override manual, se cierra sola al llegar a FREE_CAP registros vigentes
// de la fecha (no es un cierre permanente: si se anulan, vuelve a abrir).
function freeStateKey() {
  return 'cortesia_manual_state:' + CURRENT_EVENT_ID;
}

// Desde el 14/11 la LISTA GENERAL (registro sin código) arranca CERRADA y
// sólo se abre con el botón "Abrir lista general" del admin. Los códigos de
// promotor funcionan aparte (lib/promoter-portal.js), esté abierta o no.
//   free_public_state:{eventId} -> {state:'open'|'closed'}
function publicStateKey() {
  return 'free_public_state:' + CURRENT_EVENT_ID;
}

async function getCortesiaClosedReason() {
  if (require('./config').emissionClosed()) return 'manual';
  const pub = await redis.get(publicStateKey());
  if (!pub || pub.state !== 'open') return 'manual';
  const registered = (await listEventTickets()).filter((t) => t.type === 'promo' && !t.voided).length;
  return registered >= FREE_CAP ? 'cap' : null;
}

async function isCortesiaSoldOut() {
  return (await getCortesiaClosedReason()) !== null;
}

async function getCortesiaStatus() {
  const reason = await getCortesiaClosedReason();
  const counters = await getCounters();
  return {
    state: reason ? 'closed' : 'open',
    reason,
    countersFree: counters.free || 0,
    freeCap: FREE_CAP,
  };
}

// Botones "Abrir registro" / "Cerrar registro" del admin: mandan sobre el
// cierre automático por cupo, sólo para la fecha vigente.
async function setCortesiaManualOverride(open) {
  await redis.set(publicStateKey(), { state: open ? 'open' : 'closed' });
}

function calcAgeAsOf(dobStr, asOfDate) {
  const dob = new Date(dobStr + 'T00:00:00');
  if (isNaN(dob.getTime())) return null;
  let age = asOfDate.getFullYear() - dob.getFullYear();
  const m = asOfDate.getMonth() - dob.getMonth();
  if (m < 0 || (m === 0 && asOfDate.getDate() < dob.getDate())) age--;
  return age;
}

// The 18+ gate checks age as of the event date, not the registration date — someone
// who's 17 today but turns 18 before August 28 is allowed to register. The admin
// panel separately flags that gap so door staff know to look closer at their ID.
function calcAge(dobStr) {
  return calcAgeAsOf(dobStr, new Date(EVENT_DATE_ISO + 'T00:00:00'));
}

async function createTicket({ name, phone, email, dni, dob, type, amount, docType, orderId, ip, skuLabel, promoterCode, instagram, inviteCode, pending, sku, unitId, partySize, house }) {
  const id = genTicketId();
  const token = genSecureToken();
  const ticket = {
    id, eventId: CURRENT_EVENT_ID, name, phone: phone || '', email, dni: dni || '', dob: dob || '', type,
    amount: amount || 0,
    docType: docType || '',
    orderId: orderId || null,
    skuLabel: skuLabel || '',
    promoterCode: promoterCode || null,
    instagram: instagram || '',
    inviteCode: inviteCode || null,
    // Free entry: queda pendiente (sin QR enviado) hasta que el admin manda
    // los QRs antes del evento. La puerta rechaza un pendiente.
    pending: !!pending,
    sku: sku || null,
    unitId: unitId || null,
    partySize: partySize || 1,
    // Invitación directa de la casa (campañas): sin hora de corte ni aviso de edad.
    ...(house ? { house: true } : {}),
    ip: ip || '',
    token,
    createdAt: new Date().toISOString(),
    checkedIn: false,
    voided: false,
    emailStatus: 'pending', // 'pending' | 'sent' | 'failed' (sendTicketEmail) | 'delivered' | 'bounced' (webhook de Resend)
    resendEmailId: null,
  };
  await redis.set('ticket:' + id, ticket);
  await redis.set('entrada_token:' + token, id);
  await redis.sadd('all_ticket_ids', id);
  await incrCounter(type);
  return ticket;
}

// Reserves an order id/token pair up front, so the caller can stamp it onto each
// ticket as it's created — before the order record itself (which needs those
// ticket ids) is written.
function reserveOrderIdentity() {
  return { id: genOrderId(), token: genSecureToken() };
}

// One order groups the N nominal tickets from a single paid, multi-assistant purchase.
// `amount` is what was actually charged (post-discount, if any); `subtotal`/
// `discountAmount` are kept alongside it so the order/email/admin can show
// the breakdown without recomputing it from the promoter code later.
async function createOrder({ id, token, buyerName, buyerEmail, ticketIds, amount, qty, skuLabel, promoterCode, subtotal, discountAmount }) {
  const order = {
    id, token, buyerName, buyerEmail, ticketIds, amount, qty,
    skuLabel: skuLabel || '',
    promoterCode: promoterCode || null,
    subtotal: subtotal != null ? subtotal : amount,
    discountAmount: discountAmount || 0,
    createdAt: new Date().toISOString(),
  };
  await redis.set('order:' + id, order);
  await redis.set('order_token:' + token, id);
  return order;
}

async function getOrder(id) {
  return await redis.get('order:' + id.toUpperCase());
}

// Looks up an order by its opaque orden token — never by the sequential ORD code.
async function getOrderByToken(token) {
  if (!token || typeof token !== 'string') return null;
  const id = await redis.get('order_token:' + token);
  if (!id) return null;
  return await getOrder(id);
}

// Cortesía tickets are one-per-person and never mix with paid ones: reject a new
// free registration if the email or document is already tied to an active (non-voided)
// free ticket. Small enough volume (FREE_CAP) that a full scan is fine here — same
// non-atomic read-then-write tradeoff checkCapacity already makes.
async function findConflictingFreeTicket(email, dni, type = 'free') {
  const all = await listAllTickets();
  const normEmail = (email || '').trim().toLowerCase();
  const normDni = (dni || '').trim().toLowerCase();
  // Sólo dentro de la fecha vigente: la misma persona puede ir a la próxima.
  return all.find((t) =>
    t.type === type && !t.voided && eventIdOfTicket(t) === CURRENT_EVENT_ID && (
      (t.email || '').trim().toLowerCase() === normEmail ||
      (t.dni || '').trim().toLowerCase() === normDni
    )
  ) || null;
}

async function getTicket(id) {
  return await redis.get('ticket:' + id.toUpperCase());
}

// Looks up a ticket by its opaque entrada token — never by the sequential PDS code.
async function getTicketByToken(token) {
  if (!token || typeof token !== 'string') return null;
  const id = await redis.get('entrada_token:' + token);
  if (!id) return null;
  return await getTicket(id);
}

// Cortesia QRs stop admitting entry at midnight the night of the event
// (CORTESIA_ENTRY_CUTOFF) -- paid tickets never expire at the door, so this
// only ever applies to type 'free'. Checked with the server's own clock
// (isCortesiaEntryValid defaults to `new Date()`), never a value from the
// scanning device -- a phone with a wrong clock can't affect this. An
// expired scan leaves the ticket completely untouched: not checked in, not
// voided, no write at all, so it's still there to charge at the door.
//
// allowExpiredCortesia is the door override: staff at the scanner saw the
// red QR EXPIRADO screen and deliberately tapped "DEJAR ENTRAR IGUAL" for
// this one person. It ONLY relaxes the expiry branch -- not_found, voided
// and already_used still reject exactly as before, and it can never apply
// to a paid or VIP ticket since only type 'free' reaches that branch. The
// admitted ticket is written with lateEntry: true so these are separable
// from on-time entries afterwards. Never default this to true: it has to
// stay a per-scan decision, so an override can't be left on by accident.
// Desde el 14/11 la hora NO bloquea en puerta (DOOR_IGNORE_TIME, por defecto
// sí): un free entry o Early Entry escaneado después de su hora entra en
// verde igual. Se sigue anotando lateEntry para los números del admin.
//
// dryRun: "Modo prueba" del escáner. Valida el QR exactamente igual pero NO
// escribe nada: el ticket sigue sin usar y no suma ingresos.
// Fijo en el código (ya no depende de la variable de Vercel): la hora nunca
// deja a alguien en rojo en la puerta. Pasada la hora, un QR válido entra en
// verde igual y solo se marca lateEntry para los números del admin.
const DOOR_IGNORE_TIME = true;

async function checkInTicket(id, { allowExpiredCortesia = false, lateCharged = false, dryRun = false } = {}) {
  const ticket = await getTicket(id);
  if (!ticket) return { ok: false, reason: 'not_found' };
  // Un QR de otra fecha nunca entra, aunque esté vigente y sin usar (p. ej.
  // una pagada del 28/08 que nadie usó). Va antes que todo lo demás.
  if (eventIdOfTicket(ticket) !== CURRENT_EVENT_ID) return { ok: false, reason: 'other_event', ticket };
  if (ticket.voided) {
    // Rechazado desde el admin (casillas): anulado + correo de rechazo. En la
    // puerta sale "RECHAZADO" en vez de "ANULADO". Si el correo falló, la
    // llave reject_sent:ID igual existe (se toma antes de enviar).
    const rejected = !!ticket.rejectSentAt || !!(await redis.get('reject_sent:' + ticket.id));
    return { ok: false, reason: rejected ? 'rejected' : 'voided', ticket };
  }
  if (ticket.checkedIn) return { ok: false, reason: 'already_used', ticket };
  // Un registro de free entry cuyo QR nunca se envió no entra.
  if (ticket.pending) return { ok: false, reason: 'not_approved', ticket };
  // Las invitaciones de promotor (promo) vencen en PROMO_ENTRY_CUTOFF y usan
  // el mismo rechazo + override de puerta que la cortesía.
  // Las pagadas con horario (Early Entry) vencen en su entryCutoff.
  const paidType = ticket.type === 'paid' && ticket.sku ? ticketTypeBySku(ticket.sku) : null;
  const paidExpired = !!(paidType && paidType.entryCutoff && Date.now() >= new Date(paidType.entryCutoff).getTime());
  const expired = (ticket.type === 'free' && !isCortesiaEntryValid())
    || (ticket.type === 'promo' && !ticket.house && !isPromoEntryValid())
    || paidExpired;
  if (dryRun) return { ok: true, dryRun: true, afterCutoff: expired, ticket };
  if (expired) {
    if (!allowExpiredCortesia && !DOOR_IGNORE_TIME) return { ok: false, reason: 'cortesia_expired', ticket };
    ticket.lateEntry = true;
    // El staff elige en el scanner si a esta persona se le cobró la entrada
    // o entró gratis. Las dos cuentan como ingreso.
    ticket.lateCharged = !!lateCharged;
  }
  ticket.checkedIn = true;
  ticket.checkedInAt = new Date().toISOString();
  await redis.set('ticket:' + ticket.id, ticket);
  const c = await getCounters();
  c.checkedin = (c.checkedin || 0) + 1;
  await redis.set('counters', c);
  return { ok: true, ticket };
}

// Cortesia tickets occupy FREE_CAP for as long as they're vigente -- voiding
// one frees up its slot, same as it never having been issued. Paid tickets
// are untouched either way: a voided paid ticket still counts against
// PAID_CAP forever, since the charge already happened. Gated on the actual
// state transition (ticket.voided was false) so calling void twice in a row
// never decrements twice, and symmetric with unvoidTicket below so
// reactivating a cortesia gives its slot back -- otherwise every void+unvoid
// cycle would permanently shrink capacity by one.
//
// A manually-issued Cortesia (ticket.manualIssue, see
// api/admin-issue-ticket.js) also moves counters.free_manual in lockstep
// with counters.free -- otherwise voiding a manual ticket would shrink the
// panel-facing total (free) without shrinking the manual-only tally
// (free_manual), and getCortesiaClosedReason's "public only" subtraction
// (free - free_manual) would drift wrong, making the cap check think fewer
// public registrations exist than actually do.
async function voidTicket(id) {
  const ticket = await getTicket(id);
  if (!ticket) return { ok: false, reason: 'not_found' };
  const wasVoided = ticket.voided;
  ticket.voided = true;
  ticket.voidedAt = new Date().toISOString();
  await redis.set('ticket:' + ticket.id, ticket);
  if (!wasVoided && ticket.type === 'free') {
    await decrCounter('free');
    if (ticket.manualIssue) await decrCounter('free_manual');
  }
  // Anular una reserva libera su mesa/box en el mapa.
  if (!wasVoided && ticket.type === 'table' && ticket.unitId) {
    await redis.del(tableKey(eventIdOfTicket(ticket), ticket.unitId));
  }
  return { ok: true, ticket };
}

async function unvoidTicket(id) {
  const ticket = await getTicket(id);
  if (!ticket) return { ok: false, reason: 'not_found' };
  const wasVoided = ticket.voided;
  ticket.voided = false;
  delete ticket.voidedAt;
  await redis.set('ticket:' + ticket.id, ticket);
  if (wasVoided && ticket.type === 'free') {
    await incrCounter('free');
    if (ticket.manualIssue) await incrCounter('free_manual');
  }
  // Reactivar una reserva vuelve a ocupar su mesa. Si otra persona ya la
  // compró mientras estaba anulada, no se pisa: queda anotado el choque.
  if (wasVoided && ticket.type === 'table' && ticket.unitId) {
    const ok = await claimTable(eventIdOfTicket(ticket), ticket.unitId, ticket.id);
    if (!ok) {
      ticket.voided = true;
      await redis.set('ticket:' + ticket.id, ticket);
      return { ok: false, reason: 'table_taken', ticket };
    }
  }
  return { ok: true, ticket };
}

// ---------- Mesas y boxes ----------
// table:{eventId}:{unitId} -> ticketId. Se escribe con NX: es el candado que
// impide vender la misma mesa dos veces.
function tableKey(eventId, unitId) {
  return 'table:' + eventId + ':' + String(unitId).toUpperCase();
}

async function claimTable(eventId, unitId, holder) {
  const res = await redis.set(tableKey(eventId, unitId), holder, { nx: true });
  return res === 'OK';
}

async function releaseTable(eventId, unitId) {
  await redis.del(tableKey(eventId, unitId));
}

async function soldTableUnits(eventId, unitIds) {
  if (!unitIds.length) return [];
  const rows = await redis.mget(...unitIds.map((u) => tableKey(eventId, u)));
  return unitIds.filter((u, i) => !!rows[i]);
}

async function listEventTickets(eventId = CURRENT_EVENT_ID) {
  return (await listAllTickets()).filter((t) => eventIdOfTicket(t) === eventId);
}

async function listAllTickets() {
  const keys = await redis.keys('ticket:*');
  if (!keys || keys.length === 0) return [];
  // mget is one round-trip regardless of key count, instead of N parallel
  // GETs -- same order/shape as before (null for anything missing).
  const tickets = await redis.mget(...keys);
  return tickets
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

// Recomputes counters.free (and its manual-issuance slice, free_manual)
// from the ticket records themselves -- the actual source of truth -- and
// overwrites both stored counters to match. Exists to correct drift like
// tickets that were voided before the decrement-on-void logic existed,
// which left counters.free higher than the real vigente count. Re-deriving
// free_manual here too (same scan, no extra pass) keeps
// getCortesiaClosedReason's "public only" subtraction accurate even if it
// had drifted for some other reason. This scans the full keyspace via
// listAllTickets, so it must only ever be triggered by an explicit admin
// action, never automatically and never from the registration critical path.
async function resyncFreeCounter() {
  const tickets = await listAllTickets();
  const freeTickets = tickets.filter((t) => t.type === 'free' && !t.voided);
  const vigentes = freeTickets.length;
  const manualVigentes = freeTickets.filter((t) => t.manualIssue).length;
  const counters = await getCounters();
  const before = counters.free || 0;
  counters.free = vigentes;
  counters.free_manual = manualVigentes;
  await redis.set('counters', counters);
  return { before, after: vigentes };
}

async function qrDataUrl(text) {
  return await QRCode.toDataURL(text, { width: 360, margin: 1 });
}

function tierValidityLabel(isFree) {
  return isFree ? 'hasta la medianoche' : 'a cualquier hora de la noche';
}

function tierTypeLabel(isFree) {
  return isFree ? 'Cortesía Opening' : 'Entrada pagada';
}

// Etiqueta y horario por ticket. Las invitaciones de promotor (type 'promo')
// tienen su propia etiqueta y sólo muestran horario si PROMO_VALIDITY_LABEL
// está definido -- nunca heredan el "hasta la medianoche" de la cortesía ni
// el "a cualquier hora" de las pagadas.
function ticketTypeLabel(ticket) {
  // Los registros de la lista (promo) se muestran como "Invitación" en el
  // correo y en /entrada, aunque se guardaron con skuLabel 'Free Entry'.
  if (ticket.type === 'promo') return 'Invitación';
  if (ticket.type === 'table') return ticket.skuLabel || 'Reserva';
  const isFree = ticket.type === 'free';
  return isFree ? tierTypeLabel(true) : (ticket.skuLabel || tierTypeLabel(false));
}

function ticketValidityLabel(ticket) {
  if (ticket.house) return null;
  if (ticket.type === 'promo') return PROMO_VALIDITY_LABEL;
  if (ticket.type === 'table') return 'a cualquier hora de la noche';
  if (ticket.type === 'paid' && ticket.sku) {
    const t = ticketTypeBySku(ticket.sku);
    if (t && t.validityLabel) return t.validityLabel;
  }
  return tierValidityLabel(ticket.type === 'free');
}

// Wraps an email's body fragment into a full HTML document with an explicit
// color-scheme declaration. Without this, clients that "smart-invert"
// unrecognized dark HTML (Apple Mail, Outlook.com, some Android mail apps)
// swap our colors unpredictably depending on the reader's system theme —
// this brand is dark by design (see DESIGN.md), not something that should
// flip. The `@media (prefers-color-scheme: dark)` block reasserts the exact
// same brand colors so the email looks intentional in both system themes
// instead of accidentally inverted in one of them. The QR's light quiet-zone
// box (`.pd-qr-wrap`) is reasserted the same way — if a client inverted it,
// the QR would stop scanning.
// Envuelve el correo en un documento completo que se mantiene OSCURO en
// cualquier cliente y con modo claro u oscuro en el teléfono:
//
// - Apple Mail / iOS Mail: el meta color-scheme le dice que el diseño ya está
//   pensado para oscuro, así que no lo invierte.
// - Outlook.com: los selectores [data-ogsc]/[data-ogsb] reafirman los colores.
// - Gmail (iOS/Android en modo oscuro) hace una inversión TOTAL: vuelve claro
//   un fondo negro y oscuro un texto blanco, ignorando el meta. Dos trucos:
//     1) Los fondos se pintan además con background-image (linear-gradient),
//        que Gmail no invierte, así el negro sigue negro y el recuadro claro
//        del QR sigue claro.
//     2) El texto va dentro de .pd-gs > .pd-gd. Sólo en Gmail (selector
//        "u + .body", que Gmail genera) esas capas usan mix-blend-mode
//        screen + difference, que deshace la inversión y devuelve cada color
//        a su tono original. Las imágenes (logo, QR) van FUERA de esas capas
//        para que la mezcla no las altere.
function wrapEmailHtml(bodyContent, { preheader = '' } = {}) {
  return `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<meta name="color-scheme" content="light dark" />
<meta name="supported-color-schemes" content="light dark" />
<title>Paradisio</title>
<style>
  :root { color-scheme: light dark; supported-color-schemes: light dark; }
  body { margin:0; padding:0; background:#0A0909; }
  .pd-dark { background:#0A0909; background-image:linear-gradient(#0A0909,#0A0909); }
  .pd-card { background:#141414; }
  .pd-text { color:#F4F0EA; }
  .pd-muted { color:#8C877F; }
  .pd-footer-text { color:#55514c; }
  .pd-accent { color:#E2361F; }
  .pd-btn { background:#FF2800; color:#0A0A0A; }
  .pd-qr-wrap { background:#F4F0EA; background-image:linear-gradient(#F4F0EA,#F4F0EA); }
  @media (prefers-color-scheme: dark) {
    body, .pd-dark { background:#0A0909 !important; }
    .pd-card { background:#141414 !important; }
    .pd-text { color:#F4F0EA !important; }
    .pd-muted { color:#8C877F !important; }
    .pd-footer-text { color:#55514c !important; }
    .pd-accent { color:#E2361F !important; }
    .pd-btn { background:#FF2800 !important; color:#0A0A0A !important; }
    .pd-qr-wrap { background:#F4F0EA !important; }
    .pd-btn-outline { color:#F4F0EA !important; border-color:#8C877F !important; }
  }
  [data-ogsc] .pd-text { color:#F4F0EA !important; }
  [data-ogsc] .pd-muted { color:#8C877F !important; }
  [data-ogsc] .pd-accent { color:#E2361F !important; }
  [data-ogsb] .pd-dark { background:#0A0909 !important; }
  [data-ogsb] .pd-qr-wrap { background:#F4F0EA !important; }
  u + .body .pd-gs { background:#000; mix-blend-mode:screen; }
  u + .body .pd-gd { background:#000; mix-blend-mode:difference; }
</style>
</head>
<body class="body" style="margin:0;padding:0;background:#0A0909;">
${preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;">${preheader}&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;&#847;&zwnj;&nbsp;</div>` : ''}
${bodyContent}
</body>
</html>`;
}

// Bloque de texto protegido contra la inversión de Gmail (ver wrapEmailHtml).
function gmailSafe(html) {
  return `<div class="pd-gs"><div class="pd-gd">${html}</div></div>`;
}

function buildTicketEmailHtml(ticket, { logoBase64 }) {
  const typeLabel = ticketTypeLabel(ticket);
  const validity = ticketValidityLabel(ticket);
  const serif = "'Bodoni 72','Didot','Bodoni MT',Georgia,'Times New Roman',serif";
  const sans = "'Futura','Jost','Helvetica Neue',Arial,sans-serif";
  const cap = `font-family:${sans};font-size:10px;letter-spacing:4px;text-transform:uppercase;`;
  const dark = 'background-color:#0A0909;background-image:linear-gradient(#0A0909,#0A0909);';
  const preheader = ticket.type === 'promo'
    ? `Invitación · ${EMAIL_DATE_LABEL}. Presenta tu QR en la puerta.`
    : `Tu QR para ${EVENT_DATE_LABEL}${validity ? ' · válido ' + validity : ''}.`;
  return wrapEmailHtml(`
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="pd-dark" bgcolor="#0A0909" style="${dark}">
    <tr><td align="center" class="pd-dark" bgcolor="#0A0909" style="${dark}padding:44px 16px;">
      <div style="max-width:440px;margin:0 auto;text-align:center;">
        ${logoBase64
          ? '<img src="cid:logo" alt="Paradisio" style="width:180px;max-width:55%;margin:0 auto 6px;display:block;" />'
          : gmailSafe(`<div class="pd-text" style="font-family:${serif};font-style:italic;font-size:34px;color:#F4F0EA;">paradisio</div>`)}
        ${gmailSafe(`
        <p class="pd-accent" style="margin:28px 0 10px;${cap}color:#E2361F;">${typeLabel}</p>
        <p class="pd-text" style="margin:0 0 28px;font-family:${serif};font-size:26px;line-height:1.15;color:#F4F0EA;">${ticket.name}</p>
        ${ticket.type === 'table' ? `<p class="pd-text" style="margin:-16px 0 26px;${cap}color:#F4F0EA;">Ingreso para ${ticket.partySize || 1} personas · entran juntas</p>` : ''}`)}

        <div class="pd-qr-wrap" style="background-color:#F4F0EA;background-image:linear-gradient(#F4F0EA,#F4F0EA);display:inline-block;padding:14px;margin-bottom:16px;">
          <img src="cid:qrcode" alt="Código QR de tu entrada" width="210" height="210" style="display:block;" />
        </div>

        ${gmailSafe(`
        <p class="pd-muted" style="margin:0 0 30px;font-family:${sans};font-size:12px;letter-spacing:4px;color:#8C877F;">${ticket.id}</p>
        <div style="border-top:1px solid #2A2725;border-bottom:1px solid #2A2725;padding:18px 0;margin-bottom:28px;">
          <p class="pd-text" style="margin:0 0 8px;${cap}color:#F4F0EA;">${EMAIL_DATE_LABEL}</p>
          ${ticket.type === 'promo' && DOORS_OPEN_LABEL ? `<p class="pd-text" style="margin:0 0 8px;${cap}color:#F4F0EA;">We open doors · ${DOORS_OPEN_LABEL}</p>` : ''}
          ${DRESS_CODE ? `<p class="pd-text" style="margin:0 0 8px;${cap}color:#F4F0EA;">Dress code · ${DRESS_CODE}</p>` : ''}
          <p style="margin:0 0 8px;${cap}"><a class="pd-text" href="${SITE_URL}/como-llegar" style="color:#F4F0EA;text-decoration:underline;">${EVENT_ADDRESS}</a></p>
          ${validity ? `<p class="pd-accent" style="margin:0;${cap}color:#E2361F;">QR válido ${validity}</p>` : ''}
        </div>
        <a class="pd-btn-outline" href="${entradaUrl(ticket.token)}" style="display:inline-block;border:1px solid #8C877F;color:#F4F0EA;${cap}font-size:10px;text-decoration:none;padding:15px 30px;margin-bottom:30px;">Ver mi entrada</a>
        <p class="pd-muted" style="margin:0;font-family:${sans};font-size:12.5px;line-height:1.7;color:#8C877F;">
          Un solo ingreso. Presenta este QR con tu documento de identidad físico y original.${ticket.house ? '' : ` Solo mayores de ${MIN_AGE} años.`}
        </p>
        <p class="pd-footer-text" style="margin:34px 0 0;${cap}font-size:9px;color:#55514c;">Paradisio Club · ${CONTACT_EMAIL}</p>`)}
      </div>
    </td></tr>
  </table>`, { preheader });
}

function buildTicketEmailText(ticket) {
  const typeLabel = ticketTypeLabel(ticket);
  const validity = ticketValidityLabel(ticket);
  return [
    'PARADISIO',
    typeLabel.toUpperCase(),
    '',
    ticket.name,
    `Código: ${ticket.id}`,
    ...(ticket.type === 'table' ? [`Ingreso para ${ticket.partySize || 1} personas (entran juntas con este QR).`] : []),
    'El código QR adjunto es válido para un solo ingreso.',
    '',
    `Ver mi entrada: ${entradaUrl(ticket.token)}`,
    '',
    EVENT_NAME,
    EMAIL_DATE_LABEL,
    ...(ticket.type === 'promo' && DOORS_OPEN_LABEL ? [`We open doors · ${DOORS_OPEN_LABEL}`] : []),
    ...(DRESS_CODE ? [`Dress code · ${DRESS_CODE}`] : []),
    `${EVENT_ADDRESS} (${SITE_URL}/como-llegar)`,
    ...(validity ? [`QR válido ${validity}`] : []),
    '',
    'Presenta este QR junto con tu documento de identidad físico y original en la puerta.',
    ...(ticket.house ? [] : [`Evento exclusivo para mayores de ${MIN_AGE} años.`]),
    '',
    '—',
    'Paradisio Club',
    CONTACT_EMAIL,
  ].join('\n');
}

// opts.to: enviar a otra dirección (p. ej. el comprador, cuando un asistente
// de su compra no dejó correo).
async function sendTicketEmail(ticket, opts = {}) {
  const qr = await qrDataUrl(ticket.id);
  const qrBase64 = qr.split(',')[1];

  let logoBase64 = null;
  try {
    logoBase64 = fs.readFileSync(path.join(__dirname, '..', 'logo-script-white.png')).toString('base64');
  } catch (e) {
    console.error('Could not read logo for email:', e);
  }

  const html = buildTicketEmailHtml(ticket, { logoBase64 });
  const text = buildTicketEmailText(ticket);

  const attachments = [
    {
      filename: 'qr.png',
      content: qrBase64,
      content_id: 'qrcode',
    },
  ];
  if (logoBase64) {
    attachments.push({
      filename: 'logo.png',
      content: logoBase64,
      content_id: 'logo',
    });
  }

  const payload = {
    from: FROM_EMAIL,
    to: opts.to || ticket.email,
    reply_to: CONTACT_EMAIL,
    subject: EMAIL_SUBJECT,
    html,
    text,
    attachments,
  };

  // Resend limita requests por segundo: si llegan muchos canjes juntos
  // responde 429. Se reintenta con espera creciente antes de darse por
  // vencido. Un error que no es de ritmo (cuota diaria agotada, dominio,
  // correo inválido) no se reintenta.
  let data = null;
  let error = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    ({ data, error } = await resend.emails.send(payload));
    if (!error) break;
    const msg = String(error.message || '').toLowerCase();
    // La cuota diaria/mensual también llega como 429, pero esa no se arregla esperando.
    const isQuota = String(error.name || '').includes('quota') || msg.includes('quota');
    const isRate = !isQuota && (error.statusCode === 429 || error.name === 'rate_limit_exceeded' || msg.includes('too many requests') || msg.includes('rate limit'));
    if (!isRate || attempt === 3) break;
    await new Promise((r) => setTimeout(r, 600 * (attempt + 1) + Math.floor(Math.random() * 400)));
  }

  if (error) {
    // Queda registrado en el ticket para que el admin lo muestre como
    // "Falló" (con el motivo) y se pueda reenviar.
    ticket.emailStatus = 'failed';
    ticket.emailError = String(error.message || error.name || 'Resend send failed').slice(0, 300);
    ticket.emailFailedAt = new Date().toISOString();
    await redis.set('ticket:' + ticket.id, ticket);
    throw new Error(ticket.emailError);
  }

  // Envío aceptado: limpia un fallo anterior (p. ej. en un reenvío).
  ticket.emailStatus = 'sent';
  // Enviar el QR de un free entry pendiente es lo que lo aprueba.
  if (ticket.pending) {
    ticket.pending = false;
    ticket.approvedAt = new Date().toISOString();
  }
  delete ticket.emailError;
  delete ticket.emailFailedAt;
  ticket.emailSentAt = new Date().toISOString();

  // Remember the Resend message id so the delivery webhook (bounced/delivered)
  // can find its way back to this ticket.
  // El ticket se guarda antes que el mapeo id->ticket: así un webhook
  // "delivered" que llegue muy rápido nunca queda pisado por este 'sent'.
  if (data && data.id) ticket.resendEmailId = data.id;
  await redis.set('ticket:' + ticket.id, ticket);
  if (data && data.id) await redis.set('resend_email_id:' + data.id, ticket.id);
}

// Called from the Resend webhook once a delivery outcome is known. A bounce means
// the QR never reached anyone — that registration isn't a real expected attendee.
async function markEmailStatus(resendEmailId, status) {
  const ticketId = await redis.get('resend_email_id:' + resendEmailId);
  if (!ticketId) return { ok: false, reason: 'not_found' };
  const ticket = await getTicket(ticketId);
  if (!ticket) return { ok: false, reason: 'not_found' };
  ticket.emailStatus = status;
  await redis.set('ticket:' + ticket.id, ticket);
  return { ok: true, ticket };
}

// Confirmación de compra o reserva SIN QR: el QR sale después, cuando el
// admin envía los QRs pendientes (días antes del evento, previa aprobación).
// lines: [{ label, amount }]
async function sendPurchaseReceiptEmail({ to, name, lines, total, isTable }) {
  const what = isTable ? 'reserva' : 'compra';
  const intro = isTable
    ? 'Tu reserva está confirmada.'
    : `Tu compra está confirmada.`;
  const qrLine = isTable
    ? 'El QR de tu reserva te llegará por correo días antes del evento, previa aprobación. Con ese QR entra todo tu grupo junto al titular.'
    : 'Tus entradas (un QR por asistente) te llegarán por correo días antes del evento, previa aprobación.';
  const money = (n) => 'S/ ' + Number(n).toLocaleString('es-PE', { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 });
  const sans = "'Helvetica Neue',Arial,sans-serif";
  const rows = lines.map((l) => `<tr><td class="pd-text" style="padding:8px 0;border-bottom:1px solid #2A2725;font-family:${sans};font-size:14px;color:#F4F0EA;">${l.label}</td><td class="pd-text" style="padding:8px 0;border-bottom:1px solid #2A2725;font-family:${sans};font-size:14px;color:#F4F0EA;text-align:right;">${money(l.amount)}</td></tr>`).join('');
  const html = wrapEmailHtml(`
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="pd-dark" bgcolor="#0A0909" style="background-color:#0A0909;background-image:linear-gradient(#0A0909,#0A0909);">
    <tr><td align="center" class="pd-dark" style="padding:40px 16px;">
      <div style="max-width:440px;margin:0 auto;">${gmailSafe(`
        <p class="pd-accent" style="margin:0 0 8px;font-family:${sans};font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#E2361F;">${EVENT_NAME}</p>
        <p class="pd-text" style="margin:0 0 18px;font-family:${sans};font-size:24px;font-weight:700;color:#F4F0EA;">Gracias${name ? ', ' + name.split(' ')[0] : ''}</p>
        <p class="pd-text" style="margin:0 0 6px;font-family:${sans};font-size:15px;line-height:1.6;color:#F4F0EA;">${intro}</p>
        <p class="pd-muted" style="margin:0 0 22px;font-family:${sans};font-size:15px;line-height:1.6;color:#8C877F;">${qrLine}</p>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-bottom:6px;">${rows}
          <tr><td class="pd-text" style="padding:12px 0 0;font-family:${sans};font-size:15px;font-weight:700;color:#F4F0EA;">Total</td><td class="pd-text" style="padding:12px 0 0;font-family:${sans};font-size:15px;font-weight:700;color:#F4F0EA;text-align:right;">${money(total)}</td></tr>
        </table>
        <div style="border-top:1px solid #2A2725;margin-top:22px;padding-top:16px;">
          <p class="pd-text" style="margin:0 0 4px;font-family:${sans};font-size:13px;color:#F4F0EA;">${EVENT_DATE_LABEL}</p>
          <p class="pd-muted" style="margin:0 0 14px;font-family:${sans};font-size:13px;color:#8C877F;">${EVENT_ADDRESS}</p>
          <p class="pd-muted" style="margin:0;font-family:${sans};font-size:12px;line-height:1.6;color:#8C877F;">Solo mayores de ${MIN_AGE} años, con documento de identidad físico. Si tienes dudas sobre tu ${what}, responde este correo.</p>
        </div>`)}
      </div>
    </td></tr>
  </table>`, { preheader: `Tu ${what} para ${EVENT_SHORT_DATE} está confirmada. El QR llega días antes del evento.` });
  const text = [
    EVENT_NAME, '', `Gracias${name ? ', ' + name.split(' ')[0] : ''}.`, intro, qrLine, '',
    ...lines.map((l) => `${l.label} — ${money(l.amount)}`), `Total — ${money(total)}`, '',
    EVENT_DATE_LABEL, EVENT_ADDRESS, '',
    `Solo mayores de ${MIN_AGE} años, con documento de identidad físico.`, '', 'Paradisio', CONTACT_EMAIL,
  ].join('\n');
  const { error } = await resend.emails.send({
    from: FROM_EMAIL, to, reply_to: CONTACT_EMAIL,
    subject: isTable ? `Tu reserva para ${EVENT_NAME} — ${EVENT_SHORT_DATE}` : `Tu compra para ${EVENT_NAME} — ${EVENT_SHORT_DATE}`,
    html, text,
  });
  if (error) throw new Error(String(error.message || error.name || 'Resend send failed'));
}

const ORDER_EMAIL_SUBJECT = `Tu compra para ${EVENT_NAME} — ${EVENT_SHORT_DATE}`;

function buildOrderEmailHtml(order, tickets, { logoBase64 }) {
  const skuLabel = order.skuLabel || 'Club';
  const rows = tickets.map((t, i) =>
    `<tr>
      <td class="pd-text" style="padding:8px 0;border-bottom:1px solid rgba(255,40,0,0.2);font-size:13px;color:#F2EDE4;">${i + 1}. ${t.name}</td>
      <td class="pd-muted" style="padding:8px 0;border-bottom:1px solid rgba(255,40,0,0.2);font-size:13px;color:#888880;font-family:monospace;text-align:right;">${t.id}</td>
    </tr>`
  ).join('');

  return wrapEmailHtml(`
  <div style="background:#090909;padding:32px 16px;font-family:Arial,Helvetica,sans-serif;color:#F2EDE4;">
    <div style="max-width:460px;margin:0 auto;">
      <div style="height:4px;background:#FF2800;"></div>
      <div class="pd-card" style="background:#141414;padding:36px 28px;text-align:center;">
        ${logoBase64 ? '<img src="cid:logo" alt="Paradisio" style="max-width:200px;width:55%;margin:0 auto 28px;display:block;" />' : '<div class="pd-text" style="font-size:24px;font-weight:900;letter-spacing:1px;margin-bottom:28px;color:#F2EDE4;">PARADISIO</div>'}

        <p class="pd-accent" style="margin:0 0 6px;font-size:11px;letter-spacing:0.2em;text-transform:uppercase;color:#FF2800;font-weight:700;">Compra confirmada</p>
        <p class="pd-text" style="margin:0 0 24px;font-size:20px;font-weight:800;color:#F2EDE4;">${order.qty} entrada${order.qty > 1 ? 's' : ''} ${skuLabel}</p>

        <table style="width:100%;border-collapse:collapse;text-align:left;margin-bottom:24px;">
          ${rows}
        </table>

        <a class="pd-btn" href="${ordenUrl(order.token)}" style="display:inline-block;background:#FF2800;color:#0A0A0A;font-weight:700;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;text-decoration:none;padding:13px 26px;margin-bottom:26px;">Ver mi orden</a>

        <div style="border-top:1px solid rgba(255,40,0,0.25);padding-top:20px;text-align:left;">
          <p class="pd-text" style="margin:0 0 8px;font-size:14px;font-weight:700;color:#F2EDE4;">${EVENT_NAME}</p>
          <p class="pd-muted" style="margin:0 0 4px;font-size:13px;color:#888880;">${EVENT_DATE_LABEL}</p>
          <p class="pd-muted" style="margin:0 0 4px;font-size:13px;color:#888880;">${EVENT_ADDRESS}</p>
          <p class="pd-muted" style="margin:0 0 18px;font-size:13px;color:#888880;">Válida ${tierValidityLabel(false)}</p>
          <p class="pd-muted" style="margin:0;font-size:12.5px;line-height:1.7;color:#888880;">
            Cada asistente que registró su correo recibió su propio código QR. Los demás pueden ver su entrada desde tu página de orden — cada QR es de un solo ingreso y requiere <strong class="pd-text" style="color:#F2EDE4;">documento de identidad físico y original</strong> en la puerta. Evento exclusivo para <strong class="pd-text" style="color:#F2EDE4;">mayores de ${MIN_AGE} años</strong>.
          </p>
        </div>
      </div>
      <div class="pd-footer-text" style="padding:18px 8px 0;text-align:center;font-size:11px;line-height:1.6;color:#55554f;">
        Paradisio · ${CONTACT_EMAIL}
      </div>
    </div>
  </div>`);
}

function buildOrderEmailText(order, tickets) {
  const skuLabel = order.skuLabel || 'Club';
  const lines = tickets.map((t, i) => `${i + 1}. ${t.name} — ${t.id}`);
  return [
    'PARADISIO',
    'COMPRA CONFIRMADA',
    '',
    `${order.qty} entrada${order.qty > 1 ? 's' : ''} ${skuLabel}`,
    ...lines,
    '',
    `Ver mi orden: ${ordenUrl(order.token)}`,
    '',
    EVENT_NAME,
    EVENT_DATE_LABEL,
    EVENT_ADDRESS,
    `Válida ${tierValidityLabel(false)}`,
    '',
    'Cada asistente que registró su correo recibió su propio código QR. Los demás pueden ver',
    'su entrada desde tu página de orden. Cada QR es de un solo ingreso y requiere documento',
    `de identidad físico y original en la puerta. Evento exclusivo para mayores de ${MIN_AGE} años.`,
    '',
    '—',
    'Paradisio',
    CONTACT_EMAIL,
  ].join('\n');
}

async function sendOrderEmail(order, tickets) {
  let logoBase64 = null;
  try {
    logoBase64 = fs.readFileSync(path.join(__dirname, '..', 'logo-white.png')).toString('base64');
  } catch (e) {
    console.error('Could not read logo for email:', e);
  }

  const html = buildOrderEmailHtml(order, tickets, { logoBase64 });
  const text = buildOrderEmailText(order, tickets);

  const attachments = [];
  if (logoBase64) {
    attachments.push({ filename: 'logo.png', content: logoBase64, content_id: 'logo' });
  }

  await resend.emails.send({
    from: FROM_EMAIL,
    to: order.buyerEmail,
    reply_to: CONTACT_EMAIL,
    subject: ORDER_EMAIL_SUBJECT,
    html,
    text,
    attachments,
  });
}

// ---- Correo de rechazo ----
// Va a quien se le rechaza el registro desde el admin (casillas). Antes de
// enviarlo, api/admin-reject.js ANULA el registro: el QR deja de servir en la
// puerta aunque la persona ya lo tenga. Sin QR, sin botón y sin links a la
// entrada: solo el aviso.
const REJECT_SUBJECT = process.env.REJECT_SUBJECT || 'Registro Rechazado - QR INVÁLIDO';
const REJECT_EVENT_LABEL = process.env.REJECT_EVENT_LABEL || 'Opening Paradisio Club by Kick The Rules';

function buildRejectEmailHtml(ticket, { logoBase64 } = {}) {
  const serif = "'Bodoni 72','Didot','Bodoni MT',Georgia,'Times New Roman',serif";
  const sans = "'Futura','Jost','Helvetica Neue',Arial,sans-serif";
  const cap = `font-family:${sans};font-size:10px;letter-spacing:4px;text-transform:uppercase;`;
  const dark = 'background-color:#0A0909;background-image:linear-gradient(#0A0909,#0A0909);';
  const first = escapeEmailHtml(String(ticket.name || '').trim().split(/\s+/)[0] || '');
  return wrapEmailHtml(`
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="pd-dark" bgcolor="#0A0909" style="${dark}">
    <tr><td align="center" class="pd-dark" bgcolor="#0A0909" style="${dark}padding:44px 16px;">
      <div style="max-width:440px;margin:0 auto;text-align:center;">
        ${logoBase64
          ? '<img src="cid:logo" alt="Paradisio" style="width:180px;max-width:55%;margin:0 auto 6px;display:block;" />'
          : gmailSafe(`<div class="pd-text" style="font-family:${serif};font-style:italic;font-size:34px;color:#F4F0EA;">paradisio</div>`)}
        ${gmailSafe(`
        <p class="pd-accent" style="margin:28px 0 10px;${cap}color:#E2361F;">Registro rechazado</p>
        <p class="pd-text" style="margin:0 0 26px;font-family:${serif};font-size:26px;line-height:1.15;color:#F4F0EA;">${escapeEmailHtml(ticket.name || '')}</p>
        <div style="border-top:1px solid #2A2725;border-bottom:1px solid #2A2725;padding:22px 0;margin-bottom:26px;">
          <p class="pd-text" style="margin:0 0 14px;font-family:${sans};font-size:15px;line-height:1.7;color:#F4F0EA;">${first ? 'Hola ' + first + ', p' : 'P'}or motivos de aforo y restricciones, tu registro para ${REJECT_EVENT_LABEL} queda rechazado.</p>
          <p class="pd-accent" style="margin:0;${cap}font-size:11px;color:#E2361F;">El QR previo es inválido</p>
        </div>
        <p class="pd-text" style="margin:0;font-family:${sans};font-size:14px;letter-spacing:1px;color:#F4F0EA;">#NotYourRegularClub</p>`)}
      </div>
    </td></tr>
  </table>`, { preheader: 'Por motivos de aforo, tu registro queda rechazado. El QR previo es inválido.' });
}

function buildRejectEmailText(ticket) {
  const first = String(ticket.name || '').trim().split(/\s+/)[0] || '';
  return [
    'PARADISIO',
    'REGISTRO RECHAZADO',
    '',
    `${first ? 'Hola ' + first + ', p' : 'P'}or motivos de aforo y restricciones, tu registro para ${REJECT_EVENT_LABEL} queda rechazado.`,
    'El QR previo es inválido.',
    '',
    '#NotYourRegularClub',
  ].join('\n');
}

function escapeEmailHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

// Una sola vez por registro, garantizado en Redis: la llave reject_sent:ID se
// toma con SET NX ANTES de enviar. Si dos personas aprietan a la vez, o el
// admin repite la tanda, el segundo intento encuentra la llave y no envía.
// Si Resend falla, se suelta la llave para poder reintentar.
// Devuelve { sent: true } o { sent: false, reason: 'already_sent' }.
async function sendRejectEmail(ticket, opts = {}) {
  const lockKey = 'reject_sent:' + ticket.id;
  const got = await redis.set(lockKey, new Date().toISOString(), { nx: true });
  if (!got) return { sent: false, reason: 'already_sent' };
  let logoBase64 = null;
  try {
    logoBase64 = fs.readFileSync(path.join(__dirname, '..', 'logo-script-white.png')).toString('base64');
  } catch (e) { /* sin logo: va el nombre en texto */ }
  const payload = {
    from: FROM_EMAIL,
    to: opts.to || ticket.email,
    reply_to: CONTACT_EMAIL,
    subject: REJECT_SUBJECT,
    html: buildRejectEmailHtml(ticket, { logoBase64 }),
    text: buildRejectEmailText(ticket),
    attachments: logoBase64 ? [{ filename: 'logo.png', content: logoBase64, content_id: 'logo' }] : [],
  };
  let error = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    ({ error } = await resend.emails.send(payload));
    if (!error) break;
    const msg = String(error.message || '').toLowerCase();
    const isQuota = String(error.name || '').includes('quota') || msg.includes('quota');
    const isRate = !isQuota && (error.statusCode === 429 || error.name === 'rate_limit_exceeded' || msg.includes('too many requests') || msg.includes('rate limit'));
    if (!isRate || attempt === 3) break;
    await new Promise((r) => setTimeout(r, 600 * (attempt + 1) + Math.floor(Math.random() * 400)));
  }
  if (error) {
    await redis.del(lockKey);
    throw new Error(String(error.message || error.name || 'Resend send failed').slice(0, 300));
  }
  // Se guarda en el ticket para que el admin lo muestre ("Rechazo enviado").
  // No se toca emailStatus: esa columna sigue siendo la del QR.
  const fresh = (await getTicket(ticket.id)) || ticket;
  fresh.rejectSentAt = new Date().toISOString();
  await redis.set('ticket:' + fresh.id, fresh);
  return { sent: true };
}

module.exports = {
  redis, MIN_AGE, REGISTER_MIN_AGE, FREE_CAP, PAID_CAP, EVENT_NAME, EVENT_DATE_LABEL, EVENT_SHORT_DATE, EVENT_ADDRESS, EVENT_MAPS_URL, EVENT_DATE_ISO, isPromoEntryValid, CONTACT_EMAIL, EMAIL_SUBJECT, SITE_URL,
  genTicketId, getCounters, incrCounter, decrCounter, checkCapacity, isCortesiaSoldOut, calcAge,
  getCortesiaStatus, setCortesiaManualOverride, resyncFreeCounter,
  createTicket, getTicket, getTicketByToken, checkInTicket, qrDataUrl, sendTicketEmail, markEmailStatus,
  voidTicket, unvoidTicket, listAllTickets, listEventTickets, findConflictingFreeTicket,
  tableKey, claimTable, releaseTable, soldTableUnits, PROMO_VALIDITY_LABEL,
  reserveOrderIdentity, createOrder, getOrder, getOrderByToken, sendOrderEmail, sendPurchaseReceiptEmail,
  buildTicketEmailHtml, buildTicketEmailText, buildRejectEmailHtml, buildRejectEmailText, sendRejectEmail, REJECT_SUBJECT, tierValidityLabel, tierTypeLabel, ticketTypeLabel, ticketValidityLabel, entradaUrl, ordenUrl, getClientIp,
};
