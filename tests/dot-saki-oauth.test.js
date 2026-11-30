'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { configuration, createHandler } = require('../services/dot/oauth');

const owner = '11111111-1111-4111-8111-111111111111';
const origin = 'https://zama.example';
const resource = origin + '/api/dot-mcp';
const dotId = 'fixture-dot';
const sakiId = 'fixture-saki';
const dotRedirect = 'https://client.example/callback';
const sakiRedirect = 'http://127.0.0.1:8765/zam4/callback';
const scope = 'zama:private';
const verifier = 'fixture-verifier-'.repeat(4);
const baseEnv = {
  DOT_OAUTH_ENABLED: 'true',
  APP_ORIGIN: origin,
  DOT_MCP_RESOURCE: resource,
  DOT_OWNER_ID: owner,
  DOT_MCP_CLIENT_ID: dotId,
  DOT_OAUTH_REDIRECT_URIS: JSON.stringify([dotRedirect]),
  DOT_OAUTH_REFRESH_ENABLED: 'true',
  DOT_OAUTH_REFRESH_V2_ENABLED: 'true',
  DOT_DIRECT_EXPENSES_ENABLED: 'true',
  DOT_AGENDA_CANCEL_ENABLED: 'true',
  DOT_PROJECTS_ENABLED: 'true',
};
const authorization = {
  client_id: sakiId, redirect_uri: sakiRedirect, scope, resource, state: 'fixture-state',
  response_type: 'code', code_challenge_method: 'S256',
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
};

function fixture() {
  const consents = [];
  const calls = [];
  const client = {
    auth: { async getUser(session) {
      return { data: { user: { id: session === 'fixture-owner' ? owner : 'other' } } };
    } },
    from(table) {
      assert.equal(table, 'dot_oauth_codes');
      return { async insert(row) { consents.push(row); return {}; } };
    },
    async rpc(name, args) {
      calls.push({ name, args });
      if (name === 'dot_oauth_revoke_compatible') return { data: true };
      return { data: { grant_id: args.p_grant, expires_in: 3600, refresh_token_expires_in: 604800, scope } };
    },
  };
  const handler = overrides => createHandler({
    config: configuration({ ...baseEnv, DOT_SAKI_CLIENT_ID: sakiId, ...overrides }),
    client, preRate: async () => {}, rate: async () => {},
  });
  return { handler, calls, consents };
}

async function invoke(handler, path, method = 'GET', body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [body]);
  req.method = method;
  req.url = path;
  req.headers = { host: 'zama.example', ...headers };
  const responseHeaders = {};
  let result;
  await handler(req, {
    setHeader(key, value) { responseHeaders[key] = value; },
    end(text) { result = { status: this.statusCode, headers: responseHeaders, body: text ? JSON.parse(text) : null }; },
  });
  return result;
}

const authorize = (handler, fields = {}) => invoke(handler, '/api/dot-oauth/authorize?' + new URLSearchParams({ ...authorization, ...fields }));
const consent = (handler, fields = {}, extra = {}, session = 'fixture-owner') => invoke(handler, '/api/dot-oauth/consent', 'POST',
  JSON.stringify({ request: { ...authorization, ...fields }, approve: true, allow_refresh: true, ...extra }),
  { origin, authorization: 'Bearer ' + session, 'content-type': 'application/json' });
const form = (handler, fields, route = 'token') => invoke(handler, '/api/dot-oauth/' + route, 'POST',
  new URLSearchParams(fields).toString(), { 'content-type': 'application/x-www-form-urlencoded' });

test('Saki appears in discovery only as a distinct registered v2 client', async () => {
  const f = fixture();
  assert.equal((await invoke(f.handler(), '/.well-known/oauth-authorization-server')).body.zama_saki_client_id, sakiId);
  const settings = [
    { DOT_SAKI_CLIENT_ID: undefined },
    { DOT_SAKI_CLIENT_ID: dotId },
    { DOT_SAKI_CLIENT_ID: 'bad client' },
    { DOT_OAUTH_REFRESH_V2_ENABLED: 'false' },
  ];
  for (const overrides of settings) {
    const handler = f.handler(overrides);
    assert.equal((await invoke(handler, '/.well-known/oauth-authorization-server')).body.zama_saki_client_id, undefined);
    assert.equal((await authorize(handler)).status, 400);
    assert.equal((await authorize(handler, { client_id: dotId, redirect_uri: dotRedirect })).status, 302);
  }
  assert.throws(() => configuration({ ...baseEnv, DOT_OAUTH_REDIRECT_URIS: JSON.stringify([sakiRedirect]) }));
});

