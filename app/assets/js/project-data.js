/* Pure project data rules. Keep workspace, RPC, DOM and secrets in the controller. */
(function (root) {
  'use strict';

  const statuses = Object.freeze({ planning: 'Planejamento', in_progress: 'Em andamento', waiting: 'Aguardando cliente', completed: 'Concluído' });
  const processStatuses = Object.freeze({ planning: 'Não iniciado', in_progress: 'Em andamento', waiting: 'Aguardando', completed: 'Concluído' });
  const text = value => String(value ?? '');
  const metadataFields = Object.freeze([
    'id', 'title', 'client_name', 'company_name', 'client_email', 'client_phone',
    'access_url', 'responsible_email', 'responsible_name', 'status', 'due_date',
    'notes', 'created_at', 'updated_at', 'completed_at'
  ]);
  const processFields = Object.freeze(['description', 'responsible_name', 'due_date', 'status']);

  function productionLists(source) {
    const lists = Array.isArray(source.production_lists) ? source.production_lists : [
      { id: 'catalog', title: 'Catálogo', steps: source.catalog_steps },
      { id: 'onboarding', title: 'Estruturação', steps: source.onboarding_steps }
    ].filter(list => Array.isArray(list.steps) && list.steps.length);

    return lists.map(list => ({
      id: text(list.id), title: text(list.title),
      ...Object.fromEntries(processFields.filter(key => Object.hasOwn(list, key))
        .map(key => [key, key === 'due_date' && list[key] === null ? null : text(list[key])])),
      ...(Array.isArray(list.links) ? { links: list.links.map(link => ({ label: text(link.label), url: text(link.url) })) } : {}),
      steps: Array.isArray(list.steps) ? list.steps.map(step => ({
        id: text(step.id), label: text(step.label), done: step.done === true,
        ...(step.due_date ? { due_date: text(step.due_date) } : {})
      })) : []
    }));
  }

  // Only these public properties may enter the metadata cache. Password fields
  // returned accidentally by an RPC must never enter exports or app/local state.
  function metadata(source) {
    if (!source || typeof source !== 'object' || !source.id) throw new Error('PROJECT_INVALID_RESPONSE');
    const record = {};
    metadataFields.forEach(key => { record[key] = text(source[key]); });
    record.revision = Number(source.revision || 0);
    record.has_password = Boolean(source.has_password);
    if (Object.hasOwn(source, 'implementation_total_cents')) {
      record.implementation_total_cents = source.implementation_total_cents === null ? null : Number(source.implementation_total_cents);
      record.balance_due_date = text(source.balance_due_date);
    }
    record.production_lists = productionLists(source);
    if (!Object.hasOwn(statuses, record.status)) record.status = 'planning';
    return record;
  }

  function progress(steps) {
    const total = steps.length, done = steps.filter(step => step.done).length;
    return { total, done, percent: total ? Math.round(done / total * 100) : 0 };
  }

  function safeUrl(value) {
    try {
      const url = new URL(value);
      return ['https:', 'http:'].includes(url.protocol) ? url.href : '';
    } catch { return ''; }
  }

  function storedPhone(value) {
    const phone = text(value);
    return /^[1-9]\d{7,14}$/.test(phone) ? phone : '';
  }

  function normalizePhone(value) {
    const raw = text(value).trim();
    if (!raw) return '';
    const invalid = () => { throw new Error('Informe o WhatsApp com DDD, como (11) 99999-9999. Para outro país, use + e o código do país.'); };
    if (raw.length > 40 || !/^\+?[\d\s().-]+$/.test(raw)) invalid();
    let digits = raw.replace(/\D/g, '');
    if (!raw.startsWith('+') && digits.startsWith('00')) digits = digits.slice(2);
    else if (!raw.startsWith('+')) {
      if (/^\d{10,11}$/.test(digits)) digits = `55${digits}`;
      else if (!/^55\d{10,11}$/.test(digits)) invalid();
    }
    if (!storedPhone(digits) || digits.startsWith('55') && !/^55[1-9]{2}[2-9]\d{7,8}$/.test(digits)) invalid();
    return digits;
  }

  function phoneLabel(value) {
    const phone = storedPhone(value);
    if (!phone) return '';
    const brazil = phone.match(/^55(\d{2})(\d{4,5})(\d{4})$/);
    return brazil ? `+55 (${brazil[1]}) ${brazil[2]}-${brazil[3]}` : `+${phone}`;
  }

  function implementationLists(makeId) {
    return [{ id: makeId(), title: 'Implementação ZAMA', steps: [
      'Entrar em contato com o cliente', 'Criar loja na ZAMA', 'Cadastrar produtos',
      'Identidade visual e banners', 'Instalação e configuração das impressoras'
    ].map(label => ({ id: makeId(), label, done: false })) }];
  }

  function moneyCents(value) {
    const raw = text(value).trim();
    let normalized;
    if (/^(?:\d+|\d{1,3}(?:\.\d{3})+)(?:,\d{1,2})?$/.test(raw)) normalized = raw.replace(/\./g, '').replace(',', '.');
    else if (/^\d+\.\d{1,2}$/.test(raw)) normalized = raw;
    else throw new Error('Informe um valor válido em reais, com até duas casas decimais.');
    const [whole, fraction = ''] = normalized.split('.');
    const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
    if (cents < 2n || cents > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Informe um valor válido de pelo menos R$ 0,02.');
    return Number(cents);
  }

  function moneyLabel(cents) {
    if (cents === null || cents === '' || !Number.isSafeInteger(Number(cents))) return 'Não definido';
    const value = BigInt(Number(cents)), magnitude = value < 0n ? -value : value;
    return `${value < 0n ? '-' : ''}R$\u00a0${new Intl.NumberFormat('pt-BR').format(magnitude / 100n)},${String(magnitude % 100n).padStart(2, '0')}`;
  }

  function friendly(error) {
    const value = `${error?.code || ''} ${error?.message || ''}`;
    const inviteMessages = ['Confirme seu e-mail antes de convidar pessoas.', 'Você já é o proprietário desta empresa.', 'Salve os dados da sua empresa antes de gerar um convite.', 'Limite de convites atingido. Tente novamente mais tarde.', 'Convite inválido.'];
    if (inviteMessages.includes(error?.message)) return error.message;
    if (/40001|PROJECT_CONFLICT/.test(value)) return 'Este projeto foi atualizado por outra pessoa. Feche esta janela, atualize a lista e tente novamente.';
    if (/42501|PROJECT_ACCESS_DENIED|permission denied/i.test(value)) return 'Seu acesso a este projeto mudou. Atualize a lista para verificar os projetos disponíveis.';
    if (/PGRST202|42883|does not exist|schema cache|PROJECT_UNAVAILABLE/i.test(value)) return 'A área de projetos ainda não está disponível nesta instalação. A configuração do banco de dados precisa ser concluída. Depois, tente novamente.';
    if (/PROJECT_INVALID_PHONE|PROJECT_INVALID_FIELD: client_phone/.test(value)) return 'Confira o WhatsApp do cliente. Informe o DDD e o número; para outro país, use + e o código do país.';
    if (/PROJECT_INVALID_PROCESS_LINKS/.test(value)) return 'Confira os links de arquivos dos processos. Use até 20 links por processo, começando com https:// ou http://.';
    if (/PROJECT_INVALID_PROCESS/.test(value)) return 'Confira a descrição, o responsável e o andamento de cada processo antes de salvar.';
    if (/PROJECT_PAYMENT_ALREADY|PROJECT_PAYMENT_CONFLICT/.test(value)) return 'Esta parcela já possui um recebimento. Atualize o projeto para consultar o recibo existente.';
    if (/PROJECT_COMMERCIAL_LOCKED|PROJECT_TERMS_LOCKED|PROJECT_AMOUNT_LOCKED/.test(value)) return 'O valor do serviço não pode ser alterado depois de um recebimento. Os recibos já emitidos ficam preservados.';
    if (/PROJECT_CLIENT_REQUIRED/.test(value)) return 'Informe o nome da empresa, o e-mail e o número de contato do cliente.';
    if (/PROJECT_PAYMENT_AMOUNT_MISMATCH/.test(value)) return 'O valor desta parcela mudou. Atualize o projeto antes de registrar o recebimento.';
    if (/PROJECT_ENTRY_REQUIRED/.test(value)) return 'Registre primeiro o recebimento dos 50% de entrada.';
    if (/PROJECT_INVALID_COMMERCIAL|PROJECT_INVALID_AMOUNT|PROJECT_INVALID_PAYMENT|PROJECT_INVALID_DATE|PROJECT_INVALID_TERMS/.test(value)) return 'Confira o valor combinado e as datas do pagamento antes de salvar.';
    if (/22023|PROJECT_INVALID/.test(value)) return 'Confira os campos e as etapas do projeto antes de salvar. Use um e-mail válido e preencha o nome do cliente e o título.';
    return 'Não foi possível concluir a operação. Verifique sua conexão e tente novamente.';
  }

  const api = Object.freeze({ statuses, processStatuses, productionLists, metadata, progress, safeUrl, storedPhone, normalizePhone, phoneLabel, implementationLists, moneyCents, moneyLabel, friendly });
  root.ZamaProjectData = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
