const { validUnsub, unsubscribe } = require('../lib/campaign');

// Link de baja de los correos de campaña (GET desde el correo, POST one-click
// desde Gmail/Apple Mail por la cabecera List-Unsubscribe).
module.exports = async (req, res) => {
  const q = req.query || {};
  const email = String(q.e || '').trim().toLowerCase();
  if (!validUnsub(email, q.t)) {
    res.statusCode = 400; res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.end('<p style="font-family:sans-serif">Link inválido. Escríbenos a info@paradisioclub.com y te damos de baja.</p>');
  }
  try { await unsubscribe(email); } catch (e) { console.error('baja', e); return res.status(500).end('Error'); }
  if (req.method === 'POST') return res.status(200).end('ok');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.status(200).end(`<!DOCTYPE html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Baja · Paradisio</title><body style="margin:0;background:#0A0909;color:#F4F0EA;font-family:Helvetica,Arial,sans-serif;"><div style="max-width:460px;margin:18vh auto;padding:0 20px;"><h1 style="font-size:22px;font-weight:600;">Listo, te dimos de baja.</h1><p style="color:#8C877F;line-height:1.6;">${email.replace(/</g, '&lt;')} ya no recibirá correos de novedades de Paradisio. Si compras o te registras, igual te llegará tu QR.</p></div></body></html>`);
};
