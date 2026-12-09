/*
 * Celebration effects: confetti, full-screen overlays (one at a time),
 * the "+10 XP" float and number count-ups. Everything degrades to a plain
 * fade or an instant value under prefers-reduced-motion.
 */
import { $, el } from './ui.js';

export function reducedMotion() {
  return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// Browsers block vibration until the user has tapped the page.
function buzz(pattern) {
  if (!navigator.userActivation?.hasBeenActive) return;
  try { navigator.vibrate?.(pattern); } catch { /* not supported */ }
}

/* ---------- numbers ---------- */

const ease = t => 1 - Math.pow(1 - t, 3);

export function countUp(node, from, to, ms = 700) {
  const fmt = n => Math.round(n).toLocaleString();
  if (reducedMotion() || from === to) { node.textContent = fmt(to); return; }
  const start = performance.now();
  node.textContent = fmt(from);
  const step = now => {
    const t = Math.min(1, (now - start) / ms);
    node.textContent = fmt(from + (to - from) * ease(t));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- confetti ---------- */

const COLORS = ['#F26B1D', '#E3A21A', '#1E5A3A', '#7B5CD6', '#4BA3E3', '#E0533D'];

export function confetti({ count = 120, origin } = {}) {
  if (reducedMotion()) return;
  const canvas = el('canvas', 'confetti');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = window.innerWidth, h = window.innerHeight;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  document.body.appendChild(canvas);
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  const ox = origin?.x ?? w / 2, oy = origin?.y ?? h * 0.35;
  const parts = Array.from({ length: count }, () => {
    const a = Math.random() * Math.PI * 2;
    const v = 4 + Math.random() * 8;
    return {
      x: ox, y: oy, vx: Math.cos(a) * v, vy: Math.sin(a) * v - 6,
      w: 6 + Math.random() * 6, h: 4 + Math.random() * 4,
      r: Math.random() * Math.PI, vr: (Math.random() - .5) * .3,
      c: COLORS[(Math.random() * COLORS.length) | 0],
    };
  });
  const end = performance.now() + 2500;
  const frame = now => {
    ctx.clearRect(0, 0, w, h);
    const fade = Math.max(0, Math.min(1, (end - now) / 600));
    for (const p of parts) {
      p.vy += 0.25; p.vx *= 0.99; p.x += p.vx; p.y += p.vy; p.r += p.vr;
      ctx.save();
      ctx.globalAlpha = fade;
      ctx.translate(p.x, p.y);
      ctx.rotate(p.r);
      ctx.fillStyle = p.c;
      ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
      ctx.restore();
    }
    if (now < end) requestAnimationFrame(frame);
    else canvas.remove();
  };
  requestAnimationFrame(frame);
}

/* ---------- XP float ---------- */

export function xpFloat(anchor, amount) {
  const r = anchor.getBoundingClientRect();
  const chip = el('span', 'xp-float', `+${amount} XP`);
  chip.style.left = `${r.left + r.width / 2}px`;
  chip.style.top = `${r.top}px`;
  document.body.appendChild(chip);
  chip.addEventListener('animationend', () => chip.remove());
  if (reducedMotion()) setTimeout(() => chip.remove(), 900);
}

/* ---------- overlays ---------- */

let queue = Promise.resolve();

function flameArt(cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('class', `icon ${cls}`);
  s.setAttribute('aria-hidden', 'true');
  const u = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  u.setAttribute('href', '#i-flame');
  s.appendChild(u);
  return s;
}

function iconArt(id, cls) {
  const s = flameArt(cls);
  s.firstChild.setAttribute('href', `#${id}`);
  return s;
}

function content(kind, data) {
  switch (kind) {
    case 'streak': {
      const num = el('span', 'ov-num', String(data.from));
      setTimeout(() => countUp(num, data.from, data.to, 900), 350);
      return {
        cls: 'ov-streak', art: el('div', 'ov-flame', [flameArt('ov-flame-icon')]),
        nodes: [
          num,
          el('p', 'ov-kicker', `${data.to}-day streak`),
          el('h2', 'ov-title', data.to - data.from > 1 ? 'You hit your goals while you were away!' : 'Yesterday you hit your goals!'),
          data.freezes ? el('p', 'ov-sub', `${data.freezes} streak freeze${data.freezes === 1 ? '' : 's'} ready`) : null,
        ],
        confetti: true,
      };
    }
    case 'level':
      return {
        cls: 'ov-level', art: el('div', 'ov-medal', [iconArt('i-star', 'ov-medal-icon'), el('span', null, String(data.level))]),
        nodes: [el('p', 'ov-kicker', 'Level up'), el('h2', 'ov-title', `Level ${data.level}!`), el('p', 'ov-sub', 'Keep logging and hitting your goals to earn XP.')],
        confetti: true,
      };
    case 'badge':
      return {
        cls: 'ov-badge', art: el('div', 'ov-medal badge-medal', [iconArt(data.icon, 'ov-medal-icon')]),
        nodes: [el('p', 'ov-kicker', 'Badge unlocked'), el('h2', 'ov-title', data.name), el('p', 'ov-sub', data.desc)],
        confetti: true,
      };
    case 'token':
      return {
        cls: 'ov-token', art: el('div', 'ov-medal badge-medal', [iconArt('b-treat', 'ov-medal-icon')]),
        nodes: [
          el('p', 'ov-kicker', 'Cheat day'),
          el('h2', 'ov-title', 'Cheat day earned!'),
          el('p', 'ov-sub', `You hold ${data.tokens} of 3.`),
        ],
        confetti: true,
      };
    case 'welcome':
      return {
        cls: 'ov-welcome', art: el('div', 'ov-flame', [flameArt('ov-flame-icon')]),
        nodes: [
          el('p', 'ov-kicker', 'New'),
          el('h2', 'ov-title', 'Welcome to streaks'),
          el('p', 'ov-sub', 'Every day you eat within your goals adds a flame. It shows up the next morning.'),
          el('div', 'ov-stats', [
            el('span', null, [el('strong', null, String(data.streak)), ' day streak']),
            el('span', null, [el('strong', null, String(data.level)), ' level']),
            el('span', null, [el('strong', null, String(data.badges)), ' badges']),
          ]),
        ],
        confetti: false,
      };
    default: // reset
      return {
        cls: 'ov-reset', art: el('div', 'ov-flame cold', [flameArt('ov-flame-icon')]),
        nodes: data.to > 0
          ? [el('h2', 'ov-title', `Your streak is now ${data.to}`), el('p', 'ov-sub', 'An edited meal changed an earlier day. Keep hitting your goals to build it back up.')]
          : [el('h2', 'ov-title', 'Streak reset'), el('p', 'ov-sub', "Today's a fresh start. Hit your goals and the flame comes back tomorrow.")],
        confetti: false,
      };
  }
}

function show(kind, data) {
  return new Promise(resolve => {
    const root = $('overlay-root');
    const c = content(kind, data);
    const btn = el('button', 'primary-btn ov-btn', kind === 'reset' ? 'OK' : 'Continue');
    btn.type = 'button';
    const card = el('div', `ov-card ${c.cls}`, [c.art, ...c.nodes.filter(Boolean), btn]);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-label', card.querySelector('.ov-title')?.textContent || 'Celebration');
    const ov = el('div', 'overlay', [card]);
    root.appendChild(ov);
    if (c.confetti) {
      buzz([30, 40, 30]);
      setTimeout(() => confetti(), reducedMotion() ? 0 : 450);
    }
    const prev = document.activeElement;
    btn.focus({ preventScroll: true });
    const close = () => {
      document.removeEventListener('keydown', onKey);
      ov.classList.add('closing');
      setTimeout(() => { ov.remove(); prev?.focus?.({ preventScroll: true }); resolve(); }, reducedMotion() ? 0 : 180);
    };
    const onKey = e => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); close(); } };
    document.addEventListener('keydown', onKey);
    btn.addEventListener('click', close);
    ov.addEventListener('click', e => { if (e.target === ov) close(); });
  });
}

// Overlays wait for the one before to close.
export function queueOverlay(kind, data) {
  queue = queue.then(() => show(kind, data));
  return queue;
}
