import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { lectureLabel, readLabel } from "./lectureLabel.js";

const index = JSON.parse(readFileSync(new URL("../generated/content-index.json", import.meta.url), "utf8"));
const lectures = index.filter(({ partNumber, isIndex }) => partNumber > 0 && !isIndex);

// Lectures whose title carries no chapter number; the file's place in its
// folder is not one.
const NOT_CHAPTERS = {
  "Appendix — AI/ML Foundations Glossary": "Part 1 · Appendix",
  "Track 1 — Recommenders, Search, and Ranking": "Part 10 · Track 1",
  "Track 2 — Time Series and Forecasting": "Part 10 · Track 2",
  "Track 3 — Fraud, Abuse, and Rare Events": "Part 10 · Track 3",
  "Track 4 — Causal ML and Uplift": "Part 10 · Track 4",
  "Track 5 — Reinforcement Learning and Bandits": "Part 10 · Track 5",
  "Track 6 — Graph Machine Learning": "Part 10 · Track 6",
  "Part 10 — Specialization Interview Workbook and Capstones": "Part 10",
  "Case Studies, Question Bank, and Final Capstone": "Part 12",
};

test("every lecture is labelled with the number its own title gives it", () => {
  assert.equal(lectures.length, 116);
  const wrong = lectures.flatMap((doc) => {
    const expected = NOT_CHAPTERS[doc.title] ?? `Part ${doc.partNumber} · ${doc.title.split(" — ")[0]}`;
    const label = lectureLabel(doc);
    return label === expected ? [] : [`${doc.id}: “${label}”, not “${expected}”`];
  });
  assert.deepEqual(wrong, []);
});

test("the labels hold 107 chapters, 6 tracks, one appendix and two bare Parts", () => {
  const kinds = lectures.map((doc) => lectureLabel(doc).replace(/\d+/g, "N"));
  const count = (kind) => kinds.filter((value) => value === kind).length;
  assert.deepEqual(
    ["Part N · Chapter N", "Part N · Track N", "Part N · Appendix", "Part N"].map(count),
    [107, 6, 1, 2],
  );
});

test("a Part's own page, a guide and a learner's note claim no chapter", () => {
  for (const doc of index.filter(({ partNumber, isIndex }) => partNumber > 0 && isIndex)) {
    assert.equal(lectureLabel(doc), `Part ${doc.partNumber}`, doc.id);
  }
  assert.equal(lectureLabel({ partNumber: 0, partTitle: "Curriculum guides", title: "Chapter 3 — a guide" }), "Curriculum guides");
  assert.equal(lectureLabel({ partNumber: -1, partTitle: "My documents", title: "Chapter 3 — my own" }), "My documents");
});

test("a title that only sounds like one has no number to show", () => {
  for (const title of ["Chapters worth reading twice", "Tracking 3 experiments", "Appendixes", "After Chapter 3", ""]) {
    assert.equal(lectureLabel({ partNumber: 4, partTitle: "Part 4", chapterNumber: 9, title }), "Part 4", title);
  }
});

test("how much of a lecture is read: nothing at the start, whole per cents, and Done near the end", () => {
  const labels = [0, 0.004, 0.005, 0.45, 0.954, 0.9599, 0.96, 1].map(readLabel);
  assert.deepEqual(labels, ["", "", "1% read", "45% read", "95% read", "96% read", "Done", "Done"]);
  assert.equal(readLabel(undefined), "");
});
