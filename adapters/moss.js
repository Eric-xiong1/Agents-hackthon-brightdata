/* Moss adapter (Member B) — official @moss-dev/moss SessionIndex lifecycle.
   Modes (mode() / health()):
     - "in-memory" : no MOSS_PROJECT_ID/KEY → local store only (demo-safe)
     - "live"      : real SessionIndex, latest operation succeeded
     - "degraded"  : keys configured but Moss failed → in-memory fallback

   Lifecycle per user:  client.session(indexName) → session.loadIndex()
   (restore cloud memories) → addDocs()/query() locally in real time →
   pushIndex() on trip end / debounce / shutdown. NO createIndex-per-write.

   The SDK is ESM-only; this CJS module loads it via dynamic import().
   An in-memory mirror is always maintained: it powers the sync allDocs()
   debug view and is the seamless fallback when Moss is unreachable. */

const { patchFromMemory } = require("../lib/profile");

let cfg = {
  pid: null,
  pkey: null,
  model: "moss-minilm",
  alpha: 0.6,
  pushOnTripEnd: true,
  queryDeadlineMs: 500,
  writeRetries: 2,
  retryDelayMs: 100,
};
let client = null;            // MossClient
let clientFactory = null;     // DI seam for tests
let initPromise = null;
const sessions = new Map();   // userId -> SessionIndex (cached, never re-created per request)
const sessionPromises = new Map();
const mirror = new Map();     // userId -> [{id, text, metadata, payload}]
const pushTimers = new Map(); // userId -> debounce timer
const writeChains = new Map();// userId -> ordered remote-write promise
let lastError = null;
let lastOpOk = null;          // true/false/null — latest real-Moss operation outcome
let pendingWrites = 0;
let failedWrites = 0;
let lastRecallMeta = null;

const PUSH_DEBOUNCE_MS = 30_000;

const redact = m => String(m || "unknown error").slice(0, 200);
const docsOf = uid => { if (!mirror.has(uid)) mirror.set(uid, []); return mirror.get(uid); };

/* Stable, safe index name: never interpolate raw user input. */
function indexName(uid) {
  const clean = String(uid).replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 40);
  if (clean === String(uid) && clean.length > 0) return `greedy-trip-${clean}`;
  let h = 5381; // djb2 over the original id keeps distinct users distinct
  for (const c of String(uid)) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0;
  return `greedy-trip-${clean || "u"}-${h.toString(16)}`;
}

function init({ env = process.env, clientFactory: factory } = {}) {
  for (const timer of pushTimers.values()) clearTimeout(timer);
  pushTimers.clear();
  cfg = {
    pid: env.MOSS_PROJECT_ID || null,
    pkey: env.MOSS_PROJECT_KEY || null,
    model: env.MOSS_MODEL || "moss-minilm",
    alpha: Number(env.MOSS_QUERY_ALPHA) >= 0 && Number(env.MOSS_QUERY_ALPHA) <= 1 ? Number(env.MOSS_QUERY_ALPHA) : 0.6,
    pushOnTripEnd: env.MOSS_PUSH_ON_TRIP_END !== "false",
    queryDeadlineMs: Number(env.MOSS_QUERY_DEADLINE_MS) > 0 ? Number(env.MOSS_QUERY_DEADLINE_MS) : 500,
    writeRetries: Number(env.MOSS_WRITE_RETRIES) >= 0 ? Number(env.MOSS_WRITE_RETRIES) : 2,
    retryDelayMs: Number(env.MOSS_RETRY_DELAY_MS) >= 0 ? Number(env.MOSS_RETRY_DELAY_MS) : 100,
  };
  clientFactory = factory || null;
  client = null; initPromise = null;
  sessions.clear();
  sessionPromises.clear();
  writeChains.clear();
  lastError = null;
  lastOpOk = null;
  pendingWrites = 0;
  failedWrites = 0;
  lastRecallMeta = null;
  if (!cfg.pid || !cfg.pkey) return "in-memory";
  initPromise = (async () => {
    try {
      client = clientFactory
        ? await clientFactory(cfg)
        : new (await import("@moss-dev/moss")).MossClient(cfg.pid, cfg.pkey);
      console.log("[Moss] client initialized");
    } catch (e) {
      lastError = redact(e.message); lastOpOk = false;
      console.warn("[Moss] client init failed — using in-memory store:", lastError);
    }
  })();
  return "configuring";
}

