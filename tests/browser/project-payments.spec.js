const { test, expect } = require('@playwright/test');
const { mock, seed } = require('./mock-supabase');
const id = '11111111-1111-4111-8111-111111111111';
const project = { id, title: 'Implementação Aurora', client_name: 'Aurora', company_name: 'Aurora', client_email: 'contato@aurora.invalid', client_phone: '5511999999999', status: 'in_progress', revision: 1, implementation_total_cents: 200001, balance_due_date: '2026-12-10', production_lists: [{ id: 'implementation', title: 'Implementação ZAMA', steps: [{ id: 'last', label: 'Configurar impressoras', done: false }] }] };
const dialog = page => page.locator('#ceoProjectDialog');
async function setup(page, opts = {}) {
  await mock(page, seed, { workspaces: { 'test-account': [{ owner_id: 'test-account', role: 'owner', name: 'ZAMA' }] }, projects: { 'test-account': [project] }, commercialAvailable: true, ...opts });
  if (page.viewportSize().width <= 720) await page.getByRole('button', { name: 'Abrir menu', exact: true }).click();
  await page.locator('.nav [data-module="projetos"]').click();
  await expect(page.locator(`[data-project-id="${id}"]`)).toBeVisible();
}
async function openPayments(page) {
  await page.getByRole('button', { name: 'Abrir projeto Implementação Aurora', exact: true }).click();
  await dialog(page).getByRole('tab', { name: 'Pagamentos', exact: true }).click();
  await expect(dialog(page).locator('[data-installment="entry"]')).toBeVisible();
}

test('creates an implementation in the existing project board with four business fields and five stages', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: '+ Novo projeto', exact: true }).click();
  await dialog(page).getByLabel('Nome da empresa', { exact: true }).fill('Padaria Horizonte');
  await dialog(page).getByLabel('WhatsApp do cliente', { exact: true }).fill('(11) 99999-8888');
  await dialog(page).getByLabel('E-mail do cliente', { exact: true }).fill('loja@horizonte.invalid');
  await dialog(page).getByLabel('Valor combinado da implementação (R$)', { exact: true }).fill('2.000,01');
  await dialog(page).getByLabel('Vencimento dos 50% finais', { exact: true }).fill('2026-12-10');
  await expect(dialog(page).locator('[data-step-id]')).toHaveCount(5);
  await expect(dialog(page).locator('[data-commercial-split]')).toContainText('1.000,01');
  await dialog(page).getByRole('button', { name: 'Criar projeto', exact: true }).click();
  await expect(dialog(page).getByRole('heading', { name: 'Implementação · Padaria Horizonte', exact: true })).toBeVisible();
  const saves = await page.evaluate(() => window.testRpcCalls.filter(call => call.name === 'zama_project_save'));
  expect(saves.at(-1).params.p_project).toMatchObject({ company_name: 'Padaria Horizonte', client_name: 'Padaria Horizonte', title: 'Implementação · Padaria Horizonte', client_email: 'loja@horizonte.invalid', client_phone: '5511999998888', implementation_total_cents: 200001, balance_due_date: '2026-12-10' });
  expect(saves.at(-1).params.p_project.production_lists[0].steps).toHaveLength(5);
  expect(await page.evaluate(() => window.testRpcCalls.some(call => call.name === 'zama_project_payment_record'))).toBe(false);
});

