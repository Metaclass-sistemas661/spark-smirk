-- ============================================================================
-- SPARK & SMIRK — HARDENING RLS, AUDITORIA & PRIVILÉGIOS (PRODUÇÃO)
-- Pasta: supabase/01-seguranca/06-hardening-rls-e-auditoria.sql
-- Execute no SQL Editor do Supabase após as migrações existentes.
-- ============================================================================

-- 1. Corrigir search_path da função de trigger e restringir privilégios padrão
create or replace function seguranca.atualizar_timestamp()
returns trigger
language plpgsql
set search_path = seguranca, public
as $$
begin
  new.atualizado_em = now();
  return new;
end;
$$;

alter default privileges in schema seguranca
  revoke select, insert, update, delete on tables from authenticated;
alter default privileges in schema rh
  revoke select, insert, update, delete on tables from authenticated;
alter default privileges in schema operacional
  revoke select, insert, update, delete on tables from authenticated;

alter default privileges in schema seguranca
  grant select, insert, update, delete on tables to service_role;
alter default privileges in schema rh
  grant select, insert, update, delete on tables to service_role;
alter default privileges in schema operacional
  grant select, insert, update, delete on tables to service_role;

-- 2. Bloquear escrita/enumeração direta em seguranca.perfis_utilizadores via JWT cliente
-- (Evita auto-escalonamento para administrador caso schemas internos fiquem expostos)
revoke insert, update, delete on table seguranca.perfis_utilizadores from authenticated;
drop policy if exists "Utilizador autenticado consulta perfis" on seguranca.perfis_utilizadores;
drop policy if exists "Utilizador atualiza apenas o proprio perfil" on seguranca.perfis_utilizadores;
drop policy if exists "RLS seguranca.perfis ver proprio ou admin" on seguranca.perfis_utilizadores;

create policy "RLS seguranca.perfis ver proprio ou admin"
  on seguranca.perfis_utilizadores
  for select to authenticated
  using (
    auth.uid() = id
    or seguranca.utilizador_tem_permissao('admin_utilizadores', 'ver')
  );

-- 3. Bloquear falsificação e leitura global de seguranca.registos_auditoria
revoke insert, update, delete on table seguranca.registos_auditoria from authenticated;
drop policy if exists "Autenticados registam e consultam auditoria" on seguranca.registos_auditoria;
drop policy if exists "Autenticados inserem logs de auditoria" on seguranca.registos_auditoria;
drop policy if exists "RLS seguranca.auditoria ver admin" on seguranca.registos_auditoria;

create policy "RLS seguranca.auditoria ver admin"
  on seguranca.registos_auditoria
  for select to authenticated
  using (seguranca.utilizador_tem_permissao('admin_utilizadores', 'ver'));

-- 4. Alinhar permissões RH sensíveis (Adiantamentos, Contratos, FAT e Candidaturas)
drop policy if exists "RLS rh.adiantamentos ver" on rh.adiantamentos;
drop policy if exists "RLS rh.adiantamentos gerir" on rh.adiantamentos;

create policy "RLS rh.adiantamentos ver" on rh.adiantamentos
  for select to authenticated
  using (seguranca.utilizador_tem_permissao('rh_funcionarios', 'pagamentos'));

create policy "RLS rh.adiantamentos gerir" on rh.adiantamentos
  for all to authenticated
  using (seguranca.utilizador_tem_permissao('rh_funcionarios', 'pagamentos'))
  with check (seguranca.utilizador_tem_permissao('rh_funcionarios', 'pagamentos'));

drop policy if exists "RLS rh.contratos ver" on rh.funcionarios_contratos;
create policy "RLS rh.contratos ver" on rh.funcionarios_contratos
  for select to authenticated
  using (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'ordenados')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'criar')
  );

drop policy if exists "RLS rh.exames_medicos ver" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos criar" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos atualizar" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos excluir" on rh.funcionarios_exames_medicos;

create policy "RLS rh.exames_medicos ver" on rh.funcionarios_exames_medicos
  for select to authenticated
  using (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'exames_medicos')
    or exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid() and p.ativo = true and p.nivel_acesso in ('administrador', 'rh')
    )
  );

create policy "RLS rh.exames_medicos criar" on rh.funcionarios_exames_medicos
  for insert to authenticated
  with check (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'exames_medicos')
    or exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid() and p.ativo = true and p.nivel_acesso in ('administrador', 'rh')
    )
  );

create policy "RLS rh.exames_medicos atualizar" on rh.funcionarios_exames_medicos
  for update to authenticated
  using (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'exames_medicos')
    or exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid() and p.ativo = true and p.nivel_acesso in ('administrador', 'rh')
    )
  )
  with check (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'exames_medicos')
    or exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid() and p.ativo = true and p.nivel_acesso in ('administrador', 'rh')
    )
  );

