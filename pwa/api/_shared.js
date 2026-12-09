/*
 * Helpers shared by the review and plan functions. The leading underscore
 * keeps Vercel from deploying this file as a function.
 */
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'qwen/qwen3.8-27b';

export function textModel() {
  return process.env.GROQ_TEXT_MODEL || process.env.GROQ_MODEL || DEFAULT_MODEL;
}

export function newRid() {
  return randomUUID().slice(0, 8);
}

// One JSON log line per call, tied together by rid.
export function makeLogger(rid, scope) {
  const t0 = Date.now();
  const emit = (level, msg, meta = {}) => {
    const line = JSON.stringify({ level, scope, msg, rid, elapsed_ms: Date.now() - t0, ...meta });
    (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(line);
  };
  return {
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}

export function missingEnv() {
  return ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'GROQ_API_KEY'].filter(k => !process.env[k]);
}

// Service-role client: bypasses RLS, so every query must scope to a user id.
export function serviceClient() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// The user behind a request's Bearer token, or null.
export async function verifyUser(supabase, req) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return null;
  const { data, error } = await supabase.auth.getUser(token);
  return error ? null : data?.user || null;
}

// Ask a Groq text model for a JSON object. Throws on any failure.
export async function groqJSON({ system, user, maxTokens = 2000, temperature = 0.3, log }) {
  const model = textModel();
  const t = Date.now();
  const res = await fetch(GROQ_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model,
      temperature,
      max_tokens: maxTokens,
      response_format: { type: 'json_object' },
      messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    }),
  });
  if (!res.ok) {
    log?.error('groq error', { status: res.status, body: (await res.text()).slice(0, 500) });
    throw new Error(`Groq API error (${res.status})`);
  }
  const completion = await res.json();
  log?.info('groq ok', {
    model,
    groq_ms: Date.now() - t,
    prompt_tokens: completion.usage?.prompt_tokens,
    completion_tokens: completion.usage?.completion_tokens,
  });
  const content = completion.choices?.[0]?.message?.content || '';
  // Some models wrap JSON in a <think> block or code fence despite the format.
  const json = content.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/```(?:json)?/g, '').trim();
  return { data: JSON.parse(json), model };
}

/* ---------- time zones ---------- */

export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function zonedParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(date);
  const get = type => Number(parts.find(p => p.type === type).value);
  return { y: get('year'), m: get('month'), d: get('day'), h: get('hour'), min: get('minute'), s: get('second') };
}

// 'YYYY-MM-DD' for date in tz.
export function localDate(date, tz) {
  const p = zonedParts(date, tz);
  return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
}

export function localHour(date, tz) {
  return zonedParts(date, tz).h;
}

// Milliseconds tz is ahead of UTC at date.
function offsetMs(date, tz) {
  const p = zonedParts(date, tz);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) - Math.floor(date.getTime() / 1000) * 1000;
}

// Local midnight of 'YYYY-MM-DD' in tz, as a Date.
function localMidnight(dayStr, tz) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d);
  let t = guess - offsetMs(new Date(guess), tz);
  t = guess - offsetMs(new Date(t), tz); // second pass settles DST edges
  return new Date(t);
}

// [start, end) of a local day in tz, as ISO strings.
export function dayBounds(dayStr, tz) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10);
  return [localMidnight(dayStr, tz).toISOString(), localMidnight(next, tz).toISOString()];
}

export function isDayString(s) {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
}