test('Saki consent binds the owner and loopback address and persists only agenda-only grants', async () => {
  const f = fixture(), handler = f.handler();
  const redirect = await authorize(handler);
  assert.equal(redirect.status, 302);
  assert.equal(new URL(redirect.headers.Location).pathname, '/dot-authorize.html');
  for (const fields of [
    { redirect_uri: dotRedirect }, { redirect_uri: sakiRedirect + '/' },
    { redirect_uri: sakiRedirect.replace('127.0.0.1', 'localhost') },
    { client_id: dotId }, { scope: scope + ' zama:agenda:cancel' },
  ]) {
    assert.equal((await authorize(handler, fields)).status, 400);
    assert.equal((await consent(handler, fields)).status, 400);
  }
  for (const flag of ['consent_direct', 'consent_agenda_cancel', 'consent_projects']) {
    assert.equal((await consent(handler, {}, { [flag]: true })).status, 400);
  }
  assert.equal((await consent(handler, {}, {}, 'fixture-other')).status, 403);
  assert.equal((await consent(handler, {}, { allow_refresh: false })).status, 400);
  assert.deepEqual(f.consents, []);

  const accepted = await consent(handler);
  assert.equal(accepted.status, 200);
  const callback = new URL(accepted.body.redirect);
  assert.equal(callback.origin + callback.pathname, sakiRedirect);
  assert.equal(callback.searchParams.get('iss'), origin);
  assert.match(callback.searchParams.get('code'), /^zama_code_v2\./);
  assert.equal(f.consents[0].client_id, sakiId);
  assert.equal(f.consents[0].agenda_only, true);
  assert.equal(f.consents[0].allow_refresh_v2, true);
  for (const field of ['allow_direct_expense', 'allow_agenda_cancel', 'allow_projects']) {
    assert.equal(Object.hasOwn(f.consents[0], field), false);
  }

  const legacy = await consent(handler, { client_id: dotId, redirect_uri: dotRedirect }, { consent_agenda_cancel: true });
  assert.equal(legacy.status, 200);
  assert.equal(Object.hasOwn(f.consents[1], 'agenda_only'), false);
  assert.equal(f.consents[1].client_id, dotId);
  assert.equal(f.consents[1].allow_agenda_cancel, true);
});

test('Saki code exchange, v2 rotation and revocation use its own client binding', async () => {
  const f = fixture(), handler = f.handler();
  const accepted = await consent(handler);
  const code = new URL(accepted.body.redirect).searchParams.get('code');
  const codeForm = {
    grant_type: 'authorization_code', client_id: sakiId, code, resource,
    redirect_uri: sakiRedirect, code_verifier: verifier,
  };
  assert.equal((await form(handler, { ...codeForm, code: code.slice('zama_code_v2.'.length) })).status, 400);
  assert.equal((await form(handler, { ...codeForm, redirect_uri: dotRedirect })).status, 400);
  assert.equal((await form(handler, { ...codeForm, client_id: dotId })).status, 400);
  assert.deepEqual(f.calls, []);

  const issued = await form(handler, codeForm);
  assert.equal(issued.status, 200);
  assert.equal(issued.body.scope, scope);
  assert.equal(f.calls[0].name, 'dot_oauth_v2_exchange_refresh');
  assert.equal(f.calls[0].args.p_client, sakiId);
  assert.equal(f.calls[0].args.p_direct_enabled, false);
  const refreshForm = { grant_type: 'refresh_token', refresh_token: issued.body.refresh_token, client_id: sakiId };
  assert.equal((await form(handler, { ...refreshForm, scope: scope + ' zama:expenses:write' })).body.error, 'invalid_scope');
  assert.equal((await form(handler, { ...refreshForm, refresh_token: 'zama_refresh_v1.' + 'A'.repeat(43) })).body.error, 'unsupported_grant_type');

  const renewed = await form(handler, refreshForm);
  assert.equal(renewed.status, 200);
  assert.equal(f.calls[1].name, 'dot_oauth_v2_refresh');
  assert.equal(f.calls[1].args.p_client, sakiId);
  assert.equal(f.calls[1].args.p_scope, scope);
  assert.equal(f.calls[1].args.p_direct_enabled, false);

  const disabled = f.handler({ DOT_OAUTH_REFRESH_V2_ENABLED: 'false' });
  assert.equal((await form(disabled, refreshForm)).body.error, 'unsupported_grant_type');
  const revoked = await form(disabled, { client_id: sakiId, token: renewed.body.access_token }, 'revoke');
  assert.equal(revoked.status, 200);
  assert.equal(f.calls[2].name, 'dot_oauth_revoke_compatible');
  assert.equal(f.calls[2].args.p_client, sakiId);
});
