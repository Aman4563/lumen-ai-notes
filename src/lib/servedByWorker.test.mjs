import test from "node:test";
import assert from "node:assert/strict";
import { servedByWorker } from "./servedByWorker.js";

const container = (controller = null, state = "") => Object.assign(new EventTarget(), {
  controller,
  getRegistration: async () => (state ? { active: { state } } : undefined),
});
const settledWithin = (promise, ms) => Promise.race([promise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), ms))]);

test("nothing waits where a worker already serves the page, or none can", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container({}), limit: 5_000 }), 20), true);
  assert.equal(await settledWithin(servedByWorker({ container: undefined, limit: 5_000 }), 20), true);
});

test("on a first visit it waits until the worker takes the page over", async () => {
  const worker = container();
  const served = servedByWorker({ container: worker, limit: 5_000 });
  assert.equal(await settledWithin(served, 30), false);
  worker.dispatchEvent(new Event("controllerchange"));
  assert.equal(await settledWithin(served, 30), true);
});

test("a page reloaded past its worker does not wait: that worker will not take it over", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container(null, "activated"), limit: 5_000 }), 30), true);
});

test("a worker still starting is waited for, and a refused look at it holds nothing up", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container(null, "activating"), limit: 300 }), 30), false);
  const refused = Object.assign(container(), { getRegistration: () => Promise.reject(new Error("refused")) });
  assert.equal(await settledWithin(servedByWorker({ container: refused, limit: 5_000 }), 30), true);
});

test("a worker that never comes holds nothing up for good", async () => {
  assert.equal(await settledWithin(servedByWorker({ container: container(), limit: 10 }), 200), true);
});
