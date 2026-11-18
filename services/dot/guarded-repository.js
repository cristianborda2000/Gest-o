'use strict';
const { createRepository } = require('../jarvis/repository');
const { JarvisError } = require('../jarvis/errors');
const Projects = require('./projects');
// The grant and app-state commit are checked atomically inside the database.
function createGuardedRepository(client, principal) {
  const base = createRepository(client, principal.userId);
  return { userId: base.userId, consumeRate: base.consumeRate, withTool(tool) {
    if (!principal.allowedTools.includes(tool)) throw new JarvisError('Tool denied.', 403, 'DOT_FORBIDDEN');
    return { userId: base.userId, read: base.read, async projectCall(input) {
      if (!Projects.names.includes(tool) || input.name !== tool) throw new JarvisError('Tool denied.', 403, 'DOT_FORBIDDEN');
      const { data, error } = await client.rpc('dot_project_call', {
        p_grant_id: principal.grantId, p_version: principal.grantVersion, p_user_id: principal.userId,
        p_client_id: principal.clientId, p_resource: principal.audience, p_tool: tool,
        p_request_id: input.request_id, p_fingerprint: input.fingerprint, p_arguments: input.arguments
      });
      if (!error) return data;
      if (error.code === '42501') throw new JarvisError('A conexão foi revogada ou não tem acesso a este projeto.', 403, 'DOT_GRANT_DENIED');
      if (error.code === '40001') throw new JarvisError('O projeto mudou. Consulte novamente antes de preparar outra atualização.', 409, 'PROJECT_CONFLICT');
      if (/IDEMPOTENCY_CONFLICT/.test(error.message || '')) throw new JarvisError('request_id já usado com outros argumentos.', 409, 'DOT_IDEMPOTENCY_CONFLICT');
      if (error.code === 'P0002') throw new JarvisError('Projeto ou recibo não encontrado.', 404, 'PROJECT_NOT_FOUND');
      if (error.code === '22023') throw new JarvisError('Confira os dados do projeto e o valor da parcela. Pagamentos registrados não podem ser substituídos.', 400, 'PROJECT_INVALID');
      throw new JarvisError('Não foi possível confirmar a operação. Preserve request_id.', 503, 'DATABASE_UNAVAILABLE');
    }, async transact(mutate) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const snapshot = await base.read(), existing = new Set(snapshot.jarvis.actions.map(action => action.id));
        const change = mutate(snapshot);
        if (change?.then) throw new Error('Transaction callback must be synchronous');
        for (const action of snapshot.jarvis.actions) {
          if (!existing.has(action.id) && action.source === 'dot') Object.assign(action, { grant_id: principal.grantId, grant_version: principal.grantVersion, client_id: principal.clientId, transport: 'streamable-http' });
        }
        const { error } = await client.rpc('dot_guarded_commit', {
          p_grant_id: principal.grantId, p_version: principal.grantVersion, p_user_id: principal.userId,
          p_client_id: principal.clientId, p_resource: principal.audience, p_tool: tool,
          p_revision: snapshot.revision, p_data: snapshot.jarvis, p_write_state: Boolean(change?.writeState),
          p_state_revision: snapshot.stateRevision, p_state: change?.writeState ? snapshot.state : null,
          p_unchanged: Boolean(change?.unchanged)
        });
        if (!error) return change?.result;
        if (error.code === '42501') throw new JarvisError('Connection revoked or no longer authorized.', 403, 'DOT_GRANT_DENIED');
        if (['40001', '23505'].includes(error.code) && attempt < 3) continue;
        throw new JarvisError('Could not verify and save operation.', 503, 'DATABASE_UNAVAILABLE');
      }
    } };
  } };
}
module.exports = { createGuardedRepository };
