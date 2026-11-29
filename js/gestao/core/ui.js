/* ═══════════════════════════════════════════════════════════
   SPARK & SMIRK ERP — UI Helpers (Icons, Modal, Toast)
   ═══════════════════════════════════════════════════════════ */

import { escapeHtml, formatCurrency, formatEuroInputValue } from './formatters.js';

export const ICONS = {
  users:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  receipt:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 17.5v-11"/></svg>',
  building:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 20h20"/><path d="M5 20V8.5L12 4l7 4.5V20"/><path d="M9 20v-5h6v5"/></svg>',
  clock:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>',
  checkCircle:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>',
  calendar:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
  plus:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>',
  edit:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></svg>',
  trash:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/></svg>',
  eye:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>',
  download:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  paperclip:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  euro:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h12M4 14h9M19 6a7.7 7.7 0 0 0-5.2-2A7.9 7.9 0 0 0 6 12c0 4.4 3.5 8 7.8 8 2 0 3.8-.8 5.2-2"/></svg>',
  chart:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3v18h18"/><path d="m19 9-5 5-4-4-3 3"/></svg>',
  close:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>',
  alert:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  briefcase:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/><path d="M2 13h20"/></svg>',
  heartPulse:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/><path d="M3.22 12H9.5l1.5-3 2 6 1.5-3h5.27"/></svg>',
};

export function showToast(message, variant = 'success', durationMs = 3400) {
  const stack = document.getElementById('erpToastStack');
  if (!stack) return;

  const toast = document.createElement('div');
  toast.className = `erp-toast erp-toast--${variant}`;
  toast.innerHTML = `<span>${escapeHtml(message)}</span>`;
  stack.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'all 0.2s ease';
    setTimeout(() => toast.remove(), 220);
  }, durationMs);
}

