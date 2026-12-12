/*
 * What each AI action costs in credits, shown next to its button. The
 * server spends one credit per call (api/_credits.js chargeCredit); keep
 * these in step if that ever changes.
 */
import { el } from './ui.js';

export const AI_COST = {
  estimate: 1, // photo calorie estimate (api/analyze)
  review: 1,   // a day review you ask for (api/review)
  plan: 1,     // create a plan, or work out a typed plan's nutrition (api/plan)
  suggest: 1,  // a batch of meal ideas (api/plan suggest)
  daylog: 1,   // meals read from typed text (api/daylog); a reply that only asks questions is free
};

export function costText(action) {
  const n = AI_COST[action] ?? 1;
  return `${n} credit${n === 1 ? '' : 's'}`;
}

// A small "⚡ 1 credit" tag. Hidden by CSS for unlimited accounts
// (body.ai-unlimited, set in app.js).
export function costTag(action) {
  const svgNS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(svgNS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svgNS, 'use');
  use.setAttribute('href', '#b-bolt');
  svg.appendChild(use);
  const tag = el('span', 'cost-tag', [svg, el('span', null, costText(action))]);
  tag.title = `Uses ${costText(action)}`;
  return tag;
}
