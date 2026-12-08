// Screen / input type, shared by components that behave differently on a phone (like YouTube's mobile site):
// menus become bottom sheets, the mini player becomes a bar, "Up next" uses full-size cards.
import { ref } from 'vue';

function media(query) {
  const mq = window.matchMedia(query);
  const r = ref(mq.matches);
  mq.addEventListener?.('change', (e) => { r.value = e.matches; });
  return r;
}

export const isPhone = media('(max-width: 640px)');
// Touch screens cannot hover: no hover previews, no hover highlights.
export const canHover = media('(hover: hover)');

// On-screen keyboard: iOS Safari (and Android without resizes-content) does not shrink the layout viewport when the
// keyboard opens, so a bottom sheet anchored to the bottom of the screen ends up behind the keyboard. Expose the
// visible area as CSS variables so dialogs can sit inside it.
const vv = window.visualViewport;
if (vv) {
  const root = document.documentElement.style;
  const sync = () => {
    root.setProperty('--vv-top', `${vv.offsetTop}px`);
    root.setProperty('--vv-h', `${vv.height}px`);
  };
  vv.addEventListener('resize', sync);
  vv.addEventListener('scroll', sync);
  sync();
}

// No pinch / double-tap zoom of the whole page (the image viewer has its own zoom, from pointer events). iOS Safari
// ignores user-scalable=no in the viewport tag, so its native pinch gesture is also cancelled here; the CSS
// touch-action on <html> covers the other browsers and double-tap zoom.
for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });
