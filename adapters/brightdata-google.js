const API_BASE = "https://api.brightdata.com";

function createGoogleMapsDiscovery({
  apiKey,
  datasetId,
  country = "US",
  pollIntervalMs = 5000,
  timeoutMs = 180000,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  if (!apiKey) throw new TypeError("apiKey is required");
  if (typeof fetchImpl !== "function") throw new TypeError("fetch implementation is required");

  async function requestJson(url, options = {}) {
    const response = await fetchImpl(url, {
      ...options,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(`Bright Data request failed (${response.status}): ${detail || response.statusText}`);
    }
    return response.json();
  }

  async function trigger(position, keywords) {
    const url = new URL("/datasets/v3/trigger", API_BASE);
    url.searchParams.set("dataset_id", datasetId);
    url.searchParams.set("format", "json");
    url.searchParams.set("type", "discover_new");
    url.searchParams.set("discover_by", "location");
    const body = keywords.map(keyword => ({
      country,
      lat: position.latitude,
      long: position.longitude,
      zoom_level: 14,
      keyword,
    }));
    const result = await requestJson(url, {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!result || typeof result.snapshot_id !== "string") {
      throw new Error("Bright Data request failed: trigger response missing snapshot_id");
    }
    return result.snapshot_id;
  }

  async function waitUntilReady(snapshotId) {
    const deadline = now() + timeoutMs;
    while (true) {
      const status = await requestJson(`${API_BASE}/datasets/v3/progress/${encodeURIComponent(snapshotId)}`);
      if (status && status.status === "ready") return;
      if (status && status.status === "failed") {
        throw new Error(`Bright Data request failed: snapshot ${snapshotId} failed`);
      }
      if (now() >= deadline) {
        throw new Error(`Bright Data request failed: snapshot ${snapshotId} timed out after ${timeoutMs}ms`);
      }
      await sleep(pollIntervalMs);
    }
  }

  async function download(snapshotId) {
    return requestJson(
      `${API_BASE}/datasets/v3/snapshot/${encodeURIComponent(snapshotId)}?format=json`,
    );
  }

  async function run(position, keywords) {
    const snapshotId = await trigger(position, keywords);
    await waitUntilReady(snapshotId);
    const rows = await download(snapshotId);
    return { snapshotId, rows: Array.isArray(rows) ? rows : [] };
  }

  return { trigger, waitUntilReady, download, run };
}

module.exports = { createGoogleMapsDiscovery };
