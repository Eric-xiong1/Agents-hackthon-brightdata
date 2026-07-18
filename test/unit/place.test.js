const { test } = require("node:test");
const assert = require("node:assert");
const { normalizePlace, normalizePlaces } = require("../../lib/place");

test("normalizePlace: full happy path keeps contract fields", () => {
  const p = normalizePlace({
    place_id: "x", name: "X Cafe", category: ["food", "bogus"], rating: "4.4",
    open_now: true, closing_time: "21:30", price_level: 1, walking_minutes: 6,
    crowd_score: 0.4, touristy_score: 0.2, seating: true, address: "1 Main St",
    photo: "https://img", source_url: "https://maps", latitude: 37.1, longitude: -122.2,
  }, { provenance: "brightdata" });
  assert.strictEqual(p.place_id, "x");
  assert.deepStrictEqual(p.category, ["food"]); // unknown categories dropped
  assert.strictEqual(p.rating, 4.4);            // numeric string coerced
  assert.strictEqual(p.closing_time, "21:30");
  assert.strictEqual(p.provenance, "brightdata");
  assert.ok(p.fetched_at);
});

test("normalizePlace: missing place_id or name → dropped (null)", () => {
  assert.strictEqual(normalizePlace({ name: "no id" }), null);
  assert.strictEqual(normalizePlace({ place_id: "no_name" }), null);
  assert.strictEqual(normalizePlace(null), null);
  assert.strictEqual(normalizePlace("string"), null);
});

test("normalizePlace: alternative provider field shapes (id/title/photos/url/is_open)", () => {
  const p = normalizePlace({
    id: "alt", title: "Alt Spot", photos: ["https://a", "https://b"],
    url: "https://maps/alt", is_open: false,
  }, { provenance: "brightdata" });
  assert.strictEqual(p.place_id, "alt");
  assert.strictEqual(p.name, "Alt Spot");
  assert.strictEqual(p.photo, "https://a");
  assert.strictEqual(p.source_url, "https://maps/alt");
  assert.strictEqual(p.open_now, false);
});

test("normalizePlace: safe defaults for non-critical missing fields", () => {
  const p = normalizePlace({ place_id: "min", name: "Minimal" });
  assert.strictEqual(p.rating, null);
  assert.strictEqual(p.open_now, null);        // tri-state: unknown, not closed
  assert.strictEqual(p.closing_time, null);
  assert.strictEqual(p.closing_at, null);
  assert.strictEqual(p.walking_minutes, 10);
  assert.strictEqual(p.crowd_score, 0.5);
  assert.strictEqual(p.seating, false);
  assert.strictEqual(p.provenance, "cache");
});

test("normalizePlace: garbage values clamped or nulled, never NaN", () => {
  const p = normalizePlace({
    place_id: "g", name: "G", rating: 99, price_level: -3, walking_minutes: 9999,
    crowd_score: "not a number", closing_time: "25:99", closing_at: "yesterday-ish",
  });
  assert.strictEqual(p.rating, 5);
  assert.strictEqual(p.price_level, 0);
  assert.strictEqual(p.walking_minutes, 120);
  assert.strictEqual(p.crowd_score, 0.5);
  assert.strictEqual(p.closing_time, null);
  assert.strictEqual(p.closing_at, null);
  for (const v of Object.values(p)) assert.ok(!(typeof v === "number" && Number.isNaN(v)));
});

test("normalizePlaces: drops invalid rows, keeps valid ones", () => {
  const list = normalizePlaces([
    { place_id: "ok", name: "OK" },
    { name: "no id → dropped" },
    "garbage",
  ]);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].place_id, "ok");
});

test("normalizePlaces: non-array input → empty list", () => {
  assert.deepStrictEqual(normalizePlaces(null), []);
  assert.deepStrictEqual(normalizePlaces({}), []);
});
