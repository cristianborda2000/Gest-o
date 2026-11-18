# Projetos e recibos pelo Dot

A integração usa a aba **Projetos** existente e seus mesmos identificadores,
revisões e permissões. Não cria um segundo cadastro no estado administrativo.
As ferramentas são exclusivas da conexão da conta proprietária. Senhas de
clientes não são retornadas por nenhuma delas.

## Conversa

- **Cadastrar:** informe empresa, e-mail (preferencialmente empresarial), telefone,
  valor combinado e vencimento dos 50% finais. O valor vai em reais, como decimal
  exato (`"2000.00"`). O telefone brasileiro aceita DDD; números de outros países
  devem começar com `+` e o código do país.
- **Atualizar:** consulte o projeto, confira empresa/ID e use sua revisão atual.
  Envie apenas os campos que devem mudar. Atualizações concorrentes não são
  sobrescritas automaticamente.
- **Etapas:** consulte os IDs da lista e da etapa. Marcar ou desmarcar uma etapa
  passa pela mesma regra de conclusão automática usada na interface.
- **Receber:** registre entrada (`entry`) ou saldo (`balance`) somente após o
  usuário informar que recebeu o pagamento. A data de pagamento não pode ser
  futura. O valor recebido deve corresponder à parcela existente. Criar projeto,
  chegar ao vencimento ou concluir todas as etapas não confirma recebimento.
- **Recibo:** o retorno do recebimento inclui `receipt_url`, uma página da ZAMA
  protegida pelo login da conta proprietária. O identificador no link não concede
  acesso. O PDF pode ser baixado pelo proprietário; não é enviado ao cliente
  automaticamente e o Dot não solicita senhas ou tokens no chat.

## Ferramentas

| Ferramenta | Finalidade |
| --- | --- |
| `list_projects` | Buscar projetos por empresa/texto, situação e ordenação |
| `get_project` | Consultar dados, IDs de etapas, revisão, parcelas e recibos |
| `create_project` | Cadastrar implementação com checklist padrão e parcelas pendentes |
| `update_project` | Atualizar cliente e projeto com revisão |
| `set_project_step` | Marcar/desmarcar uma etapa com revisão |
| `record_project_payment` | Registrar recebimento explícito e gerar recibo |

Todas exigem um `request_id` UUID. Após timeout ou resultado incerto, repita
**o mesmo identificador e os mesmos argumentos**. Não gere outro identificador
para tentar a mesma operação. Consultas novas precisam de um novo identificador
para buscar o estado atual. O banco recusa reutilização do ID com outro conteúdo.
Uma parcela já recebida não pode gerar um segundo recebimento/recibo.

## Instalação

Aplicar as migrations de comercial/recibos e de OAuth de projetos antes de
ativar `DOT_PROJECTS_ENABLED=true`. A flag desativada oculta e bloqueia as seis
ferramentas, mesmo quando a conexão já tem permissão.

O escopo adicional é **`zama:projects:write`**. Conexões anteriores mantêm suas
permissões. O catálogo OAuth anuncia a nova capacidade, mas uma chamada sem a
permissão devolve o desafio `insufficient_scope`; o proprietário autoriza a
ampliação pela página de consentimento. A opção adicional começa desmarcada.
A renovação mantém apenas as permissões consentidas, conforme as regras OAuth
existentes. Não editar concessões antigas para simular um novo consentimento.

O servidor chama `dot_project_call` com proprietário, cliente, recurso, concessão,
versão, ferramenta, `request_id`, fingerprint e argumentos normalizados. O banco
revalida esses vínculos e a revogação na mesma transação da operação.

## Verificação

```powershell
node --test tests/dot-projects.test.js tests/dot-projects-browser.test.js
```

Os testes isolados verificam centavos exatos, datas, campos desconhecidos,
permissões, transporte MCP, vínculos da concessão, instruções de recibo,
consentimento explícito e tela móvel de 320 px. Para liberar a integração,
verificar também os testes de banco e o fluxo completo de projetos/recibos.
