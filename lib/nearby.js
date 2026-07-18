const { normalizePlace, CATEGORIES } = require("./place");

const BUSINESS_CATEGORIES = ["food", "art", "landmark", "hidden_gem", "tech"];
const CATEGORY_QUERIES = Object.freeze({
  food: "restaurants cafes and local food",
  art: "art museums galleries and cultural venues",
  landmark: "landmarks parks and tourist attractions",
  hidden_gem: "local hidden gems independent shops and unusual places",
  tech: "science technology museums and interactive experiences",
});

function normalizePosition(value) {
  if (!value || typeof value !== "object") return null;
  const { latitude, longitude } = value;
  if (typeof latitude !== "number" || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) return null;
  if (typeof longitude !== "number" || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) return null;
  const accuracy = typeof value.accuracy === "number" && Number.isFinite(value.accuracy) && value.accuracy >= 0
    ? value.accuracy
    : null;
  const captured = typeof value.captured_at === "string" && !Number.isNaN(new Date(value.captured_at).getTime())
    ? value.captured_at
    : new Date().toISOString();
  return { latitude, longitude, accuracy, captured_at: captured };
}

function haversineMeters(a, b) {
  const pa = normalizePosition(a);
  const pb = normalizePosition(b);
  if (!pa || !pb) return null;
  const rad = value => value * Math.PI / 180;
  const dLat = rad(pb.latitude - pa.latitude);
  const dLon = rad(pb.longitude - pa.longitude);
  const lat1 = rad(pa.latitude);
  const lat2 = rad(pb.latitude);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return Math.round(6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h)));
}

function classifyOne(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text) return [];
  if (CATEGORIES.includes(text)) return [text];

  const out = [];
  const add = category => { if (!out.includes(category)) out.push(category); };

  const isTech = /(science|technology|tech|innovation|planetarium|interactive|computer)/.test(text);
  if (isTech) add("tech");
  if (/(restaurant|cafe|coffee|bakery|bar\b|food|tea|dessert|diner|bistro|market)/.test(text)) add("food");
  if (/(art|gallery|theat(?:er|re)|music|cultur|opera|dance)/.test(text) || (/\bmuseum\b/.test(text) && !isTech)) add("art");
  if (/(landmark|attraction|monument|park\b|garden|historic|tourist|viewpoint|scenic|zoo|aquarium)/.test(text)) add("landmark");
  if (/(hidden|local|independent|bookstore|book shop|vintage|record store|library|craft|unusual|secret)/.test(text)) add("hidden_gem");
  return out;
}

function classifyProviderCategory(value) {
  const values = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of values) {
    for (const category of classifyOne(item)) {
      if (!out.includes(category)) out.push(category);
    }
  }
  return out;
}

function stableHash(text) {
  let hash = 2166136261;
  for (const char of text) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function fallbackKey(raw) {
  const name = String(raw.name || raw.title || "").trim().toLowerCase();
  const address = String(raw.address || raw.full_address || "").trim().toLowerCase();
  const latitude = Number(raw.latitude ?? raw.lat);
  const longitude = Number(raw.longitude ?? raw.lon ?? raw.lng);
  const lat = Number.isFinite(latitude) ? latitude.toFixed(5) : "";
  const lon = Number.isFinite(longitude) ? longitude.toFixed(5) : "";
  return `${name}|${address}|${lat}|${lon}`;
}

function mergeNearbyPlaces(existing, rawRows, center, radiusMeters = 2000) {
  const normalizedCenter = normalizePosition(center);
  if (!normalizedCenter || !Array.isArray(rawRows)) return [];
  const candidates = [...(Array.isArray(existing) ? existing : []), ...rawRows];
  const out = [];
  const seenIds = new Set();
  const seenCompounds = new Set();

  for (const raw of candidates) {
    if (!raw || typeof raw !== "object") continue;
    const compound = fallbackKey(raw);
    const providerId = raw.place_id || raw.id || null;
    const syntheticId = providerId || (compound.replace(/\|/g, "") ? `nearby-${stableHash(compound)}` : null);
    const categories = classifyProviderCategory(raw.category);
    const latitude = Number(raw.latitude ?? raw.lat);
    const longitude = Number(raw.longitude ?? raw.lon ?? raw.lng);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || !syntheticId) continue;
    const distance = haversineMeters(normalizedCenter, { latitude, longitude });
    if (distance === null || distance > radiusMeters) continue;

    const hasWalkingMinutes = Number.isFinite(Number(raw.walking_minutes));
    const place = normalizePlace({
      ...raw,
      place_id: String(syntheticId),
      category: categories,
      latitude,
      longitude,
      distance_meters: distance,
      walking_minutes: hasWalkingMinutes ? Number(raw.walking_minutes) : Math.max(1, Math.ceil(distance / 80)),
      walking_time_estimated: !hasWalkingMinutes,
    }, { provenance: "brightdata" });
    if (!place) continue;

    if (seenIds.has(place.place_id) || seenCompounds.has(compound)) continue;
    seenIds.add(place.place_id);
    seenCompounds.add(compound);
    out.push(place);
  }
  return out;
}

function summarizeQuality(places, radiusMeters = 2000) {
  const list = Array.isArray(places) ? places : [];
  const categories = [...new Set(list.flatMap(place => Array.isArray(place.category) ? place.category : []))]
    .filter(category => BUSINESS_CATEGORIES.includes(category))
    .sort();
  const withinRadius = list.length > 0 && list.every(place =>
    typeof place.distance_meters === "number"
    && Number.isFinite(place.distance_meters)
    && place.distance_meters <= radiusMeters
  );
  return {
    place_count: list.length,
    category_count: categories.length,
    categories,
    radius_meters: radiusMeters,
    within_radius: withinRadius,
    meets_target: list.length >= 20 && categories.length >= 4 && withinRadius,
  };
}

function missingCategoryQueries(places) {
  const present = new Set((Array.isArray(places) ? places : [])
    .flatMap(place => Array.isArray(place.category) ? place.category : []));
  return BUSINESS_CATEGORIES.filter(category => !present.has(category));
}

module.exports = {
  BUSINESS_CATEGORIES,
  CATEGORY_QUERIES,
  haversineMeters,
  normalizePosition,
  classifyProviderCategory,
  mergeNearbyPlaces,
  summarizeQuality,
  missingCategoryQueries,
};
