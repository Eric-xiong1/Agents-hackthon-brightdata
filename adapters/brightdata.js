/* Bright Data adapter (Member A) — official @brightdata/sdk
   Modes (mode() / health()):
     - "cached"   : no API key configured → data/places.json only
     - "live"     : key configured AND the latest external call actually succeeded
     - "degraded" : key configured but the latest call failed → cache fallback
   A configured key alone is never reported as "live".

   Structured Google-Maps-style fields come from a Scraper Studio collector
   (BRIGHTDATA_COLLECTOR_ID). Without a collector we stay on the cache —
   we don't pretend SERP/scrapeUrl output has open_now/closing hours.

   The rest of the app only sees the Place contract from lib/place. */

const fs = require("fs");
const path = require("path");
const { normalizePlace, normalizePlaces } = require("../lib/place");
const {
  CATEGORY_QUERIES,
  normalizePosition,
  classifyProviderCategory,
  mergeNearbyPlaces,
  summarizeQuality,
  missingCategoryQueries,
} = require("../lib/nearby");
const { createGoogleMapsDiscovery } = require("./brightdata-google");

const CACHE_FILE = path.join(__dirname, "..", "data", "places.json");

let cfg = {
  apiKey: null,
  collectorId: null,
  country: "US",
  timeoutMs: 30000,
  datasetId: "gd_m8ebnr0q2qlklc02fz",
  pollIntervalMs: 5000,
  discoveryTimeoutMs: 180000,
  radiusMeters: 2000,
};
let client = null;
let googleDiscovery = null;
let places = [];            // current normalized candidates
let lastError = null;       // sanitized message of the most recent failure
let lastSuccessAt = null;   // ISO time of the most recent successful live call
let lastAttemptOk = null;   // true/false/null — outcome of the latest external call
let lastMetrics = {
  place_count: 0,
  category_count: 0,
  duration_ms: null,
  snapshots: [],
};

function redact(msg) {
  return String(msg || "unknown error")
    .replace(/authorization\s*:\s*bearer\s+\S+/gi, "Authorization: Bearer [redacted]")
    .replace(/\bbearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_ -]?key\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 200);
}

