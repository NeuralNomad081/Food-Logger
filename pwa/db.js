/*
 * Remote data layer — Supabase (Postgres + Storage + Auth).
 * Entry rows map to app objects:
 *   { id, timestamp(ms), meal, tags[], barcodes[], note, imagePath, thumbPath, analysis }
 */
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_ANON_KEY, isConfigured } from './config.js';
import { createLogger } from './logger.js';

const BUCKET = 'meals';
const log = createLogger('data');

const sb = isConfigured() ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY) : null;

function rowToEntry(row) {
  return {
    id: row.id,
    timestamp: Date.parse(row.eaten_at),
    meal: row.meal,
    tags: row.tags || [],
    barcodes: row.barcodes || [],
    note: row.note || '',
    imagePath: row.image_path,
    thumbPath: row.thumb_path,
    analysis: row.analysis || { status: 'pending' },
  };
}

function assertOk(error, context) {
  if (!error) return;
  // supabase-js 5xx errors arrive as AuthRetryableFetchError with message "{}".
  let msg = error.message;
  if (!msg || msg === '{}') {
    msg = error.code || (error.status ? `Server error (${error.status})` : 'Unknown error');
  }
  log.error(context || 'supabase error:', msg, error.status ? `status=${error.status}` : '');
  const err = new Error(msg);
  err.status = error.status;
  err.code = error.code;
  throw err;
}

// The server reports the AI credit balance in an X-AI-Credits header on
// every AI call; pass it on to the app as an 'ai-credits' event.
function noteCredits(v) {
  if (v === null || v === undefined || v === '') return;
  const detail = v === 'unlimited' ? { unlimited: true, balance: null } : { unlimited: false, balance: Number(v) };
  if (!detail.unlimited && !Number.isFinite(detail.balance)) return;
  window.dispatchEvent(new CustomEvent('ai-credits', { detail }));
}

// An Error carrying the server's error code (e.g. 'no_credits').
function apiError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

