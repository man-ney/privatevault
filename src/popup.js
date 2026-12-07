// Keeps popup menus fully visible: inside the window, inside the scrolling panel they sit in (e.g. the "Up next"
// list, which would clip them), and not under a sticky bar above them (top bar, filter chips / selection bar,
// the "Up next" header), which would cover them.
const MARGIN = 8;
const STICKY_BARS = '.topbar, .chips, .selbar, .side-head';

// Top edge below which nothing covers `el`: the lowest sticky/fixed bar above `limit` (a y position) that
// overlaps `el` horizontally.
function visibleTop(el, limit) {
  const box = el.getBoundingClientRect();
  let top = 0;
  for (const bar of document.querySelectorAll(STICKY_BARS)) {
    if (bar.contains(el)) continue;
    const pos = getComputedStyle(bar).position;
    if (pos !== 'sticky' && pos !== 'fixed') continue;
    const r = bar.getBoundingClientRect();
    if (r.height && r.bottom <= limit + 1 && r.right > box.left && r.left < box.right) top = Math.max(top, r.bottom);
  }
  return top;
}

function visibleArea(el) {
  let top = visibleTop(el, el.parentElement.getBoundingClientRect().top), bottom = window.innerHeight;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (/(auto|scroll|hidden)/.test(getComputedStyle(p).overflowY)) {
      const r = p.getBoundingClientRect();
      top = Math.max(top, r.top); bottom = Math.min(bottom, r.bottom);
    }
  }
  return { top: top + MARGIN, bottom: bottom - MARGIN };
}

// A ⋮ menu: below its button when it fits, otherwise above it; when it fits neither way, on the roomier side
// with a scrollbar.
export function placeMenu(menu) {
  if (!menu) return;
  menu.classList.remove('up');
  menu.style.maxHeight = '';
  const area = visibleArea(menu);
  const anchor = menu.parentElement.getBoundingClientRect();
  const height = menu.offsetHeight;
  const below = area.bottom - menu.getBoundingClientRect().top;
  const above = anchor.top - area.top;
  if (height <= below) return;
  if (height <= above || above > below) {
    menu.classList.add('up');
    if (height > above) menu.style.maxHeight = `${Math.max(120, above)}px`;
  } else {
    menu.style.maxHeight = `${Math.max(120, below)}px`;
  }
}

// A menu that must stay where it is (the player's settings, anchored to the bottom of the video): when its top
// is hidden under a sticky bar, scroll the page just enough to reveal it.
export function revealMenu(menu) {
  if (!menu || document.fullscreenElement) return;
  const r = menu.getBoundingClientRect();
  const hidden = visibleTop(menu, r.bottom) + MARGIN - r.top;
  if (hidden > 0) window.scrollBy({ top: -hidden, behavior: 'smooth' });
}
