/*
 * Daily intake calculator. Pure functions, no imports; shared by the browser
 * (goal calculator) and the server (review and meal-plan prompts read the
 * profile labels).
 *
 * Method, and where each number comes from:
 * - Resting energy (BMR): Mifflin-St Jeor, the most accurate predictive
 *   equation for non-obese and obese adults (Frankenfield et al. 2005,
 *   J Am Diet Assoc). With a known body-fat %, Katch-McArdle on lean mass.
 * - Total energy (TDEE): BMR x physical-activity multiplier (FAO/WHO/UNU PAL
 *   bands, 1.2 to 1.9).
 * - Rate of change, as % of body weight per week: losing 0.5-1 %/week keeps
 *   more lean mass (Helms et al. 2014, JISSN); gaining 0.25-0.5 %/week limits
 *   fat gain (Iraki et al. 2019, Sports). ~7700 kcal per kg of tissue.
 *   Deficits are capped at 25 % of TDEE and never go below 1500 (men) /
 *   1200 (women) kcal without supervision.
 * - Protein, g per kg: 1.6 is where the gain in lean mass from protein
 *   levels off with resistance training (Morton et al. 2018, Br J Sports Med);
 *   1.4-2.0 for active people (ISSN position stand, Jäger et al. 2017); up to
 *   2.2 in a deficit with lifting (Helms 2014). At least 1.2 from age 65
 *   (PROT-AGE, Bauer et al. 2013). With BMI over 30, scaled to the weight at
 *   BMI 25 so it isn't inflated by fat mass. +10 % on a vegan diet for the
 *   lower digestibility of plant protein (van Vliet et al. 2015).
 * - Fat: 27 % of energy, within the 20-35 % AMDR (IOM 2005; ICMR-NIN 2020
 *   puts the Indian upper bound at 30 %), and at least 0.6 g/kg.
 * - Carbohydrate: the remaining energy.
 * - Fibre: 14 g per 1000 kcal (Dietary Guidelines for Americans 2020-25).
 */

export const ACTIVITY = {
  sedentary: { factor: 1.2, label: 'Sedentary', hint: 'Desk job, little exercise' },
  light: { factor: 1.375, label: 'Lightly active', hint: 'Exercise 1-3 days a week, or on your feet a lot' },
  moderate: { factor: 1.55, label: 'Moderately active', hint: 'Exercise 3-5 days a week' },
  active: { factor: 1.725, label: 'Very active', hint: 'Hard exercise 6-7 days a week' },
  very_active: { factor: 1.9, label: 'Athlete', hint: 'Training twice a day, or a physical job plus training' },
};

// Everyday movement only: workouts fill the cheat bank instead (see activity.js).
// Same keys as ACTIVITY; the factors stay there.
export const MOVEMENT = {
  sedentary: { label: 'Desk job, mostly sitting', hint: 'Little movement through the day' },
  light: { label: 'On your feet some of the day', hint: 'Some walking or standing' },
  moderate: { label: 'On your feet most of the day', hint: 'Mostly standing or walking' },
  active: { label: 'Physical job', hint: 'Lifting, carrying, constant movement' },
  very_active: { label: 'Heavy physical job', hint: 'Manual labour all day' },
};

export const GOAL_TYPES = {
  lose: 'Lose fat',
  maintain: 'Maintain weight',
  gain: 'Build muscle',
};

// % of body weight per week.
export const PACE = {
  lose: { slow: 0.005, standard: 0.0075, fast: 0.01 },
  gain: { slow: 0.0025, standard: 0.0035, fast: 0.005 },
};

export const TRAINING = {
  none: 'No regular exercise',
  cardio: 'Mostly cardio or sport',
  strength: 'Strength training',
};

export const DIETS = {
  vegetarian: 'Vegetarian',
  eggetarian: 'Vegetarian + eggs',
  non_vegetarian: 'Non-vegetarian',
  pescatarian: 'Pescatarian',
  vegan: 'Vegan',
  jain: 'Jain',
};

const KCAL_PER_KG = 7700;

// Protein g/kg by goal and training.
const PROTEIN_PER_KG = {
  lose: { none: 1.6, cardio: 1.8, strength: 2.2 },
  maintain: { none: 1.2, cardio: 1.4, strength: 1.6 },
  gain: { none: 1.6, cardio: 1.6, strength: 1.8 },
};

const round = (x, step = 1) => Math.round(x / step) * step;

export function ageFrom(birthYear, now = new Date()) {
  const y = Number(birthYear);
  return Number.isFinite(y) ? now.getFullYear() - y : NaN;
}

// Problems with a profile, as user-facing strings. Empty when usable.
export function profileProblems(p) {
  const out = [];
  if (!['male', 'female'].includes(p?.sex)) out.push('Choose a sex for the energy equation.');
  const age = ageFrom(p?.birth_year);
  if (!(age >= 18 && age <= 100)) out.push('Enter a birth year (the calculator is for adults, 18+).');
  if (!(p?.height_cm >= 120 && p?.height_cm <= 230)) out.push('Enter your height in cm (120-230).');
  if (!(p?.weight_kg >= 30 && p?.weight_kg <= 300)) out.push('Enter your weight in kg (30-300).');
  if (!ACTIVITY[p?.activity]) out.push('Choose an activity level.');
  if (!GOAL_TYPES[p?.goal]) out.push('Choose a goal.');
  return out;
}

