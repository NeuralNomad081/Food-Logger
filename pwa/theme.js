/*
 * Light / dark / system theme. A classic script loaded in <head> so the
 * resolved theme is on <html data-theme> before the first paint (no flash).
 * The choice is per device, in localStorage; 'system' follows the OS.
 * data-theme always holds the resolved theme ('light' | 'dark'), so the CSS
 * defines dark mode once; get() returns the stored choice.
 */
(() => {
  const KEY = 'foodlog:theme';
  const BAR = { light: '#F2F3EE', dark: '#111613' }; // = --paper
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const still = matchMedia('(prefers-reduced-motion: reduce)');

  const get = () => {
    try { return ['light', 'dark'].includes(localStorage.getItem(KEY)) ? localStorage.getItem(KEY) : 'system'; } catch { return 'system'; }
  };

  function apply() {
    const pref = get();
    const root = document.documentElement;
    const resolved = pref === 'system' ? (dark.matches ? 'dark' : 'light') : pref;
    root.setAttribute('data-theme', resolved);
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

  // Crossfade the whole page between themes instead of snapping.
  function applyAnimated() {
    const root = document.documentElement;
    if (!document.startViewTransition || still.matches) return apply();
    root.dataset.vt = 'theme';
    const vt = document.startViewTransition(apply);
    vt.finished.finally(() => { delete root.dataset.vt; });
  }

  function set(pref) {
    try {
      if (pref === 'system') localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, pref);
    } catch { /* private mode: applies for this page only */ }
    applyAnimated();
  }

  dark.addEventListener('change', applyAnimated);
  window.foodlogTheme = { get, set };
  apply();
})();
