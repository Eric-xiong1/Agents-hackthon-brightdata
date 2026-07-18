/* Profile patch whitelist — the only door through which Moss memories may
   touch the scoring profile. Free text can never set arbitrary fields; every
   candidate patch is filtered by field name AND value type/range here.

   Stable (long-term) prefs survive across trips; transient state (tired,
   hungry) is deliberately NOT restorable from memory. */

const STABLE_FIELDS = new Set([
  "interests",
  "max_walk_minutes",
  "budget_level",
  "crowd_preference",
  "touristy_preference",
]);
const TRANSIENT_FIELDS = new Set(["current_state"]);

const INTERESTS = new Set(["art", "food", "tech", "hidden_gem", "landmark"]);
const BUDGETS = new Set(["low", "medium", "high"]);
const CROWDS = new Set(["quiet", "any", "lively"]);
const TOURISTY = new Set(["neutral", "avoid", "strongly_avoid"]);
const STATES = new Set(["exploring", "tired", "hungry"]);

function sanitizeField(key, value) {
  switch (key) {
    case "interests": {
      if (!Array.isArray(value)) return undefined;
      const v = value.filter(i => INTERESTS.has(i));
      return v.length ? v : undefined;
    }
    case "max_walk_minutes": {
      const n = Number(value);
      if (!Number.isFinite(n)) return undefined;
      return Math.min(120, Math.max(1, Math.round(n)));
    }
    case "budget_level":
      return BUDGETS.has(value) ? value : undefined;
    case "crowd_preference":
      return CROWDS.has(value) ? value : undefined;
    case "touristy_preference":
      return TOURISTY.has(value) ? value : undefined;
    case "current_state":
      return STATES.has(value) ? value : undefined;
    default:
      return undefined; // unknown field: never let it through
  }
}

/* Filter an arbitrary object down to a safe profile patch.
   opts.stableOnly (default true) drops transient state — use it when
   restoring memories so "tired" never becomes a permanent trait. */
function sanitizePatch(patch, { stableOnly = true } = {}) {
  const out = {};
  if (!patch || typeof patch !== "object") return out;
  for (const [k, v] of Object.entries(patch)) {
    if (!STABLE_FIELDS.has(k) && !(TRANSIENT_FIELDS.has(k) && !stableOnly)) continue;
    const clean = sanitizeField(k, v);
    if (clean !== undefined) out[k] = clean;
  }
  return out;
}

/* Extract a safe patch from one Moss document (metadata.profile_patch or
   payload JSON string). Returns {} when there's nothing trustworthy. */
function patchFromMemory(doc, opts = {}) {
  if (!doc) return {};
  let rawPatch = null;
  const payload = doc.payload || (doc.metadata && doc.metadata.profile_patch_json);
  if (typeof payload === "string") {
    try { rawPatch = JSON.parse(payload); } catch { rawPatch = null; }
  } else if (payload && typeof payload === "object") {
    rawPatch = payload;
  }
  return sanitizePatch(rawPatch, opts);
}

module.exports = { sanitizePatch, patchFromMemory, STABLE_FIELDS };
