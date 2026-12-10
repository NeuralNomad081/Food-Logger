/*
 * Manage users: the admin's dashboard (api/admin.js). Invite or add people,
 * remove them, set their AI credits and answer credit requests. app.js
 * shows the entry point only to the admin; the server checks again.
 */
import { FoodAPI } from './db.js';
import { createLogger } from './logger.js';
import { $, el, toast } from './ui.js';

const log = createLogger('users');
let users = [];
let busy = false;

function ago(iso) {
  if (!iso) return '';
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 90) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function button(cls, label, onClick) {
  const b = el('button', cls, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function numberInput(value, min, max, label) {
  const i = el('input', 'input users-num');
  Object.assign(i, { type: 'number', inputMode: 'numeric', min, max, step: 1, value: String(value) });
  i.setAttribute('aria-label', label);
  return i;
}

// Run one admin action and redraw from the users list it returns.
async function act(body, okMessage) {
  if (busy) return false;
  busy = true;
  $('users-body').classList.add('is-busy');
  try {
    const out = await FoodAPI.admin(body);
    users = out.users;
    if (okMessage) toast(okMessage);
    return true;
  } catch (err) {
    log.warn(body.action, 'failed:', err.message);
    toast(err.message, 4000);
    return false;
  } finally {
    busy = false;
    $('users-body').classList.remove('is-busy');
    render();
  }
}

function inviteForm() {
  const email = el('input', 'input');
  Object.assign(email, { type: 'email', placeholder: 'friend@example.com', autocomplete: 'off', inputMode: 'email' });
  email.setAttribute('aria-label', 'Email address');
  const run = async action => {
    const v = email.value.trim();
    if (!v) { email.focus(); return; }
    const ok = await act({ action, email: v },
      action === 'invite' ? `Invite sent to ${v}` : `${v} added. They can sign in with an email code.`);
    if (ok) email.value = '';
  };
  return el('section', 'users-invite', [
    el('label', 'field-label', 'Add someone'),
    email,
    el('div', 'users-invite-actions', [
      button('primary-btn', 'Send invite', () => run('invite')),
      button('secondary-btn', 'Add without email', () => run('add')),
    ]),
    el('p', 'muted sheet-hint', 'An invite emails them a sign-in link. "Add" just creates the account, and they sign in with a code as usual. New users start with 5 credits.'),
  ]);
}

function userCard(u) {
  const meta = u.invited ? 'Invited, hasn’t signed in yet'
    : u.lastSignInAt ? `Active ${ago(u.lastSignInAt)} · joined ${ago(u.createdAt)}`
      : `Joined ${ago(u.createdAt)}`;
  const head = el('div', 'users-head', [
    el('div', 'users-who', [el('b', 'users-email', u.email), el('small', 'muted', meta)]),
    u.unlimited ? el('span', 'users-badge', 'Admin · unlimited') : null,
  ]);
  if (u.unlimited) return el('article', 'users-card', [head]);

  const input = numberInput(u.balance, 0, 1000, `AI credits for ${u.email}`);
  const save = button('text-btn primary', 'Save', () =>
    act({ action: 'setCredits', userId: u.id, balance: Number(input.value) }, `Credits set to ${input.value}`));
  save.disabled = true;
  input.addEventListener('input', () => { save.disabled = input.value === '' || Number(input.value) === u.balance; });
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !save.disabled) save.click(); });
  const plus = button('text-btn', '+5', () =>
    act({ action: 'setCredits', userId: u.id, balance: Math.min(1000, u.balance + 5) }, `Added 5 credits for ${u.email}`));

  const credits = el('div', `users-credits${u.balance <= 0 ? ' empty' : ''}`, [
    el('span', 'field-label', 'AI credits'), input, save, plus,
  ]);

  let request = null;
  if (u.request) {
    const amount = numberInput(5, 1, 100, 'Credits to grant');
    request = el('div', 'users-request', [
      el('p', null, [el('b', null, 'Asked for more credits'), el('small', 'muted', ` · ${ago(u.request.createdAt)}`)]),
      u.request.note ? el('p', 'muted', `“${u.request.note}”`) : null,
      el('div', 'users-request-actions', [
        amount,
        button('primary-btn', 'Approve', () => act(
          { action: 'decide', requestId: u.request.id, approve: true, amount: Number(amount.value) },
          `Approved ${amount.value} credits`)),
        button('secondary-btn', 'Decline', () => act(
          { action: 'decide', requestId: u.request.id, approve: false }, 'Request declined')),
      ]),
    ]);
  }

  const remove = button('text-btn users-remove', 'Remove user', () => {
    if (!confirm(`Remove ${u.email}? This deletes their account, meals, photos, plans and reviews. It can’t be undone.`)) return;
    act({ action: 'remove', userId: u.id }, `${u.email} removed`);
  });

  return el('article', `users-card${u.request ? ' has-request' : ''}`, [head, request, credits, remove]);
}

function render() {
  const body = $('users-body');
  if (!body) return;
  const pending = users.filter(u => u.request).length;
  body.replaceChildren(
    inviteForm(),
    el('p', 'users-summary muted', users.length
      ? `${users.length} user${users.length === 1 ? '' : 's'}${pending ? ` · ${pending} credit request${pending === 1 ? '' : 's'} waiting` : ''}`
      : 'Loading users…'),
    ...users.map(userCard),
  );
}

export async function openUsers() {
  $('users-screen').hidden = false;
  render();
  await act({ action: 'list' });
}

export function closeUsers() {
  $('users-screen').hidden = true;
}

export function resetUsers() {
  users = [];
  closeUsers();
}

$('users-close').addEventListener('click', closeUsers);
$('users-refresh').addEventListener('click', () => act({ action: 'list' }, 'Updated'));
