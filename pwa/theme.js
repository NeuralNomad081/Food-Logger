/*
 * Light / dark / system theme. A classic script loaded in <head> so the
 * chosen theme is on <html> before the first paint (no flash). The choice
 * is per device, in localStorage; 'system' follows the OS.
 */
(() => {
  const KEY = 'foodlog:theme';
  const BAR = { light: '#F7F7F4', dark: '#111613' };
  const dark = matchMedia('(prefers-color-scheme: dark)');

  const get = () => {
    try { return ['light', 'dark'].includes(localStorage.getItem(KEY)) ? localStorage.getItem(KEY) : 'system'; } catch { return 'system'; }
  };

  function apply() {
    const pref = get();
    const root = document.documentElement;
    if (pref === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', pref);
    const resolved = pref === 'system' ? (dark.matches ? 'dark' : 'light') : pref;
    root.style.colorScheme = resolved;
    // One theme-color tag that tracks the resolved theme (browser chrome).
    document.querySelectorAll('meta[name="theme-color"][media]').forEach(m => m.remove());
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta.content = BAR[resolved];
  }

  function set(pref) {
    try {
      if (pref === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, pref);
    } catch { /* private mode: applies for this page only */ }
    apply();
  }

  dark.addEventListener('change', apply);
  window.foodlogTheme = { get, set };
  apply();
})();
