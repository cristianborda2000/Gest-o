'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const Projects = require('../services/dot/projects');
const { createService, definitions } = require('../services/dot/service');
const { createGuardedRepository } = require('../services/dot/guarded-repository');
const { createMcpHandler } = require('../services/dot/mcp-http');
const { createApiKeyAuthenticator } = require('../services/dot/api-key-auth');
const { createHandler: createOAuthHandler, metadata, validateAuthorization } = require('../services/dot/oauth');
const owner = '11111111-1111-4111-8111-111111111111', origin = 'https://zama.example';
const now = new Date('2026-11-18T12:00:00Z');
const createArgs = { company_name: 'Empresa fictícia', client_email: 'teste@example.test', client_phone: '(11) 99999-9999', total_amount: '2000.01', balance_due_date: '10/12/2026' };
const request = (name = 'create_project', args = createArgs) => ({ name, arguments: args, request_id: randomUUID() });
const service = (repository, options = {}) => createService({ repository, ownerId: owner, origin, clock: () => now, projectsEnabled: true, allowedTools: Projects.names, ...options });

test('project tools normalize exact cents, contact and agreed date without inferring payment', () => {
  const parsed = Projects.normalize('create_project', createArgs, now);
  assert.equal(parsed.implementation_total_cents, 200001);
  assert.equal(parsed.balance_due_date, '2026-12-10');
  assert.equal(parsed.client_phone, '5511999999999');
  assert.equal(parsed.total_amount, undefined);
  assert.equal(parsed.paid_date, undefined);
  for (const total_amount of ['0.00','0.01','-1','1.001','2,00','2e3','90071992547409.92', 2000]) {
    assert.throws(() => Projects.normalize('create_project', { ...createArgs, total_amount }, now));
  }
  for (const change of [{ company_name: '' }, { client_email: 'invalid' }, { client_phone: '99999' }, { balance_due_date: '2026-02-30' }, { paid: true }, { password: 'never' }, { owner_id: owner }]) {
    assert.throws(() => Projects.normalize('create_project', { ...createArgs, ...change }, now));
  }
  assert.throws(() => Projects.normalize('update_project', { project_id: randomUUID(), revision: 1 }, now));
});

test('payment requires the exact amount and a nonfuture date, with an explicit installment', () => {
  const args = { project_id: randomUUID(), revision: 2, installment: 'entry', amount: '1000.00', paid_date: 'hoje', method: 'Pix' };
  const parsed = Projects.normalize('record_project_payment', args, now);
  assert.equal(parsed.amount_cents, 100000);
  assert.equal(parsed.paid_date, '2026-11-18');
  for (const change of [{ amount: undefined }, { installment: undefined }, { paid_date: undefined }, { paid_date: 'amanhã' }, { amount: '0' }, { confirm: true }, { revision: 0 }]) {
    assert.throws(() => Projects.normalize('record_project_payment', { ...args, ...change }, now));
  }
});

test('feature and per-tool permission are checked before any project RPC or app_state read', async () => {
  let calls = 0;
  const repo = { userId: owner, projectCall: async () => { calls++; return {}; }, read: () => { throw Error('Do not read app_state'); }, transact: () => { throw Error('Do not mutate app_state'); } };
  for (const options of [{ projectsEnabled: false }, { allowedTools: [] }, { allowedTools: ['list_projects'] }]) {
    await assert.rejects(service(repo, options).call(request()), error => error.code === 'DOT_PROJECTS_FORBIDDEN');
  }
  assert.equal(calls, 0);
  assert.equal(definitions().some(tool => Projects.names.includes(tool.name)), false);
  const projectTools = definitions({ includeProjects: true }).filter(tool => Projects.names.includes(tool.name));
  assert.equal(projectTools.length, 6);
  assert.ok(projectTools.every(tool => tool.inputSchema.additionalProperties === false && tool.inputSchema.required.includes('request_id')));
});

