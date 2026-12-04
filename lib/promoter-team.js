// Panel del jefe de promotores (/equipo): cómo va cada promotor en la fecha
// actual, en vivo. Sólo nombres y estados: nada de correo, teléfono ni DNI.
const { promoterRollup } = require('./promoter-rollup');
const { CURRENT_EVENT_ID } = require('./events');

// Meta de QRs de la fecha para el equipo de promotores.
const TEAM_GOAL = parseInt(process.env.TEAM_QR_GOAL, 10) || 700;

// Promotores que no se muestran en el panel del equipo (ni suman en sus
// totales). Siguen siendo promotores: sus links y códigos funcionan igual.
const HIDDEN_CODES = new Set(['GONZALO', 'MICAELA', 'PARADISIO']);
const HIDDEN_NAMES = ['micaela byrne', 'gonzalo abad', 'sergio chiroque', 'guillermo chiroque', 'diego murdoch', 'josue masalias', 'alejandro garay', 'joaquin velasco'];
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
function hiddenFromTeam(p) {
  return HIDDEN_CODES.has(p.code) || HIDDEN_NAMES.includes(norm(p.name));
}

const TYPE_LABEL = { promo: 'Free', vip: 'VIP', free: 'Cortesía', paid: 'Pagada', table: 'Mesa' };

function guestState(t) {
  if (t.checkedIn) return 'entro';
  if (t.type === 'promo' && t.pending) return 'pendiente';
  if (t.emailStatus === 'failed' || t.emailStatus === 'bounced') return 'correo_fallo';
  return 'qr_enviado';
}

async function teamView(eventId = CURRENT_EVENT_ID) {
  const roll = await promoterRollup(eventId);
  const promoters = roll.promoters.filter((p) => !hiddenFromTeam(p));
  const tickets = roll.tickets;
  const stats = roll.stats.filter((st) => !hiddenFromTeam(st));
  const names = new Map(promoters.map((p) => [p.code, p.name]));
  const mine = tickets.filter((t) => t.promoterCode && names.has(t.promoterCode) && !t.voided);

  const guests = {};
  for (const t of mine) {
    (guests[t.promoterCode] = guests[t.promoterCode] || []).push({
      name: t.name || '', type: TYPE_LABEL[t.type] || t.type, state: guestState(t),
      via: t.inviteCode ? 'codigo' : 'link',
      registeredAt: t.createdAt || null, checkedInAt: t.checkedIn ? (t.checkedInAt || null) : null,
    });
  }
  for (const k of Object.keys(guests)) guests[k].sort((a, b) => String(b.registeredAt).localeCompare(String(a.registeredAt)));

  const lastReg = (code) => (guests[code] && guests[code][0] && guests[code][0].registeredAt) || null;
  const team = stats.filter((s) => !s.removed || s.personas).map((s) => ({
    code: s.code, name: s.name, active: s.active,
    registros: s.personas, pendientes: s.pendientes, vip: s.vip || 0,
    qrEnviados: Math.max(0, s.personas - s.pendientes),
    ingresaron: s.ingresaron, conversion: s.conversion, codigosLibres: s.codigosLibres,
    ultimoRegistro: lastReg(s.code),
  })).sort((a, b) => b.ingresaron - a.ingresaron || b.registros - a.registros || a.name.localeCompare(b.name));

  // Últimos movimientos: registros e ingresos, del más reciente al más viejo.
  const feed = [];
  for (const t of mine) {
    const who = names.get(t.promoterCode);
    if (t.createdAt) feed.push({ at: t.createdAt, kind: 'registro', guest: t.name || '', promoter: who, type: TYPE_LABEL[t.type] || t.type });
    if (t.checkedIn && t.checkedInAt) feed.push({ at: t.checkedInAt, kind: 'ingreso', guest: t.name || '', promoter: who, type: TYPE_LABEL[t.type] || t.type });
  }
  feed.sort((a, b) => String(b.at).localeCompare(String(a.at)));

  // Ingresos por 15 minutos (la curva de la puerta).
  const buckets = new Map();
  for (const t of mine) {
    if (!t.checkedIn || !t.checkedInAt) continue;
    const d = new Date(t.checkedInAt); if (isNaN(d)) continue;
    d.setUTCMinutes(Math.floor(d.getUTCMinutes() / 15) * 15, 0, 0);
    const k = d.toISOString(); buckets.set(k, (buckets.get(k) || 0) + 1);
  }
  const curve = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([at, n]) => ({ at, n }));

  const sum = (f) => team.reduce((acc, p) => acc + (p[f] || 0), 0);
  const totals = { registros: sum('registros'), qrEnviados: sum('qrEnviados'), pendientes: sum('pendientes'), vip: sum('vip'), ingresaron: sum('ingresaron'), promotoresActivos: team.filter((p) => p.registros > 0).length };
  totals.goal = TEAM_GOAL;
  totals.goalPct = Math.round((totals.qrEnviados / TEAM_GOAL) * 1000) / 10;
  totals.conversion = totals.registros ? Math.round((totals.ingresaron / totals.registros) * 1000) / 10 : 0;

  return { eventId, generatedAt: new Date().toISOString(), totals, team, guests, feed: feed.slice(0, 40), curve };
}

module.exports = { teamView };
