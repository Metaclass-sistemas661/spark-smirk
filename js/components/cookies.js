/* ═══════════════════════════════════════════════════════════
   SPARK & SMIRK — Gestão de Consentimento de Cookies (RGPD)
   ═══════════════════════════════════════════════════════════ */

const DEFAULT_STORAGE_KEY = 'spark_smirk_cookie_consent_v1';
const POLICY_VERSION = '2026-11';

export class CookieConsent {
  constructor(options = {}) {
    this.storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
    this.policyUrl = options.policyUrl || '/termos-de-uso/#cookies';
    this.banner = null;
    this.settingsPanel = null;
    this.toggleBtn = null;
    this.closeBtn = null;
    this.prefCheckbox = null;
    this.analyticsCheckbox = null;
    this.isSettingsOpen = false;
    this.state = null;
  }

  init() {
    if (document.getElementById('cookie-consent-banner')) return;

    this.state = this._readStoredConsent();
    this._renderBanner();
    this._bindGlobalTriggers();
    this._syncUIWithState();
    this._updateStatusBadges();

    if (!this.state || this.state.version !== POLICY_VERSION) {
      this.show(false);
    }
  }

  _readStoredConsent() {
    try {
      const raw = window.localStorage.getItem(this.storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      return {
        version: typeof parsed.version === 'string' ? parsed.version : POLICY_VERSION,
        essential: true,
        preferences: Boolean(parsed.preferences),
        analytics: Boolean(parsed.analytics),
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      };
    } catch {
      return null;
    }
  }

  _saveConsent(consent) {
    const payload = {
      version: POLICY_VERSION,
      essential: true,
      preferences: Boolean(consent.preferences),
      analytics: Boolean(consent.analytics),
      updatedAt: new Date().toISOString(),
    };

    try {
      window.localStorage.setItem(this.storageKey, JSON.stringify(payload));
    } catch {
      // Ignora erro caso o navegador bloqueie o armazenamento local
    }

    this.state = payload;
    this._syncUIWithState();
    this._updateStatusBadges();
    this.hide();

    window.dispatchEvent(
      new window.CustomEvent('spark:cookies-updated', {
        detail: payload,
      })
    );
  }

  _syncUIWithState() {
    const active = this.state || {
      essential: true,
      preferences: false,
      analytics: false,
    };

    if (this.prefCheckbox) {
      this.prefCheckbox.checked = Boolean(active.preferences);
    }
    if (this.analyticsCheckbox) {
      this.analyticsCheckbox.checked = Boolean(active.analytics);
    }

    const level =
      active.preferences && active.analytics
        ? 'all'
        : active.preferences || active.analytics
          ? 'custom'
          : this.state
            ? 'essential'
            : 'pending';

    document.documentElement.dataset.cookieConsent = level;
  }

  _updateStatusBadges() {
    const statusNodes = document.querySelectorAll('[data-cookie-status]');
    if (!statusNodes.length) return;

    let label = 'A aguardar decisão (apenas cookies estritamente necessários ativos).';
    if (this.state) {
      if (this.state.preferences && this.state.analytics) {
        label = 'Todos os cookies ativos (Essenciais, Preferências e Análise).';
      } else if (this.state.preferences || this.state.analytics) {
        const ativos = ['Essenciais'];
        if (this.state.preferences) ativos.push('Preferências');
        if (this.state.analytics) ativos.push('Análise');
        label = `Preferência personalizada ativa (${ativos.join(', ')}).`;
      } else {
        label = 'Apenas cookies estritamente necessários ativos.';
      }
    }

    statusNodes.forEach((node) => {
      node.textContent = label;
    });
  }

  _renderBanner() {
    const wrapper = document.createElement('aside');
    wrapper.id = 'cookie-consent-banner';
    wrapper.className = 'cookie-banner';
    wrapper.setAttribute('role', 'dialog');
    wrapper.setAttribute('aria-modal', 'false');
    wrapper.setAttribute('aria-labelledby', 'cookie-banner-title');
    wrapper.setAttribute('aria-hidden', 'true');
    wrapper.hidden = true;

    wrapper.innerHTML = `
      <div class="cookie-banner__header">
        <div class="cookie-banner__badge">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 2a10 10 0 1 0 10 10 4 4 0 0 1-5-5 4 4 0 0 1-5-5"/>
            <path d="M8.5 8.5v.01"/>
            <path d="M16 15.5v.01"/>
            <path d="M12 12v.01"/>
            <path d="M11 17v.01"/>
            <path d="M7 14v.01"/>
          </svg>
          <span>RGPD · Cookies &amp; Privacidade</span>
        </div>
        <button type="button" class="cookie-banner__close" data-cookie-action="close" aria-label="Fechar painel de cookies">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M18 6 6 18"/><path d="m6 6 12 12"/>
          </svg>
        </button>
      </div>

      <h3 class="cookie-banner__title" id="cookie-banner-title">Gerimos a sua privacidade com transparência</h3>
      <p class="cookie-banner__text">
        Este website utiliza cookies estritamente necessários para garantir a segurança e navegação técnica. Pode aceitar cookies adicionais de preferências e análise ou personalizar a sua escolha a qualquer momento.
        <a class="cookie-banner__policy-link" data-cookie-policy-link>Ler Política de Cookies e Termos de Uso</a>.
      </p>

      <div class="cookie-banner__settings" id="cookie-banner-settings" hidden>
        <div class="cookie-banner__option">
          <div class="cookie-banner__option-info">
            <div class="cookie-banner__option-head">
              <span class="cookie-banner__option-title">Estritamente Necessários</span>
              <span class="cookie-banner__pill">Sempre ativo</span>
            </div>
            <p class="cookie-banner__option-desc">Essenciais para segurança, navegação estável e registo da sua escolha de consentimento.</p>
          </div>
          <label class="cookie-switch cookie-switch--locked" aria-label="Cookies estritamente necessários sempre ativos">
            <input type="checkbox" checked disabled>
            <span class="cookie-switch__slider"></span>
          </label>
        </div>

        <div class="cookie-banner__option">
          <div class="cookie-banner__option-info">
            <label for="cookie-opt-preferences" class="cookie-banner__option-title">Preferências &amp; Funcionalidade</label>
            <p class="cookie-banner__option-desc">Permite memorizar preferências de navegação e interface entre visitas.</p>
          </div>
          <label class="cookie-switch" for="cookie-opt-preferences">
            <input type="checkbox" id="cookie-opt-preferences">
            <span class="cookie-switch__slider"></span>
          </label>
        </div>

        <div class="cookie-banner__option">
          <div class="cookie-banner__option-info">
            <label for="cookie-opt-analytics" class="cookie-banner__option-title">Análise &amp; Desempenho</label>
            <p class="cookie-banner__option-desc">Ajuda-nos a compreender de forma agregada e anónima como o website é utilizado para melhorar a experiência.</p>
          </div>
          <label class="cookie-switch" for="cookie-opt-analytics">
            <input type="checkbox" id="cookie-opt-analytics">
            <span class="cookie-switch__slider"></span>
          </label>
        </div>
      </div>

      <div class="cookie-banner__actions">
        <button type="button" class="cookie-banner__btn cookie-banner__btn--primary" data-cookie-action="accept-all">
          Aceitar Todos
        </button>
        <button type="button" class="cookie-banner__btn cookie-banner__btn--secondary" data-cookie-action="essential-only">
          Apenas Essenciais
        </button>
        <button type="button" class="cookie-banner__btn cookie-banner__btn--ghost" data-cookie-action="toggle-settings" aria-expanded="false" aria-controls="cookie-banner-settings">
          Personalizar
        </button>
        <button type="button" class="cookie-banner__btn cookie-banner__btn--save" data-cookie-action="save-custom" hidden>
          Guardar Preferências
        </button>
      </div>
    `;

    const policyLink = wrapper.querySelector('[data-cookie-policy-link]');
    if (policyLink) {
      policyLink.href = this.policyUrl;
    }

    this.banner = wrapper;
    this.settingsPanel = wrapper.querySelector('#cookie-banner-settings');
    this.toggleBtn = wrapper.querySelector('[data-cookie-action="toggle-settings"]');
    this.saveBtn = wrapper.querySelector('[data-cookie-action="save-custom"]');
    this.closeBtn = wrapper.querySelector('[data-cookie-action="close"]');
    this.prefCheckbox = wrapper.querySelector('#cookie-opt-preferences');
    this.analyticsCheckbox = wrapper.querySelector('#cookie-opt-analytics');

    wrapper.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-cookie-action]');
      if (!btn) return;

      const action = btn.dataset.cookieAction;
      if (action === 'accept-all') {
        this._saveConsent({ preferences: true, analytics: true });
      } else if (action === 'essential-only') {
        this._saveConsent({ preferences: false, analytics: false });
      } else if (action === 'toggle-settings') {
        this._setSettingsExpanded(!this.isSettingsOpen);
      } else if (action === 'save-custom') {
        this._saveConsent({
          preferences: Boolean(this.prefCheckbox?.checked),
          analytics: Boolean(this.analyticsCheckbox?.checked),
        });
      } else if (action === 'close') {
        this.hide();
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.banner && !this.banner.hidden) {
        if (this.isSettingsOpen) {
          this._setSettingsExpanded(false);
        } else {
          this.hide();
        }
      }
    });

    document.body.appendChild(wrapper);
  }

  _bindGlobalTriggers() {
    document.addEventListener('click', (event) => {
      const trigger = event.target.closest('[data-open-cookie-settings]');
      if (!trigger) return;
      event.preventDefault();
      this.show(true);
    });
  }

  _setSettingsExpanded(open) {
    this.isSettingsOpen = Boolean(open);
    if (this.settingsPanel) {
      this.settingsPanel.hidden = !this.isSettingsOpen;
    }
    if (this.toggleBtn) {
      this.toggleBtn.setAttribute('aria-expanded', String(this.isSettingsOpen));
      this.toggleBtn.hidden = this.isSettingsOpen;
    }
    if (this.saveBtn) {
      this.saveBtn.hidden = !this.isSettingsOpen;
    }
  }

  show(expandSettings = false) {
    if (!this.banner) return;
    this._syncUIWithState();
    this._setSettingsExpanded(expandSettings);

    if (this.closeBtn) {
      this.closeBtn.hidden = !this.state;
    }

    this.banner.hidden = false;
    this.banner.setAttribute('aria-hidden', 'false');
    document.body.classList.add('has-cookie-banner');

    window.requestAnimationFrame(() => {
      this.banner?.classList.add('is-visible');
    });
  }

  hide() {
    if (!this.banner) return;
    this.banner.classList.remove('is-visible');
    this.banner.setAttribute('aria-hidden', 'true');
    document.body.classList.remove('has-cookie-banner');

    window.setTimeout(() => {
      if (!this.banner?.classList.contains('is-visible')) {
        this.banner.hidden = true;
      }
    }, 260);
  }
}