test('a confirmed entry payment retries with the same request and downloads an authenticated receipt', async ({ page }) => {
  await setup(page);
  let requestedReceipt;
  await page.route('**/api/project-receipt?*', async route => {
    requestedReceipt = { url: route.request().url(), authorization: route.request().headers().authorization };
    await route.fulfill({ contentType: 'application/pdf', body: Buffer.from('%PDF-1.4\nfixture\n%%EOF') });
  });
  await openPayments(page);
  await expect(dialog(page).locator('[data-installment="balance"]')).toContainText('Registre a entrada');
  await expect(dialog(page).locator('[data-installment="balance"] [data-payment-open]')).toHaveCount(0);
  const entry = dialog(page).locator('[data-installment="entry"]');
  await entry.getByRole('button', { name: 'Registrar recebimento', exact: true }).click();
  await entry.getByLabel('Forma de pagamento', { exact: true }).selectOption('Pix');
  await page.evaluate(() => window.testFailRpc = 'zama_project_payment_record');
  await entry.getByRole('button', { name: 'Confirmar recebimento', exact: true }).click();
  await expect(dialog(page).locator('[data-payment-feedback]')).toContainText('Não foi possível');
  await page.evaluate(() => {
    window.testFailRpc = '';
    const remote = JSON.parse(localStorage.getItem('test-cloud'));
    remote.data.financeiro.push({ id: 'project-entry-fixture', nome: 'Entrada do projeto Aurora', valor: 1000, tipo: 'Entrada', status: 'Pago', prazo: '2026-09-29', pagoEm: '2026-09-29' });
    remote.updated_at = 'project-receipt-revision';
    localStorage.setItem('test-cloud', JSON.stringify(remote));
  });
  const download = page.waitForEvent('download');
  await entry.getByRole('button', { name: 'Confirmar recebimento', exact: true }).click();
  expect((await download).suggestedFilename()).toMatch(/^recibo-zama-[\da-f-]+\.pdf$/);
  await expect(entry).toContainText('Recebido em 29/09/2026');
  await expect(entry.getByRole('button', { name: 'Baixar recibo PDF', exact: true })).toBeVisible();
  await expect(dialog(page).locator('[data-installment="balance"]')).toContainText('10/12/2026');
  await expect(dialog(page).locator('[data-installment="balance"] [data-payment-open]')).toBeVisible();
  const calls = await page.evaluate(() => window.testRpcCalls.filter(call => call.name === 'zama_project_payment_record'));
  expect(calls).toHaveLength(2);
  expect(calls[0].params.p_request_id).toBe(calls[1].params.p_request_id);
  expect(calls[1].params).toMatchObject({ p_amount_cents: 100000, p_method: 'Pix', p_installment: 'entry', p_paid_on: '2026-09-29' });
  expect(requestedReceipt.authorization).toBe('Bearer test-access-token');
  expect(requestedReceipt.url).not.toContain('token');
  expect(await page.evaluate(() => state.financeiro.some(item => item.id === 'project-entry-fixture'))).toBe(true);
  expect(await page.evaluate(() => cloudRevision)).toBe('project-receipt-revision');
  await page.reload(); await page.locator('.nav [data-module="projetos"]').click(); await openPayments(page);
  await expect(dialog(page).locator('[data-installment="entry"]')).toContainText('Recebido em');
});

test('administrator downloads the recorded receipt from the collapsed project card', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const receiptId = '33333333-3333-4333-8333-333333333333';
  await setup(page, { projects: { 'test-account': [{ ...project, payments: { entry: { id: receiptId, paid_on: '2026-09-29' } } }] } });
  const card = page.locator(`[data-project-id="${id}"]`);
  await expect(card.locator('[data-project-toggle]')).toHaveAttribute('aria-expanded', 'false');
  const requests = [];
  await page.route('**/api/project-receipt?*', async route => {
    requests.push({ id: new URL(route.request().url()).searchParams.get('id'), auth: route.request().headers().authorization });
    await route.fulfill({ contentType: 'application/pdf', body: Buffer.from('%PDF-1.4\nfixture\n%%EOF') });
  });
  const firstDownload = page.waitForEvent('download');
  await card.getByRole('button', { name: 'Gerar recibo de Implementação Aurora', exact: true }).click();
  expect((await firstDownload).suggestedFilename()).toBe(`recibo-zama-${receiptId}.pdf`);
  await expect(dialog(page).getByRole('tab', { name: 'Pagamentos', exact: true })).toHaveAttribute('aria-selected', 'true');
  await dialog(page).getByRole('tab', { name: 'Resumo', exact: true }).click();
  const secondDownload = page.waitForEvent('download');
  await dialog(page).getByRole('button', { name: 'Gerar recibo', exact: true }).click();
  expect((await secondDownload).suggestedFilename()).toBe(`recibo-zama-${receiptId}.pdf`);
  expect(requests).toEqual(Array.from({ length: 2 }, () => ({ id: receiptId, auth: 'Bearer test-access-token' })));
  expect(await page.evaluate(() => window.testRpcCalls.some(call => call.name === 'zama_project_payment_record'))).toBe(false);
});

