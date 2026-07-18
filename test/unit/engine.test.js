const { test } = require("node:test");
const assert = require("node:assert");
const { score, best, parseIntent, parseInterview, minsUntil, minsUntilClose } = require("../../engine");

const at = (h, m = 0) => new Date(2026, 0, 15, h, m); // fixed local date

function place(over = {}) {
  return {
    place_id: "p1", name: "P1", category: ["art"], rating: 4.5,
    open_now: true, closing_at: null, closing_time: "20:00",
    price_level: 0, walking_minutes: 5, crowd_score: 0.2, touristy_score: 0.2,
    seating: true, desc: "", provenance: "cache",
    ...over,
  };
}
function profile(over = {}) {
  return {
    user_id: "u", interests: ["art"], max_walk_minutes: 12, budget_level: "medium",
    crowd_preference: "any", touristy_preference: "neutral", current_state: "exploring",
    ...over,
  };
}
const H = () => ({ recommended: [], rejected: {}, accepted: [] });

/* ---------------- time handling ---------------- */
test("minsUntil: plain future time", () => {
  assert.strictEqual(minsUntil("20:00", at(18, 0)), 120);
});
test("minsUntil: cross-midnight (closes 01:00, now 23:00 → 120)", () => {
  assert.strictEqual(minsUntil("01:00", at(23, 0)), 120);
});
test("minsUntil: recently closed stays negative", () => {
  assert.strictEqual(minsUntil("17:00", at(18, 0)), -60);
});
test("minsUntil: invalid input → null, never NaN", () => {
  assert.strictEqual(minsUntil(null), null);
  assert.strictEqual(minsUntil("25:99"), null);
  assert.strictEqual(minsUntil("soon"), null);
});
test("minsUntilClose: ISO closing_at wins and is timezone-safe", () => {
  const now = new Date("2026-01-15T18:00:00Z");
  const p = place({ closing_at: "2026-01-15T19:30:00Z", closing_time: "23:00" });
  assert.deepStrictEqual(minsUntilClose(p, now), { mins: 90, warning: null });
});
test("minsUntilClose: missing both → null + warning, no NaN", () => {
  const r = minsUntilClose(place({ closing_at: null, closing_time: null }), at(12));
  assert.strictEqual(r.mins, null);
  assert.ok(r.warning);
});

/* ---------------- score ---------------- */
test("open_now === false is excluded", () => {
  const r = score(place({ open_now: false }), profile(), H(), at(12));
  assert.strictEqual(r.total, -999);
});
test("open_now === null lowers confidence but does NOT exclude", () => {
  const r = score(place({ open_now: null }), profile(), H(), at(12));
  assert.ok(r.total > -999);
  assert.ok(r.dataConfidence < 1);
  assert.ok(r.warnings.includes("open_now unverified"));
});
test("missing closing time → finite score + warning", () => {
  const r = score(place({ closing_time: null }), profile(), H(), at(12));
  assert.ok(Number.isFinite(r.total));
  assert.ok(r.warnings.includes("closing time unknown"));
});
test("preference match rewards matching interests", () => {
  const yes = score(place(), profile(), H(), at(12));
  const no = score(place({ category: ["tech"] }), profile(), H(), at(12));
  assert.ok(yes.total > no.total);
});
test("distance beyond max_walk_minutes is punished", () => {
  const near = score(place({ walking_minutes: 5 }), profile(), H(), at(12));
  const far = score(place({ walking_minutes: 20 }), profile(), H(), at(12));
  assert.ok(near.total - far.total >= 25);
});
test("low budget punishes pricey places harder", () => {
  const cheapUser = score(place({ price_level: 3 }), profile({ budget_level: "low" }), H(), at(12));
  const richUser = score(place({ price_level: 3 }), profile({ budget_level: "high" }), H(), at(12));
  assert.ok(richUser.total > cheapUser.total);
});
test("hungry: food wins, non-food penalized", () => {
  const food = score(place({ category: ["food"] }), profile({ current_state: "hungry", interests: ["food"] }), H(), at(12));
  const art = score(place(), profile({ current_state: "hungry" }), H(), at(12));
  assert.ok(food.total !== -999);
  assert.ok(food.parts["Hunger fit"] === 30);
  assert.ok(art.parts["Hunger fit"] === -12);
});
test("tired: seating + short walk rewarded, walking doubled", () => {
  const r = score(place({ walking_minutes: 10, seating: false }), profile({ current_state: "tired" }), H(), at(12));
  assert.strictEqual(r.parts["Travel time"], -20);
});
test("rejected / accepted history excludes the place", () => {
  const h = H(); h.rejected.p1 = "no";
  assert.strictEqual(score(place(), profile(), h, at(12)).total, -999);
  const h2 = H(); h2.accepted.push("p1");
  assert.strictEqual(score(place(), profile(), h2, at(12)).total, -999);
});
test("touristy preference shifts ranking after rejection feedback", () => {
  const touristy = place({ place_id: "a", touristy_score: 0.95 });
  const hidden = place({ place_id: "b", touristy_score: 0.1, category: ["art", "hidden_gem"] });
  const before = best([touristy, hidden], profile(), H(), at(12));
  const after = best([touristy, hidden], profile({ touristy_preference: "strongly_avoid" }), H(), at(12));
  assert.strictEqual(after.top.place.place_id, "b");
  assert.ok(after.top.place.place_id !== before.top.place.place_id || before.top.place.place_id === "b");
});

