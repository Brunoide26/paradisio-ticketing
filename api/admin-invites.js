const { listInvites, generateInvites, setInviteRevoked, MAX_BATCH } = require('../lib/invites');
const { getPromoter } = require('../lib/promoters');
const { generateVipInvites, MAX_VIP_BATCH } = require('../lib/promoter-portal');

// Códigos de invitación por promotor (pestaña "Códigos" del admin).
//   { passcode, action: 'list' }
//   { passcode, action: 'generate', promoterCode, count }
//   { passcode, action: 'revoke' | 'unrevoke', code }
// Revocar un código sin usar lo deja inservible; uno ya canjeado no se toca
// -- para invalidar esa entrada se anula el ticket como siempre.
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  try {
    const { passcode, action } = req.body || {};
    if (passcode !== process.env.STAFF_PASSCODE) return res.status(401).json({ error: 'unauthorized' });

    if (action === 'generate') {
      const { promoterCode, count } = req.body;
      const promoter = await getPromoter(promoterCode);
      if (!promoter) return res.status(400).json({ error: 'invalid_promoter' });
      if (promoter.removed || !promoter.active) return res.status(400).json({ error: 'inactive_promoter' });
      const n = parseInt(count, 10);
      if (!n || n < 1 || n > MAX_BATCH) return res.status(400).json({ error: 'invalid_count', max: MAX_BATCH });
      const created = await generateInvites(promoter.code, n);
      return res.status(200).json({ ok: true, created });
    }

    // Códigos VIP asignados a un promotor (fecha actual, fuera de su cupo).
    if (action === 'generate_vip') {
      const promoter = await getPromoter(req.body.promoterCode);
      if (!promoter) return res.status(400).json({ error: 'invalid_promoter' });
      if (promoter.removed || !promoter.active) return res.status(400).json({ error: 'inactive_promoter' });
      const n = parseInt(req.body.count, 10);
      if (!n || n < 1 || n > MAX_VIP_BATCH) return res.status(400).json({ error: 'invalid_count', max: MAX_VIP_BATCH });
      const created = await generateVipInvites(promoter, n);
      return res.status(200).json({ ok: true, created });
    }

    // Lista de códigos VIP de la fecha con quién lo usó y si ya entró.
    if (action === 'list_vip') {
      const { listInvites: all } = require('../lib/invites');
      const { redis } = require('../lib/tickets');
      const { CURRENT_EVENT_ID } = require('../lib/events');
      const vip = (await all()).filter((i) => i.tier === 'vip' && i.eventId === CURRENT_EVENT_ID);
      const used = vip.filter((i) => i.ticketId);
      const tickets = new Map();
      for (let i = 0; i < used.length; i += 200) {
        const rows = await redis.mget(...used.slice(i, i + 200).map((u) => 'ticket:' + u.ticketId));
        rows.forEach((t) => { if (t) tickets.set(t.id, t); });
      }
      const rows = vip.map((i) => {
        const t = i.ticketId ? tickets.get(i.ticketId) : null;
        return {
          code: i.code, promoterCode: i.promoterCode, issuedBy: i.issuedBy || null, createdAt: i.createdAt, revoked: !!i.revoked,
          guest: t ? { name: t.name, email: t.email, emailStatus: t.emailStatus || null, checkedIn: !!t.checkedIn, voided: !!t.voided } : null,
        };
      });
      return res.status(200).json({ ok: true, invites: rows, max: MAX_VIP_BATCH });
    }

    if (action === 'revoke' || action === 'unrevoke') {
      const result = await setInviteRevoked(req.body.code, action === 'revoke');
      if (!result.ok) return res.status(404).json({ error: 'not_found' });
      return res.status(200).json({ ok: true, invite: result.invite });
    }

    const invites = await listInvites();
    return res.status(200).json({ invites, maxBatch: MAX_BATCH });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'server_error' });
  }
};
