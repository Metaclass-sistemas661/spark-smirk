/* ═══════════════════════════════════════════════════════════
   SPARK & SMIRK ERP — Main App Controller
   ═══════════════════════════════════════════════════════════ */

import { store } from './core/store.js';
import {
  computeCompanyCashSummary,
  currentYearMonth,
  escapeHtml,
  formatCurrency,
  formatDatePT,
  getInitials,
  isValuesMasked,
  setValuesMasked,
  todayISO,
} from './core/formatters.js';
import { closeModal, confirmAction, ICONS, openModal, showToast } from './core/ui.js';
import { DashboardModule } from './modules/dashboard.js';
import { RelatoriosAvancadosModule } from './modules/relatorios-avancados.js';
import { RhFuncionariosModule } from './modules/rh-funcionarios.js';
import { RhPagamentosModule } from './modules/rh-pagamentos.js';
import { RhRecibosModule } from './modules/rh-recibos.js';
import { RhCandidaturasModule } from './modules/rh-candidaturas.js';
import { OperacionalObrasModule } from './modules/operacional-obras.js';
import { OperacionalResponsaveisModule } from './modules/operacional-responsaveis.js';
import { AdminUtilizadoresModule } from './modules/admin-utilizadores.js';
import { ContaConfiguracoesModule } from './modules/conta-configuracoes.js';
import { hasPermission, ROLE_LABELS } from '../shared/permissions.js';
import {
  getSupabaseClient,
  verifyAuthenticatedUser,
  verifyWithBackendEndpoint,
  authenticatedApiFetch,
  signOutUser,
  isRecoverySessionToken,
  translateAuthError,
  validateStrongPassword,
} from '../shared/supabase-client.js';

const SIDEBAR_COLLAPSE_KEY = 'spark_erp_sidebar_collapsed';
const ERP_THEME_KEY = 'spark_erp_theme';
const INACTIVITY_WARNING_MS = 10 * 60 * 1000; // 10 minutos sem atividade
const INACTIVITY_GRACE_MS = 2 * 60 * 1000; // 2 minutos para confirmar
const CASH_ALERT_SESSION_KEY = 'spark_erp_cash_alert_balance';
const CASH_ALERT_DAILY_KEY = 'spark_erp_cash_alert_day';
const ERP_RELEASE = {
  version: 'v2.0',
  updatedIsoDate: '2026-11-29',
};

const ROUTES = {
  dashboard: {
    kicker: 'Visão Geral',
    title: 'Dashboard Executivo',
    perm: ['dashboard', 'ver'],
  },
  'relatorios-avancados': {
    kicker: 'Visão Geral · Tesouraria',
    title: 'Relatórios Avançados & Caixa da Empresa',
    permAny: [
      ['dashboard', 'valores'],
      ['op_obras', 'valores'],
      ['rh_recibos', 'ver'],
      ['rh_funcionarios', 'pagamentos'],
    ],
  },
  'rh-funcionarios': {
    kicker: 'Recursos Humanos',
    title: 'Funcionários & Assiduidade',
    perm: ['rh_funcionarios', 'ver'],
  },
  'rh-pagamentos': {
    kicker: 'Recursos Humanos',
    title: 'Ordenados & Pagamentos',
    permAny: [
      ['rh_funcionarios', 'ordenados'],
      ['rh_funcionarios', 'pagamentos'],
    ],
  },
  'rh-recibos': {
    kicker: 'Recursos Humanos',
    title: 'Recibos de Vencimento',
    perm: ['rh_recibos', 'ver'],
  },
  'rh-candidaturas': {
    kicker: 'Recursos Humanos',
    title: 'Candidaturas & Recrutamento',
    perm: ['rh_funcionarios', 'ver'],
  },
  'op-obras': {
    kicker: 'Operacional',
    title: 'Obras & Orçamentos',
    status: null,
    perm: ['op_obras', 'ver'],
  },
  'op-andamento': {
    kicker: 'Operacional',
    title: 'Obras em Andamento',
    status: 'em_andamento',
    perm: ['op_obras', 'ver'],
  },
  'op-iniciar': {
    kicker: 'Operacional',
    title: 'Obras a Iniciar',
    status: 'a_iniciar',
    perm: ['op_obras', 'ver'],
  },
  'op-concluidas': {
    kicker: 'Operacional',
    title: 'Obras Concluídas',
    status: 'concluida',
    perm: ['op_obras', 'ver'],
  },
  'op-responsaveis': {
    kicker: 'Operacional',
    title: 'Responsáveis Técnicos',
    perm: ['op_obras', 'ver'],
  },
  'admin-utilizadores': {
    kicker: 'Administração',
    title: 'Utilizadores & Acessos',
    perm: ['admin_utilizadores', 'ver'],
  },
  'conta-configuracoes': {
    kicker: 'Conta Pessoal',
    title: 'Configurações da Conta',
    perm: null,
  },
};

const QUICK_ACTION_PERMS = {
  'new-employee': ['rh_funcionarios', 'criar'],
  'attendance-daily': ['rh_funcionarios', 'assiduidade'],
  'attendance-report': ['rh_funcionarios', 'ver'],
  'payroll-sheet': ['rh_funcionarios', 'pagamentos'],
  'new-payslip': ['rh_recibos', 'emitir'],
  'new-project': ['op_obras', 'criar'],
  'new-invoice': ['op_obras', 'faturas'],
  'new-tech-manager': ['op_obras', 'responsaveis'],
  'view-ongoing': ['op_obras', 'ver'],
  'new-user': ['admin_utilizadores', 'criar'],
};

