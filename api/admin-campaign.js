const { CAMPAIGNS, status, sendTest, sendPending, renderHtml } = require('../lib/campaign');

// Campañas de correo (admin). Requiere la clave del staff/admin.
//   { passcode, action: 'status' | 'test' | 'send', campaign, to? }
module.exports = async (req, res) => {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  const { passcode, action, campaign, to } = req.body || {};
  const valid = [process.env.STAFF_PASSCODE, process.env.CEO_PASSCODE].filter(Boolean);
  if (!passcode || !valid.includes(passcode)) return res.status(401).json({ error: 'unauthorized' });
  const c = CAMPAIGNS[campaign] || Object.values(CAMPAIGNS)[0];
  if (!c) return res.status(404).json({ error: 'no_campaign' });
  try {
    if (action === 'preview') return res.status(200).json({ html: renderHtml(c, { email: 'vista@previa.pe', firstName: 'Bruno' }) });
    if (action === 'test') return res.status(200).json(await sendTest(c, to));
    if (action === 'send') return res.status(200).json(await sendPending(c));
    return res.status(200).json(await status(c));
  } catch (err) {
    console.error('campaign', err);
    return res.status(500).json({ error: err.message || 'server_error' });
  }
};
