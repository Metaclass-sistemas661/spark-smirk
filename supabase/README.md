# Estrutura Modular da Base de Dados — Spark & Smirk (Supabase)

Os scripts SQL estão separados por **schemas PostgreSQL distintos** e organizados em pastas individuais, cada uma responsável por um domínio específico do sistema (evitando misturar tudo num único ficheiro ou apenas no schema `public`).

## Estrutura de Schemas e Pastas

### `00-setup/` — Schemas Base e Permissões
- [`01-schemas-e-permissoes.sql`](./00-setup/01-schemas-e-permissoes.sql) — Cria os schemas `seguranca`, `rh` e `operacional`, bloqueia acesso anónimo (`anon`) e define a função partilhada `seguranca.atualizar_timestamp()`.
- [`02-erp-bridge-e-storage.sql`](./00-setup/02-erp-bridge-e-storage.sql) — Cria o bucket privado `recibos-vencimentos`, endurece políticas RLS granulares por módulo/ação e disponibiliza RPCs transacionais de sincronização para RH e Operacional.

### `01-seguranca/` — Schema `seguranca`
- [`01-utilizadores-perfil.sql`](./01-seguranca/01-utilizadores-perfil.sql) — Tabela `seguranca.perfis_utilizadores` (papéis, permissões granulares JSONB, controlo de senha provisória e ligação a `auth.users`).
- [`02-registos-auditoria.sql`](./01-seguranca/02-registos-auditoria.sql) — Tabela `seguranca.registos_auditoria` (histórico de alterações e acessos).
- [`03-permissoes-e-senha-provisoria.sql`](./01-seguranca/03-permissoes-e-senha-provisoria.sql) — Migração incremental para atualizar `perfis_utilizadores` sem apagar dados existentes.
- [`04-recuperacao-palavra-passe.sql`](./01-seguranca/04-recuperacao-palavra-passe.sql) — Tabela `seguranca.recuperacao_senhas`, rate limit na base de dados e RPCs seguras para recuperação e redefinição de palavra-passe.
- [`05-conta-configuracoes-e-adminspark.sql`](./01-seguranca/05-conta-configuracoes-e-adminspark.sql) — Dados cadastrais próprios (`username`, `nif`, `morada`, `email_recuperacao`) e promoção segura de perfil administrador existente (sem credenciais padrão no repositório).
- [`06-hardening-rls-e-auditoria.sql`](./01-seguranca/06-hardening-rls-e-auditoria.sql) — Endurecimento de produção: revogação de DML direto em perfis/auditoria, alinhamento RLS por ação granular (adicionais FAT, adiantamentos, caixa manual e valores de obras) e bloqueio exclusivo a `service_role` em todas as RPCs `public.spark_*`.
- [`email-template-recuperacao.html`](./01-seguranca/email-template-recuperacao.html) — Modelo HTML corporativo personalizado Spark & Smirk para emails de recuperação.

### `02-recursos-humanos/` — Schema `rh`
- [`01-funcionarios.sql`](./02-recursos-humanos/01-funcionarios.sql) — Tabela `rh.funcionarios` (dados cadastrais, NIF, NISS, IBAN, contrato e salário base).
- [`02-assiduidade.sql`](./02-recursos-humanos/02-assiduidade.sql) — Tabela `rh.assiduidade` (presenças diárias, faltas justificadas/injustificadas, férias e baixas).
- [`03-recibos-vencimento.sql`](./02-recursos-humanos/03-recibos-vencimento.sql) — Tabela `rh.recibos_vencimento` (cálculo mensal de vencimentos, IRS, Segurança Social e líquido).
- [`04-recibos-anexados.sql`](./02-recursos-humanos/04-recibos-anexados.sql) — Tabela `rh.recibos_anexados` (histórico de recibos anexados filtrados por funcionário, ano e mês).
- [`05-remuneracao-e-adiantamentos.sql`](./02-recursos-humanos/05-remuneracao-e-adiantamentos.sql) — Modalidade salarial (`mensal`, `diaria`, `hora`), SS%, horas diárias e tabela `rh.adiantamentos` (vales).
- [`06-contratos-funcionarios.sql`](./02-recursos-humanos/06-contratos-funcionarios.sql) — Tabela `rh.funcionarios_contratos`, bucket privado `contratos-funcionarios` e RPCs para anexo/leitura de contratos de trabalho em PDF.
- [`07-fix-recibos-constraints.sql`](./02-recursos-humanos/07-fix-recibos-constraints.sql) — Substitui os índices parciais de recibos/anexos/pagamentos por índices `UNIQUE` completos e blinda as RPCs contra erros `ON CONFLICT`.
- [`08-candidaturas-recrutamento.sql`](./02-recursos-humanos/08-candidaturas-recrutamento.sql) — Tabela `rh.candidaturas`, bucket privado `curriculos-candidatos` e RPCs para gestão de candidaturas da página Trabalhe Connosco.
- [`09-pagamento-por-fora-ss.sql`](./02-recursos-humanos/09-pagamento-por-fora-ss.sql) — Suporte a pagamento por fora da Segurança Social em `rh.funcionarios` e `rh.recibos_vencimento` e consolidação completa da RPC `spark_erp_snapshot`.
- [`10-duodecimos-profissionais.sql`](./02-recursos-humanos/10-duodecimos-profissionais.sql) — Regimes profissionais de duodécimos de Férias e Natal (100%, 50%, só Férias, só Natal ou manual) em `rh.funcionarios`, `rh.recibos_vencimento` e RPCs.

