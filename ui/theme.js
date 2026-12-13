// Runs before first paint so the page never flashes the wrong side. Follows the system until the
// visitor picks one.
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem('vibekey-theme');
  } catch {
    /* storage unavailable: follow the system */
  }
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const apply = () => (document.documentElement.dataset.theme = saved === 'light' || saved === 'dark' ? saved : dark.matches ? 'dark' : 'light');
  apply();
  dark.addEventListener('change', () => {
    if (document.documentElement.dataset.picked) return;
    apply();
    document.dispatchEvent(new Event('themechange'));
  });
})();
