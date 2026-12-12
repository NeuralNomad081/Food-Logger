/*
 * Grounding: is something the AI returned actually in what the user typed?
 * Pure, no imports; used by daylog.js on the server (and loaded, unused, in
 * the browser with it). Tests: tests/grounding.test.mjs.
 *
 * People type fast, so matching is forgiving about form and strict about
 * substance:
 *   forgiving  case, punctuation, word order, plurals and endings
 *              (skin/skins, berry/berries), typos (protien, poweder, musclblaze),
 *              words merged or split (super you / superyou, 250ml / 250 ml),
 *              any script (dahi, दही).
 *   strict     numbers match exactly; a negated word ("no sugar", "without
 *              any ghee or butter", "sugar-free") never grounds a food; short words must
 *              match exactly; every meaningful word of a phrase must be found.
 */

const NEGATIONS = new Set(['no', 'not', 'without', 'zero', 'nil', 'skip', 'skipped', 'minus', 'except', 'nahi', 'bina']);
// Words that may sit between a negation and what it negates ("no added sugar").
const NEG_FILLERS = new Set(['any', 'added', 'extra', 'the', 'a', 'more', 'much']);
// Words that keep a negation going ("no sugar or cream").
const NEG_CONTINUE = new Set(['or', 'nor']);
// How many meaningful words one negation covers.
const NEG_SPAN = 2;
// Words that carry no meaning on their own in a food phrase.
const LINKS = new Set(['with', 'and', 'of', 'in', 'on', 'for', 'some', 'my', 'had', 'have', 'ate', 'eat', 'eaten', 'the', 'a', 'an',
  'to', 'at', 'then', 'also', 'plus', 'i', 'me', 'it', 'was', 'is', 'just', 'like', 'about', 'around', 'approx', 'yes', 'ok', 'okay']);

// Segments split at punctuation and line breaks; a negation never crosses them.
const BOUNDARY = /[,;:!?\n\r()[\]{}+|/\\–—•]|\s-\s|\.(?!\d)/u;
// Words that negate the word before them ("sugar free", "sugar-free").
const POST_NEGATIONS = new Set(['free']);

/*
 * Words of s, lowercased, numbers split from units ("250ml" → "250", "ml";
 * "24gms" → "24", "gms"). Any script.
 */
export function tokenize(s) {
  return (String(s ?? '').toLowerCase().normalize('NFKC').match(/\d+(?:\.\d+)?|[\p{L}\p{M}]+/gu) ?? []);
}

