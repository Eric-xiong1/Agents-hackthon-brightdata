const { test } = require("node:test");
const assert = require("node:assert");
const { sanitizePatch, patchFromMemory } = require("../../lib/profile");

test("sanitizePatch: whitelisted fields with valid values pass", () => {
  const p = sanitizePatch({
    interests: ["art", "food"], max_walk_minutes: 15,
    budget_level: "low", crowd_preference: "quiet", touristy_preference: "strongly_avoid",
  });
  assert.deepStrictEqual(p, {
    interests: ["art", "food"], max_walk_minutes: 15,
    budget_level: "low", crowd_preference: "quiet", touristy_preference: "strongly_avoid",
  });
});

test("sanitizePatch: unknown fields never pass (no arbitrary profile writes)", () => {
  const p = sanitizePatch({ user_id: "evil", is_admin: true, __proto__: {}, favorite: "x" });
  assert.deepStrictEqual(p, {});
});

test("sanitizePatch: invalid enum / type values are dropped", () => {
  const p = sanitizePatch({
    interests: ["skydiving"], budget_level: "free", crowd_preference: "loud",
    touristy_preference: "love_it", max_walk_minutes: "many",
  });
  assert.deepStrictEqual(p, {});
});

test("sanitizePatch: max_walk_minutes clamped to [1,120]", () => {
  assert.strictEqual(sanitizePatch({ max_walk_minutes: 0 }).max_walk_minutes, 1);
  assert.strictEqual(sanitizePatch({ max_walk_minutes: 500 }).max_walk_minutes, 120);
});

test("sanitizePatch: stableOnly (default) drops transient current_state", () => {
  assert.deepStrictEqual(sanitizePatch({ current_state: "tired" }), {});
  // explicit opt-in allows it (used for in-trip application only)
  assert.deepStrictEqual(sanitizePatch({ current_state: "tired" }, { stableOnly: false }), { current_state: "tired" });
});

test("patchFromMemory: parses payload JSON and whitelists it", () => {
  const doc = { id: "m1", text: "rejected touristy spot", payload: JSON.stringify({ touristy_preference: "strongly_avoid", hacked: 1 }) };
  assert.deepStrictEqual(patchFromMemory(doc), { touristy_preference: "strongly_avoid" });
});

test("patchFromMemory: tired in an old memory is NOT restored as a long-term trait", () => {
  const doc = { id: "m2", text: "user was tired", payload: JSON.stringify({ current_state: "tired", crowd_preference: "quiet" }) };
  assert.deepStrictEqual(patchFromMemory(doc), { crowd_preference: "quiet" });
});

test("patchFromMemory: malformed payload → empty patch, no throw", () => {
  assert.deepStrictEqual(patchFromMemory({ id: "m3", text: "x", payload: "{broken" }), {});
  assert.deepStrictEqual(patchFromMemory({ id: "m4", text: "x" }), {});
  assert.deepStrictEqual(patchFromMemory(null), {});
});
