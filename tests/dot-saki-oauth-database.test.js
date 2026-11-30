'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');

const owner = '11111111-1111-4111-8111-111111111111';
const resource = 'https://zama.example/api/dot-mcp';
const challenge = 'A'.repeat(43);
const sakiClient = { id: 'fixture-saki', redirect: 'http://127.0.0.1:8765/callback' };
const chatClient = { id: 'fixture-chat', redirect: 'https://chat.example/callback' };
const chatWriteOptions = { direct: true, cancel: true, projects: true };
const chatTools = [
  'list_tasks', 'get_agenda', 'search_ideas', 'create_task', 'create_agenda_event', 'save_idea', 'prepare_expense',
  'record_expense', 'cancel_agenda_event', 'list_projects', 'get_project', 'create_project', 'update_project',
  'set_project_step', 'record_project_payment',
];
const chatScope = 'zama:private zama:expenses:write zama:agenda:cancel zama:projects:write';
const migration = 'database/migrations/20261130145551_dot_saki_agenda_oauth.sql';

const hash = () => createHash('sha256').update(randomUUID()).digest('hex');
const credentials = () => ({ id: randomUUID(), access: hash(), refresh: hash() });
const result = async (db, sql, args = []) => (await db.query(sql, args)).rows[0].value;
const migrate = (db, path = migration) => db.exec(readFileSync(path, 'utf8'));

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role bypassrls;
    create schema auth;
    create table auth.users(id uuid primary key);
    create table app_state(user_id uuid primary key references auth.users(id),
      data jsonb not null default '{}', updated_at timestamptz not null default now());
  `);
  for (const path of [
    'database/migrations/20260930_jarvis.sql',
    'database/migrations/20261104_dot_grants.sql',
    'database/dot-oauth-draft.sql',
    'database/migrations/20261104_dot_direct_expenses.sql',
    'database/migrations/20261104174518_dot_oauth_refresh.sql',
    'database/dot-oauth-refresh-v2-draft.sql',
    'database/migrations/20261112200806_dot_agenda_cancel.sql',
    'database/migrations/20261118115837_dot_projects_oauth.sql',
  ]) await migrate(db, path);
  await db.query('insert into auth.users values ($1)', [owner]);
  return db;
}

async function createCode(db, client, { agendaOnly, direct = false, cancel = false, projects = false } = {}) {
  const code = hash();
  const columns = ['code_hash', 'owner_id', 'client_id', 'resource', 'redirect_uri', 'challenge',
    'allow_refresh_v2', 'allow_direct_expense', 'allow_agenda_cancel', 'allow_projects'];
  const values = [code, owner, client.id, resource, client.redirect, challenge, true, direct, cancel, projects];
  if (agendaOnly !== undefined) {
    columns.push('agenda_only');
    values.push(agendaOnly);
  }
  const placeholders = values.map((_, index) => `$${index + 1}`);
  await db.query(`insert into dot_oauth_codes(${columns.join(',')}) values(${placeholders.join(',')})`, values);
  return code;
}

async function exchange(db, code, client, grant = credentials()) {
  const response = await result(db,
    'select dot_oauth_v2_exchange_refresh($1,$2,$3,$4,$5,$6,$7,$8,$9,true) as value',
    [code, owner, client.id, resource, client.redirect, challenge, grant.id, grant.access, grant.refresh]);
  return { ...grant, response };
}

async function renew(db, grant, client, scope = null) {
  const next = { ...grant, access: hash(), refresh: hash() };
  const response = await result(db,
    'select dot_oauth_v2_refresh($1,$2,$3,$4,$5,$6,$7,$8,true) as value',
    [grant.refresh, grant.id, owner, client.id, resource, next.access, next.refresh, scope]);
  return { ...next, response };
}

const grantedTools = (db, id) => result(db,
  'select to_jsonb(allowed_tools) as value from dot_api_grants where id = $1', [id]);
const sessionTools = (db, id) => result(db,
  'select to_jsonb(allowed_tools) as value from dot_oauth_v2_sessions where grant_id = $1', [id]);

test('agenda-only issuance and V2 renewal preserve the existing ChatGPT client', async t => {
  const db = await fixture(t);
  const originalChat = await exchange(db, await createCode(db, chatClient, chatWriteOptions), chatClient);
  const outstandingChatCode = await createCode(db, chatClient, chatWriteOptions);
  await migrate(db);

  const oldChatRenewed = await renew(db, originalChat, chatClient);
  assert.equal(oldChatRenewed.response.scope, chatScope);
  assert.deepEqual(await grantedTools(db, originalChat.id), chatTools);
  const chat = await exchange(db, outstandingChatCode, chatClient);
  assert.equal(chat.response.scope, chatScope);
  assert.deepEqual(await grantedTools(db, chat.id), chatTools);

  const code = await createCode(db, sakiClient, { agendaOnly: true });
  const wrongClient = { ...sakiClient, id: chatClient.id };
  assert.equal((await exchange(db, code, wrongClient)).response.error, 'invalid_grant');
  assert.equal((await exchange(db, code, { ...sakiClient, redirect: chatClient.redirect })).response.error, 'invalid_grant');

  const saki = await exchange(db, code, sakiClient);
  assert.equal(saki.response.scope, 'zama:private');
  assert.deepEqual(await grantedTools(db, saki.id), ['get_agenda']);
  assert.deepEqual(await sessionTools(db, saki.id), ['get_agenda']);

  assert.equal((await renew(db, saki, chatClient)).response.error, 'invalid_grant');
  for (const scope of ['zama:expenses:write', 'zama:agenda:cancel', 'zama:projects:write']) {
    assert.equal((await renew(db, saki, sakiClient, `zama:private ${scope}`)).response.error, 'invalid_scope');
  }
  assert.equal((await renew(db, saki, sakiClient, 'zama:private')).response.scope, 'zama:private');
  assert.deepEqual(await grantedTools(db, saki.id), ['get_agenda']);
  assert.deepEqual(await sessionTools(db, saki.id), ['get_agenda']);
});

test('agenda-only codes reject every write consent and exchange retains server-only execution', async t => {
  const db = await fixture(t);
  await migrate(db);
  for (const flag of ['direct', 'cancel', 'projects']) {
    await assert.rejects(
      createCode(db, sakiClient, { agendaOnly: true, [flag]: true }),
      { code: '23514', constraint: 'dot_oauth_codes_agenda_only_check' },
    );
  }

  const signature = 'public.dot_oauth_exchange(text,uuid,text,text,text,text,uuid,text,boolean)';
  for (const role of ['anon', 'authenticated', 'service_role']) {
    assert.equal(await result(db, "select has_function_privilege($1, $2, 'EXECUTE') as value", [role, signature]),
      role === 'service_role');
  }
});

test('replaying the same agenda-only code can issue only one grant and revokes it', async t => {
  const db = await fixture(t);
  await migrate(db);
  const code = await createCode(db, sakiClient, { agendaOnly: true });

  // PGlite queues statements on one local connection; the existing SQL keeps
  // locking the code row when multiple exchange requests reach Postgres.
  const responses = await Promise.all([exchange(db, code, sakiClient), exchange(db, code, sakiClient)]);
  const accepted = responses.filter(grant => grant.response.grant_id === grant.id);
  assert.equal(accepted.length, 1);
  assert.equal(responses.filter(grant => grant.response.error === 'invalid_grant').length, 1);
  assert.equal(await result(db, 'select count(*)::int as value from dot_api_grants where client_id = $1', [sakiClient.id]), 1);
  assert.equal(await result(db, 'select revoked_at is not null as value from dot_api_grants where id = $1', [accepted[0].id]), true);
});