test('receipt shortcut guides the administrator to record unpaid installments', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'Gerar recibo de Implementação Aurora', exact: true }).click();
  await expect(dialog(page).locator('[data-payment-feedback]')).toHaveText('Registre um recebimento para gerar o recibo.');
  await expect(dialog(page).getByRole('button', { name: 'Baixar recibo PDF', exact: true })).toHaveCount(0);
  await expect(dialog(page).getByRole('button', { name: 'Registrar recebimento', exact: true })).toBeVisible();
  expect(await page.evaluate(() => window.testRpcCalls.some(call => call.name === 'zama_project_payment_record'))).toBe(false);
});

test('finishing and reopening a project preserves the balance due date and pending payment', async ({ page }) => {
  await setup(page);
  await page.getByRole('button', { name: 'Abrir projeto Implementação Aurora', exact: true }).click();
  await dialog(page).getByRole('tab', { name: 'Processos', exact: true }).click();
  await dialog(page).locator('[data-quick-step="last"]').check();
  await expect(page.locator(`[data-project-id="${id}"]`)).toHaveAttribute('aria-busy', 'false');
  await expect(page.locator(`[data-project-id="${id}"] .ceo-project-status`)).toContainText('Concluído');
  await dialog(page).getByRole('tab', { name: 'Pagamentos', exact: true }).click();
  await expect(dialog(page).locator('[data-installment="balance"]')).toContainText('10/12/2026');
  await expect(dialog(page).locator('[data-installment="balance"]')).toContainText('A receber');
  await dialog(page).getByRole('tab', { name: 'Processos', exact: true }).click();
  await dialog(page).locator('[data-quick-step="last"]').uncheck();
  await expect(page.locator(`[data-project-id="${id}"] .ceo-project-status`)).toContainText('Em andamento');
  expect(await page.evaluate(() => window.testRpcCalls.some(call => call.name === 'zama_project_payment_record'))).toBe(false);
});

test('team members cannot see or load project payments', async ({ page }) => {
  const owner = 'shared-company';
  await page.addInitScript(() => sessionStorage.setItem('zama-workspace:test-account', 'shared-company'));
  await mock(page, seed, { workspaces: { 'test-account': [{ owner_id: 'test-account', role: 'owner', name: 'Minha empresa' }, { owner_id: owner, role: 'projects', name: 'ZAMA' }] }, rows: { [owner]: seed }, projects: { [owner]: [project] }, commercialAvailable: true });
  await page.getByRole('button', { name: 'Abrir projeto Implementação Aurora', exact: true }).click();
  await expect(page.locator('[data-project-receipt], [data-detail-receipt], [data-receipt-download]')).toHaveCount(0);
  await expect(dialog(page).getByRole('tab', { name: 'Pagamentos', exact: true })).toHaveCount(0);
  await dialog(page).getByRole('button', { name: 'Editar projeto', exact: true }).click();
  await expect(dialog(page).locator('[name="implementation_value"]')).toHaveCount(0);
  expect(await page.evaluate(() => window.testRpcCalls.some(call => call.name === 'zama_project_commercial_get'))).toBe(false);
});

test('payment controls fit a small phone', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page); await openPayments(page);
  await dialog(page).locator('[data-installment="entry"]').getByRole('button', { name: 'Registrar recebimento', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await dialog(page).evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await page.screenshot({ path: info.outputPath('project-payments-mobile.png') });
});
