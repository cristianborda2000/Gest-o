'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { createApiKeyAuthenticator } = require('../services/dot/api-key-auth');
const { createMcpHandler } = require('../services/dot/mcp-http');
const { createPrivateMcpHandler } = require('../services/dot/private-runtime');

const owner = '11111111-1111-4111-8111-111111111111';
const sakiGrantId = '22222222-2222-4222-8222-222222222222';
const primaryGrantId = '33333333-3333-4333-8333-333333333333';
const requestId = '44444444-4444-4444-8444-444444444444';
const origin = 'https://zama.example';
const resource = origin + '/api/dot-mcp';
const clientId = 'fixture-chatgpt';
const sakiClientId = 'fixture-saki';

function credential(id, client, allowedTools) {
  const token = 'zama_dot_v1.' + id + '.' + 'A'.repeat(43);
  const grant = {
    id, resource, owner_id: owner, client_id: client, version: 7,
    token_hash: createHash('sha256').update(token).digest('hex'),
    allowed_tools: allowedTools, revoked_at: null,
    not_before: new Date(Date.now() - 60_000).toISOString(),
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  return { token, grant };
}

async function invoke(handler, token, method, params = {}) {
  const req = Readable.from([JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })]);
  req.url = '/api/dot-mcp';
  req.method = 'POST';
  req.headers = {
    host: 'zama.example', authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json',
  };
  let result;
  await handler(req, {
    setHeader() {},
    end(body) { result = { status: this.statusCode, body: JSON.parse(body) }; },
  });
  return result;
}

test('the Saki grant has its own client ID and exactly one allowed tool', async () => {
  const saki = credential(sakiGrantId, sakiClientId, ['get_agenda']);
  const store = { find: async () => structuredClone(saki.grant) };
  const config = { store, ownerId: owner, clientId, resource };
  const authenticate = createApiKeyAuthenticator({ ...config, sakiClientId });

  const principal = await authenticate(saki.token, { resource });
  assert.equal(principal.clientId, sakiClientId);
  assert.equal(principal.grantId, sakiGrantId);
  assert.equal(principal.grantVersion, saki.grant.version);
  assert.deepEqual(principal.allowedTools, ['get_agenda']);
  assert.equal(await createApiKeyAuthenticator(config)(saki.token, { resource }), null);

  for (const tools of [[], ['list_tasks'], ['get_agenda', 'get_agenda'], ['get_agenda', 'create_task']]) {
    saki.grant.allowed_tools = tools;
    assert.equal(await authenticate(saki.token, { resource }), null);
  }
  assert.throws(() => createApiKeyAuthenticator({ ...config, sakiClientId: clientId }), /Invalid authentication configuration/);
});

test('the MCP handler rejects an overprivileged Saki principal before reading records', async () => {
  const handler = createMcpHandler({
    config: { enabled: true, appOrigin: origin, resource, ownerId: owner, clientId, sakiClientId },
    authenticate: async () => ({
      active: true, audience: resource, userId: owner, clientId: sakiClientId,
      expiresAt: Date.now() + 60_000, allowedTools: ['get_agenda', 'create_task'],
    }),
    repositoryFactory: () => assert.fail('A broader Saki principal reached the repository'),
  });
  assert.equal((await invoke(handler, 'fixture', 'tools/list')).status, 403);
});

