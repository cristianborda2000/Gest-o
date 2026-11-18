'use strict';
const { createClient } = require('@supabase/supabase-js');
const { renderReceipt } = require('./pdf');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function createHandler({ env = process.env, clientFactory = createClient, render = renderReceipt } = {}) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const send = (status, error) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify({ error })); };
    try {
      if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); return send(405, 'Método não permitido.'); }
      if (req.headers.origin && req.headers.origin !== env.APP_ORIGIN && !['http://localhost:5174', 'http://127.0.0.1:5174'].includes(req.headers.origin)) return send(403, 'Origem não autorizada.');
      const token = /^Bearer ([A-Za-z0-9._-]+)$/.exec(req.headers.authorization || '')?.[1];
      if (!token) return send(401, 'Entre no ZAMA para consultar o recibo.');
      const id = new URL(req.url, 'https://zama.invalid').searchParams.get('id');
      if (!uuid.test(id || '')) return send(400, 'Recibo inválido.');
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) return send(503, 'Serviço de recibos indisponível.');
      // Every RPC runs with the user's bearer token. The key is server-only and
      // is never used to bypass the receipt function's owner check.
      const client = clientFactory(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
        global: { headers: { Authorization: `Bearer ${token}` }, fetch: (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(10000) }) }
      });
      const { data: auth, error: authError } = await client.auth.getUser(token);
      if (authError || !auth?.user?.id) return send(401, 'Sua sessão expirou. Entre novamente.');
      const { data, error } = await client.rpc('zama_project_receipt_get', { p_owner: auth.user.id, p_receipt_id: id });
      if (error?.code === '42501' || error?.code === 'P0002' || error?.message === 'PROJECT_RECEIPT_NOT_FOUND' || !error && !data) return send(404, 'Recibo não encontrado nesta conta.');
      if (error) return send(503, 'Não foi possível consultar o recibo. Tente novamente.');
      const pdf = await render(data);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="recibo-zama-${id}.pdf"`);
      res.setHeader('Content-Length', pdf.length);
      res.end(pdf);
    } catch { return send(500, 'Não foi possível gerar o recibo. Tente novamente.'); }
  };
}
module.exports = { createHandler };
