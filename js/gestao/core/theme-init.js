/* Inicialização imediata do tema e máscara visual (CSP strict-safe, sem inline scripts) */
try {
  if (window.localStorage.getItem('spark_erp_theme') === 'dark') {
    document.documentElement.setAttribute('data-erp-theme', 'dark');
  }
  if (window.localStorage.getItem('spark_erp_values_masked') === '1') {
    document.documentElement.setAttribute('data-erp-values-masked', 'true');
  }
} catch {
  // Ignorar caso localStorage não esteja acessível
}
