import test from "node:test";
import assert from "node:assert/strict";
import contentIndex from "../generated/content-index.json" with { type: "json" };
import { curriculumSummary, hasReviewWork, studyPulse } from "./homeSummary.js";

const lecture = (id, partNumber, minutes = 10, more = {}) => ({ id, partNumber, minutes, isIndex: false, source: "builtin", ...more });
const documents = [
  lecture("guide", 0, 13),
  lecture("one", 1, 2, { isIndex: true }),
  lecture("one-a", 1),
  lecture("one-b", 1, 5),
  lecture("two", 2, 2, { isIndex: true }),
  lecture("two-a", 2, 7),
  lecture("custom:1", -1, 9, { source: "custom" }),
  // A restored backup could carry a Part number; it is still the learner's own.
  lecture("custom:2", 2, 9, { source: "custom" }),
];

test("the curriculum is counted from its chapters, without guides, index pages and own notes", () => {
  assert.deepEqual(curriculumSummary(documents), { parts: 2, chapters: 3, minutes: 22 });
  assert.deepEqual(curriculumSummary([]), { parts: 0, chapters: 0, minutes: 0 });
});

test("the real curriculum adds up to the sum of its Parts", () => {
  const whole = curriculumSummary(contentIndex);
  const numbers = [...new Set(contentIndex.map((doc) => doc.partNumber).filter((number) => number > 0))];
  const each = numbers.map((number) => curriculumSummary(contentIndex.filter((doc) => doc.partNumber === number)));
  assert.equal(whole.parts, numbers.length);
  assert.equal(whole.chapters, each.reduce((sum, part) => sum + part.chapters, 0));
  assert.equal(whole.minutes, each.reduce((sum, part) => sum + part.minutes, 0));
  assert.ok(each.every((part) => part.parts === 1 && part.chapters > 0 && part.minutes > 0));
});

test("a new profile has no pulse", () => {
  const nothing = { completed: 0, percent: 0, notes: 0, bookmarks: 0, any: false };
  assert.deepEqual(studyPulse({ progress: {}, personalNotes: {}, bookmarks: [] }, documents), nothing);
  // Profiles saved by an older version, or damaged ones.
  for (const profile of [{}, { progress: null, personalNotes: null, bookmarks: null }, { bookmarks: "one-a", personalNotes: { "one-a": null } }, undefined]) {
    assert.deepEqual(studyPulse(profile, documents), nothing);
  }
});

test("a started chapter is not a finished one", () => {
  assert.equal(studyPulse({ progress: { "one-a": 0.95 } }, documents).any, false);
  assert.deepEqual(studyPulse({ progress: { "one-a": 0.96 } }, documents), { completed: 1, percent: 33, notes: 0, bookmarks: 0, any: true });
});

test("index pages and guides are not lectures to complete", () => {
  assert.equal(studyPulse({ progress: { one: 1, two: 1, guide: 1 } }, documents).completed, 0);
});

test("a note or a bookmark alone brings the pulse back", () => {
  assert.deepEqual(studyPulse({ personalNotes: { "one-a": "Mean of the squares", "one-b": "  \n" } }, documents), { completed: 0, percent: 0, notes: 1, bookmarks: 0, any: true });
  assert.deepEqual(studyPulse({ bookmarks: ["one-a", "guide"] }, documents), { completed: 0, percent: 0, notes: 0, bookmarks: 2, any: true });
});

test("review work is any card or mistake, archived and corrected ones too", () => {
  for (const profile of [{}, undefined, { reviewItems: [], mistakes: [] }, { reviewItems: null, mistakes: null }]) assert.equal(hasReviewWork(profile), false);
  assert.equal(hasReviewWork({ reviewItems: [{ id: "card" }] }), true);
  assert.equal(hasReviewWork({ reviewItems: [{ id: "card", archived: true }], mistakes: [] }), true);
  assert.equal(hasReviewWork({ mistakes: [{ id: "slip", correctedAt: "2026-12-01T00:00:00.000Z" }] }), true);
});
