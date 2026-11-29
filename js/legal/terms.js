/* ═══════════════════════════════════════════════════════════
   SPARK & SMIRK — Página Dedicada de Termos de Uso & Cookies
   ═══════════════════════════════════════════════════════════ */

import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import Lenis from 'lenis';
import { SmoothScroll } from '../core/smooth-scroll.js';
import { Navbar } from '../components/navbar.js';
import { WhatsApp } from '../components/whatsapp.js';
import { CookieConsent } from '../components/cookies.js';

gsap.registerPlugin(ScrollTrigger);
window.gsap = gsap;
window.ScrollTrigger = ScrollTrigger;
window.Lenis = Lenis;

function initLegalPage() {
  const smoothScroll = new SmoothScroll();
  smoothScroll.init();

  const navbar = new Navbar();
  navbar.init();

  const cookies = new CookieConsent();
  cookies.init();

  const whatsapp = new WhatsApp({
    phoneNumber: '351965834197',
    message: 'Olá! Gostaria de obter esclarecimentos sobre os Termos de Uso ou Privacidade da Spark & Smirk.',
  });
  whatsapp.init();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initLegalPage);
} else {
  initLegalPage();
}
