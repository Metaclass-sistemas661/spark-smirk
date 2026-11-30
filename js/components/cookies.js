/* ═══════════════════════════════════════════════════════════
   SPARK & SMIRK — Banner de Consentimento de Cookies (RGPD)
   ═══════════════════════════════════════════════════════════ */

const DEFAULT_STORAGE_KEY = 'spark_smirk_cookie_consent_v1';
const POLICY_VERSION = '2026-11';

export class CookieConsent {
  constructor(options = {}) {
    this.storageKey = options.storageKey || DEFAULT_STORAGE_KEY;
    this.policyUrl = options.policyUrl || '/termos-de-uso/#privacidade';
    this.banner = null;
    this.settingsPanel = null;
    this.toggleBtn = null;
    this.acceptBtn = null;
    this.rejectBtn = null;
    this.saveBtn = null;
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
      // Ignora erro caso o navegador bloqueie armazenamento local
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
    wrapper.setAttribute('aria-label', 'Preferências de cookies');
    wrapper.setAttribute('aria-hidden', 'true');
    wrapper.hidden = true;

    wrapper.innerHTML = `
      <div class="cookie-banner__inner">
        <div class="cookie-banner__main">
          <p class="cookie-banner__text">
            Utilizamos cookies para melhorar a sua experiência e manter os seus dados seguros.
            <a class="cookie-banner__policy-link" data-cookie-policy-link>Política de Privacidade</a>
          </p>

          <div class="cookie-banner__actions">
            <button type="button" class="cookie-banner__pill-btn" data-cookie-action="accept-all">
              Aceitar todos
            </button>
            <button type="button" class="cookie-banner__pill-btn" data-cookie-action="save-custom" hidden>
              Guardar preferências
            </button>
            <button type="button" class="cookie-banner__text-btn" data-cookie-action="toggle-settings" aria-expanded="false" aria-controls="cookie-banner-settings">
              Gerir preferências
            </button>
            <button type="button" class="cookie-banner__text-btn" data-cookie-action="essential-only">
              Rejeitar todos
            </button>
          </div>
        </div>

        <div class="cookie-banner__settings" id="cookie-banner-settings" hidden>
          <div class="cookie-banner__option">
            <div class="cookie-banner__option-info">
              <span class="cookie-banner__option-title">Estritamente necessários</span>
              <p class="cookie-banner__option-desc">Sempre ativos para garantir segurança, estabilidade e registo da sua escolha.</p>
            </div>
            <label class="cookie-switch cookie-switch--locked" aria-label="Cookies estritamente necessários sempre ativos">
              <input type="checkbox" checked disabled>
              <span class="cookie-switch__slider"></span>
            </label>
          </div>

          <div class="cookie-banner__option">
            <div class="cookie-banner__option-info">
              <label for="cookie-opt-preferences" class="cookie-banner__option-title">Preferências</label>
              <p class="cookie-banner__option-desc">Permite memorizar preferências simples de navegação no website.</p>
            </div>
            <label class="cookie-switch" for="cookie-opt-preferences">
              <input type="checkbox" id="cookie-opt-preferences">
              <span class="cookie-switch__slider"></span>
            </label>
          </div>

          <div class="cookie-banner__option">
            <div class="cookie-banner__option-info">
              <label for="cookie-opt-analytics" class="cookie-banner__option-title">Análise e desempenho</label>
              <p class="cookie-banner__option-desc">Dados agregados para avaliar estabilidade e desempenho das páginas.</p>
            </div>
            <label class="cookie-switch" for="cookie-opt-analytics">
              <input type="checkbox" id="cookie-opt-analytics">
              <span class="cookie-switch__slider"></span>
            </label>
          </div>
        </div>
      </div>
    `;

    const policyLink = wrapper.querySelector('[data-cookie-policy-link]');
    if (policyLink) {
      policyLink.href = this.policyUrl;
    }

    this.banner = wrapper;
    this.settingsPanel = wrapper.querySelector('#cookie-banner-settings');
    this.toggleBtn = wrapper.querySelector('[data-cookie-action="toggle-settings"]');
    this.acceptBtn = wrapper.querySelector('[data-cookie-action="accept-all"]');
    this.rejectBtn = wrapper.querySelector('[data-cookie-action="essential-only"]');
    this.saveBtn = wrapper.querySelector('[data-cookie-action="save-custom"]');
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
      }
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && this.banner && !this.banner.hidden) {
        if (this.isSettingsOpen) {
          this._setSettingsExpanded(false);
        } else if (this.state) {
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
      this.toggleBtn.textContent = this.isSettingsOpen ? 'Fechar preferências' : 'Gerir preferências';
    }
    if (this.acceptBtn) {
      this.acceptBtn.hidden = this.isSettingsOpen;
    }
    if (this.saveBtn) {
      this.saveBtn.hidden = !this.isSettingsOpen;
    }
  }

  show(expandSettings = false) {
    if (!this.banner) return;
    this._syncUIWithState();
    this._setSettingsExpanded(expandSettings);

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
