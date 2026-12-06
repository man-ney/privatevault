// Light is the default theme. The chosen theme is applied to <html data-theme> and remembered in this
// browser, so the page does not flash the wrong theme before a logged-in user's own setting loads.
const KEY = 'pv-theme';
const valid = (t) => (t === 'dark' || t === 'light' ? t : 'light');

export function currentTheme() {
  let t = 'light';
  try { t = valid(localStorage.getItem(KEY)); } catch { /* storage unavailable */ }
  return t;
}

export function applyTheme(t) {
  const theme = valid(t);
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', theme === 'dark' ? '#0f0f10' : '#ffffff');
  try { localStorage.setItem(KEY, theme); } catch { /* storage unavailable */ }
  return theme;
}
