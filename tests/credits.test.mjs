import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isUnlimited, parseGrant, hashToken, tokenMatches, newToken, chargeCredit } from '../pwa/api/_credits.js';

const env = { ADMIN_EMAIL: ' Admin@Example.com ' };

test('only the admin email is unlimited, case-insensitively', () => {
  assert.equal(isUnlimited({ email: 'admin@example.com' }, env), true);
  assert.equal(isUnlimited({ email: 'ADMIN@example.com' }, env), true);
  assert.equal(isUnlimited({ email: 'someone@example.com' }, env), false);
  assert.equal(isUnlimited({ email: '' }, env), false);
  assert.equal(isUnlimited({ email: 'admin@example.com' }, {}), false);
});

test('parseGrant accepts whole numbers 1..100', () => {
  assert.equal(parseGrant('5'), 5);
  assert.equal(parseGrant(100), 100);
  for (const bad of ['0', '-1', '101', '2.5', 'x', '', undefined]) assert.equal(parseGrant(bad), null);
});

test('tokens match only their own hash', () => {
  const t = newToken();
  assert.equal(tokenMatches(t, hashToken(t)), true);
  assert.equal(tokenMatches(newToken(), hashToken(t)), false);
  assert.equal(tokenMatches(undefined, hashToken(t)), false);
  assert.equal(tokenMatches(t, 'abc'), false);
});

function fakeDb(balance) {
  const calls = [];
  return {
    calls,
    rpc: async (fn, args) => {
      calls.push(fn);
      if (fn === 'spend_ai_credit') return { data: balance > 0 ? --balance : -1 };
      if (fn === 'add_ai_credits') return { data: (balance += args.p_n) };
    },
  };
}
const fakeRes = () => { const h = {}; return { h, setHeader: (k, v) => { h[k] = v; } }; };

test('chargeCredit spends, refunds once and reports the balance', async () => {
  process.env.ADMIN_EMAIL = 'admin@example.com';
  const db = fakeDb(2), res = fakeRes();
  const c = await chargeCredit(db, { id: 'u1', email: 'a@b.c' }, res);
  assert.equal(c.ok, true);
  assert.equal(res.h['X-AI-Credits'], '1');
  await c.refund(); await c.refund();
  assert.equal(res.h['X-AI-Credits'], '2');
  assert.deepEqual(db.calls, ['spend_ai_credit', 'add_ai_credits']);
});

test('chargeCredit refuses at zero and skips the admin', async () => {
  process.env.ADMIN_EMAIL = 'admin@example.com';
  const res = fakeRes();
  assert.equal((await chargeCredit(fakeDb(0), { id: 'u1', email: 'a@b.c' }, res)).ok, false);
  assert.equal(res.h['X-AI-Credits'], '0');
  const db = fakeDb(0), res2 = fakeRes();
  const c = await chargeCredit(db, { id: 'u2', email: 'admin@example.com' }, res2);
  assert.equal(c.ok, true);
  assert.equal(res2.h['X-AI-Credits'], 'unlimited');
  assert.deepEqual(db.calls, []);
});
