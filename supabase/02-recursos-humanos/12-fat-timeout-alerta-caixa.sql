-- ============================================================================
-- SPARK & SMIRK — EXAMES MÉDICOS (FAT), ALERTA DE CAIXA BAIXO & AUDITORIA SESSÃO
-- Pasta: supabase/02-recursos-humanos/12-fat-timeout-alerta-caixa.sql
-- Execute este ficheiro no SQL Editor do Supabase após 11-sabados-caixa-relatorios.sql.
-- ============================================================================

-- 1. Exames Médicos / Ficha de Aptidão para o Trabalho (FAT - Portugal)
create table if not exists rh.funcionarios_exames_medicos (
  id uuid primary key default gen_random_uuid(),
  codigo_exame text not null unique,
  funcionario_id uuid not null references rh.funcionarios(id) on delete cascade,
  tipo_exame text not null default 'Periódico'
    check (tipo_exame in ('Admissão', 'Periódico', 'Ocasional')),
  resultado text not null default 'Apto'
    check (resultado in ('Apto', 'Apto com Condicionantes', 'Inapto Temporariamente', 'Inapto')),
  data_exame date not null default current_date,
  data_validade date,
  entidade_medica text,
  medico_nome text,
  restricoes text,
  observacoes text,
  nome_ficheiro text,
  tipo_mime text,
  tamanho_bytes bigint not null default 0,
  caminho_storage text,
  criado_por uuid references auth.users(id),
  criado_em timestamptz not null default now(),
  atualizado_em timestamptz not null default now()
);

comment on table rh.funcionarios_exames_medicos is 'Registo e arquivo digital (PDF) de Fichas de Aptidão para o Trabalho (FAT) — Medicina do Trabalho (PT)';

create index if not exists idx_func_exames_func on rh.funcionarios_exames_medicos (funcionario_id, data_exame desc);
create index if not exists idx_func_exames_validade on rh.funcionarios_exames_medicos (data_validade);

drop trigger if exists trg_funcionarios_exames_medicos_updated_at on rh.funcionarios_exames_medicos;
create trigger trg_funcionarios_exames_medicos_updated_at
  before update on rh.funcionarios_exames_medicos
  for each row execute function seguranca.atualizar_timestamp();

grant select, insert, update, delete on table rh.funcionarios_exames_medicos to authenticated;
grant all on table rh.funcionarios_exames_medicos to service_role;

alter table rh.funcionarios_exames_medicos enable row level security;

drop policy if exists "RLS rh.exames_medicos ver" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos criar" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos atualizar" on rh.funcionarios_exames_medicos;
drop policy if exists "RLS rh.exames_medicos excluir" on rh.funcionarios_exames_medicos;

create policy "RLS rh.exames_medicos ver" on rh.funcionarios_exames_medicos
  for select to authenticated
  using (seguranca.utilizador_tem_permissao('rh_funcionarios', 'ver'));

create policy "RLS rh.exames_medicos criar" on rh.funcionarios_exames_medicos
  for insert to authenticated
  with check (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'criar')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar')
  );

