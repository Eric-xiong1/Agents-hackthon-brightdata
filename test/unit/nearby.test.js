const { test } = require("node:test");
const assert = require("node:assert/strict");

const {
  BUSINESS_CATEGORIES,
  haversineMeters,
  normalizePosition,
  classifyProviderCategory,
  mergeNearbyPlaces,
  summarizeQuality,
  missingCategoryQueries,
} = require("../../lib/nearby");

function raw(id, name, category, latitude, longitude, overrides = {}) {
  return {
    place_id: id,
    name,
    category,
    latitude,
    longitude,
    rating: 4.5,
    open_now: true,
    address: `${name} address`,
    source_url: `https://example.test/${id}`,
    ...overrides,
  };
}

test("normalizes a valid browser position and rejects invalid coordinates", () => {
  assert.deepEqual(normalizePosition({
    latitude: 37.7749,
    longitude: -122.4194,
    accuracy: 25,
    captured_at: "2026-07-18T20:00:00.000Z",
  }), {
    latitude: 37.7749,
    longitude: -122.4194,
    accuracy: 25,
    captured_at: "2026-07-18T20:00:00.000Z",
  });
  assert.equal(normalizePosition({ latitude: 91, longitude: 0 }), null);
  assert.equal(normalizePosition({ latitude: 0, longitude: -181 }), null);
  assert.equal(normalizePosition({ latitude: "37", longitude: -122 }), null);
});

test("computes stable haversine distance", () => {
  const meters = haversineMeters(
    { latitude: 37.7749, longitude: -122.4194 },
    { latitude: 37.7849, longitude: -122.4194 },
  );
  assert.ok(meters >= 1110 && meters <= 1113);
});

test("maps provider category strings into the business taxonomy", () => {
  assert.deepEqual(classifyProviderCategory("Coffee shop"), ["food"]);
  assert.deepEqual(classifyProviderCategory("Art gallery"), ["art"]);
  assert.deepEqual(classifyProviderCategory("Tourist attraction"), ["landmark"]);
  assert.deepEqual(classifyProviderCategory("Science and technology museum"), ["tech"]);
  assert.deepEqual(classifyProviderCategory("Local independent bookstore"), ["hidden_gem"]);
  assert.deepEqual(classifyProviderCategory(["Cafe", "Art gallery"]), ["food", "art"]);
});

test("filters outside 2km, deduplicates and reports category coverage", () => {
  const center = { latitude: 37.7749, longitude: -122.4194 };
  const rows = [
    raw("a", "Cafe A", "Coffee shop", 37.7750, -122.4195),
    raw("a", "Cafe A duplicate", "Coffee shop", 37.7750, -122.4195),
    raw("b", "Gallery", "Art gallery", 37.7760, -122.4180),
    raw("c", "Landmark", "Tourist attraction", 37.7770, -122.4170),
    raw("d", "Tech", "Science museum", 37.7780, -122.4160),
    raw("far", "Too Far", "Coffee shop", 37.90, -122.40),
  ];

  const places = mergeNearbyPlaces([], rows, center, 2000);
  const quality = summarizeQuality(places, 2000);

  assert.deepEqual(places.map(place => place.place_id), ["a", "b", "c", "d"]);
  assert.equal(quality.place_count, 4);
  assert.equal(quality.category_count, 4);
  assert.deepEqual(quality.categories, ["art", "food", "landmark", "tech"]);
  assert.equal(quality.within_radius, true);
  assert.equal(quality.meets_target, false);
  assert.ok(places.every(place => place.distance_meters <= 2000));
  assert.ok(places.every(place => place.walking_time_estimated === true));
});

test("uses a compound fallback key when a provider omits place_id", () => {
  const center = { latitude: 37.7749, longitude: -122.4194 };
  const first = raw(undefined, "Same Cafe", "Cafe", 37.775, -122.419);
  const duplicate = { ...first };

  const places = mergeNearbyPlaces([], [first, duplicate], center, 2000);

  assert.equal(places.length, 1);
});

test("requests only categories absent from the current snapshot", () => {
  assert.deepEqual(BUSINESS_CATEGORIES, ["food", "art", "landmark", "hidden_gem", "tech"]);
  assert.deepEqual(
    missingCategoryQueries([{ category: ["food"] }, { category: ["art"] }]),
    ["landmark", "hidden_gem", "tech"],
  );
});

test("quality target requires 20 unique places and four categories", () => {
  const places = Array.from({ length: 20 }, (_, index) => ({
    place_id: `p-${index}`,
    category: [[
      "food",
      "art",
      "landmark",
      "tech",
    ][index % 4]],
    distance_meters: 100 + index,
  }));

  assert.equal(summarizeQuality(places, 2000).meets_target, true);
  assert.equal(summarizeQuality(places.slice(0, 19), 2000).meets_target, false);
});