function loadCache() {
  return normalizePlaces(JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")), { provenance: "cache" });
}

/* init({ env, clientFactory }) — clientFactory is the DI seam for tests. */
const positive = (value, fallback) => Number(value) > 0 ? Number(value) : fallback;

function init({ env = process.env, clientFactory, fetchImpl } = {}) {
  cfg = {
    apiKey: env.BRIGHTDATA_API_KEY || env.BRIGHTDATA_TOKEN || null, // BRIGHTDATA_TOKEN = legacy
    collectorId: env.BRIGHTDATA_COLLECTOR_ID || null,
    country: (env.BRIGHTDATA_COUNTRY || "us").toUpperCase(),
    timeoutMs: positive(env.BRIGHTDATA_TIMEOUT_MS, 30000),
    datasetId: env.BRIGHTDATA_GOOGLE_MAPS_DATASET_ID || "gd_m8ebnr0q2qlklc02fz",
    pollIntervalMs: positive(env.BRIGHTDATA_POLL_INTERVAL_MS, 5000),
    discoveryTimeoutMs: positive(env.BRIGHTDATA_DISCOVERY_TIMEOUT_MS, 180000),
    radiusMeters: positive(env.BRIGHTDATA_RADIUS_METERS, 2000),
  };
  client = null; googleDiscovery = null;
  lastError = null; lastSuccessAt = null; lastAttemptOk = null;
  lastMetrics = { place_count: 0, category_count: 0, duration_ms: null, snapshots: [] };
  if (cfg.apiKey && cfg.collectorId) {
    try {
      client = clientFactory
        ? clientFactory(cfg)
        : new (require("@brightdata/sdk").bdclient)({ apiKey: cfg.apiKey, timeout: cfg.timeoutMs });
    } catch (e) {
      lastError = redact(e.message);
      console.warn("[BrightData] client init failed:", lastError);
    }
  }
  if (cfg.apiKey) {
    googleDiscovery = createGoogleMapsDiscovery({
      apiKey: cfg.apiKey,
      datasetId: cfg.datasetId,
      country: cfg.country,
      pollIntervalMs: cfg.pollIntervalMs,
      timeoutMs: cfg.discoveryTimeoutMs,
      fetchImpl: fetchImpl || globalThis.fetch,
    });
  }
  places = loadCache();
  return mode();
}

const mode = () => {
  if (!cfg.apiKey) return "cached";
  if (lastAttemptOk === true) return "live";
  if (lastAttemptOk === false) return "degraded";
  return "cached"; // key configured but no successful live data yet
};

function health() {
  return {
    mode: mode(),
    api_key_configured: !!cfg.apiKey,
    collector_configured: !!cfg.collectorId,
    google_maps_dataset: cfg.datasetId,
    last_success_at: lastSuccessAt,
    last_error: lastError,
    ...lastMetrics,
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/* ---- Scraper Studio mapper: ALL collector field knowledge lives here ---- */
function collectorInput({ location, query, radiusMeters, limit } = {}) {
  return {
    location: location || "Powell Station, San Francisco",
    query: query || "things to do",
    radius: radiusMeters || 1500,
    limit: limit || 10,
    country: cfg.country,
  };
}

/* One collector output record → raw fields our Place contract understands. */
function mapCollectorRecord(r) {
  if (!r || typeof r !== "object") return null;
  return {
    place_id: r.place_id || r.id || r.cid,
    name: r.name || r.title,
    category: classifyProviderCategory(r.category),
    rating: r.rating,
    open_now: r.open_now ?? r.is_open ?? null,
    closing_at: r.closing_at,
    closing_time: r.closing_time || r.closes_at,
    price_level: r.price_level,
    walking_minutes: r.walking_minutes,
    crowd_score: r.crowd_score,
    touristy_score: r.touristy_score,
    seating: r.seating,
    address: r.address || r.full_address,
    photo: r.photo || (Array.isArray(r.photos) ? r.photos[0] : undefined),
    source_url: r.source_url || r.url || r.link,
    latitude: r.latitude ?? r.lat,
    longitude: r.longitude ?? r.lon ?? r.lng,
    desc: r.desc || r.description,
  };
}

async function runCollector(input) {
  const results = await withTimeout(
    client.scraperStudio.run(cfg.collectorId, { input, timeout: cfg.timeoutMs }),
    cfg.timeoutMs + 5000,
    "Scraper Studio run"
  );
  const rows = [];
  for (const r of results || []) {
    if (r && Array.isArray(r.data)) rows.push(...r.data);
    else if (r && r.error) throw new Error(r.error);
  }
  return rows.map(mapCollectorRecord).filter(Boolean);
}

function cachedPlaces() {
  return structuredClone(loadCache());
}

async function collectNearby({
  latitude,
  longitude,
  accuracy,
  captured_at,
  radiusMeters,
  onProgress,
} = {}) {
  const position = normalizePosition({ latitude, longitude, accuracy, captured_at });
  if (!position) throw new Error("invalid_position");
  const radius = positive(radiusMeters, cfg.radiusMeters);
  if (!cfg.apiKey || !googleDiscovery) {
    const cached = cachedPlaces();
    return {
      places: cached,
      quality: summarizeQuality(cached, radius),
      source: "cache",
      duration_ms: 0,
      snapshots: [],
    };
  }

  const started = Date.now();
  const snapshots = [];
  try {
    const broad = await googleDiscovery.run(position, ["things to do nearby"]);
    snapshots.push(broad.snapshotId);
    let live = mergeNearbyPlaces([], broad.rows, position, radius);
    let quality = summarizeQuality(live, radius);
    let degraded = false;

    if (!quality.meets_target) {
      places = live;
      lastAttemptOk = true;
      lastSuccessAt = new Date().toISOString();
      lastError = null;
      lastMetrics = {
        place_count: quality.place_count,
        category_count: quality.category_count,
        duration_ms: Date.now() - started,
        snapshots: [...snapshots],
      };
      if (typeof onProgress === "function") {
        try {
          await onProgress({
            places: structuredClone(live),
            quality,
            source: "brightdata",
            duration_ms: lastMetrics.duration_ms,
            snapshots: [...snapshots],
            partial: true,
          });
        } catch { /* progress publication must not fail collection */ }
      }

      const missing = missingCategoryQueries(live);
      if (missing.length) {
        try {
          const targeted = await googleDiscovery.run(position, missing.map(category => CATEGORY_QUERIES[category]));
          snapshots.push(targeted.snapshotId);
          live = mergeNearbyPlaces(live, targeted.rows, position, radius);
          quality = summarizeQuality(live, radius);
        } catch (error) {
          degraded = true;
          lastError = redact(error && error.message);
          console.warn("[BrightData] targeted discovery failed; keeping broad live snapshot:", lastError);
        }
      }
    }
    if (!live.length) throw new Error("Bright Data request failed: discovery returned 0 usable places");

    places = live;
    lastAttemptOk = degraded ? false : true;
    lastSuccessAt = new Date().toISOString();
    if (!degraded) lastError = null;
    lastMetrics = {
      place_count: quality.place_count,
      category_count: quality.category_count,
      duration_ms: Date.now() - started,
      snapshots,
    };
    return {
      places: structuredClone(live),
      quality,
      source: "brightdata",
      duration_ms: lastMetrics.duration_ms,
      snapshots: [...snapshots],
      partial: false,
      degraded,
    };
  } catch (error) {
    lastAttemptOk = false;
    lastError = redact(error && error.message);
    lastMetrics = {
      ...lastMetrics,
      duration_ms: Date.now() - started,
      snapshots,
    };
    console.warn("[BrightData] Google Maps discovery failed:", lastError);
    throw new Error(`Bright Data request failed: ${lastError}`);
  }
}

/* Demo showcase: the popular installation always "closes in 40 minutes". */
function applyDemoClosing(list) {
  const t = new Date(Date.now() + 40 * 60000);
  const u = list.find(p => p.place_id === "union_art");
  if (u) u.closing_time = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
  return list;
}

/* Fetch candidates. Live path needs a collector; anything else = cache. */
async function fetchNearby(opts = {}) {
  if (client && cfg.collectorId) {
    try {
      const raw = await runCollector(collectorInput(opts));
      const live = normalizePlaces(raw, { provenance: "brightdata" });
      if (live.length) {
        // merge live fields onto cached scoring hints (walking/crowd/touristy defaults)
        places = live.map(lp => {
          const prev = places.find(p => p.place_id === lp.place_id);
          return prev ? { ...prev, ...lp, provenance: "brightdata" } : lp;
        });
        lastAttemptOk = true; lastSuccessAt = new Date().toISOString(); lastError = null;
      } else {
        throw new Error("collector returned 0 valid records");
      }
    } catch (e) {
      lastAttemptOk = false; lastError = redact(e.message);
      console.warn("[BrightData] live fetch failed, using cache:", lastError);
      if (!places.length) places = loadCache();
    }
  }
  return structuredClone(applyDemoClosing(places));
}

/* Re-verify ONE place before the user walks in ("scene 3"). Returns the
   refreshed Place, or null when the place_id is unknown. */
async function refreshPlace(place_id, { simulateClosed = false } = {}) {
  const p = places.find(x => x.place_id === place_id);
  if (!p) return null;
  if (simulateClosed) { p.open_now = false; p.fetched_at = new Date().toISOString(); return structuredClone(p); }
  if (client && cfg.collectorId) {
    try {
      const raw = await runCollector({ ...collectorInput(), url: p.source_url, place_id });
      const fresh = raw.length ? normalizePlace(raw[0], { provenance: "brightdata" }) : null;
      if (fresh) {
        Object.assign(p, fresh, { place_id: p.place_id });
        lastAttemptOk = true; lastSuccessAt = new Date().toISOString(); lastError = null;
      }
    } catch (e) {
      lastAttemptOk = false; lastError = redact(e.message);
      console.warn("[BrightData] refresh failed, keeping cached state:", lastError);
    }
  }
  return structuredClone(p);
}

function reset() { places = loadCache(); }

async function close() {
  if (client && typeof client.close === "function") {
    try { await client.close(); } catch { /* already closed */ }
  }
  client = null;
  googleDiscovery = null;
}

module.exports = {
  init,
  collectNearby,
  cachedPlaces,
  fetchNearby,
  refreshPlace,
  reset,
  mode,
  health,
  close,
  mapCollectorRecord,
};
