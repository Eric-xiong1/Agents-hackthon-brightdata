/* Decision Engine — Greedy Score + intent parsing (Member A)
   Rules over ML: every component is explainable to judges.
   No LLM in the loop — transparent rules only (LLM swap point: parseIntent/parseInterview). */

/* Minutes until an "HH:MM" wall-clock time, relative to `now` (server-local).
   Cross-midnight aware: a closing time more than 12h in the past is treated
   as belonging to tomorrow (e.g. now 23:00, closes 01:00 → 120). */
function minsUntil(hhmmStr, now = new Date()) {
  if (typeof hhmmStr !== "string") return null;
  const m = hhmmStr.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  let diff = h * 60 + mi - (now.getHours() * 60 + now.getMinutes());
  if (diff < -720) diff += 1440;
  return diff;
}

/* Minutes until a place closes. Prefers ISO closing_at (absolute instant —
   timezone-safe by construction); falls back to local "HH:MM" closing_time.
   Never returns NaN: { mins: number|null, warning: string|null }. */
function minsUntilClose(place, now = new Date()) {
  if (place && typeof place.closing_at === "string") {
    const t = new Date(place.closing_at).getTime();
    if (!Number.isNaN(t)) return { mins: Math.round((t - now.getTime()) / 60000), warning: null };
  }
  const mins = minsUntil(place && place.closing_time, now);
  if (mins === null) return { mins: null, warning: "closing time unknown" };
  return { mins, warning: null };
}

function score(p, profile, history, now = new Date()) {
  const parts = {};
  const warnings = [];
  let dataConfidence = 1;

  if (p.open_now === false) return { total: -999, parts: { Closed: -999 }, warnings, dataConfidence };
  if (history.rejected[p.place_id] !== undefined) return { total: -999, parts: { "Rejected before": -999 }, warnings, dataConfidence };
  if (history.accepted.includes(p.place_id)) return { total: -999, parts: { "Already visited": -999 }, warnings, dataConfidence };

  // + Preference match
  const hits = p.category.filter(c => profile.interests.includes(c)).length;
  parts["Preference match"] = hits >= 2 ? 30 : hits === 1 ? 25 : 0;

  // + Time relevance (closing soon = last chance; greedy loves urgency)
  const { mins, warning } = minsUntilClose(p, now);
  if (warning) { warnings.push(warning); dataConfidence -= 0.2; }
  if (mins === null) parts["Time relevance"] = 5;
  else {
    parts["Time relevance"] = mins <= 0 ? 5 : mins < 45 ? 20 : mins < 120 ? 12 : 5;
    if (mins > 0 && mins < 45) parts["Last chance (closes soon)"] = 25;
  }

  // + Accessibility
  let acc = (p.walking_minutes <= 8 ? 8 : 2) + (p.seating ? 4 : 0);
  if (profile.current_state === "tired") acc += (p.seating ? 10 : 0) + (p.walking_minutes <= 6 ? 8 : -8);
  parts["Accessibility"] = acc;

  // + Uniqueness — weight GROWS as the user teaches us they hate touristy spots
  parts["Uniqueness"] =
    profile.touristy_preference === "strongly_avoid"
      ? Math.round((1 - p.touristy_score) * 14) + (p.category.includes("hidden_gem") ? 8 : 0)
      : profile.touristy_preference === "avoid"
      ? Math.round((1 - p.touristy_score) * 8) + (p.category.includes("hidden_gem") ? 4 : 0)
      : p.category.includes("hidden_gem") ? 2 : 0;

  // + Availability — unverified hours lower confidence but don't disqualify
  if (p.open_now === true) parts["Open now"] = 10;
  else { parts["Hours unverified"] = -5; warnings.push("open_now unverified"); dataConfidence -= 0.3; }

  // − Travel time
  const walkMult = profile.current_state === "tired" ? 2 : 1;
  parts["Travel time"] = -p.walking_minutes * walkMult;
  if (p.walking_minutes > profile.max_walk_minutes) parts["Too far for you"] = -25;

  // − Cost
  const costMult = profile.budget_level === "low" ? 8 : profile.budget_level === "medium" ? 4 : 1;
  parts["Cost"] = -p.price_level * costMult;

  // − Waiting / crowd risk
  let crowd = -Math.round(p.crowd_score * 6);
  if (profile.crowd_preference === "quiet") crowd -= Math.round(p.crowd_score * 6);
  parts["Crowd / wait risk"] = crowd;

  // ± Touristy factor (learned): popularity is a PLUS until the user objects
  if (profile.touristy_preference === "neutral") parts["Popular right now"] = Math.round(p.touristy_score * 8);
  if (profile.touristy_preference === "avoid") parts["Touristy penalty"] = -Math.round(p.touristy_score * 12);
  if (profile.touristy_preference === "strongly_avoid") parts["Touristy penalty"] = -Math.round(p.touristy_score * 50);

  // Hunger override
  if (profile.current_state === "hungry") parts["Hunger fit"] = p.category.includes("food") ? 30 : -12;

  // − Repetition
  if (history.recommended.includes(p.place_id)) parts["Repetition penalty"] = -15;

  const total = Object.values(parts).reduce((a, b) => a + b, 0);
  return { total, parts, warnings, dataConfidence: Math.max(0, Math.round(dataConfidence * 100) / 100) };
}

