const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { onRequest } = require('firebase-functions/v2/https');
const { defineSecret } = require('firebase-functions/params');
const { createClient } = require('@supabase/supabase-js');
const {
  UUID_RE,
  isStrongPassword,
  cleanText,
  sanitizeCode,
  sanitizeSearchToken,
  isValidYearMonth,
  isValidISODate,
  normalizeFiniteMoney,
  processAndUploadStorageFile,
  sendStorageFileDownload,
  redactEmployeeRecord,
  applyEmployeeSalaryRules,
} = require('./security-helpers');

const supabaseUrlSecret = defineSecret('SUPABASE_URL');
const supabaseAnonKeySecret = defineSecret('SUPABASE_ANON_KEY');
const supabaseServiceRoleSecret = defineSecret('SUPABASE_SERVICE_ROLE_KEY');

const IS_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';
const CANONICAL_PROD_ORIGIN = 'https://sparksmirk.pt';

const ALLOWED_ORIGINS = new Set([
  'https://sparksmirk.pt',
  'https://www.sparksmirk.pt',
  'https://spark-smirk.web.app',
  'https://spark-smirk.firebaseapp.com',
  ...(IS_EMULATOR
    ? ['http://localhost:3000', 'http://localhost:4173', 'http://localhost:5000']
    : []),
]);

const VALID_ROLES = new Set(['administrador', 'rh', 'operacional', 'operador']);

const loginAttemptTracker = new Map();
const revokedUserSessionsAfterMs = new Map();
const lastUserActivityMs = new Map();
const SESSION_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 10 min inatividade + 2 min aviso + 3 min margem

function pruneBoundedMap(map, maxSize = 2000) {
  if (map.size <= maxSize) return;
  const excess = map.size - maxSize;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= excess) break;
  }
}

function getJwtIssuedAtMs(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number(payload?.iat) ? Number(payload.iat) * 1000 : 0;
  } catch {
    return 0;
  }
}

function checkLoginThrottle(ipHash, identifier) {
  const now = Date.now();
  const keys = [`pair:${ipHash}:${identifier}`, `ip:${ipHash}`];
  for (const key of keys) {
    const rec = loginAttemptTracker.get(key);
    if (rec && rec.lockedUntil > now) {
      return Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000));
    }
  }
  return 0;
}

function recordLoginFailure(ipHash, identifier) {
  const now = Date.now();
  pruneBoundedMap(loginAttemptTracker);
  const specs = [
    { key: `pair:${ipHash}:${identifier}`, windowMs: 2 * 60 * 1000, limit: 5, lockMs: 60 * 1000 },
    { key: `ip:${ipHash}`, windowMs: 5 * 60 * 1000, limit: 20, lockMs: 2 * 60 * 1000 },
  ];
  for (const spec of specs) {
    const cur = loginAttemptTracker.get(spec.key);
    const activeWindow = cur && now - cur.firstAt < spec.windowMs;
    const count = activeWindow ? cur.count + 1 : 1;
    const firstAt = activeWindow ? cur.firstAt : now;
    const lockedUntil = count >= spec.limit ? now + spec.lockMs : 0;
    loginAttemptTracker.set(spec.key, { count, firstAt, lockedUntil });
  }
}

function clearLoginThrottle(ipHash, identifier) {
  loginAttemptTracker.delete(`pair:${ipHash}:${identifier}`);
}

function applySecurityHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
  }
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
}

function isOriginAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // Same-origin or server-to-server requests without Origin header
  return ALLOWED_ORIGINS.has(origin);
}

function isRecoveryOnlyToken(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length < 2) return false;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!Array.isArray(payload?.amr) || payload.amr.length === 0) return false;
    const methods = payload.amr
      .map((entry) => (typeof entry === 'string' ? entry : entry?.method || ''))
      .filter(Boolean);
    return methods.length > 0 && !methods.includes('password');
  } catch {
    return false;
  }
}

function getSafeRequestOrigin(req) {
  if (!IS_EMULATOR) {
    const origin = (req.headers.origin || '').trim();
    if (
      origin &&
      (origin === 'https://sparksmirk.pt' || origin === 'https://www.sparksmirk.pt')
    ) {
      return origin;
    }
    return CANONICAL_PROD_ORIGIN;
  }
  const origin = (req.headers.origin || '').trim();
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    return origin;
  }
  return CANONICAL_PROD_ORIGIN;
}

function getClientIpHash(req) {
  const rawIp = String(req.ip || '').trim() || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
  if (!rawIp) return '';
  return crypto.createHash('sha256').update(rawIp).digest('hex').slice(0, 32);
}

function escapeEmailHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isOnConflictConstraintError(err) {
  const code = String(err?.code || '').trim();
  const raw = String(err?.message || '');
  return (
    code === '42P10' ||
    /no unique or exclusion constraint matching the on conflict specification/i.test(raw)
  );
}

function formatUserSafeError(err, fallbackMessage, contextTag = 'API_DB_ERROR') {
  const code = String(err?.code || '').trim();
  const raw = String(err?.message || '').trim();

  console.error(`[${contextTag}]`, {
    code: code || undefined,
    message: raw || undefined,
    details: err?.details || undefined,
    hint: err?.hint || undefined,
  });

  if (!raw) {
    return fallbackMessage;
  }

  // Bloqueia terminologia técnica SQL/PostgreSQL/PostgREST antes de avaliar mensagens
  const hasTechnicalSqlTerms =
    /\b(on conflict|exclusion constraint|unique constraint|foreign key|check constraint|violates|relation|column|schema|syntax error|pgrst|postgres|postgresql|supabase|rpc|tuple|null value in column)\b/i.test(
      raw
    );

  if (code === '23505' || /duplicate key|already exists|unique/i.test(raw)) {
    if (/nif/i.test(raw)) return 'Já existe um registo com este NIF na base de dados.';
    if (/email/i.test(raw)) return 'Este endereço de email já se encontra registado no sistema.';
    if (/username/i.test(raw)) return 'Este nome de utilizador já está em utilização.';
    if (/codigo_interno/i.test(raw)) return 'Já existe um registo com este código interno.';
    return 'Já existe um registo equivalente guardado na base de dados.';
  }

  if (code === '23503' || /foreign key/i.test(raw)) {
    return 'O registo associado não foi encontrado ou possui dependências ativas.';
  }

  if (code === '22P02' || /invalid input syntax/i.test(raw)) {
    return 'Um dos dados enviados apresenta formato inválido. Verifique datas, números ou valores.';
  }

  if (code === '23514' || /check constraint/i.test(raw)) {
    return 'Um dos valores fornecidos encontra-se fora das regras permitidas pelo sistema.';
  }

  if (isOnConflictConstraintError(err)) {
    return 'Não foi possível guardar por uma inconsistência técnica temporária na base de dados. Tente novamente.';
  }

  if (/already been registered|already exists/i.test(raw)) {
    return 'Já existe uma conta registada com este endereço de email.';
  }

  if (/password.*weak|at least \d+ characters/i.test(raw)) {
    return 'A palavra-passe não cumpre os requisitos mínimos de segurança.';
  }

  if (
    !hasTechnicalSqlTerms &&
    /^(Funcionário|Obra|Responsável técnico|Este endereço|Indique|Preencha|O NIF|A senha|A palavra-passe|Sem permissão|Apenas ficheiros|Não foi possível|Não pode|Já existe)/i.test(
      raw
    )
  ) {
    return raw.slice(0, 220);
  }

  return fallbackMessage;
}

async function resolveRhEmployeeUuid(supabaseAdmin, empCode) {
  const clean = String(empCode || '').trim();
  if (!clean) return null;

  const { data: byCode } = await supabaseAdmin
    .schema('rh')
    .from('funcionarios')
    .select('id')
    .eq('codigo_interno', clean)
    .limit(1)
    .maybeSingle();
  if (byCode?.id) return byCode.id;

  if (UUID_RE.test(clean)) {
    const { data: byId } = await supabaseAdmin
      .schema('rh')
      .from('funcionarios')
      .select('id')
      .eq('id', clean)
      .limit(1)
      .maybeSingle();
    if (byId?.id) return byId.id;
  }

  return null;
}

async function resolveRhPayslipUuid(supabaseAdmin, payCode) {
  const clean = String(payCode || '').trim();
  if (!clean) return null;

  const { data: byCode } = await supabaseAdmin
    .schema('rh')
    .from('recibos_vencimento')
    .select('id')
    .eq('codigo_recibo', clean)
    .limit(1)
    .maybeSingle();
  if (byCode?.id) return byCode.id;

  if (UUID_RE.test(clean)) {
    const { data: byId } = await supabaseAdmin
      .schema('rh')
      .from('recibos_vencimento')
      .select('id')
      .eq('id', clean)
      .limit(1)
      .maybeSingle();
    if (byId?.id) return byId.id;
  }

  return null;
}

async function addAttachmentFallback(supabaseAdmin, payload, actorId) {
  const code = String(payload?.id || `ATT-${Date.now()}`).trim();
  const empUuid = await resolveRhEmployeeUuid(supabaseAdmin, payload?.employeeId);
  if (!empUuid) {
    return { error: { message: 'Funcionário associado ao recibo não encontrado.' } };
  }

  const payslipCode = payload?.payslipId ? String(payload.payslipId).trim() : null;
  const recUuid = payslipCode ? await resolveRhPayslipUuid(supabaseAdmin, payslipCode) : null;

  const monthStr = String(payload?.month || new Date().toISOString().slice(0, 7));
  const [anoRaw, mesRaw] = monthStr.split('-');
  const ano = Number(anoRaw) || new Date().getFullYear();
  const mes = Math.min(12, Math.max(1, Number(mesRaw) || new Date().getMonth() + 1));
  const fileSize = Number(payload?.fileSize) || 0;
  const fileName = String(payload?.fileName || 'recibo.pdf');
  const fileType = String(payload?.fileType || 'application/pdf');
  const storagePath = String(payload?.storagePath || '');
  const sizeLabel = `${Math.round(fileSize / 1024)} KB`;

  const rhTable = supabaseAdmin.schema('rh').from('recibos_anexados');
  const { data: existing } = await rhTable
    .select('id, codigo_anexo')
    .eq('codigo_anexo', code)
    .limit(1)
    .maybeSingle();

  if (existing?.id) {
    const { data: updated, error: updErr } = await rhTable
      .update({
        funcionario_id: empUuid,
        recibo_id: recUuid,
        codigo_recibo_ref: payslipCode,
        ano,
        mes,
        nome_ficheiro: fileName,
        tamanho_legivel: sizeLabel,
        tamanho_bytes: fileSize,
        tipo_mime: fileType,
        caminho_storage: storagePath,
      })
      .eq('id', existing.id)
      .select('id, codigo_anexo, caminho_storage')
      .single();
    if (updErr) return { error: updErr };
    return {
      data: {
        id: updated?.codigo_anexo || updated?.id || code,
        storagePath: updated?.caminho_storage || storagePath,
      },
    };
  }

  const { data: inserted, error: insErr } = await rhTable
    .insert({
      codigo_anexo: code,
      funcionario_id: empUuid,
      recibo_id: recUuid,
      codigo_recibo_ref: payslipCode,
      ano,
      mes,
      nome_ficheiro: fileName,
      tamanho_legivel: sizeLabel,
      tamanho_bytes: fileSize,
      tipo_mime: fileType,
      caminho_storage: storagePath,
      anexado_por: actorId || null,
    })
    .select('id, codigo_anexo, caminho_storage')
    .single();
  if (insErr) return { error: insErr };

  return {
    data: {
      id: inserted?.codigo_anexo || inserted?.id || code,
      storagePath: inserted?.caminho_storage || storagePath,
    },
  };
}

async function upsertPayslipFallback(supabaseAdmin, payload, actorId) {
  const code = String(payload?.id || `REC-${Date.now()}`).trim();
  const empUuid = await resolveRhEmployeeUuid(supabaseAdmin, payload?.employeeId);
  if (!empUuid) {
    return { error: { message: 'Funcionário associado ao recibo não encontrado.' } };
  }

  const monthStr = String(payload?.month || new Date().toISOString().slice(0, 7));
  const [anoRaw, mesRaw] = monthStr.split('-');
  const ano = Number(anoRaw) || new Date().getFullYear();
  const mes = Math.min(12, Math.max(1, Number(mesRaw) || new Date().getMonth() + 1));
  const baseSalary = Number(payload?.baseSalary) || 0;
  const mealAllowance = Number(payload?.mealAllowanceTotal) || 0;
  const twelfthVac = Math.max(0, Number(payload?.twelfthVacation) || 0);
  const twelfthXmas = Math.max(0, Number(payload?.twelfthChristmas) || 0);
  const satCount = Math.max(0, Math.round(Number(payload?.saturdayCount) || 0));
  const satReceipt = Math.max(0, Number(payload?.saturdayReceiptTotal) || 0);
  const satOff = Math.max(0, Number(payload?.saturdayOffTotal) || 0);
  const overtimeBonus = Number(payload?.overtimeBonus) || 0;
  const ssVal = Number(payload?.socialSecurity) || 0;
  const irsVal = Number(payload?.irsRetention) || 0;
  const otherDed = Number(payload?.otherDeductions) || 0;
  const offPayrollVal = Math.max(0, Number(payload?.offPayroll) || 0);
  const netVal = Number(payload?.netSalary) || 0;
  const statusVal = String(payload?.status || 'pendente').toLowerCase() === 'pago' ? 'Pago' : 'Emitido';
  const payDate = payload?.paymentDate ? String(payload.paymentDate).trim() || null : null;
  const notes = payload?.notes ? String(payload.notes).trim() || null : null;

  const rhTable = supabaseAdmin.schema('rh').from('recibos_vencimento');
  const existingId = await resolveRhPayslipUuid(supabaseAdmin, code);

  const rowValues = {
    codigo_recibo: code,
    funcionario_id: empUuid,
    ano,
    mes,
    salario_base: baseSalary,
    subsidio_alimentacao: mealAllowance,
    duodecimo_ferias: twelfthVac,
    duodecimo_natal: twelfthXmas,
    sabados_trabalhados: satCount,
    sabados_valor_recibo: satReceipt,
    sabados_valor_por_fora: satOff,
    horas_extra_valor: overtimeBonus,
    ss_valor: ssVal,
    irs_valor: irsVal,
    outras_deducoes: otherDed,
    pagamento_por_fora: offPayrollVal,
    total_bruto: baseSalary + satReceipt + mealAllowance + twelfthVac + twelfthXmas + overtimeBonus,
    total_liquido: netVal,
    estado_pagamento: statusVal,
    data_pagamento: payDate,
    notas: notes,
  };

  if (existingId) {
    let { data: updated, error: updErr } = await rhTable
      .update(rowValues)
      .eq('id', existingId)
      .select('id, codigo_recibo')
      .single();
    if (updErr && updErr.code === 'PGRST204') {
      const legacyValues = { ...rowValues };
      delete legacyValues.pagamento_por_fora;
      delete legacyValues.duodecimo_ferias;
      delete legacyValues.duodecimo_natal;
      delete legacyValues.sabados_trabalhados;
      delete legacyValues.sabados_valor_recibo;
      delete legacyValues.sabados_valor_por_fora;
      ({ data: updated, error: updErr } = await rhTable
        .update(legacyValues)
        .eq('id', existingId)
        .select('id, codigo_recibo')
        .single());
    }
    if (updErr) return { error: updErr };
    return { data: { id: updated?.codigo_recibo || code, dbId: updated?.id || existingId } };
  }

  let { data: inserted, error: insErr } = await rhTable
    .insert({ ...rowValues, emitido_por: actorId || null })
    .select('id, codigo_recibo')
    .single();
  if (insErr && insErr.code === 'PGRST204') {
    const legacyValues = { ...rowValues, emitido_por: actorId || null };
    delete legacyValues.pagamento_por_fora;
    delete legacyValues.duodecimo_ferias;
    delete legacyValues.duodecimo_natal;
    delete legacyValues.sabados_trabalhados;
    delete legacyValues.sabados_valor_recibo;
    delete legacyValues.sabados_valor_por_fora;
    ({ data: inserted, error: insErr } = await rhTable
      .insert(legacyValues)
      .select('id, codigo_recibo')
      .single());
  }
  if (insErr) return { error: insErr };
  return { data: { id: inserted?.codigo_recibo || code, dbId: inserted?.id } };
}

function mapCandidateDbRow(c) {
  if (!c || typeof c !== 'object') return null;
  return {
    id: c.codigo_candidatura || c.id,
    dbId: c.id,
    fullName: c.nome_completo || '',
    email: c.email || '',
    phone: c.telefone || '',
    district: c.distrito || 'Porto',
    specialty: c.area_especialidade || '',
    experience: c.experiencia || '',
    availability: c.disponibilidade || 'Imediata',
    drivingLicense: c.carta_conducao || 'Não indicada',
    certifications: c.certificacoes || '',
    message: c.mensagem || '',
    cvFileName: c.cv_nome_ficheiro || '',
    cvFileType: c.cv_tipo_mime || '',
    cvFileSize: Number(c.cv_tamanho_bytes) || 0,
    cvStoragePath: c.cv_caminho_storage || '',
    status: c.estado || 'Nova',
    internalNotes: c.notas_internas || '',
    createdAt: c.criado_em ? String(c.criado_em).slice(0, 10) : '',
  };
}

async function loadCandidatesList(supabaseAdmin) {
  try {
    const { data, error } = await supabaseAdmin.rpc('spark_erp_list_candidates');
    if (!error && Array.isArray(data)) {
      return data;
    }
  } catch {
    // Fallback direto abaixo
  }
  try {
    const { data, error } = await supabaseAdmin
      .schema('rh')
      .from('candidaturas')
      .select('*')
      .order('criado_em', { ascending: false });
    if (!error && Array.isArray(data)) {
      return data.map(mapCandidateDbRow).filter(Boolean);
    }
  } catch {
    // Tabela ainda não criada
  }
  return [];
}

