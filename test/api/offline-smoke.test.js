const { after, before, test } = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");

const BrightData = require("../../adapters/brightdata");
const Moss = require("../../adapters/moss");
const { createApp } = require("../../server");

let app;

before(() => {
  BrightData.init({ env: {} });
  Moss.init({ env: {} });
  app = createApp();
});

after(async () => {
  await Moss.close();
  await BrightData.close();
});

test("the complete demo flow works without any third-party credentials", async () => {
  const user_id = "offline-smoke";
  const start = await request(app).post("/api/start-trip").send({ user_id, reset_memory: true });
  assert.equal(start.status, 200);
  assert.equal(start.body.modes.brightdata, "cached");
  assert.equal(start.body.modes.moss, "in-memory");
  assert.ok(start.body.candidates > 0);

  const answers = [
    "Art and hidden places, nothing too touristy",
    "I can walk a lot",
    "Quiet",
  ];
  for (const [qIndex, text] of answers.entries()) {
    const interview = await request(app).post("/api/interview").send({ user_id, qIndex, text });
    assert.equal(interview.status, 200);
  }

  const first = await request(app).post("/api/recommend").send({ user_id });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.ok(first.body.place.place_id);

  const rejected = await request(app).post("/api/feedback").send({
    user_id,
    place_id: first.body.place.place_id,
    text: "No, that sounds too touristy",
    context: "deciding",
  });
  assert.equal(rejected.status, 200);
  assert.equal(rejected.body.action, "rejected");

  const second = await request(app).post("/api/recommend").send({ user_id });
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, true);
  assert.notEqual(second.body.place.place_id, first.body.place.place_id);

  const closed = await request(app).post("/api/refresh-place").send({
    user_id,
    place_id: second.body.place.place_id,
    simulate_closed: true,
  });
  assert.equal(closed.status, 200);
  assert.equal(closed.body.place.open_now, false);

  const third = await request(app).post("/api/recommend").send({ user_id });
  assert.equal(third.status, 200);
  assert.equal(third.body.ok, true);
  assert.notEqual(third.body.place.place_id, second.body.place.place_id);
});