class ErpApp {
  constructor() {
    this.activeRoute = 'dashboard';
    this.month = currentYearMonth();
    this.search = '';
    this.currentUser = null;
    this.currentProfile = null;

    this.dashboard = new DashboardModule({
      onNavigate: (route, openProjectId = null) => {
        if (!this._applyRouteNavigation(route)) {
          showToast('Sem permissão para aceder a este módulo.', 'warning');
          return;
        }
        this.render();
        if (openProjectId && this.opObras) {
          this.opObras.openProjectDetail(openProjectId);
        }
      },
      onQuickAction: (action) => this._handleQuickAction(action),
    });
    this.relatoriosAvancados = new RelatoriosAvancadosModule();
    this.rhRecibos = new RhRecibosModule();
    this.rhCandidaturas = new RhCandidaturasModule();
    this.rhPagamentos = new RhPagamentosModule({
      onOpenPayslips: (empId) => {
        if (!this._canAccessRoute('rh-recibos')) {
          showToast('Sem permissão para consultar recibos de vencimento.', 'warning');
          return;
        }
        this.activeRoute = 'rh-recibos';
        this.rhRecibos.focusEmployeeYear(empId, this.month.slice(0, 4));
        this.render();
      },
      onOpenAdvancedReports: () => {
        if (!this._canAccessRoute('relatorios-avancados')) {
          showToast('Sem permissão para consultar relatórios financeiros.', 'warning');
          return;
        }
        this.activeRoute = 'relatorios-avancados';
        this.render();
      },
    });
    this.rhFuncionarios = new RhFuncionariosModule();
    this.opObras = new OperacionalObrasModule();
    this.opResponsaveis = new OperacionalResponsaveisModule();
    this.adminUtilizadores = new AdminUtilizadoresModule({
      onUsersUpdated: (count) => {
        const el = document.getElementById('cntUsers');
        if (el) el.textContent = String(count);
      },
      onProfileUpdated: (updatedUser) => {
        if (updatedUser?.id && updatedUser.id === this.currentProfile?.id) {
          this.currentProfile = updatedUser;
          this.adminUtilizadores.setCurrentProfile(updatedUser);
          this._renderOperatorInfo();
          this._applyPermissionsUi();
          this.render();
        }
      },
    });
    this.contaConfiguracoes = new ContaConfiguracoesModule({
      onProfileUpdated: (updatedProfile) => {
        if (!updatedProfile) return;
        this.currentProfile = { ...(this.currentProfile || {}), ...updatedProfile };
        this.adminUtilizadores.setCurrentProfile(this.currentProfile);
        this._renderOperatorInfo();
        this._applyPermissionsUi();
        this.render();
      },
      onCashAlertUpdated: () => {
        this._evaluateCashLowAlert({ force: true });
      },
    });
  }

