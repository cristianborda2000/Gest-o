'use strict';
// Isolated browser fixture. No real account, authorization or business data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdirSync } = require('node:fs');
const { resolve } = require('node:path');
process.env.PLAYWRIGHT_BROWSERS_PATH ||= resolve(__dirname, '../.playwright');
const { chromium } = require('playwright');
const origin = 'https://zama.example';
async function fixture(t, requested = false) {
  const browser = await chromium.launch({ headless: true }); t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 740 } }), posts = [];
  const state = { enabled: true };
  const params = { client_id: 'fixture', redirect_uri: 'https://client.example/callback', state: 'fixture', scope: requested ? 'zama:private zama:projects:write' : 'zama:private' };
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === 'cdn.jsdelivr.net') return route.fulfill({ contentType: 'application/javascript', body: "window.supabase={createClient:()=>({auth:{getSession:async()=>({data:{session:{access_token:'fixture',user:{id:'fixture',email:'owner@example.test'}}}}),onAuthStateChange:callback=>{window.fixtureAuthChange=callback;return {};}}})};" });
    if (url.pathname === '/assets/js/env.js') return route.fulfill({ contentType: 'application/javascript', body: "window.ZAMA_CONFIG={supabaseUrl:'https://supabase.example',supabaseAnonKey:'fixture'};" });
    if (url.pathname === '/.well-known/oauth-authorization-server') return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ issuer: origin, grant_types_supported: ['authorization_code'], scopes_supported: ['zama:private', ...(state.enabled ? ['zama:projects:write'] : [])] }) });
    if (url.pathname === '/api/dot-oauth/consent') {
      posts.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture"}' });
    }
    const files = { '/dot-authorize.html': ['app/dot-authorize.html', 'text/html'], '/assets/js/dot-authorize.js': ['app/assets/js/dot-authorize.js', 'application/javascript'], '/assets/dot-confirm.css': ['app/assets/dot-confirm.css', 'text/css'] };
    if (url.origin === origin && files[url.pathname]) return route.fulfill({ contentType: files[url.pathname][1], body: readFileSync(files[url.pathname][0]) });
    return route.abort();
  });
  return { page, posts, state, open: () => page.goto(`${origin}/dot-authorize.html?${new URLSearchParams(params)}`), ready: () => page.waitForFunction(() => !document.getElementById('allow').disabled), failed: () => page.waitForFunction(() => document.getElementById('status').textContent.startsWith('Não foi possível')) };
}
test('project consent is unchecked, explicit, readable at 320px and never submits on page load', async t => {
  const f = await fixture(t); await f.open(); await f.ready();
  assert.equal(f.posts.length, 0);
  assert.equal(await f.page.locator('#projects-option').isVisible(), true);
  assert.equal(await f.page.locator('#projects-consent').isChecked(), false);
  assert.equal(await f.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await f.page.locator('#projects-consent').check();
  assert.match(await f.page.locator('#permissions').textContent(), /não confirmam pagamentos/);
  assert.match(await f.page.locator('#permissions').textContent(), /Não consulta senhas/);
  mkdirSync('test-results/dot', { recursive: true });
  await f.page.screenshot({ path: 'test-results/dot/oauth-projects-320.png', fullPage: true });
  await f.page.locator('#allow').click(); await f.failed();
  assert.equal(f.posts.length, 1); assert.equal(f.posts[0].consent_projects, true);
  assert.equal(f.posts[0].consent_direct, false); assert.equal(f.posts[0].consent_agenda_cancel, false);
});
test('requested project scope is disclosed, refusal does not grant access and disabled scope fails closed', async t => {
  const f = await fixture(t, true); await f.open(); await f.ready();
  assert.equal(await f.page.locator('#projects-option').isVisible(), false);
  assert.match(await f.page.locator('#permissions').textContent(), /registrar parcelas recebidas com recibo/);
  await f.page.locator('#deny').click(); await f.failed();
  assert.equal(f.posts[0].approve, false); assert.equal(f.posts[0].consent_projects, false);
  f.state.enabled = false; await f.open(); await f.failed();
  assert.equal(await f.page.locator('#allow').isDisabled(), true); assert.equal(f.posts.length, 1);
});
test('session changes clear project consent and require checking the account again', async t => {
  const f = await fixture(t); await f.open(); await f.ready(); await f.page.locator('#projects-consent').check();
  await f.page.evaluate(() => window.fixtureAuthChange());
  assert.equal(await f.page.locator('#projects-consent').isChecked(), false);
  assert.equal(await f.page.locator('#projects-consent').isDisabled(), true);
  assert.equal(await f.page.locator('#allow').isDisabled(), true); assert.equal(f.posts.length, 0);
});
