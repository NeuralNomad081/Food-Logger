/* Small DOM and formatting helpers shared by the app's views. */

export const $ = id => document.getElementById(id);

// el('div', 'class', 'text' | [children])
export function el(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (Array.isArray(content)) node.append(...content.filter(c => c != null && c !== false));
  else if (content != null) node.textContent = content;
  return node;
}

export const fmt = n => Math.round(n).toLocaleString();

export function toast(msg, ms = 2400) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

// Progress bar against a goal; turns red past it.
export function bar(className, value, goal) {
  const fill = el('div', `${className}-fill${value > goal ? ' over' : ''}`);
  fill.style.width = `${Math.min(100, (value / goal) * 100)}%`;
  const track = el('div', className, [fill]);
  track.setAttribute('role', 'progressbar');
  track.setAttribute('aria-valuemin', '0');
  track.setAttribute('aria-valuemax', String(goal));
  track.setAttribute('aria-valuenow', String(Math.round(value)));
  return track;
}

// 'YYYY-MM-DD' of a timestamp (ms) or Date in this device's time zone.
export function localDayKey(t = Date.now()) {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Local Date at midnight for a 'YYYY-MM-DD' key.
export function dateFromKey(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

export function addDays(key, n) {
  const d = dateFromKey(key);
  d.setDate(d.getDate() + n);
  return localDayKey(d);
}

// Wire a .segmented[data-field] group: returns { get(), set(v) }.
export function segmented(group, onChange) {
  let value = null;
  const set = v => {
    value = v ?? null;
    for (const b of group.querySelectorAll('button')) {
      const on = b.dataset.value === value;
      b.classList.toggle('active', on);
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(on));
    }
  };
  group.addEventListener('click', e => {
    const b = e.target.closest('button[data-value]');
    if (!b) return;
    set(b.dataset.value);
    onChange?.(value);
  });
  return { get: () => value, set };
}
