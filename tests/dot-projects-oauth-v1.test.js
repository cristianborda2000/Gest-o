'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { PGlite } = require('@electric-sql/pglite');
const owner = '11111111-1111-4111-8111-111111111111', client = 'fixture', resource = 'https://zama.example/api/dot-mcp', redirect = 'https://client.example/callback';
const hash = () => createHash('sha256').update(randomUUID()).digest('hex');
const projectTools = require('../services/dot/projects').names;
const value = async (db, sql, args) => (await db.query(sql, args)).rows[0].value;
async function fixture(t) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec("create role anon;create role authenticated;create role service_role bypassrls;create schema auth;create table auth.users(id uuid primary key);create table app_state(user_id uuid primary key references auth.users(id),data jsonb not null default '{}',updated_at timestamptz not null default now());");
  for (const file of ['database/migrations/20260930_jarvis.sql','database/migrations/20261104_dot_grants.sql','database/dot-oauth-draft.sql','database/migrations/20261104_dot_direct_expenses.sql','database/migrations/20261104174518_dot_oauth_refresh.sql','database/dot-oauth-refresh-v2-draft.sql','database/migrations/20261112200806_dot_agenda_cancel.sql','database/migrations/20261118115837_dot_projects_oauth.sql']) await db.exec(readFileSync(file,'utf8'));
  await db.query('insert into auth.users values($1)', [owner]); return db;
}
async function issue(db, projects) {
  const item = { id: randomUUID(), family: randomUUID(), code: hash(), access: hash(), refresh: hash() };
  await db.query('insert into dot_oauth_codes(code_hash,owner_id,client_id,resource,redirect_uri,challenge,allow_direct_expense,allow_agenda_cancel,allow_projects) values($1,$2,$3,$4,$5,$6,true,true,$7)', [item.code,owner,client,resource,redirect,'A'.repeat(43),projects]);
  item.result = await value(db,'select dot_oauth_exchange_refresh($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,true) as value', [item.code,owner,client,resource,redirect,'A'.repeat(43),item.id,item.access,item.family,item.refresh]); return item;
}
async function rotate(db, item, scope) {
  const next = { ...item, id: randomUUID(), access: hash(), refresh: hash() };
  next.result = await value(db,'select dot_oauth_refresh($1,$2,$3,$4,$5,$6,$7,true,$8) as value', [item.refresh,owner,client,resource,next.id,next.access,next.refresh,scope]); return next;
}
test('legacy refresh preserves consented projects, expenses and cancellation, and project narrowing is irreversible', async t => {
  const db = await fixture(t), basic = await issue(db, false);
  assert.ok(basic.result.allowed_tools.includes('record_expense'));
  assert.ok(basic.result.allowed_tools.includes('cancel_agenda_event'));
  assert.ok(projectTools.every(tool => !basic.result.allowed_tools.includes(tool)));
  assert.equal((await rotate(db,basic,'zama:private zama:projects:write')).result, null);
  const basicRenewed = await rotate(db,basic,null);
  assert.deepEqual(basicRenewed.result.allowed_tools,basic.result.allowed_tools);
  const issued = await issue(db,true), renewed = await rotate(db,issued,null);
  assert.ok(projectTools.every(tool => renewed.result.allowed_tools.includes(tool)));
  assert.deepEqual(renewed.result.allowed_tools,issued.result.allowed_tools);
  const narrowed = await rotate(db,renewed,'zama:private zama:expenses:write zama:agenda:cancel');
  assert.ok(projectTools.every(tool => !narrowed.result.allowed_tools.includes(tool)));
  assert.ok(narrowed.result.allowed_tools.includes('record_expense'));
  assert.ok(narrowed.result.allowed_tools.includes('cancel_agenda_event'));
  assert.equal((await rotate(db,narrowed,'zama:private zama:projects:write')).result,null);
  assert.equal((await rotate(db,renewed,null)).result,null);
  assert.equal(await value(db,'select revoked_at is not null as value from dot_oauth_families where id=$1',[issued.family]),true);
});
