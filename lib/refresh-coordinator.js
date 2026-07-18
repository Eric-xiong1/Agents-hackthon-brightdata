function redact(message) {
  return String(message || "unknown error")
    .replace(/authorization\s*:\s*bearer\s+\S+/gi, "Authorization: Bearer [redacted]")
    .replace(/\bbearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/(api[_ -]?key\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .slice(0, 200);
}

function createRefreshCoordinator({
  collect,
  publish = () => {},
  intervalMs = 60_000,
  now = () => Date.now(),
} = {}) {
  if (typeof collect !== "function") throw new TypeError("collect function is required");
  const states = new Map();
  let closed = false;

  function stateFor(uid) {
    if (!states.has(uid)) {
      states.set(uid, {
        state: "idle",
        inFlight: null,
        lastStartedAt: null,
        lastCompletedAt: null,
        currentPosition: null,
        pendingPosition: null,
        lastError: null,
      });
    }
    return states.get(uid);
  }

  function start(uid, position) {
    const state = stateFor(uid);
    state.state = "refreshing";
    state.currentPosition = structuredClone(position);
    state.pendingPosition = null;
    state.lastStartedAt = now();
    state.lastError = null;

    const progress = result => publish(uid, result, structuredClone(position));
    let resolveWork;
    let rejectWork;
    const work = new Promise((resolve, reject) => {
      resolveWork = resolve;
      rejectWork = reject;
    });
    state.inFlight = work
      .then(result => {
        publish(uid, result, structuredClone(position));
        state.state = "idle";
        state.lastCompletedAt = now();
        return result;
      })
      .catch(error => {
        state.state = "degraded";
        state.lastError = redact(error && error.message);
        state.lastCompletedAt = now();
        return null;
      })
      .finally(() => {
        state.inFlight = null;
      });
    try {
      Promise.resolve(collect(structuredClone(position), uid, progress))
        .then(resolveWork, rejectWork);
    } catch (error) {
      rejectWork(error);
    }
    return { state: "started", last_started_at: state.lastStartedAt };
  }

  function submit(uid, position, { force = false } = {}) {
    if (closed) return { state: "closed" };
    const state = stateFor(uid);
    if (state.inFlight) {
      state.pendingPosition = structuredClone(position);
      return { state: "queued_latest" };
    }
    const elapsed = state.lastStartedAt === null ? Infinity : now() - state.lastStartedAt;
    if (!force && elapsed < intervalMs) {
      state.pendingPosition = structuredClone(position);
      return { state: "throttled", retry_after_ms: Math.max(0, intervalMs - elapsed) };
    }
    return start(uid, position);
  }

  function status(uid) {
    const state = stateFor(uid);
    return {
      state: state.state,
      in_flight: !!state.inFlight,
      last_started_at: state.lastStartedAt,
      last_completed_at: state.lastCompletedAt,
      current_position: state.currentPosition ? structuredClone(state.currentPosition) : null,
      pending_position: state.pendingPosition ? structuredClone(state.pendingPosition) : null,
      last_error: state.lastError,
    };
  }

  async function waitForIdle(uid) {
    const state = stateFor(uid);
    if (state.inFlight) await state.inFlight;
  }

  async function close() {
    closed = true;
    await Promise.all([...states.values()].map(state => state.inFlight).filter(Boolean));
  }

  return { submit, status, waitForIdle, close };
}

module.exports = { createRefreshCoordinator };
