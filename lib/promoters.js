// The launch promoters — codes are first names because they're voice-friendly
// (dictated over a call, typed from memory, easy to correct if misspelled).
// Name/code pairs are static, so a new code needs a code change + deploy;
// only the active/inactive flag is mutable at runtime (Redis-backed) so an
// existing code can be shut off without a redeploy.
const { redis } = require('./tickets');

// Equipo vigente (desde el 14/11): GONZALO, ANTONIA, MICAELA, MARLO, ISAURA
// y los 13 nuevos. Los marcados retired: true ya no están en el equipo: no
// aparecen en la lista, su link deja de atribuir y no generan códigos, pero
// lo que trajeron sigue a su nombre. Ver ROSTER_SINCE más abajo para los
// promotores agregados desde el admin.
const PROMOTERS = [
  { code: 'SERGIO', name: 'Sergio Requena', retired: true },
  { code: 'GUILLERMO', name: 'Guillermo Chiroque', retired: true },
  { code: 'LUCIENNE', name: 'Lucienne Navach', retired: true },
  { code: 'DIEGO', name: 'Diego Murdoch', retired: true },
  { code: 'DANIEL', name: 'Daniel Gurtra', retired: true },
  { code: 'MARIANO', name: 'Mariano Gambirazio', retired: true },
  { code: 'JOSUE', name: 'Josué Masalias', retired: true },
  { code: 'ALEJANDRO', name: 'Alejandro Garay', retired: true },
  { code: 'JOAQUIN', name: 'Joaquín Velasco', retired: true },
  { code: 'GONZALO', name: 'Gonzalo Abad' },
  { code: 'GABRIEL', name: 'Gabriel Zarzar', retired: true },
  { code: 'CAROLINA', name: 'Carolina Huamán', retired: true },
  { code: 'MICAELA', name: 'Micaela Byrne' },
  { code: 'ANTONELLA', name: 'Antonella Meléndez', retired: true },
  { code: 'MANUELA', name: 'Manuela Trujillo', retired: true },
  { code: 'PADRON', name: 'Alejandro Padrón', retired: true },
  { code: 'PARADISIO', name: 'Paradisio Club', retired: true },
  // MICAELAO and ANTONIA are distinct codes/people from MICAELA and
  // ANTONELLA above, not renames or reuses of them.
  { code: 'MICAELAO', name: 'Micaela Ortiz', retired: true },
  { code: 'ANTONIA', name: 'Antonia' },
  { code: 'JUANI', name: 'Juan Nicolás Montoya', retired: true },
  { code: 'ISABELLA', name: 'Isabella Carranza', retired: true },
  { code: 'MARLO', name: 'Marlo' },
  { code: 'ISAURA', name: 'Isaura' },
  // Nuevos (14/11). Dos Danielas y dos Diegos: se distinguen por la inicial
  // del apellido, igual que en addPromoter.
  { code: 'MACARENA', name: 'Macarena Araoz' },
  { code: 'FLAVIA', name: 'Flavia Coquis' },
  { code: 'DANIELAI', name: 'Daniela Igreda' },
  { code: 'OLENKA', name: 'Olenka Osorio' },
  { code: 'ANDREA', name: 'Andrea Ismodes' },
  { code: 'DANIELAP', name: 'Daniela Paredes' },
  { code: 'MARIANA', name: 'Mariana Cabrera' },
  { code: 'SEBASTIAN', name: 'Sebastián Villafuerte' },
  { code: 'DIEGOC', name: 'Diego Chiappe' },
  { code: 'DIEGOH', name: 'Diego Huamanchumo' },
  { code: 'MATIAS', name: 'Matías Serra' },
  { code: 'SANTIAGO', name: 'Santiago Díaz' },
  { code: 'MATEO', name: 'Mateo Ruesta' },
];
// Promotores agregados desde el admin ANTES de esta fecha también salen del
// equipo; los que se agreguen desde el admin después siguen normales.
const ROSTER_SINCE = '2026-11-10T00:00:00-05:00';
const PROMOTERS_BY_CODE = new Map(PROMOTERS.map((p) => [p.code, p]));

