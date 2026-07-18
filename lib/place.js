/* Place data contract — the ONE shape shared by Bright Data, the cache and the
   scoring engine. External records must pass through normalizePlace() before
   the rest of the app ever sees them; raw provider fields never leak out. */

const CATEGORIES = ["art", "food", "tech", "hidden_gem", "landmark"];

const num = (v, fallback = null) => {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : fallback;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const str = v => (typeof v === "string" && v.trim() ? v.trim() : null);
const bool = v => (typeof v === "boolean" ? v : null);

/* "HH:MM" (24h) or null. Accepts "9:30", "21:05". */
function hhmm(v) {
  if (typeof v !== "string") return null;
  const m = v.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}

/* ISO-8601 datetime or null. */
function isoDate(v) {
  if (typeof v !== "string") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : v;
}

/* Normalize one raw record (Bright Data collector output or cache row) into
   the Place contract. Returns null when the record is unusable (missing
   place_id/name) — callers should drop it and log a redacted warning. */
function normalizePlace(raw, { provenance = "cache" } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const place_id = str(raw.place_id) || str(raw.id);
  const name = str(raw.name) || str(raw.title);
  if (!place_id || !name) return null;

  const categoryInput = Array.isArray(raw.category)
    ? raw.category
    : typeof raw.category === "string"
      ? [raw.category]
      : [];
  const categories = [...new Set(categoryInput.filter(c => CATEGORIES.includes(c)))];

  // open_now: tri-state. true/false when the source states it, null = unknown.
  const open_now = bool(raw.open_now) ?? bool(raw.is_open) ?? null;

  const closing_time = hhmm(raw.closing_time);
  const closing_at = isoDate(raw.closing_at);

  const rating = num(raw.rating);

  return {
    place_id,
    name,
    category: categories,
    rating: rating === null ? null : clamp(rating, 0, 5),
    open_now,
    closing_at,
    closing_time,
    price_level: clamp(num(raw.price_level, 0) ?? 0, 0, 4),
    walking_minutes: clamp(num(raw.walking_minutes, 10) ?? 10, 0, 120),
    distance_meters: num(raw.distance_meters),
    walking_time_estimated: bool(raw.walking_time_estimated) ?? false,
    crowd_score: clamp(num(raw.crowd_score, 0.5) ?? 0.5, 0, 1),
    touristy_score: clamp(num(raw.touristy_score, 0.5) ?? 0.5, 0, 1),
    seating: bool(raw.seating) ?? false,
    address: str(raw.address),
    photo: str(raw.photo) || (Array.isArray(raw.photos) ? str(raw.photos[0]) : null),
    source_url: str(raw.source_url) || str(raw.url),
    latitude: num(raw.latitude),
    longitude: num(raw.longitude),
    desc: str(raw.desc) || str(raw.description) || "",
    fetched_at: isoDate(raw.fetched_at) || new Date().toISOString(),
    provenance: provenance === "brightdata" ? "brightdata" : "cache",
  };
}

/* Normalize a whole list, dropping invalid records with a redacted warning. */
function normalizePlaces(rawList, opts = {}) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  for (const raw of rawList) {
    const p = normalizePlace(raw, opts);
    if (p) out.push(p);
    else console.warn("[place] dropped invalid record (missing place_id/name)");
  }
  return out;
}

function isValidPlace(p) {
  return !!(p && typeof p === "object" && str(p.place_id) && str(p.name));
}

module.exports = { normalizePlace, normalizePlaces, isValidPlace, CATEGORIES };
