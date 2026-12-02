const crypto = require('crypto');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CODE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const YEAR_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_RE = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

const SAFE_PDF_AND_IMAGE_MIMES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
]);

const SAFE_CAREERS_MIMES = new Set([
  ...SAFE_PDF_AND_IMAGE_MIMES,
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

function isStrongPassword(password) {
  const pw = String(password || '');
  return (
    pw.length >= 8 &&
    pw.length <= 128 &&
    /[A-Z]/.test(pw) &&
    /[a-z]/.test(pw) &&
    /\d/.test(pw) &&
    /[^A-Za-z0-9\s]/.test(pw)
  );
}

function cleanText(raw, maxLen = 500) {
  const str = String(raw ?? '').trim();
  return str.length > maxLen ? str.slice(0, maxLen) : str;
}

function sanitizeCode(raw, maxLen = 64) {
  const str = String(raw || '').trim();
  if (!str || str.length > maxLen) return '';
  if (str.includes('..') || !SAFE_CODE_RE.test(str)) return '';
  return str;
}

function sanitizePathSegment(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .replace(/\.\./g, '_')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function sanitizeSearchToken(raw, maxLen = 64) {
  return String(raw || '')
    .trim()
    .replace(/[,()*\\;\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function isValidYearMonth(val) {
  return YEAR_MONTH_RE.test(String(val || '').trim());
}

function isValidISODate(val) {
  const str = String(val || '').trim();
  if (!ISO_DATE_RE.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

function normalizeFiniteMoney(raw, { min = 0, max = 1e9, fallback = null } = {}) {
  if (raw === '' || raw === null || raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Number(n.toFixed(2));
}

function detectFileMagicMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;

  // Reject HTML / SVG / XML scripts masquerading as uploads
  const headText = buf.subarray(0, Math.min(buf.length, 256)).toString('utf8').trimStart().toLowerCase();
  if (
    headText.startsWith('<!doctype') ||
    headText.startsWith('<html') ||
    headText.startsWith('<svg') ||
    headText.startsWith('<script') ||
    headText.startsWith('<?xml')
  ) {
    return null;
  }

  // %PDF-
  if (buf.length >= 5 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d) {
    return 'application/pdf';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  // WEBP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  // ZIP / DOCX: PK\x03\x04
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
  }
  // OLE2 / DOC: D0 CF 11 E0 A1 B1 1A E1
  if (
    buf.length >= 8 &&
    buf[0] === 0xd0 &&
    buf[1] === 0xcf &&
    buf[2] === 0x11 &&
    buf[3] === 0xe0 &&
    buf[4] === 0xa1 &&
    buf[5] === 0xb1 &&
    buf[6] === 0x1a &&
    buf[7] === 0xe1
  ) {
    return 'application/msword';
  }

  return null;
}

function extMatchesMime(fileName, detectedMime) {
  const ext = String(fileName || '').toLowerCase().split('.').pop();
  if (!ext || !detectedMime) return true;
  if (detectedMime === 'application/pdf') return ext === 'pdf';
  if (detectedMime === 'image/png') return ext === 'png';
  if (detectedMime === 'image/jpeg') return ext === 'jpg' || ext === 'jpeg';
  if (detectedMime === 'image/webp') return ext === 'webp';
  if (detectedMime === 'application/msword') return ext === 'doc';
  if (detectedMime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return ext === 'docx';
  return false;
}

function validateBase64Upload({ rawBase64, fileName, maxBytes = 10 * 1024 * 1024, allowWordDocs = false }) {
  const cleanB64 = String(rawBase64 || '').trim();
  if (!cleanB64) {
    return { errorStatus: 400, errorCode: 'MISSING_FILE_DATA', message: 'O ficheiro selecionado encontra-se vazio.' };
  }
  // Reject absurdly large base64 strings before allocating huge buffers
  const estimatedBytes = Math.ceil((cleanB64.length * 3) / 4);
  if (estimatedBytes > maxBytes + 4096) {
    return { errorStatus: 400, errorCode: 'FILE_TOO_LARGE', message: 'O ficheiro excede o limite máximo permitido de 10 MB.' };
  }

  const buffer = Buffer.from(cleanB64, 'base64');
  if (buffer.length === 0 || buffer.length > maxBytes) {
    return { errorStatus: 400, errorCode: 'INVALID_FILE_SIZE', message: 'O ficheiro está vazio ou excede o limite de 10 MB.' };
  }

  const detectedMime = detectFileMagicMime(buffer);
  const allowedSet = allowWordDocs ? SAFE_CAREERS_MIMES : SAFE_PDF_AND_IMAGE_MIMES;
  if (!detectedMime || !allowedSet.has(detectedMime)) {
    return {
      errorStatus: 400,
      errorCode: 'INVALID_MIME',
      message: allowWordDocs
        ? 'Formato não suportado. Envie o documento em PDF, DOC, DOCX, PNG, JPG ou WEBP.'
        : 'Apenas documentos PDF ou imagens (PNG, JPG, WEBP) válidos são permitidos.',
    };
  }

  const originalName = cleanText(fileName || 'documento.pdf', 180) || 'documento.pdf';
  if (!extMatchesMime(originalName, detectedMime)) {
    return {
      errorStatus: 400,
      errorCode: 'MISMATCHED_EXTENSION',
      message: 'O conteúdo do ficheiro não corresponde à extensão indicada.',
    };
  }

  return {
    buffer,
    mime: detectedMime,
    fileSize: buffer.length,
    originalName,
    safeName: originalName.replace(/[^a-zA-Z0-9._-]/g, '_'),
  };
}

async function processAndUploadStorageFile(
  supabaseAdmin,
  {
    bucket,
    folderParts = [],
    recordCode,
    rawBase64,
    fileName,
    maxBytes = 10 * 1024 * 1024,
    allowWordDocs = false,
    createBucketIfMissing = false,
    includeBuffer = false,
    formatUserSafeError,
  }
) {
  const checked = validateBase64Upload({ rawBase64, fileName, maxBytes, allowWordDocs });
  if (checked.errorCode) {
    return { errorStatus: checked.errorStatus, errorCode: checked.errorCode, message: checked.message };
  }

  const safeFolder = folderParts.map((p) => sanitizePathSegment(p, 'ref')).join('/');
  const uniqueSuffix = crypto.randomUUID().slice(0, 8);
  const safeCode = sanitizePathSegment(recordCode, 'DOC');
  const storagePath = safeFolder
    ? `${safeFolder}/${safeCode}_${uniqueSuffix}_${checked.safeName}`
    : `${safeCode}_${uniqueSuffix}_${checked.safeName}`;

  let { error: uploadErr } = await supabaseAdmin.storage
    .from(bucket)
    .upload(storagePath, checked.buffer, { contentType: checked.mime, upsert: false });

  if (uploadErr && createBucketIfMissing && String(uploadErr.message || '').toLowerCase().includes('bucket')) {
    await supabaseAdmin.storage
      .createBucket(bucket, {
        public: false,
        fileSizeLimit: maxBytes,
        allowedMimeTypes: [...SAFE_PDF_AND_IMAGE_MIMES],
      })
      .catch(() => {});
    const retryUpload = await supabaseAdmin.storage
      .from(bucket)
      .upload(storagePath, checked.buffer, { contentType: checked.mime, upsert: false });
    uploadErr = retryUpload.error;
  }

  if (uploadErr) {
    return {
      errorStatus: 400,
      errorCode: 'FILE_UPLOAD_ERROR',
      message: formatUserSafeError
        ? formatUserSafeError(uploadErr, 'Não foi possível guardar o ficheiro neste momento.', 'FILE_UPLOAD_ERROR')
        : 'Não foi possível guardar o ficheiro neste momento.',
    };
  }

  const result = {
    storagePath,
    fileName: checked.originalName,
    mime: checked.mime,
    fileSize: checked.fileSize,
  };
  if (includeBuffer) {
    result.buffer = checked.buffer;
  }
  return result;
}

async function sendStorageFileDownload(
  supabaseAdmin,
  res,
  { bucket, meta, notFoundCode = 'FILE_NOT_FOUND', notFoundMsg = 'Ficheiro não encontrado.', readErrorMsg = 'Não foi possível transferir o ficheiro.', auditContext = null, writeAuditLog = null }
) {
  if (!meta?.storagePath) {
    res.status(404).json({ error: notFoundCode, message: notFoundMsg });
    return;
  }

  const { data: fileBlob, error: dlErr } = await supabaseAdmin.storage
    .from(bucket)
    .download(meta.storagePath);

  if (dlErr || !fileBlob) {
    res.status(404).json({ error: 'FILE_READ_ERROR', message: readErrorMsg });
    return;
  }

  if (auditContext && typeof writeAuditLog === 'function') {
    await writeAuditLog(supabaseAdmin, auditContext).catch(() => {});
  }

  const arrayBuf = await fileBlob.arrayBuffer();
  res.status(200).json({
    id: meta.id,
    name: meta.fileName,
    type: meta.fileType,
    size: meta.fileSize || arrayBuf.byteLength,
    base64: Buffer.from(arrayBuf).toString('base64'),
  });
}

function redactEmployeeRecord(emp) {
  return {
    ...emp,
    baseSalary: 0,
    dailyRate: 0,
    hourlyRate: 0,
    mealAllowance: 0,
    ssPercentage: 0,
    offPayrollType: 'mensal',
    offPayrollAmount: 0,
    twelfths: 'Não',
    twelfthsVacationManual: 0,
    twelfthsChristmasManual: 0,
    iban: '',
    _salaryRestricted: true,
  };
}

function applyEmployeeSalaryRules(payload, canEditSalary) {
  const next = { ...(payload || {}) };
  if (!canEditSalary) {
    next.baseSalary = 0;
    next.dailyRate = 0;
    next.hourlyRate = 0;
    next.mealAllowance = 0;
    next.ssPercentage = 11;
    next.offPayrollType = 'mensal';
    next.offPayrollAmount = 0;
    next.twelfths = 'Não';
    next.twelfthsVacationManual = 0;
    next.twelfthsChristmasManual = 0;
    return next;
  }
  next.offPayrollType =
    next.remunerationType === 'mensal'
      ? 'mensal'
      : next.offPayrollType === 'diaria'
        ? 'diaria'
        : 'mensal';
  next.offPayrollAmount = Math.max(0, normalizeFiniteMoney(next.offPayrollAmount, { min: 0, fallback: 0 }) ?? 0);
  next.twelfthsVacationManual =
    next.twelfths === 'personalizado'
      ? Math.max(0, normalizeFiniteMoney(next.twelfthsVacationManual, { min: 0, fallback: 0 }) ?? 0)
      : 0;
  next.twelfthsChristmasManual =
    next.twelfths === 'personalizado'
      ? Math.max(0, normalizeFiniteMoney(next.twelfthsChristmasManual, { min: 0, fallback: 0 }) ?? 0)
      : 0;
  return next;
}

module.exports = {
  UUID_RE,
  SAFE_CODE_RE,
  isStrongPassword,
  cleanText,
  sanitizeCode,
  sanitizePathSegment,
  sanitizeSearchToken,
  isValidYearMonth,
  isValidISODate,
  normalizeFiniteMoney,
  validateBase64Upload,
  processAndUploadStorageFile,
  sendStorageFileDownload,
  redactEmployeeRecord,
  applyEmployeeSalaryRules,
};