// Promotores agregados desde el admin (sin redeploy). Viven en Redis como
// una lista de { code, name, createdAt } y se suman a los fijos de arriba.
const CUSTOM_KEY = 'promoters_custom';

async function getCustomPromoters() {
  const list = await redis.get(CUSTOM_KEY);
  return Array.isArray(list) ? list : [];
}

async function allPromoterBases() {
  const custom = await getCustomPromoters();
  const seen = new Set(PROMOTERS.map((p) => p.code));
  return PROMOTERS.concat(custom.filter((p) => !seen.has(p.code)));
}

// Promotores eliminados desde el admin. No se borra nada de verdad: el
// código queda reservado (no se reasigna a otra persona) y sus entradas ya
// emitidas siguen válidas y atribuidas; sólo dejan de aparecer en la lista
// y no pueden recibir códigos nuevos.
const REMOVED_KEY = 'promoters_removed';

// Fuera del equipo y fuera de todas las listas (admin, panel del jefe,
// exportes), aunque hayan tenido movimiento en una fecha. Sus links y
// códigos dejan de funcionar; las entradas que ya emitieron siguen válidas.
const PURGED_CODES = new Set(['GONZALO', 'MICAELA']);
const PURGED_NAMES = new Set(['micaela byrne', 'gonzalo abad', 'sergio chiroque', 'guillermo chiroque', 'diego murdoch', 'josue masalias', 'alejandro garay', 'joaquin velasco']);
const normName = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function isPurged(p) { return !!p && (PURGED_CODES.has(p.code) || PURGED_NAMES.has(normName(p.name))); }

async function getRemovedCodes() {
  const [v, custom] = await Promise.all([redis.get(REMOVED_KEY), getCustomPromoters()]);
  const removed = new Set(Array.isArray(v) ? v : []);
  PROMOTERS.filter((p) => p.retired || isPurged(p)).forEach((p) => removed.add(p.code));
  custom.filter(isPurged).forEach((p) => removed.add(p.code));
  const since = new Date(ROSTER_SINCE).getTime();
  const team = new Set(PROMOTERS.filter((p) => !p.retired).map((p) => p.code));
  custom.forEach((p) => {
    if (team.has(p.code)) return; // p. ej. ISAURA: agregada antes desde el admin y ahora en el equipo fijo
    if (!p.createdAt || new Date(p.createdAt).getTime() < since) removed.add(p.code);
  });
  return removed;
}

async function removePromoter(code) {
  const norm = normalizeCode(code);
  if (!(await findBase(norm))) return { ok: false, reason: 'not_found' };
  const removed = await getRemovedCodes();
  removed.add(norm);
  await redis.set(REMOVED_KEY, [...removed]);
  return { ok: true, code: norm };
}

async function findBase(code) {
  if (PROMOTERS_BY_CODE.has(code)) return PROMOTERS_BY_CODE.get(code);
  return (await getCustomPromoters()).find((p) => p.code === code) || null;
}

