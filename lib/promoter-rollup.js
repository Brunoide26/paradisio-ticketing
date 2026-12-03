// Números por promotor de una fecha (lo que se ve en el admin → Promotores
// y en el panel del jefe de promotores). Las entradas anuladas nunca cuentan.
const { listAllTickets } = require('./tickets');
const { listPromoters } = require('./promoters');
const { listInvites } = require('./invites');
const { eventIdOfTicket, eventIdOfInvite } = require('./events');

async function promoterRollup(eventId) {
  const [allT, allP, allI] = await Promise.all([listAllTickets(), listPromoters({ includeRemoved: true }), listInvites()]);
  const tickets = allT.filter((t) => eventIdOfTicket(t) === eventId);
  const invites = allI.filter((i) => eventIdOfInvite(i) === eventId);
  // Un eliminado sólo se muestra si tuvo movimiento en la fecha consultada.
  const promoters = allP.filter((p) => !p.removed
    || tickets.some((t) => t.promoterCode === p.code) || invites.some((i) => i.promoterCode === p.code));

  const stats = promoters.map((p) => {
    const own = tickets.filter((t) => t.promoterCode === p.code && !t.voided);
    const cortesias = own.filter((t) => t.type === 'free').length;
    const pagadas = own.filter((t) => t.type === 'paid').length;
    const invitaciones = own.filter((t) => t.type === 'promo').length;
    const pendientes = own.filter((t) => t.type === 'promo' && t.pending).length;
    const mesas = own.filter((t) => t.type === 'table').length;
    const vip = own.filter((t) => t.type === 'vip').length;
    const personas = cortesias + pagadas + invitaciones + vip;
    const ownCodes = invites.filter((i) => i.promoterCode === p.code && !i.revoked);
    const codigos = ownCodes.length;
    const codigosLibres = ownCodes.filter((i) => !i.ticketId).length;
    // Revenue is per ORDER, not per ticket: a Duo/Trio charges once (see
    // api/charge.js) and stores that same order total as `amount` on
    // EVERY ticket in the order, so summing amount per ticket would
    // double/triple-count a group sale's revenue. Count each order's
    // amount exactly once (keyed by orderId) instead -- an individual
    // sale has no other ticket sharing its orderId, so it's unaffected.
    const paidOrderAmounts = new Map();
    own.filter((t) => t.type === 'paid').forEach((t) => {
      const key = t.orderId || t.id;
      if (!paidOrderAmounts.has(key)) paidOrderAmounts.set(key, t.amount || 0);
    });
    // Las entradas pagadas guardan su propio monto (una por asistente); las
    // órdenes viejas (28/08) guardaban el total de la orden en cada ticket,
    // de ahí la deduplicación por orden de arriba para esas.
    const ingresoEntradas = own.some((t) => t.type === 'paid' && t.sku)
      ? own.filter((t) => t.type === 'paid').reduce((sum, t) => sum + (t.amount || 0), 0)
      : [...paidOrderAmounts.values()].reduce((sum, a) => sum + a, 0);
    const ingresoMesas = own.filter((t) => t.type === 'table').reduce((sum, t) => sum + (t.amount || 0), 0);
    const ingreso = Math.round((ingresoEntradas + ingresoMesas) * 100) / 100;
    // Todo el que cruzó la puerta cuenta como ingreso, haya llegado a tiempo
    // o después del corte. Los tardíos se separan en cobrados y gratis
    // según lo que marcó el staff en el scanner.
    const ingresaron = own.filter((t) => t.checkedIn).length;
    const late = own.filter((t) => t.checkedIn && t.lateEntry);
    const tardeCobrado = late.filter((t) => t.lateCharged).length;
    const tardeGratis = late.length - tardeCobrado;
    const aTiempo = ingresaron - late.length;
    const conversion = personas > 0 ? Math.round((ingresaron / personas) * 1000) / 10 : 0;
    return {
      code: p.code, name: p.name, active: p.active,
      cortesias, pagadas, invitaciones, vip, pendientes, mesas, codigos, codigosLibres, personas, ingreso, ingresaron, conversion,
      aTiempo, tardeCobrado, tardeGratis, custom: !!p.custom, removed: !!p.removed,
    };
  });

  return { promoters, tickets, invites, stats };
}

module.exports = { promoterRollup };
