import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  groqChat, parseModelJSON, retryAfterMs, backoffMs, isRetryable, GroqError,
} from '../pwa/api/_groq.js';

function response(status, body = {}, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => headers[k.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

// A fake clock: sleep advances time instead of waiting.
function clock() {
  let t = 1_000_000;
  const waits = [];
  return {
    now: () => t,
    sleep: async ms => { waits.push(ms); t += ms; },
    waits,
  };
}

function fakeFetch(replies) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push(init);
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  };
  return { impl, calls };
}

const ok = response(200, { choices: [{ message: { content: '{"a":1}' } }] });

test('returns the completion on the first success', async () => {
  const c = clock();
  const f = fakeFetch([ok]);
  const out = await groqChat({ model: 'm' }, { fetchImpl: f.impl, ...c, apiKey: 'k' });
  assert.equal(out.attempts, 1);
  assert.equal(out.completion.choices[0].message.content, '{"a":1}');
  assert.equal(f.calls[0].headers.Authorization, 'Bearer k');
  assert.ok(f.calls[0].signal, 'each attempt has an abort signal');
});

test('retries 429 and honours Retry-After', async () => {
  const c = clock();
  const f = fakeFetch([response(429, {}, { 'retry-after': '2' }), ok]);
  const out = await groqChat({}, { fetchImpl: f.impl, ...c, random: () => 0 });
  assert.equal(out.attempts, 2);
  assert.deepEqual(c.waits, [2000]);
});

test('retries 5xx and network errors with exponential backoff', async () => {
  const c = clock();
  const f = fakeFetch([response(503), new TypeError('fetch failed'), ok]);
  const out = await groqChat({}, { fetchImpl: f.impl, ...c, random: () => 0 });
  assert.equal(out.attempts, 3);
  assert.deepEqual(c.waits, [500, 1000]);
});

test('does not retry a 400', async () => {
  const c = clock();
  const f = fakeFetch([response(400), ok]);
  await assert.rejects(groqChat({}, { fetchImpl: f.impl, ...c }), err => err instanceof GroqError && err.status === 400);
  assert.equal(f.calls.length, 1);
});

test('gives up after maxAttempts', async () => {
  const c = clock();
  const f = fakeFetch([response(500), response(500), response(500), ok]);
  await assert.rejects(groqChat({}, { fetchImpl: f.impl, ...c, random: () => 0 }), /Groq API error \(500\)/);
  assert.equal(f.calls.length, 3);
});

test('reports a timeout as a GroqError', async () => {
  const c = clock();
  const timeout = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
  const f = fakeFetch([timeout]);
  await assert.rejects(groqChat({}, { fetchImpl: f.impl, ...c, maxAttempts: 1 }), /timed out/);
});

test('stops retrying when the deadline is close', async () => {
  const c = clock();
  // Retry-After longer than what's left of a 12 s deadline: no second attempt fits.
  const f = fakeFetch([response(429, {}, { 'retry-after': '10' }), ok]);
  await assert.rejects(groqChat({}, { fetchImpl: f.impl, ...c, deadlineMs: 12_000 }), /429/);
  assert.equal(f.calls.length, 1);
});

test('retryAfterMs reads seconds and HTTP dates', () => {
  assert.equal(retryAfterMs('3'), 3000);
  assert.equal(retryAfterMs(null), null);
  assert.equal(retryAfterMs('soon'), null);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(retryAfterMs('Thu, 01 Jan 2026 00:00:05 GMT', now), 5000);
});

test('backoffMs grows, jitters and caps at 10 s', () => {
  assert.equal(backoffMs(1, null, () => 0), 500);
  assert.equal(backoffMs(2, null, () => 0), 1000);
  assert.equal(backoffMs(2, null, () => 1), 1500);
  assert.equal(backoffMs(10, null, () => 0), 10_000);
  assert.equal(backoffMs(1, 60_000), 10_000);
});

test('isRetryable', () => {
  for (const s of [429, 408, 500, 503]) assert.equal(isRetryable(s), true);
  for (const s of [400, 401, 413]) assert.equal(isRetryable(s), false);
});

test('parseModelJSON strips think blocks and code fences', () => {
  assert.deepEqual(parseModelJSON('<think>hmm</think>\n```json\n{"x": 2}\n```'), { x: 2 });
  assert.deepEqual(parseModelJSON('{"y":1}'), { y: 1 });
  assert.throws(() => parseModelJSON('not json'));
});