/* ---------------- best ---------------- */
test("best: deterministic — equal totals tie-break by place_id", () => {
  const a = place({ place_id: "aaa" });
  const b = place({ place_id: "bbb" });
  const r1 = best([b, a], profile(), H(), at(12));
  const r2 = best([a, b], profile(), H(), at(12));
  assert.strictEqual(r1.top.place.place_id, r2.top.place.place_id);
  assert.strictEqual(r1.top.place.place_id, "aaa");
});
test("best: every candidate invalid → allDead + no top", () => {
  const r = best([place({ open_now: false }), place({ place_id: "p2", open_now: false })], profile(), H(), at(12));
  assert.strictEqual(r.top, null);
  assert.strictEqual(r.allDead, true);
  assert.strictEqual(r.scoreboard.length, 2);
});
test("best: empty candidate list is safe", () => {
  const r = best([], profile(), H(), at(12));
  assert.strictEqual(r.top, null);
  assert.strictEqual(r.allDead, false);
});

/* ---------------- intent parsing (EN + 中文) ---------------- */
test("parseIntent: english yes/no", () => {
  assert.ok(parseIntent("yes let's go", profile()).yes);
  assert.ok(parseIntent("no, skip that", profile()).no);
});
test("parseIntent: chinese yes/no", () => {
  assert.ok(parseIntent("好的走吧", profile()).yes);
  assert.ok(parseIntent("不去，换一个", profile()).no);
});
test("parseIntent: touristy rejection patches preference (EN+中文)", () => {
  assert.strictEqual(parseIntent("too touristy", profile()).patch.touristy_preference, "strongly_avoid");
  assert.strictEqual(parseIntent("太网红了", profile()).patch.touristy_preference, "strongly_avoid");
});
test("parseIntent: tired + hungry states (EN+中文)", () => {
  assert.strictEqual(parseIntent("I'm so tired", profile()).patch.current_state, "tired");
  assert.strictEqual(parseIntent("我好累", profile()).patch.current_state, "tired");
  assert.strictEqual(parseIntent("I'm hungry", profile()).patch.current_state, "hungry");
  assert.strictEqual(parseIntent("我饿了", profile()).patch.current_state, "hungry");
});
test("parseIntent: too far shrinks max_walk_minutes with floor", () => {
  assert.strictEqual(parseIntent("too far", profile({ max_walk_minutes: 6 })).patch.max_walk_minutes, 5);
});

/* ---------------- interview parsing ---------------- */
test("parseInterview q0: interests EN + 中文", () => {
  assert.deepStrictEqual(parseInterview(0, "art and hidden places").interests, ["art", "hidden_gem"]);
  assert.deepStrictEqual(parseInterview(0, "艺术和小众的地方").interests, ["art", "hidden_gem"]);
});
test("parseInterview q0: touristy aversion captured", () => {
  assert.strictEqual(parseInterview(0, "art, nothing too touristy").touristy_preference, "avoid");
});
test("parseInterview q1: walking distance EN + 中文", () => {
  assert.strictEqual(parseInterview(1, "I can walk a lot").max_walk_minutes, 20);
  assert.strictEqual(parseInterview(1, "近一点吧").max_walk_minutes, 8);
});
test("parseInterview q2: crowd preference EN + 中文", () => {
  assert.strictEqual(parseInterview(2, "quiet please").crowd_preference, "quiet");
  assert.strictEqual(parseInterview(2, "热闹一点").crowd_preference, "lively");
});
test("parseInterview: out-of-range qIndex → empty patch", () => {
  assert.deepStrictEqual(parseInterview(9, "anything"), {});
});
