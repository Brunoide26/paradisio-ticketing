const { CAMPAIGNS, status, sendTest, sendPending, renderHtml, setList, getList, tracking } = require('../lib/campaign');

// Campañas de correo (admin). Requiere la clave del staff/admin.
//   { passcode, action: 'status' | 'test' | 'send', campaign, to? }
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  const { passcode, action, campaign, to, emails } = req.body || {};
  const valid = [process.env.STAFF_PASSCODE, process.env.CEO_PASSCODE].filter(Boolean);
  if (!passcode || !valid.includes(passcode)) return res.status(401).json({ error: 'unauthorized' });
  const c = CAMPAIGNS[campaign || 'beats-2026-12-03'];
  if (!c) return res.status(404).json({ error: 'no_campaign' });
  try {
    if (action === 'set-list') { const r = await setList(c, emails); return res.status(200).json({ ...r, ...(await status(c)) }); }
    if (action === 'tracking') return res.status(200).json(await tracking(c));
    if (action === 'get-list') return res.status(200).json({ emails: await getList(c) });
    if (action === 'preview') return res.status(200).json({ html: renderHtml(c, { email: 'vista@previa.pe', firstName: c.kind === 'list' ? '' : 'Bruno' }) });
    if (action === 'test') return res.status(200).json(await sendTest(c, to));
    if (action === 'send') return res.status(200).json(await sendPending(c));
    return res.status(200).json(await status(c));
  } catch (err) {
    console.error('campaign', err);
    return res.status(500).json({ error: err.message || 'server_error' });
  }
};
