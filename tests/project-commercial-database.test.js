'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
const installer = fs.readFileSync('database/instalar-projetos.sql', 'utf8');
const commercial = fs.readFileSync('database/migrations/20261118115601_project_commercial.sql', 'utf8');
const receiptIssuerMigration = fs.readFileSync('database/migrations/20261118130839_project_receipt_issuer.sql', 'utf8');
const dotMigration = fs.readFileSync('database/migrations/20261118115603_dot_projects.sql', 'utf8');
let db;
before(async () => {
  db = new PGlite({ extensions: { pgcrypto } });
  await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid $$;
    grant usage on schema auth,public to authenticated,anon,service_role;
    create table public.app_state(user_id uuid primary key references auth.users(id),data jsonb not null default '{}',updated_at timestamptz default now());
    alter table public.app_state enable row level security; alter table public.app_state force row level security;
    grant select,insert,update,delete on public.app_state to authenticated;
    create policy own on public.app_state to authenticated using(auth.uid()=user_id) with check(auth.uid()=user_id);`);
  await db.exec(installer);
  await db.exec(fs.readFileSync('database/migrations/20261104_dot_grants.sql', 'utf8'));
  await db.exec(dotMigration);
});
after(async () => db?.close());
const denied = { code: '42501' }, conflict = { code: '40001' }, invalid = { code: '22023' };
async function as(user, work, role = 'authenticated') {
  await db.query("select set_config('request.jwt.claim.sub',$1,false)", [user || '']);
  await db.exec(`set role ${role}`);
  try { return await work(); } finally { await db.exec('reset role'); }
}
const rpc = async (sql, args = []) => (await db.query(sql, args)).rows[0]?.result;
const save = (user, owner, value) => as(user, () => rpc('select zama_project_save($1,$2) result', [owner, JSON.stringify(value)]));
const get = (user, owner, id) => as(user, () => rpc('select zama_project_commercial_get($1,$2) result', [owner, id]));
const getReceipt = (user, owner, id) => as(user, () => rpc('select zama_project_receipt_get($1,$2) result', [owner, id]));
const list = (user, owner) => as(user, () => rpc('select zama_projects_list_v3($1) result', [owner]));
const pay = (owner, project, fields = {}, actor = owner) => as(actor, () => rpc(
  'select zama_project_payment_record($1,$2,$3,$4,$5,$6,$7,$8) result',
  [owner, project.id, fields.installment || 'entry', fields.paid_on || '2026-11-17', fields.request_id || randomUUID(),
    project.revision, fields.amount_cents ?? Math.floor(project.implementation_total_cents / 2), fields.method || 'Pix']));
const input = () => ({ title: 'Implementação - Padaria', client_name: 'Padaria', company_name: 'Padaria',
  client_email: 'padaria@example.test', client_phone: '5511999998888', implementation_total_cents: 200001, balance_due_date: '2026-12-10' });
async function fixture() {
  const owner = randomUUID(), member = randomUUID(), stranger = randomUUID();
  for (const id of [owner, member, stranger]) {
    await db.query('insert into auth.users values($1,$2,now())', [id, `${id}@zama.test`]);
    await db.query('insert into app_state(user_id,data) values($1,$2)', [id, JSON.stringify({ financeiro: [{ id: 'unrelated', nome: 'Preservar', valor: 7 }], agenda: [{ id: 'meeting' }], custom: 42 })]);
  }
  await db.query("insert into zama_workspace_members(owner_id,user_id,role) values($1,$2,'projects')", [owner, member]);
  return { owner, member, stranger };
}

test('commercial project creates five steps and exact 50/50 installments without registering a payment', async () => {
  const { owner } = await fixture();
  const project = await save(owner, owner, input());
  assert.equal(project.production_lists[0].steps.length, 5);
  assert.ok(project.production_lists[0].steps.every(s => s.done === false));
  assert.equal(project.status, 'planning');
  const terms = await get(owner, owner, project.id);
  assert.equal(terms.total_cents, 200001);
  assert.deepEqual(terms.installments.map(i => i.amount_cents), [100000, 100001]);
  assert.ok(terms.installments.every(i => i.paid_at === null && i.receipt_id === null));
  assert.equal(terms.installments[1].due_date, '2026-12-10');
  assert.deepEqual(terms.receipts, []);
  const state = await rpc('select data result from app_state where user_id=$1', [owner]);
  assert.equal(state.custom, 42); assert.equal(state.agenda[0].id, 'meeting');
  assert.equal(state.financeiro.length, 3); assert.equal(state.financeiro[0].id, 'unrelated');
  assert.deepEqual(state.financeiro.slice(1).map(r => [r.status, r.valorCentavos, r.source]), [['Pendente', 100000, 'project'], ['Pendente', 100001, 'project']]);
});

test('payment records immutable company/issuer snapshot, updates one receipt and financial row exactly once', async () => {
  const { owner } = await fixture();
  const project = await save(owner, owner, input()), request = randomUUID();
  const result = await pay(owner, project, { request_id: request });
  assert.equal(result.receipt.amount_cents, 100000);
  assert.equal(result.receipt.remaining_cents, 100001);
  assert.equal(result.receipt.issuer.cnpj, '67.737.649/0001-60');
  assert.equal(result.receipt.issuer.legal_name, 'ZAMA GROUP SOLUCOES TECNOLOGICAS LTDA');
  assert.equal(result.receipt.customer.company_name, 'Padaria');
  assert.equal(result.project.revision, project.revision + 1);
  assert.deepEqual((await pay(owner, project, { request_id: request })).receipt, result.receipt);
  await assert.rejects(pay(owner, project, { request_id: request, amount_cents: 100001 }), invalid);
  await assert.rejects(pay(owner, result.project), /PROJECT_PAYMENT_ALREADY_RECORDED/);
  await assert.rejects(save(owner, owner, { id: project.id, revision: result.project.revision, implementation_total_cents: 300000 }), /PROJECT_AMOUNT_LOCKED/);
  const renamed = await save(owner, owner, { id: project.id, revision: result.project.revision, company_name: 'Nova Padaria', balance_due_date: '2026-12-20' });
  assert.deepEqual(await as(owner, () => rpc('select zama_project_receipt_get($1,$2) result', [owner, result.receipt.id])), result.receipt);
  assert.equal((await get(owner, owner, project.id)).balance_due_date, '2026-12-20');
  const final = await pay(owner, renamed, { installment: 'balance', amount_cents: 100001 });
  assert.equal(final.receipt.remaining_cents, 0);
  assert.equal(final.commercial.receipts.length, 2);
  const rows = (await rpc('select data result from app_state where user_id=$1', [owner])).financeiro;
  assert.ok(rows.filter(r => r.source === 'project').every(r => r.status === 'Recebido' && r.pagoEm === '2026-11-17'));
});

test('issuer upgrade refreshes PDF details for the same CNPJ without rewriting past payments or opening access', async () => {
  const { owner, member, stranger } = await fixture();
  let legacy, otherIssuer, ledgerBefore;
  await db.exec(commercial);
  try {
    const project = await save(owner, owner, input());
    const entry = await pay(owner, project);
    legacy = entry.receipt;
    assert.equal(legacy.issuer.legal_name, '67.737.649 Christian Winquer Zamatelo Begazo');

    const balance = await pay(owner, entry.project, { installment: 'balance', amount_cents: 100001 });
    otherIssuer = { ...balance.receipt, issuer: { ...balance.receipt.issuer, cnpj: '11.111.111/0001-11' } };
    await db.query('update zama_private.project_receipts set snapshot=$1 where id=$2', [JSON.stringify(otherIssuer), otherIssuer.id]);
    ledgerBefore = await rpc('select data result from app_state where user_id=$1', [owner]);
  } finally {
    await db.exec(receiptIssuerMigration);
  }

  const current = await getReceipt(owner, owner, legacy.id);
  assert.deepEqual(current, { ...legacy, issuer: {
    brand: 'ZAMA GROUP', legal_name: 'ZAMA GROUP SOLUCOES TECNOLOGICAS LTDA', cnpj: '67.737.649/0001-60',
    address: 'Rua Doutor Pedro Arbues, 68, andar 2 - Luz, São Paulo/SP', postal_code: '01105-030'
  } });
  assert.deepEqual(await getReceipt(owner, owner, otherIssuer.id), otherIssuer);
  assert.deepEqual(await rpc('select snapshot result from zama_private.project_receipts where id=$1', [legacy.id]), legacy);
  assert.deepEqual(await rpc('select data result from app_state where user_id=$1', [owner]), ledgerBefore);
  for (const actor of [member, stranger]) await assert.rejects(getReceipt(actor, owner, legacy.id), denied);
  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.equal(await rpc("select has_function_privilege($1,'zama_private.project_receipt_issuer()','execute') result", [role]), false);
  }
});

test('invalid or incomplete commercial terms roll back both project and receivables', async () => {
  const { owner } = await fixture();
  const before = await rpc('select data result from app_state where user_id=$1', [owner]);
  for (const fields of [{ implementation_total_cents: 1 }, { implementation_total_cents: 20.5 },
    { balance_due_date: '2026-02-30' }, { balance_due_date: null }, { company_name: '' },
    { client_email: '' }, { client_phone: '' }]) {
    await assert.rejects(save(owner, owner, { ...input(), ...fields }), invalid);
  }
  assert.deepEqual(await list(owner, owner), []);
  assert.deepEqual(await rpc('select data result from app_state where user_id=$1', [owner]), before);
});

test('payment rejects wrong amount, future dates, stale revisions and unauthorized users atomically', async () => {
  const { owner, member, stranger } = await fixture();
  const project = await save(owner, owner, input());
  const before = await rpc('select data result from app_state where user_id=$1', [owner]);
  await assert.rejects(pay(owner, project, { amount_cents: 1 }), /PROJECT_PAYMENT_AMOUNT_MISMATCH/);
  await assert.rejects(pay(owner, project, { installment: 'balance', amount_cents: 100001 }), /PROJECT_ENTRY_REQUIRED/);
  await assert.rejects(pay(owner, project, { paid_on: '2999-01-01' }), invalid);
  await assert.rejects(pay(owner, { ...project, revision: 0 }), conflict);
  await assert.rejects(pay(owner, project, {}, member), denied);
  await assert.rejects(pay(owner, project, {}, stranger), denied);
  assert.deepEqual((await get(owner, owner, project.id)).receipts, []);
  assert.deepEqual(await rpc('select data result from app_state where user_id=$1', [owner]), before);
});

test('commercial metadata and receipts stay owner-only while team still edits checklist and client information', async () => {
  const { owner, member, stranger } = await fixture();
  const project = await save(owner, owner, input());
  for (const actor of [member, stranger]) {
    await assert.rejects(get(actor, owner, project.id), denied);
    await assert.rejects(save(actor, owner, { id: project.id, revision: project.revision, implementation_total_cents: 300000 }), denied);
  }
  const teamProject = (await list(member, owner))[0];
  assert.equal(teamProject.implementation_total_cents, undefined);
  assert.equal(teamProject.balance_due_date, undefined);
  assert.equal((await as(member, () => rpc('select zama_project_commercial_capabilities($1) result', [owner]))).can_manage, false);
  const edited = await save(member, owner, { id: project.id, revision: project.revision, title: 'Equipe editou' });
  assert.equal(edited.title, 'Equipe editou');
  assert.equal((await get(owner, owner, project.id)).total_cents, 200001);
  for (const table of ['zama_private.project_commercial', 'zama_private.project_receipts', 'zama_private.dot_project_requests']) {
    for (const role of ['anon', 'authenticated', 'service_role']) assert.equal(await rpc("select has_table_privilege($1,$2,'select,insert,update,delete') result", [role, table]), false);
  }
});

test('last checkbox completes existing project, uncheck reopens, and payment deadline remains independent', async () => {
  const { owner, member } = await fixture();
  let project = await save(owner, owner, input());
  for (const step of project.production_lists[0].steps) {
    project = await as(member, () => rpc('select zama_project_step_set($1,$2,$3,$4,true,$5) result', [owner, project.id, 'implementation', step.id, project.revision]));
  }
  assert.equal(project.status, 'completed'); assert.ok(project.completed_at);
  assert.equal((await get(owner, owner, project.id)).balance_due_date, '2026-12-10');
  assert.equal((await get(owner, owner, project.id)).receipts.length, 0);
  project = await as(member, () => rpc('select zama_project_step_set($1,$2,$3,$4,false,$5) result', [owner, project.id, 'implementation', 'printers', project.revision]));
  assert.equal(project.status, 'in_progress'); assert.equal(project.completed_at, null);
  const empty = await save(owner, owner, { title: 'Vazio', client_name: 'Cliente', production_lists: [] });
  assert.equal(empty.status, 'planning');
});

test('direct accounting edits cannot change or delete project installments; other state remains editable', async () => {
  const { owner } = await fixture();
  const project = await save(owner, owner, input());
  const payment = await pay(owner, project);
  await as(owner, () => db.query('update app_state set data=$2 where user_id=$1', [owner, JSON.stringify({ custom: 99, financeiro: [{ id: 'manual', valor: 4 },
    { id: `project:${project.id}:entry`, source: 'project', valor: 0, status: 'Pendente' }] })]));
  const state = await rpc('select data result from app_state where user_id=$1', [owner]);
  assert.equal(state.custom, 99); assert.equal(state.financeiro[0].id, 'manual');
  assert.equal(state.financeiro.length, 3);
  const entry = state.financeiro.find(r => r.installment === 'entry');
  assert.equal(entry.valorCentavos, 100000); assert.equal(entry.status, 'Recebido'); assert.equal(entry.receiptId, payment.receipt.id);
  await assert.rejects(as(owner, () => db.query('update app_state set data=$2 where user_id=$1', [owner, '{"financeiro":null}'])), invalid);
  await assert.rejects(as(owner, () => db.query('update app_state set data=$2 where user_id=$1', [owner, '[]'])), invalid);
});

async function grant(owner, tools = ['list_projects', 'get_project', 'create_project', 'update_project', 'set_project_step', 'record_project_payment']) {
  const id = randomUUID();
  await db.query('insert into dot_api_grants(id,owner_id,client_id,resource,token_hash,allowed_tools,expires_at) values($1,$2,$3,$4,$5,$6,now()+interval \'1 hour\')',
    [id, owner, 'zama-test', 'https://example.test/api/dot-mcp', createHash('sha256').update(id).digest('hex'), tools]);
  return { id, owner };
}
const dot = (g, tool, args, requestId = randomUUID(), overrides = {}) => as('', () => rpc(
  'select dot_project_call($1,$2,$3,$4,$5,$6,$7,$8,$9) result',
  [g.id, overrides.version || 1, overrides.owner || g.owner, 'zama-test', 'https://example.test/api/dot-mcp', tool, requestId,
    createHash('sha256').update(JSON.stringify({ tool, args })).digest('hex'), JSON.stringify(args)]), 'service_role');

test('Dot mutations use real projects, preserve idempotency, reject foreign/revoked grants and never expose credentials', async () => {
  const { owner, stranger } = await fixture();
  const g = await grant(owner), requestId = randomUUID();
  const { client_name, ...args } = input();
  const created = await dot(g, 'create_project', args, requestId);
  assert.deepEqual(await dot(g, 'create_project', args, requestId), created);
  await assert.rejects(dot(g, 'create_project', { ...args, company_name: 'Different' }, requestId), /DOT_IDEMPOTENCY_CONFLICT/);
  assert.equal((await list(owner, owner)).length, 1);
  const read = await dot(g, 'get_project', { project_id: created.project.id });
  assert.equal(read.project.company_name, 'Padaria'); assert.equal(read.commercial.total_cents, 200001);
  assert.equal(read.project.password_cipher, undefined);
  const page = await dot(g, 'list_projects', { query: 'Padaria', sort: 'name' });
  assert.equal(page.total, 1); assert.equal(page.projects.length, 1);
  const paid = await dot(g, 'record_project_payment', { project_id: created.project.id, revision: created.project.revision,
    installment: 'entry', amount_cents: 100000, paid_date: '2026-11-17', method: 'Pix' });
  assert.equal(paid.receipt.amount_cents, 100000);
  await assert.rejects(dot(g, 'get_project', { project_id: created.project.id }, randomUUID(), { owner: stranger }), denied);
  const otherGrant = await grant(stranger);
  await assert.rejects(dot(otherGrant, 'get_project', { project_id: created.project.id }), denied);
  const readOnly = await grant(owner, ['list_projects']);
  await assert.rejects(dot(readOnly, 'create_project', args), denied);
  await assert.rejects(dot(g, 'update_project', { project_id: created.project.id, revision: paid.project.revision, password: 'not-allowed' }), invalid);
  await db.query('update auth.users set email_confirmed_at=null where id=$1', [owner]);
  await assert.rejects(dot(g, 'create_project', args, requestId), denied);
  await db.query('update auth.users set email_confirmed_at=now() where id=$1', [owner]);
  const expired = await grant(owner);
  await db.query("update dot_api_grants set not_before=now()-interval '2 hours',expires_at=now()-interval '1 hour' where id=$1", [expired.id]);
  await assert.rejects(dot(expired, 'list_projects', {}, randomUUID(), { version: 2 }), denied);
  await db.query('update dot_api_grants set revoked_at=now() where id=$1', [g.id]);
  await assert.rejects(dot(g, 'create_project', args, requestId), denied);
  for (const role of ['anon', 'authenticated']) assert.equal(await rpc("select has_function_privilege($1,'public.dot_project_call(uuid,integer,uuid,text,text,text,uuid,text,jsonb)','execute') result", [role]), false);
});

test('commercial migration and full installer can be reapplied without changing receipts or financial state', async () => {
  const { owner } = await fixture();
  const project = await save(owner, owner, input()); const paid = await pay(owner, project);
  const before = await rpc('select data result from app_state where user_id=$1', [owner]);
  await db.exec(commercial); await db.exec(installer); await db.exec(dotMigration);
  assert.deepEqual(await as(owner, () => rpc('select zama_project_receipt_get($1,$2) result', [owner, paid.receipt.id])), paid.receipt);
  assert.deepEqual(await rpc('select data result from app_state where user_id=$1', [owner]), before);
});
