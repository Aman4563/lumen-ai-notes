import test from "node:test";
import assert from "node:assert/strict";
import contentIndex from "../generated/content-index.json" with { type: "json" };
import { mapCaption, partLabel, partName } from "./partNames.js";

const partPages = contentIndex.filter((doc) => doc.partNumber > 0 && doc.isIndex);

test("every Part has a name without its number in front", () => {
  assert.equal(partName("Part 20 — Reinforcement Learning"), "Reinforcement Learning");
  assert.equal(partName(undefined), "");
  for (const page of partPages) {
    const name = partName(page.title);
    assert.ok(name && !/^Part \d/.test(name) && page.title.endsWith(name), page.title);
  }
});

test("a Part's filter shows its number and its name", () => {
  assert.equal(partLabel(20, "Part 20 — Reinforcement Learning"), "20 · Reinforcement Learning");
});

test("the line under the map names the Part that is pointed at, otherwise the next one", () => {
  const parts = partPages.map((page) => ({ partNumber: page.partNumber, partTitle: page.title }));
  assert.equal(mapCaption(parts, { pointed: 20, next: 1 }), "Part 20, Reinforcement Learning");
  assert.equal(mapCaption(parts, { pointed: null, next: 1 }), "Next: Part 1, AI/ML Foundations and Problem Framing");
});

test("the line under the map stays empty when nothing on the map is next", () => {
  const parts = partPages.map((page) => ({ partNumber: page.partNumber, partTitle: page.title }));
  // A learner's own note, a guide, and a learner who has read everything.
  for (const next of [-1, 0, undefined]) assert.equal(mapCaption(parts, { pointed: null, next }), "");
});