// Código = primer nombre en mayúsculas sin tildes (como los fijos). Si ya
// existe, se le agrega la inicial del apellido, y si no alcanza, un número.
function baseCodeFromName(name) {
  const parts = String(name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toUpperCase().replace(/[^A-Z ]/g, '').trim().split(/\s+/).filter(Boolean);
  return parts;
}

async function addPromoter(name) {
  const clean = String(name || '').trim().replace(/\s+/g, ' ');
  if (clean.length < 2 || clean.length > 60) return { ok: false, reason: 'invalid_name' };
  const parts = baseCodeFromName(clean);
  if (!parts.length) return { ok: false, reason: 'invalid_name' };
  const all = await allPromoterBases();
  const taken = new Set(all.map((p) => p.code));
  let code = parts[0].slice(0, 16);
  if (taken.has(code) && parts[1]) code = (parts[0] + parts[1][0]).slice(0, 16);
  let n = 2;
  const stem = code;
  while (taken.has(code)) code = stem + (n++);
  const custom = await getCustomPromoters();
  const promoter = { code, name: clean, createdAt: new Date().toISOString() };
  custom.push(promoter);
  await redis.set(CUSTOM_KEY, custom);
  return { ok: true, promoter: { ...promoter, active: true } };
}

// Descuento por comprar desde el link de un promotor. Hoy 0 (sólo atribución):
// los links son públicos y se comparten en stories. Para activarlo, poner
// PROMOTER_DISCOUNT_RATE=0.10 en Vercel.
const DISCOUNT_RATE = Math.max(0, Math.min(0.5, parseFloat(process.env.PROMOTER_DISCOUNT_RATE || '0') || 0));

function normalizeCode(code) {
  return (code || '').trim().toUpperCase();
}

// Stored as a small object, never a bare boolean or a bare numeric-looking
// string. @upstash/redis's response decoder has no case for a boolean-typed
// REST result (only string/number/object) and always decodes one to
// undefined; separately, its "smart" string deserializer auto-JSON.parses
// any stored string that looks like a JSON literal ('0', '1', 'false', ...)
// back into that literal's native type, which defeats a plain string flag
// too. An object is the one shape this SDK round-trips reliably — same
// pattern already used for every other piece of state in lib/tickets.js.
async function isActive(code) {
  const flag = await redis.get('promoter_active:' + code);
  // Unset means never toggled off — default active.
  return !flag || flag.active !== false;
}

// Only returns known codes; active state is layered on separately so callers
// that need to show an admin toggle can still see an inactive promoter's name.
async function getPromoter(code) {
  const norm = normalizeCode(code);
  if (!norm) return null;
  const base = await findBase(norm);
  if (!base) return null;
  const removed = (await getRemovedCodes()).has(norm);
  return { code: norm, name: base.name, active: !removed && await isActive(norm), removed };
}

// includeRemoved: el admin lo usa para seguir mostrando, en fechas pasadas,
// a un promotor eliminado que sí tuvo entradas en esa fecha.
async function listPromoters({ includeRemoved = false } = {}) {
  const [bases, removed] = await Promise.all([allPromoterBases(), getRemovedCodes()]);
  const kept = bases.filter((p) => !isPurged(p));
  const visible = includeRemoved ? kept : kept.filter((p) => !removed.has(p.code));
  const flags = await Promise.all(visible.map((p) => isActive(p.code)));
  return visible.map((p, i) => ({
    code: p.code, name: p.name, active: flags[i] && !removed.has(p.code),
    custom: !PROMOTERS_BY_CODE.has(p.code), removed: removed.has(p.code),
  }));
}

async function setPromoterActive(code, active) {
  const norm = normalizeCode(code);
  if (!(await findBase(norm))) return { ok: false, reason: 'not_found' };
  await redis.set('promoter_active:' + norm, { active: !!active });
  return { ok: true };
}

// The one function checkout/landing code should call: an unknown or
// deactivated code both resolve to null, so callers treat them identically
// to "no code given" — never an error, never a block.
async function resolveActivePromoter(code) {
  const p = await getPromoter(code);
  return p && p.active ? p : null;
}

// Integer-cents math so 10% off a soles price with a .50 remainder (e.g.
// S/35 -> S/3.50 off) never drifts from floating point rounding.
function applyDiscount(priceSoles) {
  const subtotalCents = Math.round(priceSoles * 100);
  if (!DISCOUNT_RATE) return { subtotalCents, discountCents: 0, totalCents: subtotalCents };
  const discountCents = Math.round(subtotalCents * DISCOUNT_RATE);
  const totalCents = subtotalCents - discountCents;
  return { subtotalCents, discountCents, totalCents };
}

// Códigos de los promotores purgados (para sacarlos también de rankings que
// se arman desde los tickets).
async function purgedCodes() {
  const bases = await allPromoterBases();
  return new Set(bases.filter(isPurged).map((p) => p.code).concat([...PURGED_CODES]));
}

module.exports = {
  PROMOTERS, DISCOUNT_RATE, getRemovedCodes, purgedCodes,
  normalizeCode, getPromoter, listPromoters, setPromoterActive, resolveActivePromoter, applyDiscount, addPromoter, removePromoter,
};
