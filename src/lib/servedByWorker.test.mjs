import test from "node:test";
import assert from "node:assert/strict";
import { servedByWorker } from "./servedByWorker.js";

const container = (controller = null, state = "") => Object.assign(new EventTarget(), {
  controller,
  getRegistration: async () => (state ? { active: { state } } : undefined),
});
const settledWithin = (promise, ms) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

test("nothing waits where a worker already serves the page; where none can, nothing is loaded ahead", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container({}) }), 20), true);
  assert.equal(await settledWithin(servedByWorker({ container: undefined }), 20), false);
});

test("on a first visit it waits until the worker takes the page over", async () => {
  const worker = container();
  const served = servedByWorker({ container: worker });
  assert.equal(await settledWithin(served, 30), false);
  worker.dispatchEvent(new Event("controllerchange"));
  assert.equal(await settledWithin(served, 30), true);
});

test("a page reloaded past its worker loads nothing ahead, until a worker does take it over", async () => {
  const worker = container(null, "activated");
  const served = servedByWorker({ container: worker });
  assert.equal(await settledWithin(served, 30), false);
  worker.dispatchEvent(new Event("controllerchange"));
  assert.equal(await settledWithin(served, 30), true);
});

test("a worker still starting is waited for, also when the browser refuses a look at it", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container(null, "activating") }), 30), false);
  const refused = Object.assign(container(), { getRegistration: () => Promise.reject(new Error("refused")) });
  assert.equal(await settledWithin(servedByWorker({ container: refused }), 30), false);
});

test("a worker that takes minutes is still waited for, and one that never comes loads nothing", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = container();
  let served = false;
  servedByWorker({ container: worker }).then(() => { served = true; });
  t.mock.timers.tick(10 * 60_000);
  await new Promise(setImmediate);
  assert.equal(served, false);
  worker.dispatchEvent(new Event("controllerchange"));
  await new Promise(setImmediate);
  assert.equal(served, true);
});