export function showBalanceNotification({ projectLabel, invoiceNumber, invoiceAmount, remainingBudget, budgetTotal }) {
  const stack = document.getElementById('erpToastStack');
  if (!stack) return;

  const isOver = budgetTotal > 0 && remainingBudget < -0.009;
  const spentPct = budgetTotal > 0 ? Math.round(((budgetTotal - remainingBudget) / budgetTotal) * 100) : 0;
  const isWarn = !isOver && budgetTotal > 0 && spentPct >= 80;
  const variant = isOver ? 'danger' : isWarn ? 'warning' : 'success';

  const toast = document.createElement('div');
  toast.className = `erp-toast erp-toast--${variant} erp-toast--balance`;
  toast.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:3px;">
      <strong style="font-size:13px;">Fatura ${escapeHtml(invoiceNumber || '')} lançada · ${escapeHtml(projectLabel || 'Obra')}</strong>
      <span style="font-size:12.5px;">Abatido: <strong>${escapeHtml(formatCurrency(invoiceAmount))}</strong> · O saldo desta obra é <strong style="text-decoration:underline;">${escapeHtml(formatCurrency(remainingBudget))}</strong></span>
    </div>
  `;
  stack.appendChild(toast);

  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(8px)';
    toast.style.transition = 'all 0.25s ease';
    setTimeout(() => toast.remove(), 240);
  }, 6500);
}

export function applyEuroMaskToInput(input) {
  if (!input || input.dataset.euroMaskBound === '1') return;
  input.dataset.euroMaskBound = '1';

  const formatFromDigits = () => {
    const digits = String(input.value || '').replace(/\D/g, '').slice(0, 13);
    if (!digits) {
      input.value = '';
      return;
    }
    const numeric = Number(digits) / 100;
    input.value = formatEuroInputValue(numeric);
  };

  // Formata valor inicial caso tenha vindo numérico ou não formatado
  if (input.value !== '' && !String(input.value).includes(',')) {
    const num = Number(input.value);
    if (!Number.isNaN(num) && num > 0) {
      input.value = formatEuroInputValue(num);
    } else if (num === 0 && input.dataset.allowZero === '1') {
      input.value = formatEuroInputValue(0);
    } else {
      input.value = '';
    }
  }

  input.addEventListener('input', formatFromDigits);
  input.addEventListener('focus', () => {
    if (typeof input.setSelectionRange === 'function') {
      const len = input.value.length;
      window.setTimeout(() => input.setSelectionRange(len, len), 0);
    }
  });
}

export function attachEuroMasks(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll('[data-currency-euro]').forEach((inp) => {
    applyEuroMaskToInput(inp);
  });
}

let activeModalOnClose = null;
let previousModalFocusEl = null;
let confirmKeyListener = null;

function handleModalKeydown(e) {
  const confirmOverlay = document.getElementById('erpConfirmOverlay');
  if (confirmOverlay && confirmOverlay.classList.contains('is-open')) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeConfirmOverlay();
    }
    return;
  }
  const overlay = document.getElementById('erpModalOverlay');
  if (!overlay || !overlay.classList.contains('is-open')) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal();
  } else if (e.key === 'Tab') {
    const focusables = overlay.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    );
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

document.addEventListener('keydown', handleModalKeydown);

function closeConfirmOverlay() {
  const existing = document.getElementById('erpConfirmOverlay');
  if (existing) existing.remove();
  if (confirmKeyListener) {
    document.removeEventListener('keydown', confirmKeyListener);
    confirmKeyListener = null;
  }
}

export function openModal({ title, subtitle = '', bodyHtml, footerHtml = '', size = 'default', onMount, onClose = null }) {
  const overlay = document.getElementById('erpModalOverlay');
  const modal = document.getElementById('erpModal');
  if (!overlay || !modal) return;

  if (typeof activeModalOnClose === 'function') {
    try {
      activeModalOnClose();
    } catch {
      // Ignora erro de limpeza anterior
    }
  }
  previousModalFocusEl = document.activeElement instanceof window.HTMLElement ? document.activeElement : null;
  activeModalOnClose = typeof onClose === 'function' ? onClose : null;

  modal.className = 'erp-modal';
  if (size === 'wide') modal.classList.add('erp-modal--wide');
  if (size === 'narrow') modal.classList.add('erp-modal--narrow');

  modal.innerHTML = `
    <div class="erp-modal__header">
      <div>
        <h2 class="erp-modal__title">${escapeHtml(title)}</h2>
        ${subtitle ? `<p class="erp-modal__subtitle">${escapeHtml(subtitle)}</p>` : ''}
      </div>
      <button type="button" class="erp-icon-btn" data-modal-close aria-label="Fechar janela">
        ${ICONS.close}
      </button>
    </div>
    <div class="erp-modal__body">${bodyHtml}</div>
    ${footerHtml ? `<div class="erp-modal__footer">${footerHtml}</div>` : ''}
  `;

  overlay.classList.add('is-open');
  document.body.style.overflow = 'hidden';

  modal.querySelectorAll('[data-modal-close]').forEach((btn) => {
    btn.addEventListener('click', closeModal);
  });

  attachEuroMasks(modal);

  if (typeof onMount === 'function') {
    onMount(modal);
    attachEuroMasks(modal);
  }

  const firstInput = modal.querySelector('input:not([type="hidden"]), select, textarea, button:not([data-modal-close])');
  if (firstInput && typeof firstInput.focus === 'function') {
    window.requestAnimationFrame(() => firstInput.focus());
  }
}

export function closeModal() {
  closeConfirmOverlay();
  const overlay = document.getElementById('erpModalOverlay');
  if (!overlay) return;
  overlay.classList.remove('is-open');
  document.body.style.overflow = '';
  if (typeof activeModalOnClose === 'function') {
    const fn = activeModalOnClose;
    activeModalOnClose = null;
    try {
      fn();
    } catch {
      // Ignora falha de callback de encerramento
    }
  }
  if (previousModalFocusEl && document.contains(previousModalFocusEl)) {
    previousModalFocusEl.focus();
  }
  previousModalFocusEl = null;
}

export function confirmAction({ title, message, confirmLabel = 'Eliminar', confirmVariant = 'danger', onConfirm }) {
  closeConfirmOverlay();

  const overlay = document.createElement('div');
  overlay.id = 'erpConfirmOverlay';
  overlay.className = 'erp-modal-overlay erp-confirm-overlay is-open';
  overlay.setAttribute('role', 'alertdialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.setAttribute('aria-labelledby', 'erpConfirmTitle');

  const btnVariantClass =
    confirmVariant === 'primary' ? 'erp-btn--primary' : confirmVariant === 'warning' ? 'erp-btn--warning' : 'erp-btn--danger';

  overlay.innerHTML = `
    <div class="erp-modal erp-modal--narrow">
      <div class="erp-modal__header">
        <div>
          <h2 class="erp-modal__title" id="erpConfirmTitle">${escapeHtml(title)}</h2>
        </div>
        <button type="button" class="erp-icon-btn" data-confirm-cancel aria-label="Fechar confirmação">
          ${ICONS.close}
        </button>
      </div>
      <div class="erp-modal__body">
        <p class="erp-confirm-msg">${escapeHtml(message)}</p>
      </div>
      <div class="erp-modal__footer">
        <button type="button" class="erp-btn erp-btn--outline" data-confirm-cancel>Cancelar</button>
        <button type="button" class="erp-btn ${btnVariantClass}" id="erpConfirmBtn">${escapeHtml(confirmLabel)}</button>
      </div>
    </div>
  `;

  document.body.appendChild(overlay);
  const cancelReturnFocus = document.activeElement instanceof window.HTMLElement ? document.activeElement : null;

  const dismiss = () => {
    closeConfirmOverlay();
    if (cancelReturnFocus && document.contains(cancelReturnFocus)) {
      cancelReturnFocus.focus();
    }
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) dismiss();
  });
  overlay.querySelectorAll('[data-confirm-cancel]').forEach((btn) => {
    btn.addEventListener('click', dismiss);
  });
  overlay.querySelector('#erpConfirmBtn')?.addEventListener('click', () => {
    closeConfirmOverlay();
    if (typeof onConfirm === 'function') {
      onConfirm();
    }
  });

  window.requestAnimationFrame(() => {
    overlay.querySelector('#erpConfirmBtn')?.focus();
  });
}

export function triggerBlobDownload(dataOrBuffer, fileName = 'documento.pdf', fileType = 'application/pdf') {
  if (!dataOrBuffer) return;
  const blob = new window.Blob([dataOrBuffer], { type: fileType || 'application/octet-stream' });
  const url = window.URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = String(fileName || 'documento').replace(/[/\\:*?"<>|]/g, '_');
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => window.URL.revokeObjectURL(url), 4000);
}

export function openDocumentPreviewModal({
  title,
  subtitle = '',
  fileName = 'documento.pdf',
  fileType = 'application/pdf',
  data,
  extraMetaHtml = '',
}) {
  if (!data) return;
  const safeMime = String(fileType || '').toLowerCase();
  const isPdf = safeMime === 'application/pdf';
  const isImage = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(safeMime);

  let objectUrl = null;
  let previewHtml = '';

  if (isPdf) {
    const blob = new window.Blob([data], { type: 'application/pdf' });
    objectUrl = window.URL.createObjectURL(blob);
    previewHtml = `<iframe class="erp-attachment-preview" src="${escapeHtml(objectUrl)}" title="${escapeHtml(title || fileName)}"></iframe>`;
  } else if (isImage) {
    const blob = new window.Blob([data], { type: safeMime });
    objectUrl = window.URL.createObjectURL(blob);
    previewHtml = `<img class="erp-attachment-img" src="${escapeHtml(objectUrl)}" alt="${escapeHtml(fileName)}" />`;
  } else {
    previewHtml = `
      <div class="erp-empty" style="padding:36px 20px;">
        ${ICONS.paperclip}
        <div class="erp-empty__title">Pré-visualização disponível por transferência</div>
        <p class="erp-empty__desc">O ficheiro <strong>${escapeHtml(fileName)}</strong> está pronto para descarga segura.</p>
      </div>
    `;
  }

  openModal({
    title: title || fileName,
    subtitle,
    size: 'wide',
    bodyHtml: `
      ${extraMetaHtml}
      ${previewHtml}
    `,
    footerHtml: `
      <button type="button" class="erp-btn erp-btn--outline" id="btnModalPreviewDownload">
        ${ICONS.download}
        <span>Descarregar Ficheiro</span>
      </button>
      <button type="button" class="erp-btn erp-btn--primary" data-modal-close>Fechar</button>
    `,
    onMount: (modal) => {
      modal.querySelector('#btnModalPreviewDownload')?.addEventListener('click', () => {
        triggerBlobDownload(data, fileName, fileType || 'application/octet-stream');
      });
    },
    onClose: () => {
      if (objectUrl) {
        window.URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
    },
  });
}

export async function previewStoredDocument({
  fetchFile,
  id,
  titlePrefix = 'Documento',
  fallbackError = 'Documento indisponível.',
}) {
  const record = await fetchFile(id);
  if (!record) {
    showToast(fallbackError, 'danger');
    return;
  }
  const safeName = String(record.name || 'documento.pdf');
  const lowerName = safeName.toLowerCase();
  const safeType =
    record.type ||
    (lowerName.endsWith('.pdf')
      ? 'application/pdf'
      : /\.(png|webp)$/i.test(lowerName)
        ? `image/${lowerName.split('.').pop().toLowerCase()}`
        : /\.jpe?g$/i.test(lowerName)
          ? 'image/jpeg'
          : 'application/octet-stream');

  if (
    safeType !== 'application/pdf' &&
    !['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(String(safeType).toLowerCase())
  ) {
    triggerBlobDownload(record.data, safeName, safeType);
    showToast('Documento descarregado para visualização local.');
    return;
  }

  openDocumentPreviewModal({
    title: `${titlePrefix} — ${safeName}`,
    subtitle: `${Math.max(1, Math.round((record.size || 0) / 1024))} KB`,
    fileName: safeName,
    fileType: safeType,
    data: record.data,
  });
}

export async function downloadStoredDocument({
  fetchFile,
  id,
  fallbackName = 'documento.pdf',
  fallbackError = 'Documento indisponível.',
}) {
  const record = await fetchFile(id);
  if (!record) {
    showToast(fallbackError, 'danger');
    return;
  }
  triggerBlobDownload(record.data, record.name || fallbackName, record.type || 'application/octet-stream');
}
