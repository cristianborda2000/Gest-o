(async () => {
  'use strict';
  const el = id => document.getElementById(id), config = window.ZAMA_CONFIG || {};
  const id = new URLSearchParams(location.search).get('id');
  if (window.top !== window.self || !/^[0-9a-f-]{36}$/i.test(id || '') || !window.supabase || !config.supabaseUrl || !config.supabaseAnonKey) { el('status').textContent = 'Abra um link de recibo válido no ZAMA.'; return; }
  const client = window.supabase.createClient(config.supabaseUrl, config.supabaseAnonKey);
  let objectUrl, generation = 0;
  function clear() { generation++; el('preview').removeAttribute('src'); el('preview').hidden = true; el('download').hidden = true; el('download').removeAttribute('href'); if (objectUrl) URL.revokeObjectURL(objectUrl); objectUrl = null; }
  async function load() {
    clear(); const ticket = generation;
    el('status').textContent = 'Consultando recibo…'; el('reload').disabled = true;
    try {
      const { data, error } = await client.auth.getSession();
      if (error || !data.session) throw new Error('Entre na sua conta administrativa do ZAMA para consultar este recibo.');
      const response = await fetch(`/api/project-receipt?id=${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${data.session.access_token}` }, redirect: 'error', cache: 'no-store' });
      if (!response.ok) throw new Error((await response.json()).error || 'Não foi possível consultar o recibo.');
      const blob = await response.blob(); if (ticket !== generation) return;
      objectUrl = URL.createObjectURL(blob);
      el('download').href = objectUrl; el('download').download = `recibo-zama-${id}.pdf`; el('download').hidden = false;
      el('preview').src = objectUrl; el('preview').hidden = false;
      el('status').textContent = 'Recibo disponível. Baixe o PDF para enviar ao cliente.';
    } catch (error) { if (ticket === generation) el('status').textContent = error.message; }
    finally { if (ticket === generation) el('reload').disabled = false; }
  }
  client.auth.onAuthStateChange(event => { if (['SIGNED_OUT', 'SIGNED_IN', 'USER_UPDATED'].includes(event)) { clear(); el('reload').disabled = false; el('status').textContent = 'Sessão alterada. Consulte novamente.'; } });
  el('reload').addEventListener('click', load); window.addEventListener('pagehide', clear);
  await load();
})();
