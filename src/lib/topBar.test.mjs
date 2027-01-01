import test from "node:test";
import assert from "node:assert/strict";
import { menuLabel, searchKeyHint, shortCount } from "./topBar.js";

test("the search shortcut is written as the learner's own keyboard names it", () => {
  for (const platform of ["MacIntel", "macOS", "iPad"]) assert.equal(searchKeyHint(platform), "⌘ K", platform);
  for (const platform of ["Win32", "Windows", "Linux x86_64", "Android", ""]) assert.equal(searchKeyHint(platform), "Ctrl K", platform);
});

test("the menu button says how many cards wait behind it", () => {
  assert.equal(menuLabel(0), "Open menu");
  assert.equal(menuLabel(1), "Open menu, 1 card due");
  assert.equal(menuLabel(2), "Open menu, 2 cards due");
  assert.equal(menuLabel(1200), "Open menu, 1200 cards due");
});

test("a large count stays small enough for its corner", () => {
  assert.deepEqual([1, 99, 100, 1200].map(shortCount), ["1", "99", "99+", "99+"]);
});
