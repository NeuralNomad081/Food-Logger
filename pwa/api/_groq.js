/*
 * Groq chat completions with a deadline and retries. Used by analyze.js
 * (vision) and _shared.js groqJSON (text). No dependencies, so it is tested
 * directly in tests/groq.test.mjs. Underscore prefix: not a Vercel route.
 *
 * Retries 429, 5xx, network errors and per-attempt timeouts with
 * exponential backoff plus jitter, honouring Retry-After when Groq sends
 * one. Never starts an attempt it can't finish before the overall deadline.
 */

export const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

export const ATTEMPT_TIMEOUT_MS = 25_000;
export const DEADLINE_MS = 60_000;
export const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 500;
const MAX_WAIT_MS = 10_000;
// An attempt is only worth starting with at least this much time left.
const MIN_ATTEMPT_MS = 5_000;

export class GroqError extends Error {
  constructor(message, status = null) {
    super(message);
    this.name = 'GroqError';
    this.status = status;
  }
}

export function isRetryable(status) {
  return status === 429 || status === 408 || (status >= 500 && status <= 599);
}

// Milliseconds a Retry-After header asks for (seconds or an HTTP date), or null.
export function retryAfterMs(header, now = Date.now()) {
  if (header === null || header === undefined || header === '') return null;
  const secs = Number(header);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(header);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// Wait before retry number `attempt` (1 = first retry): Retry-After when
// given, else 500 ms · 2^(attempt-1) with up to 50% jitter; capped at 10 s.
export function backoffMs(attempt, retryAfter = null, random = Math.random) {
  const base = retryAfter ?? BASE_BACKOFF_MS * 2 ** (attempt - 1) * (1 + random() * 0.5);
  return Math.min(MAX_WAIT_MS, Math.round(base));
}

// Strip a <think> block or code fence some models add despite JSON mode, then parse.
export function parseModelJSON(content) {
  const json = String(content ?? '')
    .replace(/<think>[\s\S]*?<\/think>/g, '')
    .replace(/```(?:json)?/g, '')
    .trim();
  return JSON.parse(json);
}

const defaultSleep = ms => new Promise(r => setTimeout(r, ms));

/*
 * POST body to Groq; returns the parsed completion. Throws GroqError when
 * every attempt fails or a non-retryable status comes back.
 */
export async function groqChat(body, {
  apiKey = process.env.GROQ_API_KEY,
  log,
  fetchImpl = fetch,
  sleep = defaultSleep,
  now = Date.now,
  random = Math.random,
  attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  deadlineMs = DEADLINE_MS,
  maxAttempts = MAX_ATTEMPTS,
} = {}) {
  const deadline = now() + deadlineMs;
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const left = Math.max(1, deadline - now());
    const t = now();
    let res;
    try {
      res = await fetchImpl(GROQ_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(Math.min(attemptTimeoutMs, left)),
      });
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
      lastError = new GroqError(timedOut ? 'Groq request timed out' : `Could not reach Groq: ${err?.message}`);
      log?.warn('groq attempt failed', { attempt, reason: timedOut ? 'timeout' : 'network', groq_ms: now() - t });
      if (attempt < maxAttempts && !(await waitBeforeRetry(attempt, null))) break;
      continue;
    }
    if (res.ok) {
      const completion = await res.json();
      return { completion, attempts: attempt, groq_ms: now() - t };
    }
    const errBody = (await res.text().catch(() => '')).slice(0, 500);
    lastError = new GroqError(`Groq API error (${res.status})`, res.status);
    if (!isRetryable(res.status)) {
      log?.error('groq error', { status: res.status, body: errBody });
      throw lastError;
    }
    log?.warn('groq attempt failed', { attempt, status: res.status, body: errBody.slice(0, 200) });
    if (attempt < maxAttempts && !(await waitBeforeRetry(attempt, retryAfterMs(res.headers?.get?.('retry-after'), now())))) break;
  }
  log?.error('groq gave up', { detail: lastError?.message, status: lastError?.status });
  throw lastError ?? new GroqError('Groq request failed');

  async function waitBeforeRetry(attempt, retryAfter) {
    const wait = backoffMs(attempt, retryAfter, random);
    // No useful attempt fits after the wait: give up rather than retry early.
    if (deadline - now() - wait < MIN_ATTEMPT_MS) return false;
    await sleep(wait);
    return true;
  }
}
