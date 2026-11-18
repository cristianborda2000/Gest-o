'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID, randomBytes, createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const { createMcpHandler } = require('../services/dot/mcp-http');
const { createApiKeyAuthenticator } = require('../services/dot/api-key-auth');
const { createGuardedRepository } = require('../services/dot/guarded-repository');
const Projects = require('../services/dot/projects');
const origin = 'https://zama.example', resource = origin + '/api/dot-mcp';
const val = async (db, query, args = []) => (await db.query(query, args)).rows[0]?.value;
async function fixture(t) {
  const db = new PGlite({ extensions: { pgcrypto } }); t.after(() => db.close());
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth,public to authenticated,anon,service_role;
    create table public.app_state(user_id uuid primary key references auth.users(id),data jsonb not null default '{}',updated_at timestamptz default now());
    alter table public.app_state enable row level security; alter table public.app_state force row level security;
    grant select,insert,update,delete on public.app_state to authenticated;
    create policy own on public.app_state to authenticated using(auth.uid()=user_id) with check(auth.uid()=user_id);`);
  for (const file of ['database/instalar-projetos.sql','database/migrations/20260930_jarvis.sql','database/migrations/20261104_dot_grants.sql','database/migrations/20261118115603_dot_projects.sql']) await db.exec(readFileSync(file, 'utf8'));
  const owner = randomUUID(), stranger = randomUUID(), grantId = randomUUID();
  const token = `zama_dot_v1.${grantId}.${randomBytes(32).toString('base64url')}`;
  for (const id of [owner, stranger]) {
    await db.query('insert into auth.users values($1,$2,now())', [id, id + '@example.test']);
    await db.query('insert into app_state(user_id,data) values($1,$2)', [id, JSON.stringify({ ideias: [{ id: 'preserve' }], financeiro: [{ id: 'existing', tipo: 'Entrada', valor: 10, status: 'Recebido' }] })]);
  }
  await db.query("insert into dot_api_grants(id,owner_id,client_id,resource,token_hash,allowed_tools,not_before,expires_at) values($1,$2,'fixture',$3,$4,$5,clock_timestamp()-interval '1 minute',clock_timestamp()+interval '1 hour')", [grantId,owner,resource,createHash('sha256').update(token).digest('hex'),Projects.names]);
  const authenticate = createApiKeyAuthenticator({ ownerId: owner, clientId: 'fixture', resource, store: { find: async id => {
    const row = (await db.query('select * from dot_api_grants where id=$1', [id])).rows[0];
    return row && { ...row, not_before: row.not_before.toISOString(), expires_at: row.expires_at.toISOString() };
  } } });
  let afterAuthentication = null;
  const client = { rpc: async (name, args) => {
    assert.ok(['jarvis_consume_rate','dot_project_call'].includes(name));
    try {
      const data = await db.transaction(async tx => {
        await tx.exec('set local role service_role');
        const keys = Object.keys(args);
        return val(tx, `select public.${name}(${keys.map((key, index) => `${key}=>$${index+1}`).join(',')}) as value`, Object.values(args));
      });
      return { data };
    } catch (error) { return { error: { code: error.code, message: error.message } }; }
  } };
  const handler = createMcpHandler({ config: { enabled: true, projectsEnabled: true, resource, appOrigin: origin, ownerId: owner, clientId: 'fixture' },
    authenticate: async (...args) => { const principal = await authenticate(...args); if (afterAuthentication) { const run = afterAuthentication; afterAuthentication = null; await run(); } return principal; },
    repositoryFactory: principal => createGuardedRepository(client, principal) });
  async function call(name, args = {}, requestId = randomUUID()) {
    const req = Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { ...args, request_id: requestId } } })]);
    req.method = 'POST'; req.url = '/api/dot-mcp'; req.headers = { host: 'zama.example', authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    let response;
    await handler(req, { setHeader() {}, end(body) { response = { status: this.statusCode, body: JSON.parse(body) }; } });
    return response;
  }
  function success(response) { assert.equal(response.status, 200); assert.equal(response.body.result?.isError, false, JSON.stringify(response.body)); return response.body.result.structuredContent; }
  return { db, owner, stranger, grantId, call, success, revokeAfterAuthentication: () => { afterAuthentication = () => db.query('update dot_api_grants set revoked_at=clock_timestamp() where id=$1', [grantId]); } };
}
const company = { company_name: 'Cliente de teste integrado', client_email: 'empresa@example.test', client_phone: '(11) 99999-9999', total_amount: '2000.01', balance_due_date: '2026-12-10' };

test('MCP to real SQL creates the existing project, pays once, emits snapshot and concludes/reopens checklist', async t => {
  const f = await fixture(t), id = randomUUID();
  const created = f.success(await f.call('create_project', company, id));
  assert.deepEqual(f.success(await f.call('create_project', company, id)), created);
  let project = created.result.project;
  assert.equal(await val(f.db, 'select count(*)::int as value from zama_projects where owner_id=$1', [f.owner]), 1);
  assert.equal(project.company_name, company.company_name);
  assert.equal(project.production_lists[0].steps.length, 5);
  assert.deepEqual(created.result.commercial.installments.map(row => [row.amount_cents, row.paid_at]), [[100000,null],[100001,null]]);
  assert.equal((await f.call('create_project', { ...company, company_name: 'Changed' }, id)).body.result.isError, true);
  assert.equal(await val(f.db, 'select count(*)::int as value from zama_projects'), 1);
  const listed = f.success(await f.call('list_projects', { query: 'integrado', sort: 'name' }));
  assert.equal(listed.result.projects[0].id, project.id);
  project = f.success(await f.call('update_project', { project_id: project.id, revision: project.revision, client_email: 'novo@example.test' })).result.project;
  assert.equal(project.client_email, 'novo@example.test');
  const paidRequest = randomUUID(), payment = { project_id: project.id, revision: project.revision, installment: 'entry', amount: '1000.00', paid_date: '2026-10-01', method: 'Pix' };
  const paid = f.success(await f.call('record_project_payment', payment, paidRequest));
  assert.deepEqual(f.success(await f.call('record_project_payment', payment, paidRequest)), paid);
  assert.equal(paid.result.receipt.amount_cents, 100000); assert.equal(paid.result.receipt.remaining_cents, 100001);
  assert.equal(paid.result.receipt.issuer.cnpj, '67.737.649/0001-60');
  assert.equal(paid.result.receipt.customer.email, 'novo@example.test');
  assert.ok(paid.result.receipt_url.endsWith(paid.result.receipt.id));
  assert.equal(await val(f.db, 'select count(*)::int as value from zama_private.project_receipts'), 1);
  project = paid.result.project;
  const duplicate = await f.call('record_project_payment', { ...payment, revision: project.revision });
  assert.equal(duplicate.body.result.isError, true);
  assert.equal(await val(f.db, 'select count(*)::int as value from zama_private.project_receipts'), 1);
  for (const step of project.production_lists[0].steps) {
    project = f.success(await f.call('set_project_step', { project_id: project.id, revision: project.revision, list_id: 'implementation', step_id: step.id, done: true })).result.project;
  }
  assert.equal(project.status, 'completed'); assert.ok(project.completed_at);
  const complete = f.success(await f.call('get_project', { project_id: project.id }));
  assert.equal(complete.result.commercial.balance_due_date, '2026-12-10');
  assert.equal(complete.result.commercial.installments[1].paid_at, null);
  project = f.success(await f.call('set_project_step', { project_id: project.id, revision: project.revision, list_id: 'implementation', step_id: 'printers', done: false })).result.project;
  assert.equal(project.status, 'in_progress'); assert.equal(project.completed_at, null);
  const snapshot = await val(f.db, 'select snapshot as value from zama_private.project_receipts where id=$1', [paid.result.receipt.id]);
  assert.deepEqual(snapshot, paid.result.receipt);
  const state = await val(f.db, 'select data as value from app_state where user_id=$1', [f.owner]);
  assert.deepEqual(state.ideias, [{ id: 'preserve' }]);
  assert.equal(state.financeiro.length, 3); assert.equal(state.financeiro.find(row => row.installment === 'entry').status, 'Recebido');
  assert.equal(state.financeiro.find(row => row.installment === 'balance').status, 'Pendente');
  assert.equal(await val(f.db, "select nullif(current_setting('request.jwt.claim.sub',true),'') as value"), null);
});

test('real SQL rechecks grant revocation after authentication and denies replay of previously saved data', async t => {
  const f = await fixture(t), id = randomUUID();
  const created = f.success(await f.call('create_project', company, id));
  f.revokeAfterAuthentication();
  const replay = await f.call('create_project', company, id);
  assert.equal(replay.body.result.isError, true);
  assert.match(replay.body.result.content[0].text, /DOT_GRANT_DENIED/);
  assert.equal(await val(f.db, 'select count(*)::int as value from zama_projects'), 1);
  assert.equal((await f.call('get_project', { project_id: created.result.project.id })).status, 401);
});

test('project SQL endpoint rejects foreign owners, stale revisions and unauthenticated direct callers', async t => {
  const f = await fixture(t), project = f.success(await f.call('create_project', company)).result.project;
  const denied = await f.call('get_project', { project_id: randomUUID() }); assert.equal(denied.body.result.isError, true);
  const edited = f.success(await f.call('update_project', { project_id: project.id, revision: project.revision, title: 'Atualizado' })).result.project;
  const stale = await f.call('update_project', { project_id: project.id, revision: project.revision, title: 'Sobrescrever' });
  assert.match(stale.body.result.content[0].text, /PROJECT_CONFLICT/);
  assert.equal(await val(f.db, 'select title as value from zama_projects where id=$1', [project.id]), edited.title);
  for (const role of ['anon','authenticated']) {
    assert.equal(await val(f.db, "select has_function_privilege($1,'public.dot_project_call(uuid,integer,uuid,text,text,text,uuid,text,jsonb)','EXECUTE') as value", [role]), false);
  }
  await assert.rejects(f.db.transaction(async tx => {
    await tx.exec('set local role service_role');
    return val(tx, 'select dot_project_call($1,1,$2,$3,$4,$5,$6,$7,$8) as value', [f.grantId,f.stranger,'fixture',resource,'get_project',randomUUID(),'a'.repeat(64),{project_id:project.id}]);
  }), error => error.code === '42501');
});
