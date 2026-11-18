'use strict';
// Dot uses the existing Projects RPCs through one grant-checked transaction.
const { z } = require('zod');
const { resolveDate } = require('../jarvis/tools');
const { JarvisError } = require('../jarvis/errors');
const ProjectData = require('../../app/assets/js/project-data');
const text = max => z.string().trim().min(1).max(max);
const money = z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,2})?$/).max(32)
  .describe('Valor em reais como decimal exato, por exemplo "2000.00", sem separador de milhar.');
const identity = { project_id: z.uuid(), revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) };
const details = {
  company_name: text(254), client_email: z.email().max(254), client_phone: text(40),
  total_amount: money, balance_due_date: text(60), title: text(254).optional()
};
const schemas = Object.freeze({
  list_projects: z.object({ query: z.string().trim().max(254).optional(), status: z.enum(['planning','in_progress','waiting','completed']).optional(), sort: z.enum(['priority','name','updated']).optional(), limit: z.number().int().min(1).max(100).optional() }).strict(),
  get_project: z.object({ project_id: z.uuid() }).strict(),
  create_project: z.object(details).strict(),
  update_project: z.object({ ...identity, ...Object.fromEntries(Object.entries(details).map(([key,value]) => [key,value.optional()])), status: z.enum(['planning','in_progress','waiting','completed']).optional(), due_date: text(60).nullable().optional(), responsible_name: z.string().trim().max(254).optional() }).strict(),
  set_project_step: z.object({ ...identity, list_id: text(100), step_id: text(100), done: z.boolean() }).strict(),
  record_project_payment: z.object({ ...identity, installment: z.enum(['entry','balance']), amount: money, paid_date: text(60), method: text(80).optional() }).strict()
});
const names = Object.freeze(Object.keys(schemas));
const scope = 'zama:projects:write';
const descriptions = {
  list_projects: 'Consulte os projetos reais da aba Projetos. Busque por empresa e ordene por prazo/prioridade, nome ou atualização. Consulte antes de escolher um ID; nunca invente IDs.',
  get_project: 'Leia um projeto e suas etapas, revisão, parcelas e recibos. Use o ID encontrado em list_projects. Não retorna senhas. Antes de editar, use a revisão atual desta consulta.',
  create_project: 'Cadastre a implementação na aba Projetos existente. Exige empresa, e-mail (preferencialmente empresarial), contato, valor total e vencimento combinado do saldo. Cria as cinco etapas e parcelas de 50%, ambas pendentes. Nunca presume que a entrada foi paga. Consulte possíveis duplicados antes de criar.',
  update_project: 'Atualize dados do cliente ou condições de um projeto existente. Consulte get_project antes de escolher o ID e a revisão; envie somente campos que o usuário pediu para alterar. Não registra pagamento nem muda recibos já emitidos.',
  set_project_step: 'Marque ou desmarque uma etapa existente do projeto quando solicitado. Consulte get_project para obter IDs e revisão atuais. Todas as etapas marcadas concluem o projeto automaticamente; desmarcar reabre o trabalho, sem alterar o vencimento do saldo.',
  record_project_payment: 'Registre uma parcela RECEBIDA e gere seu recibo somente quando o usuário declarar que recebeu o pagamento. Não cobra, transfere nem detecta Pix. Consulte get_project e confira o valor exato da parcela. Exige entrada (entry) ou saldo (balance), valor recebido e data. Nunca presume recebimento a partir do cadastro, prazo ou conclusão do projeto.'
};
function definitions() {
  return names.map(name => {
    const inputSchema = z.toJSONSchema(schemas[name]); delete inputSchema.$schema;
    inputSchema.properties.request_id = { type: 'string', format: 'uuid', description: 'UUID único por pedido. Reutilize o mesmo UUID e argumentos após timeout; não gere outro para repetir.' };
    inputSchema.required = [...(inputSchema.required || []), 'request_id'];
    return { name, description: descriptions[name] + ' Conta proprietária. Datas usam America/Sao_Paulo.', inputSchema,
      annotations: { readOnlyHint: ['list_projects','get_project'].includes(name), destructiveHint: false, idempotentHint: true, openWorldHint: false } };
  });
}
function cents(value, minimum = 1) {
  const [whole, fraction = ''] = value.split('.');
  const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  if (result < BigInt(minimum) || result > BigInt(Number.MAX_SAFE_INTEGER)) throw new JarvisError('Informe um valor positivo representável em centavos exatos.', 400, 'PROJECT_INVALID_AMOUNT');
  return Number(result);
}
function normalize(name, input, now) {
  const parsed = schemas[name]?.safeParse(input);
  if (!parsed?.success) throw new JarvisError('Confira os dados obrigatórios do projeto, o valor, a parcela e as datas informadas.', 400, 'PROJECT_INVALID_ARGUMENTS');
  const args = { ...parsed.data };
  if (name === 'update_project' && Object.keys(args).length === 2) throw new JarvisError('Informe ao menos um campo do projeto para atualizar.', 400, 'PROJECT_INVALID_ARGUMENTS');
  if (Object.hasOwn(args, 'total_amount')) { args.implementation_total_cents = cents(args.total_amount, 2); delete args.total_amount; }
  if (Object.hasOwn(args, 'amount')) { args.amount_cents = cents(args.amount); delete args.amount; }
  if (Object.hasOwn(args, 'client_phone')) {
    try { args.client_phone = ProjectData.normalizePhone(args.client_phone); }
    catch { throw new JarvisError('Informe o telefone com DDD; para outro país, inclua + e o código do país.', 400, 'PROJECT_INVALID_PHONE'); }
  }
  for (const field of ['balance_due_date','due_date','paid_date']) if (args[field] !== undefined && args[field] !== null) args[field] = resolveDate(args[field], { now });
  if (args.paid_date && args.paid_date > resolveDate('hoje', { now })) throw new JarvisError('A data de recebimento não pode estar no futuro.', 400, 'PROJECT_INVALID_PAYMENT_DATE');
  return args;
}
async function call({ repository, input, fingerprint, clock, origin }) {
  if (typeof repository.projectCall !== 'function') throw new JarvisError('A conexão de projetos ainda não está disponível.', 503, 'PROJECT_UNAVAILABLE');
  const args = normalize(input.name, input.arguments, clock().toISOString());
  const result = await repository.projectCall({ name: input.name, request_id: input.request_id, fingerprint, arguments: args });
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new JarvisError('Não foi possível confirmar o resultado do projeto.', 503, 'PROJECT_UNAVAILABLE');
  const receiptId = result.receipt?.id;
  return { action_id: input.request_id, status: 'executed', result: {
    ...result, ...(z.uuid().safeParse(receiptId).success ? { receipt_url: `${origin}/project-receipt.html?id=${encodeURIComponent(receiptId)}` } : {})
  } };
}
module.exports = { names, scope, definitions, normalize, call };
