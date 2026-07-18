/* Greedy Trip — backend (Member A)
   Endpoints per product doc §9: start-trip / interview / recommend / feedback /
   refresh-place, plus /api/state and /api/health.
   createApp() is exported for tests; `node server.js` starts the real server. */

require("dotenv").config();
const express = require("express");
const path = require("path");
const DefaultBrightData = require("./adapters/brightdata");
const DefaultMoss = require("./adapters/moss");
const { best, parseIntent, parseInterview, minsUntilClose } = require("./engine");
const { patchFromMemory, sanitizePatch } = require("./lib/profile");
const { normalizePosition, summarizeQuality } = require("./lib/nearby");
const { createRefreshCoordinator } = require("./lib/refresh-coordinator");

/* ---- session state (structured profile lives here; semantic memory lives in Moss) ---- */
function freshProfile() {
  return {
    user_id: "demo_user",
    interests: [],
    max_walk_minutes: 12,
    budget_level: "medium",
    crowd_preference: "any",
    touristy_preference: "neutral",
    current_state: "exploring",
  };
}

/* ---- input validation: invalid input → 400, never silently misused ---- */
const isStr = (v, max = 500) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
function badRequest(res, error) { return res.status(400).json({ ok: false, error }); }

function createApp({
  brightdata = DefaultBrightData,
  moss = DefaultMoss,
  refreshCoordinator = null,
  refreshIntervalMs = Number(process.env.BRIGHTDATA_REFRESH_INTERVAL_MS) || 60_000,
} = {}) {
  const BrightData = brightdata;
  const Moss = moss;
  const app = express();
  app.use(express.json());
  app.use(express.static(path.join(__dirname, "public")));
  app.use("/api", (req, res, next) => {
    const bodyHasUser = Object.prototype.hasOwnProperty.call(req.body || {}, "user_id");
    const queryHasUser = Object.prototype.hasOwnProperty.call(req.query || {}, "user_id");
    const providedUser = bodyHasUser
      ? req.body.user_id
      : queryHasUser
        ? req.query.user_id
        : undefined;
    if (providedUser !== undefined && !isStr(providedUser, 64)) {
      return badRequest(res, "invalid_user_id");
    }
    return next();
  });

  const sessions = new Map();
  function session(uid) {
    if (!sessions.has(uid)) {
      sessions.set(uid, {
        profile: freshProfile(),
        history: { recommended: [], rejected: {}, accepted: [] },
        candidates: [],
        current: null,
        nearby: {
          version: 0,
          refresh_state: "idle",
          position: null,
          quality: null,
          source: "none",
          duration_ms: null,
          snapshots: [],
          last_success_at: null,
        },
      });
    }
    return sessions.get(uid);
  }
  function uid(req) {
    const v = (req.body && req.body.user_id) || (req.query && req.query.user_id);
    return isStr(v, 64) ? v.trim() : "demo_user";
  }
  const coordinator = refreshCoordinator || createRefreshCoordinator({
    intervalMs: refreshIntervalMs,
    collect: (request, _uid, progress) => BrightData.collectNearby({
      ...request,
      onProgress: progress,
    }),
    publish: (userId, result, request) => {
      const active = sessions.get(userId);
      if (!active || !result || !Array.isArray(result.places)) return;
      active.candidates = structuredClone(result.places);
      active.nearby = {
        ...active.nearby,
        version: active.nearby.version + 1,
        refresh_state: result.partial ? "refreshing" : "idle",
        position: {
          latitude: request.latitude,
          longitude: request.longitude,
          accuracy: request.accuracy ?? null,
          captured_at: request.captured_at || null,
        },
        quality: result.quality || null,
        source: result.source || "none",
        duration_ms: result.duration_ms ?? null,
        snapshots: Array.isArray(result.snapshots) ? result.snapshots : [],
        last_success_at: result.source === "brightdata" ? new Date().toISOString() : active.nearby.last_success_at,
      };
    },
  });
  app.locals.nearbyCoordinator = coordinator;
  app.locals.closeProviders = async () => coordinator.close();

  function publicNearby(nearby) {
    const copy = structuredClone(nearby);
    if (copy.position) {
      copy.position = {
        ...copy.position,
        latitude: Number(copy.position.latitude.toFixed(4)),
        longitude: Number(copy.position.longitude.toFixed(4)),
        accuracy: copy.position.accuracy === null ? null : Math.round(copy.position.accuracy),
      };
    }
    return copy;
  }

  function statePayload(s) {
    return {
      profile: s.profile,
      moss_docs: Moss.allDocs(s.profile.user_id).slice(-8),
      modes: { brightdata: BrightData.mode(), moss: Moss.mode() },
      nearby: publicNearby(s.nearby),
      moss_health: Moss.health(),
    };
  }
  const ah = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  async function settleWithin(promise, ms) {
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve(null), ms);
      if (timer.unref) timer.unref();
    });
    const result = await Promise.race([promise, timeout]);
    clearTimeout(timer);
    return result;
  }

  /* ---------------- POST /api/start-trip {location?, query?, radius?, reset_memory?} ----
     Starts a NEW TRIP: trip state is wiped, long-term Moss memory is KEPT and
     hydrated back into the profile. reset_memory:true is the explicit demo wipe. */
  app.post("/api/start-trip", ah(async (req, res) => {
    const b = req.body || {};
    if (b.location !== undefined && !isStr(b.location, 200)) return badRequest(res, "invalid_location");
    if (b.query !== undefined && !isStr(b.query, 200)) return badRequest(res, "invalid_query");
    if (b.radius !== undefined && !(Number(b.radius) > 0 && Number(b.radius) <= 50000)) return badRequest(res, "invalid_radius");
    const position = b.position === undefined ? null : normalizePosition(b.position);
    if (b.position !== undefined && !position) return badRequest(res, "invalid_position");
    const id = uid(req);
    sessions.delete(id);
    BrightData.reset();
    if (b.reset_memory === true) await Moss.deleteMemory(id);
    Moss.resetTrip(id);
    const s = session(id);
    s.profile.user_id = id;
    let restoredPreferences = {};
    let restoredFrom = [];
    const hydration = Promise.resolve(Moss.hydrateProfile(id))
      .then(({ patch, restored_from }) => {
        const sanitized = sanitizePatch(patch);
        if (sessions.get(id) === s) Object.assign(s.profile, sanitized);
        return { patch: sanitized, restored_from };
      })
      .catch(() => ({ patch: {}, restored_from: [] }));
    const immediateHydration = await settleWithin(hydration, 200);
    if (immediateHydration) {
      restoredPreferences = immediateHydration.patch;
      restoredFrom = immediateHydration.restored_from;
    }

    let refreshState = "idle";
    if (position) {
      const radiusMeters = b.radius ? Number(b.radius) : 2000;
      s.candidates = typeof BrightData.cachedPlaces === "function"
        ? BrightData.cachedPlaces()
        : [];
      const submission = coordinator.submit(id, {
        ...position,
        radiusMeters,
      }, { force: true });
      refreshState = submission.state;
      s.nearby = {
        ...s.nearby,
        refresh_state: submission.state,
        position,
        source: s.candidates.length ? "cache" : "none",
        quality: summarizeQuality(s.candidates, radiusMeters),
      };
    } else {
      s.candidates = await BrightData.fetchNearby({
        location: b.location, query: b.query, radiusMeters: b.radius ? Number(b.radius) : undefined,
      });
      const source = s.candidates.some(place => place.provenance === "brightdata") ? "brightdata" : "cache";
      s.nearby = {
        ...s.nearby,
        version: 1,
        source,
        quality: summarizeQuality(s.candidates, b.radius ? Number(b.radius) : 2000),
      };
    }
    res.json({
      ok: true,
      candidates: s.candidates.length,
      restored_preferences: restoredPreferences,
      restored_from: restoredFrom,
      refresh_state: refreshState,
      ...statePayload(s),
    });
  }));

  app.post("/api/location-refresh", ah(async (req, res) => {
    const b = req.body || {};
    const position = normalizePosition(b.position);
    if (!position) return badRequest(res, "invalid_position");
    if (b.radius !== undefined && !(Number(b.radius) > 0 && Number(b.radius) <= 50000)) {
      return badRequest(res, "invalid_radius");
    }
    const id = uid(req);
    const s = session(id);
    const radiusMeters = b.radius ? Number(b.radius) : (s.nearby.quality && s.nearby.quality.radius_meters) || 2000;
    const submission = coordinator.submit(id, { ...position, radiusMeters });
    s.nearby = {
      ...s.nearby,
      refresh_state: submission.state,
      position,
    };
    res.status(202).json({
      ok: true,
      refresh_state: submission.state,
      retry_after_ms: submission.retry_after_ms || 0,
      nearby: publicNearby(s.nearby),
    });
  }));

  app.get("/api/nearby-status", (req, res) => {
    const id = isStr(req.query.user_id, 64) ? req.query.user_id : "demo_user";
    const s = session(id);
    const providerState = coordinator.status(id);
    const providerHealth = BrightData.health();
    res.json({
      ok: true,
      candidates: structuredClone(s.candidates),
      nearby: {
        ...publicNearby(s.nearby),
        in_flight: providerState.in_flight,
        last_error: providerState.last_error || providerHealth.last_error || null,
      },
      modes: { brightdata: BrightData.mode(), moss: Moss.mode() },
    });
  });

  /* ---------------- POST /api/interview  {qIndex, text} ---------------- */
  app.post("/api/interview", ah(async (req, res) => {
    const { qIndex, text } = req.body || {};
    if (!Number.isInteger(qIndex) || qIndex < 0 || qIndex > 2) return badRequest(res, "invalid_qIndex");
    if (!isStr(text)) return badRequest(res, "invalid_text");
    const id = uid(req);
    const s = session(id);
    const patch = parseInterview(qIndex, text);
    Object.assign(s.profile, patch);
    await Moss.remember(id, `interview_q${qIndex}`,
      `User said: "${text}" → ${JSON.stringify(patch)}`, { type: "preference", patch });
    res.json({ ok: true, patch, ...statePayload(s) });
  }));

  /* ---------------- POST /api/recommend ----------------
     Moss recall genuinely feeds the score: trusted memory patches are merged
     (whitelisted) into the scoring profile; appliedMemories says which ones. */
  app.post("/api/recommend", ah(async (req, res) => {
    const id = uid(req);
    const s = session(id);
    if (!s.candidates.length) {
      const refreshStatus = coordinator.status(id);
      if (refreshStatus.in_flight || ["started", "queued_latest", "refreshing"].includes(s.nearby.refresh_state)) {
        return res.json({
          ok: false,
          reason: "live_data_loading",
          retry_after_ms: 2000,
          ...statePayload(s),
        });
      }
      s.candidates = typeof BrightData.cachedPlaces === "function"
        ? BrightData.cachedPlaces()
        : await BrightData.fetchNearby();
    }
    const situation = `state:${s.profile.current_state} wants:${s.profile.interests.join(",")} ${s.profile.crowd_preference}`;
    const memories = await Moss.recall(id, situation);
    const mossRecall = memories.meta || Moss.health().last_recall || null;
    const scoringProfile = { ...s.profile };
    const appliedMemories = [];
    for (const m of memories) {
      if (m.score !== null && m.score !== undefined && m.score < 0.3) continue; // low-relevance recall: display only
      const patch = patchFromMemory(m, { stableOnly: true });
      if (Object.keys(patch).length) {
        Object.assign(scoringProfile, patch);
        appliedMemories.push({ id: m.id, text: m.text, score: m.score ?? null, applied: patch });
      }
    }
    const { top, allDead, scoreboard } = best(s.candidates, scoringProfile, s.history);
    if (!top) {
      return res.json({
        ok: false,
        reason: s.candidates.length === 0 ? "no_candidates" : allDead ? "all_ruled_out" : "no_candidates",
        scoreboard, memories, appliedMemories, moss_recall: mossRecall, ...statePayload(s),
      });
    }
    s.current = top.place;
    s.history.recommended.push(top.place.place_id);
    const { mins: closeMins } = minsUntilClose(top.place);
    res.json({
      ok: true,
      place: top.place,
      score: top.score,
      closeMins,
      memories,
      appliedMemories,
      moss_recall: mossRecall,
      scoreboard,
      ...statePayload(s),
    });
  }));

  /* ---------------- POST /api/feedback  {place_id?, action?, text?, context?} ----
     action: "accepted" | "rejected" (buttons) — or raw text to be parsed (voice) */
  app.post("/api/feedback", ah(async (req, res) => {
    const b = req.body || {};
    if (b.action !== undefined && !["accepted", "rejected", "noted", "unclear"].includes(b.action)) return badRequest(res, "invalid_action");
    if (b.context !== undefined && !["deciding", "enroute"].includes(b.context)) return badRequest(res, "invalid_context");
    if (b.text !== undefined && !isStr(b.text)) return badRequest(res, "invalid_text");
    if (b.place_id !== undefined && !isStr(b.place_id, 100)) return badRequest(res, "invalid_place_id");
    if (b.text === undefined && b.action === undefined) return badRequest(res, "text_or_action_required");
    const id = uid(req);
    const s = session(id);
    const placeId = b.place_id || (s.current && s.current.place_id);
    let intent = { yes: false, no: false, patch: {}, notes: [], raw: "" };

    if (b.text) {
      intent = parseIntent(b.text, s.profile);
      Object.assign(s.profile, intent.patch);
    }
    // context "enroute": state updates ("I'm tired") adjust prefs WITHOUT rejecting the current place
    const context = b.context || "deciding";
    let action = b.action;
    if (!action) {
      if (intent.yes) action = "accepted";
      else if (intent.no) action = "rejected";
      else if (intent.notes.length) action = context === "enroute" ? "noted" : "rejected";
      else action = "unclear";
    }

    if (action === "accepted" && placeId) {
      s.history.accepted.push(placeId);
      await Moss.remember(id, `accept_${placeId}`, `User accepted ${placeId}`, { type: "feedback" });
    }
    if (action === "rejected" && placeId) {
      s.history.rejected[placeId] = intent.raw || "no";
      await Moss.remember(id, `reject_${placeId}`,
        `User rejected ${placeId}: "${intent.raw || "no reason"}" → ${JSON.stringify(intent.patch)}`,
        { type: "feedback", patch: intent.patch });
    }
    if (intent.notes.length && (action === "noted" || action === "unclear")) {
      await Moss.remember(id, `note_${Date.now()}`, `User said: "${intent.raw}" → ${JSON.stringify(intent.patch)}`,
        { type: "preference", patch: intent.patch });
    }
    res.json({ ok: true, action, intent, ...statePayload(s) });
  }));

  /* ---------------- POST /api/refresh-place  {place_id, simulate_closed?} ---------------- */
  app.post("/api/refresh-place", ah(async (req, res) => {
    const b = req.body || {};
    if (!isStr(b.place_id, 100)) return badRequest(res, "invalid_place_id");
    const s = session(uid(req));
    const fresh = await BrightData.refreshPlace(b.place_id, { simulateClosed: !!b.simulate_closed });
    if (!fresh) return res.status(404).json({ ok: false, error: "place_not_found", ...statePayload(s) });
    s.candidates = s.candidates.map(p => (p.place_id === fresh.place_id ? { ...p, ...fresh } : p));
    const { scoreboard } = best(s.candidates, s.profile, s.history); // re-score with fresh data
    res.json({ ok: true, place: fresh, scoreboard, ...statePayload(s) });
  }));

  /* ---------------- POST /api/end-trip — push memories to the Moss cloud ---------------- */
  app.post("/api/end-trip", ah(async (req, res) => {
    const id = uid(req);
    const pushed = await Moss.push(id);
    res.json({ ok: true, pushed: !!pushed });
  }));

  /* ---------------- GET /api/state (debug / under-the-hood panel) ---------------- */
  app.get("/api/state", (req, res) => {
    const s = session(isStr(req.query.user_id, 64) ? req.query.user_id : "demo_user");
    res.json(statePayload(s));
  });

  /* ---------------- GET /api/health — no secrets, ever ---------------- */
  app.get("/api/health", (req, res) => {
    res.json({
      ok: true,
      server: { status: "up", uptime_s: Math.round(process.uptime()), node: process.version },
      brightdata: BrightData.health(),
      moss: Moss.health(),
    });
  });

  /* ---- unified error handler: degrade gracefully, never crash the demo ---- */
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    console.error("[server] unhandled error:", err && err.message);
    res.status(500).json({ ok: false, error: "internal_error" });
  });

  return app;
}

module.exports = { createApp };

/* ---------------- boot + graceful shutdown (only when run directly) ---------------- */
if (require.main === module) {
  DefaultBrightData.init();
  DefaultMoss.init();
  const app = createApp();
  const PORT = process.env.PORT || 3000;
  const server = app.listen(PORT, () => {
    console.log(`\n  Greedy Trip running → http://localhost:${PORT}`);
    console.log(`  Bright Data mode: ${DefaultBrightData.mode()} · Moss mode: ${DefaultMoss.mode()}\n`);
  });

  let shuttingDown = false;
  async function shutdown(sig) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] ${sig} — pushing Moss sessions and closing clients…`);
    server.close();
    try { await DefaultMoss.close(); } catch (e) { console.warn("[server] moss close:", e.message); }
    try { await app.locals.closeProviders(); } catch (e) { console.warn("[server] nearby close:", e.message); }
    try { await DefaultBrightData.close(); } catch (e) { console.warn("[server] brightdata close:", e.message); }
    process.exit(0);
  }
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}