/* Deterministic: sorted by total desc, ties broken by place_id asc. */
function best(candidates, profile, history, now = new Date()) {
  const scored = (candidates || [])
    .map(p => ({ place: p, score: score(p, profile, history, now) }))
    .sort((a, b) => b.score.total - a.score.total || (a.place.place_id < b.place.place_id ? -1 : 1));
  const top = scored[0] && scored[0].score.total > -999 ? scored[0] : null;
  return {
    top,
    allDead: scored.length > 0 && !top,
    scoreboard: scored.map(s => ({
      name: s.place.name,
      walk: s.place.walking_minutes,
      open: s.place.open_now,
      total: s.score.total,
      confidence: s.score.dataConfidence,
    })),
  };
}

/* -------- natural language → structured intent (EN + 中文) -------- */
function parseIntent(t, profile) {
  t = (t || "").toLowerCase();
  const yes = /\b(yes|yeah|yep|sure|ok|okay|let'?s go|sounds good|go)\b/.test(t) || /(好的|好啊|可以|走吧|去吧|没问题|就这个|要去)/.test(t);
  const no = /\b(no|nah|nope|not|skip|pass|don'?t)\b/.test(t) || /(不去|不要|不想|别去|算了|换一个|换个|不行)/.test(t);
  const patch = {}, notes = [];
  if (/tourist|游客|太火|网红/.test(t)) { patch.touristy_preference = "strongly_avoid"; notes.push("touristy_preference → strongly_avoid"); }
  if (/\b(far|walk too|too much walk)\b/.test(t) || /(太远|远了)/.test(t)) { patch.max_walk_minutes = Math.max(5, profile.max_walk_minutes - 4); notes.push("max_walk_minutes → " + patch.max_walk_minutes); }
  if (/\b(loud|noisy|crowd)/.test(t) || /(太吵|吵|人太多|拥挤)/.test(t)) { patch.crowd_preference = "quiet"; notes.push("crowd_preference → quiet"); }
  if (/\b(expensive|pricey|cost|cheap|budget)/.test(t) || /(太贵|贵了)/.test(t)) { patch.budget_level = "low"; notes.push("budget_level → low"); }
  if (/\b(tired|exhausted|feet hurt)/.test(t) || /(累|疲惫|走不动)/.test(t)) { patch.current_state = "tired"; notes.push("current_state → tired"); }
  if ((/\b(hungry|starving|eat|food)\b/.test(t) || /(饿|想吃)/.test(t)) && !/don'?t/.test(t)) { patch.current_state = "hungry"; notes.push("current_state → hungry"); }
  return { yes: yes && !no, no, patch, notes, raw: t };
}

/* -------- interview answers → profile patches (EN + 中文) -------- */
const INTERVIEW = [
  t => {
    const i = [];
    if (/art|艺术/.test(t)) i.push("art");
    if (/food|eat|美食|吃/.test(t)) i.push("food");
    if (/tech|科技/.test(t)) i.push("tech");
    if (/hidden|local|secret|隐藏|小众|本地/.test(t)) i.push("hidden_gem");
    const patch = { interests: i.length ? i : ["art", "hidden_gem"] };
    if (/tourist|游客/.test(t)) patch.touristy_preference = "avoid";
    return patch;
  },
  t => ({ max_walk_minutes: /a lot|plenty|love walk|\byes\b|多走|走路多|能走/.test(t) ? 20 : /close|short|not much|easy|\bno\b|近一点|少走|轻松/.test(t) ? 8 : 12 }),
  t => ({ crowd_preference: /quiet|calm|chill|安静|清静/.test(t) ? "quiet" : /lively|buzz|busy|热闹/.test(t) ? "lively" : "any" }),
];
function parseInterview(qIndex, text) {
  const f = INTERVIEW[qIndex];
  return f ? f((text || "").toLowerCase()) : {};
}

module.exports = { score, best, parseIntent, parseInterview, minsUntil, minsUntilClose };
