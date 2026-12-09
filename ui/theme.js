// Runs before first paint so the remembered theme never flashes. Dark is the default.
try {
  if (localStorage.getItem('vibekey-theme') === 'light') document.documentElement.dataset.theme = 'light';
} catch {
  /* storage unavailable: stay dark */
}
