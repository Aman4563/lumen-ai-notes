import test from "node:test";
import assert from "node:assert/strict";
import { radioTarget } from "./radioKeys.js";

const walk = (from, keys, count) => keys.reduce((at, key) => radioTarget(key, at, count), from);

test("the arrows go through the options and round at the ends", () => {
  assert.equal(walk(0, ["ArrowRight", "ArrowDown"], 4), 2);
  assert.equal(walk(2, ["ArrowLeft", "ArrowUp"], 4), 0);
  assert.equal(radioTarget("ArrowRight", 3, 4), 0);
  assert.equal(radioTarget("ArrowLeft", 0, 4), 3);
});

test("Home and End lead to the first and the last option", () => {
  assert.equal(radioTarget("Home", 2, 4), 0);
  assert.equal(radioTarget("End", 1, 4), 3);
});

test("any other key leads nowhere", () => {
  for (const key of ["Tab", "Enter", " ", "a"]) assert.equal(radioTarget(key, 1, 4), -1, key);
});