### `03-operacional/` — Schema `operacional`
- [`01-obras.sql`](./03-operacional/01-obras.sql) — Tabela `operacional.obras` (obras em andamento, a iniciar e concluídas).
- [`02-orcamentos.sql`](./03-operacional/02-orcamentos.sql) — Tabelas `operacional.orcamentos` e `operacional.orcamento_itens` (orçamentos e rubricas unitárias).
- [`03-pagamentos-obras.sql`](./03-operacional/03-pagamentos-obras.sql) — Tabela `operacional.pagamentos_obras` (prestações, faturas, datas de vencimento/pagamento e valores em aberto).
- [`04-faturas-obras.sql`](./03-operacional/04-faturas-obras.sql) — Tabela `operacional.faturas_obras`, bucket privado `faturas-obras`, plafond geral da obra e RPCs de cálculo em tempo real de materiais/faturas lançadas.
- [`05-regime-obra-e-contratos.sql`](./03-operacional/05-regime-obra-e-contratos.sql) — Regime de custos (`materiais_funcionarios` / `somente_funcionarios`), valor diário por funcionário, tabela `operacional.contratos_obras` e bucket privado `contratos-obras`.
- [`06-responsaveis-tecnicos.sql`](./03-operacional/06-responsaveis-tecnicos.sql) — Tabelas `operacional.responsaveis_tecnicos` e `operacional.responsaveis_certificados`, bucket privado `certificados-tecnicos` e RPCs para especialidades e certificados PDF em Portugal.

## Ordem de Execução no SQL Editor do Supabase

Execute exatamente pela numeração das pastas e ficheiros:
1. `00-setup/01-schemas-e-permissoes.sql`
2. `01-seguranca/01-utilizadores-perfil.sql`
3. `01-seguranca/02-registos-auditoria.sql`
4. `02-recursos-humanos/01-funcionarios.sql`
5. `02-recursos-humanos/02-assiduidade.sql`
6. `02-recursos-humanos/03-recibos-vencimento.sql`
7. `02-recursos-humanos/04-recibos-anexados.sql`
8. `02-recursos-humanos/05-remuneracao-e-adiantamentos.sql`
9. `03-operacional/01-obras.sql`
10. `03-operacional/02-orcamentos.sql`
11. `03-operacional/03-pagamentos-obras.sql`
12. `03-operacional/04-faturas-obras.sql`
13. `03-operacional/05-regime-obra-e-contratos.sql`
14. `03-operacional/06-responsaveis-tecnicos.sql`
15. `02-recursos-humanos/06-contratos-funcionarios.sql`
16. `01-seguranca/04-recuperacao-palavra-passe.sql`
17. `01-seguranca/05-conta-configuracoes-e-adminspark.sql`
18. `02-recursos-humanos/07-fix-recibos-constraints.sql`
19. `02-recursos-humanos/08-candidaturas-recrutamento.sql`
20. `02-recursos-humanos/09-pagamento-por-fora-ss.sql`
21. `02-recursos-humanos/10-duodecimos-profissionais.sql`
22. `01-seguranca/06-hardening-rls-e-auditoria.sql` (hardening de produção — obrigatório!)

## Segurança dos Schemas na Data API (Recomendação de Produção)

Como todas as operações ERP comunicam através da API segura nas Cloud Functions (`service_role`), no painel do Supabase vá a:
**Project Settings → Data API (ou API) → Exposed schemas** e mantenha **apenas `public`** exposto (remova `seguranca`, `rh` e `operacional` de Exposed schemas para reduzir a superfície de ataque direta no cliente).
