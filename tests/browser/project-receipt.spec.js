const { test, expect } = require('@playwright/test');
const receiptId = '22222222-2222-4222-8222-222222222222';

async function setup(page, { authenticated = true, status = 200 } = {}) {
  const requests = [];
  await page.route('**/assets/js/env.js*', route => route.fulfill({ contentType: 'text/javascript', body: 'window.ZAMA_CONFIG={supabaseUrl:"https://test.supabase.co",supabaseAnonKey:"fixture-public-key"};' }));
  await page.route('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2', route => route.fulfill({ contentType: 'text/javascript', body: `
    window.fixtureReceiptSession=${authenticated ? '{access_token:"fixture-receipt-token",user:{id:"owner"}}' : 'null'};
    window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:window.fixtureReceiptSession}}),onAuthStateChange:handler=>{window.fixtureReceiptAuth=handler;return {data:{subscription:{unsubscribe(){}}}};}}})};
  ` }));
  await page.route('**/api/project-receipt?*', route => {
    requests.push({ url: route.request().url(), authorization: route.request().headers().authorization });
    return route.fulfill(status === 200 ? { contentType: 'application/pdf', body: Buffer.from('%PDF-1.4\nfixture\n%%EOF') } : { status, contentType: 'application/json', body: JSON.stringify({ error: 'Recibo não encontrado nesta conta.' }) });
  });
  await page.goto(`/project-receipt.html?id=${receiptId}`);
  return requests;
}

test('standalone receipt requires login, downloads with bearer auth and clears preview on sign-out', async ({ page }) => {
  const requests = await setup(page, { authenticated: false });
  await expect(page.getByRole('status')).toContainText('Entre na sua conta administrativa');
  await expect(page.getByRole('link', { name: 'Baixar PDF', exact: true })).toBeHidden();
  expect(requests).toEqual([]);
  await page.evaluate(() => {
    window.fixtureReceiptSession = { access_token: 'fixture-receipt-token', user: { id: 'owner' } };
    window.fixtureReceiptAuth('SIGNED_IN');
  });
  await page.getByRole('button', { name: 'Consultar novamente', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('Recibo disponível');
  await expect(page.locator('#preview')).toBeVisible();
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Baixar PDF', exact: true }).click();
  expect((await download).suggestedFilename()).toBe(`recibo-zama-${receiptId}.pdf`);
  expect(requests).toHaveLength(1);
  expect(requests[0].authorization).toBe('Bearer fixture-receipt-token');
  expect(requests[0].url).not.toContain('token');
  await page.evaluate(() => { window.fixtureReceiptSession = null; window.fixtureReceiptAuth('SIGNED_OUT'); });
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.locator('#preview')).not.toHaveAttribute('src');
  await expect(page.getByRole('link', { name: 'Baixar PDF', exact: true })).toBeHidden();
});

test('standalone receipt keeps a denied PDF hidden and explains the account mismatch', async ({ page }) => {
  await setup(page, { status: 404 });
  await expect(page.getByRole('status')).toHaveText('Recibo não encontrado nesta conta.');
  await expect(page.locator('#preview')).toBeHidden();
  await expect(page.getByRole('link', { name: 'Baixar PDF', exact: true })).toBeHidden();
});
