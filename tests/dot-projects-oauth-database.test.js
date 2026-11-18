'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const owner = '11111111-1111-4111-8111-111111111111';
const client = 'fixture', resource = 'https://zama.example/api/dot-mcp', redirect = 'https://client.example/cb', challenge = 'A'.repeat(43);
const hash = () => createHash('sha256').update(randomUUID()).digest('hex');
const projectTools = ['list_projects','get_project','create_project','update_project','set_project_step','record_project_payment'];
const val = async (db, query, args = []) => (await db.query(query, args)).rows[0].v;
async function fixture(t) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);create table app_state(user_id uuid primary key references auth.users(id),data jsonb not null default '{}',updated_at timestamptz not null default now());");
  for (const file of ['database/migrations/20260930_jarvis.sql','database/migrations/20261104_dot_grants.sql','database/dot-oauth-draft.sql','database/migrations/20261104_dot_direct_expenses.sql','database/migrations/20261104174518_dot_oauth_refresh.sql','database/dot-oauth-refresh-v2-draft.sql','database/migrations/20261112200806_dot_agenda_cancel.sql','database/migrations/20261118115837_dot_projects_oauth.sql']) await db.exec(readFileSync(file, 'utf8'));
  await db.query('insert into auth.users values($1)', [owner]);
  return db;
}
async function issue(db, projects = false) {
  const item = { id: randomUUID(), code: hash(), access: hash(), refresh: hash() };
  await db.query('insert into dot_oauth_codes(code_hash,owner_id,client_id,resource,redirect_uri,challenge,allow_refresh_v2,allow_projects) values($1,$2,$3,$4,$5,$6,true,$7)', [item.code,owner,client,resource,redirect,challenge,projects]);
  item.result = await val(db, 'select dot_oauth_v2_exchange_refresh($1,$2,$3,$4,$5,$6,$7,$8,$9,false) as v', [item.code,owner,client,resource,redirect,challenge,item.id,item.access,item.refresh]);
  return item;
}
async function rotate(db, item, scope = null) {
  const next = { ...item, access: hash(), refresh: hash() };
  next.result = await val(db, 'select dot_oauth_v2_refresh($1,$2,$3,$4,$5,$6,$7,$8,false) as v', [item.refresh,item.id,owner,client,resource,next.access,next.refresh,scope]);
  return next;
}
test('projects require new explicit consent and refresh never broadens an old connection', async t => {
  const db = await fixture(t), basic = await issue(db);
  assert.equal(basic.result.scope, 'zama:private');
  assert.equal((await rotate(db,basic,'zama:private zama:projects:write')).result.error,'invalid_scope');
  const renewed = await rotate(db,basic); assert.equal(renewed.result.scope,'zama:private');
  const tools = await val(db,'select to_jsonb(allowed_tools) as v from dot_api_grants where id=$1',[basic.id]);
  assert.ok(projectTools.every(tool => !tools.includes(tool)));
});
test('projects scope survives renewal, can be narrowed and cannot be regained by refresh', async t => {
  const db = await fixture(t), issued = await issue(db,true);
  assert.equal(issued.result.scope,'zama:private zama:projects:write');
  const renewed = await rotate(db,issued); assert.equal(renewed.result.scope,issued.result.scope);
  const narrowed = await rotate(db,renewed,'zama:private'); assert.equal(narrowed.result.scope,'zama:private');
  const tools = await val(db,'select to_jsonb(allowed_tools) as v from dot_api_grants where id=$1',[issued.id]);
  assert.ok(projectTools.every(tool => !tools.includes(tool)));
  assert.equal((await rotate(db,narrowed,'zama:private zama:projects:write')).result.error,'invalid_scope');
  assert.equal((await rotate(db,renewed)).result.error,'invalid_grant');
  assert.ok(await val(db,'select revoked_at is not null as v from dot_api_grants where id=$1',[issued.id]));
});