test('service preserves request/fingerprint on retry and returns authenticated receipt link', async () => {
  const receiptId = randomUUID(), calls = [], input = request('record_project_payment', { project_id: randomUUID(), revision: 3, installment: 'entry', amount: '1000.00', paid_date: 'hoje' });
  const repo = { userId: owner, projectCall: async args => { calls.push(args); return { project: { id: input.arguments.project_id }, receipt: { id: receiptId } }; } };
  const s = service(repo), first = await s.call(input), retry = await s.call(structuredClone(input));
  assert.deepEqual(first, retry);
  assert.deepEqual(calls[0], calls[1]);
  assert.equal(calls[0].arguments.amount_cents, 100000);
  assert.match(calls[0].fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(first.result.receipt_url, `${origin}/project-receipt.html?id=${receiptId}`);
  assert.equal(new URL(first.result.receipt_url).searchParams.has('token'), false);
  await s.call({ ...input, arguments: { ...input.arguments, amount: '900.00' } });
  assert.notEqual(calls[0].fingerprint, calls[2].fingerprint);
});

test('guarded project repository sends the complete live grant binding and refuses another tool', async () => {
  const principal = { userId: owner, allowedTools: Projects.names, grantId: randomUUID(), grantVersion: 2, clientId: 'fixture', audience: origin + '/api/dot-mcp' };
  let sent;
  const db = { from: () => { throw Error('Project path must not read app_state'); }, rpc: async (name, args) => { sent = { name, args }; return { data: { projects: [], total: 0 } }; } };
  const repo = createGuardedRepository(db, principal).withTool('list_projects');
  const input = { name: 'list_projects', request_id: randomUUID(), fingerprint: 'a'.repeat(64), arguments: {} };
  assert.deepEqual(await repo.projectCall(input), { projects: [], total: 0 });
  assert.equal(sent.name, 'dot_project_call');
  assert.deepEqual(sent.args, { p_grant_id: principal.grantId, p_version: 2, p_user_id: owner, p_client_id: 'fixture', p_resource: principal.audience, p_tool: 'list_projects', p_request_id: input.request_id, p_fingerprint: input.fingerprint, p_arguments: {} });
  await assert.rejects(repo.projectCall({ ...input, name: 'create_project' }), error => error.code === 'DOT_FORBIDDEN');
  for (const [sql, expected] of [['42501','DOT_GRANT_DENIED'], ['40001','PROJECT_CONFLICT'], ['P0002','PROJECT_NOT_FOUND'], ['22023','PROJECT_INVALID'], ['XX000','DATABASE_UNAVAILABLE']]) {
    db.rpc = async () => ({ error: { code: sql, message: 'internal details must not leak' } });
    await assert.rejects(repo.projectCall(input), error => error.code === expected && !error.message.includes('internal details'));
  }
});

async function invoke(handler, method, params = {}) {
  const req = Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })]);
  req.method = 'POST'; req.url = '/api/dot-mcp';
  req.headers = { host: 'zama.example', authorization: 'Bearer fixture-only', accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
  let response;
  await handler(req, { setHeader() {}, end(body) { response = { status: this.statusCode, body: JSON.parse(body) }; } });
  return response;
}

test('MCP advertises project scope upgrade without silently granting it and honors the kill switch', async () => {
  let calls = 0;
  const config = { enabled: true, projectsEnabled: true, resource: origin + '/api/dot-mcp', appOrigin: origin, ownerId: owner, clientId: 'fixture', oauthMetadata: origin + '/.well-known/oauth-protected-resource' };
  const principal = { active: true, userId: owner, clientId: 'fixture', audience: config.resource, expiresAt: +now + 60000, allowedTools: ['list_tasks'] };
  const repo = { userId: owner, consumeRate: async () => {}, projectCall: async () => { calls++; return { projects: [], total: 0 }; } };
  const handler = createMcpHandler({ config, clock: () => now, authenticate: async () => principal, repositoryFactory: () => repo });
  const catalog = (await invoke(handler, 'tools/list')).body.result.tools;
  assert.equal(catalog.filter(tool => Projects.names.includes(tool.name)).length, 6);
  assert.deepEqual(catalog.find(tool => tool.name === 'list_projects').securitySchemes[0].scopes, ['zama:private', Projects.scope]);
  const input = { name: 'list_projects', arguments: { request_id: randomUUID() } };
  const denied = (await invoke(handler, 'tools/call', input)).body.result;
  assert.equal(denied.isError, true); assert.match(denied._meta['mcp/www_authenticate'][0], /scope="zama:private zama:projects:write"/);
  assert.equal(calls, 0); assert.deepEqual(principal.allowedTools, ['list_tasks']);
  config.directExpensesEnabled = true; config.agendaCancelEnabled = true;
  principal.allowedTools.push('record_expense', 'cancel_agenda_event');
  const upgraded = (await invoke(handler, 'tools/call', input)).body.result;
  assert.match(upgraded._meta['mcp/www_authenticate'][0], /scope="zama:private zama:expenses:write zama:agenda:cancel zama:projects:write"/);
  assert.equal(calls, 0);
  assert.deepEqual(principal.allowedTools, ['list_tasks','record_expense','cancel_agenda_event']);
  assert.deepEqual((await invoke(handler, 'tools/list')).body.result.tools.find(tool => tool.name === 'list_projects').securitySchemes[0].scopes, ['zama:private', Projects.scope]);
  config.directExpensesEnabled = false;
  const disabledExpense = (await invoke(handler, 'tools/call', input)).body.result;
  assert.match(disabledExpense._meta['mcp/www_authenticate'][0], /scope="zama:private zama:agenda:cancel zama:projects:write"/);
  principal.allowedTools.push('list_projects');
  assert.equal((await invoke(handler, 'tools/call', input)).body.result.isError, false);
  assert.equal(calls, 1);
  config.projectsEnabled = false;
  assert.equal((await invoke(handler, 'tools/list')).body.result.tools.some(tool => Projects.names.includes(tool.name)), false);
  assert.equal((await invoke(handler, 'tools/call', input)).body.error.code, -32602);
});