  init(user = null, profile = null) {
    this.currentUser = user;
    this.currentProfile = profile;
    this.adminUtilizadores.setCurrentProfile(profile);

    this.shell = document.getElementById('erpShell');
    this.authGate = document.getElementById('erpAuthGate');
    this.forcePwGate = document.getElementById('erpForcePasswordGate');
    this.workspace = document.getElementById('erpWorkspace');
    this.sidebar = document.getElementById('erpSidebar');
    this.backdrop = document.getElementById('erpBackdrop');
    this.monthInput = document.getElementById('erpMonthInput');
    this.searchInput = document.getElementById('erpSearchInput');
    this.kickerEl = document.getElementById('erpKicker');
    this.titleEl = document.getElementById('erpTitle');

    this._restoreSidebarCollapse();
    this._restoreTheme();
    this._restorePrivacyMask();
    this._syncReleaseFooter();
    if (!this._releaseVisibilityBound) {
      this._releaseVisibilityBound = true;
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) {
          this._syncReleaseFooter();
        }
      });
    }
    this._bindAuthWatchers();
    this._bindInactivityWatch();
    this._renderOperatorInfo();
    this._applyPermissionsUi();

    if (this.monthInput) {
      this.monthInput.value = this.month;
      this.monthInput.addEventListener('change', () => {
        this.month = this.monthInput.value || currentYearMonth();
        this.render();
      });
    }

    if (this.searchInput) {
      this._bindGlobalSearch();
    }

    document.querySelectorAll('[data-route]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const nextRoute = btn.dataset.route;
        if (!this._applyRouteNavigation(nextRoute)) {
          showToast('Sem permissão para aceder a este módulo.', 'warning');
          return;
        }
        this._closeMobileSidebar();
        this.render();
        this._evaluateCashLowAlert({ onNavigate: true });
      });
    });

    const collapseBtn = document.getElementById('btnCollapseSidebar');
    if (collapseBtn) {
      collapseBtn.addEventListener('click', () => this._toggleSidebarCollapse());
    }

    const themeBtn = document.getElementById('btnToggleTheme');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => this._toggleTheme());
    }

    const privacyBtn = document.getElementById('btnToggleValuesVisibility');
    if (privacyBtn) {
      privacyBtn.addEventListener('click', () => this._togglePrivacyMask());
    }

    const operatorCard = document.getElementById('erpOperatorCard');
    if (operatorCard) {
      operatorCard.addEventListener('click', () => {
        this.activeRoute = 'conta-configuracoes';
        this._closeMobileSidebar();
        this.render();
      });
    }

    document.querySelectorAll('[data-quick]').forEach((btn) => {
      btn.addEventListener('click', () => this._handleQuickAction(btn.dataset.quick));
    });

    const menuBtn = document.getElementById('erpMenuBtn');
    if (menuBtn) {
      menuBtn.addEventListener('click', () => {
        this.sidebar.classList.toggle('is-open');
        this.backdrop.classList.toggle('is-open');
      });
    }

    if (this.backdrop) {
      this.backdrop.addEventListener('click', () => this._closeMobileSidebar());
    }

    const modalOverlay = document.getElementById('erpModalOverlay');
    if (modalOverlay) {
      modalOverlay.addEventListener('click', (e) => {
        if (e.target === modalOverlay) {
          modalOverlay.classList.remove('is-open');
          document.body.style.overflow = '';
        }
      });
    }

    const logoutBtn = document.getElementById('btnLogout');
    if (logoutBtn) {
      const opHint =
        this.currentProfile?.email_recuperacao ||
        (this.currentProfile?.username ? `@${this.currentProfile.username}` : '') ||
        (!String(this.currentUser?.email || '').endsWith('@sistema.sparksmirk.internal')
          ? this.currentUser?.email
          : '');
      if (opHint) {
        logoutBtn.title = `Terminar sessão (${opHint})`;
      }
      logoutBtn.addEventListener('click', () => {
        confirmAction({
          title: 'Sair do Sistema de Gestão',
          message: 'Tem a certeza de que pretende terminar a sua sessão atual no sistema Spark & Smirk?',
          confirmLabel: 'Terminar Sessão',
          onConfirm: () => this._logout(),
        });
      });
    }

    if (this.authGate) {
      this.authGate.classList.add('is-hidden');
    }
    if (this.forcePwGate) {
      this.forcePwGate.classList.add('is-hidden');
    }
    if (this.shell) {
      this.shell.classList.remove('is-hidden');
    }

    // Pré-carregar contagem de utilizadores para administradores
    if (this._canAccessRoute('admin-utilizadores')) {
      this.adminUtilizadores.fetchUsers({ silent: true });
    }

    store.subscribe(() => {
      this.render();
      this._evaluateCashLowAlert({ onMutation: true });
    });
    this.render();
    window.setTimeout(() => this._evaluateCashLowAlert({ onBoot: true }), 450);
  }

  _canAccessRoute(routeKey) {
    const spec = ROUTES[routeKey];
    if (!spec || !this.currentProfile) return false;
    if (Array.isArray(spec.permAny)) {
      return spec.permAny.some(([mod, act]) => hasPermission(this.currentProfile, mod, act));
    }
    if (!spec.perm) return true;
    return hasPermission(this.currentProfile, spec.perm[0], spec.perm[1]);
  }

  _canQuickAction(actionKey) {
    const perm = QUICK_ACTION_PERMS[actionKey];
    if (!perm || !this.currentProfile) return false;
    return (
      hasPermission(this.currentProfile, perm[0], 'ver') &&
      hasPermission(this.currentProfile, perm[0], perm[1])
    );
  }

  _renderOperatorInfo() {
    const nameEl = document.getElementById('erpOperatorName');
    const roleEl = document.getElementById('erpOperatorRole');
    const avatarEl = document.getElementById('erpOperatorInitials');
    const displayName =
      this.currentProfile?.nome_completo ||
      this.currentUser?.user_metadata?.nome_completo ||
      this.currentUser?.email ||
      'Operador';
    const roleLabel =
      ROLE_LABELS[this.currentProfile?.nivel_acesso] || 'Administrador';

    if (nameEl) nameEl.textContent = displayName;
    if (roleEl) roleEl.textContent = roleLabel;
    if (avatarEl) avatarEl.textContent = getInitials(displayName);
  }

  _applyPermissionsUi() {
    if (!this.currentProfile) return;

    document.querySelectorAll('[data-route]').forEach((btn) => {
      const allowed = this._canAccessRoute(btn.dataset.route);
      btn.style.display = allowed ? '' : 'none';
    });

    // Oculta grupo Administração se não tiver acesso a Utilizadores
    const adminGroup = document.getElementById('erpNavGroupAdmin');
    if (adminGroup) {
      adminGroup.style.display = this._canAccessRoute('admin-utilizadores') ? '' : 'none';
    }

    document.querySelectorAll('[data-quick]').forEach((btn) => {
      const allowed = this._canQuickAction(btn.dataset.quick);
      btn.style.display = allowed ? '' : 'none';
    });

    if (!this._canAccessRoute(this.activeRoute)) {
      const firstAllowed = Object.keys(ROUTES).find((k) => this._canAccessRoute(k));
      this.activeRoute = firstAllowed || 'dashboard';
    }
  }

  _syncReleaseFooter() {
    const releaseEl = document.getElementById('erpFooterRelease');
    const versionEl = document.getElementById('erpFooterVersion');
    const textEl = document.getElementById('erpFooterReleaseText');
    const quickVerEl = document.getElementById('erpQuickrailVersion');

    const dateLabel = formatDatePT(ERP_RELEASE.updatedIsoDate);
    const isReleaseDay = todayISO() <= ERP_RELEASE.updatedIsoDate;

    if (versionEl) {
      versionEl.textContent = ERP_RELEASE.version;
    }
    if (quickVerEl) {
      quickVerEl.textContent = ERP_RELEASE.version;
      quickVerEl.title = `Versão do Sistema ${ERP_RELEASE.version.replace(/^v/i, '')}`;
    }

    if (releaseEl && textEl) {
      releaseEl.classList.toggle('is-release-day', isReleaseDay);
      if (isReleaseDay) {
        textEl.textContent = `Atualizado para ${ERP_RELEASE.version} em ${dateLabel}`;
        releaseEl.title = `Sistema atualizado para ${ERP_RELEASE.version} em ${dateLabel}`;
      } else {
        textEl.textContent = `Última atualização: ${dateLabel}`;
        releaseEl.title = `Sistema ${ERP_RELEASE.version} — Última atualização em ${dateLabel}`;
      }
    }

    window.clearTimeout(this._releaseMidnightTimer);
    if (isReleaseDay) {
      const now = new Date();
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 150);
      const waitMs = Math.min(24 * 60 * 60 * 1000, Math.max(1000, nextMidnight.getTime() - now.getTime()));
      this._releaseMidnightTimer = window.setTimeout(() => this._syncReleaseFooter(), waitMs);
    }
  }

  _restoreSidebarCollapse() {
    try {
      const collapsed = window.localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1';
      this.shell?.classList.toggle('is-sidebar-collapsed', collapsed);
    } catch {
      // Ignore storage error
    }
  }

  _toggleSidebarCollapse() {
    if (!this.shell) return;
    const isCollapsed = this.shell.classList.toggle('is-sidebar-collapsed');
    try {
      window.localStorage.setItem(SIDEBAR_COLLAPSE_KEY, isCollapsed ? '1' : '0');
    } catch {
      // Ignore storage error
    }
  }

  _restoreTheme() {
    try {
      const theme = window.localStorage.getItem(ERP_THEME_KEY) === 'dark' ? 'dark' : 'light';
      this._applyTheme(theme);
    } catch {
      this._applyTheme('light');
    }
  }

  _applyTheme(theme) {
    const isDark = theme === 'dark';
    if (isDark) {
      document.documentElement.setAttribute('data-erp-theme', 'dark');
    } else {
      document.documentElement.removeAttribute('data-erp-theme');
    }
    const btn = document.getElementById('btnToggleTheme');
    if (btn) {
      btn.setAttribute('data-tooltip', isDark ? 'Ativar Modo Claro' : 'Ativar Modo Escuro');
    }
  }

  _toggleTheme() {
    const isCurrentlyDark = document.documentElement.getAttribute('data-erp-theme') === 'dark';
    const next = isCurrentlyDark ? 'light' : 'dark';
    this._applyTheme(next);
    try {
      window.localStorage.setItem(ERP_THEME_KEY, next);
    } catch {
      // Ignore storage error
    }
    showToast(next === 'dark' ? 'Modo escuro ativado no sistema de gestão.' : 'Modo claro ativado no sistema de gestão.');
  }

  _restorePrivacyMask() {
    this._applyPrivacyMask(isValuesMasked());
  }

  _applyPrivacyMask(masked) {
    setValuesMasked(Boolean(masked));
    const btn = document.getElementById('btnToggleValuesVisibility');
    const label = document.getElementById('erpPrivacyLabel');
    if (btn) {
      btn.setAttribute('aria-pressed', masked ? 'true' : 'false');
      const tip = masked ? 'Mostrar valores financeiros' : 'Ocultar valores financeiros';
      btn.setAttribute('data-tooltip', tip);
      btn.setAttribute('title', tip);
    }
    if (label) {
      label.textContent = masked ? 'Valores Ocultos' : 'Ocultar Valores';
    }
  }

  _togglePrivacyMask() {
    const next = !isValuesMasked();
    this._applyPrivacyMask(next);
    this.render();
    showToast(
      next
        ? 'Modo privacidade ativo: todos os valores foram ocultados.'
        : 'Modo privacidade desativado: valores financeiros visíveis.'
    );
  }

  async _bindAuthWatchers() {
    const supabase = await getSupabaseClient();
    if (!supabase) return;

    supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT' || !session) {
        window.location.replace('/login/?reason=logged_out');
      }
    });
  }

  _bindGlobalSearch() {
    const input = this.searchInput;
    const host = input?.parentElement;
    if (!input || !host) return;

    const dropdown = document.createElement('div');
    dropdown.id = 'erpGlobalSearchDropdown';
    dropdown.className = 'erp-global-search-dropdown';
    dropdown.setAttribute('role', 'listbox');
    host.appendChild(dropdown);

    let debounceTimer = null;
    let activeAbort = null;
    let currentItems = [];
    let selectedIdx = -1;

    const closeDropdown = () => {
      dropdown.classList.remove('is-open');
      selectedIdx = -1;
    };

    const getLocalPreview = (rawQ) => {
      const q = rawQ.trim().toLowerCase();
      if (q.length < 2) return [];
      const st = store.getState();
      const hits = [];

      if (hasPermission(this.currentProfile, 'rh_funcionarios', 'ver')) {
        (st.employees || []).forEach((emp) => {
          const hay = `${emp.name || ''} ${emp.nif || ''} ${emp.niss || ''} ${emp.role || ''} ${emp.department || ''} ${emp.phone || ''} ${emp.email || ''} ${emp.id || ''}`.toLowerCase();
          if (hay.includes(q)) {
            hits.push({
              group: 'employees',
              groupLabel: 'Colaboradores (RH)',
              id: emp.id,
              targetId: emp.id,
              title: emp.name,
              subtitle: `${emp.role || 'Colaborador'} · ${emp.department || 'Geral'}`,
              meta: [emp.nif ? `NIF ${emp.nif}` : '', emp.phone || '', emp.email || ''].filter(Boolean).join(' · '),
              badge: emp.status === 'ativo' ? 'Ativo' : 'Inativo',
              route: 'rh-funcionarios',
            });
          }
        });
      }

      if (hasPermission(this.currentProfile, 'op_obras', 'ver')) {
        (st.projects || []).forEach((proj) => {
          const hay = `${proj.code || ''} ${proj.name || ''} ${proj.clientName || ''} ${proj.clientNif || ''} ${proj.district || ''}`.toLowerCase();
          if (hay.includes(q)) {
            const route = proj.status === 'concluida' ? 'op-concluidas' : proj.status === 'a_iniciar' ? 'op-iniciar' : 'op-andamento';
            hits.push({
              group: 'projects',
              groupLabel: 'Obras & Empreitadas',
              id: proj.id,
              targetId: proj.id,
              title: `${proj.code} — ${proj.name}`,
              subtitle: `Cliente: ${proj.clientName || '—'} · ${proj.district || ''}`,
              meta: proj.clientNif ? `NIF ${proj.clientNif}` : '',
              badge: proj.status === 'concluida' ? 'Concluída' : proj.status === 'a_iniciar' ? 'A Iniciar' : 'Em Andamento',
              route,
            });
          }
        });
      }

      return hits.slice(0, 12);
    };

    const renderResults = (items, loading = false, queryStr = '') => {
      currentItems = items;
      selectedIdx = items.length > 0 ? 0 : -1;

      if (!queryStr || queryStr.trim().length < 2) {
        closeDropdown();
        return;
      }

      if (items.length === 0) {
        dropdown.innerHTML = `<div class="erp-global-search-status">${
          loading
            ? 'A pesquisar em todo o sistema...'
            : `Nenhum registo encontrado para "${escapeHtml(queryStr)}".`
        }</div>`;
        dropdown.classList.add('is-open');
        return;
      }

      const grouped = new Map();
      items.forEach((it, idx) => {
        const key = it.groupLabel || it.group || 'Resultados';
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push({ ...it, _idx: idx });
      });

      const sectionsHtml = [...grouped.entries()]
        .map(
          ([label, list]) => `
          <div>
            <div class="erp-global-search-group__title">${escapeHtml(label)} (${list.length})</div>
            ${list
              .map(
                (it) => `
              <button type="button" class="erp-global-search-item ${it._idx === selectedIdx ? 'is-selected' : ''}" data-gs-idx="${it._idx}" role="option">
                <div class="erp-global-search-item__main">
                  <div class="erp-global-search-item__title">${escapeHtml(it.title)}</div>
                  <div class="erp-global-search-item__sub">${escapeHtml(it.subtitle || '')}${it.meta ? ` · ${escapeHtml(it.meta)}` : ''}</div>
                </div>
                ${it.badge ? `<span class="erp-badge erp-badge--neutral">${escapeHtml(it.badge)}</span>` : ''}
              </button>`
              )
              .join('')}
          </div>`
        )
        .join('');

      dropdown.innerHTML = `
        ${loading ? '<div class="erp-global-search-status">A carregar todos os resultados...</div>' : ''}
        ${sectionsHtml}
      `;
      dropdown.classList.add('is-open');

      dropdown.querySelectorAll('[data-gs-idx]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = currentItems[Number(btn.dataset.gsIdx)];
          if (item) {
            closeDropdown();
            this._openGlobalSearchResult(item);
          }
        });
      });
    };

    const runSearch = () => {
      const q = input.value.trim();
      if (q.length < 2) {
        closeDropdown();
        return;
      }

      const localHits = getLocalPreview(q);
      renderResults(localHits, true, q);

      if (debounceTimer) window.clearTimeout(debounceTimer);
      debounceTimer = window.setTimeout(async () => {
        if (activeAbort) activeAbort.abort();
        activeAbort = new window.AbortController();
        try {
          const res = await authenticatedApiFetch(`/api/erp/search?q=${encodeURIComponent(q)}`, {
            method: 'GET',
            signal: activeAbort.signal,
          });
          if (input.value.trim() !== q) return;
          const serverHits = Array.isArray(res?.results) ? res.results : [];
          const merged = [];
          const seen = new Set();
          [...serverHits, ...localHits].forEach((it) => {
            const key = `${it.group}:${it.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              merged.push(it);
            }
          });
          renderResults(merged, false, q);
        } catch (err) {
          if (err?.name !== 'AbortError') {
            renderResults(localHits, false, q);
          }
        }
      }, 220);
    };

    input.addEventListener('input', runSearch);
    input.addEventListener('focus', () => {
      if (input.value.trim().length >= 2) runSearch();
    });

    input.addEventListener('keydown', (e) => {
      if (!dropdown.classList.contains('is-open') || currentItems.length === 0) return;
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        selectedIdx = (selectedIdx + 1) % currentItems.length;
        dropdown.querySelectorAll('[data-gs-idx]').forEach((el) => {
          el.classList.toggle('is-selected', Number(el.dataset.gsIdx) === selectedIdx);
        });
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        selectedIdx = (selectedIdx - 1 + currentItems.length) % currentItems.length;
        dropdown.querySelectorAll('[data-gs-idx]').forEach((el) => {
          el.classList.toggle('is-selected', Number(el.dataset.gsIdx) === selectedIdx);
        });
      } else if (e.key === 'Enter' && selectedIdx >= 0) {
        e.preventDefault();
        const chosen = currentItems[selectedIdx];
        if (chosen) {
          closeDropdown();
          this._openGlobalSearchResult(chosen);
        }
      } else if (e.key === 'Escape') {
        closeDropdown();
      }
    });

    document.addEventListener('click', (e) => {
      if (!host.contains(e.target)) {
        closeDropdown();
      }
    });
  }

  _applyRouteNavigation(route) {
    if (!route || !this._canAccessRoute(route)) return false;
    const alias = ROUTES[route];
    if (alias && ['op-andamento', 'op-iniciar', 'op-concluidas'].includes(route)) {
      this.opObras?.setStatusFilter?.(alias.status || 'em_andamento');
      this.activeRoute = 'op-obras';
    } else {
      this.activeRoute = route;
    }
    return true;
  }

  _openGlobalSearchResult(item) {
    const targetRoute = item?.route;
    if (targetRoute) {
      if (!this._applyRouteNavigation(targetRoute)) {
        showToast('Sem permissão para abrir este registo.', 'warning');
        return;
      }
      if (item.group === 'employees') {
        this.rhFuncionarios.viewMode = 'directory';
      } else if (item.group === 'cash') {
        this.relatoriosAvancados.viewMode = 'cash';
      }
      this.render();
    }

    if (item.group === 'employees' && item.targetId) {
      this.rhFuncionarios.openEmployeeById(item.targetId);
    } else if (item.group === 'projects' && item.targetId) {
      this.opObras.openProjectDetail(item.targetId, 'overview');
    } else if (item.group === 'invoices' && (item.projectId || item.targetId)) {
      this.opObras.openProjectDetail(item.projectId || item.targetId, 'invoices');
    } else if (item.group === 'payslips' && item.employeeId) {
      this.rhRecibos.focusEmployeeYear(item.employeeId, String(item.month || this.month).slice(0, 4));
    }
  }

  _bindInactivityWatch() {
    let warningTimer = null;
    let countdownInterval = null;
    let warningOpen = false;
    let lastActivityHeartbeat = Date.now();
    let lastThrottleReset = 0;

    const removeOverlay = () => {
      warningOpen = false;
      if (countdownInterval) {
        window.clearInterval(countdownInterval);
        countdownInterval = null;
      }
      document.getElementById('erpInactivityOverlay')?.remove();
    };

    const executeTimeoutLogout = async () => {
      removeOverlay();
      try {
        await authenticatedApiFetch('/api/erp/session/timeout', {
          method: 'POST',
          body: { idleMinutes: 10, graceMinutes: 2 },
        });
      } catch {
        // Segue sempre para logout seguro mesmo se rede falhar
      }
      await signOutUser();
      window.location.replace('/login/?reason=timeout');
    };

    const showInactivityWarning = () => {
      if (warningOpen) return;
      warningOpen = true;
      const graceDeadline = Date.now() + INACTIVITY_GRACE_MS;

      const overlay = document.createElement('div');
      overlay.id = 'erpInactivityOverlay';
      overlay.setAttribute('role', 'dialog');
      overlay.setAttribute('aria-modal', 'true');
      overlay.style.cssText = [
        'position:fixed',
        'inset:0',
        'z-index:9999',
        'background:rgba(11,18,32,0.72)',
        'backdrop-filter:blur(4px)',
        'display:flex',
        'align-items:center',
        'justify-content:center',
        'padding:20px',
      ].join(';');

      overlay.innerHTML = `
        <div style="width:100%;max-width:440px;background:var(--erp-surface,#ffffff);color:var(--erp-text,#0f172a);border:1px solid var(--erp-border,#e2e8f0);border-top:4px solid var(--erp-primary,#f97316);border-radius:12px;box-shadow:0 24px 60px rgba(0,0,0,0.35);padding:24px;">
          <div style="display:flex;align-items:center;gap:12px;margin-bottom:12px;">
            <span style="width:40px;height:40px;border-radius:10px;background:rgba(249,115,22,0.12);color:var(--erp-primary,#f97316);display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;">
              ${ICONS.clock}
            </span>
            <div>
              <h3 style="margin:0;font-size:17px;font-weight:800;color:var(--erp-heading,#0f172a);">Continua com sessão ativa?</h3>
              <p style="margin:2px 0 0;font-size:12.5px;color:var(--erp-text-muted,#64748b);">Proteção automática de sessão Spark &amp; Smirk ERP</p>
            </div>
          </div>
          <p style="font-size:13.5px;line-height:1.5;margin:0 0 14px;color:var(--erp-text-secondary,#334155);">
            Não detetámos atividade nos últimos <strong>10 minutos</strong>. Por segurança, a sessão será encerrada e voltará ao ecrã de login em:
          </p>
          <div style="padding:14px;border-radius:8px;background:var(--erp-surface-alt,#f8fafc);border:1px solid var(--erp-border,#e2e8f0);text-align:center;margin-bottom:16px;">
            <div id="erpIdleCountdownClock" style="font-size:28px;font-weight:900;letter-spacing:0.04em;color:var(--erp-danger,#dc2626);font-variant-numeric:tabular-nums;">02:00</div>
            <div style="height:6px;border-radius:999px;background:var(--erp-border,#e2e8f0);margin-top:10px;overflow:hidden;">
              <div id="erpIdleCountdownBar" style="height:100%;width:100%;background:var(--erp-danger,#dc2626);transition:width 0.45s linear;"></div>
            </div>
          </div>
          <div style="display:flex;align-items:center;justify-content:flex-end;gap:10px;flex-wrap:wrap;">
            <button type="button" id="btnIdleLogoutNow" class="erp-btn erp-btn--outline">Sair agora</button>
            <button type="button" id="btnIdleContinue" class="erp-btn erp-btn--primary">Sim, continuar sessão</button>
          </div>
        </div>
      `;

      document.body.appendChild(overlay);

      const clockEl = overlay.querySelector('#erpIdleCountdownClock');
      const barEl = overlay.querySelector('#erpIdleCountdownBar');

      const tick = () => {
        const remainingMs = Math.max(0, graceDeadline - Date.now());
        const totalSecs = Math.ceil(remainingMs / 1000);
        const mins = Math.floor(totalSecs / 60);
        const secs = totalSecs % 60;
        if (clockEl) {
          clockEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        }
        if (barEl) {
          barEl.style.width = `${Math.max(0, Math.min(100, (remainingMs / INACTIVITY_GRACE_MS) * 100))}%`;
        }
        if (remainingMs <= 0) {
          executeTimeoutLogout();
        }
      };

      tick();
      countdownInterval = window.setInterval(tick, 500);

      overlay.querySelector('#btnIdleContinue')?.addEventListener('click', async () => {
        removeOverlay();
        resetTimer();
        lastActivityHeartbeat = Date.now();
        try {
          await authenticatedApiFetch('/api/erp/session/heartbeat', {
            method: 'POST',
            body: { resumedAfterWarning: true },
          });
        } catch {
          // Heartbeat best-effort
        }
        showToast('Sessão renovada com segurança.');
      });

      overlay.querySelector('#btnIdleLogoutNow')?.addEventListener('click', () => {
        removeOverlay();
        this._logout('logged_out');
      });
    };

    const resetTimer = () => {
      if (warningOpen) return;
      const now = Date.now();
      if (now - lastThrottleReset < 800) return;
      lastThrottleReset = now;

      if (warningTimer) {
        window.clearTimeout(warningTimer);
      }
      warningTimer = window.setTimeout(showInactivityWarning, INACTIVITY_WARNING_MS);

      if (now - lastActivityHeartbeat > 4 * 60 * 1000) {
        lastActivityHeartbeat = now;
        authenticatedApiFetch('/api/erp/session/heartbeat', { method: 'POST', body: {} }).catch(() => {});
      }
    };

    ['mousedown', 'keydown', 'scroll', 'touchstart', 'pointermove'].forEach((evt) => {
      window.addEventListener(evt, resetTimer, { passive: true });
    });

    if (!this._boundAuthRequired) {
      this._boundAuthRequired = true;
      window.addEventListener('spark:auth-required', (ev) => {
        const errCode = ev?.detail?.error;
        if (errCode === 'SESSION_TIMED_OUT' || errCode === 'TOKEN_REVOKED' || errCode === 'INVALID_TOKEN') {
          removeOverlay();
          this._logout('timeout');
        } else if (errCode === 'PASSWORD_CHANGE_REQUIRED') {
          window.location.reload();
        }
      });
    }

    lastThrottleReset = 0;
    resetTimer();
  }

  _evaluateCashLowAlert({ onBoot = false, onMutation = false, onNavigate = false, force = false } = {}) {
    if (!this.currentProfile) return;
    const canSeeCashAlert =
      hasPermission(this.currentProfile, 'op_obras', 'pagamentos') ||
      hasPermission(this.currentProfile, 'rh_recibos', 'emitir') ||
      hasPermission(this.currentProfile, 'dashboard', 'valores');
    if (!canSeeCashAlert) return;

    const state = store.getState();
    const cfg = state.cashAlertConfig || { enabled: true, minBalance: 5000, frequency: 'ao_entrar' };
    if (!cfg.enabled) return;

    const cashSummary = computeCompanyCashSummary(state);
    const balance = cashSummary.currentBalance;
    if (balance >= cfg.minBalance) {
      try {
        window.sessionStorage.removeItem(CASH_ALERT_SESSION_KEY);
      } catch {
        // Ignore storage
      }
      return;
    }

    const modalOverlay = document.getElementById('erpModalOverlay');
    if (!force && modalOverlay?.classList.contains('is-open')) return;

    const freq = cfg.frequency || 'ao_entrar';
    const today = todayISO();

    if (!force) {
      if (freq === 'diario' && balance >= 0) {
        try {
          if (window.localStorage.getItem(CASH_ALERT_DAILY_KEY) === today) return;
        } catch {
          // Ignore storage
        }
      } else if (freq === 'ao_entrar') {
        if (onNavigate) return;
        try {
          const prevWarned = window.sessionStorage.getItem(CASH_ALERT_SESSION_KEY);
          if (prevWarned !== null && !onBoot) {
            const prevBal = Number(prevWarned);
            if (!onMutation || balance >= prevBal) return;
          } else if (prevWarned !== null && onBoot) {
            return;
          }
        } catch {
          // Ignore storage
        }
      } else if (freq === 'sempre' && !onBoot && !onMutation && !onNavigate) {
        return;
      }
    }

    try {
      window.sessionStorage.setItem(CASH_ALERT_SESSION_KEY, String(balance));
      window.localStorage.setItem(CASH_ALERT_DAILY_KEY, today);
    } catch {
      // Ignore storage
    }

    const deficit = Math.max(0, Number((cfg.minBalance - balance).toFixed(2)));
    const isNegative = balance < 0;

    openModal({
      title: isNegative ? 'Alerta Crítico: Caixa da Empresa Negativo' : 'Alerta de Caixa Baixo — Limite Atingido',
      subtitle: 'Monitorização financeira automática · Regra configurada pela gestão',
      size: 'md',
      bodyHtml: `
        <div class="erp-smart-banner" style="border-left-color:var(--erp-danger);margin-bottom:14px;">
          <span>
            <strong>Atenção à Tesouraria:</strong> O Saldo Real do Caixa da Empresa encontra-se
            <strong style="color:var(--erp-danger);">${escapeHtml(formatCurrency(deficit))} abaixo</strong> do limite mínimo de segurança configurado.
          </span>
        </div>

        <div class="erp-summary-box">
          <div>
            <div class="erp-summary-item__label">Saldo Real do Caixa</div>
            <div class="erp-summary-item__val erp-summary-item__val--danger">${escapeHtml(formatCurrency(balance))}</div>
          </div>
          <div>
            <div class="erp-summary-item__label">Limite Mínimo Definido</div>
            <div class="erp-summary-item__val">${escapeHtml(formatCurrency(cfg.minBalance))}</div>
          </div>
          <div>
            <div class="erp-summary-item__label">Em Falta p/ Meta</div>
            <div class="erp-summary-item__val" style="color:var(--erp-warning);">${escapeHtml(formatCurrency(deficit))}</div>
          </div>
        </div>
      `,
      footerHtml: `
        <button type="button" class="erp-btn erp-btn--outline" id="btnCashAlertGoConfig">Configurar Limite</button>
        <button type="button" class="erp-btn erp-btn--outline" id="btnCashAlertGoReports">Abrir Caixa &amp; Relatórios</button>
        <button type="button" class="erp-btn erp-btn--primary" data-modal-close>Entendido</button>
      `,
      onMount: (modal) => {
        modal.querySelector('#btnCashAlertGoConfig')?.addEventListener('click', () => {
          closeModal();
          this.activeRoute = 'conta-configuracoes';
          this.render();
        });
        modal.querySelector('#btnCashAlertGoReports')?.addEventListener('click', () => {
          closeModal();
          if (this._canAccessRoute('relatorios-avancados')) {
            this.activeRoute = 'relatorios-avancados';
            this.render();
          }
        });
      },
    });
  }

  async _logout(reason = 'logged_out') {
    this._closeMobileSidebar();
    await signOutUser();
    window.location.replace(`/login/?reason=${encodeURIComponent(reason)}`);
  }

  _handleQuickAction(action) {
    if (!this._canQuickAction(action)) {
      showToast('Não tem permissão para executar esta ação.', 'warning');
      return;
    }

    if (action === 'new-employee') {
      this.activeRoute = 'rh-funcionarios';
      this.rhFuncionarios.viewMode = 'directory';
      this.render();
      this.rhFuncionarios.openNewEmployee();
    } else if (action === 'attendance-daily') {
      this.activeRoute = 'rh-funcionarios';
      this.rhFuncionarios.viewMode = 'daily';
      this.render();
      showToast('Folha de presenças diária aberta.');
    } else if (action === 'attendance-report') {
      this.activeRoute = 'rh-funcionarios';
      this.rhFuncionarios.viewMode = 'report';
      this.render();
    } else if (action === 'payroll-sheet') {
      this.activeRoute = 'rh-pagamentos';
      this.render();
    } else if (action === 'new-payslip') {
      this.activeRoute = 'rh-recibos';
      this.render();
      this.rhRecibos.openNewPayslip(this.month);
    } else if (action === 'new-project') {
      const targetStatus = ROUTES[this.activeRoute]?.status || this.opObras.statusFilter || 'em_andamento';
      if (this.activeRoute !== 'op-obras' && !ROUTES[this.activeRoute]?.status) {
        this.activeRoute = 'op-obras';
      }
      this.render();
      this.opObras.openNewProject(targetStatus === 'all' ? 'em_andamento' : targetStatus);
    } else if (action === 'new-invoice') {
      if (this.activeRoute !== 'op-obras' && !ROUTES[this.activeRoute]?.status) {
        this.activeRoute = 'op-obras';
      }
      this.render();
      this.opObras.openLaunchInvoiceModal();
    } else if (action === 'new-tech-manager') {
      this.activeRoute = 'op-responsaveis';
      this.render();
      this.opResponsaveis.openNewTechnicalManager();
    } else if (action === 'view-ongoing') {
      this.activeRoute = 'op-obras';
      this.opObras.setStatusFilter('em_andamento');
      this.render();
    } else if (action === 'new-user') {
      this.activeRoute = 'admin-utilizadores';
      this.render();
      this.adminUtilizadores.openNewUserModal();
    }
  }

  _closeMobileSidebar() {
    this.sidebar?.classList.remove('is-open');
    this.backdrop?.classList.remove('is-open');
  }

  _updateSidebarBadges() {
    const state = store.getState();
    const setBadge = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    setBadge('cntEmployees', state.employees.length);
    setBadge('cntPayroll', state.employees.filter((e) => e.status === 'ativo').length);
    setBadge('cntPayslips', state.payslips.length);
    setBadge('cntCandidates', (state.candidates || []).length);
    setBadge('cntObras', state.projects.length);
    setBadge('cntAndamento', state.projects.filter((p) => p.status === 'em_andamento').length);
    setBadge('cntIniciar', state.projects.filter((p) => p.status === 'a_iniciar').length);
    setBadge('cntConcluidas', state.projects.filter((p) => p.status === 'concluida').length);
    setBadge('cntResponsaveis', (state.technicalManagers || []).length);
    setBadge('cntUsers', this.adminUtilizadores.getUsersCount());
  }

  render() {
    if (!this._canAccessRoute(this.activeRoute)) {
      const firstAllowed = Object.keys(ROUTES).find((k) => this._canAccessRoute(k));
      if (firstAllowed) {
        this.activeRoute = firstAllowed;
      } else {
        if (this.kickerEl) this.kickerEl.textContent = 'Acesso Restrito';
        if (this.titleEl) this.titleEl.textContent = 'Sem Módulos Atribuídos';
        document.querySelectorAll('[data-route]').forEach((btn) => btn.classList.remove('is-active'));
        if (this.workspace) {
          this.workspace.innerHTML = `
            <div class="erp-panel" style="padding:28px;text-align:center;">
              <h2 class="erp-panel__title">Sem permissões ativas</h2>
              <p class="erp-panel__subtitle" style="margin-top:6px;">A sua conta ainda não possui módulos autorizados. Contacte o administrador do sistema.</p>
            </div>
          `;
        }
        return;
      }
    }

    const route = ROUTES[this.activeRoute] || ROUTES.dashboard;
    if (this.kickerEl) this.kickerEl.textContent = route.kicker;
    if (this.titleEl) this.titleEl.textContent = route.title;

    const highlightedNavRoute = ['op-andamento', 'op-iniciar', 'op-concluidas'].includes(this.activeRoute)
      ? 'op-obras'
      : this.activeRoute;
    document.querySelectorAll('[data-route]').forEach((btn) => {
      btn.classList.toggle('is-active', btn.dataset.route === highlightedNavRoute);
    });

    this._updateSidebarBadges();

    const ctx = {
      month: this.month,
      search: this.search,
      currentProfile: this.currentProfile,
      can: (mod, act) => (this.currentProfile ? hasPermission(this.currentProfile, mod, act) : false),
    };
    if (this.activeRoute === 'dashboard') {
      this.dashboard.render(this.workspace, ctx);
    } else if (this.activeRoute === 'relatorios-avancados') {
      this.relatoriosAvancados.render(this.workspace, ctx);
    } else if (this.activeRoute === 'rh-funcionarios') {
      this.rhFuncionarios.render(this.workspace, ctx);
    } else if (this.activeRoute === 'rh-pagamentos') {
      this.rhPagamentos.render(this.workspace, ctx);
    } else if (this.activeRoute === 'rh-recibos') {
      this.rhRecibos.render(this.workspace, ctx);
    } else if (this.activeRoute === 'rh-candidaturas') {
      this.rhCandidaturas.render(this.workspace, ctx);
    } else if (this.activeRoute === 'admin-utilizadores') {
      this.adminUtilizadores.render(this.workspace, ctx);
    } else if (this.activeRoute === 'op-responsaveis') {
      this.opResponsaveis.render(this.workspace, ctx);
    } else if (this.activeRoute === 'conta-configuracoes') {
      this.contaConfiguracoes.render(this.workspace, {
        currentProfile: this.currentProfile,
        currentUser: this.currentUser,
      });
    } else {
      this.opObras.render(this.workspace, { ...ctx, statusFilter: route.status });
    }
  }
}

function showForcedPasswordChangeGate({ user, profile, onComplete }) {
  const authGate = document.getElementById('erpAuthGate');
  const forceGate = document.getElementById('erpForcePasswordGate');
  const infoEl = document.getElementById('forcePwUserInfo');
  const alertEl = document.getElementById('forcePwAlert');
  const form = document.getElementById('forcePwForm');
  const newPwInput = document.getElementById('forceNewPassword');
  const confirmPwInput = document.getElementById('forceConfirmPassword');
  const checklistEl = document.getElementById('forcePwChecklist');
  const saveBtn = document.getElementById('btnSaveForcedPw');
  const logoutBtn = document.getElementById('btnForcePwLogout');

  if (authGate) authGate.classList.add('is-hidden');
  if (!forceGate) return;
  forceGate.classList.remove('is-hidden');

  const displayName = profile?.nome_completo || user?.email || '';
  if (infoEl && displayName) {
    infoEl.textContent = `Olá ${displayName}, a sua conta foi criada com uma senha provisória. Por segurança, crie agora uma nova palavra-passe definitiva antes de aceder ao sistema.`;
  }

  const showGateError = (msg) => {
    if (!alertEl) return;
    alertEl.className = 'erp-force-pw-alert is-visible erp-force-pw-alert--error';
    alertEl.textContent = msg;
  };

  forceGate.querySelectorAll('[data-toggle-pw]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = document.getElementById(btn.dataset.togglePw);
      if (!target) return;
      const isPw = target.type === 'password';
      target.type = isPw ? 'text' : 'password';
      btn.textContent = isPw ? 'OCULTAR' : 'MOSTRAR';
    });
  });

  const validateRules = () => {
    const { valid, rules } = validateStrongPassword(newPwInput?.value || '', confirmPwInput?.value || '');
    checklistEl?.querySelectorAll('[data-rule]').forEach((li) => {
      const met = Boolean(rules[li.dataset.rule]);
      li.classList.toggle('is-valid', met);
      li.classList.toggle('is-invalid', !met);
    });
    return valid;
  };

  newPwInput?.addEventListener('input', validateRules);
  confirmPwInput?.addEventListener('input', validateRules);
  validateRules();

  logoutBtn?.addEventListener('click', async () => {
    await signOutUser();
    window.location.replace('/login/?reason=logged_out');
  });

  form?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!validateRules()) {
      showGateError(
        'A nova palavra-passe deve cumprir todos os requisitos (mín. 8 caracteres, maiúscula, minúscula, número, carácter especial ex: @ e confirmação igual).'
      );
      return;
    }

    if (saveBtn) {
      saveBtn.disabled = true;
      saveBtn.textContent = 'A guardar palavra-passe...';
    }

    try {
      const supabase = await getSupabaseClient();
      if (!supabase) throw new Error('Serviço de autenticação temporariamente indisponível.');

      const { error: updateErr } = await supabase.auth.updateUser({
        password: newPwInput.value,
      });
      if (updateErr) {
        throw new Error(translateAuthError(updateErr));
      }

      const completion = await authenticatedApiFetch('/api/auth/complete-password-change', {
        method: 'POST',
        body: { newPassword: newPwInput.value },
      });

      const updatedProfile = completion?.profile || {
        ...(profile || {}),
        senha_provisoria: false,
      };
      showToast('Palavra-passe definitiva guardada com segurança!');
      onComplete(updatedProfile);
    } catch (err) {
      showGateError(translateAuthError(err) || err?.message || 'Não foi possível atualizar a sua palavra-passe.');
      if (saveBtn) {
        saveBtn.disabled = false;
        saveBtn.textContent = 'Guardar Nova Palavra-passe e Entrar';
      }
    }
  });
}

async function bootstrapErp() {
  const combinedUrl = `${window.location.search || ''}&${window.location.hash || ''}`;
  if (
    combinedUrl.includes('type=recovery') ||
    combinedUrl.includes('token_hash=') ||
    combinedUrl.includes('recovery_token=')
  ) {
    window.location.replace(`/login/${window.location.search}${window.location.hash}`);
    return;
  }

  const auth = await verifyAuthenticatedUser();
  if (!auth.authenticated || !auth.session?.access_token) {
    const redirectTarget = encodeURIComponent(window.location.pathname + window.location.search);
    window.location.replace(`/login/?reason=unauthenticated&redirect=${redirectTarget}`);
    return;
  }

  if (isRecoverySessionToken(auth.session.access_token)) {
    window.location.replace('/login/?mode=recovery');
    return;
  }

  const backendCheck = await verifyWithBackendEndpoint(auth.session.access_token);
  if (!backendCheck.authenticated || !backendCheck.profile) {
    if (backendCheck.error === 'RECOVERY_PASSWORD_REQUIRED') {
      window.location.replace('/login/?mode=recovery');
      return;
    }
    await signOutUser();
    const reason =
      backendCheck.error === 'ACCOUNT_DISABLED'
        ? 'disabled'
        : backendCheck.error === 'VERIFICATION_UNAVAILABLE'
          ? 'unavailable'
          : 'unauthenticated';
    window.location.replace(`/login/?reason=${reason}`);
    return;
  }

  const profile = backendCheck.profile;
  const mustChangePassword = Boolean(
    profile?.senha_provisoria || auth.user?.app_metadata?.must_change_password
  );

  if (mustChangePassword) {
    showForcedPasswordChangeGate({
      user: auth.user,
      profile,
      onComplete: async (updatedProfile) => {
        try {
          await store.init(updatedProfile);
        } catch (err) {
          showToast(err?.message || 'Erro ao sincronizar dados iniciais.', 'error');
        }
        const app = new ErpApp();
        app.init(auth.user, updatedProfile);
      },
    });
    return;
  }

  try {
    await store.init(profile);
  } catch (err) {
    showToast(err?.message || 'Erro ao carregar dados do sistema.', 'error');
  }

  const app = new ErpApp();
  app.init(auth.user, profile);
}

document.addEventListener('DOMContentLoaded', () => {
  bootstrapErp();
});