/*
 * Recommended daily intake for a profile:
 *   { sex, birth_year, height_cm, weight_kg, body_fat_pct?, activity,
 *     training, goal, pace, diet }
 * Returns null when the profile is incomplete (see profileProblems).
 */
export function calculateTargets(p, now = new Date()) {
  if (profileProblems(p).length) return null;
  const notes = [];
  const age = ageFrom(p.birth_year, now);
  const w = Number(p.weight_kg);
  const h = Number(p.height_cm);
  const bf = Number(p.body_fat_pct);
  const hasBf = Number.isFinite(bf) && bf >= 3 && bf <= 60;

  const bmr = hasBf
    ? 370 + 21.6 * w * (1 - bf / 100)
    : 10 * w + 6.25 * h - 5 * age + (p.sex === 'male' ? 5 : -161);
  const method = hasBf ? 'Katch-McArdle (lean mass)' : 'Mifflin-St Jeor';
  const tdee = bmr * ACTIVITY[p.activity].factor;

  let calories = tdee;
  let weeklyKg = 0;
  const pace = PACE[p.goal]?.[p.pace] ? p.pace : 'standard';
  if (p.goal === 'lose' || p.goal === 'gain') {
    weeklyKg = w * PACE[p.goal][pace];
    let delta = weeklyKg * KCAL_PER_KG / 7;
    if (p.goal === 'lose') {
      if (delta > tdee * 0.25) {
        delta = tdee * 0.25;
        weeklyKg = delta * 7 / KCAL_PER_KG;
        notes.push('Deficit capped at 25% of your daily burn to protect muscle and energy.');
      }
      calories = tdee - delta;
      const floor = p.sex === 'male' ? 1500 : 1200;
      if (calories < floor) {
        calories = floor;
        weeklyKg = Math.max(0, (tdee - floor) * 7 / KCAL_PER_KG);
        notes.push(`Raised to ${floor} kcal, the lowest intake advised without medical supervision.`);
      }
      weeklyKg = -weeklyKg;
    } else {
      calories = tdee + delta;
    }
  }
  calories = round(calories, 10);

  const bmi = w / (h / 100) ** 2;
  const refWeight = bmi > 30 ? 25 * (h / 100) ** 2 : w;
  if (bmi > 30) notes.push('Protein is based on the weight at BMI 25, not current weight.');
  const training = TRAINING[p.training] ? p.training : 'none';
  let perKg = PROTEIN_PER_KG[p.goal][training];
  if (age >= 65) perKg = Math.max(perKg, 1.2);
  if (p.diet === 'vegan') {
    perKg *= 1.1;
    notes.push('Protein is 10% higher because plant protein is digested less completely.');
  }
  let protein = refWeight * perKg;

  let fat = Math.max(calories * 0.27 / 9, refWeight * 0.6);
  fat = Math.min(fat, calories * 0.35 / 9);

  // Protein + fat can crowd out carbs on a very low intake; keep at least
  // 100 g carbs (brain glucose needs, IOM RDA 130 g) by trimming fat first.
  let carbs = (calories - protein * 4 - fat * 9) / 4;
  if (carbs < 100) {
    fat = Math.max(calories * 0.2 / 9, (calories - protein * 4 - 100 * 4) / 9);
    carbs = (calories - protein * 4 - fat * 9) / 4;
  }

  return {
    calories,
    protein_g: round(protein),
    carbs_g: round(Math.max(0, carbs)),
    fat_g: round(fat),
    fiber_g: round(calories / 1000 * 14),
    bmr: round(bmr, 10),
    tdee: round(tdee, 10),
    bmi: Math.round(bmi * 10) / 10,
    weekly_change_kg: Math.round(weeklyKg * 100) / 100,
    protein_per_kg: Math.round(perKg * 10) / 10,
    method,
    notes,
  };
}

// One-paragraph description of a profile for AI prompts.
export function describeProfile(p) {
  if (!p) return 'No profile set.';
  const age = ageFrom(p.birth_year);
  return [
    p.sex && `${p.sex}`,
    Number.isFinite(age) && `${age} years`,
    p.height_cm && `${p.height_cm} cm`,
    p.weight_kg && `${p.weight_kg} kg`,
    ACTIVITY[p.activity] && ACTIVITY[p.activity].label.toLowerCase(),
    TRAINING[p.training] && TRAINING[p.training].toLowerCase(),
    GOAL_TYPES[p.goal] && `goal: ${GOAL_TYPES[p.goal].toLowerCase()}`,
    DIETS[p.diet] && `diet: ${DIETS[p.diet].toLowerCase()}`,
    p.cuisine && `prefers ${p.cuisine}`,
    p.avoid && `avoids / allergic to: ${p.avoid}`,
  ].filter(Boolean).join(', ');
}