function formatLisbonTimestamp(date = new Date()) {
  try {
    return new Intl.DateTimeFormat('pt-PT', {
      timeZone: 'Europe/Lisbon',
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function buildSparkRecoveryEmailContent({
  nomeCompleto,
  cargo,
  departamento,
  email,
  actionUrl,
  originUrl,
}) {
  const safeName = escapeEmailHtml(nomeCompleto || 'Colaborador(a)');
  const safeRole = escapeEmailHtml([cargo, departamento].filter(Boolean).join(' · ') || 'Utilizador Interno');
  const safeEmail = escapeEmailHtml(email);
  const safeActionUrl = escapeEmailHtml(actionUrl);
  const safePortalHost = escapeEmailHtml(originUrl.replace(/^https?:\/\//i, ''));
  const safeWhen = escapeEmailHtml(formatLisbonTimestamp());

  const subject = 'Spark & Smirk — Redefinição Segura de Palavra-passe';

  const text = [
    'SPARK & SMIRK, LDA. — SISTEMA DE GESTÃO INTERNO',
    '',
    `Olá, ${nomeCompleto || 'Colaborador(a)'}.`,
    '',
    `Recebemos um pedido para redefinir a palavra-passe da sua conta corporativa (${email}) em ${originUrl}.`,
    `Data/hora do pedido (Lisboa): ${formatLisbonTimestamp()}`,
    '',
    'Para definir uma nova palavra-passe (ligação válida por 60 minutos), aceda ao link abaixo:',
    actionUrl,
    '',
    'Se não solicitou esta alteração, ignore este email em segurança. A sua palavra-passe atual permanece ativa.',
    '',
    'Spark & Smirk, Lda. · Engenharia, Construção Civil & Jardinagem · Portugal',
  ].join('\n');

  const html = `<!DOCTYPE html>
<html lang="pt-PT">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeEmailHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#0c1829;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#111827;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">
    Pedido personalizado de redefinição de palavra-passe para ${safeEmail} — Spark &amp; Smirk, Lda.
  </div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:linear-gradient(180deg,#0c1829 0%,#10233d 100%);padding:36px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#ffffff;border-radius:18px;overflow:hidden;box-shadow:0 24px 60px rgba(0,0,0,0.38);">
          <tr>
            <td style="background:linear-gradient(135deg,#0c1829 0%,#162b47 65%,#0c1829 100%);padding:30px 36px;border-bottom:4px solid #e8650a;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td valign="middle">
                    <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                      <tr>
                        <td style="padding-right:12px;" valign="middle">
                          <img src="https://sparksmirk.pt/logotipo.jpeg" alt="Spark &amp; Smirk, Lda." width="44" height="44" style="display:block;border-radius:10px;border:1px solid rgba(255,255,255,0.22);object-fit:cover;">
                        </td>
                        <td valign="middle">
                          <div style="font-size:19px;font-weight:900;letter-spacing:0.02em;color:#ffffff;line-height:1.1;">
                            SPARK<span style="color:#e8650a;">&amp;</span>SMIRK
                          </div>
                          <div style="font-size:11px;font-weight:700;letter-spacing:0.14em;text-transform:uppercase;color:#ff8534;margin-top:4px;">
                            Sistema de Gestão Interno
                          </div>
                        </td>
                      </tr>
                    </table>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;padding:6px 12px;border-radius:999px;background-color:rgba(232,101,10,0.18);border:1px solid rgba(255,133,52,0.45);color:#ffb07a;font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;">
                      Acesso Seguro
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:34px 36px 28px 36px;">
              <h1 style="margin:0 0 12px 0;font-size:22px;font-weight:800;color:#0c1829;line-height:1.25;">
                Olá, ${safeName}
              </h1>
              <p style="margin:0 0 16px 0;font-size:13px;font-weight:600;color:#e8650a;text-transform:uppercase;letter-spacing:0.06em;">
                ${safeRole}
              </p>
              <p style="margin:0 0 22px 0;font-size:15px;line-height:1.65;color:#374151;">
                Recebemos um pedido de redefinição de palavra-passe para a sua conta corporativa <strong style="color:#0c1829;">${safeEmail}</strong> no portal de gestão da <strong>Spark &amp; Smirk, Lda.</strong>
              </p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f8fafc;border:1px solid #e2e8f0;border-left:4px solid #e8650a;border-radius:10px;margin-bottom:26px;">
                <tr>
                  <td style="padding:16px 18px;font-size:13.5px;line-height:1.65;color:#334155;">
                    <div style="font-weight:700;color:#0c1829;margin-bottom:6px;">Registo de Segurança do Pedido:</div>
                    <div>• Portal solicitante: <strong>${safePortalHost}</strong></div>
                    <div>• Data e hora (Lisboa): <strong>${safeWhen}</strong></div>
                    <div>• Validade: utilização única durante <strong>60 minutos</strong></div>
                  </td>
                </tr>
              </table>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:24px;">
                <tr>
                  <td align="center">
                    <a href="${safeActionUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:15px 32px;background:linear-gradient(135deg,#e8650a 0%,#c24e00 100%);background-color:#e8650a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;border-radius:11px;box-shadow:0 10px 24px rgba(232,101,10,0.32);">
                      Definir Nova Palavra-passe
                    </a>
                  </td>
                </tr>
              </table>
              <p style="margin:0 0 8px 0;font-size:12.5px;line-height:1.6;color:#64748b;">
                Se o botão não funcionar, copie e cole este endereço no seu navegador:
              </p>
              <p style="margin:0 0 22px 0;padding:12px 14px;background-color:#f1f5f9;border-radius:8px;word-break:break-all;font-size:12px;color:#0f172a;font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;">
                ${safeActionUrl}
              </p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#fff7ed;border:1px solid #fed7aa;border-radius:10px;">
                <tr>
                  <td style="padding:14px 16px;font-size:12.5px;line-height:1.55;color:#9a3412;">
                    <strong>Não foi você que solicitou?</strong> Ignore esta mensagem em segurança. A sua palavra-passe atual continua protegida e não será alterada.
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="background-color:#f8fafc;border-top:1px solid #e5e7eb;padding:22px 36px;text-align:center;">
              <div style="font-size:12.5px;font-weight:700;color:#0c1829;margin-bottom:4px;">
                Spark &amp; Smirk, Lda. · Engenharia, Construção Civil &amp; Jardinagem
              </div>
              <div style="font-size:11.5px;color:#64748b;line-height:1.6;">
                Portugal · <a href="https://sparksmirk.pt" style="color:#e8650a;text-decoration:none;font-weight:600;">sparksmirk.pt</a> · Mensagem automática de segurança
              </div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

async function sendTransactionalEmail({
  toEmail,
  subject,
  html,
  text,
  fromAddress = '',
  replyTo = '',
  attachments = [],
}) {
  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const safeAttachments = Array.isArray(attachments)
    ? attachments.filter((att) => att && att.filename && Buffer.isBuffer(att.content))
    : [];

  if (resendApiKey) {
    const effectiveFrom = (
      fromAddress ||
      process.env.SMTP_FROM ||
      'Spark & Smirk <no-reply@sparksmirk.pt>'
    ).trim();
    const payload = {
      from: effectiveFrom,
      to: Array.isArray(toEmail) ? toEmail : [toEmail],
      subject,
      html,
      text,
    };
    if (replyTo) {
      payload.reply_to = replyTo;
    }
    if (safeAttachments.length > 0) {
      payload.attachments = safeAttachments.map((att) => ({
        filename: att.filename,
        content: att.content.toString('base64'),
      }));
    }

    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const errBody = await resp.text().catch(() => '');
      throw new Error(`RESEND_FAILED:${resp.status}:${errBody}`);
    }
    return { sent: true, channel: 'resend_api' };
  }

  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || '').trim();
  const smtpPort = Number(process.env.SMTP_PORT || 587);
  const smtpSecure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || smtpPort === 465;

  if (smtpHost && smtpUser && smtpPass) {
    const defaultSmtpFrom = `Spark & Smirk <${smtpUser}>`;
    const effectiveFrom = (fromAddress || process.env.SMTP_FROM || defaultSmtpFrom).trim();
    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: smtpSecure,
      auth: { user: smtpUser, pass: smtpPass },
    });
    const mailOptions = {
      from: effectiveFrom,
      to: toEmail,
      subject,
      text,
      html,
    };
    if (replyTo) {
      mailOptions.replyTo = replyTo;
    }
    if (safeAttachments.length > 0) {
      mailOptions.attachments = safeAttachments.map((att) => ({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType || 'application/octet-stream',
      }));
    }
    await transporter.sendMail(mailOptions);
    return { sent: true, channel: 'smtp_personalizado' };
  }

  return { sent: false, channel: 'none' };
}

async function sendCustomRecoveryEmail({ toEmail, subject, html, text }) {
  const fromAddress = (
    process.env.SMTP_FROM || 'Spark & Smirk Segurança <no-reply@sparksmirk.pt>'
  ).trim();
  return sendTransactionalEmail({ toEmail, subject, html, text, fromAddress });
}

function formatByteSizePt(bytes) {
  const num = Number(bytes) || 0;
  if (num >= 1024 * 1024) {
    return `${(num / (1024 * 1024)).toFixed(2).replace('.', ',')} MB`;
  }
  return `${Math.max(1, Math.round(num / 1024))} KB`;
}

function buildSparkCandidateEmailContent(candidate, { attachmentOmitted = false } = {}) {
  const code = String(candidate.code || '').trim();
  const when = formatLisbonTimestamp();
  const sizeLabel = formatByteSizePt(candidate.cvFileSize);
  const safeCode = escapeEmailHtml(code);
  const safeWhen = escapeEmailHtml(when);
  const safeName = escapeEmailHtml(candidate.fullName);
  const safeEmail = escapeEmailHtml(candidate.email);
  const safePhone = escapeEmailHtml(candidate.phone);
  const safeTelHref = escapeEmailHtml(String(candidate.phone || '').replace(/[^\d+]/g, ''));
  const safeDistrict = escapeEmailHtml(candidate.district || 'Porto');
  const safeSpecialty = escapeEmailHtml(candidate.specialty);
  const safeExperience = escapeEmailHtml(candidate.experience || 'Não indicada');
  const safeAvailability = escapeEmailHtml(candidate.availability || 'Imediata');
  const safeLicense = escapeEmailHtml(candidate.drivingLicense || 'Não indicada');
  const safeCerts = escapeEmailHtml(candidate.certifications || 'Não indicadas');
  const safeMessage = candidate.message
    ? escapeEmailHtml(candidate.message).replace(/\r?\n/g, '<br>')
    : '<span style="color:#64748b;">Sem observações adicionais.</span>';
  const safeCvName = escapeEmailHtml(candidate.cvFileName || 'curriculo.pdf');
  const safeSize = escapeEmailHtml(sizeLabel);

  const subject = `[Candidatura ${code}] ${candidate.fullName} — ${candidate.specialty}`;

  const text = [
    'SPARK & SMIRK, LDA. — NOVA CANDIDATURA DE RECRUTAMENTO',
    '',
    `Referência: ${code}`,
    `Data/Hora (Lisboa): ${when}`,
    '',
    `Nome Completo: ${candidate.fullName}`,
    `Email: ${candidate.email}`,
    `Telemóvel / Telefone: ${candidate.phone}`,
    `Distrito: ${candidate.district || 'Porto'}`,
    `Área / Função: ${candidate.specialty}`,
    `Experiência: ${candidate.experience || 'Não indicada'}`,
    `Disponibilidade: ${candidate.availability || 'Imediata'}`,
    `Carta de Condução: ${candidate.drivingLicense || 'Não indicada'}`,
    `Certificações: ${candidate.certifications || 'Não indicadas'}`,
    '',
    'Mensagem / Apresentação:',
    candidate.message || 'Sem observações adicionais.',
    '',
    `Currículo: ${candidate.cvFileName || 'curriculo.pdf'} (${sizeLabel})`,
    attachmentOmitted
      ? 'Nota: O anexo excedeu o limite do servidor de email; o ficheiro original está disponível no Sistema Interno (/gestao/).'
      : 'O currículo encontra-se anexado a este email e também guardado no Sistema Interno (/gestao/).',
    '',
    `Portal Interno: ${CANONICAL_PROD_ORIGIN}/gestao/`,
  ].join('\n');

  const attachmentNoteHtml = attachmentOmitted
    ? 'O currículo foi guardado no <strong>Sistema Interno (/gestao/)</strong> (o anexo direto não pôde ser enviado neste email devido ao limite do servidor de correio).'
    : `O ficheiro <strong>${safeCvName}</strong> (${safeSize}) segue <strong>anexado neste email</strong> e encontra-se também disponível no <strong>Sistema Interno</strong>.`;

  const html = `<!DOCTYPE html>
<html lang="pt-PT">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeEmailHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="padding:28px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:640px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:14px;overflow:hidden;">
          <tr>
            <td style="background-color:#0c1829;padding:24px 30px;border-bottom:4px solid #e8650a;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.12em;text-transform:uppercase;color:#ff8534;margin-bottom:6px;">
                Recrutamento · Nova Candidatura
              </div>
              <div style="font-size:20px;font-weight:800;color:#ffffff;line-height:1.25;">
                ${safeName}
              </div>
              <div style="font-size:13.5px;color:#cbd5e1;margin-top:4px;">
                ${safeSpecialty} · Ref.: <strong style="color:#ffffff;">${safeCode}</strong>
              </div>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 30px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;font-size:14px;line-height:1.55;">
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;width:36%;">Data / Hora (Lisboa)</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;font-weight:600;">${safeWhen}</td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Email</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;"><a href="mailto:${safeEmail}" style="color:#c24e00;font-weight:600;text-decoration:none;">${safeEmail}</a></td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Telemóvel / Telefone</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;"><a href="tel:${safeTelHref}" style="color:#0f172a;font-weight:600;text-decoration:none;">${safePhone}</a></td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Distrito</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;">${safeDistrict}</td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Experiência</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;">${safeExperience}</td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Disponibilidade</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;">${safeAvailability}</td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Carta de Condução</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;">${safeLicense}</td>
                </tr>
                <tr>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#64748b;">Certificações</td>
                  <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;color:#0f172a;">${safeCerts}</td>
                </tr>
              </table>

              <div style="margin-top:20px;padding:14px 16px;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;">
                <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#475569;margin-bottom:6px;">
                  Mensagem / Apresentação
                </div>
                <div style="font-size:14px;line-height:1.6;color:#1e293b;">
                  ${safeMessage}
                </div>
              </div>

              <div style="margin-top:16px;padding:14px 16px;background-color:#fff7ed;border:1px solid #fed7aa;border-radius:8px;font-size:13.5px;line-height:1.55;color:#7c2d12;">
                ${attachmentNoteHtml}
              </div>

              <div style="margin-top:22px;text-align:center;">
                <a href="${CANONICAL_PROD_ORIGIN}/gestao/" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 24px;background-color:#e8650a;color:#ffffff;text-decoration:none;font-size:13.5px;font-weight:700;border-radius:8px;">
                  Gerir Candidatura no Portal Interno
                </a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="background-color:#f8fafc;border-top:1px solid #e2e8f0;padding:16px 30px;text-align:center;font-size:12px;color:#64748b;">
              Spark &amp; Smirk, Lda. · Pode responder diretamente a este email para contactar ${safeName}.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, html, text };
}

async function dispatchCandidateNotificationEmail({ candidate, cvAttachment = null }) {
  const targetCareersEmail =
    cleanText(process.env.CAREERS_NOTIFY_EMAIL || 'candidaturas@sparksmirk.pt', 160).toLowerCase() ||
    'candidaturas@sparksmirk.pt';
  const fromAddress = (process.env.CAREERS_SMTP_FROM || process.env.SMTP_FROM || '').trim();
  const attachments =
    cvAttachment && Buffer.isBuffer(cvAttachment.content) ? [cvAttachment] : [];

  try {
    const mail = buildSparkCandidateEmailContent(candidate, { attachmentOmitted: false });
    const res = await sendTransactionalEmail({
      toEmail: targetCareersEmail,
      replyTo: candidate.email,
      subject: mail.subject,
      html: mail.html,
      text: mail.text,
      fromAddress,
      attachments,
    });
    if (res.sent) {
      console.info('[CAREERS_EMAIL_SENT]', {
        code: candidate.code,
        channel: res.channel,
        to: targetCareersEmail,
        withAttachment: attachments.length > 0,
      });
    } else {
      console.warn('[CAREERS_EMAIL_SKIPPED_NO_TRANSPORT]', {
        code: candidate.code,
        to: targetCareersEmail,
      });
    }
    return res;
  } catch (err) {
    if (attachments.length > 0) {
      console.warn('[CAREERS_EMAIL_RETRY_NO_ATTACHMENT]', {
        code: candidate.code,
        reason: err?.message || err,
      });
      const fallbackMail = buildSparkCandidateEmailContent(candidate, {
        attachmentOmitted: true,
      });
      const retryRes = await sendTransactionalEmail({
        toEmail: targetCareersEmail,
        replyTo: candidate.email,
        subject: fallbackMail.subject,
        html: fallbackMail.html,
        text: fallbackMail.text,
        fromAddress,
        attachments: [],
      });
      if (retryRes.sent) {
        console.info('[CAREERS_EMAIL_SENT_NO_ATTACHMENT]', {
          code: candidate.code,
          channel: retryRes.channel,
          to: targetCareersEmail,
        });
      }
      return retryRes;
    }
    throw err;
  }
}

function defaultPermissionsForRole(role = 'operador') {
  if (role === 'administrador') {
    return {
      dashboard: { ver: true, valores: true },
      rh_funcionarios: {
        ver: true,
        criar: true,
        editar: true,
        excluir: true,
        assiduidade: true,
        exames_medicos: true,
        ordenados: true,
        pagamentos: true,
      },
      rh_recibos: { ver: true, emitir: true, anexar: true, excluir: true },
      op_obras: {
        ver: true,
        criar: true,
        editar: true,
        excluir: true,
        valores: true,
        orcamentos: true,
        pagamentos: true,
        faturas: true,
        responsaveis: true,
      },
      admin_utilizadores: { ver: true, criar: true, editar: true, excluir: true },
    };
  }
  if (role === 'rh') {
    return {
      dashboard: { ver: true, valores: true },
      rh_funcionarios: {
        ver: true,
        criar: true,
        editar: true,
        excluir: false,
        assiduidade: true,
        exames_medicos: true,
        ordenados: true,
        pagamentos: true,
      },
      rh_recibos: { ver: true, emitir: true, anexar: true, excluir: false },
      op_obras: {
        ver: false,
        criar: false,
        editar: false,
        excluir: false,
        valores: false,
        orcamentos: false,
        pagamentos: false,
        faturas: false,
        responsaveis: false,
      },
      admin_utilizadores: { ver: false, criar: false, editar: false, excluir: false },
    };
  }
  if (role === 'operacional') {
    return {
      dashboard: { ver: true, valores: true },
      rh_funcionarios: {
        ver: true,
        criar: false,
        editar: false,
        excluir: false,
        assiduidade: true,
        exames_medicos: false,
        ordenados: false,
        pagamentos: false,
      },
      rh_recibos: { ver: false, emitir: false, anexar: false, excluir: false },
      op_obras: {
        ver: true,
        criar: true,
        editar: true,
        excluir: false,
        valores: true,
        orcamentos: true,
        pagamentos: true,
        faturas: true,
        responsaveis: true,
      },
      admin_utilizadores: { ver: false, criar: false, editar: false, excluir: false },
    };
  }
  return {
    dashboard: { ver: true, valores: false },
    rh_funcionarios: {
      ver: true,
      criar: false,
      editar: false,
      excluir: false,
      assiduidade: false,
      exames_medicos: false,
      ordenados: false,
      pagamentos: false,
    },
    rh_recibos: { ver: false, emitir: false, anexar: false, excluir: false },
    op_obras: {
      ver: true,
      criar: false,
      editar: false,
      excluir: false,
      valores: false,
      orcamentos: false,
      pagamentos: false,
      faturas: false,
      responsaveis: false,
    },
    admin_utilizadores: { ver: false, criar: false, editar: false, excluir: false },
  };
}

function normalizePermissions(rawPerms, role = 'operador') {
  const base = defaultPermissionsForRole(role);
  if (!rawPerms || typeof rawPerms !== 'object') return base;

  const result = {};
  for (const modKey of Object.keys(base)) {
    result[modKey] = {};
    const src = rawPerms[modKey] && typeof rawPerms[modKey] === 'object' ? rawPerms[modKey] : {};
    for (const actKey of Object.keys(base[modKey])) {
      result[modKey][actKey] =
        typeof src[actKey] === 'boolean' ? src[actKey] : base[modKey][actKey];
    }
  }
  return result;
}

function getBearerToken(req) {
  const authHeader = req.headers.authorization || '';
  return authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
}

function hasAdminUserAction(profile, actionKey) {
  if (!profile || profile.ativo === false) return false;
  const adminPerms = profile.permissoes?.admin_utilizadores;
  if (adminPerms && typeof adminPerms[actionKey] === 'boolean') {
    return adminPerms[actionKey] === true;
  }
  return profile.nivel_acesso === 'administrador';
}

function hasModuleAction(profile, moduleKey, actionKey = 'ver') {
  if (!profile || profile.ativo === false) return false;
  return profile.permissoes?.[moduleKey]?.[actionKey] === true;
}

function canAccessRecruitmentCandidates(profile) {
  if (!profile || profile.ativo === false) return false;
  return (
    profile.nivel_acesso === 'administrador' ||
    profile.nivel_acesso === 'rh' ||
    hasModuleAction(profile, 'rh_funcionarios', 'criar') ||
    hasModuleAction(profile, 'rh_funcionarios', 'editar')
  );
}

function redactSnapshotForProfile(rawSnapshot, profile) {
  const snap = rawSnapshot && typeof rawSnapshot === 'object' ? { ...rawSnapshot } : {};
  const canSeeEmpSalary = hasModuleAction(profile, 'rh_funcionarios', 'ordenados');
  const canSeeEmpPayable = hasModuleAction(profile, 'rh_funcionarios', 'pagamentos');
  const canSeeEmpMedical =
    hasModuleAction(profile, 'rh_funcionarios', 'exames_medicos') ||
    profile?.nivel_acesso === 'administrador' ||
    profile?.nivel_acesso === 'rh';
  const canEditEmp = hasModuleAction(profile, 'rh_funcionarios', 'editar');
  const canSeeRecibos = hasModuleAction(profile, 'rh_recibos', 'ver');
  const canSeeOpValues = hasModuleAction(profile, 'op_obras', 'valores');

  if (!canSeeEmpSalary && Array.isArray(snap.employees)) {
    snap.employees = snap.employees.map((emp) => {
      const redacted = redactEmployeeRecord(emp);
      if (!canEditEmp && !canSeeEmpPayable && profile?.nivel_acesso !== 'rh' && profile?.nivel_acesso !== 'administrador') {
        redacted.nif = '';
        redacted.niss = '';
        redacted.cc = '';
        redacted.address = '';
      }
      return redacted;
    });
  }

  if (!canSeeEmpPayable) {
    snap.employeeAdvances = [];
  }

  if (!canSeeEmpSalary && !canSeeEmpPayable && snap.attendance && typeof snap.attendance === 'object') {
    const cleanAttendance = {};
    for (const [empId, datesMap] of Object.entries(snap.attendance)) {
      if (!datesMap || typeof datesMap !== 'object') continue;
      cleanAttendance[empId] = {};
      for (const [iso, rec] of Object.entries(datesMap)) {
        if (!rec || typeof rec !== 'object') continue;
        cleanAttendance[empId][iso] = {
          ...rec,
          saturdayBonus: 0,
          saturdayTaxMode: '',
        };
      }
    }
    snap.attendance = cleanAttendance;
  }

  if (!canSeeEmpMedical) {
    snap.employeeMedicalExams = [];
  }

  if (!canAccessRecruitmentCandidates(profile)) {
    snap.candidates = [];
  }

  if (!canSeeRecibos) {
    snap.payslips = [];
    snap.attachedReceipts = [];
  }

  if (!canSeeOpValues && !hasModuleAction(profile, 'dashboard', 'valores')) {
    if (Array.isArray(snap.projects)) {
      snap.projects = snap.projects.map((proj) => ({
        ...proj,
        manualBudgetCap: 0,
        dailyRatePerWorker: 0,
        budget: { vatRate: 0, contingencyPct: 0, items: [] },
        payments: [],
        _valuesRestricted: true,
      }));
    }
    if (Array.isArray(snap.projectInvoices)) {
      snap.projectInvoices = snap.projectInvoices.map((inv) => ({
        ...inv,
        amount: 0,
        _valuesRestricted: true,
      }));
    }
  }

  if (!canSeeRecibos && !canSeeOpValues && !hasModuleAction(profile, 'dashboard', 'valores')) {
    snap.cashMovements = [];
    snap.cashOpeningBalance = 0;
    snap.cashOpeningNote = '';
    snap.cashAlertConfig = { enabled: false, minBalance: 0, frequency: 'ao_entrar' };
  }

  return snap;
}

async function fetchDbProfile(supabaseAdmin, userId) {
  try {
    const { data, error } = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .select('*')
      .eq('id', userId)
      .maybeSingle();

    if (!error) {
      return { data, dbError: null };
    }
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('spark_get_perfil', { p_user_id: userId });
    if (error) {
      return { data: null, dbError: error.message };
    }
    return { data: data || null, dbError: null };
  } catch (err) {
    return { data: null, dbError: err.message };
  }
}

async function listDbProfiles(supabaseAdmin) {
  try {
    const { data, error } = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .select('*');

    if (!error) {
      return { rows: data || [], dbWarning: null };
    }
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('spark_list_perfis');
    if (error) {
      return { rows: [], dbWarning: error.message };
    }
    return { rows: Array.isArray(data) ? data : [], dbWarning: null };
  } catch (err) {
    return { rows: [], dbWarning: err.message };
  }
}

async function countDbProfiles(supabaseAdmin) {
  try {
    const countRes = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .select('id', { count: 'exact', head: true });
    if (!countRes.error && typeof countRes.count === 'number') {
      return countRes.count;
    }
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('spark_count_perfis');
    if (!error && data !== null && data !== undefined && !Number.isNaN(Number(data))) {
      return Number(data);
    }
  } catch {
    // Ignore
  }
  return null;
}

async function upsertDbProfile(supabaseAdmin, payload) {
  try {
    const { data, error } = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .upsert(payload, { onConflict: 'id' })
      .select()
      .maybeSingle();

    if (!error) {
      return { data, synced: true, dbError: null };
    }
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('spark_upsert_perfil', { p_payload: payload });
    if (error) {
      return { data: null, synced: false, dbError: error.message };
    }
    return { data: data || payload, synced: true, dbError: null };
  } catch (err) {
    return { data: null, synced: false, dbError: err.message };
  }
}

async function touchDbLogin(supabaseAdmin, userId) {
  try {
    const { error } = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .update({ ultimo_login_em: new Date().toISOString() })
      .eq('id', userId);
    if (!error) return;
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    await supabaseAdmin.rpc('spark_touch_login', { p_user_id: userId });
  } catch {
    // Non-blocking
  }
}

async function deleteDbProfile(supabaseAdmin, userId) {
  try {
    const { error } = await supabaseAdmin
      .schema('seguranca')
      .from('perfis_utilizadores')
      .delete()
      .eq('id', userId);
    if (!error) return;
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    await supabaseAdmin.rpc('spark_delete_perfil', { p_user_id: userId });
  } catch {
    // Cascade on auth.users already removes DB row
  }
}

async function writeAuditLog(supabaseAdmin, entry) {
  const payload = {
    utilizador_id: entry.userId || null,
    utilizador_email: entry.userEmail || null,
    modulo: entry.modulo || 'seguranca.utilizadores',
    acao: entry.acao,
    entidade_id: entry.entidadeId || null,
    detalhes: entry.detalhes || {},
  };

  try {
    const { error } = await supabaseAdmin
      .schema('seguranca')
      .from('registos_auditoria')
      .insert(payload);
    if (!error) return;
  } catch {
    // Fallback para bridge RPC abaixo
  }

  try {
    await supabaseAdmin.rpc('spark_write_auditoria', { p_payload: payload });
  } catch {
    // Non-blocking audit log
  }
}

function buildEffectiveProfile(authUser, dbRow) {
  const appMeta = authUser?.app_metadata || {};
  const userMeta = authUser?.user_metadata || {};

  const role = VALID_ROLES.has(dbRow?.nivel_acesso)
    ? dbRow.nivel_acesso
    : VALID_ROLES.has(appMeta.nivel_acesso)
      ? appMeta.nivel_acesso
      : 'operador';

  const permsSource =
    dbRow?.permissoes && Object.keys(dbRow.permissoes).length > 0
      ? dbRow.permissoes
      : appMeta.permissoes;

  return {
    id: authUser.id,
    nome_completo:
      dbRow?.nome_completo ||
      userMeta.nome_completo ||
      authUser.email?.split('@')[0] ||
      'Utilizador',
    email: dbRow?.email || authUser.email,
    cargo: dbRow?.cargo || userMeta.cargo || 'Gestor Interno',
    departamento: dbRow?.departamento || userMeta.departamento || 'Geral',
    telefone: dbRow?.telefone || userMeta.telefone || '',
    username: dbRow?.username || appMeta.username || userMeta.username || '',
    email_recuperacao:
      dbRow?.email_recuperacao ||
      userMeta.email_recuperacao ||
      (authUser.email && !String(authUser.email).endsWith('@sistema.sparksmirk.internal')
        ? authUser.email
        : ''),
    is_placeholder_email: Boolean(
      !dbRow?.email_recuperacao &&
        String(dbRow?.email || authUser.email || '').endsWith('@sistema.sparksmirk.internal')
    ),
    nif: dbRow?.nif || userMeta.nif || '',
    morada: dbRow?.morada || userMeta.morada || '',
    nivel_acesso: role,
    permissoes: normalizePermissions(permsSource, role),
    senha_provisoria: Boolean(dbRow?.senha_provisoria ?? appMeta.must_change_password),
    senha_alterada_em: dbRow?.senha_alterada_em || null,
    ativo: dbRow?.ativo !== undefined ? Boolean(dbRow.ativo) : appMeta.ativo !== false,
    ultimo_login_em: dbRow?.ultimo_login_em || authUser.last_sign_in_at || null,
    criado_em: dbRow?.criado_em || authUser.created_at || null,
  };
}

async function resolveCallerContext(req, supabaseAdmin, options = {}) {
  const {
    allowRecoverySession = false,
    allowProvisionalSession = false,
    enforceIdleTimeout = false,
  } = options;
  const token = getBearerToken(req);
  if (!token) {
    return { errorStatus: 401, errorCode: 'MISSING_BEARER_TOKEN' };
  }

  const { data, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !data?.user) {
    return { errorStatus: 401, errorCode: 'INVALID_TOKEN' };
  }

  if (!allowRecoverySession && isRecoveryOnlyToken(token)) {
    return { errorStatus: 403, errorCode: 'RECOVERY_PASSWORD_REQUIRED' };
  }

  const authUser = data.user;
  const issuedAtMs = getJwtIssuedAtMs(token);
  const memRevokedAt = revokedUserSessionsAfterMs.get(authUser.id) || 0;
  const metaRevokedAt = Number(authUser.app_metadata?.session_revoked_after || 0);
  const effectiveRevokedAt = Math.max(memRevokedAt, metaRevokedAt);
  if (effectiveRevokedAt > 0 && issuedAtMs > 0 && issuedAtMs <= effectiveRevokedAt) {
    return { errorStatus: 401, errorCode: 'SESSION_TIMED_OUT' };
  }

  const { data: existingRow, dbError: profileFetchErr } = await fetchDbProfile(supabaseAdmin, authUser.id);
  let profile = buildEffectiveProfile(authUser, existingRow);

  if (enforceIdleTimeout) {
    const lastDbTouch = existingRow?.ultimo_login_em ? Date.parse(existingRow.ultimo_login_em) : 0;
    const lastMemTouch = lastUserActivityMs.get(authUser.id) || 0;
    const latestTouch = Math.max(Number.isFinite(lastDbTouch) ? lastDbTouch : 0, lastMemTouch);
    if (latestTouch > 0 && Date.now() - latestTouch > SESSION_IDLE_TIMEOUT_MS) {
      return { errorStatus: 401, errorCode: 'SESSION_TIMED_OUT' };
    }
    const nowMs = Date.now();
    if (nowMs - lastMemTouch > 60 * 1000) {
      pruneBoundedMap(lastUserActivityMs);
      lastUserActivityMs.set(authUser.id, nowMs);
      touchDbLogin(supabaseAdmin, authUser.id).catch(() => {});
    }
  }

  // Bootstrap inicial: se ainda não existe perfil para este utilizador criado previamente (fail-closed em caso de erro de BD)
  if (!existingRow && !profileFetchErr && !authUser.app_metadata?.nivel_acesso) {
    const count = await countDbProfiles(supabaseAdmin);
    if (count === null) {
      return { errorStatus: 503, errorCode: 'PROFILE_BOOTSTRAP_UNAVAILABLE' };
    }

    const initialRole = count === 0 ? 'administrador' : 'operador';
    const initialPerms = defaultPermissionsForRole(initialRole);

    const bootstrapRow = {
      id: authUser.id,
      nome_completo:
        authUser.user_metadata?.nome_completo ||
        authUser.email?.split('@')[0] ||
        'Administrador Geral',
      email: authUser.email,
      cargo: initialRole === 'administrador' ? 'Administrador Geral' : 'Operador Interno',
      departamento: 'Administração',
      nivel_acesso: initialRole,
      permissoes: initialPerms,
      senha_provisoria: false,
      ativo: true,
      ultimo_login_em: new Date().toISOString(),
    };

    try {
      await supabaseAdmin.auth.admin.updateUserById(authUser.id, {
        app_metadata: {
          ...(authUser.app_metadata || {}),
          nivel_acesso: initialRole,
          permissoes: initialPerms,
          must_change_password: false,
          ativo: true,
        },
      });
    } catch {
      // Ignore auth metadata update failure during bootstrap
    }

    const upserted = await upsertDbProfile(supabaseAdmin, bootstrapRow);
    profile = buildEffectiveProfile(authUser, upserted.data || bootstrapRow);
  }

  if (!profile.ativo) {
    return { errorStatus: 403, errorCode: 'ACCOUNT_DISABLED' };
  }

  const mustRotatePassword = Boolean(
    profile.senha_provisoria || authUser.app_metadata?.must_change_password
  );
  if (!allowProvisionalSession && mustRotatePassword) {
    return { errorStatus: 403, errorCode: 'PASSWORD_CHANGE_REQUIRED' };
  }

  return { authUser, profile, existingRow, token };
}

exports.api = onRequest(
  {
    region: 'europe-west1',
    secrets: [supabaseUrlSecret, supabaseAnonKeySecret, supabaseServiceRoleSecret],
    cors: false,
  },
  async (req, res) => {
    applySecurityHeaders(req, res);

    if (req.method === 'OPTIONS') {
      if (!isOriginAllowed(req)) {
        res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
        return;
      }
      res.status(204).send('');
      return;
    }

    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && !isOriginAllowed(req)) {
      res.status(403).json({ error: 'FORBIDDEN_ORIGIN' });
      return;
    }

    const requestPath = (req.path || '/').replace(/\/+$/, '') || '/';
    const supabaseUrl = (supabaseUrlSecret.value() || '').trim();
    const supabaseAnonKey = (supabaseAnonKeySecret.value() || '').trim();
    const supabaseServiceRoleKey = (supabaseServiceRoleSecret.value() || '').trim();

    if (req.method === 'GET' && requestPath === '/api/auth/config') {
      if (!supabaseUrl || !supabaseAnonKey) {
        res.status(503).json({
          error: 'AUTH_SERVICE_UNAVAILABLE',
          message: 'Serviço de autenticação temporariamente indisponível.',
        });
        return;
      }

      res.status(200).json({ url: supabaseUrl, anonKey: supabaseAnonKey });
      return;
    }

    if (!supabaseUrl || !supabaseServiceRoleKey) {
      res.status(503).json({
        authenticated: false,
        error: 'SUPABASE_ADMIN_SECRET_NOT_CONFIGURED',
      });
      return;
    }

    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

    // ── POST /api/public/careers (Formulário Trabalhe Connosco + Currículo) ───
    if (req.method === 'POST' && requestPath === '/api/public/careers') {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};

        // Honeypot anti-spam silencioso
        if (String(body.website || body.companyWebsite || '').trim()) {
          res.status(201).json({
            ok: true,
            code: `CAN-${Date.now().toString(36).toUpperCase()}`,
            message: 'Candidatura submetida com sucesso!',
          });
          return;
        }

        const fullName = cleanText(body.fullName, 120);
        const email = cleanText(body.email, 160).toLowerCase();
        const phone = cleanText(body.phone, 40);
        const district = cleanText(body.district || 'Porto', 80);
        const specialty = cleanText(body.specialty, 120);
        const experience = cleanText(body.experience || '1 a 3 anos', 80);
        const availability = cleanText(body.availability || 'Imediata', 80);
        const drivingLicense = cleanText(body.drivingLicense || 'Não indicada', 80);
        const certifications = cleanText(body.certifications, 400);
        const message = cleanText(body.message, 4000);
        const rgpdConsent = body.rgpdConsent === true;

        if (fullName.length < 2) {
          res.status(400).json({
            error: 'INVALID_NAME',
            message: 'Indique o seu nome completo (mínimo 2 caracteres).',
          });
          return;
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          res.status(400).json({
            error: 'INVALID_EMAIL',
            message: 'Introduza um endereço de email válido.',
          });
          return;
        }
        if (phone.replace(/\D/g, '').length < 9) {
          res.status(400).json({
            error: 'INVALID_PHONE',
            message: 'Introduza um número de telemóvel ou telefone válido.',
          });
          return;
        }
        if (!specialty) {
          res.status(400).json({
            error: 'MISSING_SPECIALTY',
            message: 'Selecione a área de especialidade ou função pretendida.',
          });
          return;
        }
        if (!rgpdConsent) {
          res.status(400).json({
            error: 'RGPD_REQUIRED',
            message: 'É necessário aceitar o tratamento de dados pessoais para fins de recrutamento.',
          });
          return;
        }

        const ipHash = getClientIpHash(req);
        if (ipHash) {
          try {
            const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
            const { count, error: rlErr } = await supabaseAdmin
              .schema('rh')
              .from('candidaturas')
              .select('id', { count: 'exact', head: true })
              .eq('ip_hash', ipHash)
              .gte('criado_em', oneHourAgo);
            if (!rlErr && (count || 0) >= 6) {
              res.status(429).json({
                error: 'RATE_LIMITED',
                message: 'Foram enviadas várias candidaturas seguidas a partir desta ligação. Aguarde alguns minutos e tente novamente.',
              });
              return;
            }
          } catch (rlCatchErr) {
            console.warn('[CAREERS_RATELIMIT_WARN]', rlCatchErr?.message || rlCatchErr);
          }
        }

        const rawCvB64 = String(body.cvBase64 || '');
        if (!rawCvB64) {
          res.status(400).json({
            error: 'MISSING_CV',
            message: 'Anexe o seu currículo em PDF, Word (DOC/DOCX) ou imagem antes de submeter.',
          });
          return;
        }

        const candCode = `CAN-${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
        const uploadRes = await processAndUploadStorageFile(supabaseAdmin, {
          bucket: 'curriculos-candidatos',
          folderParts: [candCode],
          recordCode: candCode,
          rawBase64: rawCvB64,
          fileName: body.cvFileName || 'curriculo.pdf',
          allowWordDocs: true,
          includeBuffer: true,
          formatUserSafeError,
        });
        if (uploadRes.errorCode) {
          res.status(uploadRes.errorStatus).json({
            error: uploadRes.errorCode === 'INVALID_MIME' || uploadRes.errorCode === 'MISMATCHED_EXTENSION' ? 'INVALID_CV_TYPE' : uploadRes.errorCode,
            message: uploadRes.message,
          });
          return;
        }

        const {
          storagePath,
          fileName: originalName,
          mime: effectiveMime,
          fileSize,
          buffer: cvBuffer,
        } = uploadRes;

        const dbPayload = {
          code: candCode,
          fullName,
          email,
          phone,
          district,
          specialty,
          experience,
          availability,
          drivingLicense,
          certifications,
          message,
          cvFileName: originalName,
          cvFileType: effectiveMime,
          cvFileSize: fileSize,
          cvStoragePath: storagePath,
          ipHash,
        };

        let savedRow = null;
        let dbErr = null;
        try {
          const rpcRes = await supabaseAdmin.rpc('spark_erp_create_candidate', {
            p_payload: dbPayload,
          });
          savedRow = rpcRes.data;
          dbErr = rpcRes.error;
        } catch (err) {
          dbErr = err;
        }

        if (dbErr) {
          try {
            const { data: insRow, error: insErr } = await supabaseAdmin
              .schema('rh')
              .from('candidaturas')
              .insert({
                codigo_candidatura: candCode,
                nome_completo: fullName,
                email,
                telefone: phone,
                distrito: district || 'Porto',
                area_especialidade: specialty,
                experiencia: experience || '1 a 3 anos',
                disponibilidade: availability || 'Imediata',
                carta_conducao: drivingLicense || 'Não indicada',
                certificacoes: certifications || null,
                mensagem: message || null,
                cv_nome_ficheiro: originalName,
                cv_tipo_mime: effectiveMime,
                cv_tamanho_bytes: fileSize,
                cv_caminho_storage: storagePath,
                estado: 'Nova',
                ip_hash: ipHash || null,
              })
              .select('*')
              .single();
            if (!insErr && insRow) {
              savedRow = mapCandidateDbRow(insRow);
              dbErr = null;
            }
          } catch {
            // Mantém dbErr original
          }
        }

        if (dbErr || !savedRow) {
          await supabaseAdmin.storage.from('curriculos-candidatos').remove([storagePath]).catch(() => {});
          res.status(500).json({
            error: 'CAREERS_SAVE_ERROR',
            message: formatUserSafeError(
              dbErr,
              'Não foi possível registar a sua candidatura neste momento. Tente novamente ou contacte-nos por telefone.',
              'CAREERS_SAVE_ERROR'
            ),
          });
          return;
        }

        const referenceCode = savedRow.id || candCode;
        let emailResult = { sent: false, channel: 'none' };
        try {
          emailResult = await dispatchCandidateNotificationEmail({
            candidate: { ...dbPayload, code: referenceCode },
            cvAttachment: Buffer.isBuffer(cvBuffer)
              ? {
                  filename: originalName,
                  content: cvBuffer,
                  contentType: effectiveMime,
                }
              : null,
          });
        } catch (mailErr) {
          console.error('[CAREERS_EMAIL_ERROR]', {
            code: referenceCode,
            message: mailErr?.message || mailErr,
          });
        }

        res.status(201).json({
          ok: true,
          code: referenceCode,
          emailDispatched: Boolean(emailResult?.sent),
          message:
            'Candidatura submetida com sucesso! Foi registada no nosso sistema interno de Recursos Humanos e encaminhada para a nossa equipa de recrutamento.',
        });
        return;
      } catch (err) {
        console.error('[CAREERS_SUBMIT_ERROR]', err);
        res.status(500).json({
          error: 'CAREERS_INTERNAL_ERROR',
          message: 'Ocorreu um erro inesperado ao submeter a candidatura. Tente novamente dentro de instantes.',
        });
        return;
      }
    }

    // ── POST /api/auth/login (Utilizador ou Email + Senha) ───────────────────
    if (req.method === 'POST' && requestPath === '/api/auth/login') {
      try {
        if (!supabaseAnonKey) {
          res.status(503).json({
            error: 'AUTH_SERVICE_UNAVAILABLE',
            message: 'Serviço de autenticação temporariamente indisponível.',
          });
          return;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const rawIdentifier = String(body.identifier || body.username || body.email || '')
          .trim()
          .replace(/^@/, '')
          .toLowerCase();
        const password = String(body.password || '');

        if (!rawIdentifier || !password) {
          res.status(400).json({
            error: 'MISSING_CREDENTIALS',
            message: 'Preencha o nome de utilizador (ou email) e a palavra-passe.',
          });
          return;
        }

        const ipHash = getClientIpHash(req);
        const lockSeconds = checkLoginThrottle(ipHash, rawIdentifier);
        if (lockSeconds > 0) {
          res.status(429).json({
            error: 'RATE_LIMITED',
            retryAfterSeconds: lockSeconds,
            message: `Demasiadas tentativas falhadas seguidas. Aguarde ${lockSeconds} segundos antes de tentar novamente.`,
          });
          return;
        }

        let resolvedAuthEmail = rawIdentifier.includes('@') ? rawIdentifier : '';

        try {
          const { data: resolved, error: resolveErr } = await supabaseAdmin.rpc(
            'spark_resolve_login_identifier',
            { p_identifier: rawIdentifier }
          );
          if (!resolveErr && resolved?.found && resolved.auth_email) {
            resolvedAuthEmail = String(resolved.auth_email).trim().toLowerCase();
          }
        } catch {
          // Fallback abaixo caso a migração 05 ainda não tenha sido aplicada
        }

        if (!resolvedAuthEmail && !rawIdentifier.includes('@')) {
          const { rows } = await listDbProfiles(supabaseAdmin);
          const matched = (rows || []).find(
            (r) => String(r?.username || '').trim().toLowerCase() === rawIdentifier
          );
          if (matched?.email) {
            resolvedAuthEmail = String(matched.email).trim().toLowerCase();
          }
        }

        if (!resolvedAuthEmail) {
          recordLoginFailure(ipHash, rawIdentifier);
          await writeAuditLog(supabaseAdmin, {
            userId: null,
            userEmail: rawIdentifier,
            modulo: 'seguranca.login',
            acao: 'LOGIN_FALHADO',
            detalhes: { ip_hash: ipHash, reason: 'UNKNOWN_IDENTIFIER' },
          }).catch(() => {});
          res.status(401).json({
            error: 'INVALID_CREDENTIALS',
            message: 'Utilizador ou palavra-passe inválidos. Verifique as suas credenciais e tente novamente.',
          });
          return;
        }

        const supabasePublic = createClient(supabaseUrl, supabaseAnonKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });

        const { data: loginData, error: loginErr } = await supabasePublic.auth.signInWithPassword({
          email: resolvedAuthEmail,
          password,
        });

        if (loginErr || !loginData?.session || !loginData?.user) {
          recordLoginFailure(ipHash, rawIdentifier);
          await writeAuditLog(supabaseAdmin, {
            userId: null,
            userEmail: resolvedAuthEmail,
            modulo: 'seguranca.login',
            acao: 'LOGIN_FALHADO',
            detalhes: { ip_hash: ipHash, reason: 'INVALID_CREDENTIALS' },
          }).catch(() => {});
          const msgLower = String(loginErr?.message || '').toLowerCase();
          if (msgLower.includes('too many requests') || msgLower.includes('rate limit')) {
            res.status(429).json({
              error: 'RATE_LIMITED',
              message: 'Demasiadas tentativas seguidas. Aguarde alguns instantes antes de tentar novamente.',
            });
            return;
          }
          res.status(401).json({
            error: 'INVALID_CREDENTIALS',
            message: 'Utilizador ou palavra-passe inválidos. Verifique as suas credenciais e tente novamente.',
          });
          return;
        }

        const { data: existingRow } = await fetchDbProfile(supabaseAdmin, loginData.user.id);
        const profile = buildEffectiveProfile(loginData.user, existingRow);

        if (!profile.ativo) {
          await writeAuditLog(supabaseAdmin, {
            userId: loginData.user.id,
            userEmail: loginData.user.email,
            modulo: 'seguranca.login',
            acao: 'LOGIN_BLOQUEADO_CONTA_INATIVA',
            entidadeId: loginData.user.id,
            detalhes: { ip_hash: ipHash },
          }).catch(() => {});
          res.status(403).json({
            error: 'ACCOUNT_DISABLED',
            message: 'A sua conta encontra-se desativada ou bloqueada.',
          });
          return;
        }

        clearLoginThrottle(ipHash, rawIdentifier);
        pruneBoundedMap(lastUserActivityMs);
        lastUserActivityMs.set(loginData.user.id, Date.now());
        await touchDbLogin(supabaseAdmin, loginData.user.id);
        await writeAuditLog(supabaseAdmin, {
          userId: loginData.user.id,
          userEmail: loginData.user.email,
          modulo: 'seguranca.login',
          acao: 'LOGIN_SUCESSO',
          entidadeId: loginData.user.id,
          detalhes: { ip_hash: ipHash, provisional: Boolean(profile.senha_provisoria) },
        }).catch(() => {});

        res.status(200).json({
          authenticated: true,
          session: loginData.session,
          user: loginData.user,
          profile,
        });
        return;
      } catch (err) {
        console.error('Erro no login do sistema:', err);
        res.status(500).json({
          error: 'LOGIN_INTERNAL_ERROR',
          message: 'Não foi possível validar o acesso neste momento.',
        });
        return;
      }
    }

    // ── POST /api/auth/verify ────────────────────────────────────────────────
    if (req.method === 'POST' && requestPath === '/api/auth/verify') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, {
          allowProvisionalSession: true,
        });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ authenticated: false, error: ctx.errorCode });
          return;
        }

        pruneBoundedMap(lastUserActivityMs);
        lastUserActivityMs.set(ctx.authUser.id, Date.now());
        await touchDbLogin(supabaseAdmin, ctx.authUser.id);

        res.status(200).json({
          authenticated: true,
          user: {
            id: ctx.authUser.id,
            email: ctx.authUser.email,
            role: ctx.authUser.role,
            app_metadata: ctx.authUser.app_metadata,
          },
          profile: ctx.profile,
        });
        return;
      } catch (err) {
        console.error('Erro na verificação de token Supabase:', err);
        res.status(500).json({ authenticated: false, error: 'VERIFICATION_INTERNAL_ERROR' });
        return;
      }
    }

    // ── POST /api/auth/forgot-password ───────────────────────────────────────
    if (req.method === 'POST' && requestPath === '/api/auth/forgot-password') {
      try {
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const identifier = String(body.identifier || body.email || '').trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        const usernameRegex = /^[a-zA-Z0-9._-]{3,64}$/;
        if (!identifier || (!emailRegex.test(identifier) && !usernameRegex.test(identifier))) {
          res.status(400).json({
            error: 'INVALID_IDENTIFIER',
            message: 'Introduza um email válido ou o seu nome de utilizador (ex.: adminspark).',
          });
          return;
        }

        const safeOrigin = getSafeRequestOrigin(req);
        const ipHash = getClientIpHash(req);
        const redirectTo = `${safeOrigin}/login/`;

        let checkResult = null;
        try {
          const { data: rpcCheck, error: rpcErr } = await supabaseAdmin.rpc(
            'spark_check_password_recovery',
            { p_email: identifier, p_ip_hash: ipHash || null }
          );
          if (!rpcErr && rpcCheck && typeof rpcCheck === 'object') {
            checkResult = rpcCheck;
          }
        } catch {
          // Fallback caso a migração SQL 04/05 ainda não tenha sido aplicada
        }

        if (!checkResult) {
          const { rows } = await listDbProfiles(supabaseAdmin);
          const matched = (rows || []).find(
            (r) =>
              String(r?.username || '').trim().toLowerCase() === identifier ||
              String(r?.email_recuperacao || '').trim().toLowerCase() === identifier ||
              String(r?.email || '').trim().toLowerCase() === identifier
          );
          const fallbackAuthEmail = matched?.email ? String(matched.email).trim().toLowerCase() : identifier;
          const fallbackDelivery = matched?.email_recuperacao
            ? String(matched.email_recuperacao).trim().toLowerCase()
            : fallbackAuthEmail;
          checkResult = {
            allowed: true,
            reason: 'OK',
            retry_after_seconds: 0,
            user_exists: Boolean(matched),
            user_active: matched ? matched.ativo !== false : false,
            utilizador_id: matched?.id || null,
            nome_completo: matched?.nome_completo || null,
            cargo: matched?.cargo || null,
            departamento: matched?.departamento || null,
            auth_email: fallbackAuthEmail,
            delivery_email: fallbackDelivery,
            is_placeholder_only: fallbackDelivery.endsWith('@sistema.sparksmirk.internal'),
          };
        }

        if (!checkResult.allowed) {
          const retryAfter = Number(checkResult.retry_after_seconds || 60);
          try {
            await supabaseAdmin.rpc('spark_log_password_recovery', {
              p_payload: {
                email: checkResult.delivery_email || identifier,
                canal_envio: 'bloqueado',
                origem_url: safeOrigin,
                ip_hash: ipHash,
                estado: 'bloqueado',
                detalhes: { reason: checkResult.reason, retry_after_seconds: retryAfter },
              },
            });
          } catch {
            // Non-blocking audit
          }

          res.status(429).json({
            error: checkResult.reason || 'RATE_LIMIT_EXCEEDED',
            retryAfterSeconds: retryAfter,
            message:
              checkResult.reason === 'COOLDOWN_ACTIVE'
                ? `Aguarde ${retryAfter} segundos antes de solicitar um novo link.`
                : 'Demasiados pedidos de recuperação seguidos. Aguarde alguns minutos antes de tentar novamente.',
          });
          return;
        }

        const targetDeliveryEmail = String(checkResult.delivery_email || identifier).trim().toLowerCase();
        const authAccountEmail = String(checkResult.auth_email || targetDeliveryEmail).trim().toLowerCase();

        if (!checkResult.user_exists || !checkResult.user_active || checkResult.is_placeholder_only) {
          try {
            await supabaseAdmin.rpc('spark_log_password_recovery', {
              p_payload: {
                utilizador_id: checkResult.utilizador_id || null,
                email: targetDeliveryEmail || identifier,
                nome_completo: checkResult.nome_completo || null,
                canal_envio: 'ignorado',
                origem_url: safeOrigin,
                ip_hash: ipHash,
                estado: 'ignorado',
                detalhes: {
                  user_exists: Boolean(checkResult.user_exists),
                  user_active: Boolean(checkResult.user_active),
                  placeholder_only: Boolean(checkResult.is_placeholder_only),
                },
              },
            });
          } catch {
            // Non-blocking audit
          }

          if (checkResult.user_exists && checkResult.is_placeholder_only) {
            console.info('[RECOVERY_SKIPPED_PLACEHOLDER]', { userId: checkResult.utilizador_id || null });
          }

          res.status(200).json({
            ok: true,
            message:
              'Se a conta estiver registada, ativa e com email configurado, enviaremos em instantes as instruções personalizadas de recuperação.',
          });
          return;
        }

        let deliveryChannel = 'auth_email';
        let deliveredCustom = false;

        const hasCustomTransport = Boolean(
          (process.env.RESEND_API_KEY || '').trim() ||
            ((process.env.SMTP_HOST || '').trim() &&
              (process.env.SMTP_USER || '').trim() &&
              (process.env.SMTP_PASS || '').trim())
        );

        if (hasCustomTransport) {
          try {
            const { data: linkData, error: linkErr } = await supabaseAdmin.auth.admin.generateLink({
              type: 'recovery',
              email: authAccountEmail,
              options: { redirectTo },
            });
            const hashedToken = linkData?.properties?.hashed_token;
            if (!linkErr && hashedToken) {
              const actionUrl = `${safeOrigin}/login/?token_hash=${encodeURIComponent(hashedToken)}&type=recovery`;
              const mail = buildSparkRecoveryEmailContent({
                nomeCompleto: checkResult.nome_completo,
                cargo: checkResult.cargo,
                departamento: checkResult.departamento,
                email: targetDeliveryEmail,
                actionUrl,
                originUrl: safeOrigin,
              });
              const sentRes = await sendCustomRecoveryEmail({
                toEmail: targetDeliveryEmail,
                subject: mail.subject,
                html: mail.html,
                text: mail.text,
              });
              if (sentRes.sent) {
                deliveredCustom = true;
                deliveryChannel = sentRes.channel;
              }
            }
          } catch (customMailErr) {
            console.warn('Falha no envio SMTP/API personalizado, a tentar canal principal:', customMailErr?.message || customMailErr);
          }
        }

        if (!deliveredCustom) {
          if (!supabaseAnonKey) {
            res.status(503).json({
              error: 'RECOVERY_SERVICE_UNAVAILABLE',
              message: 'Serviço de recuperação temporariamente indisponível.',
            });
            return;
          }

          // Caso auth_email ainda difira do email_recuperacao configurado, sincroniza primeiro
          if (targetDeliveryEmail && targetDeliveryEmail !== authAccountEmail && checkResult.utilizador_id) {
            await supabaseAdmin.auth.admin
              .updateUserById(checkResult.utilizador_id, {
                email: targetDeliveryEmail,
                email_confirm: true,
              })
              .catch(() => {});
          }

          const supabasePublic = createClient(supabaseUrl, supabaseAnonKey, {
            auth: { autoRefreshToken: false, persistSession: false },
          });
          const { error: resetErr } = await supabasePublic.auth.resetPasswordForEmail(
            targetDeliveryEmail,
            { redirectTo }
          );

          if (resetErr) {
            const errMsgLower = String(resetErr.message || '').toLowerCase();
            try {
              await supabaseAdmin.rpc('spark_log_password_recovery', {
                p_payload: {
                  utilizador_id: checkResult.utilizador_id || null,
                  email: targetDeliveryEmail,
                  nome_completo: checkResult.nome_completo || null,
                  canal_envio: 'auth_email',
                  origem_url: safeOrigin,
                  ip_hash: ipHash,
                  estado: 'erro',
                  detalhes: { error: resetErr.message },
                },
              });
            } catch {
              // Non-blocking audit
            }

            if (errMsgLower.includes('rate limit') || errMsgLower.includes('security purposes')) {
              res.status(429).json({
                error: 'PROVIDER_RATE_LIMIT',
                message: 'Por motivos de segurança, aguarde alguns instantes antes de solicitar outro email de recuperação.',
              });
              return;
            }

            res.status(500).json({
              error: 'RECOVERY_SEND_FAILED',
              message: 'Não foi possível enviar o email de recuperação neste momento. Tente novamente dentro de instantes.',
            });
            return;
          }
        }

        try {
          await supabaseAdmin.rpc('spark_log_password_recovery', {
            p_payload: {
              utilizador_id: checkResult.utilizador_id || null,
              email: targetDeliveryEmail,
              nome_completo: checkResult.nome_completo || null,
              canal_envio: deliveryChannel,
              origem_url: safeOrigin,
              ip_hash: ipHash,
              estado: 'email_enviado',
              detalhes: { redirectTo, identifier },
            },
          });
        } catch {
          await writeAuditLog(supabaseAdmin, {
            userId: checkResult.utilizador_id || null,
            userEmail: targetDeliveryEmail,
            modulo: 'seguranca.recuperacao',
            acao: 'SOLICITAR_RECUPERACAO_SENHA',
            entidadeId: checkResult.utilizador_id || targetDeliveryEmail,
            detalhes: { canal_envio: deliveryChannel, origem_url: safeOrigin, identifier },
          });
        }

        res.status(200).json({
          ok: true,
          message:
            'Se a conta estiver registada, ativa e com email configurado, enviaremos em instantes as instruções personalizadas de recuperação.',
        });
        return;
      } catch (err) {
        console.error('Erro no pedido de recuperação de palavra-passe:', err);
        res.status(500).json({
          error: 'FORGOT_PASSWORD_ERROR',
          message: 'Erro interno ao processar o pedido de recuperação.',
        });
        return;
      }
    }

    // ── POST /api/auth/complete-password-recovery ────────────────────────────
    if (req.method === 'POST' && requestPath === '/api/auth/complete-password-recovery') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, {
          allowRecoverySession: true,
          allowProvisionalSession: true,
        });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const newPassword = String(body.newPassword || '');
        if (!isStrongPassword(newPassword)) {
          res.status(400).json({
            error: 'WEAK_PASSWORD',
            message: 'A palavra-passe deve ter no mínimo 8 caracteres, maiúscula, minúscula, número e carácter especial.',
          });
          return;
        }

        const nowIso = new Date().toISOString();
        const ipHash = getClientIpHash(req);

        const { error: authUpdateErr } = await supabaseAdmin.auth.admin.updateUserById(ctx.authUser.id, {
          password: newPassword,
          app_metadata: {
            ...(ctx.authUser.app_metadata || {}),
            must_change_password: false,
          },
        });
        if (authUpdateErr) {
          res.status(400).json({
            error: 'AUTH_UPDATE_FAILED',
            message: formatUserSafeError(
              authUpdateErr,
              'Não foi possível concluir a redefinição da palavra-passe.',
              'AUTH_RECOVERY_UPDATE_FAILED'
            ),
          });
          return;
        }

        let dbSynced = false;
        try {
          const { error: completeErr } = await supabaseAdmin.rpc(
            'spark_complete_password_recovery',
            {
              p_user_id: ctx.authUser.id,
              p_email: ctx.authUser.email || ctx.profile.email,
              p_ip_hash: ipHash || null,
            }
          );
          dbSynced = !completeErr;
        } catch {
          dbSynced = false;
        }

        if (!dbSynced) {
          const sync = await upsertDbProfile(supabaseAdmin, {
            id: ctx.authUser.id,
            nome_completo: ctx.profile.nome_completo,
            email: ctx.profile.email,
            cargo: ctx.profile.cargo,
            departamento: ctx.profile.departamento,
            telefone: ctx.profile.telefone,
            nivel_acesso: ctx.profile.nivel_acesso,
            permissoes: ctx.profile.permissoes,
            ativo: ctx.profile.ativo,
            senha_provisoria: false,
            senha_alterada_em: nowIso,
            ultimo_login_em: nowIso,
          });
          dbSynced = sync.synced;

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'seguranca.recuperacao',
            acao: 'REDEFINIR_SENHA_EMAIL',
            entidadeId: ctx.authUser.id,
            detalhes: { senha_alterada_em: nowIso, ip_hash: ipHash },
          });
        }

        res.status(200).json({
          ok: true,
          dbSynced,
          message: 'Palavra-passe redefinida e registada com segurança.',
        });
        return;
      } catch (err) {
        console.error('Erro ao registar conclusão da recuperação de palavra-passe:', err);
        res.status(500).json({ error: 'COMPLETE_PASSWORD_RECOVERY_ERROR' });
        return;
      }
    }

    // ── POST /api/auth/complete-password-change ──────────────────────────────
    if (req.method === 'POST' && requestPath === '/api/auth/complete-password-change') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, {
          allowProvisionalSession: true,
        });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const newPassword = String(body.newPassword || '');
        if (!isStrongPassword(newPassword)) {
          res.status(400).json({
            error: 'WEAK_PASSWORD',
            message: 'A nova palavra-passe deve ter no mínimo 8 caracteres, maiúscula, minúscula, número e carácter especial.',
          });
          return;
        }

        const nowIso = new Date().toISOString();
        const { error: authUpdateErr } = await supabaseAdmin.auth.admin.updateUserById(
          ctx.authUser.id,
          {
            password: newPassword,
            app_metadata: {
              ...(ctx.authUser.app_metadata || {}),
              must_change_password: false,
            },
          }
        );

        if (authUpdateErr) {
          res.status(400).json({
            error: 'AUTH_UPDATE_FAILED',
            message: formatUserSafeError(
              authUpdateErr,
              'Não foi possível atualizar a palavra-passe. Tente novamente.',
              'AUTH_UPDATE_FAILED'
            ),
          });
          return;
        }

        const sync = await upsertDbProfile(supabaseAdmin, {
          id: ctx.authUser.id,
          nome_completo: ctx.profile.nome_completo,
          email: ctx.profile.email,
          cargo: ctx.profile.cargo,
          departamento: ctx.profile.departamento,
          telefone: ctx.profile.telefone,
          nivel_acesso: ctx.profile.nivel_acesso,
          permissoes: ctx.profile.permissoes,
          ativo: ctx.profile.ativo,
          senha_provisoria: false,
          senha_alterada_em: nowIso,
          ultimo_login_em: nowIso,
        });

        await writeAuditLog(supabaseAdmin, {
          userId: ctx.authUser.id,
          userEmail: ctx.authUser.email,
          acao: 'ATUALIZAR_SENHA_PROVISORIA',
          entidadeId: ctx.authUser.id,
          detalhes: { senha_alterada_em: nowIso },
        });

        res.status(200).json({
          ok: true,
          dbSynced: sync.synced,
          profile: { ...ctx.profile, senha_provisoria: false, senha_alterada_em: nowIso },
        });
        return;
      } catch (err) {
        console.error('Erro ao concluir alteração de senha provisória:', err);
        res.status(500).json({ error: 'COMPLETE_PASSWORD_CHANGE_ERROR' });
        return;
      }
    }

    // ── PUT /api/account/profile (Aba Configurações — Próprio Utilizador) ────
    if (req.method === 'PUT' && requestPath === '/api/account/profile') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin);
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const nomeCompleto = String(body.nome_completo ?? ctx.profile.nome_completo).trim();
        const emailRecuperacao = String(body.email_recuperacao ?? ctx.profile.email_recuperacao ?? '')
          .trim()
          .toLowerCase();
        const cleanNif = String(body.nif ?? ctx.profile.nif ?? '').replace(/\D/g, '');
        const telefone = String(body.telefone ?? ctx.profile.telefone ?? '').trim();
        const morada = String(body.morada ?? ctx.profile.morada ?? '').trim();
        const cargo = String(body.cargo ?? ctx.profile.cargo ?? 'Gestor Interno').trim();
        const departamento = String(body.departamento ?? ctx.profile.departamento ?? 'Geral').trim();

        if (!nomeCompleto || nomeCompleto.length < 2) {
          res.status(400).json({
            error: 'INVALID_NAME',
            message: 'Introduza o seu nome completo.',
          });
          return;
        }

        if (emailRecuperacao) {
          const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
          if (!emailRegex.test(emailRecuperacao) || emailRecuperacao.endsWith('@sistema.sparksmirk.internal')) {
            res.status(400).json({
              error: 'INVALID_RECOVERY_EMAIL',
              message: 'Introduza um endereço de email válido para contacto e recuperação de palavra-passe.',
            });
            return;
          }
        }

        if (cleanNif) {
          let invalidNif = cleanNif.length !== 9 || !/^[1235689]/.test(cleanNif);
          if (!invalidNif) {
            let sum = 0;
            for (let i = 0; i < 8; i += 1) sum += Number(cleanNif[i]) * (9 - i);
            const rem = sum % 11;
            const checkDigit = rem < 2 ? 0 : 11 - rem;
            invalidNif = checkDigit !== Number(cleanNif[8]);
          }
          if (invalidNif) {
            res.status(400).json({
              error: 'INVALID_NIF',
              message: 'O NIF introduzido é inválido. Verifique os 9 dígitos.',
            });
            return;
          }
        }

        const currentAuthEmail = String(ctx.authUser.email || '').trim().toLowerCase();
        const isPlaceholderAuthEmail = currentAuthEmail.endsWith('@sistema.sparksmirk.internal');
        let shouldSyncAuthEmail = false;

        if (emailRecuperacao && emailRecuperacao !== currentAuthEmail) {
          if (!isPlaceholderAuthEmail) {
            const currentPw = String(body.currentPassword || '');
            if (!currentPw || !supabaseAnonKey) {
              res.status(400).json({
                error: 'CURRENT_PASSWORD_REQUIRED',
                message: 'Para alterar o email de início de sessão principal, confirme a sua palavra-passe atual.',
              });
              return;
            }
            const supabasePublic = createClient(supabaseUrl, supabaseAnonKey, {
              auth: { autoRefreshToken: false, persistSession: false },
            });
            const { error: verifyPwErr } = await supabasePublic.auth.signInWithPassword({
              email: currentAuthEmail,
              password: currentPw,
            });
            if (verifyPwErr) {
              res.status(401).json({
                error: 'INVALID_CURRENT_PASSWORD',
                message: 'A palavra-passe atual indicada está incorreta.',
              });
              return;
            }
          }

          const { rows: allRows } = await listDbProfiles(supabaseAdmin);
          const conflict = (allRows || []).find(
            (r) =>
              r.id !== ctx.authUser.id &&
              (String(r.email || '').trim().toLowerCase() === emailRecuperacao ||
                String(r.email_recuperacao || '').trim().toLowerCase() === emailRecuperacao)
          );
          if (conflict) {
            res.status(400).json({
              error: 'EMAIL_ALREADY_IN_USE',
              message: 'Este endereço de email já está associado a outra conta do sistema.',
            });
            return;
          }

          const { error: authEmailErr } = await supabaseAdmin.auth.admin.updateUserById(
            ctx.authUser.id,
            {
              email: emailRecuperacao,
              email_confirm: true,
              user_metadata: {
                ...(ctx.authUser.user_metadata || {}),
                nome_completo: nomeCompleto,
                email_recuperacao: emailRecuperacao,
                telefone,
                nif: cleanNif,
                morada,
                cargo,
                departamento,
              },
            }
          );

          if (authEmailErr) {
            res.status(400).json({
              error: 'AUTH_EMAIL_UPDATE_FAILED',
              message: formatUserSafeError(
                authEmailErr,
                'Não foi possível associar o novo email à conta.',
                'AUTH_EMAIL_UPDATE_FAILED'
              ),
            });
            return;
          }
          shouldSyncAuthEmail = true;
        } else {
          await supabaseAdmin.auth.admin
            .updateUserById(ctx.authUser.id, {
              user_metadata: {
                ...(ctx.authUser.user_metadata || {}),
                nome_completo: nomeCompleto,
                email_recuperacao: emailRecuperacao || null,
                telefone,
                nif: cleanNif,
                morada,
                cargo,
                departamento,
              },
            })
            .catch(() => {});
        }

        let updatedRow = null;
        try {
          const { data: rpcRow, error: rpcErr } = await supabaseAdmin.rpc(
            'spark_update_own_profile',
            {
              p_user_id: ctx.authUser.id,
              p_payload: {
                nome_completo: nomeCompleto,
                email_recuperacao: emailRecuperacao || null,
                sync_primary_email: shouldSyncAuthEmail,
                nif: cleanNif || null,
                telefone: telefone || null,
                morada: morada || null,
                cargo,
                departamento,
              },
            }
          );
          if (!rpcErr && rpcRow) {
            updatedRow = rpcRow;
          }
        } catch {
          // Fallback caso migração 05 ainda não tenha sido executada
        }

        if (!updatedRow) {
          const fallbackSync = await upsertDbProfile(supabaseAdmin, {
            id: ctx.authUser.id,
            username: ctx.profile.username || null,
            nome_completo: nomeCompleto,
            email: shouldSyncAuthEmail ? emailRecuperacao : ctx.profile.email,
            email_recuperacao: emailRecuperacao || null,
            cargo,
            departamento,
            telefone,
            nif: cleanNif || null,
            morada: morada || null,
            nivel_acesso: ctx.profile.nivel_acesso,
            permissoes: ctx.profile.permissoes,
            ativo: ctx.profile.ativo,
          });
          updatedRow = fallbackSync.data;
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: emailRecuperacao || ctx.authUser.email,
            modulo: 'seguranca.conta',
            acao: 'ATUALIZAR_PERFIL_PROPRIO',
            entidadeId: ctx.authUser.id,
            detalhes: { nome_completo: nomeCompleto, email_recuperacao: emailRecuperacao, nif: cleanNif },
          });
        }

        const freshAuth = await supabaseAdmin.auth.admin.getUserById(ctx.authUser.id);
        const freshProfile = buildEffectiveProfile(
          freshAuth?.data?.user || ctx.authUser,
          updatedRow
        );

        res.status(200).json({
          ok: true,
          profile: freshProfile,
          emailSynced: shouldSyncAuthEmail,
          message: 'Dados do seu cadastro atualizados e guardados com segurança.',
        });
        return;
      } catch (err) {
        console.error('Erro ao atualizar cadastro próprio:', err);
        res.status(500).json({
          error: 'PROFILE_UPDATE_ERROR',
          message: 'Não foi possível guardar os dados do cadastro.',
        });
        return;
      }
    }

function assertAdminDelegationAllowed(callerProfile, { targetRole, targetPerms = null, existingTargetRole = null }) {
  const isGlobalAdmin = callerProfile?.nivel_acesso === 'administrador';
  if (isGlobalAdmin) return null;

  if (existingTargetRole === 'administrador' || targetRole === 'administrador') {
    return 'Apenas administradores globais podem criar, editar ou remover contas de administrador.';
  }

  if (targetPerms && typeof targetPerms === 'object') {
    for (const [modKey, actions] of Object.entries(targetPerms)) {
      if (!actions || typeof actions !== 'object') continue;
      for (const [actKey, granted] of Object.entries(actions)) {
        if (granted !== true) continue;
        if (modKey === 'admin_utilizadores' || callerProfile?.permissoes?.[modKey]?.[actKey] !== true) {
          return 'Não pode atribuir permissões de administração ou acessos superiores aos da sua própria conta.';
        }
      }
    }
  }
  return null;
}

    // ── GET /api/admin/users ─────────────────────────────────────────────────
    if (req.method === 'GET' && requestPath === '/api/admin/users') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, { enforceIdleTimeout: true });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        if (!hasAdminUserAction(ctx.profile, 'ver')) {
          res.status(403).json({
            error: 'FORBIDDEN',
            message: 'Não tem permissão para consultar utilizadores.',
          });
          return;
        }

        const { data: authList, error: listErr } = await supabaseAdmin.auth.admin.listUsers({
          page: 1,
          perPage: 200,
        });

        if (listErr) {
          res.status(500).json({
            error: 'LIST_USERS_FAILED',
            message: formatUserSafeError(listErr, 'Não foi possível carregar a lista de utilizadores.', 'LIST_USERS_FAILED'),
          });
          return;
        }

        const { rows: dbProfiles, dbWarning } = await listDbProfiles(supabaseAdmin);

        const dbMap = new Map(dbProfiles.map((r) => [r.id, r]));
        const users = (authList?.users || []).map((authUser) => {
          const row = dbMap.get(authUser.id);
          return buildEffectiveProfile(authUser, row);
        });

        res.status(200).json({ users, dbSynced: !dbWarning, dbWarning });
        return;
      } catch (err) {
        console.error('Erro ao listar utilizadores:', err);
        res.status(500).json({ error: 'ADMIN_LIST_ERROR' });
        return;
      }
    }

    // ── POST /api/admin/users ────────────────────────────────────────────────
    if (req.method === 'POST' && requestPath === '/api/admin/users') {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, { enforceIdleTimeout: true });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        if (!hasAdminUserAction(ctx.profile, 'criar')) {
          res.status(403).json({
            error: 'FORBIDDEN',
            message: 'Não tem permissão para criar utilizadores.',
          });
          return;
        }

        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const nomeCompleto = cleanText(body.nome_completo, 120);
        const email = cleanText(body.email, 160).toLowerCase();
        const cargo = cleanText(body.cargo || 'Colaborador Interno', 80);
        const departamento = cleanText(body.departamento || 'Geral', 80);
        const telefone = cleanText(body.telefone, 30);
        const nivelAcesso = VALID_ROLES.has(body.nivel_acesso) ? body.nivel_acesso : 'operador';
        const provisionalPassword = String(body.provisionalPassword || '');
        const requireChange = body.senha_provisoria !== false;
        const permissoes = normalizePermissions(body.permissoes, nivelAcesso);

        const escalationErr = assertAdminDelegationAllowed(ctx.profile, {
          targetRole: nivelAcesso,
          targetPerms: permissoes,
        });
        if (escalationErr) {
          res.status(403).json({ error: 'PRIVILEGE_ESCALATION_BLOCKED', message: escalationErr });
          return;
        }

        if (!nomeCompleto || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          res.status(400).json({
            error: 'VALIDATION_ERROR',
            message: 'Indique um nome completo e email corporativo válido.',
          });
          return;
        }

        if (!isStrongPassword(provisionalPassword)) {
          res.status(400).json({
            error: 'WEAK_PASSWORD',
            message: 'A palavra-passe provisória deve ter pelo menos 8 caracteres, incluindo maiúscula, minúscula, número e símbolo.',
          });
          return;
        }

        const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
          email,
          password: provisionalPassword,
          email_confirm: true,
          user_metadata: {
            nome_completo: nomeCompleto,
            cargo,
            departamento,
            telefone,
          },
          app_metadata: {
            nivel_acesso: nivelAcesso,
            permissoes,
            must_change_password: requireChange,
            ativo: true,
          },
        });

        if (createErr || !created?.user) {
          res.status(400).json({
            error: 'CREATE_USER_FAILED',
            message: formatUserSafeError(createErr, 'Não foi possível criar a conta de utilizador.', 'CREATE_USER_FAILED'),
          });
          return;
        }

        const dbPayload = {
          id: created.user.id,
          nome_completo: nomeCompleto,
          email,
          cargo,
          departamento,
          telefone,
          nivel_acesso: nivelAcesso,
          permissoes,
          senha_provisoria: requireChange,
          ativo: true,
          criado_por: ctx.authUser.id,
        };

        const sync = await upsertDbProfile(supabaseAdmin, dbPayload);

        await writeAuditLog(supabaseAdmin, {
          userId: ctx.authUser.id,
          userEmail: ctx.authUser.email,
          acao: 'CRIAR_UTILIZADOR',
          entidadeId: created.user.id,
          detalhes: { email, nivel_acesso: nivelAcesso, senha_provisoria: requireChange },
        });

        res.status(201).json({
          user: buildEffectiveProfile(created.user, sync.data || dbPayload),
          dbSynced: sync.synced,
          dbWarning: sync.dbError,
        });
        return;
      } catch (err) {
        console.error('Erro ao criar utilizador:', err);
        res.status(500).json({ error: 'ADMIN_CREATE_ERROR' });
        return;
      }
    }

    // ── PUT / DELETE /api/admin/users/:id ────────────────────────────────────
    const userIdMatch = requestPath.match(/^\/api\/admin\/users\/([0-9a-fA-F-]+)$/);
    if (userIdMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
      const targetUserId = userIdMatch[1];

      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, { enforceIdleTimeout: true });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        if (req.method === 'PUT') {
          if (!hasAdminUserAction(ctx.profile, 'editar')) {
            res.status(403).json({
              error: 'FORBIDDEN',
              message: 'Não tem permissão para editar utilizadores.',
            });
            return;
          }

          const { data: targetData, error: targetErr } =
            await supabaseAdmin.auth.admin.getUserById(targetUserId);
          if (targetErr || !targetData?.user) {
            res.status(404).json({ error: 'USER_NOT_FOUND', message: 'Utilizador não encontrado.' });
            return;
          }

          const existingAuth = targetData.user;
          const { data: existingDb } = await fetchDbProfile(supabaseAdmin, targetUserId);
          const currentEffective = buildEffectiveProfile(existingAuth, existingDb);

          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const nomeCompleto = cleanText(body.nome_completo ?? currentEffective.nome_completo, 120);
          const email = cleanText(body.email ?? currentEffective.email, 160).toLowerCase();
          const cargo = cleanText(body.cargo ?? currentEffective.cargo, 80);
          const departamento = cleanText(body.departamento ?? currentEffective.departamento, 80);
          const telefone = cleanText(body.telefone ?? currentEffective.telefone, 30);
          const nivelAcesso = VALID_ROLES.has(body.nivel_acesso)
            ? body.nivel_acesso
            : currentEffective.nivel_acesso;
          const ativo = typeof body.ativo === 'boolean' ? body.ativo : currentEffective.ativo;
          const permissoes = body.permissoes
            ? normalizePermissions(body.permissoes, nivelAcesso)
            : normalizePermissions(currentEffective.permissoes, nivelAcesso);

          const escalationErr = assertAdminDelegationAllowed(ctx.profile, {
            targetRole: nivelAcesso,
            targetPerms: body.permissoes ? permissoes : null,
            existingTargetRole: currentEffective.nivel_acesso,
          });
          if (escalationErr) {
            res.status(403).json({ error: 'PRIVILEGE_ESCALATION_BLOCKED', message: escalationErr });
            return;
          }

          if (targetUserId === ctx.authUser.id && ctx.profile.nivel_acesso !== 'administrador') {
            if (nivelAcesso !== currentEffective.nivel_acesso || body.permissoes) {
              res.status(403).json({
                error: 'CANNOT_SELF_ESCALATE',
                message: 'Não pode alterar o seu próprio perfil ou permissões.',
              });
              return;
            }
          }

          if (targetUserId === ctx.authUser.id && (!ativo || (ctx.profile.nivel_acesso === 'administrador' && nivelAcesso !== 'administrador'))) {
            res.status(400).json({
              error: 'CANNOT_LOCK_SELF',
              message: 'Não pode desativar ou remover o perfil de administrador da sua própria conta.',
            });
            return;
          }

          if (
            targetUserId === ctx.authUser.id &&
            (!permissoes.admin_utilizadores?.ver || !permissoes.admin_utilizadores?.editar)
          ) {
            res.status(400).json({
              error: 'CANNOT_LOCK_SELF_ADMIN_TAB',
              message: 'Por segurança, não pode remover da sua própria conta o acesso à gestão de utilizadores.',
            });
            return;
          }

          const newProvisionalPassword = String(body.provisionalPassword || '').trim();
          if (newProvisionalPassword && !isStrongPassword(newProvisionalPassword)) {
            res.status(400).json({
              error: 'WEAK_PASSWORD',
              message: 'A nova palavra-passe provisória deve ter pelo menos 8 caracteres, maiúscula, minúscula, número e símbolo.',
            });
            return;
          }

          const mustChangePassword = newProvisionalPassword
            ? body.senha_provisoria !== false
            : typeof body.senha_provisoria === 'boolean'
              ? body.senha_provisoria
              : currentEffective.senha_provisoria;

          const authUpdates = {
            email,
            user_metadata: {
              ...(existingAuth.user_metadata || {}),
              nome_completo: nomeCompleto,
              cargo,
              departamento,
              telefone,
            },
            app_metadata: {
              ...(existingAuth.app_metadata || {}),
              nivel_acesso: nivelAcesso,
              permissoes,
              must_change_password: mustChangePassword,
              ativo,
            },
            ban_duration: ativo ? 'none' : '876000h',
          };

          if (newProvisionalPassword) {
            authUpdates.password = newProvisionalPassword;
          }

          const { data: updatedAuth, error: updateErr } =
            await supabaseAdmin.auth.admin.updateUserById(targetUserId, authUpdates);

          if (updateErr || !updatedAuth?.user) {
            res.status(400).json({
              error: 'UPDATE_USER_FAILED',
              message: formatUserSafeError(
                updateErr,
                'Não foi possível atualizar os dados do utilizador.',
                'UPDATE_USER_FAILED'
              ),
            });
            return;
          }

          const dbPayload = {
            id: targetUserId,
            nome_completo: nomeCompleto,
            email,
            cargo,
            departamento,
            telefone,
            nivel_acesso: nivelAcesso,
            permissoes,
            senha_provisoria: mustChangePassword,
            ativo,
          };

          const sync = await upsertDbProfile(supabaseAdmin, dbPayload);

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            acao: 'EDITAR_UTILIZADOR',
            entidadeId: targetUserId,
            detalhes: {
              email,
              nivel_acesso: nivelAcesso,
              ativo,
              redefiniu_senha_provisoria: Boolean(newProvisionalPassword),
            },
          });

          res.status(200).json({
            user: buildEffectiveProfile(updatedAuth.user, sync.data || dbPayload),
            dbSynced: sync.synced,
            dbWarning: sync.dbError,
          });
          return;
        }

        // DELETE
        if (!hasAdminUserAction(ctx.profile, 'excluir')) {
          res.status(403).json({
            error: 'FORBIDDEN',
            message: 'Não tem permissão para remover utilizadores.',
          });
          return;
        }

        if (targetUserId === ctx.authUser.id) {
          res.status(400).json({
            error: 'CANNOT_DELETE_SELF',
            message: 'Não é possível remover o utilizador atualmente autenticado.',
          });
          return;
        }

        const { data: delTargetRow } = await fetchDbProfile(supabaseAdmin, targetUserId);
        if (delTargetRow?.nivel_acesso === 'administrador' && ctx.profile.nivel_acesso !== 'administrador') {
          res.status(403).json({
            error: 'PRIVILEGE_ESCALATION_BLOCKED',
            message: 'Apenas administradores globais podem remover contas de administrador.',
          });
          return;
        }

        const { error: deleteErr } = await supabaseAdmin.auth.admin.deleteUser(targetUserId);
        if (deleteErr) {
          res.status(400).json({
            error: 'SUPABASE_DELETE_FAILED',
            message: formatUserSafeError(deleteErr, 'Não foi possível remover o utilizador.', 'SUPABASE_DELETE_FAILED'),
          });
          return;
        }

        await deleteDbProfile(supabaseAdmin, targetUserId);

        await writeAuditLog(supabaseAdmin, {
          userId: ctx.authUser.id,
          userEmail: ctx.authUser.email,
          acao: 'REMOVER_UTILIZADOR',
          entidadeId: targetUserId,
        });

        res.status(200).json({ ok: true, id: targetUserId });
        return;
      } catch (err) {
        console.error('Erro na gestão de utilizador:', err);
        res.status(500).json({ error: 'ADMIN_USER_OPERATION_ERROR' });
        return;
      }
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // MÓDULOS ERP (RH + RECIBOS + ANEXOS STORAGE + OPERACIONAL) — LIVE POSTGRES
    // ═══════════════════════════════════════════════════════════════════════════
    if (requestPath.startsWith('/api/erp')) {
      try {
        const ctx = await resolveCallerContext(req, supabaseAdmin, { enforceIdleTimeout: true });
        if (ctx.errorStatus) {
          res.status(ctx.errorStatus).json({ error: ctx.errorCode });
          return;
        }

        const canRhVer = hasModuleAction(ctx.profile, 'rh_funcionarios', 'ver');
        const canIncludeRh =
          canRhVer ||
          hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados') ||
          hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos');
        const canRecibosVer = hasModuleAction(ctx.profile, 'rh_recibos', 'ver');
        const canDashValores = hasModuleAction(ctx.profile, 'dashboard', 'valores');
        const canOpValores = hasModuleAction(ctx.profile, 'op_obras', 'valores');
        const canOpVer = hasModuleAction(ctx.profile, 'op_obras', 'ver');
        const canRhFat =
          hasModuleAction(ctx.profile, 'rh_funcionarios', 'exames_medicos') ||
          ctx.profile.nivel_acesso === 'administrador' ||
          ctx.profile.nivel_acesso === 'rh';
        const canRhCandidates = canAccessRecruitmentCandidates(ctx.profile);

        // ── GET /api/erp/bootstrap ───────────────────────────────────────────
        if (req.method === 'GET' && requestPath === '/api/erp/bootstrap') {
          const { data: snapshot, error: snapErr } = await supabaseAdmin.rpc('spark_erp_snapshot', {
            p_include_rh: canIncludeRh,
            p_include_payslips: canRecibosVer,
            p_include_projects: canOpVer || canDashValores,
          });

          if (snapErr) {
            res.status(500).json({
              error: 'ERP_DB_READ_ERROR',
              message: 'Não foi possível carregar os registos da base de dados.',
            });
            return;
          }

          let resolvedInvoices = Array.isArray(snapshot?.projectInvoices) ? snapshot.projectInvoices : [];
          if (canOpVer && resolvedInvoices.length === 0) {
            try {
              const { data: rawInvRows } = await supabaseAdmin
                .schema('operacional')
                .from('faturas_obras')
                .select('id, codigo_fatura, obra_id, numero_fatura, fornecedor, fornecedor_nif, categoria, data_fatura, valor, observacoes, nome_ficheiro, tipo_mime, tamanho_bytes, caminho_storage, criado_em')
                .order('data_fatura', { ascending: false });
              if (Array.isArray(rawInvRows) && rawInvRows.length > 0) {
                const { data: rawProjRows } = await supabaseAdmin
                  .schema('operacional')
                  .from('obras')
                  .select('id, codigo_obra');
                const idToCode = new Map((rawProjRows || []).map((o) => [o.id, o.codigo_obra]));
                resolvedInvoices = rawInvRows.map((fo) => ({
                  id: fo.codigo_fatura || fo.id,
                  dbId: fo.id,
                  projectId: idToCode.get(fo.obra_id) || fo.obra_id,
                  invoiceNumber: fo.numero_fatura,
                  supplier: fo.fornecedor,
                  supplierNif: fo.fornecedor_nif || '',
                  category: fo.categoria || 'Materiais de Construção',
                  invoiceDate: fo.data_fatura ? String(fo.data_fatura).slice(0, 10) : '',
                  amount: Number(fo.valor) || 0,
                  notes: fo.observacoes || '',
                  fileName: fo.nome_ficheiro || '',
                  fileType: fo.tipo_mime || '',
                  fileSize: Number(fo.tamanho_bytes) || 0,
                  hasFile: Boolean(fo.caminho_storage),
                  createdAt: fo.criado_em ? String(fo.criado_em).slice(0, 10) : '',
                }));
              }
            } catch {
              // Ignora fallback caso schema não esteja acessível
            }
          }

          const candidates = canRhCandidates ? await loadCandidatesList(supabaseAdmin) : [];

          let resolvedMedicalExams = Array.isArray(snapshot?.employeeMedicalExams) && canRhFat
            ? snapshot.employeeMedicalExams
            : [];
          if (canRhFat && !Array.isArray(snapshot?.employeeMedicalExams)) {
            try {
              const { data: examRows } = await supabaseAdmin
                .schema('rh')
                .from('funcionarios_exames_medicos')
                .select('id, codigo_exame, funcionario_id, tipo_exame, resultado, data_exame, data_validade, entidade_medica, medico_nome, restricoes, observacoes, nome_ficheiro, tipo_mime, tamanho_bytes, caminho_storage, criado_em')
                .order('data_exame', { ascending: false });
              if (Array.isArray(examRows) && examRows.length > 0) {
                const { data: empLookup } = await supabaseAdmin
                  .schema('rh')
                  .from('funcionarios')
                  .select('id, codigo_interno');
                const empIdToCode = new Map((empLookup || []).map((e) => [e.id, e.codigo_interno || e.id]));
                resolvedMedicalExams = examRows.map((ex) => ({
                  id: ex.codigo_exame,
                  dbId: ex.id,
                  employeeId: empIdToCode.get(ex.funcionario_id) || ex.funcionario_id,
                  examType: ex.tipo_exame || 'Periódico',
                  result: ex.resultado || 'Apto',
                  examDate: ex.data_exame ? String(ex.data_exame).slice(0, 10) : '',
                  expiryDate: ex.data_validade ? String(ex.data_validade).slice(0, 10) : '',
                  clinic: ex.entidade_medica || '',
                  doctorName: ex.medico_nome || '',
                  restrictions: ex.restricoes || '',
                  notes: ex.observacoes || '',
                  fileName: ex.nome_ficheiro || '',
                  fileType: ex.tipo_mime || '',
                  fileSize: Number(ex.tamanho_bytes) || 0,
                  hasFile: Boolean(ex.caminho_storage),
                  createdAt: ex.criado_em ? String(ex.criado_em).slice(0, 10) : '',
                }));
              }
            } catch {
              // Ignora fallback caso tabela ainda não tenha sido migrada
            }
          }

          let resolvedCashAlertConfig =
            snapshot?.cashAlertConfig && typeof snapshot.cashAlertConfig === 'object'
              ? snapshot.cashAlertConfig
              : { enabled: true, minBalance: 5000, frequency: 'ao_entrar' };
          if (!snapshot?.cashAlertConfig && (canRecibosVer || canOpVer || canDashValores)) {
            try {
              const { data: cfgRow } = await supabaseAdmin
                .schema('operacional')
                .from('caixa_config')
                .select('alerta_ativo, alerta_saldo_minimo, alerta_frequencia')
                .eq('id', 'principal')
                .maybeSingle();
              if (cfgRow) {
                resolvedCashAlertConfig = {
                  enabled: cfgRow.alerta_ativo !== false,
                  minBalance: Number(cfgRow.alerta_saldo_minimo ?? 5000) || 0,
                  frequency: cfgRow.alerta_frequencia || 'ao_entrar',
                };
              }
            } catch {
              // Ignora fallback caso colunas ainda não tenham sido migradas
            }
          }

          const safePayload = redactSnapshotForProfile(
            {
              ...(snapshot || {
                employees: [],
                attendance: {},
                employeeAdvances: [],
                employeeContracts: [],
                employeeMedicalExams: [],
                payslips: [],
                attachedReceipts: [],
                projects: [],
                projectInvoices: [],
                projectContracts: [],
                technicalManagers: [],
                technicalCertificates: [],
                cashMovements: [],
                cashOpeningBalance: 0,
                cashOpeningNote: '',
              }),
              employeeMedicalExams: resolvedMedicalExams,
              cashAlertConfig: resolvedCashAlertConfig,
              projectInvoices: resolvedInvoices,
              candidates,
            },
            ctx.profile
          );
          res.status(200).json(safePayload);
          return;
        }

        // ── GET /api/erp/search?q=... (Pesquisa Global Conectada à Base de Dados) ─
        if (req.method === 'GET' && requestPath === '/api/erp/search') {
          const rawQuery = String(req.query?.q || '').trim();
          const cleanQuery = sanitizeSearchToken(rawQuery, 64);
          if (cleanQuery.length < 2) {
            res.status(200).json({ query: rawQuery, results: [] });
            return;
          }

          const pattern = `%${cleanQuery}%`;
          const canAdminUsers = hasModuleAction(ctx.profile, 'admin_utilizadores', 'ver');
          const canSeeEmpPii =
            ctx.profile.nivel_acesso === 'administrador' ||
            ctx.profile.nivel_acesso === 'rh' ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar') ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados') ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos');
          const tasks = [];
          const results = [];

          if (canRhVer || hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados') || hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos')) {
            tasks.push(
              supabaseAdmin
                .schema('rh')
                .from('funcionarios')
                .select('id, codigo_interno, nome_completo, nif, niss, cargo, departamento, telemovel, email, estado')
                .or(
                  `nome_completo.ilike.${pattern},nif.ilike.${pattern},niss.ilike.${pattern},cc.ilike.${pattern},cargo.ilike.${pattern},departamento.ilike.${pattern},telemovel.ilike.${pattern},email.ilike.${pattern},codigo_interno.ilike.${pattern}`
                )
                .limit(8)
                .then(({ data }) => {
                  (data || []).forEach((f) => {
                    results.push({
                      group: 'employees',
                      groupLabel: 'Colaboradores (RH)',
                      id: f.codigo_interno || f.id,
                      targetId: f.codigo_interno || f.id,
                      title: f.nome_completo,
                      subtitle: `${f.cargo || 'Colaborador'} · ${f.departamento || 'Geral'}`,
                      meta: canSeeEmpPii
                        ? [f.nif ? `NIF ${f.nif}` : '', f.telemovel || '', f.email || ''].filter(Boolean).join(' · ')
                        : f.codigo_interno || '',
                      badge: String(f.estado || '').toLowerCase() === 'inativo' ? 'Inativo' : 'Ativo',
                      route: 'rh-funcionarios',
                    });
                  });
                })
                .catch(() => {})
            );
          }

          if (canAdminUsers) {
            tasks.push(
              supabaseAdmin
                .schema('seguranca')
                .from('perfis_utilizadores')
                .select('id, nome_completo, username, nif, email, email_recuperacao, nivel_acesso, ativo')
                .or(
                  `nome_completo.ilike.${pattern},username.ilike.${pattern},nif.ilike.${pattern},email.ilike.${pattern},email_recuperacao.ilike.${pattern},cargo.ilike.${pattern}`
                )
                .limit(6)
                .then(({ data }) => {
                  (data || []).forEach((u) => {
                    results.push({
                      group: 'users',
                      groupLabel: 'Utilizadores & Acessos',
                      id: u.id,
                      targetId: u.id,
                      title: u.nome_completo || u.username || u.email,
                      subtitle: `${u.username ? `@${u.username}` : u.email_recuperacao || u.email} · ${u.nivel_acesso || 'Utilizador'}`,
                      meta: [u.nif ? `NIF ${u.nif}` : '', u.email_recuperacao || ''].filter(Boolean).join(' · '),
                      badge: u.ativo !== false ? 'Ativo' : 'Suspenso',
                      route: u.id === ctx.authUser.id ? 'conta-configuracoes' : 'admin-utilizadores',
                    });
                  });
                })
                .catch(() => {})
            );
          }

          if (canOpVer) {
            tasks.push(
              supabaseAdmin
                .schema('operacional')
                .from('obras')
                .select('id, codigo_obra, nome_obra, cliente_nome, cliente_nif, distrito, estado')
                .or(
                  `codigo_obra.ilike.${pattern},nome_obra.ilike.${pattern},cliente_nome.ilike.${pattern},cliente_nif.ilike.${pattern},distrito.ilike.${pattern},morada.ilike.${pattern}`
                )
                .limit(8)
                .then(({ data }) => {
                  (data || []).forEach((o) => {
                    const st = o.estado || 'em_andamento';
                    const route = st === 'concluida' ? 'op-concluidas' : st === 'a_iniciar' ? 'op-iniciar' : 'op-andamento';
                    results.push({
                      group: 'projects',
                      groupLabel: 'Obras & Empreitadas',
                      id: o.codigo_obra || o.id,
                      targetId: o.codigo_obra || o.id,
                      title: `${o.codigo_obra || ''} — ${o.nome_obra}`,
                      subtitle: `Cliente: ${o.cliente_nome || '—'} · ${o.distrito || ''}`,
                      meta: o.cliente_nif ? `NIF Cliente ${o.cliente_nif}` : '',
                      badge: st === 'concluida' ? 'Concluída' : st === 'a_iniciar' ? 'A Iniciar' : 'Em Andamento',
                      route,
                    });
                  });
                })
                .catch(() => {})
            );

            tasks.push(
              supabaseAdmin
                .schema('operacional')
                .from('faturas_obras')
                .select('id, codigo_fatura, obra_id, numero_fatura, fornecedor, fornecedor_nif, categoria, valor, data_fatura')
                .or(
                  `numero_fatura.ilike.${pattern},fornecedor.ilike.${pattern},fornecedor_nif.ilike.${pattern},categoria.ilike.${pattern},codigo_fatura.ilike.${pattern}`
                )
                .order('data_fatura', { ascending: false })
                .limit(6)
                .then(async ({ data }) => {
                  if (!Array.isArray(data) || data.length === 0) return;
                  const obraIds = [...new Set(data.map((f) => f.obra_id).filter(Boolean))];
                  let obraMap = new Map();
                  if (obraIds.length > 0) {
                    const { data: obs } = await supabaseAdmin
                      .schema('operacional')
                      .from('obras')
                      .select('id, codigo_obra, nome_obra, estado')
                      .in('id', obraIds);
                    obraMap = new Map((obs || []).map((o) => [o.id, o]));
                  }
                  data.forEach((fo) => {
                    const ob = obraMap.get(fo.obra_id);
                    const st = ob?.estado || 'em_andamento';
                    const route = st === 'concluida' ? 'op-concluidas' : st === 'a_iniciar' ? 'op-iniciar' : 'op-andamento';
                    results.push({
                      group: 'invoices',
                      groupLabel: 'Faturas de Obras',
                      id: fo.codigo_fatura || fo.id,
                      targetId: ob?.codigo_obra || fo.obra_id,
                      projectId: ob?.codigo_obra || fo.obra_id,
                      title: `Fatura #${fo.numero_fatura || fo.codigo_fatura} — ${fo.fornecedor || 'Fornecedor'}`,
                      subtitle: ob ? `${ob.codigo_obra} — ${ob.nome_obra}` : fo.categoria || 'Fatura de Obra',
                      meta: [fo.fornecedor_nif ? `NIF ${fo.fornecedor_nif}` : '', fo.data_fatura ? String(fo.data_fatura).slice(0, 10) : ''].filter(Boolean).join(' · '),
                      badge: canDashValores || hasModuleAction(ctx.profile, 'op_obras', 'valores') ? `€ ${(Number(fo.valor) || 0).toFixed(2)}` : 'Fatura',
                      route,
                    });
                  });
                })
                .catch(() => {})
            );
          }

          if (canRecibosVer) {
            tasks.push(
              supabaseAdmin
                .schema('rh')
                .from('recibos_vencimento')
                .select('id, codigo_recibo, periodo, total_liquido, estado_pagamento, funcionario_id')
                .or(`codigo_recibo.ilike.${pattern},periodo.ilike.${pattern},notas.ilike.${pattern}`)
                .order('criado_em', { ascending: false })
                .limit(6)
                .then(async ({ data }) => {
                  if (!Array.isArray(data) || data.length === 0) return;
                  const empIds = [...new Set(data.map((r) => r.funcionario_id).filter(Boolean))];
                  let empMap = new Map();
                  if (empIds.length > 0) {
                    const { data: emps } = await supabaseAdmin
                      .schema('rh')
                      .from('funcionarios')
                      .select('id, codigo_interno, nome_completo')
                      .in('id', empIds);
                    empMap = new Map((emps || []).map((e) => [e.id, e]));
                  }
                  data.forEach((rec) => {
                    const emp = empMap.get(rec.funcionario_id);
                    results.push({
                      group: 'payslips',
                      groupLabel: 'Recibos de Vencimento',
                      id: rec.codigo_recibo || rec.id,
                      targetId: rec.codigo_recibo || rec.id,
                      employeeId: emp?.codigo_interno || rec.funcionario_id,
                      month: rec.periodo || '',
                      title: `Recibo ${rec.periodo || ''} — ${emp?.nome_completo || 'Colaborador'}`,
                      subtitle: `Código ${rec.codigo_recibo || rec.id}`,
                      meta: rec.estado_pagamento || '',
                      badge: `€ ${(Number(rec.total_liquido) || 0).toFixed(2)}`,
                      route: 'rh-recibos',
                    });
                  });
                })
                .catch(() => {})
            );
          }

          if (canDashValores || canOpValores) {
            tasks.push(
              supabaseAdmin
                .schema('operacional')
                .from('caixa_movimentos')
                .select('codigo_movimento, tipo, categoria, descricao, valor, data_movimento, periodo, obra_codigo')
                .or(`descricao.ilike.${pattern},categoria.ilike.${pattern},obra_codigo.ilike.${pattern},observacoes.ilike.${pattern}`)
                .order('data_movimento', { ascending: false })
                .limit(6)
                .then(({ data }) => {
                  (data || []).forEach((m) => {
                    results.push({
                      group: 'cash',
                      groupLabel: 'Movimentos de Caixa',
                      id: m.codigo_movimento,
                      targetId: m.codigo_movimento,
                      title: m.descricao,
                      subtitle: `${m.categoria} · ${m.data_movimento ? String(m.data_movimento).slice(0, 10) : ''}`,
                      meta: m.obra_codigo || '',
                      badge: `${m.tipo === 'entrada' ? '+' : '-'} € ${(Number(m.valor) || 0).toFixed(2)}`,
                      route: 'relatorios-avancados',
                    });
                  });
                })
                .catch(() => {})
            );
          }

          if (canRhCandidates) {
            tasks.push(
              supabaseAdmin
                .schema('rh')
                .from('candidaturas')
                .select('codigo_candidatura, nome_completo, email, area_especialidade, estado')
                .or(`nome_completo.ilike.${pattern},email.ilike.${pattern},area_especialidade.ilike.${pattern},codigo_candidatura.ilike.${pattern}`)
                .limit(5)
                .then(({ data }) => {
                  (data || []).forEach((c) => {
                    results.push({
                      group: 'candidates',
                      groupLabel: 'Candidaturas',
                      id: c.codigo_candidatura,
                      targetId: c.codigo_candidatura,
                      title: c.nome_completo,
                      subtitle: `${c.area_especialidade || 'Candidato'} · ${c.email || ''}`,
                      meta: c.codigo_candidatura,
                      badge: c.estado || 'Nova',
                      route: 'rh-candidaturas',
                    });
                  });
                })
                .catch(() => {})
            );
          }

          await Promise.all(tasks);
          res.status(200).json({ query: rawQuery, results });
          return;
        }

        // ── FUNCIONÁRIOS (POST / PUT / DELETE) ───────────────────────────────
        if (req.method === 'POST' && requestPath === '/api/erp/employees') {
          if (!hasModuleAction(ctx.profile, 'rh_funcionarios', 'criar')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para adicionar funcionários.' });
            return;
          }
          const canEditSalary = hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados');
          const safeCode = sanitizeCode(req.body?.id);
          if (safeCode && !hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar')) {
            const existsId = await resolveRhEmployeeUuid(supabaseAdmin, safeCode);
            if (existsId) {
              res.status(409).json({
                error: 'EMPLOYEE_ALREADY_EXISTS',
                message: 'Já existe um colaborador registado com este código interno.',
              });
              return;
            }
          }
          const rawEmp = applyEmployeeSalaryRules(req.body, canEditSalary);
          const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_employee', {
            p_payload: rawEmp,
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'EMPLOYEE_SAVE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível guardar os dados do funcionário.', 'EMPLOYEE_SAVE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.funcionarios',
            acao: 'CRIAR_FUNCIONARIO',
            entidadeId: data?.id,
          });
          res.status(201).json(canEditSalary ? data : redactEmployeeRecord(data || {}));
          return;
        }

        const empMatch = requestPath.match(/^\/api\/erp\/employees\/([^/]+)$/);
        if (empMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
          const empCode = sanitizeCode(decodeURIComponent(empMatch[1]));
          if (!empCode) {
            res.status(400).json({ error: 'INVALID_EMPLOYEE_CODE', message: 'Identificador de colaborador inválido.' });
            return;
          }
          if (req.method === 'PUT') {
            const canEditCadastro = hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar');
            const canEditSalary = hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados');
            if (!canEditCadastro && !canEditSalary) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para editar dados ou condições salariais de funcionários.' });
              return;
            }
            let empPayload = { ...(req.body || {}), id: empCode };
            if (!canEditSalary || !canEditCadastro) {
              const { data: rhSnap } = await supabaseAdmin.rpc('spark_erp_snapshot', {
                p_include_rh: true,
                p_include_payslips: false,
                p_include_projects: false,
              });
              const existingEmp = (rhSnap?.employees || []).find((e) => e.id === empCode);
              if (!existingEmp) {
                res.status(404).json({ error: 'EMPLOYEE_NOT_FOUND', message: 'Colaborador não encontrado.' });
                return;
              }
              if (!canEditCadastro) {
                empPayload = {
                  ...empPayload,
                  name: existingEmp.name,
                  role: existingEmp.role,
                  department: existingEmp.department,
                  nif: existingEmp.nif || '',
                  niss: existingEmp.niss || '',
                  cc: existingEmp.cc || '',
                  phone: existingEmp.phone || '',
                  email: existingEmp.email || '',
                  address: existingEmp.address || '',
                  contractType: existingEmp.contractType || 'Sem Termo',
                  admissionDate: existingEmp.admissionDate || '',
                  status: existingEmp.status || 'ativo',
                  notes: existingEmp.notes || '',
                };
              }
              if (!canEditSalary) {
                empPayload = {
                  ...empPayload,
                  remunerationType: existingEmp.remunerationType || 'mensal',
                  baseSalary: existingEmp.baseSalary ?? 0,
                  dailyRate: existingEmp.dailyRate ?? 0,
                  hourlyRate: existingEmp.hourlyRate ?? 0,
                  ssPercentage: existingEmp.ssPercentage ?? 11,
                  mealAllowance: existingEmp.mealAllowance ?? 0,
                  offPayrollType: existingEmp.offPayrollType || 'mensal',
                  offPayrollAmount: existingEmp.offPayrollAmount ?? 0,
                  iban: existingEmp.iban || '',
                  twelfths: existingEmp.twelfths || 'Não',
                  twelfthsVacationManual: existingEmp.twelfthsVacationManual ?? 0,
                  twelfthsChristmasManual: existingEmp.twelfthsChristmasManual ?? 0,
                };
              }
            }
            if (canEditSalary) {
              empPayload = applyEmployeeSalaryRules(empPayload, true);
            }
            const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_employee', {
              p_payload: empPayload,
              p_actor: ctx.authUser.id,
            });
            if (error) {
              res.status(400).json({
                error: 'EMPLOYEE_UPDATE_ERROR',
                message: formatUserSafeError(error, 'Não foi possível atualizar os dados do funcionário.', 'EMPLOYEE_UPDATE_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.funcionarios',
              acao: 'EDITAR_FUNCIONARIO',
              entidadeId: empCode,
            });
            res.status(200).json(canEditSalary ? data : redactEmployeeRecord(data || {}));
            return;
          }

          if (!hasModuleAction(ctx.profile, 'rh_funcionarios', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para eliminar funcionários.' });
            return;
          }
          let medicalExamPaths = [];
          try {
            const resolvedEmpUuid = await resolveRhEmployeeUuid(supabaseAdmin, empCode);
            if (resolvedEmpUuid) {
              const { data: exRows } = await supabaseAdmin
                .schema('rh')
                .from('funcionarios_exames_medicos')
                .select('caminho_storage')
                .eq('funcionario_id', resolvedEmpUuid);
              medicalExamPaths = (exRows || []).map((r) => r.caminho_storage).filter(Boolean);
            }
          } catch {
            // Ignora caso tabela ainda não exista
          }
          const { data: contractPaths, error } = await supabaseAdmin.rpc('spark_erp_delete_employee', { p_code: empCode });
          if (error) {
            res.status(400).json({
              error: 'EMPLOYEE_DELETE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível excluir o funcionário.', 'EMPLOYEE_DELETE_ERROR'),
            });
            return;
          }
          if (Array.isArray(contractPaths) && contractPaths.length > 0) {
            await supabaseAdmin.storage.from('contratos-funcionarios').remove(contractPaths).catch(() => {});
          }
          if (medicalExamPaths.length > 0) {
            await supabaseAdmin.storage.from('exames-medicos-funcionarios').remove(medicalExamPaths).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.funcionarios',
            acao: 'EXCLUIR_FUNCIONARIO',
            entidadeId: empCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── ASSIDUIDADE (PUT /api/erp/attendance) ────────────────────────────
        if (req.method === 'PUT' && requestPath === '/api/erp/attendance') {
          if (!hasModuleAction(ctx.profile, 'rh_funcionarios', 'assiduidade')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para registar assiduidade.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          if (!isValidISODate(body.dateISO)) {
            res.status(400).json({ error: 'INVALID_DATE', message: 'Indique uma data válida no formato AAAA-MM-DD.' });
            return;
          }
          const satBonusVal = normalizeFiniteMoney(body.saturdayBonus, { min: 0, max: 10000, fallback: 0 });
          const hoursVal = normalizeFiniteMoney(body.hours, { min: 0, max: 24, fallback: 8 });
          if (satBonusVal === null || hoursVal === null) {
            res.status(400).json({ error: 'INVALID_ATTENDANCE_VALUE', message: 'Horas ou prémio de sábado inválidos.' });
            return;
          }
          const canPayBonus =
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos') ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados');
          if (satBonusVal > 0 && !canPayBonus) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para atribuir prémios remuneratórios de sábado.' });
            return;
          }
          const satBonus = canPayBonus ? satBonusVal : 0;
          const satTaxMode = body.saturdayTaxMode === 'recibo_ss' ? 'recibo_ss' : 'por_fora';

          if (body.action === 'mark_all_present') {
            let { error } = await supabaseAdmin.rpc('spark_erp_mark_all_present', {
              p_date: String(body.dateISO).trim(),
              p_actor: ctx.authUser.id,
              p_saturday_bonus: satBonus,
              p_saturday_tax_mode: satTaxMode,
            });
            if (error && String(error.message || '').includes('spark_erp_mark_all_present')) {
              const fb = await supabaseAdmin.rpc('spark_erp_mark_all_present', {
                p_date: String(body.dateISO).trim(),
                p_actor: ctx.authUser.id,
              });
              error = fb.error;
            }
            if (error) {
              res.status(400).json({
                error: 'ATTENDANCE_BATCH_ERROR',
                message: formatUserSafeError(error, 'Não foi possível registar as presenças em lote.', 'ATTENDANCE_BATCH_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.assiduidade',
              acao: 'MARCAR_PRESENCAS_EM_LOTE',
              entidadeId: String(body.dateISO).trim(),
              detalhes: { saturdayBonus: satBonus, saturdayTaxMode: satTaxMode },
            });
          } else {
            const empCode = sanitizeCode(body.employeeId, 64);
            if (!empCode) {
              res.status(400).json({ error: 'MISSING_EMPLOYEE', message: 'Identificador de colaborador inválido.' });
              return;
            }
            let { error } = await supabaseAdmin.rpc('spark_erp_set_attendance', {
              p_emp_code: empCode,
              p_date: String(body.dateISO).trim(),
              p_status: cleanText(body.status || '', 32),
              p_note: cleanText(body.note || '', 500),
              p_actor: ctx.authUser.id,
              p_hours: hoursVal,
              p_saturday_bonus: satBonus,
              p_saturday_tax_mode: satTaxMode,
            });
            if (error && String(error.message || '').includes('spark_erp_set_attendance')) {
              const fb = await supabaseAdmin.rpc('spark_erp_set_attendance', {
                p_emp_code: empCode,
                p_date: String(body.dateISO).trim(),
                p_status: cleanText(body.status || '', 32),
                p_note: cleanText(body.note || '', 500),
                p_actor: ctx.authUser.id,
                p_hours: hoursVal,
              });
              error = fb.error;
            }
            if (error) {
              res.status(400).json({
                error: 'ATTENDANCE_SAVE_ERROR',
                message: formatUserSafeError(error, 'Não foi possível guardar o registo de assiduidade.', 'ATTENDANCE_SAVE_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.assiduidade',
              acao: 'REGISTAR_ASSIDUIDADE',
              entidadeId: `${empCode}:${String(body.dateISO).trim()}`,
              detalhes: { status: cleanText(body.status || '', 32), hours: hoursVal, saturdayBonus: satBonus },
            });
          }
          res.status(200).json({ ok: true });
          return;
        }

        // ── CAIXA DA EMPRESA (MOVIMENTOS MANUAIS & SALDO INICIAL) ────────────
        if (req.method === 'PUT' && requestPath === '/api/erp/cash-opening') {
          const canCash =
            hasModuleAction(ctx.profile, 'op_obras', 'pagamentos') ||
            hasModuleAction(ctx.profile, 'rh_recibos', 'emitir');
          if (!canCash) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para atualizar o saldo de abertura do caixa.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const openingBalance = normalizeFiniteMoney(body.openingBalance, { min: 0, max: 1e9, fallback: null });
          if (openingBalance === null) {
            res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Indique um saldo inicial válido igual ou superior a € 0,00.' });
            return;
          }
          const openingNote = cleanText(body.openingNote || '', 500);
          const { data, error } = await supabaseAdmin.rpc('spark_erp_set_cash_opening', {
            p_saldo: openingBalance,
            p_nota: openingNote || null,
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'CASH_OPENING_ERROR',
              message: formatUserSafeError(error, 'Não foi possível guardar o saldo de abertura do caixa.', 'CASH_OPENING_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'tesouraria.caixa',
            acao: 'ATUALIZAR_SALDO_INICIAL',
            entidadeId: 'principal',
            detalhes: { openingBalance },
          });
          res.status(200).json(data);
          return;
        }

        if (req.method === 'POST' && requestPath === '/api/erp/cash-movements') {
          const canCash =
            hasModuleAction(ctx.profile, 'op_obras', 'pagamentos') ||
            hasModuleAction(ctx.profile, 'rh_recibos', 'emitir');
          if (!canCash) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para registar movimentos de caixa.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const amount = normalizeFiniteMoney(body.amount, { min: 0.01, max: 1e9, fallback: null });
          const movDate = body.date ? String(body.date).trim() : new Date().toISOString().slice(0, 10);
          if (amount === null || !isValidISODate(movDate)) {
            res.status(400).json({ error: 'INVALID_CASH_MOVEMENT', message: 'Indique uma data válida e um valor superior a € 0,00.' });
            return;
          }
          const allowedTaxModes = new Set(['geral', 'por_fora', 'recibo_ss', 'fatura', 'misto', 'adiantamento']);
          const movPayload = {
            id: sanitizeCode(body.id, 64) || `CX-${Date.now()}`,
            type: body.type === 'entrada' ? 'entrada' : 'saida',
            category: cleanText(body.category || 'Movimento Geral', 80),
            date: movDate,
            month: isValidYearMonth(body.month) ? String(body.month).trim() : movDate.slice(0, 7),
            description: cleanText(body.description || 'Movimento de Caixa', 240),
            amount,
            taxMode: allowedTaxModes.has(body.taxMode) ? body.taxMode : 'geral',
            projectId: sanitizeCode(body.projectId, 64) || '',
            employeeId: sanitizeCode(body.employeeId, 64) || '',
            notes: cleanText(body.notes || '', 500),
          };
          const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_cash_movement', {
            p_payload: movPayload,
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'CASH_MOVEMENT_ERROR',
              message: formatUserSafeError(error, 'Não foi possível guardar o movimento de caixa na base de dados.', 'CASH_MOVEMENT_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'tesouraria.caixa',
            acao: 'REGISTAR_MOVIMENTO_CAIXA',
            entidadeId: data?.id || movPayload.id,
            detalhes: { type: movPayload.type, category: movPayload.category, amount },
          });
          res.status(201).json(data);
          return;
        }

        const cashMatch = requestPath.match(/^\/api\/erp\/cash-movements\/([^/]+)$/);
        if (cashMatch && req.method === 'DELETE') {
          const canCash =
            hasModuleAction(ctx.profile, 'op_obras', 'pagamentos') ||
            hasModuleAction(ctx.profile, 'rh_recibos', 'excluir');
          if (!canCash) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para eliminar movimentos de caixa.' });
            return;
          }
          const movCode = sanitizeCode(decodeURIComponent(cashMatch[1]), 64);
          if (!movCode) {
            res.status(400).json({ error: 'INVALID_MOVEMENT_ID', message: 'Identificador de movimento inválido.' });
            return;
          }
          const { error } = await supabaseAdmin.rpc('spark_erp_delete_cash_movement', { p_code: movCode });
          if (error) {
            res.status(400).json({
              error: 'CASH_DELETE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível eliminar o movimento de caixa.', 'CASH_DELETE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'tesouraria.caixa',
            acao: 'EXCLUIR_MOVIMENTO_CAIXA',
            entidadeId: movCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── ADIANTAMENTOS DE ORDENADO (POST / DELETE) ────────────────────────
        if (req.method === 'POST' && requestPath === '/api/erp/employee-advances') {
          const canAdvance = hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos');
          if (!canAdvance) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para consultar ou registar adiantamentos salariais.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const empId = sanitizeCode(body.employeeId, 64);
          const amount = normalizeFiniteMoney(body.amount, { min: 0.01, max: 1e7, fallback: null });
          const advDate = body.date ? String(body.date).trim() : new Date().toISOString().slice(0, 10);
          const advMonth = body.month ? String(body.month).trim() : advDate.slice(0, 7);
          if (!empId || amount === null || !isValidISODate(advDate) || !isValidYearMonth(advMonth)) {
            res.status(400).json({
              error: 'INVALID_ADVANCE_PAYLOAD',
              message: 'Indique o colaborador, uma data válida e um adiantamento superior a € 0,00.',
            });
            return;
          }
          const advPayload = {
            id: sanitizeCode(body.id, 64) || `ADT-${Date.now()}`,
            employeeId: empId,
            month: advMonth,
            date: advDate,
            amount,
            notes: cleanText(body.notes || 'Adiantamento de ordenado', 500),
          };
          const { data, error } = await supabaseAdmin.rpc('spark_erp_add_advance', {
            p_payload: advPayload,
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'ADVANCE_SAVE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível registar o adiantamento salarial.', 'ADVANCE_SAVE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.adiantamentos',
            acao: 'ADIANTAMENTO_ORDENADO',
            entidadeId: data?.id || advPayload.id,
            detalhes: { employeeId: empId, month: advMonth, amount },
          });
          res.status(201).json(data);
          return;
        }

        const advMatch = requestPath.match(/^\/api\/erp\/employee-advances\/([^/]+)$/);
        if (advMatch && req.method === 'DELETE') {
          const canDelAdv = hasModuleAction(ctx.profile, 'rh_funcionarios', 'pagamentos');
          if (!canDelAdv) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover adiantamentos.' });
            return;
          }
          const advCode = sanitizeCode(decodeURIComponent(advMatch[1]), 64);
          if (!advCode) {
            res.status(400).json({ error: 'INVALID_ADVANCE_ID', message: 'Identificador de adiantamento inválido.' });
            return;
          }
          const { error } = await supabaseAdmin.rpc('spark_erp_delete_advance', { p_code: advCode });
          if (error) {
            res.status(400).json({
              error: 'ADVANCE_DELETE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível remover o adiantamento salarial.', 'ADVANCE_DELETE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.adiantamentos',
            acao: 'EXCLUIR_ADIANTAMENTO',
            entidadeId: advCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── CONTRATOS DE TRABALHO EM PDF (rh.funcionarios_contratos) ────────
        if (req.method === 'POST' && requestPath === '/api/erp/employee-contracts') {
          const canManageEmpContract =
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'criar') ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar');
          if (!canManageEmpContract) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para anexar contratos de funcionários.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const employeeId = sanitizeCode(body.employeeId, 64);
          const title = cleanText(body.title || 'Contrato de Trabalho', 200);
          if (!employeeId) {
            res.status(400).json({ error: 'MISSING_EMPLOYEE', message: 'Indique o funcionário associado ao contrato.' });
            return;
          }

          const ctrCode = sanitizeCode(body.id, 64) || `CTRF-${Date.now()}`;
          let storagePath = null;
          let fileName = null;
          let mime = null;
          let fileSize = 0;

          if (body.fileBase64) {
            const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
              bucket: 'contratos-funcionarios',
              folderParts: [employeeId],
              recordCode: ctrCode,
              rawBase64: body.fileBase64,
              fileName: body.fileName || `${ctrCode}.pdf`,
              formatUserSafeError,
            });
            if (uploaded.errorCode) {
              res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
              return;
            }
            ({ storagePath, fileName, mime, fileSize } = uploaded);
          }

          const { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_upsert_employee_contract', {
            p_payload: {
              id: ctrCode,
              employeeId,
              title,
              contractType: cleanText(body.contractType || 'Sem Termo', 80),
              contractDate: isValidISODate(body.contractDate) ? String(body.contractDate).trim() : null,
              notes: cleanText(body.notes || '', 800),
              fileName,
              fileType: mime,
              fileSize,
              storagePath,
            },
            p_actor: ctx.authUser.id,
          });

          if (dbErr) {
            if (storagePath) {
              await supabaseAdmin.storage.from('contratos-funcionarios').remove([storagePath]).catch(() => {});
            }
            res.status(400).json({
              error: 'EMP_CONTRACT_SAVE_ERROR',
              message: formatUserSafeError(dbErr, 'Não foi possível guardar os dados do contrato.', 'EMP_CONTRACT_SAVE_ERROR'),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.contratos',
            acao: 'ANEXAR_CONTRATO_FUNCIONARIO',
            entidadeId: metaRow?.id || ctrCode,
            detalhes: { employeeId, title, hasFile: Boolean(storagePath) },
          });

          res.status(201).json(metaRow);
          return;
        }

        const empCtrFileMatch = requestPath.match(/^\/api\/erp\/employee-contracts\/([^/]+)\/file$/);
        if (empCtrFileMatch && req.method === 'GET') {
          const canReadContracts =
            canRhVer &&
            (hasModuleAction(ctx.profile, 'rh_funcionarios', 'ordenados') ||
              hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar') ||
              hasModuleAction(ctx.profile, 'rh_funcionarios', 'criar'));
          if (!canReadContracts) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar contratos de funcionários.' });
            return;
          }
          const ctrCode = sanitizeCode(decodeURIComponent(empCtrFileMatch[1]), 64);
          if (!ctrCode) {
            res.status(400).json({ error: 'INVALID_CONTRACT_ID', message: 'Identificador de contrato inválido.' });
            return;
          }
          const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_employee_contract_file', {
            p_code: ctrCode,
          });
          if (metaErr) {
            res.status(404).json({ error: 'CONTRACT_FILE_NOT_FOUND', message: 'Documento do contrato não encontrado.' });
            return;
          }
          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'contratos-funcionarios',
            meta,
            notFoundCode: 'CONTRACT_FILE_NOT_FOUND',
            notFoundMsg: 'Documento do contrato não encontrado.',
            readErrorMsg: 'Não foi possível transferir o contrato.',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.contratos',
              acao: 'DESCARREGAR_CONTRATO_FUNCIONARIO',
              entidadeId: ctrCode,
            },
            writeAuditLog,
          });
          return;
        }

        const empCtrMatch = requestPath.match(/^\/api\/erp\/employee-contracts\/([^/]+)$/);
        if (empCtrMatch && req.method === 'DELETE') {
          const canDeleteEmpCtr =
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'excluir') ||
            hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar');
          if (!canDeleteEmpCtr) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover contratos de funcionários.' });
            return;
          }
          const ctrCode = sanitizeCode(decodeURIComponent(empCtrMatch[1]), 64);
          if (!ctrCode) {
            res.status(400).json({ error: 'INVALID_CONTRACT_ID', message: 'Identificador de contrato inválido.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_employee_contract', {
            p_code: ctrCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'EMP_CONTRACT_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o contrato do funcionário.', 'EMP_CONTRACT_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('contratos-funcionarios').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.contratos',
            acao: 'EXCLUIR_CONTRATO_FUNCIONARIO',
            entidadeId: ctrCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── RECIBOS DE VENCIMENTO (POST / PUT / DELETE) ──────────────────────
        if (req.method === 'POST' && requestPath === '/api/erp/payslips') {
          if (!hasModuleAction(ctx.profile, 'rh_recibos', 'emitir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para emitir vencimentos.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
          const empCode = sanitizeCode(body.employeeId, 64);
          if (!empCode || (body.month && !isValidYearMonth(body.month))) {
            res.status(400).json({ error: 'INVALID_PAYSLIP_PAYLOAD', message: 'Indique o colaborador e um mês válido (AAAA-MM).' });
            return;
          }
          for (const key of ['baseSalary', 'grossSalary', 'netSalary', 'offPayroll', 'mealAllowanceTotal', 'ssDiscount', 'irsDiscount', 'advancesDiscount']) {
            if (body[key] !== undefined && body[key] !== null && body[key] !== '') {
              const parsed = normalizeFiniteMoney(body[key], { min: 0, max: 1e7, fallback: null });
              if (parsed === null) {
                res.status(400).json({ error: 'INVALID_PAYSLIP_AMOUNT', message: 'Um ou mais valores do recibo de vencimento são inválidos.' });
                return;
              }
              body[key] = parsed;
            }
          }
          body.employeeId = empCode;
          let { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_payslip', {
            p_payload: body,
            p_actor: ctx.authUser.id,
          });
          if (error && isOnConflictConstraintError(error)) {
            const fb = await upsertPayslipFallback(supabaseAdmin, body, ctx.authUser.id);
            data = fb.data;
            error = fb.error;
          }
          if (error) {
            res.status(400).json({
              error: 'PAYSLIP_SAVE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível registar o vencimento na base de dados.', 'PAYSLIP_SAVE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.recibos',
            acao: 'EMITIR_VENCIMENTO',
            entidadeId: data?.id,
          });
          res.status(201).json(data);
          return;
        }

        const payMatch = requestPath.match(/^\/api\/erp\/payslips\/([^/]+)$/);
        if (payMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
          const payCode = sanitizeCode(decodeURIComponent(payMatch[1]), 64);
          if (!payCode) {
            res.status(400).json({ error: 'INVALID_PAYSLIP_ID', message: 'Identificador de vencimento inválido.' });
            return;
          }
          if (req.method === 'PUT') {
            if (!hasModuleAction(ctx.profile, 'rh_recibos', 'emitir')) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para editar vencimentos.' });
              return;
            }
            const body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
            if (body.month && !isValidYearMonth(body.month)) {
              res.status(400).json({ error: 'INVALID_MONTH', message: 'Formato de mês inválido.' });
              return;
            }
            for (const key of ['baseSalary', 'grossSalary', 'netSalary', 'offPayroll', 'mealAllowanceTotal', 'ssDiscount', 'irsDiscount', 'advancesDiscount']) {
              if (body[key] !== undefined && body[key] !== null && body[key] !== '') {
                const parsed = normalizeFiniteMoney(body[key], { min: 0, max: 1e7, fallback: null });
                if (parsed === null) {
                  res.status(400).json({ error: 'INVALID_PAYSLIP_AMOUNT', message: 'Um ou mais valores do recibo de vencimento são inválidos.' });
                  return;
                }
                body[key] = parsed;
              }
            }
            let { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_payslip', {
              p_payload: { ...body, id: payCode },
              p_actor: ctx.authUser.id,
            });
            if (error && isOnConflictConstraintError(error)) {
              const fb = await upsertPayslipFallback(
                supabaseAdmin,
                { ...body, id: payCode },
                ctx.authUser.id
              );
              data = fb.data;
              error = fb.error;
            }
            if (error) {
              res.status(400).json({
                error: 'PAYSLIP_UPDATE_ERROR',
                message: formatUserSafeError(error, 'Não foi possível atualizar o vencimento na base de dados.', 'PAYSLIP_UPDATE_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.recibos',
              acao: 'EDITAR_VENCIMENTO',
              entidadeId: payCode,
            });
            res.status(200).json(data);
            return;
          }

          if (!hasModuleAction(ctx.profile, 'rh_recibos', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para eliminar vencimentos.' });
            return;
          }
          const { error } = await supabaseAdmin.rpc('spark_erp_delete_payslip', { p_code: payCode });
          if (error) {
            res.status(400).json({
              error: 'PAYSLIP_DELETE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível eliminar o vencimento da base de dados.', 'PAYSLIP_DELETE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.recibos',
            acao: 'EXCLUIR_VENCIMENTO',
            entidadeId: payCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── ANEXOS DE RECIBOS (Arquivo Privado + rh.recibos_anexados) ────────
        if (req.method === 'POST' && requestPath === '/api/erp/attachments') {
          if (!hasModuleAction(ctx.profile, 'rh_recibos', 'anexar')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para anexar recibos.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const employeeId = sanitizeCode(body.employeeId, 64);
          const month = isValidYearMonth(body.month) ? String(body.month).trim() : '';
          if (!employeeId || !month) {
            res.status(400).json({ error: 'INVALID_ATTACHMENT_PAYLOAD', message: 'Indique o colaborador e um mês válido (AAAA-MM).' });
            return;
          }
          const fileCode = sanitizeCode(body.id, 64) || `ATT-${Date.now()}`;
          const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
            bucket: 'recibos-vencimentos',
            folderParts: [employeeId, month],
            recordCode: fileCode,
            rawBase64: body.fileBase64,
            fileName: body.fileName || 'recibo.pdf',
            formatUserSafeError,
          });
          if (uploaded.errorCode) {
            res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
            return;
          }

          const attachmentPayload = {
            id: fileCode,
            employeeId,
            month,
            payslipId: sanitizeCode(body.payslipId, 64) || null,
            fileName: uploaded.fileName,
            fileType: uploaded.mime,
            fileSize: uploaded.fileSize,
            storagePath: uploaded.storagePath,
          };

          let { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_add_attachment', {
            p_payload: attachmentPayload,
            p_actor: ctx.authUser.id,
          });

          if (dbErr && isOnConflictConstraintError(dbErr)) {
            const fb = await addAttachmentFallback(supabaseAdmin, attachmentPayload, ctx.authUser.id);
            metaRow = fb.data;
            dbErr = fb.error;
          }

          if (dbErr) {
            await supabaseAdmin.storage.from('recibos-vencimentos').remove([uploaded.storagePath]).catch(() => {});
            res.status(400).json({
              error: 'ATTACHMENT_META_ERROR',
              message: formatUserSafeError(dbErr, 'Não foi possível anexar o recibo na base de dados.', 'ATTACHMENT_META_ERROR'),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.recibos',
            acao: 'ANEXAR_RECIBO',
            entidadeId: fileCode,
            detalhes: { employeeId, month, fileName: uploaded.fileName },
          });

          res.status(201).json(metaRow);
          return;
        }

        const attMatch = requestPath.match(/^\/api\/erp\/attachments\/([^/]+)$/);
        if (attMatch && (req.method === 'GET' || req.method === 'DELETE')) {
          const attCode = sanitizeCode(decodeURIComponent(attMatch[1]), 64);
          if (!attCode) {
            res.status(400).json({ error: 'INVALID_ATTACHMENT_ID', message: 'Identificador de anexo inválido.' });
            return;
          }
          if (req.method === 'GET') {
            if (!canRecibosVer) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar recibos.' });
              return;
            }
            const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_attachment', {
              p_code: attCode,
            });
            if (metaErr) {
              res.status(404).json({ error: 'ATTACHMENT_NOT_FOUND', message: 'Ficheiro não encontrado.' });
              return;
            }
            await sendStorageFileDownload(supabaseAdmin, res, {
              bucket: 'recibos-vencimentos',
              meta,
              notFoundCode: 'ATTACHMENT_NOT_FOUND',
              notFoundMsg: 'Ficheiro não encontrado.',
              readErrorMsg: 'Não foi possível transferir o ficheiro.',
              auditContext: {
                userId: ctx.authUser.id,
                userEmail: ctx.authUser.email,
                modulo: 'rh.recibos',
                acao: 'DESCARREGAR_ANEXO_RECIBO',
                entidadeId: attCode,
              },
              writeAuditLog,
            });
            return;
          }

          if (!hasModuleAction(ctx.profile, 'rh_recibos', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover anexos.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_attachment', {
            p_code: attCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'ATTACHMENT_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o ficheiro anexo.', 'ATTACHMENT_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('recibos-vencimentos').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.recibos',
            acao: 'REMOVER_ANEXO',
            entidadeId: attCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── OBRAS, ORÇAMENTOS & PAGAMENTOS (POST / PUT / DELETE) ─────────────
        if (req.method === 'POST' && requestPath === '/api/erp/projects') {
          if (!hasModuleAction(ctx.profile, 'op_obras', 'criar')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para registar obras.' });
            return;
          }
          let projPayload = req.body && typeof req.body === 'object' ? { ...req.body } : {};
          const reqCode = sanitizeCode(projPayload.code || projPayload.id, 64);
          if (reqCode) {
            const { data: dupRow } = await supabaseAdmin
              .schema('operacional')
              .from('obras')
              .select('codigo_obra')
              .eq('codigo_obra', reqCode)
              .limit(1)
              .maybeSingle();
            if (dupRow && !hasModuleAction(ctx.profile, 'op_obras', 'editar')) {
              res.status(409).json({
                error: 'PROJECT_ALREADY_EXISTS',
                message: 'Já existe uma obra com esse código. Não tem permissão para a editar.',
              });
              return;
            }
          }
          const canEditValores = canOpValores;
          const canEditBudgets = canEditValores && hasModuleAction(ctx.profile, 'op_obras', 'orcamentos');
          const canEditPayments = canEditValores && hasModuleAction(ctx.profile, 'op_obras', 'pagamentos');
          if (!canEditBudgets) {
            projPayload = {
              ...projPayload,
              manualBudgetCap: 0,
              dailyRatePerWorker: 0,
              budget: { vatRate: 23, contingencyPct: 0, items: [] },
            };
          }
          if (!canEditPayments) {
            projPayload = { ...projPayload, payments: [] };
          }
          const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_project', {
            p_payload: projPayload,
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'PROJECT_CREATE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível criar a obra na base de dados.', 'PROJECT_CREATE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.obras',
            acao: 'CRIAR_OBRA',
            entidadeId: data?.id,
          });
          res.status(201).json(
            canEditValores
              ? data
              : { ...(data || {}), manualBudgetCap: 0, dailyRatePerWorker: 0, budget: { vatRate: 0, contingencyPct: 0, items: [] }, payments: [], _valuesRestricted: true }
          );
          return;
        }

        const projMatch = requestPath.match(/^\/api\/erp\/projects\/([^/]+)$/);
        if (projMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
          const projCode = sanitizeCode(decodeURIComponent(projMatch[1]), 64);
          if (!projCode) {
            res.status(400).json({ error: 'INVALID_PROJECT_ID', message: 'Identificador de obra inválido.' });
            return;
          }
          if (req.method === 'PUT') {
            let body = req.body && typeof req.body === 'object' ? { ...req.body } : {};
            const keys = Object.keys(body);
            const paymentsOnly = keys.length === 1 && keys[0] === 'payments';
            const canEditOp = hasModuleAction(ctx.profile, 'op_obras', 'editar');
            const canEditPayments =
              canOpValores &&
              (hasModuleAction(ctx.profile, 'op_obras', 'pagamentos') || canEditOp);
            const canEditBudgets =
              canOpValores &&
              (hasModuleAction(ctx.profile, 'op_obras', 'orcamentos') || canEditOp);
            const allowed = paymentsOnly ? canEditPayments : canEditOp;

            if (!allowed) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para atualizar esta obra.' });
              return;
            }
            const { data: opSnap, error: snapErr } = await supabaseAdmin.rpc('spark_erp_snapshot', {
              p_include_rh: false,
              p_include_payslips: false,
              p_include_projects: true,
            });
            if (snapErr) {
              res.status(500).json({ error: 'ERP_DB_READ_ERROR', message: 'Não foi possível validar os dados da obra.' });
              return;
            }
            const existingProj = (opSnap?.projects || []).find(
              (p) => p.id === projCode || p.code === projCode
            );
            if (!existingProj) {
              res.status(404).json({ error: 'PROJECT_NOT_FOUND', message: 'Obra não encontrada.' });
              return;
            }
            if (!canOpValores || !canEditBudgets) {
              body = {
                ...body,
                manualBudgetCap: existingProj.manualBudgetCap ?? 0,
                dailyRatePerWorker: existingProj.dailyRatePerWorker ?? 0,
                budget: existingProj.budget || { vatRate: 23, contingencyPct: 0, items: [] },
              };
            }
            if (!paymentsOnly && (!canOpValores || !canEditPayments)) {
              body = {
                ...body,
                payments: existingProj.payments || [],
              };
            }
            const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_project', {
              p_payload: { ...body, code: existingProj.code || projCode, id: projCode },
              p_actor: ctx.authUser.id,
            });
            if (error) {
              res.status(400).json({
                error: 'PROJECT_UPDATE_ERROR',
                message: formatUserSafeError(error, 'Não foi possível atualizar a obra na base de dados.', 'PROJECT_UPDATE_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'operacional.obras',
              acao: paymentsOnly ? 'ATUALIZAR_PAGAMENTOS_OBRA' : 'EDITAR_OBRA',
              entidadeId: projCode,
            });
            res.status(200).json(
              canOpValores
                ? data
                : { ...(data || {}), manualBudgetCap: 0, dailyRatePerWorker: 0, budget: { vatRate: 0, contingencyPct: 0, items: [] }, payments: [], _valuesRestricted: true }
            );
            return;
          }

          if (!hasModuleAction(ctx.profile, 'op_obras', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para eliminar obras.' });
            return;
          }
          const { error } = await supabaseAdmin.rpc('spark_erp_delete_project', { p_code: projCode });
          if (error) {
            res.status(400).json({
              error: 'PROJECT_DELETE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível eliminar a obra da base de dados.', 'PROJECT_DELETE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.obras',
            acao: 'EXCLUIR_OBRA',
            entidadeId: projCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── FATURAS DE COMPRA & MATERIAIS POR OBRA ────────────────────────────
        if (req.method === 'POST' && requestPath === '/api/erp/project-invoices') {
          if (!hasModuleAction(ctx.profile, 'op_obras', 'faturas')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para lançar faturas de obra.' });
            return;
          }

          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const projectId = sanitizeCode(body.projectId, 64);
          const supplier = cleanText(body.supplier || '', 180);
          const invoiceNumber = cleanText(body.invoiceNumber || '', 80);
          const amount = normalizeFiniteMoney(body.amount, { min: 0, max: 1e9, fallback: null });

          if (!projectId || !supplier || !invoiceNumber || amount === null) {
            res.status(400).json({
              error: 'INVALID_INVOICE_PAYLOAD',
              message: 'Preencha obra, fornecedor, número da fatura e um valor válido.',
            });
            return;
          }

          const invCode = sanitizeCode(body.id, 64) || `FAT-${Date.now()}`;
          let storagePath = null;
          let fileName = null;
          let mime = null;
          let fileSize = 0;

          if (body.fileBase64) {
            const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
              bucket: 'faturas-obras',
              folderParts: [projectId],
              recordCode: invCode,
              rawBase64: body.fileBase64,
              fileName: body.fileName || `${invoiceNumber}.pdf`,
              formatUserSafeError,
            });
            if (uploaded.errorCode) {
              res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
              return;
            }
            ({ storagePath, fileName, mime, fileSize } = uploaded);
          }

          const { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_upsert_invoice', {
            p_payload: {
              id: invCode,
              projectId,
              invoiceNumber,
              supplier,
              supplierNif: cleanText(body.supplierNif || '', 30),
              category: cleanText(body.category || 'Materiais de Construção', 100),
              invoiceDate: isValidISODate(body.invoiceDate) ? String(body.invoiceDate).trim() : null,
              amount,
              notes: cleanText(body.notes || '', 800),
              fileName,
              fileType: mime,
              fileSize,
              storagePath,
            },
            p_actor: ctx.authUser.id,
          });

          if (dbErr) {
            if (storagePath) {
              await supabaseAdmin.storage.from('faturas-obras').remove([storagePath]).catch(() => {});
            }
            res.status(400).json({
              error: 'INVOICE_SAVE_ERROR',
              message: formatUserSafeError(dbErr, 'Não foi possível registar a fatura da obra.', 'INVOICE_SAVE_ERROR'),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.faturas_obras',
            acao: 'LANCAR_FATURA_OBRA',
            entidadeId: metaRow?.id || invCode,
            detalhes: {
              projectId,
              invoiceNumber,
              supplier,
              amount,
              hasFile: Boolean(storagePath),
            },
          });

          res.status(201).json(metaRow);
          return;
        }

        const invFileMatch = requestPath.match(/^\/api\/erp\/project-invoices\/([^/]+)\/file$/);
        if (invFileMatch && req.method === 'GET') {
          if (!canOpVer || !canOpValores) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar valores ou faturas de obras.' });
            return;
          }
          const invCode = sanitizeCode(decodeURIComponent(invFileMatch[1]), 64);
          if (!invCode) {
            res.status(400).json({ error: 'INVALID_INVOICE_ID', message: 'Identificador de fatura inválido.' });
            return;
          }
          const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_invoice_file', {
            p_code: invCode,
          });
          if (metaErr) {
            res.status(404).json({ error: 'INVOICE_FILE_NOT_FOUND', message: 'Documento da fatura não encontrado.' });
            return;
          }
          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'faturas-obras',
            meta,
            notFoundCode: 'INVOICE_FILE_NOT_FOUND',
            notFoundMsg: 'Documento da fatura não encontrado.',
            readErrorMsg: 'Não foi possível transferir o ficheiro da fatura.',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'operacional.faturas_obras',
              acao: 'DESCARREGAR_FATURA_OBRA',
              entidadeId: invCode,
            },
            writeAuditLog,
          });
          return;
        }

        const invMatch = requestPath.match(/^\/api\/erp\/project-invoices\/([^/]+)$/);
        if (invMatch && req.method === 'DELETE') {
          const canDeleteInv =
            hasModuleAction(ctx.profile, 'op_obras', 'excluir') ||
            hasModuleAction(ctx.profile, 'op_obras', 'faturas');
          if (!canDeleteInv) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover faturas da obra.' });
            return;
          }
          const invCode = sanitizeCode(decodeURIComponent(invMatch[1]), 64);
          if (!invCode) {
            res.status(400).json({ error: 'INVALID_INVOICE_ID', message: 'Identificador de fatura inválido.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_invoice', {
            p_code: invCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'INVOICE_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover a fatura da obra.', 'INVOICE_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('faturas-obras').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.faturas_obras',
            acao: 'EXCLUIR_FATURA_OBRA',
            entidadeId: invCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── CONTRATOS DA OBRA (Ficheiros Privados) ────────────────────────────
        if (req.method === 'POST' && requestPath === '/api/erp/project-contracts') {
          const canManageContract =
            hasModuleAction(ctx.profile, 'op_obras', 'criar') ||
            hasModuleAction(ctx.profile, 'op_obras', 'editar');
          if (!canManageContract) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para anexar contratos de obra.' });
            return;
          }

          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const projectId = sanitizeCode(body.projectId, 64);
          const title = cleanText(body.title || '', 200);
          if (!projectId || !title) {
            res.status(400).json({
              error: 'INVALID_CONTRACT_PAYLOAD',
              message: 'Indique a obra e o título do contrato.',
            });
            return;
          }

          const ctrCode = sanitizeCode(body.id, 64) || `CTR-${Date.now()}`;
          let storagePath = null;
          let fileName = null;
          let mime = null;
          let fileSize = 0;

          if (body.fileBase64) {
            const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
              bucket: 'contratos-obras',
              folderParts: [projectId],
              recordCode: ctrCode,
              rawBase64: body.fileBase64,
              fileName: body.fileName || `${ctrCode}.pdf`,
              formatUserSafeError,
            });
            if (uploaded.errorCode) {
              res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
              return;
            }
            ({ storagePath, fileName, mime, fileSize } = uploaded);
          }

          const { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_upsert_contract', {
            p_payload: {
              id: ctrCode,
              projectId,
              title,
              contractNumber: cleanText(body.contractNumber || '', 80),
              contractDate: isValidISODate(body.contractDate) ? String(body.contractDate).trim() : null,
              notes: cleanText(body.notes || '', 800),
              fileName,
              fileType: mime,
              fileSize,
              storagePath,
            },
            p_actor: ctx.authUser.id,
          });

          if (dbErr) {
            if (storagePath) {
              await supabaseAdmin.storage.from('contratos-obras').remove([storagePath]).catch(() => {});
            }
            res.status(400).json({
              error: 'CONTRACT_SAVE_ERROR',
              message: formatUserSafeError(dbErr, 'Não foi possível guardar o contrato da obra.', 'CONTRACT_SAVE_ERROR'),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.contratos_obras',
            acao: 'ANEXAR_CONTRATO_OBRA',
            entidadeId: metaRow?.id || ctrCode,
            detalhes: { projectId, title, hasFile: Boolean(storagePath) },
          });

          res.status(201).json(metaRow);
          return;
        }

        const ctrFileMatch = requestPath.match(/^\/api\/erp\/project-contracts\/([^/]+)\/file$/);
        if (ctrFileMatch && req.method === 'GET') {
          if (!canOpVer || !canOpValores) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar contratos e valores de obra.' });
            return;
          }
          const ctrCode = sanitizeCode(decodeURIComponent(ctrFileMatch[1]), 64);
          if (!ctrCode) {
            res.status(400).json({ error: 'INVALID_CONTRACT_ID', message: 'Identificador de contrato inválido.' });
            return;
          }
          const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_contract_file', {
            p_code: ctrCode,
          });
          if (metaErr) {
            res.status(404).json({ error: 'CONTRACT_FILE_NOT_FOUND', message: 'Documento do contrato não encontrado.' });
            return;
          }
          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'contratos-obras',
            meta,
            notFoundCode: 'CONTRACT_FILE_NOT_FOUND',
            notFoundMsg: 'Documento do contrato não encontrado.',
            readErrorMsg: 'Não foi possível transferir o contrato.',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'operacional.contratos_obras',
              acao: 'DESCARREGAR_CONTRATO_OBRA',
              entidadeId: ctrCode,
            },
            writeAuditLog,
          });
          return;
        }

        const ctrMatch = requestPath.match(/^\/api\/erp\/project-contracts\/([^/]+)$/);
        if (ctrMatch && req.method === 'DELETE') {
          const canDeleteCtr =
            hasModuleAction(ctx.profile, 'op_obras', 'excluir') ||
            hasModuleAction(ctx.profile, 'op_obras', 'editar');
          if (!canDeleteCtr) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover contratos da obra.' });
            return;
          }
          const ctrCode = sanitizeCode(decodeURIComponent(ctrMatch[1]), 64);
          if (!ctrCode) {
            res.status(400).json({ error: 'INVALID_CONTRACT_ID', message: 'Identificador de contrato inválido.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_contract', {
            p_code: ctrCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'CONTRACT_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o contrato da obra.', 'CONTRACT_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('contratos-obras').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.contratos_obras',
            acao: 'EXCLUIR_CONTRATO_OBRA',
            entidadeId: ctrCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── RESPONSÁVEIS TÉCNICOS & CERTIFICADOS ─────────────────────────────
        const canManageResp =
          hasModuleAction(ctx.profile, 'op_obras', 'responsaveis') ||
          hasModuleAction(ctx.profile, 'op_obras', 'editar') ||
          hasModuleAction(ctx.profile, 'op_obras', 'criar');

        if (req.method === 'POST' && requestPath === '/api/erp/technical-managers') {
          if (!canManageResp) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para registar responsáveis técnicos.' });
            return;
          }
          const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_technical_manager', {
            p_payload: req.body || {},
            p_actor: ctx.authUser.id,
          });
          if (error) {
            res.status(400).json({
              error: 'TECH_MANAGER_SAVE_ERROR',
              message: formatUserSafeError(error, 'Não foi possível registar o responsável técnico.', 'TECH_MANAGER_SAVE_ERROR'),
            });
            return;
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.responsaveis_tecnicos',
            acao: 'CRIAR_RESPONSAVEL_TECNICO',
            entidadeId: data?.id,
            detalhes: { name: data?.name, professionalTitle: data?.professionalTitle },
          });
          res.status(201).json(data);
          return;
        }

        const techMatch = requestPath.match(/^\/api\/erp\/technical-managers\/([^/]+)$/);
        if (techMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
          const techCode = sanitizeCode(decodeURIComponent(techMatch[1]), 64);
          if (!techCode) {
            res.status(400).json({ error: 'INVALID_TECH_MANAGER_ID', message: 'Identificador de responsável técnico inválido.' });
            return;
          }
          if (req.method === 'PUT') {
            if (!canManageResp) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para editar responsáveis técnicos.' });
              return;
            }
            const { data, error } = await supabaseAdmin.rpc('spark_erp_upsert_technical_manager', {
              p_payload: { ...(req.body || {}), id: techCode, code: techCode },
              p_actor: ctx.authUser.id,
            });
            if (error) {
              res.status(400).json({
                error: 'TECH_MANAGER_UPDATE_ERROR',
                message: formatUserSafeError(error, 'Não foi possível atualizar o responsável técnico.', 'TECH_MANAGER_UPDATE_ERROR'),
              });
              return;
            }
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'operacional.responsaveis_tecnicos',
              acao: 'EDITAR_RESPONSAVEL_TECNICO',
              entidadeId: techCode,
            });
            res.status(200).json(data);
            return;
          }

          if (!hasModuleAction(ctx.profile, 'op_obras', 'excluir') && !hasModuleAction(ctx.profile, 'op_obras', 'responsaveis')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para eliminar responsáveis técnicos.' });
            return;
          }
          const { data: certPaths, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_technical_manager', {
            p_code: techCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'TECH_MANAGER_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o responsável técnico.', 'TECH_MANAGER_DELETE_ERROR'),
            });
            return;
          }
          if (Array.isArray(certPaths) && certPaths.length > 0) {
            await supabaseAdmin.storage.from('certificados-tecnicos').remove(certPaths).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.responsaveis_tecnicos',
            acao: 'EXCLUIR_RESPONSAVEL_TECNICO',
            entidadeId: techCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        if (req.method === 'POST' && requestPath === '/api/erp/technical-certificates') {
          if (!canManageResp) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para anexar certificados técnicos.' });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const managerId = sanitizeCode(body.managerId, 64);
          const certificateType = cleanText(body.certificateType || '', 120);
          if (!managerId || !certificateType) {
            res.status(400).json({
              error: 'INVALID_CERTIFICATE_PAYLOAD',
              message: 'Indique o responsável técnico e o tipo de certificado.',
            });
            return;
          }

          const certCode = sanitizeCode(body.id, 64) || `CERT-${Date.now()}`;
          let storagePath = null;
          let fileName = null;
          let mime = null;
          let fileSize = 0;

          if (body.fileBase64) {
            const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
              bucket: 'certificados-tecnicos',
              folderParts: [managerId],
              recordCode: certCode,
              rawBase64: body.fileBase64,
              fileName: body.fileName || `${certCode}.pdf`,
              formatUserSafeError,
            });
            if (uploaded.errorCode) {
              res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
              return;
            }
            ({ storagePath, fileName, mime, fileSize } = uploaded);
          }

          const { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_upsert_technical_certificate', {
            p_payload: {
              id: certCode,
              managerId,
              certificateType,
              category: cleanText(body.category || 'Construção Civil', 100),
              certificateNumber: cleanText(body.certificateNumber || '', 80),
              issuer: cleanText(body.issuer || '', 120),
              issueDate: isValidISODate(body.issueDate) ? String(body.issueDate).trim() : null,
              expiryDate: isValidISODate(body.expiryDate) ? String(body.expiryDate).trim() : null,
              notes: cleanText(body.notes || '', 800),
              fileName,
              fileType: mime,
              fileSize,
              storagePath,
            },
            p_actor: ctx.authUser.id,
          });

          if (dbErr) {
            if (storagePath) {
              await supabaseAdmin.storage.from('certificados-tecnicos').remove([storagePath]).catch(() => {});
            }
            res.status(400).json({
              error: 'CERTIFICATE_SAVE_ERROR',
              message: formatUserSafeError(dbErr, 'Não foi possível guardar o certificado técnico.', 'CERTIFICATE_SAVE_ERROR'),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.responsaveis_certificados',
            acao: 'ANEXAR_CERTIFICADO_TECNICO',
            entidadeId: metaRow?.id || certCode,
            detalhes: { managerId, certificateType, hasFile: Boolean(storagePath) },
          });

          res.status(201).json(metaRow);
          return;
        }

        const certFileMatch = requestPath.match(/^\/api\/erp\/technical-certificates\/([^/]+)\/file$/);
        if (certFileMatch && req.method === 'GET') {
          if (!canOpVer || !canManageResp) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar certificados técnicos.' });
            return;
          }
          const certCode = sanitizeCode(decodeURIComponent(certFileMatch[1]), 64);
          if (!certCode) {
            res.status(400).json({ error: 'INVALID_CERT_ID', message: 'Identificador de certificado inválido.' });
            return;
          }
          const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_technical_certificate_file', {
            p_code: certCode,
          });
          if (metaErr) {
            res.status(404).json({ error: 'CERT_FILE_NOT_FOUND', message: 'Documento do certificado não encontrado.' });
            return;
          }
          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'certificados-tecnicos',
            meta,
            notFoundCode: 'CERT_FILE_NOT_FOUND',
            notFoundMsg: 'Documento do certificado não encontrado.',
            readErrorMsg: 'Não foi possível transferir o certificado.',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'operacional.responsaveis_certificados',
              acao: 'DESCARREGAR_CERTIFICADO_TECNICO',
              entidadeId: certCode,
            },
            writeAuditLog,
          });
          return;
        }

        const certMatch = requestPath.match(/^\/api\/erp\/technical-certificates\/([^/]+)$/);
        if (certMatch && req.method === 'DELETE') {
          if (!canManageResp && !hasModuleAction(ctx.profile, 'op_obras', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover certificados técnicos.' });
            return;
          }
          const certCode = sanitizeCode(decodeURIComponent(certMatch[1]), 64);
          if (!certCode) {
            res.status(400).json({ error: 'INVALID_CERT_ID', message: 'Identificador de certificado inválido.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_technical_certificate', {
            p_code: certCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'CERT_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o certificado técnico.', 'CERT_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('certificados-tecnicos').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'operacional.responsaveis_certificados',
            acao: 'EXCLUIR_CERTIFICADO_TECNICO',
            entidadeId: certCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── CANDIDATURAS & CURRÍCULOS ("TRABALHE CONNOSCO") ─────────────────
        if (req.method === 'GET' && requestPath === '/api/erp/candidates') {
          if (!canRhCandidates) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para consultar candidaturas.' });
            return;
          }
          const candidates = await loadCandidatesList(supabaseAdmin);
          res.status(200).json({ candidates });
          return;
        }

        const candCvMatch = requestPath.match(/^\/api\/erp\/candidates\/([^/]+)\/cv$/);
        if (candCvMatch && req.method === 'GET') {
          if (!canRhCandidates) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar currículos.' });
            return;
          }
          const candCode = sanitizeCode(decodeURIComponent(candCvMatch[1]), 64);
          if (!candCode) {
            res.status(400).json({ error: 'INVALID_CANDIDATE_ID', message: 'Identificador de candidatura inválido.' });
            return;
          }
          let meta = null;
          try {
            const rpcRes = await supabaseAdmin.rpc('spark_erp_get_candidate_cv', { p_code: candCode });
            if (!rpcRes.error && rpcRes.data) meta = rpcRes.data;
          } catch {
            // Fallback direto
          }
          if (!meta) {
            const { data: directRow } = await supabaseAdmin
              .schema('rh')
              .from('candidaturas')
              .select('codigo_candidatura, cv_nome_ficheiro, cv_tipo_mime, cv_tamanho_bytes, cv_caminho_storage')
              .eq('codigo_candidatura', candCode)
              .limit(1)
              .maybeSingle();
            if (directRow) {
              meta = {
                id: directRow.codigo_candidatura,
                fileName: directRow.cv_nome_ficheiro,
                fileType: directRow.cv_tipo_mime || 'application/pdf',
                fileSize: Number(directRow.cv_tamanho_bytes) || 0,
                storagePath: directRow.cv_caminho_storage,
              };
            }
          }

          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'curriculos-candidatos',
            meta,
            notFoundCode: 'CV_NOT_FOUND',
            notFoundMsg: 'Currículo anexado não encontrado.',
            readErrorMsg: 'Não foi possível transferir o currículo.',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.candidaturas',
              acao: 'DESCARREGAR_CURRICULO_CANDIDATO',
              entidadeId: candCode,
            },
            writeAuditLog,
          });
          return;
        }

        const candMatch = requestPath.match(/^\/api\/erp\/candidates\/([^/]+)$/);
        if (candMatch && (req.method === 'PUT' || req.method === 'DELETE')) {
          const candCode = sanitizeCode(decodeURIComponent(candMatch[1]), 64);
          if (!candCode) {
            res.status(400).json({ error: 'INVALID_CANDIDATE_ID', message: 'Identificador de candidatura inválido.' });
            return;
          }
          if (req.method === 'PUT') {
            const canEditCand =
              canRhCandidates &&
              (hasModuleAction(ctx.profile, 'rh_funcionarios', 'editar') ||
                hasModuleAction(ctx.profile, 'rh_funcionarios', 'criar'));
            if (!canEditCand) {
              res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para atualizar o estado da candidatura.' });
              return;
            }
            const body = req.body && typeof req.body === 'object' ? req.body : {};
            const validStatuses = new Set(['Nova', 'Em Análise', 'Entrevista', 'Contratado', 'Arquivada']);
            const nextStatus = validStatuses.has(body.status) ? body.status : null;
            const nextNotes = body.internalNotes !== undefined ? cleanText(body.internalNotes, 1000) : null;

            let updated = null;
            let updErr = null;
            try {
              const rpcRes = await supabaseAdmin.rpc('spark_erp_update_candidate', {
                p_code: candCode,
                p_status: nextStatus,
                p_notes: nextNotes,
                p_actor: ctx.authUser.id,
              });
              updated = rpcRes.data;
              updErr = rpcRes.error;
            } catch (err) {
              updErr = err;
            }

            if (updErr && !updated) {
              try {
                const { data: row, error: qErr } = await supabaseAdmin
                  .schema('rh')
                  .from('candidaturas')
                  .update({
                    ...(nextStatus ? { estado: nextStatus } : {}),
                    ...(nextNotes !== null ? { notas_internas: nextNotes } : {}),
                    avaliado_por: ctx.authUser.id,
                  })
                  .eq('codigo_candidatura', candCode)
                  .select('*')
                  .single();
                if (!qErr && row) {
                  updated = mapCandidateDbRow(row);
                  updErr = null;
                }
              } catch {
                // Mantém erro original
              }
            }

            if (updErr || !updated) {
              res.status(400).json({
                error: 'CANDIDATE_UPDATE_ERROR',
                message: formatUserSafeError(updErr, 'Não foi possível atualizar a candidatura.', 'CANDIDATE_UPDATE_ERROR'),
              });
              return;
            }

            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.candidaturas',
              acao: 'ATUALIZAR_CANDIDATURA',
              entidadeId: candCode,
              detalhes: { status: updated.status },
            });
            res.status(200).json(updated);
            return;
          }

          if (!canRhCandidates || !hasModuleAction(ctx.profile, 'rh_funcionarios', 'excluir')) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover candidaturas.' });
            return;
          }
          let removedPath = null;
          let delErr = null;
          try {
            const rpcRes = await supabaseAdmin.rpc('spark_erp_delete_candidate', { p_code: candCode });
            removedPath = rpcRes.data;
            delErr = rpcRes.error;
          } catch (err) {
            delErr = err;
          }

          if (delErr) {
            try {
              const { data: deleted, error: dErr } = await supabaseAdmin
                .schema('rh')
                .from('candidaturas')
                .delete()
                .eq('codigo_candidatura', candCode)
                .select('cv_caminho_storage')
                .maybeSingle();
              if (!dErr) {
                removedPath = deleted?.cv_caminho_storage || null;
                delErr = null;
              }
            } catch {
              // Mantém erro original
            }
          }

          if (delErr) {
            res.status(400).json({
              error: 'CANDIDATE_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover a candidatura.', 'CANDIDATE_DELETE_ERROR'),
            });
            return;
          }

          if (removedPath) {
            await supabaseAdmin.storage.from('curriculos-candidatos').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.candidaturas',
            acao: 'EXCLUIR_CANDIDATURA',
            entidadeId: candCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── ALERTA DE CAIXA BAIXO CONFIGURÁVEL (operacional.caixa_config) ──────
        if (req.method === 'PUT' && requestPath === '/api/erp/cash-alert-config') {
          const canCfgCash =
            ctx.profile.nivel_acesso === 'administrador' ||
            hasModuleAction(ctx.profile, 'op_obras', 'pagamentos') ||
            hasModuleAction(ctx.profile, 'rh_recibos', 'emitir');
          if (!canCfgCash) {
            res.status(403).json({
              error: 'FORBIDDEN',
              message: 'Sem permissão para configurar alertas de tesouraria da empresa.',
            });
            return;
          }
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const enabled = body.enabled !== false;
          const minBalance = normalizeFiniteMoney(body.minBalance, { min: 0, max: 1e9, fallback: null });
          if (minBalance === null) {
            res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Indique um saldo mínimo válido igual ou superior a € 0,00.' });
            return;
          }
          const frequency = ['ao_entrar', 'sempre', 'diario'].includes(body.frequency)
            ? body.frequency
            : 'ao_entrar';

          let savedConfig = null;
          let saveError = null;

          const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc('spark_erp_set_cash_alert_config', {
            p_ativo: enabled,
            p_minimo: minBalance,
            p_frequencia: frequency,
            p_actor: ctx.authUser.id,
          });

          if (!rpcErr && rpcData) {
            savedConfig = rpcData;
          } else {
            saveError = rpcErr;
            try {
              const { data: tblRow, error: tblErr } = await supabaseAdmin
                .schema('operacional')
                .from('caixa_config')
                .upsert(
                  {
                    id: 'principal',
                    alerta_ativo: enabled,
                    alerta_saldo_minimo: minBalance,
                    alerta_frequencia: frequency,
                    atualizado_por: ctx.authUser.id,
                    atualizado_em: new Date().toISOString(),
                  },
                  { onConflict: 'id' }
                )
                .select('alerta_ativo, alerta_saldo_minimo, alerta_frequencia')
                .single();
              if (!tblErr && tblRow) {
                savedConfig = {
                  enabled: tblRow.alerta_ativo !== false,
                  minBalance: Number(tblRow.alerta_saldo_minimo ?? minBalance) || 0,
                  frequency: tblRow.alerta_frequencia || frequency,
                };
                saveError = null;
              } else if (tblErr) {
                saveError = tblErr;
              }
            } catch (fallbackErr) {
              saveError = fallbackErr;
            }
          }

          if (saveError || !savedConfig) {
            res.status(400).json({
              error: 'CASH_ALERT_CONFIG_ERROR',
              message: formatUserSafeError(
                saveError,
                'Não foi possível guardar a configuração do alerta de caixa na base de dados.',
                'CASH_ALERT_CONFIG_ERROR'
              ),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'tesouraria.caixa',
            acao: 'CONFIGURAR_ALERTA_CAIXA_BAIXO',
            entidadeId: 'principal',
            detalhes: savedConfig,
          });

          res.status(200).json(savedConfig);
          return;
        }

        // ── EXAMES MÉDICOS / FAT (rh.funcionarios_exames_medicos) ───────────
        if (req.method === 'POST' && requestPath === '/api/erp/employee-medical-exams') {
          if (!canRhFat) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para registar exames médicos FAT.' });
            return;
          }

          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const employeeId = sanitizeCode(body.employeeId, 64);
          if (!employeeId) {
            res.status(400).json({ error: 'MISSING_EMPLOYEE', message: 'Indique o colaborador associado à FAT.' });
            return;
          }

          const examCode = sanitizeCode(body.id, 64) || `FAT-${Date.now()}`;
          let storagePath = null;
          let fileName = null;
          let mime = null;
          let fileSize = 0;

          if (body.fileBase64) {
            const uploaded = await processAndUploadStorageFile(supabaseAdmin, {
              bucket: 'exames-medicos-funcionarios',
              folderParts: [employeeId],
              recordCode: examCode,
              rawBase64: body.fileBase64,
              fileName: body.fileName || `${examCode}.pdf`,
              createBucketIfMissing: true,
              formatUserSafeError,
            });
            if (uploaded.errorCode) {
              res.status(uploaded.errorStatus).json({ error: uploaded.errorCode, message: uploaded.message });
              return;
            }
            ({ storagePath, fileName, mime, fileSize } = uploaded);
          }

          const { data: metaRow, error: dbErr } = await supabaseAdmin.rpc('spark_erp_upsert_employee_medical_exam', {
            p_payload: {
              id: examCode,
              employeeId,
              examType: cleanText(body.examType || 'Periódico', 60),
              result: cleanText(body.result || 'Apto', 60),
              examDate: isValidISODate(body.examDate) ? String(body.examDate).trim() : null,
              expiryDate: isValidISODate(body.expiryDate) ? String(body.expiryDate).trim() : null,
              clinic: cleanText(body.clinic || '', 150),
              doctorName: cleanText(body.doctorName || '', 120),
              restrictions: cleanText(body.restrictions || '', 400),
              notes: cleanText(body.notes || '', 800),
              fileName,
              fileType: mime,
              fileSize,
              storagePath,
            },
            p_actor: ctx.authUser.id,
          });

          if (dbErr) {
            if (storagePath) {
              await supabaseAdmin.storage.from('exames-medicos-funcionarios').remove([storagePath]).catch(() => {});
            }
            res.status(400).json({
              error: 'FAT_SAVE_ERROR',
              message: formatUserSafeError(
                dbErr,
                'Não foi possível registar o exame médico neste momento.',
                'FAT_SAVE_ERROR'
              ),
            });
            return;
          }

          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.exames_medicos',
            acao: 'REGISTAR_EXAME_FAT',
            entidadeId: metaRow?.id || examCode,
            detalhes: {
              employeeId,
              examType: cleanText(body.examType || 'Periódico', 60),
              result: cleanText(body.result || 'Apto', 60),
              expiryDate: isValidISODate(body.expiryDate) ? String(body.expiryDate).trim() : '',
              hasFile: Boolean(storagePath),
            },
          });

          res.status(201).json(metaRow);
          return;
        }

        const empFatFileMatch = requestPath.match(/^\/api\/erp\/employee-medical-exams\/([^/]+)\/file$/);
        if (empFatFileMatch && req.method === 'GET') {
          if (!canRhFat) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para visualizar exames médicos FAT.' });
            return;
          }
          const examCode = sanitizeCode(decodeURIComponent(empFatFileMatch[1]), 64);
          if (!examCode) {
            res.status(400).json({ error: 'INVALID_FAT_ID', message: 'Identificador de exame inválido.' });
            return;
          }
          const { data: meta, error: metaErr } = await supabaseAdmin.rpc('spark_erp_get_employee_medical_exam_file', {
            p_code: examCode,
          });
          if (metaErr) {
            res.status(404).json({ error: 'FAT_FILE_NOT_FOUND', message: 'Documento da Ficha de Aptidão (FAT) não encontrado.' });
            return;
          }
          await sendStorageFileDownload(supabaseAdmin, res, {
            bucket: 'exames-medicos-funcionarios',
            meta,
            notFoundCode: 'FAT_FILE_NOT_FOUND',
            notFoundMsg: 'Documento da Ficha de Aptidão (FAT) não encontrado.',
            readErrorMsg: 'Não foi possível transferir a Ficha de Aptidão (FAT).',
            auditContext: {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'rh.exames_medicos',
              acao: 'DESCARREGAR_EXAME_FAT',
              entidadeId: examCode,
            },
            writeAuditLog,
          });
          return;
        }

        const empFatMatch = requestPath.match(/^\/api\/erp\/employee-medical-exams\/([^/]+)$/);
        if (empFatMatch && req.method === 'DELETE') {
          if (!canRhFat || (!hasModuleAction(ctx.profile, 'rh_funcionarios', 'excluir') && !hasModuleAction(ctx.profile, 'rh_funcionarios', 'exames_medicos'))) {
            res.status(403).json({ error: 'FORBIDDEN', message: 'Sem permissão para remover exames médicos FAT.' });
            return;
          }
          const examCode = sanitizeCode(decodeURIComponent(empFatMatch[1]), 64);
          if (!examCode) {
            res.status(400).json({ error: 'INVALID_FAT_ID', message: 'Identificador de exame inválido.' });
            return;
          }
          const { data: removedPath, error: delErr } = await supabaseAdmin.rpc('spark_erp_delete_employee_medical_exam', {
            p_code: examCode,
          });
          if (delErr) {
            res.status(400).json({
              error: 'FAT_DELETE_ERROR',
              message: formatUserSafeError(delErr, 'Não foi possível remover o registo do exame médico FAT.', 'FAT_DELETE_ERROR'),
            });
            return;
          }
          if (removedPath) {
            await supabaseAdmin.storage.from('exames-medicos-funcionarios').remove([removedPath]).catch(() => {});
          }
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'rh.exames_medicos',
            acao: 'EXCLUIR_EXAME_FAT',
            entidadeId: examCode,
          });
          res.status(200).json({ ok: true });
          return;
        }

        // ── AUDITORIA & CONTROLO DE SESSÃO (HEARTBEAT & TIMEOUT INATIVIDADE) ─
        if (req.method === 'POST' && requestPath === '/api/erp/session/heartbeat') {
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const nowMs = Date.now();
          const nowIso = new Date(nowMs).toISOString();
          lastUserActivityMs.set(ctx.authUser.id, nowMs);
          await supabaseAdmin
            .schema('seguranca')
            .from('perfis_utilizadores')
            .update({ ultimo_login_em: nowIso })
            .eq('id', ctx.authUser.id)
            .catch(() => {});
          if (body.resumedAfterWarning) {
            await writeAuditLog(supabaseAdmin, {
              userId: ctx.authUser.id,
              userEmail: ctx.authUser.email,
              modulo: 'seguranca.sessao',
              acao: 'SESSAO_CONTINUADA_APOS_AVISO',
              entidadeId: ctx.authUser.id,
              detalhes: { confirmedAt: nowIso },
            });
          }
          res.status(200).json({ ok: true, serverTime: nowIso });
          return;
        }

        if (req.method === 'POST' && requestPath === '/api/erp/session/timeout') {
          const body = req.body && typeof req.body === 'object' ? req.body : {};
          const revokedAt = Date.now();
          revokedUserSessionsAfterMs.set(ctx.authUser.id, revokedAt);
          lastUserActivityMs.delete(ctx.authUser.id);
          await supabaseAdmin.auth.admin
            .updateUserById(ctx.authUser.id, {
              app_metadata: {
                ...(ctx.authUser.app_metadata || {}),
                session_revoked_after: revokedAt,
              },
            })
            .catch(() => {});
          await supabaseAdmin.auth.admin.signOut(ctx.token).catch(() => {});
          await writeAuditLog(supabaseAdmin, {
            userId: ctx.authUser.id,
            userEmail: ctx.authUser.email,
            modulo: 'seguranca.sessao',
            acao: 'ENCERRAMENTO_INATIVIDADE',
            entidadeId: ctx.authUser.id,
            detalhes: {
              idleMinutes: Number(body.idleMinutes) || 10,
              graceMinutes: Number(body.graceMinutes) || 2,
              closedAt: new Date(revokedAt).toISOString(),
            },
          });
          res.status(200).json({ ok: true });
          return;
        }
      } catch (err) {
        console.error('Erro na operação ERP:', err);
        res.status(500).json({ error: 'ERP_INTERNAL_ERROR', message: 'Erro interno ao processar operação na base de dados.' });
        return;
      }
    }

    res.status(404).json({ error: 'ENDPOINT_NOT_FOUND' });
  }
);
