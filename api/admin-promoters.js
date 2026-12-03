const { listAllTickets } = require('../lib/tickets');
const { listPromoters, addPromoter, removePromoter } = require('../lib/promoters');
const { setInviteRevoked } = require('../lib/invites');
const { addQuota, resetPassword, createMissingLogins, adminPortalStats, DEFAULT_QUOTA, INVITE_DEADLINE, listLeads, setLead } = require('../lib/promoter-portal');
const { promoterRollup } = require('../lib/promoter-rollup');
const { listInvites } = require('../lib/invites');
const { CURRENT_EVENT_ID, eventIdOfTicket, eventIdOfInvite } = require('../lib/events');

// Per-promoter rollup for the admin "Promotores" tab. Voided tickets never
// count toward any promoter's numbers — a voided ticket isn't a real sale
// or a real attendee, same "vigente" treatment used everywhere else in the
// admin panel. Bounced-email tickets ARE still counted here (a QR that was
// generated and, for paid, actually charged, still happened, whether or not
// the delivery email bounced) — "Ingresaron" is the number that ultimately
// matters, and that's driven by checkedIn, not email delivery.
module.exports = async (req, res) => {
  try {
    const passcode = req.method === 'POST' ? (req.body || {}).passcode : req.query.passcode;
    if (passcode !== process.env.STAFF_PASSCODE) {
      return res.status(401).json({ error: 'unauthorized' });
    }

    // Agregar un promotor nuevo desde el admin (queda activo y listo para
    // recibir códigos, sin redeploy).
    // Agregar devuelve también su usuario y clave del portal (se ven una vez).
    if (req.method === 'POST' && (req.body || {}).action === 'add') {
      const result = await addPromoter(req.body.name);
      if (!result.ok) return res.status(400).json({ error: result.reason });
      const access = await resetPassword(result.promoter.code);
      return res.status(200).json({ ok: true, promoter: result.promoter, access: access.ok ? access : null });
    }

    // Portal de promotores: sumar cupo de códigos, crear accesos, nueva clave.
    const action = req.method === 'POST' ? (req.body || {}).action : null;
    if (action === 'quota') {
      const r = await addQuota(req.body.code, req.body.add);
      if (!r.ok) return res.status(400).json({ error: r.reason });
      return res.status(200).json(r);
    }
    // Jefe de promotores: entra por /promotor y ve el panel del equipo.
    if (action === 'set-lead') {
      const r = await setLead(req.body.code, !!req.body.lead);
      if (!r.ok) return res.status(404).json({ error: r.reason });
      return res.status(200).json(r);
    }
    if (action === 'create-logins') {
      return res.status(200).json({ ok: true, created: await createMissingLogins({ onlyHidden: !!req.body.redoHidden }) });
    }
    if (action === 'reset-password') {
      const r = await resetPassword(req.body.code);
      if (!r.ok) return res.status(404).json({ error: r.reason });
      return res.status(200).json({ ok: true, access: r });
    }

    // Todo por fecha: sólo los tickets y códigos del evento pedido (por
    // defecto, el vigente).
    // Eliminar un promotor: desaparece de la lista y sus códigos sin usar se
    // revocan (no se pueden canjear). Las entradas que ya sacaron sus
    // invitados siguen válidas y atribuidas a él.
    if (req.method === 'POST' && (req.body || {}).action === 'remove') {
      const result = await removePromoter(req.body.code);
      if (!result.ok) return res.status(404).json({ error: result.reason });
      const pending = (await listInvites()).filter((i) => i.promoterCode === result.code && !i.ticketId && !i.revoked);
      for (const i of pending) await setInviteRevoked(i.code, true);
      return res.status(200).json({ ok: true, code: result.code, revokedCodes: pending.length });
    }

    const eventId = (req.body && req.body.eventId) || (req.query && req.query.eventId) || CURRENT_EVENT_ID;
    const { promoters, stats: base } = await promoterRollup(eventId);
    const portal = await Promise.all(promoters.map((p) => adminPortalStats(p.code, eventId)));
    const leads = await listLeads();
    // Portal: cupo y códigos de la fecha. registrados/aprobados/entraronCodigo
    // cuentan sólo lo que entró con sus códigos.
    const stats = base.map((st, idx) => ({ ...st, ...portal[idx], lead: leads.has(st.code) }));

    return res.status(200).json({ promoters: stats, eventId, defaultQuota: DEFAULT_QUOTA, inviteDeadline: INVITE_DEADLINE.toISOString() });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error' });
  }
};