create policy "RLS rh.exames_medicos excluir" on rh.funcionarios_exames_medicos
  for delete to authenticated
  using (
    (seguranca.utilizador_tem_permissao('rh_funcionarios', 'exames_medicos')
      or seguranca.utilizador_tem_permissao('rh_funcionarios', 'excluir'))
    and exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid() and p.ativo = true and p.nivel_acesso in ('administrador', 'rh')
    )
  );

drop policy if exists "RLS rh.candidaturas ver" on rh.candidaturas;
drop policy if exists "RLS rh.candidaturas editar" on rh.candidaturas;
drop policy if exists "RLS rh.candidaturas excluir" on rh.candidaturas;

create policy "RLS rh.candidaturas ver"
  on rh.candidaturas
  for select to authenticated
  using (
    exists (
      select 1 from seguranca.perfis_utilizadores p
      where p.id = auth.uid()
        and p.ativo = true
        and (
          p.nivel_acesso in ('administrador', 'rh')
          or coalesce((p.permissoes -> 'rh_funcionarios' ->> 'editar')::boolean, false) = true
          or coalesce((p.permissoes -> 'rh_funcionarios' ->> 'criar')::boolean, false) = true
        )
    )
  );

create policy "RLS rh.candidaturas editar"
  on rh.candidaturas
  for update to authenticated
  using (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'criar')
  )
  with check (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'criar')
  );

create policy "RLS rh.candidaturas excluir"
  on rh.candidaturas
  for delete to authenticated
  using (seguranca.utilizador_tem_permissao('rh_funcionarios', 'excluir'));

-- 5. Restringir leitura de tabelas financeiras operacionais e proteger movimentos automáticos
drop policy if exists "RLS operacional.orcamentos ver" on operacional.orcamentos;
create policy "RLS operacional.orcamentos ver" on operacional.orcamentos
  for select to authenticated using (seguranca.utilizador_tem_permissao('op_obras', 'valores'));

drop policy if exists "RLS operacional.orcamento_itens ver" on operacional.orcamento_itens;
create policy "RLS operacional.orcamento_itens ver" on operacional.orcamento_itens
  for select to authenticated using (seguranca.utilizador_tem_permissao('op_obras', 'valores'));

drop policy if exists "RLS operacional.pagamentos ver" on operacional.pagamentos_obras;
create policy "RLS operacional.pagamentos ver" on operacional.pagamentos_obras
  for select to authenticated using (seguranca.utilizador_tem_permissao('op_obras', 'valores'));

drop policy if exists "RLS operacional.faturas_obras ver" on operacional.faturas_obras;
create policy "RLS operacional.faturas_obras ver" on operacional.faturas_obras
  for select to authenticated using (seguranca.utilizador_tem_permissao('op_obras', 'valores'));

drop policy if exists "RLS operacional.contratos ver" on operacional.contratos_obras;
create policy "RLS operacional.contratos ver" on operacional.contratos_obras
  for select to authenticated using (seguranca.utilizador_tem_permissao('op_obras', 'valores'));

drop policy if exists "RLS operacional.caixa_movimentos ver" on operacional.caixa_movimentos;
create policy "RLS operacional.caixa_movimentos ver" on operacional.caixa_movimentos
  for select to authenticated
  using (
    seguranca.utilizador_tem_permissao('dashboard', 'valores')
    or seguranca.utilizador_tem_permissao('op_obras', 'valores')
  );

drop policy if exists "RLS operacional.caixa_movimentos gerir" on operacional.caixa_movimentos;
create policy "RLS operacional.caixa_movimentos gerir" on operacional.caixa_movimentos
  for all to authenticated
  using (
    origem_tipo = 'manual'
    and (
      seguranca.utilizador_tem_permissao('op_obras', 'pagamentos')
      or seguranca.utilizador_tem_permissao('rh_recibos', 'emitir')
    )
  )
  with check (
    origem_tipo = 'manual'
    and (
      seguranca.utilizador_tem_permissao('op_obras', 'pagamentos')
      or seguranca.utilizador_tem_permissao('rh_recibos', 'emitir')
    )
  );

-- 6. Garantir que todas as RPCs public.spark_* apenas executam via service_role
do $$
declare
  fn_rec record;
begin
  for fn_rec in
    select n.nspname as schema_name,
           p.proname as func_name,
           pg_get_function_identity_arguments(p.oid) as identity_args
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname like 'spark\_%' escape '\'
  loop
    execute format(
      'revoke all on function %I.%I(%s) from public, anon, authenticated;',
      fn_rec.schema_name, fn_rec.func_name, fn_rec.identity_args
    );
    execute format(
      'grant execute on function %I.%I(%s) to service_role;',
      fn_rec.schema_name, fn_rec.func_name, fn_rec.identity_args
    );
  end loop;
end $$;
