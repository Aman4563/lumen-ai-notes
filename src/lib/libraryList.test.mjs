import test from "node:test";
import assert from "node:assert/strict";
import contentIndex from "../generated/content-index.json" with { type: "json" };
import bodies from "../generated/content-search.json" with { type: "json" };
import { auditsLast, libraryCount, libraryFacets } from "./libraryList.js";
import { partName } from "./partNames.js";
import { searchDocuments } from "./search.js";

const partPages = contentIndex.filter((doc) => doc.partNumber > 0 && doc.isIndex);
const parts = partPages.map((page) => ({ number: page.partNumber, title: page.title }));
const builtins = contentIndex.map((doc) => ({
  ...doc,
  partTitle: partPages.find((page) => page.partNumber === doc.partNumber)?.title || "Curriculum guides",
  searchText: bodies[doc.id] || "",
}));
const own = (id, more = {}) => ({ id: `custom/${id}.md`, title: `My ${id}`, partTitle: "My notes", description: "", searchText: "gradient descent in my own words", source: "custom", partNumber: 24, chapterNumber: 0, ...more });
const count = (documents, more = {}) => libraryCount({ documents, filter: null, parts, searching: false, ...more });

test("the count of the whole library says what is in it", () => {
  assert.equal(count(builtins), "143 documents: 116 chapters, 23 part overviews and 4 guides");
});

test("a learner's own documents are counted apart, also the archived ones", () => {
  assert.equal(count([...builtins, own("one"), own("two", { archived: true })]), "145 documents: 116 chapters, 23 part overviews, 4 guides and 2 of your own");
  assert.equal(count([...builtins, own("one")]), "144 documents: 116 chapters, 23 part overviews, 4 guides and 1 of your own");
});

test("a filter is named beside the number it leaves", () => {
  const inPart = builtins.filter((doc) => doc.partNumber === 1);
  assert.equal(count(inPart, { filter: "1" }), "9 documents in Part 1: AI/ML Foundations and Problem Framing");
  assert.equal(count(inPart.slice(0, 2), { filter: "1", searching: true }), "2 results in Part 1: AI/ML Foundations and Problem Framing");
  assert.equal(count(inPart.slice(0, 1), { filter: "guides", searching: true }), "1 result in the guides");
  assert.equal(count([], { filter: "bookmarks", searching: true }), "0 results in your bookmarks");
  assert.equal(count(inPart.slice(0, 1), { filter: "progress" }), "1 document in your lectures in progress");
  assert.equal(count(inPart, { filter: "recent" }), "9 documents in your recent lectures");
  assert.equal(count([own("one")], { filter: "uploads" }), "1 document in My documents");
});

test("a search of everything says only how much it found, and where it stops", () => {
  assert.equal(count(builtins.slice(0, 1), { searching: true }), "1 result");
  assert.equal(count(builtins.slice(0, 14), { searching: true }), "14 results");
  assert.equal(count(builtins.slice(0, 100), { searching: true }), "Top 100 results");
});

test("the numbers beside a search add up to its count", () => {
  const library = [...builtins, own("one"), own("two"), own("old", { archived: true })];
  for (const query of ["reinforcement learning", "gradient descent", "attention", "overfitting", "calibration", "roadmap", "audit", "kubernetes", "own words", "data leakage"]) {
    const found = searchDocuments(library, query);
    assert.ok(found.length > 0, query);
    assert.equal(libraryFacets(found, parts).reduce((sum, facet) => sum + facet.count, 0), found.length, query);
  }
});

test("each number names its Part; own documents, archived ones too, follow the Parts, and the guides stand last", () => {
  const facets = libraryFacets([builtins.find((doc) => doc.partNumber === 0), own("one"), own("old", { archived: true }), ...builtins.filter((doc) => doc.partNumber === 20), ...builtins.filter((doc) => doc.partNumber === 5).slice(0, 2)], parts);
  assert.deepEqual(facets, [
    { filter: "5", label: "5 · Classical Supervised Learning", count: 2 },
    { filter: "20", label: "20 · Reinforcement Learning", count: 7 },
    { filter: "uploads", label: "My documents", count: 2 },
    { filter: "guides", label: "Guides", count: 1 },
  ]);
});

test("the two audits stand behind everything else, and nothing else moves", () => {
  const library = [...builtins, own("one")];
  const ordered = auditsLast(library).map((doc) => doc.id);
  const audits = ["notes/02-general-engineering-coverage-audit.md", "notes/01-advanced-curriculum-coverage-audit.md"];
  assert.deepEqual(ordered.slice(-2), library.map((doc) => doc.id).filter((id) => audits.includes(id)));
  assert.deepEqual(ordered.slice(0, -2), library.map((doc) => doc.id).filter((id) => !audits.includes(id)));
});

test("a Part searched by its name comes before everything that mentions it", () => {
  for (const page of partPages) {
    assert.equal(searchDocuments(builtins, partName(page.title))[0].id, page.id, page.title);
  }
});

test("only Part pages named by every whole word move up; every other result keeps its place", () => {
  const plain = builtins.map((doc) => ({ ...doc, isIndex: false }));
  const ids = (documents, query) => searchDocuments(documents, query).map((doc) => doc.id);
  for (const query of ["reinforcement learning", "learning", "data", "transformer", "learning -regression", "part:20 learning", "attention", "roadmap"]) {
    const words = query.split(" ").filter((word) => !/^-|:/.test(word));
    const named = (id) => partPages.some((page) => page.id === id && words.every((word) => partName(page.title).toLowerCase().split(/[^a-z0-9-]+/).includes(word)));
    const before = ids(plain, query);
    assert.deepEqual(ids(builtins, query), [...before.filter(named), ...before.filter((id) => !named(id))], query);
  }
});

test("the name of the learner's list is no word of the documents in it", () => {
  const groceries = own("groceries", { partTitle: "My documents", searchText: "milk and bread" });
  const ranking = own("ranking", { partTitle: "My documents", searchText: "how often a word is in the documents" });
  assert.deepEqual(searchDocuments([groceries, ranking], "documents").map((doc) => doc.id), [ranking.id]);
  assert.deepEqual(searchDocuments([groceries, ranking], "milk -documents").map((doc) => doc.id), [groceries.id]);
  assert.equal(searchDocuments([groceries, ranking], "part:documents").length, 2);
});