const mode = () => {
  if (!cfg.pid || !cfg.pkey) return "in-memory";
  if (lastOpOk === true) return "live";
  if (lastOpOk === false) return "degraded";
  return "in-memory"; // configured but no successful Moss operation yet
};

function health() {
  return {
    mode: mode(),
    configured: !!(cfg.pid && cfg.pkey),
    sessions: sessions.size,
    pending_writes: pendingWrites,
    failed_writes: failedWrites,
    query_deadline_ms: cfg.queryDeadlineMs,
    last_recall: lastRecallMeta,
    last_error: lastError,
  };
}

/* Create-or-restore the user's SessionIndex (cached across requests). */
async function getSession(uid) {
  if (initPromise) await initPromise;
  if (!client) return null;
  if (sessions.has(uid)) return sessions.get(uid);
  if (sessionPromises.has(uid)) return sessionPromises.get(uid);
  const opening = (async () => {
    try {
      const session = await client.session(indexName(uid), cfg.model);
      try {
        const n = await session.loadIndex(indexName(uid)); // restore prior-trip memories
        if (n > 0) {
          const remoteDocs = await session.getDocs();
          const localDocs = docsOf(uid);
          const merged = new Map(remoteDocs.map(d => [d.id, {
            id: d.id,
            text: d.text,
            metadata: d.metadata || {},
            payload: d.payload,
          }]));
          for (const doc of localDocs) merged.set(doc.id, doc);
          mirror.set(uid, [...merged.values()]);
          console.log(`[Moss] restored ${n} memories for ${indexName(uid)}`);
        }
      } catch { /* no cloud index yet — first trip for this user */ }
      sessions.set(uid, session);
      lastOpOk = true; lastError = null;
      return session;
    } catch (e) {
      lastOpOk = false; lastError = redact(e.message);
      console.warn("[Moss] session unavailable, falling back to memory:", lastError);
      return null;
    } finally {
      sessionPromises.delete(uid);
    }
  })();
  sessionPromises.set(uid, opening);
  return opening;
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function addDocWithRetry(session, doc) {
  let last;
  for (let attempt = 0; attempt <= cfg.writeRetries; attempt += 1) {
    try {
      return await session.addDocs([doc], { upsert: true });
    } catch (error) {
      last = error;
      if (attempt < cfg.writeRetries && cfg.retryDelayMs > 0) {
        await delay(cfg.retryDelayMs * (attempt + 1));
      }
    }
  }
  throw last;
}

function enqueueWrite(uid, doc) {
  if (!cfg.pid || !cfg.pkey) return;
  pendingWrites += 1;
  const previous = writeChains.get(uid) || Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(async () => {
      const session = await getSession(uid);
      if (!session) throw new Error(lastError || "Moss session unavailable");
      await addDocWithRetry(session, doc);
      lastOpOk = true;
      lastError = null;
      schedulePush(uid);
    })
    .catch(error => {
      failedWrites += 1;
      lastOpOk = false;
      lastError = redact(error && error.message);
      console.warn("[Moss] addDocs failed (memory kept locally):", lastError);
    })
    .finally(() => {
      pendingWrites = Math.max(0, pendingWrites - 1);
    });
  writeChains.set(uid, next);
}

async function flush(uid) {
  if (uid !== undefined) {
    const chain = writeChains.get(uid);
    if (chain) await chain;
    return;
  }
  await Promise.all([...writeChains.values()]);
}

function schedulePush(uid) {
  if (!cfg.pushOnTripEnd || !client) return;
  clearTimeout(pushTimers.get(uid));
  const t = setTimeout(() => { push(uid).catch(() => {}); }, PUSH_DEBOUNCE_MS);
  if (t.unref) t.unref();
  pushTimers.set(uid, t);
}

/* Store one memory. metadata: {type, patch?} — patch is JSON-serialized into
   the doc payload and later re-validated through the profile whitelist. */
async function remember(uid, id, text, metadata = {}) {
  const { patch, ...meta } = metadata;
  const doc = {
    id,
    text,
    metadata: Object.fromEntries(
      Object.entries({ ...meta, user_id: uid, at: new Date().toISOString() }).map(([k, v]) => [k, String(v)])
    ),
    ...(patch && Object.keys(patch).length ? { payload: JSON.stringify(patch) } : {}),
  };
  const docs = docsOf(uid);
  const i = docs.findIndex(d => d.id === id);
  if (i >= 0) docs[i] = doc; else docs.push(doc);
  enqueueWrite(uid, doc);
  return doc;
}

/* Semantic recall for the current situation → [{id, text, score, metadata, payload}] */
async function recall(uid, situation, { topK = 5 } = {}) {
  const started = performance.now();
  const localDocs = () => docsOf(uid).slice(-topK).map(d => ({
    id: d.id,
    text: d.text,
    score: null,
    metadata: d.metadata || {},
    payload: d.payload,
  }));
  const attachMeta = (docs, source, timedOut) => {
    const meta = {
      source,
      timed_out: timedOut,
      duration_ms: Math.round((performance.now() - started) * 100) / 100,
    };
    docs.meta = meta;
    lastRecallMeta = meta;
    return docs;
  };

  if (!cfg.pid || !cfg.pkey) return attachMeta(localDocs(), "local", false);

  const remote = (async () => {
    const session = await getSession(uid);
    if (!session) return { docs: null };
    try {
      const r = await session.query(situation, { topK, alpha: cfg.alpha });
      lastOpOk = true; lastError = null;
      return {
        docs: (r.docs || []).map(d => ({
          id: d.id,
          text: d.text,
          score: d.score,
          metadata: d.metadata || {},
          payload: d.payload,
        })),
      };
    } catch (e) {
      lastOpOk = false; lastError = redact(e.message);
      console.warn("[Moss] query failed, falling back:", lastError);
      return { docs: null };
    }
  })();
  const timeout = new Promise(resolve => {
    const timer = setTimeout(() => resolve({ timedOut: true }), cfg.queryDeadlineMs);
    if (timer.unref) timer.unref();
  });
  const outcome = await Promise.race([remote, timeout]);
  if (outcome && outcome.timedOut) return attachMeta(localDocs(), "local", true);
  if (!outcome || !Array.isArray(outcome.docs)) return attachMeta(localDocs(), "local", false);

  const merged = [];
  const seen = new Set();
  for (const doc of [...outcome.docs, ...localDocs()]) {
    if (seen.has(doc.id)) continue;
    seen.add(doc.id);
    merged.push(doc);
    if (merged.length >= topK) break;
  }
  return attachMeta(merged, "moss", false);
}

/* Rebuild stable long-term preferences from memory (new trip start).
   Transient state (tired/hungry) is deliberately excluded. */
async function hydrateProfile(uid) {
  await getSession(uid); // populates the mirror from the cloud when live
  const docs = [...docsOf(uid)].sort((a, b) => String(a.metadata.at || "").localeCompare(String(b.metadata.at || "")));
  const patch = {};
  const restored_from = [];
  for (const d of docs) {
    const p = patchFromMemory(d, { stableOnly: true });
    if (Object.keys(p).length) { Object.assign(patch, p); restored_from.push(d.id); }
  }
  return { patch, restored_from };
}

async function push(uid) {
  clearTimeout(pushTimers.get(uid));
  await flush(uid);
  const session = sessions.get(uid);
  if (!session) return null;
  try {
    const r = await session.pushIndex();
    lastOpOk = true; lastError = null;
    return r;
  } catch (e) {
    lastOpOk = false; lastError = redact(e.message);
    console.warn("[Moss] pushIndex failed:", lastError);
    return null;
  }
}

/* New trip: trip-scoped state only. Long-term memories are kept. */
function resetTrip(_uid) { /* trip state lives in the server session, not here */ }

/* Explicit demo reset: wipe this user's long-term memory everywhere. */
async function deleteMemory(uid) {
  await flush(uid);
  mirror.delete(uid);
  const session = sessions.get(uid);
  if (session) { try { await session.close(); } catch {} sessions.delete(uid); }
  if (client) {
    try { await client.deleteIndex(indexName(uid)); } catch { /* no cloud index yet */ }
  }
}

function allDocs(uid) { return docsOf(uid); }

async function close() {
  for (const timer of pushTimers.values()) clearTimeout(timer);
  pushTimers.clear();
  await flush();
  for (const [uid] of sessions) { if (cfg.pushOnTripEnd) await push(uid); }
  for (const [, s] of sessions) { try { await s.close(); } catch {} }
  sessions.clear();
  sessionPromises.clear();
  writeChains.clear();
  if (client && typeof client.close === "function") { try { await client.close(); } catch {} }
  client = null;
}

module.exports = {
  init, getSession, remember, recall, hydrateProfile, push,
  resetTrip, deleteMemory, allDocs, mode, health, close, indexName, flush,
};