create policy "RLS rh.exames_medicos atualizar" on rh.funcionarios_exames_medicos
  for update to authenticated
  using (seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar'))
  with check (seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar'));

create policy "RLS rh.exames_medicos excluir" on rh.funcionarios_exames_medicos
  for delete to authenticated
  using (
    seguranca.utilizador_tem_permissao('rh_funcionarios', 'excluir')
    or seguranca.utilizador_tem_permissao('rh_funcionarios', 'editar')
  );

-- Bucket privado de Storage para Fichas de Aptidão (FAT)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'exames-medicos-funcionarios',
  'exames-medicos-funcionarios',
  false,
  10485760,
  array['application/pdf', 'image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update set
  public = false,
  file_size_limit = 10485760,
  allowed_mime_types = array['application/pdf', 'image/png', 'image/jpeg', 'image/webp'];

-- 2. Configuração de Alerta de Caixa Baixo em operacional.caixa_config
alter table operacional.caixa_config
  add column if not exists alerta_ativo boolean not null default true,
  add column if not exists alerta_saldo_minimo numeric(14, 2) not null default 5000,
  add column if not exists alerta_frequencia text not null default 'ao_entrar';

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'caixa_config_alerta_freq_check'
      and conrelid = 'operacional.caixa_config'::regclass
  ) then
    alter table operacional.caixa_config
      add constraint caixa_config_alerta_freq_check
      check (alerta_frequencia in ('ao_entrar', 'sempre', 'diario'));
  end if;
end $$;

update operacional.caixa_config
set alerta_ativo = coalesce(alerta_ativo, true),
    alerta_saldo_minimo = coalesce(alerta_saldo_minimo, 5000),
    alerta_frequencia = coalesce(nullif(alerta_frequencia, ''), 'ao_entrar')
where id = 'principal';

-- 3. RPCs para Exames Médicos (FAT)
create or replace function public.spark_erp_upsert_employee_medical_exam(
  p_payload jsonb,
  p_actor uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = rh, public
as $$
declare
  v_emp_ref text := trim(coalesce(p_payload->>'employeeId', ''));
  v_emp_uuid uuid;
  v_emp_code text;
  v_code text := trim(coalesce(p_payload->>'id', ''));
  v_tipo text := trim(coalesce(p_payload->>'examType', 'Periódico'));
  v_resultado text := trim(coalesce(p_payload->>'result', 'Apto'));
  v_row rh.funcionarios_exames_medicos;
begin
  select id, coalesce(codigo_interno, id::text)
  into v_emp_uuid, v_emp_code
  from rh.funcionarios
  where codigo_interno = v_emp_ref or id::text = v_emp_ref
  limit 1;

  if v_emp_uuid is null then
    raise exception 'Funcionário não encontrado para registar exame médico FAT.';
  end if;

  if v_code = '' then
    v_code := 'FAT-' || extract(epoch from now())::bigint::text;
  end if;

  if v_tipo not in ('Admissão', 'Periódico', 'Ocasional') then
    v_tipo := 'Periódico';
  end if;

  if v_resultado not in ('Apto', 'Apto com Condicionantes', 'Inapto Temporariamente', 'Inapto') then
    v_resultado := 'Apto';
  end if;

  insert into rh.funcionarios_exames_medicos (
    codigo_exame, funcionario_id, tipo_exame, resultado,
    data_exame, data_validade, entidade_medica, medico_nome,
    restricoes, observacoes, nome_ficheiro, tipo_mime,
    tamanho_bytes, caminho_storage, criado_por
  )
  values (
    v_code,
    v_emp_uuid,
    v_tipo,
    v_resultado,
    coalesce(nullif(p_payload->>'examDate', '')::date, current_date),
    nullif(p_payload->>'expiryDate', '')::date,
    nullif(trim(coalesce(p_payload->>'clinic', '')), ''),
    nullif(trim(coalesce(p_payload->>'doctorName', '')), ''),
    nullif(trim(coalesce(p_payload->>'restrictions', '')), ''),
    nullif(trim(coalesce(p_payload->>'notes', '')), ''),
    nullif(p_payload->>'fileName', ''),
    nullif(p_payload->>'fileType', ''),
    coalesce(nullif(p_payload->>'fileSize', '')::bigint, 0),
    nullif(p_payload->>'storagePath', ''),
    p_actor
  )
  on conflict (codigo_exame) do update set
    tipo_exame = excluded.tipo_exame,
    resultado = excluded.resultado,
    data_exame = excluded.data_exame,
    data_validade = excluded.data_validade,
    entidade_medica = excluded.entidade_medica,
    medico_nome = excluded.medico_nome,
    restricoes = excluded.restricoes,
    observacoes = excluded.observacoes,
    nome_ficheiro = coalesce(excluded.nome_ficheiro, rh.funcionarios_exames_medicos.nome_ficheiro),
    tipo_mime = coalesce(excluded.tipo_mime, rh.funcionarios_exames_medicos.tipo_mime),
    tamanho_bytes = case when excluded.tamanho_bytes > 0 then excluded.tamanho_bytes else rh.funcionarios_exames_medicos.tamanho_bytes end,
    caminho_storage = coalesce(excluded.caminho_storage, rh.funcionarios_exames_medicos.caminho_storage),
    atualizado_em = now()
  returning * into v_row;

  return jsonb_build_object(
    'id', v_row.codigo_exame,
    'dbId', v_row.id,
    'employeeId', v_emp_code,
    'examType', v_row.tipo_exame,
    'result', v_row.resultado,
    'examDate', to_char(v_row.data_exame, 'YYYY-MM-DD'),
    'expiryDate', coalesce(to_char(v_row.data_validade, 'YYYY-MM-DD'), ''),
    'clinic', coalesce(v_row.entidade_medica, ''),
    'doctorName', coalesce(v_row.medico_nome, ''),
    'restrictions', coalesce(v_row.restricoes, ''),
    'notes', coalesce(v_row.observacoes, ''),
    'fileName', coalesce(v_row.nome_ficheiro, ''),
    'fileType', coalesce(v_row.tipo_mime, ''),
    'fileSize', coalesce(v_row.tamanho_bytes, 0),
    'hasFile', (v_row.caminho_storage is not null and v_row.caminho_storage <> ''),
    'createdAt', to_char(v_row.criado_em, 'YYYY-MM-DD')
  );
end;
$$;

create or replace function public.spark_erp_get_employee_medical_exam_file(p_code text)
returns jsonb
language sql
security definer
set search_path = rh, public
as $$
  select jsonb_build_object(
    'id', ex.codigo_exame,
    'fileName', coalesce(ex.nome_ficheiro, 'FAT-' || ex.codigo_exame || '.pdf'),
    'fileType', coalesce(ex.tipo_mime, 'application/pdf'),
    'fileSize', coalesce(ex.tamanho_bytes, 0),
    'storagePath', ex.caminho_storage
  )
  from rh.funcionarios_exames_medicos ex
  where ex.codigo_exame = p_code or ex.id::text = p_code
  limit 1;
$$;

create or replace function public.spark_erp_delete_employee_medical_exam(p_code text)
returns text
language plpgsql
security definer
set search_path = rh, public
as $$
declare
  v_path text;
begin
  delete from rh.funcionarios_exames_medicos
  where codigo_exame = p_code or id::text = p_code
  returning caminho_storage into v_path;
  return coalesce(v_path, '');
end;
$$;

-- 4. RPC para guardar Alerta Inteligente de Caixa Baixo
create or replace function public.spark_erp_set_cash_alert_config(
  p_ativo boolean default true,
  p_minimo numeric default 5000,
  p_frequencia text default 'ao_entrar',
  p_actor uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = operacional, public
as $$
declare
  v_freq text := case
    when coalesce(p_frequencia, 'ao_entrar') in ('ao_entrar', 'sempre', 'diario') then p_frequencia
    else 'ao_entrar'
  end;
  v_row operacional.caixa_config;
begin
  insert into operacional.caixa_config (
    id, saldo_inicial, alerta_ativo, alerta_saldo_minimo, alerta_frequencia, atualizado_por, atualizado_em
  )
  values (
    'principal', 0, coalesce(p_ativo, true), coalesce(p_minimo, 0), v_freq, p_actor, now()
  )
  on conflict (id) do update set
    alerta_ativo = excluded.alerta_ativo,
    alerta_saldo_minimo = excluded.alerta_saldo_minimo,
    alerta_frequencia = excluded.alerta_frequencia,
    atualizado_por = excluded.atualizado_por,
    atualizado_em = now()
  returning * into v_row;

  return jsonb_build_object(
    'enabled', coalesce(v_row.alerta_ativo, true),
    'minBalance', coalesce(v_row.alerta_saldo_minimo, 0),
    'frequency', coalesce(v_row.alerta_frequencia, 'ao_entrar')
  );
end;
$$;

-- 5. Snapshot consolidada atualizada (inclui employeeMedicalExams e cashAlertConfig)
create or replace function public.spark_erp_snapshot(
  p_include_rh boolean default false,
  p_include_payslips boolean default false,
  p_include_projects boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = rh, operacional, seguranca, public
as $$
declare
  v_employees jsonb := '[]'::jsonb;
  v_attendance jsonb := '{}'::jsonb;
  v_advances jsonb := '[]'::jsonb;
  v_employee_contracts jsonb := '[]'::jsonb;
  v_employee_medical_exams jsonb := '[]'::jsonb;
  v_payslips jsonb := '[]'::jsonb;
  v_attachments jsonb := '[]'::jsonb;
  v_projects jsonb := '[]'::jsonb;
  v_project_invoices jsonb := '[]'::jsonb;
  v_project_contracts jsonb := '[]'::jsonb;
  v_technical_managers jsonb := '[]'::jsonb;
  v_technical_certificates jsonb := '[]'::jsonb;
  v_cash_movements jsonb := '[]'::jsonb;
  v_cash_opening numeric := 0;
  v_cash_note text := '';
  v_cash_alert jsonb := jsonb_build_object('enabled', true, 'minBalance', 5000, 'frequency', 'ao_entrar');
begin
  if p_include_rh then
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', coalesce(f.codigo_interno, f.id::text),
        'dbId', f.id,
        'name', f.nome_completo,
        'role', f.cargo,
        'department', f.departamento,
        'nif', coalesce(f.nif, ''),
        'niss', coalesce(f.niss, ''),
        'cc', coalesce(f.cc, ''),
        'phone', coalesce(f.telemovel, ''),
        'email', coalesce(f.email, ''),
        'address', coalesce(f.morada, ''),
        'iban', coalesce(f.iban, ''),
        'contractType', coalesce(f.tipo_contrato, 'Sem Termo'),
        'admissionDate', coalesce(to_char(f.data_admissao, 'YYYY-MM-DD'), ''),
        'remunerationType', coalesce(f.modalidade_pagamento, 'mensal'),
        'baseSalary', coalesce(f.salario_base, 0),
        'dailyRate', coalesce(f.valor_diaria, 0),
        'hourlyRate', coalesce(f.valor_hora, 0),
        'ssPercentage', coalesce(f.percentagem_ss, 11),
        'mealAllowance', coalesce(f.subsidio_alimentacao, 0),
        'offPayrollType', case
          when coalesce(f.modalidade_pagamento, 'mensal') = 'mensal' then 'mensal'
          when coalesce(f.modalidade_por_fora, 'mensal') = 'diaria' then 'diaria'
          else 'mensal'
        end,
        'offPayrollAmount', coalesce(f.valor_por_fora, 0),
        'twelfths', coalesce(f.duodecimos, 'Não'),
        'twelfthsVacationManual', coalesce(f.duodecimo_ferias_manual, 0),
        'twelfthsChristmasManual', coalesce(f.duodecimo_natal_manual, 0),
        'status', case when lower(f.estado) = 'inativo' then 'inativo' else 'ativo' end,
        'notes', coalesce(f.observacoes, '')
      ) order by f.criado_em desc
    ), '[]'::jsonb)
    into v_employees
    from rh.funcionarios f;

    select coalesce(jsonb_object_agg(emp_key, day_map), '{}'::jsonb)
    into v_attendance
    from (
      select
        coalesce(f.codigo_interno, f.id::text) as emp_key,
        jsonb_object_agg(
          to_char(a.data_trabalho, 'YYYY-MM-DD'),
          jsonb_build_object(
            'status', case a.estado
              when 'presente' then 'P'
              when 'falta_justificada' then 'FJ'
              when 'falta_injustificada' then 'FI'
              when 'ferias' then 'FE'
              when 'baixa' then 'BM'
              else 'P'
            end,
            'hours', coalesce(a.horas_trabalhadas, 8),
            'saturdayBonus', coalesce(a.sabado_extra_valor, 0),
            'saturdayTaxMode', coalesce(a.sabado_tipo_pagamento, 'por_fora'),
            'note', coalesce(a.observacoes, '')
          )
        ) as day_map
      from rh.assiduidade a
      join rh.funcionarios f on f.id = a.funcionario_id
      group by coalesce(f.codigo_interno, f.id::text)
    ) t;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', ad.codigo_adiantamento,
        'dbId', ad.id,
        'employeeId', coalesce(f.codigo_interno, f.id::text),
        'month', ad.periodo,
        'date', to_char(ad.data_adiantamento, 'YYYY-MM-DD'),
        'amount', coalesce(ad.valor, 0),
        'notes', coalesce(ad.observacoes, ''),
        'createdAt', to_char(ad.criado_em, 'YYYY-MM-DD')
      ) order by ad.data_adiantamento desc, ad.criado_em desc
    ), '[]'::jsonb)
    into v_advances
    from rh.adiantamentos ad
    join rh.funcionarios f on f.id = ad.funcionario_id;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', fc.codigo_contrato,
        'dbId', fc.id,
        'employeeId', coalesce(f.codigo_interno, f.id::text),
        'title', fc.titulo,
        'contractType', fc.tipo_contrato,
        'contractDate', coalesce(to_char(fc.data_inicio, 'YYYY-MM-DD'), ''),
        'notes', coalesce(fc.observacoes, ''),
        'fileName', coalesce(fc.nome_ficheiro, ''),
        'fileType', coalesce(fc.tipo_mime, ''),
        'fileSize', coalesce(fc.tamanho_bytes, 0),
        'hasFile', (fc.caminho_storage is not null and fc.caminho_storage <> ''),
        'createdAt', to_char(fc.criado_em, 'YYYY-MM-DD')
      ) order by fc.data_inicio desc, fc.criado_em desc
    ), '[]'::jsonb)
    into v_employee_contracts
    from rh.funcionarios_contratos fc
    join rh.funcionarios f on f.id = fc.funcionario_id;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', ex.codigo_exame,
        'dbId', ex.id,
        'employeeId', coalesce(f.codigo_interno, f.id::text),
        'examType', ex.tipo_exame,
        'result', ex.resultado,
        'examDate', to_char(ex.data_exame, 'YYYY-MM-DD'),
        'expiryDate', coalesce(to_char(ex.data_validade, 'YYYY-MM-DD'), ''),
        'clinic', coalesce(ex.entidade_medica, ''),
        'doctorName', coalesce(ex.medico_nome, ''),
        'restrictions', coalesce(ex.restricoes, ''),
        'notes', coalesce(ex.observacoes, ''),
        'fileName', coalesce(ex.nome_ficheiro, ''),
        'fileType', coalesce(ex.tipo_mime, ''),
        'fileSize', coalesce(ex.tamanho_bytes, 0),
        'hasFile', (ex.caminho_storage is not null and ex.caminho_storage <> ''),
        'createdAt', to_char(ex.criado_em, 'YYYY-MM-DD')
      ) order by ex.data_exame desc, ex.criado_em desc
    ), '[]'::jsonb)
    into v_employee_medical_exams
    from rh.funcionarios_exames_medicos ex
    join rh.funcionarios f on f.id = ex.funcionario_id;
  end if;

  if p_include_payslips then
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', coalesce(r.codigo_recibo, r.id::text),
        'dbId', r.id,
        'employeeId', coalesce(f.codigo_interno, f.id::text),
        'month', r.periodo,
        'baseSalary', coalesce(r.salario_base, 0),
        'mealAllowanceTotal', coalesce(r.subsidio_alimentacao, 0),
        'twelfthVacation', coalesce(r.duodecimo_ferias, 0),
        'twelfthChristmas', coalesce(r.duodecimo_natal, 0),
        'saturdayCount', coalesce(r.sabados_trabalhados, 0),
        'saturdayReceiptTotal', coalesce(r.sabados_valor_recibo, 0),
        'saturdayOffTotal', coalesce(r.sabados_valor_por_fora, 0),
        'overtimeBonus', coalesce(r.horas_extra_valor, 0) + coalesce(r.premios, 0),
        'socialSecurity', coalesce(r.ss_valor, 0),
        'irsRetention', coalesce(r.irs_valor, 0),
        'otherDeductions', coalesce(r.outras_deducoes, 0),
        'offPayroll', coalesce(r.pagamento_por_fora, 0),
        'netSalary', coalesce(r.total_liquido, 0),
        'paymentDate', coalesce(to_char(r.data_pagamento, 'YYYY-MM-DD'), ''),
        'status', case when lower(r.estado_pagamento) = 'pago' then 'pago' else 'pendente' end,
        'attachment', null,
        'notes', coalesce(r.notas, '')
      ) order by r.ano desc, r.mes desc, r.criado_em desc
    ), '[]'::jsonb)
    into v_payslips
    from rh.recibos_vencimento r
    join rh.funcionarios f on f.id = r.funcionario_id;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', coalesce(ra.codigo_anexo, ra.id::text),
        'dbId', ra.id,
        'employeeId', coalesce(f.codigo_interno, f.id::text),
        'month', ra.periodo,
        'payslipId', ra.codigo_recibo_ref,
        'fileName', ra.nome_ficheiro,
        'fileType', coalesce(ra.tipo_mime, 'application/pdf'),
        'fileSize', coalesce(ra.tamanho_bytes, 0),
        'storagePath', ra.caminho_storage,
        'uploadedAt', to_char(ra.anexado_em, 'YYYY-MM-DD')
      ) order by ra.anexado_em desc
    ), '[]'::jsonb)
    into v_attachments
    from rh.recibos_anexados ra
    join rh.funcionarios f on f.id = ra.funcionario_id;
  end if;

  if p_include_projects then
    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', o.codigo_obra,
        'dbId', o.id,
        'code', o.codigo_obra,
        'name', o.nome_obra,
        'type', coalesce(o.categoria, 'Construção Civil'),
        'status', o.estado,
        'priority', coalesce(o.prioridade, 'Normal'),
        'district', coalesce(o.distrito, 'Porto'),
        'address', coalesce(o.morada, ''),
        'clientName', o.cliente_nome,
        'clientNif', coalesce(o.cliente_nif, ''),
        'clientPhone', coalesce(o.cliente_telefone, ''),
        'clientEmail', coalesce(o.cliente_email, ''),
        'managerId', coalesce(o.responsavel_codigo, ''),
        'teamIds', coalesce(o.equipa_ids, '[]'::jsonb),
        'startDate', coalesce(to_char(o.data_inicio, 'YYYY-MM-DD'), ''),
        'expectedEndDate', coalesce(to_char(o.data_fim_prevista, 'YYYY-MM-DD'), ''),
        'actualEndDate', coalesce(to_char(o.data_fim_real, 'YYYY-MM-DD'), ''),
        'progress', coalesce(o.progresso_percent, 0),
        'manualBudgetCap', coalesce(o.orcamento_geral_manual, 0),
        'costRegime', coalesce(o.regime_custos, 'materiais_funcionarios'),
        'dailyRatePerWorker', coalesce(o.valor_diaria_funcionario, 0),
        'description', coalesce(o.descricao, ''),
        'budget', jsonb_build_object(
          'vatRate', coalesce((o.orcamento_config->>'vatRate')::numeric, 23),
          'contingencyPct', coalesce((o.orcamento_config->>'contingencyPct')::numeric, 5),
          'items', coalesce((
            select jsonb_agg(
              jsonb_build_object(
                'description', oi.descricao,
                'category', oi.categoria,
                'unit', oi.unidade,
                'qty', oi.quantidade,
                'unitPrice', oi.preco_unitario
              ) order by oi.criado_em asc
            )
            from operacional.orcamentos oc
            join operacional.orcamento_itens oi on oi.orcamento_id = oc.id
            where oc.obra_id = o.id
          ), '[]'::jsonb)
        ),
        'payments', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'id', coalesce(pg.codigo_pagamento, pg.id::text),
              'description', pg.descricao_prestacao,
              'dueDate', coalesce(to_char(pg.data_vencimento, 'YYYY-MM-DD'), ''),
              'paidDate', coalesce(to_char(pg.data_pagamento, 'YYYY-MM-DD'), ''),
              'amount', coalesce(pg.valor, 0),
              'method', coalesce(pg.metodo_pagamento, 'Transferência Bancária'),
              'status', case when lower(pg.estado) = 'pago' then 'pago' else 'em_aberto' end,
              'invoiceRef', coalesce(pg.referencia_fatura, '')
            ) order by pg.data_vencimento asc, pg.criado_em asc
          )
          from operacional.pagamentos_obras pg
          where pg.obra_id = o.id
        ), '[]'::jsonb)
      ) order by o.criado_em desc
    ), '[]'::jsonb)
    into v_projects
    from operacional.obras o;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', fo.codigo_fatura,
        'dbId', fo.id,
        'projectId', o.codigo_obra,
        'invoiceNumber', fo.numero_fatura,
        'supplier', fo.fornecedor,
        'supplierNif', coalesce(fo.fornecedor_nif, ''),
        'category', fo.categoria,
        'invoiceDate', coalesce(to_char(fo.data_fatura, 'YYYY-MM-DD'), ''),
        'amount', coalesce(fo.valor, 0),
        'notes', coalesce(fo.observacoes, ''),
        'fileName', coalesce(fo.nome_ficheiro, ''),
        'fileType', coalesce(fo.tipo_mime, ''),
        'fileSize', coalesce(fo.tamanho_bytes, 0),
        'hasFile', (fo.caminho_storage is not null and fo.caminho_storage <> ''),
        'createdAt', to_char(fo.criado_em, 'YYYY-MM-DD')
      ) order by fo.data_fatura desc, fo.criado_em desc
    ), '[]'::jsonb)
    into v_project_invoices
    from operacional.faturas_obras fo
    join operacional.obras o on o.id = fo.obra_id;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', co.codigo_contrato,
        'dbId', co.id,
        'projectId', o.codigo_obra,
        'title', co.titulo,
        'contractNumber', coalesce(co.numero_contrato, ''),
        'contractDate', coalesce(to_char(co.data_contrato, 'YYYY-MM-DD'), ''),
        'notes', coalesce(co.observacoes, ''),
        'fileName', coalesce(co.nome_ficheiro, ''),
        'fileType', coalesce(co.tipo_mime, ''),
        'fileSize', coalesce(co.tamanho_bytes, 0),
        'hasFile', (co.caminho_storage is not null and co.caminho_storage <> ''),
        'createdAt', to_char(co.criado_em, 'YYYY-MM-DD')
      ) order by co.data_contrato desc, co.criado_em desc
    ), '[]'::jsonb)
    into v_project_contracts
    from operacional.contratos_obras co
    join operacional.obras o on o.id = co.obra_id;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', rt.codigo_tecnico,
        'dbId', rt.id,
        'code', rt.codigo_tecnico,
        'name', rt.nome_completo,
        'professionalTitle', rt.titulo_profissional,
        'entityOrder', coalesce(rt.ordem_entidade, ''),
        'licenseNumber', coalesce(rt.numero_cedula, ''),
        'nif', coalesce(rt.nif, ''),
        'cc', coalesce(rt.cc, ''),
        'phone', coalesce(rt.telemovel, ''),
        'email', coalesce(rt.email, ''),
        'specialties', coalesce(rt.especialidades, '[]'::jsonb),
        'status', case when lower(rt.estado) = 'inativo' then 'inativo' else 'ativo' end,
        'notes', coalesce(rt.observacoes, ''),
        'createdAt', to_char(rt.criado_em, 'YYYY-MM-DD')
      ) order by rt.criado_em desc
    ), '[]'::jsonb)
    into v_technical_managers
    from operacional.responsaveis_tecnicos rt;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', rc.codigo_certificado,
        'dbId', rc.id,
        'managerId', rt.codigo_tecnico,
        'certificateType', rc.tipo_certificado,
        'category', rc.categoria,
        'certificateNumber', coalesce(rc.numero_certificado, ''),
        'issuer', coalesce(rc.entidade_emissora, ''),
        'issueDate', coalesce(to_char(rc.data_emissao, 'YYYY-MM-DD'), ''),
        'expiryDate', coalesce(to_char(rc.data_validade, 'YYYY-MM-DD'), ''),
        'notes', coalesce(rc.observacoes, ''),
        'fileName', coalesce(rc.nome_ficheiro, ''),
        'fileType', coalesce(rc.tipo_mime, ''),
        'fileSize', coalesce(rc.tamanho_bytes, 0),
        'hasFile', (rc.caminho_storage is not null and rc.caminho_storage <> ''),
        'createdAt', to_char(rc.criado_em, 'YYYY-MM-DD')
      ) order by rc.criado_em desc
    ), '[]'::jsonb)
    into v_technical_certificates
    from operacional.responsaveis_certificados rc
    join operacional.responsaveis_tecnicos rt on rt.id = rc.tecnico_id;
  end if;

  if p_include_payslips or p_include_projects then
    select
      coalesce(saldo_inicial, 0),
      coalesce(nota_saldo, ''),
      jsonb_build_object(
        'enabled', coalesce(alerta_ativo, true),
        'minBalance', coalesce(alerta_saldo_minimo, 5000),
        'frequency', coalesce(nullif(alerta_frequencia, ''), 'ao_entrar')
      )
    into v_cash_opening, v_cash_note, v_cash_alert
    from operacional.caixa_config
    where id = 'principal'
    limit 1;

    select coalesce(jsonb_agg(
      jsonb_build_object(
        'id', cm.codigo_movimento,
        'dbId', cm.id,
        'type', cm.tipo,
        'category', cm.categoria,
        'originType', cm.origem_tipo,
        'originCode', coalesce(cm.origem_codigo, ''),
        'date', to_char(cm.data_movimento, 'YYYY-MM-DD'),
        'month', cm.periodo,
        'description', cm.descricao,
        'amount', coalesce(cm.valor, 0),
        'taxMode', coalesce(cm.regime_fiscal, 'geral'),
        'projectId', coalesce(cm.obra_codigo, ''),
        'employeeId', coalesce(cm.funcionario_codigo, ''),
        'notes', coalesce(cm.observacoes, '')
      ) order by cm.data_movimento desc, cm.criado_em desc
    ), '[]'::jsonb)
    into v_cash_movements
    from operacional.caixa_movimentos cm;
  end if;

  return jsonb_build_object(
    'employees', v_employees,
    'attendance', v_attendance,
    'employeeAdvances', v_advances,
    'employeeContracts', v_employee_contracts,
    'employeeMedicalExams', v_employee_medical_exams,
    'payslips', v_payslips,
    'attachedReceipts', v_attachments,
    'projects', v_projects,
    'projectInvoices', v_project_invoices,
    'projectContracts', v_project_contracts,
    'technicalManagers', v_technical_managers,
    'technicalCertificates', v_technical_certificates,
    'cashMovements', v_cash_movements,
    'cashOpeningBalance', coalesce(v_cash_opening, 0),
    'cashOpeningNote', coalesce(v_cash_note, ''),
    'cashAlertConfig', coalesce(v_cash_alert, jsonb_build_object('enabled', true, 'minBalance', 5000, 'frequency', 'ao_entrar'))
  );
end;
$$;

revoke all on function public.spark_erp_upsert_employee_medical_exam(jsonb, uuid) from public, anon, authenticated;
revoke all on function public.spark_erp_get_employee_medical_exam_file(text) from public, anon, authenticated;
revoke all on function public.spark_erp_delete_employee_medical_exam(text) from public, anon, authenticated;
revoke all on function public.spark_erp_set_cash_alert_config(boolean, numeric, text, uuid) from public, anon, authenticated;
revoke all on function public.spark_erp_snapshot(boolean, boolean, boolean) from public, anon, authenticated;

grant execute on function public.spark_erp_upsert_employee_medical_exam(jsonb, uuid) to service_role;
grant execute on function public.spark_erp_get_employee_medical_exam_file(text) to service_role;
grant execute on function public.spark_erp_delete_employee_medical_exam(text) to service_role;
grant execute on function public.spark_erp_set_cash_alert_config(boolean, numeric, text, uuid) to service_role;
grant execute on function public.spark_erp_snapshot(boolean, boolean, boolean) to service_role;
