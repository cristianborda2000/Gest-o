/* Owner-only payment controls. Authorization and receipt snapshots live on the server. */
(function (root) {
  'use strict';
  const { moneyLabel, friendly } = root.ZamaProjectData;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const dateLabel = value => /^\d{4}-\d{2}-\d{2}/.test(value || '') ? value.slice(0, 10).split('-').reverse().join('/') : 'A combinar';

  function mount({ host, project, owner, rpc, client, valid, today, onSaved, getProject, canRecord }) {
    let commercial = null, busy = false, downloading = false, loading;
    const requests = new Map();
    const current = () => valid() && host.isConnected;
    const message = (value, error = false) => {
      if (!current()) return;
      const output = host.querySelector('[data-payment-feedback]');
      if (!output) return;
      output.textContent = value; output.classList.toggle('is-error', error);
    };
    function draw() {
      if (!current()) return;
      if (!commercial?.total_cents) {
        host.innerHTML = '<section class="ceo-project-payments"><h3>Pagamentos e recibos</h3><p>Edite o projeto para informar o valor combinado da implementação e a data dos 50% finais.</p></section>';
        return;
      }
      const received = commercial.installments.filter(item => item.paid_at).reduce((sum, item) => sum + Number(item.amount_cents), 0);
      host.innerHTML = `<section class="ceo-project-payments">
        <div class="ceo-project-payment-heading"><div><span class="ceo-project-eyebrow">IMPLEMENTAÇÃO ZAMA</span><h3>Pagamentos e recibos</h3><p>A conclusão das etapas preserva o vencimento combinado.</p></div><strong>${esc(moneyLabel(commercial.total_cents))}<small>Valor do serviço</small></strong></div>
        <div class="ceo-project-payment-totals"><span>Recebido <strong>${esc(moneyLabel(received))}</strong></span><span>A receber <strong>${esc(moneyLabel(commercial.total_cents - received))}</strong></span></div>
        <p class="ceo-project-payment-feedback" data-payment-feedback role="status" aria-live="polite"></p>
        <div class="ceo-project-installments">${commercial.installments.map(item => `<article class="ceo-project-installment ${item.paid_at ? 'is-paid' : ''}" data-installment="${esc(item.kind)}">
          <div class="ceo-project-installment-title"><h4>${item.kind === 'entry' ? 'Entrada · 50%' : 'Saldo · 50%'}</h4><span>${item.paid_at ? 'Recebido' : 'A receber'}</span></div>
          <strong class="ceo-project-installment-amount">${esc(moneyLabel(item.amount_cents))}</strong><p>${item.paid_at ? `Recebido em ${dateLabel(item.paid_at)}` : item.kind === 'entry' ? 'Na contratação' : `Vencimento em ${dateLabel(item.due_date)}`}</p>
          ${item.paid_at && item.receipt_id ? `<button type="button" class="ceo-button primary" data-receipt-download="${esc(item.receipt_id)}">Baixar recibo PDF</button>` : item.kind === 'balance' && !commercial.installments.some(part => part.kind === 'entry' && part.paid_at) ? '<p class="ceo-project-payment-awaiting">Registre a entrada para liberar o recebimento do saldo.</p>' : `<button type="button" class="ceo-button" data-payment-open="${esc(item.kind)}">Registrar recebimento</button><form class="ceo-project-payment-form" data-payment-form="${esc(item.kind)}" hidden><label class="ceo-field">Data do recebimento<input type="date" name="paid_on" aria-label="Data do recebimento" required max="${esc(today())}" value="${esc(today())}"></label><label class="ceo-field">Forma de pagamento<select name="method" aria-label="Forma de pagamento"><option value="">Não informada</option><option value="Pix">Pix</option><option value="Transferência">Transferência</option><option value="Dinheiro">Dinheiro</option><option value="Cartão">Cartão</option><option value="Outro">Outro</option></select></label><p>Confirme somente após receber ${esc(moneyLabel(item.amount_cents))}. O recibo será gerado automaticamente.</p><div><button class="ceo-button" type="button" data-payment-cancel>Cancelar</button><button class="ceo-button primary" type="submit">Confirmar recebimento</button></div></form>`}
        </article>`).join('')}</div></section>`;
    }
    async function download(receiptId) {
      if (!/^[0-9a-f-]{36}$/i.test(receiptId)) throw new Error('RECEIPT_INVALID');
      const session = await client().auth.getSession();
      if (!current()) return;
      const token = session.data?.session?.access_token;
      if (!token) throw new Error('SESSION_REQUIRED');
      const response = await fetch(`/api/project-receipt?id=${encodeURIComponent(receiptId)}`, {
        headers: { Authorization: `Bearer ${token}` }, credentials: 'same-origin', cache: 'no-store'
      });
      if (!response.ok || !response.headers.get('Content-Type')?.includes('application/pdf')) throw new Error('RECEIPT_DOWNLOAD_FAILED');
      const blob = await response.blob();
      if (!current()) return;
      const url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = `recibo-zama-${receiptId}.pdf`;
      document.body.append(link); link.click(); link.remove();
      root.setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
    async function load() {
      host.innerHTML = '<p class="ceo-project-payment-feedback" role="status">Consultando pagamentos…</p>';
      try {
        const result = await rpc('zama_project_commercial_get', { p_owner: owner, p_id: project.id });
        if (!current()) return;
        commercial = result; draw();
      } catch (error) {
        if (current()) host.innerHTML = `<p class="ceo-form-error" role="alert">${esc(friendly(error))}</p><button type="button" class="ceo-button" data-payment-retry>Tentar novamente</button>`;
      }
    }
    async function downloadFrom(button) {
      if (!current() || busy || downloading) return;
      downloading = true;
      button.disabled = true; message('Preparando o PDF…');
      try { await download(button.dataset.receiptDownload); message('Recibo pronto para download.'); }
      catch { message('Não foi possível baixar o PDF. O recebimento continua registrado; tente novamente.', true); }
      finally {
        downloading = false;
        if (current()) button.disabled = false;
      }
    }
    async function generateReceipt() {
      await loading;
      if (!current() || busy || downloading || !commercial?.total_cents) return;
      const available = host.querySelectorAll('[data-receipt-download]');
      if (!available.length) {
        message('Registre um recebimento para gerar o recibo.');
      } else if (available.length === 1) {
        await downloadFrom(available[0]);
      } else {
        message('Escolha o recibo da entrada ou do saldo.');
      }
    }
    host.addEventListener('click', async event => {
      if (!current() || busy || downloading) return;
      const open = event.target.closest('[data-payment-open]'), cancel = event.target.closest('[data-payment-cancel]');
      if (open) {
        host.querySelectorAll('[data-payment-form]').forEach(form => { form.hidden = form.dataset.paymentForm !== open.dataset.paymentOpen; });
        host.querySelectorAll('[data-payment-open]').forEach(button => { button.hidden = button === open; });
        open.closest('article').querySelector('[name="paid_on"]').focus();
      }
      if (cancel) { cancel.closest('form').hidden = true; cancel.closest('article').querySelector('[data-payment-open]').hidden = false; }
      if (event.target.closest('[data-payment-retry]')) loading = load();
      const downloadButton = event.target.closest('[data-receipt-download]');
      if (downloadButton) await downloadFrom(downloadButton);
    });
    host.addEventListener('submit', async event => {
      const form = event.target.closest('[data-payment-form]');
      if (!form) return;
      event.preventDefault();
      if (!current() || busy || downloading || !form.reportValidity()) return;
      if (canRecord && !canRecord()) { message('Aguarde o salvamento das etapas antes de registrar o recebimento.'); return; }
      project = getProject?.() || project;
      const args = { p_owner: owner, p_id: project.id, p_installment: form.dataset.paymentForm, p_paid_on: form.elements.paid_on.value, p_revision: project.revision, p_amount_cents: commercial.installments.find(item => item.kind === form.dataset.paymentForm)?.amount_cents, p_method: form.elements.method.value || null };
      const key = JSON.stringify(args);
      if (!requests.has(key)) requests.set(key, root.crypto.randomUUID());
      args.p_request_id = requests.get(key);
      busy = true;
      host.querySelectorAll('button, input, select').forEach(control => { control.disabled = true; });
      message('Registrando o recebimento…');
      let saved = false;
      try {
        const result = await rpc('zama_project_payment_record', args);
        if (!current()) return;
        project = result.project; commercial = result.commercial; saved = true;
        await onSaved(result.project); draw(); message('Recebimento registrado. Preparando o recibo…');
        const receiptId = result.receipt?.id || commercial.installments.find(item => item.kind === args.p_installment)?.receipt_id;
        if (receiptId) await download(receiptId);
        message('Recebimento registrado e recibo pronto para download.');
      } catch (error) {
        message(saved ? 'Recebimento registrado. Use “Baixar recibo PDF” para tentar o download novamente.' : friendly(error), true);
      } finally {
        busy = false;
        if (current()) host.querySelectorAll('button, input, select').forEach(control => { control.disabled = false; });
      }
    });
    loading = load();
    return { generateReceipt };
  }
  root.ZamaProjectPayments = Object.freeze({ mount });
})(typeof window !== 'undefined' ? window : globalThis);