test('opaque authentication accepts project permissions but never invents or upgrades them', async () => {
  const id = randomUUID(), token = `zama_dot_v1.${id}.${'A'.repeat(43)}`, resource = origin + '/api/dot-mcp';
  const grant = { id, owner_id: owner, client_id: 'fixture', resource, token_hash: createHash('sha256').update(token).digest('hex'), allowed_tools: ['get_agenda'], not_before: '2026-11-18T11:00:00Z', expires_at: '2026-11-18T13:00:00Z', revoked_at: null, version: 1 };
  const auth = createApiKeyAuthenticator({ store: { find: async () => structuredClone(grant) }, ownerId: owner, clientId: 'fixture', resource, clock: () => now });
  assert.deepEqual((await auth(token, { resource })).allowedTools, ['get_agenda']);
  grant.allowed_tools.push(...Projects.names); assert.equal((await auth(token, { resource })).allowedTools.length, 7);
  grant.allowed_tools.push('delete_project'); assert.equal(await auth(token, { resource }), null);
});

test('OAuth scope is opt-in, represented in discovery and only saved after owner consent', async () => {
  const resource = origin + '/api/dot-mcp', redirect = 'https://client.example/callback';
  const config = { origin, resource, ownerId: owner, clientId: 'fixture', redirects: [redirect], projectsEnabled: true };
  const authRequest = { response_type: 'code', client_id: 'fixture', redirect_uri: redirect, resource, scope: `zama:private ${Projects.scope}`, state: 'fixture', code_challenge: 'A'.repeat(43), code_challenge_method: 'S256' };
  assert.equal(validateAuthorization(authRequest, config).scope, authRequest.scope);
  assert.throws(() => validateAuthorization(authRequest, { ...config, projectsEnabled: false }));
  assert.ok(metadata(config, true).scopes_supported.includes(Projects.scope));
  const saved = [], db = { auth: { getUser: async () => ({ data: { user: { id: owner } } }) }, from: () => ({ insert: async row => { saved.push(row); return {}; } }) };
  const handler = createOAuthHandler({ config, client: db, rate: async () => {}, preRate: async () => {} });
  async function consent(body) {
    const req = Readable.from([JSON.stringify(body)]); req.method = 'POST'; req.url = '/api/dot-oauth/consent';
    req.headers = { host: 'zama.example', origin, authorization: 'Bearer fixture', 'content-type': 'application/json' };
    let response; await handler(req, { setHeader() {}, end(body) { response = { status: this.statusCode, body: JSON.parse(body) }; } }); return response;
  }
  assert.equal((await consent({ request: authRequest, approve: false })).status, 200); assert.equal(saved.length, 0);
  assert.equal((await consent({ request: { ...authRequest, scope: 'zama:private' }, approve: true })).status, 200);
  assert.equal(saved[0].allow_projects, false);
  assert.equal((await consent({ request: authRequest, approve: true })).status, 200); assert.equal(saved[1].allow_projects, true);
  assert.equal((await consent({ request: { ...authRequest, scope: 'zama:private' }, approve: true, consent_projects: true })).status, 200);
  assert.equal(saved[2].allow_projects, true);
});
