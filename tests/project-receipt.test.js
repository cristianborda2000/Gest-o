'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { renderReceipt } = require('../services/project-receipt/pdf');
const { createHandler } = require('../services/project-receipt/http');
const { randomUUID } = require('node:crypto');
const receipt = () => ({ id: randomUUID(), number: 'ZAMA-2026-000001', installment: 'entry', amount_cents: 100000, total_cents: 200000, remaining_cents: 100000, paid_on: '2026-11-18', balance_due_date: '2026-12-10', issued_at: '2026-11-18T15:00:00Z', method: 'Pix', issuer: { brand: 'ZAMA', legal_name: '67.737.649 Christian Winquer Zamatelo Begazo', cnpj: '67.737.649/0001-60', address: 'Rua Doutor Pedro Arbues, 68, andar 2 - Luz, São Paulo/SP', postal_code: '01105-030' }, customer: { company_name: 'Empresa de Demonstração', email: 'teste@example.invalid', phone: '5511999990000' }, service: 'Implementação ZAMA' });

test('receipt PDF contains the confirmed payment, issuer and balance with readable accented text', async () => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const source = receipt(), pdf = await renderReceipt(source);
  const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true });
  const document = await task.promise;
  const page = await document.getPage(1), content = await page.getTextContent();
  const text = content.items.map(item => item.str).join(' ');
  assert.equal(document.numPages, 1);
  for (const value of ['67.737.649/0001-60', 'Empresa de Demonstração', 'Implementação ZAMA', '1.000,00', '2.000,00', '10/12/2026', '18/11/2026']) assert.ok(text.includes(value), value);
  await task.destroy();
});
test('receipt PDF rejects unsupported or unpaid records', async () => {
  assert.throws(() => renderReceipt({ ...receipt(), amount_cents: 0 }), /INVALID_RECEIPT/);
  assert.throws(() => renderReceipt({ ...receipt(), paid_on: null }), /INVALID_RECEIPT/);
});
test('receipt preserves every cent and keeps each amount on one line at the maximum supported value', async () => {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await renderReceipt({ ...receipt(), total_cents: 9007199254740991, amount_cents: 4503599627370495, remaining_cents: 4503599627370496 });
  const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true }), document = await task.promise;
  const content = await (await document.getPage(1)).getTextContent();
  assert.equal(document.numPages, 1);
  for (const value of ['90.071.992.547.409,91', '45.035.996.273.704,95', '45.035.996.273.704,96']) {
    assert.ok(content.items.some(item => item.str === `R$ ${value}`), value);
  }
  await task.destroy();
});
async function invoke(options = {}) {
  const sample = receipt(), owner = randomUUID(); let rpcArgs, rendered = false;
  const config = { SUPABASE_URL: 'https://fixture.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'fixture-key', APP_ORIGIN: 'https://zama.example' };
  const handler = createHandler({ env: config, clientFactory(url, key, config) {
    assert.equal(config.global.headers.Authorization, 'Bearer fixture-token');
    return { auth: { getUser: async () => options.authError ? { error: {} } : { data: { user: { id: owner } } } }, rpc: async (name, args) => { assert.equal(name, 'zama_project_receipt_get'); rpcArgs = args; return options.rpcError ? { error: { code: options.rpcError } } : { data: sample }; } };
  }, render: async input => { assert.equal(input, sample); rendered = true; return Buffer.from('%PDF-fixture'); } });
  const headers = {}; let body, status;
  await handler({ method: options.method || 'GET', url: `/api/project-receipt?id=${sample.id}&owner_id=other`, headers: { authorization: 'Bearer fixture-token', ...options.headers } }, { setHeader: (key, value) => headers[key] = value, set statusCode(value) { status = value; }, end: value => body = value });
  return { status, headers, body, rpcArgs, owner, rendered };
}
test('receipt HTTP binds owner to verified session and returns private PDF attachment', async () => {
  const result = await invoke();
  assert.equal(result.status, 200); assert.equal(result.rpcArgs.p_owner, result.owner);
  assert.equal(result.headers['Cache-Control'], 'private, no-store');
  assert.equal(result.headers['Content-Type'], 'application/pdf');
  assert.match(result.headers['Content-Disposition'], /^attachment/);
});
test('receipt HTTP refuses absent/invalid sessions, foreign origins and other owners before PDF rendering', async () => {
  for (const [options, expected] of [[{ headers: { authorization: '' } }, 401], [{ authError: true }, 401], [{ rpcError: '42501' }, 404], [{ headers: { origin: 'https://other.example' } }, 403], [{ method: 'POST' }, 405]]) {
    const result = await invoke(options); assert.equal(result.status, expected); assert.equal(result.rendered, false);
  }
});