export const FoodAPI = {
  isConfigured,

  /* ---------- auth ---------- */

  onAuthChange(cb) {
    sb.auth.onAuthStateChange((event, session) => {
      log.info('auth event:', event, session ? `user=${session.user.id.slice(0, 8)}…` : 'no session');
      cb(session);
    });
  },

  async getSession() {
    const { data } = await sb.auth.getSession();
    log.debug('getSession:', data.session ? 'signed in' : 'signed out');
    return data.session;
  },

  async sendLoginEmail(email) {
    return log.time('sendLoginEmail', async () => {
      const { error } = await sb.auth.signInWithOtp({
        email,
        options: { emailRedirectTo: location.origin + location.pathname },
      });
      assertOk(error, 'sendLoginEmail:');
    });
  },

  async verifyCode(email, token) {
    return log.time('verifyCode', async () => {
      const { error } = await sb.auth.verifyOtp({ email, token, type: 'email' });
      assertOk(error, 'verifyCode:');
    });
  },

  async signOut() {
    log.info('signing out');
    const { error } = await sb.auth.signOut();
    if (error) {
      // Server unreachable — still end the session on this device.
      log.warn('global sign-out failed, signing out locally:', error.message);
      const { error: localErr } = await sb.auth.signOut({ scope: 'local' });
      assertOk(localErr, 'signOut:');
    }
  },

  /* ---------- daily goals ----------
   * Stored in auth user_metadata so they sync across devices with no schema
   * change. Shape: { calories, protein_g, carbs_g, fat_g } — each a positive
   * number or absent. */

  // goalHistory: [{ from: 'YYYY-MM-DD', goals }] (game.js), written with the
  // goals so past days keep being judged against the goals they had.
  async saveGoals(goals, goalHistory) {
    return log.time('saveGoals', async () => {
      const data = { goals };
      if (goalHistory) data.goal_history = goalHistory;
      const { data: res, error } = await sb.auth.updateUser({ data });
      assertOk(error, 'saveGoals:');
      log.debug('goal_history now', res.user?.user_metadata?.goal_history);
      return res.user?.user_metadata?.goals || {};
    });
  },

  async saveGoalHistory(goalHistory) {
    const { error } = await sb.auth.updateUser({ data: { goal_history: goalHistory } });
    assertOk(error, 'saveGoalHistory:');
  },

  // Cheat days spent: [{ day: 'YYYY-MM-DD', at: ms }].
  async saveCheatDays(list) {
    const { error } = await sb.auth.updateUser({ data: { cheat_days: list } });
    assertOk(error, 'saveCheatDays:');
  },

  // The day activity-adjusted judging starts, 'YYYY-MM-DD', with the weekly
  // usual-session count (U) older goals fall back to, in one write.
  async saveActivityFrom(key, usual) {
    const { error } = await sb.auth.updateUser({ data: { activity_from: key, activity_usual: usual } });
    assertOk(error, 'saveActivityFrom:');
  },

  // The day flat targets start (workouts bank instead of adjusting the goal).
  async saveFlatFrom(key) {
    const { error } = await sb.auth.updateUser({ data: { flat_from: key } });
    assertOk(error, 'saveFlatFrom:');
  },

  async markFlatPromptSeen() {
    const { error } = await sb.auth.updateUser({ data: { flat_prompt_seen: true } });
    assertOk(error, 'markFlatPromptSeen:');
  },

  async saveActivityUsual(usual) {
    const { error } = await sb.auth.updateUser({ data: { activity_usual: usual } });
    assertOk(error, 'saveActivityUsual:');
  },

  // Fresh user_metadata from the server (not the cached session copy).
  async getUserMetadata() {
    const { data, error } = await sb.auth.getUser();
    assertOk(error, 'getUserMetadata:');
    return data?.user?.user_metadata || {};
  },

  // What the game has already celebrated: { streak, level, badges[], at }.
  async saveGameSeen(seen) {
    const { error } = await sb.auth.updateUser({ data: { game_seen: seen } });
    assertOk(error, 'saveGameSeen:');
  },

  // Goals, profile (goal calculator inputs) and time zone in one update.
  // updateUser merges top-level metadata keys, so others are kept.
  // extra: more top-level keys to write in the same update (onboarded_at).
  async saveProfile(profile, goals, goalHistory, extra = {}) {
    return log.time('saveProfile', async () => {
      const data = { ...extra, profile };
      if (goals) data.goals = goals;
      if (goalHistory) data.goal_history = goalHistory;
      const { data: res, error } = await sb.auth.updateUser({ data });
      assertOk(error, 'saveProfile:');
      return res.user?.user_metadata || {};
    });
  },

  // Meals the user skipped, { 'YYYY-MM-DD': ['lunch', ...] }, in auth metadata.
  async saveSkippedMeals(map) {
    const { error } = await sb.auth.updateUser({ data: { skipped_meals: map } });
    assertOk(error, 'saveSkippedMeals:');
  },

  // Onboarding was finished or skipped; it isn't shown again.
  async markOnboarded() {
    const { data: res, error } = await sb.auth.updateUser({ data: { onboarded_at: new Date().toISOString() } });
    assertOk(error, 'markOnboarded:');
    return res.user?.user_metadata || {};
  },

  // The nightly review runs at 11 PM in this zone.
  async saveTimeZone(tz) {
    const { error } = await sb.auth.updateUser({ data: { tz } });
    assertOk(error, 'saveTimeZone:');
  },

  /* ---------- activity ---------- */

  // All of the user's activity_days rows (synced from Hevy), oldest first.
  async listActivity() {
    return log.time('listActivity', async () => {
      const { data, error } = await sb
        .from('activity_days')
        .select('day, workouts, minutes, burn_kcal')
        .order('day', { ascending: true });
      assertOk(error, 'listActivity:');
      return data;
    });
  },

  /* ---------- entries ---------- */

  async listEntries() {
    return log.time('listEntries', async () => {
      const { data, error } = await sb
        .from('entries')
        .select('*')
        .order('eaten_at', { ascending: false });
      assertOk(error, 'listEntries:');
      log.debug(`loaded ${data.length} entries`);
      return data.map(rowToEntry);
    });
  },

  // Blobs are optional: an image-less entry (a copied or suggested meal) skips
  // the uploads and stores null paths. entry.analysis, when given, is written
  // with the row; otherwise the column default ({status:'pending'}) applies.
  async createEntry(entry, imageBlob = null, thumbBlob = null) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in');
    const uid = session.user.id;
    const hasImage = !!(imageBlob && thumbBlob);
    const imagePath = hasImage ? `${uid}/${entry.id}.jpg` : null;
    const thumbPath = hasImage ? `${uid}/${entry.id}-thumb.jpg` : null;
    log.info(hasImage
      ? `createEntry ${entry.id.slice(0, 8)}… image=${Math.round(imageBlob.size / 1024)}KB thumb=${Math.round(thumbBlob.size / 1024)}KB`
      : `createEntry ${entry.id.slice(0, 8)}… (no image)`);

    if (hasImage) {
      await log.time('upload images', async () => {
        const opts = { contentType: 'image/jpeg', upsert: true };
        const [up1, up2] = await Promise.all([
          sb.storage.from(BUCKET).upload(imagePath, imageBlob, opts),
          sb.storage.from(BUCKET).upload(thumbPath, thumbBlob, opts),
        ]);
        assertOk(up1.error, 'upload image:');
        assertOk(up2.error, 'upload thumb:');
      });
    }

    return log.time('insert entry row', async () => {
      const row = {
        id: entry.id,
        eaten_at: new Date(entry.timestamp).toISOString(),
        meal: entry.meal,
        tags: entry.tags,
        note: entry.note,
        barcodes: entry.barcodes || [],
        image_path: imagePath,
        thumb_path: thumbPath,
      };
      if (entry.analysis) row.analysis = entry.analysis;
      const { data, error } = await sb.from('entries').insert(row).select().single();
      if (error) {
        // Best-effort cleanup of orphaned uploads.
        if (hasImage) {
          log.warn('insert failed, removing uploaded images');
          sb.storage.from(BUCKET).remove([imagePath, thumbPath]).catch(() => {});
        }
        assertOk(error, 'insert entry:');
      }
      return rowToEntry(data);
    });
  },

  async updateEntry(entry) {
    return log.time(`updateEntry ${entry.id.slice(0, 8)}…`, async () => {
      const { data, error } = await sb.from('entries').update({
        eaten_at: new Date(entry.timestamp).toISOString(),
        meal: entry.meal,
        tags: entry.tags,
        note: entry.note,
        barcodes: entry.barcodes || [],
      }).eq('id', entry.id).select().single();
      assertOk(error, 'updateEntry:');
      return rowToEntry(data);
    });
  },

  async deleteEntry(entry) {
    return log.time(`deleteEntry ${entry.id.slice(0, 8)}…`, async () => {
      // Row first: if it fails, the entry keeps its photo.
      const { error } = await sb.from('entries').delete().eq('id', entry.id);
      assertOk(error, 'delete row:');
      const paths = [entry.imagePath, entry.thumbPath].filter(Boolean);
      if (paths.length) {
        const { error: rmErr } = await sb.storage.from(BUCKET).remove(paths);
        if (rmErr) log.warn('entry deleted but images not removed:', rmErr.message, paths);
      }
    });
  },

  /* ---------- images ---------- */

  // Map of path -> signed URL (1h).
  async signUrls(paths) {
    const map = new Map();
    if (!paths.length) return map;
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(paths, 3600);
    assertOk(error, 'signUrls:');
    for (const item of data) {
      if (item.signedUrl) map.set(item.path, item.signedUrl);
      else log.warn('no signed url for', item.path, item.error || '');
    }
    log.debug(`signed ${map.size}/${paths.length} urls`);
    return map;
  },

  async downloadImage(path) {
    const { data, error } = await sb.storage.from(BUCKET).download(path);
    assertOk(error, `downloadImage ${path}:`);
    return data; // Blob
  },

  /* ---------- tags ---------- */

  async getTopTags(limit = 14) {
    const { data: top, error: rpcErr } = await sb.rpc('top_tags', { n: limit });
    if (!rpcErr) return (top || []).map(r => r.tag);
    // Fallback until public.top_tags exists in the live project.
    log.warn('top_tags rpc failed, counting in the browser:', rpcErr.message);
    const { data, error } = await sb.from('entries').select('tags');
    assertOk(error, 'getTopTags:');
    const counts = new Map();
    for (const row of data) {
      for (const t of row.tags || []) counts.set(t, (counts.get(t) || 0) + 1);
    }
    return [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([name]) => name);
  },

  /* ---------- day reviews ---------- */

  // Reviews for local days from..to ('YYYY-MM-DD', inclusive), keyed by day.
  async listReviews(from, to) {
    const { data, error } = await sb.from('day_reviews')
      .select('*').gte('day', from).lte('day', to);
    assertOk(error, 'listReviews:');
    return new Map(data.map(r => [r.day, r]));
  },

  // Ask the server to review a day now. Returns the review, or { skipped }.
  async requestReview(day, trigger = 'manual') {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    return log.time(`review ${day}`, () => this.callApi('/api/review', { day, tz, trigger }));
  },

  /* ---------- meal plans ---------- */

  async listPlans() {
    const { data, error } = await sb.from('meal_plans')
      .select('*').order('created_at', { ascending: false });
    assertOk(error, 'listPlans:');
    return data;
  },

  // Insert (no id) or update a plan; returns the saved row.
  async savePlan(plan) {
    const row = {
      title: plan.title, source: plan.source, days: plan.days,
      targets: plan.targets || {}, notes: plan.notes || '',
    };
    const q = plan.id
      ? sb.from('meal_plans').update({ ...row, updated_at: new Date().toISOString() }).eq('id', plan.id)
      : sb.from('meal_plans').insert(row);
    const { data, error } = await q.select().single();
    assertOk(error, 'savePlan:');
    return data;
  },

  async deletePlan(id) {
    const { error } = await sb.from('meal_plans').delete().eq('id', id);
    assertOk(error, 'deletePlan:');
  },

  // Make a plan the active one; null deactivates all.
  async activatePlan(id) {
    const { error } = await sb.rpc('activate_meal_plan', { plan_id: id });
    assertOk(error, 'activatePlan:');
  },

  // AI plan: { action: 'generate', days, notes } or { action: 'estimate', days }.
  async planWithAI(body) {
    return log.time(`plan ${body.action}`, () => this.callApi('/api/plan', body));
  },

  // "Log by typing" (api/daylog.js): { messages } -> { questions } | { meals, assumptions, dropped }.
  async dayLog(messages) {
    return log.time('daylog', () => this.callApi('/api/daylog', { messages }));
  },

  // Meal ideas for one slot: { slot, budget, avoid, count } -> { ideas: [meal] }.
  async suggestMeals(body) {
    return log.time('suggest meals', () => this.callApi('/api/plan', { action: 'suggest', ...body }));
  },

  // Recent Hevy workouts: { enabled: false } unless this account is the one
  // Hevy is wired to (server-side check), else { enabled: true, workouts }.
  async hevyWorkouts(days = 7) {
    return log.time('hevy', () => this.callApi('/api/hevy', { days }));
  },

  /* ---------- AI credits ---------- */

  // { unlimited, balance, pending }
  async creditStatus() {
    const out = await this.callApi('/api/credits', { action: 'status' });
    noteCredits(out.unlimited ? 'unlimited' : out.balance);
    return out;
  },

  // Ask the admin for more credits; returns the new status.
  async requestCredits(note = '') {
    return this.callApi('/api/credits', { action: 'request', note });
  },

  // Admin dashboard (api/admin.js): { action, ... } -> { users }.
  async admin(body) {
    return log.time(`admin ${body.action}`, () => this.callApi('/api/admin', body));
  },

  // POST JSON to one of our functions with the user's token.
  async callApi(path, body) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in');
    let res, out;
    try {
      res = await fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${session.access_token}` },
        body: JSON.stringify(body),
      });
      out = await res.json().catch(() => ({}));
    } catch {
      throw new Error('Could not reach the server. Check your connection and try again.');
    }
    noteCredits(res.headers.get('X-AI-Credits'));
    if (!res.ok) {
      log.error(`${path} HTTP ${res.status}:`, out.error || '(no body)', out.requestId ? `requestId=${out.requestId}` : '');
      throw apiError(out.error || `Request failed (${res.status})`, out.code);
    }
    return out;
  },

  /* ---------- AI analysis (Groq via Vercel function) ---------- */

  async analyze(entryId) {
    const session = await this.getSession();
    if (!session) throw new Error('Not signed in');
    return log.time(`analyze ${entryId.slice(0, 8)}…`, async () => {
      let res, body;
      try {
        res = await fetch('/api/analyze', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ entryId }),
        });
        body = await res.json().catch(() => ({}));
        noteCredits(res.headers.get('X-AI-Credits'));
      } catch (err) {
        // Offline or the function never answered.
        await this.markAnalysisFailed(entryId, 'Could not reach the server');
        throw new Error('Could not reach the server. Check your connection and try again.');
      }
      if (!res.ok) {
        log.error(`analyze HTTP ${res.status}:`, body.error || '(no body)', body.requestId ? `requestId=${body.requestId}` : '');
        const message = body.error || `Analysis failed (${res.status})`;
        // Another request (a second tap or device) is estimating it: leave the entry alone.
        if (body.code !== 'in_progress') await this.markAnalysisFailed(entryId, message, body.requestId);
        throw apiError(message, body.code);
      }
      log.info(`analysis done: ${body.calories} kcal, confidence=${body.confidence}`);
      return body; // analysis object
    });
  },

  // Nutrition database search (public.search_foods) for swapping a match.
  async searchFoods(q, n = 8) {
    if (!q?.trim()) return [];
    const { data, error } = await sb.rpc('search_foods', { q: q.trim(), n });
    assertOk(error, 'searchFoods:');
    return data || [];
  },

  // Save an analysis the user corrected (grams or matched foods).
  async saveAnalysis(entryId, analysis) {
    const { error } = await sb.from('entries').update({ analysis }).eq('id', entryId);
    assertOk(error, 'saveAnalysis:');
  },

  // Record a failed estimate on the row so it doesn't look pending forever
  // (the server only writes this itself when the AI call fails). Never
  // overwrites a finished estimate.
  async markAnalysisFailed(entryId, message, requestId) {
    const analysis = { status: 'error', error: String(message).slice(0, 200), failed_at: new Date().toISOString() };
    if (requestId) analysis.request_id = requestId;
    const { error } = await sb.from('entries')
      .update({ analysis })
      .eq('id', entryId)
      .neq('analysis->>status', 'done');
    if (error) log.warn('could not record failed estimate:', error.message);
    return analysis;
  },
};