// Crude English stemmer: enough for plurals and common endings.
export function stem(w) {
  if (/\d/.test(w) || w.length <= 3) return w;
  if (w.endsWith('ies') && w.length > 4) return `${w.slice(0, -3)}y`;
  if (/(ches|shes|sses|xes|zes|oes)$/.test(w)) return w.slice(0, -2);
  if (w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us')) return w.slice(0, -1);
  return w;
}

// Optimal-string-alignment distance (a transposition counts as one edit),
// giving up past max.
export function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

// Typos allowed for a word of this length: none under 4 letters, one up to
// 8, two from 9 ("musclblaze").
function allowedEdits(len) {
  return len < 4 ? 0 : len < 9 ? 1 : 2;
}

/*
 * Same word? Numbers exactly; otherwise same stem, or a stem a few letters
 * longer (seed/seedless is not, protein/proteins is), or a small typo with
 * the same first letter.
 */
export function wordsMatch(a, b) {
  if (a === b) return true;
  if (/\d/.test(a) || /\d/.test(b)) return false;
  const sa = stem(a), sb = stem(b);
  if (sa === sb) return true;
  const len = Math.min(sa.length, sb.length);
  const edits = allowedEdits(len);
  if (!edits || sa[0] !== sb[0]) return false;
  return editDistance(sa, sb, edits) <= edits;
}

/*
 * The user's text, ready to check against: tokens with a negated flag, plus
 * joins of neighbouring tokens (so "super you" can match "superyou").
 */
export function analyzeText(text) {
  const tokens = [];
  for (const segment of String(text ?? '').split(BOUNDARY)) {
    const words = tokenize(segment);
    let left = 0; // meaningful words still covered by the last negation
    const start = tokens.length;
    for (const w of words) {
      if (POST_NEGATIONS.has(w) && tokens.length > start) {
        tokens[tokens.length - 1].negated = true;
        tokens.push({ w, negated: false, neg: true });
        continue;
      }
      if (NEGATIONS.has(w)) { left = NEG_SPAN; tokens.push({ w, negated: false, neg: true }); continue; }
      if (left > 0 && (NEG_FILLERS.has(w) || NEG_CONTINUE.has(w))) {
        if (NEG_CONTINUE.has(w)) left = NEG_SPAN;
        tokens.push({ w, negated: true });
        continue;
      }
      if (left > 0 && LINKS.has(w)) left = 0; // "no sugar with milk": milk is fine
      const negated = left > 0;
      if (negated) left--;
      tokens.push({ w, negated });
    }
  }
  const joins = [];
  for (let i = 0; i + 1 < tokens.length; i++) {
    for (let n = 2; n <= 3 && i + n <= tokens.length; n++) {
      const part = tokens.slice(i, i + n);
      if (part.some(t => /\d/.test(t.w))) break;
      joins.push({ w: part.map(t => t.w).join(''), negated: part.some(t => t.negated) });
    }
  }
  return { tokens, joins, numbers: new Set(tokens.filter(t => /^\d/.test(t.w)).map(t => Number(t.w))) };
}

const meaningful = words => words.filter(w => !LINKS.has(w) && !NEG_FILLERS.has(w));

// Where word appears in the analysed text: 'yes', 'negated' (only under a
// negation) or 'no'.
function find(w, a) {
  let negated = false;
  for (const t of [...a.tokens, ...a.joins]) {
    if (t.neg || !wordsMatch(w, t.w)) continue;
    if (!t.negated) return 'yes';
    negated = true;
  }
  return negated ? 'negated' : 'no';
}

/*
 * Is span grounded in the analysed user text? Every meaningful word of it
 * must be found, not negated (words merged in the span, "superyou", may be
 * split in the text, and the other way round). -> { ok, reason } with reason
 * 'negated' | 'unmatched' | 'empty' when not ok.
 */
export function grounded(span, a) {
  const words = tokenize(span);
  if (words.some(w => NEGATIONS.has(w))) return { ok: false, reason: 'negated' };
  const need = meaningful(words);
  if (!need.length) return { ok: false, reason: 'empty' };
  let reason = null;
  for (let i = 0; i < need.length; i++) {
    let hit = find(need[i], a);
    // "super you" said in the span, "superyou" typed: try the pair joined.
    if (hit === 'no' && i + 1 < need.length) {
      const pair = find(need[i] + need[i + 1], a);
      if (pair !== 'no') { hit = pair; i++; }
    }
    if (hit === 'yes') continue;
    if (hit === 'negated') reason = 'negated';
    else if (!reason) reason = 'unmatched';
  }
  return reason ? { ok: false, reason } : { ok: true };
}

// Do two phrases share a meaningful word (fuzzily)? For checking the AI kept
// the food it was told about ("said" apples, "name" biryani is not).
export function sharesWord(a, b) {
  const wa = meaningful(tokenize(a)).filter(w => !/\d/.test(w));
  const wb = meaningful(tokenize(b)).filter(w => !/\d/.test(w));
  return wa.some(x => wb.some(y => wordsMatch(x, y)));
}

// A brand counts if the user typed it, spacing and small typos aside
// ("muscle blaze", "musclblaze" → MuscleBlaze).
export function brandGrounded(brand, a) {
  const b = tokenize(brand).join('');
  if (b.length < 2) return false;
  return [...a.tokens, ...a.joins].some(t => !t.negated && !t.neg && wordsMatch(b, t.w));
}

// Grams the user stated in an amount ("250 ml", "1.5 kg", "40g"), or null.
export function explicitGrams(amount) {
  const m = String(amount ?? '').toLowerCase().match(/(\d+(?:\.\d+)?)\s*(kg|kilo(?:gram)?s?|g|gm|gms|grams?|gram|ml|millilit(?:re|er)s?|l|lit(?:re|er)s?)\b/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2];
  const factor = /^(kg|kilo)/.test(unit) || /^(l|lit)/.test(unit) ? 1000 : 1;
  const g = n * factor;
  return g > 0 && g <= 5000 ? g : null;
}
