import assert from "node:assert/strict";
import test from "node:test";

import { passagesToShow, reloadCost, searchFailed, searchProblem } from "./lessonPassages.js";
import { WarmToolUnavailableError } from "./warmTools.js";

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

test("a passage that begins with indented code keeps the first line's spaces", () => {
  const code = "    for step in range(10):\n        optimizer.step()\n        scheduler.step()";
  for (const text of [`## 5. Loop\n\n${code}\n`, `\n\n${code}\n\n`]) assert.equal(passagesToShow([{ id: "a", documentId: "a", title: "T", section: "T › 5. Loop", anchor: "x", text }])[0].markdown, code);
});

test("what could not be loaded needs a reload, in words that fit the connection", () => {
  const noIndex = { passages: [], trace: { corpus: { searchIndex: "unavailable" } } };
  const noLesson = { passages: [], trace: { corpus: { searchIndex: "ready" }, selection: { failedDocuments: ["notes/a.md"] } } };
  const noTool = { error: new WarmToolUnavailableError(new TypeError("Importing a module script failed.")) };
  const oldTool = { error: new WarmToolUnavailableError(new TypeError("Importing a module script failed."), { stale: true }) };
  for (const outcome of [noIndex, noLesson, noTool, oldTool]) {
    assert.deepEqual(searchProblem({ ...outcome, online: true }), { message: "Your lessons couldn't be loaded. Reload to try again.", reload: true });
    assert.deepEqual(searchProblem({ ...outcome, online: false }), { message: "Your lessons aren't all saved on this device yet. Reconnect, then reload.", reload: true });
  }
});

test("a reload says what it ends: a download, a conversation, both or nothing", () => {
  assert.equal(reloadCost({ downloading: false, conversation: false }), "");
  assert.equal(reloadCost({ downloading: false, conversation: true }), "Reloading clears this conversation.");
  assert.equal(reloadCost({ downloading: true, conversation: false }), "Reloading stops the download.");
  assert.equal(reloadCost({ downloading: true, conversation: true }), "Reloading stops the download and clears this conversation.");
});

test("a reload says before the press that it drops what was typed since the search", () => {
  const drops = "The box has no room for both questions: a reload keeps the one you searched for, not the one in it now.";
  assert.equal(reloadCost({ dropsText: true }), drops);
  assert.equal(reloadCost({ conversation: true, dropsText: true }), `Reloading clears this conversation. ${drops}`);
});

test("any other failure can be tried again as it is, and no match is no failure", () => {
  assert.deepEqual(searchProblem({ error: new TypeError("Cannot read properties of undefined (reading 'raw')"), online: true }), { message: "The search stopped because of a problem in Lumen. Try again.", reload: false });
  assert.equal(searchProblem({ passages: [], trace: { corpus: { searchIndex: "ready" }, selection: { failedDocuments: [] } }, online: false }), null);
  assert.equal(searchProblem({ passages: [passage("a")], trace: { corpus: { searchIndex: "unavailable" } }, online: true }), null, "passages were found all the same");
});
