import assert from "node:assert/strict";
import test from "node:test";

import { passagesToShow, searchFailed } from "./lessonPassages.js";

const BODY = "Reverse-mode differentiation reuses every local derivative once.";
const passage = (id, { documentId = `notes/${id}.md`, title = `Lesson ${id}`, section = `Lesson ${id} › Part`, anchor = `${id}-anchor`, text = BODY } = {}) => ({ id, documentId, title, section, anchor, text, score: 1, matchedTerms: 1 });
const ids = (passages) => passages.map((item) => item.id);

test("a passage loses its leading heading lines and nothing else", () => {
  const text = `\n## 6. Backpropagation\n### Why it works\n\n${BODY}\n\n## A later heading\n\n#hashtag stays`;
  assert.deepEqual(passagesToShow([passage("a", { text })], []), [{
    id: "a",
    documentId: "notes/a.md",
    title: "Lesson a",
    section: "Lesson a › Part",
    anchor: "a-anchor",
    markdown: `${BODY}\n\n## A later heading\n\n#hashtag stays`,
  }]);
});

test("a passage that is only a title is left out", () => {
  const shown = passagesToShow([
    passage("title", { text: "# Part 7 — Deep learning foundations\n" }),
    passage("short", { text: `## Heading\n${"x".repeat(39)}` }),
    passage("enough", { text: `## Heading\n${"x".repeat(40)}` }),
  ], []);
  assert.deepEqual(ids(shown), ["enough"]);
});

test("at most two passages of one lesson are shown", () => {
  const same = { documentId: "notes/same.md" };
  assert.deepEqual(ids(passagesToShow([passage("a", same), passage("b", same), passage("c", same), passage("d")], [])), ["a", "b", "d"]);
  assert.deepEqual(ids(passagesToShow([passage("a", same), passage("b", same), passage("c", same), passage("d")], [], { perLesson: 1 })), ["a", "d"]);
});

test("the passage whose own heading names the topic comes first, then the order given", () => {
  const shown = passagesToShow([
    passage("other", { section: "Backpropagation › History" }),
    passage("half", { section: "Networks › 3. Stochastic methods" }),
    passage("whole", { section: "Networks › 6. Stochastic Gradient-Descent" }),
    passage("later", { section: "Networks › Notes" }),
  ], ["stochastic", "gradient", "descent"]);
  assert.deepEqual(ids(shown), ["whole", "half", "other", "later"]);
});

test("a heading counts only whole words, whatever their case, marks or accents", () => {
  const rank = (section, term) => ids(passagesToShow([passage("first", { section: "Lesson › Else" }), passage("named", { section }), passage("last", { section: "Lesson › Other" })], [term]))[0];
  assert.equal(rank("Lesson › **PCA**: choices", "pca"), "named");
  assert.equal(rank("Lesson › Résumé", "résumé"), "named");
  assert.equal(rank("Lesson › Overfitting", "fit"), "first");
  assert.equal(rank("Overfitting", "overfitting"), "named", "a lesson without sections has its title as heading");
  assert.equal(rank("Lesson › बैकप्रोपेगेशन क्या है", "क्या"), "named");
});

test("the best passages of one lesson are kept, not the first two", () => {
  const same = { documentId: "notes/same.md" };
  const shown = passagesToShow([
    passage("a", { ...same, section: "Lesson › One" }),
    passage("b", { ...same, section: "Lesson › Two" }),
    passage("c", { ...same, section: "Lesson › Dropout" }),
  ], ["dropout"]);
  assert.deepEqual(ids(shown), ["c", "a"]);
});

test("four passages are shown, or as many as there are", () => {
  const many = ["a", "b", "c", "d", "e", "f"].map((id) => passage(id));
  assert.deepEqual(ids(passagesToShow(many, [])), ["a", "b", "c", "d"]);
  assert.deepEqual(ids(passagesToShow(many, [], { limit: 2 })), ["a", "b"]);
  assert.deepEqual(ids(passagesToShow(many.slice(0, 1), ["part"])), ["a"]);
  assert.deepEqual(passagesToShow([], ["part"]), []);
});

test("without search words, or with nothing at all, nothing breaks", () => {
  assert.deepEqual(ids(passagesToShow([passage("a"), passage("b")])), ["a", "b"]);
  assert.deepEqual(passagesToShow(undefined, undefined), []);
  assert.deepEqual(ids(passagesToShow([passage("a", { section: undefined })], ["part"])), ["a"]);
});

test("a search failed only if it found nothing and could not read something", () => {
  const retrieval = (passages, searchIndex, failedDocuments) => ({ passages, trace: { corpus: { searchIndex }, selection: { failedDocuments } } });
  assert.equal(searchFailed(retrieval([], "ready", [])), false, "nothing matches");
  assert.equal(searchFailed(retrieval([], "unavailable", [])), true, "the index is missing");
  assert.equal(searchFailed(retrieval([], "ready", ["notes/a.md"])), true, "a lesson is missing");
  assert.equal(searchFailed(retrieval([], "unavailable", ["notes/a.md"])), true, "both are missing");
  for (const [searchIndex, failed] of [["ready", []], ["unavailable", []], ["ready", ["notes/a.md"]], ["unavailable", ["notes/a.md"]]]) {
    assert.equal(searchFailed(retrieval([passage("a")], searchIndex, failed)), false, "something was found");
  }
  assert.equal(searchFailed({ passages: [] }), false);
});