test('the Saki runtime exposes only agenda and binds its actual client, grant and version to the guarded commit', async () => {
  const saki = credential(sakiGrantId, sakiClientId, ['get_agenda']);
  const primary = credential(primaryGrantId, clientId, ['get_agenda', 'create_task']);
  const grants = new Map([[sakiGrantId, saki.grant], [primaryGrantId, primary.grant]]);
  const commits = [];
  let account = { data: { actions: [] }, revision: 0 };
  const state = { agenda: [{ id: 'fixture-event', nome: 'Compromisso de teste', tipo: 'Compromisso', prazo: '2026-11-30', hora: '09:00', status: 'Pendente', recorrencia: 'none' }] };
  const db = {
    from(table) {
      return { select: () => ({ eq: (key, value) => ({ async maybeSingle() {
        if (table === 'dot_api_grants') {
          assert.equal(key, 'id');
          return { data: structuredClone(grants.get(value)) };
        }
        assert.deepEqual([key, value], ['user_id', owner]);
        if (table === 'jarvis_accounts') return { data: structuredClone(account) };
        assert.equal(table, 'app_state');
        return { data: { data: structuredClone(state), updated_at: '2026-11-29T12:00:00Z' } };
      } }) }) };
    },
    async rpc(name, args) {
      if (name === 'jarvis_consume_rate') return { data: true };
      assert.equal(name, 'dot_guarded_commit');
      commits.push(args);
      if (!args.p_unchanged) account = { data: args.p_data, revision: account.revision + 1 };
      return {};
    },
  };
  const env = {
    APP_ORIGIN: origin, DOT_MCP_RESOURCE: resource, DOT_OWNER_ID: owner,
    DOT_MCP_ENABLED: 'true', DOT_OAUTH_ENABLED: 'true', DOT_OAUTH_REFRESH_V2_ENABLED: 'true',
    DOT_MCP_CLIENT_ID: clientId, DOT_SAKI_CLIENT_ID: sakiClientId,
    DOT_OAUTH_REDIRECT_URIS: '["https://client.example/callback"]',
    DOT_DIRECT_EXPENSES_ENABLED: 'true', DOT_AGENDA_CANCEL_ENABLED: 'true', DOT_PROJECTS_ENABLED: 'true',
  };
  const handler = createPrivateMcpHandler({ env, client: db });

  const init = await invoke(handler, saki.token, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'Saki', version: '1' },
  });
  assert.equal(init.body.result.instructions, 'Consulte a agenda ZAM4 pelo get_agenda. Datas e horários usam America/Sao_Paulo.');

  const actualTools = (await invoke(handler, saki.token, 'tools/list')).body.result.tools;
  assert.deepEqual(actualTools.map(tool => tool.name), ['get_agenda']);
  assert.equal(actualTools[0].annotations.readOnlyHint, true);
  assert.deepEqual(actualTools[0].securitySchemes[0].scopes, ['zama:private']);

  for (const name of ['list_tasks', 'create_task', 'record_expense', 'cancel_agenda_event', 'list_projects']) {
    const rejected = await invoke(handler, saki.token, 'tools/call', { name, arguments: { request_id: requestId } });
    assert.equal(rejected.body.error.code, -32602);
  }
  assert.equal(commits.length, 0);

  const query = { name: 'get_agenda', arguments: { from: '2026-11-30', to: '2026-11-30', request_id: requestId } };
  const result = (await invoke(handler, saki.token, 'tools/call', query)).body.result;
  assert.equal(result.isError, false);
  assert.equal(result.structuredContent.result.tasks[0].title, 'Compromisso de teste');
  const replay = (await invoke(handler, saki.token, 'tools/call', query)).body.result;
  assert.equal(replay.structuredContent.action_id, result.structuredContent.action_id);
  assert.equal(commits.length, 2);
  assert.deepEqual(commits.map(args => args.p_unchanged), [false, true]);
  for (const args of commits) {
    assert.deepEqual(
      [args.p_grant_id, args.p_version, args.p_user_id, args.p_client_id, args.p_resource, args.p_tool],
      [sakiGrantId, saki.grant.version, owner, sakiClientId, resource, 'get_agenda'],
    );
    assert.equal(args.p_write_state, false);
    assert.equal(args.p_state, null);
  }
  assert.equal(account.data.actions.length, 1);
  assert.equal(account.data.actions[0].client_id, sakiClientId);

  const primaryTools = (await invoke(handler, primary.token, 'tools/list')).body.result.tools.map(tool => tool.name);
  assert.ok(primaryTools.includes('create_task'));
  assert.ok(primaryTools.includes('record_expense'));
  const challenge = (await invoke(handler, primary.token, 'tools/call', { name: 'record_expense', arguments: { request_id: requestId } })).body.result;
  assert.equal(challenge.isError, true);
  assert.match(challenge._meta['mcp/www_authenticate'][0], /zama:expenses:write/);

  const withoutV2 = createPrivateMcpHandler({ env: { ...env, DOT_OAUTH_REFRESH_V2_ENABLED: 'false' }, client: db });
  assert.equal((await invoke(withoutV2, saki.token, 'tools/list')).status, 401);
  assert.equal((await invoke(withoutV2, primary.token, 'tools/list')).status, 200);
});
