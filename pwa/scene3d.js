/*
 * Floating 3D food scene behind sign-in and onboarding.
 *
 * Pure DOM + CSS: each object is a few nested elements whose layered
 * gradients render a lit, glossy solid (styles.css, "3D scene"). Depth is a
 * per-object --z between 0 (far: small, soft focus, slow) and 1 (near: big,
 * sharp, strong parallax). The pointer, or device tilt where the browser
 * allows it without a permission prompt, sets --mx/--my on the scene and CSS
 * transitions smooth the motion, so there is no animation loop to run.
 * setSceneStep() pans the whole scene a little as onboarding advances.
 */
import { el } from './ui.js';
import { reducedMotion } from './celebrate.js';

// kind, x%, y%, depth, size px, tilt (flat things turn with the pointer)
const LAYOUT = [
  ['tomato',  8, 14, .85, 92, 0],
  ['lime',   78,  9, .55, 84, 1],
  ['bubble', 60, 30, .95, 120, 0],
  ['leaf',   80, 50, .7, 70, 1],
  ['avocado', 4, 58, .6, 96, 1],
  ['berry',  30, 6, .3, 34, 0],
  ['ring',   20, 36, .4, 74, 1],
  ['egg',    74, 74, .8, 78, 0],
  ['berry',  50, 88, .5, 40, 0],
  ['bubble', 14, 86, .35, 56, 0],
  ['tomato', 92, 92, .25, 44, 0],
];

function object([kind, x, y, z, size, tilt], i) {
  const shape = el('span', `o3-shape o3-${kind}`, kind === 'avocado' ? [el('i', 'o3-pit')] : null);
  const node = el('span', 'o3', [el('span', 'o3-tilt', [el('span', 'o3-float', [shape])])]);
  const s = node.style;
  s.setProperty('--x', `${x}%`);
  s.setProperty('--y', `${y}%`);
  s.setProperty('--z', z);
  s.setProperty('--size', `${size}px`);
  s.setProperty('--tilt', tilt);
  s.setProperty('--k', i);
  // Desynchronise the bobbing so nothing moves in step.
  s.setProperty('--bob', `${5.5 + ((i * 7) % 5) * 0.9}s`);
  s.setProperty('--phase', `${-i * 1.3}s`);
  s.setProperty('--spin', `${(i % 2 ? 1 : -1) * (8 + (i * 5) % 14)}deg`);
  if (z < .45) node.classList.add('far');
  return node;
}

export function mountScene(host) {
  if (host.querySelector('.scene3d')) return host.querySelector('.scene3d')._api;
  const scene = el('div', 'scene3d', LAYOUT.map(object));
  scene.setAttribute('aria-hidden', 'true');
  host.prepend(scene);

  let frame = 0;
  let mx = 0;
  let my = 0;
  const apply = () => {
    frame = 0;
    scene.style.setProperty('--mx', mx.toFixed(3));
    scene.style.setProperty('--my', my.toFixed(3));
  };
  const queue = () => { if (!frame) frame = requestAnimationFrame(apply); };
  const onPointer = e => {
    if (e.pointerType === 'touch') return; // a finger on a form isn't a look-around
    mx = (e.clientX / innerWidth) * 2 - 1;
    my = (e.clientY / innerHeight) * 2 - 1;
    queue();
  };
  const onTilt = e => {
    if (e.gamma == null) return;
    mx = Math.max(-1, Math.min(1, e.gamma / 30));
    my = Math.max(-1, Math.min(1, (e.beta - 45) / 30));
    queue();
  };

  const still = reducedMotion();
  if (!still) {
    addEventListener('pointermove', onPointer, { passive: true });
    // iOS asks permission for motion; don't prompt just for decoration.
    if (typeof DeviceOrientationEvent !== 'undefined' && !DeviceOrientationEvent.requestPermission) {
      addEventListener('deviceorientation', onTilt, { passive: true });
    }
  }

  scene._api = {
    el: scene,
    destroy() {
      removeEventListener('pointermove', onPointer);
      removeEventListener('deviceorientation', onTilt);
      if (frame) cancelAnimationFrame(frame);
      scene.remove();
    },
  };
  return scene._api;
}

export function setSceneStep(host, step) {
  host.querySelector('.scene3d')?.style.setProperty('--step', String(step));
}

export function unmountScene(host) {
  host.querySelector('.scene3d')?._api.destroy();
}
