import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { marked } from "marked";

import {
  LIBRARY_RETRIEVAL_LIMITS,
  retrieveLibrary,
  tokenizeLibraryQuery,
} from "./libraryRetrieval.js";
import { passagesToShow } from "./lessonPassages.js";

const contentIndexUrl = new URL("../generated/content-index.json", import.meta.url);
const contentSearchUrl = new URL("../generated/content-search.json", import.meta.url);
const rootUrl = new URL("../../", import.meta.url);

const loadGeneratedCorpus = async () => {
  const [documents, searchIndex] = await Promise.all([
    readFile(contentIndexUrl, "utf8").then(JSON.parse),
    readFile(contentSearchUrl, "utf8").then(JSON.parse),
  ]);
  return { documents, searchIndex };
};

const loadNote = (id) => readFile(new URL(id, rootUrl), "utf8");
const utf8Bytes = (value) => new TextEncoder().encode(value).byteLength;

test("query tokenization removes conversational noise but preserves technical terms", () => {
  assert.deepEqual(tokenizeLibraryQuery("How does PPO clipping work?").terms, ["ppo", "clipping"]);
  assert.deepEqual(tokenizeLibraryQuery('Compare "policy gradient" with C++ and C#').terms, ["policy", "gradient", "compare", "c++", "c#"]);
  assert.deepEqual(tokenizeLibraryQuery("Why does θ change?").terms, ["θ", "change"]);
});

test("all built-in documents are searched while only bounded candidates are loaded", async () => {
  const { documents, searchIndex } = await loadGeneratedCorpus();
  assert.equal(documents.length, 143, "the checked-in curriculum size changed; review retrieval scale and this expectation");
  assert.equal(Object.keys(searchIndex).length, documents.length);
  let loadCount = 0;
  const startedAt = performance.now();
  const result = await retrieveLibrary("How does the PPO clipped surrogate objective limit policy updates?", {
    documents,
    searchIndex,
    loadSource: async (id) => {
      loadCount += 1;
      return loadNote(id);
    },
  });
  const duration = performance.now() - startedAt;

  assert.equal(result.trace.corpus.documentsScanned, 143);
  assert.equal(result.trace.corpus.builtInDocuments, 143);
  assert.ok(loadCount > 0 && loadCount <= LIBRARY_RETRIEVAL_LIMITS.candidateDocuments);
  assert.equal(result.trace.selection.loadedDocuments, loadCount);
  assert.match(result.passages[0].documentId, /policy-gradients-actor-critic-ppo/);
  assert.match(result.passages[0].anchor, /ppo-clipped-surrogate/);
  assert.equal(result.trace.confidence.level, "high");
  assert.equal(result.trace.webFallback.recommended, false);
  assert.ok(duration < 1_500, `full 143-document retrieval took ${duration.toFixed(1)} ms`);

  const repeated = await retrieveLibrary("How does the PPO clipped surrogate objective limit policy updates?", {
    documents,
    searchIndex: new Map(Object.entries(searchIndex)),
    loadSource: loadNote,
  });
  assert.deepEqual(
    repeated.passages.map(({ id, documentId, anchor }) => ({ id, documentId, anchor })),
    result.passages.map(({ id, documentId, anchor }) => ({ id, documentId, anchor })),
    "provenance identifiers and anchors must be stable across retrievals",
  );
});

test("lazy built-in raw placeholders load the selected Markdown instead of becoming empty sources", async () => {
  const { documents, searchIndex } = await loadGeneratedCorpus();
  const lazyDocuments = documents.map((document) => ({ ...document, raw: "" }));
  let loadCount = 0;
  const result = await retrieveLibrary("Double DQN overestimation bias", {
    documents: lazyDocuments,
    searchIndex,
    loadSource: async (id) => {
      loadCount += 1;
      return loadNote(id);
    },
    maxPassages: 4,
    maxBytes: 8_000,
  });

  assert.ok(loadCount > 0 && loadCount <= LIBRARY_RETRIEVAL_LIMITS.candidateDocuments);
  assert.ok(result.passages.length > 0);
  assert.match(result.passages[0].documentId, /value-learning-and-dqn/);
  assert.match(result.passages[0].text, /Double DQN|overestimation/i);
});

test("worst-case custom-library scale remains local, fast, and bounded", async () => {
  const { documents: builtIns, searchIndex } = await loadGeneratedCorpus();
  const customDocuments = Array.from({ length: 500 }, (_, index) => ({
    id: `custom/scale-${index}.md`,
    title: `Personal systems note ${index}`,
    source: "custom",
    partTitle: "My uploads",
    tags: ["private", `topic-${index}`],
    raw: `# Personal systems note ${index}\n\nA private observation about service ownership and reliability. ${index === 417 ? "Quasarvector rendezvous preserves the amber checkpoint invariant." : "Routine study material."}`,
    updatedAt: "2026-08-31T00:00:00.000Z",
  }));
  const startedAt = performance.now();
  let builtInLoads = 0;
  const result = await retrieveLibrary("quasarvector rendezvous amber checkpoint invariant", {
    documents: [...builtIns, ...customDocuments],
    searchIndex,
    loadSource: async (id) => {
      builtInLoads += 1;
      return loadNote(id);
    },
    maxBytes: 8_000,
  });
  const duration = performance.now() - startedAt;

  assert.equal(result.trace.corpus.documentsScanned, 643);
  assert.equal(result.trace.corpus.customDocuments, 500);
  assert.equal(result.passages[0].documentId, "custom/scale-417.md");
  assert.ok(builtInLoads <= 10, "retrieval should load only its bounded candidate set, never the full built-in library");
  assert.ok(result.trace.budget.returnedBytes <= 8_000);
  assert.ok(duration < 1_500, `643-document retrieval took ${duration.toFixed(1)} ms`);
});

test("saved personal notes participate in retrieval with explicit provenance", async () => {
  const documents = [{
    id: "notes/example.md",
    title: "Example lecture",
    description: "A general lecture",
    source: "builtin",
  }];
  const result = await retrieveLibrary("lilac tensor ownership incident", {
    documents,
    searchIndex: { "notes/example.md": "general lecture content" },
    personalNotes: { "notes/example.md": "Lilac tensor ownership caused the incident during handoff." },
    loadSource: async () => "# Example lecture\n\n## Ordinary section\n\nNo incident details here.",
  });

  assert.equal(result.trace.corpus.personalNotes, 1);
  assert.equal(result.passages[0].sourceType, "personal-note");
  assert.equal(result.passages[0].anchor, "personal-note");
  assert.match(result.passages[0].text, /Lilac tensor ownership/);
});

test("an edited built-in copy is authoritative over the generated index", async () => {
  const documents = [{ id: "notes/edit.md", title: "Mutable lecture", source: "builtin" }];
  let loads = 0;
  const removed = await retrieveLibrary("obsolete zebra fact", {
    documents,
    searchIndex: { "notes/edit.md": "obsolete zebra fact" },
    edits: { "notes/edit.md": "# Mutable lecture\n\nThe previous claim was removed." },
    loadSource: async () => { loads += 1; return "must not load"; },
  });
  assert.equal(removed.passages.length, 0);
  assert.equal(loads, 0);

  const replacement = await retrieveLibrary("replacement cyan fact", {
    documents,
    searchIndex: { "notes/edit.md": "obsolete zebra fact" },
    edits: { "notes/edit.md": "# Mutable lecture\n\n## Corrected evidence\n\nThe replacement cyan fact is authoritative." },
    loadSource: async () => { throw new Error("must not load"); },
  });
  assert.equal(replacement.passages[0].documentId, "notes/edit.md");
  assert.match(replacement.passages[0].text, /replacement cyan fact/);
});

test("passages are diversified and exact UTF-8 byte budgets are enforced", async () => {
  const repeated = (label) => `# ${label}\n\n## Shared concept\n\n${"distributed systems consistency tradeoff 🧠 ".repeat(120)}`;
  const documents = ["alpha", "beta", "gamma"].map((id) => ({
    id: `custom/${id}.md`, title: `${id} source`, source: "custom", raw: repeated(id),
  }));
  const result = await retrieveLibrary("distributed systems consistency tradeoff", {
    documents,
    searchIndex: {},
    maxDocuments: 3,
    maxPassages: 6,
    maxPassagesPerDocument: 2,
    maxBytes: 1_600,
    maxPassageBytes: 420,
  });

  assert.ok(new Set(result.passages.map((passage) => passage.documentId)).size >= 2);
  assert.ok(result.passages.every((passage) => utf8Bytes(passage.text) <= 420));
  assert.ok(result.passages.reduce((sum, passage) => sum + utf8Bytes(passage.text), 0) <= 1_600);
  assert.ok(result.trace.budget.returnedBytes <= result.trace.budget.maximumBytes);
  assert.equal(result.trace.budget.truncated, true);
});

test("retrieval trace distinguishes sufficient evidence from web fallback", async () => {
  const document = {
    id: "custom/facts.md",
    title: "Stable local facts",
    source: "custom",
    raw: "# Stable local facts\n\n## Gradient accumulation\n\nGradient accumulation approximates a larger batch while preserving a bounded activation footprint.",
  };
  const grounded = await retrieveLibrary("gradient accumulation activation footprint", { documents: [document], searchIndex: {} });
  assert.equal(grounded.trace.webFallback.code, "library_match_sufficient");
  assert.equal(grounded.trace.webFallback.recommended, false);

  const absent = await retrieveLibrary("orbital horticulture on Europa", { documents: [document], searchIndex: {} });
  assert.equal(absent.trace.webFallback.code, "no_library_match");
  assert.equal(absent.trace.webFallback.recommended, true);

  const current = await retrieveLibrary("latest gradient accumulation library release", { documents: [document], searchIndex: {} });
  assert.equal(current.trace.webFallback.code, "time_sensitive_question");
  assert.equal(current.trace.webFallback.recommended, true);
});

test("a request about the open lesson reserves that lesson's passages", async () => {
  const { documents, searchIndex } = await loadGeneratedCorpus();
  const lessonId = "notes/part-05-supervised-learning/01-linear-regression.md";
  const query = "Explain the key ideas in this lesson with a short example and one common mistake.";
  const loadSource = (id) => loadNote(id);
  const unreserved = await retrieveLibrary(query, { documents, searchIndex, loadSource, maxPassages: 8, selectedDocumentId: lessonId });
  // The generic wording alone never finds the open lesson; this is the
  // reported Library-first failure that the reservation exists for.
  assert.equal(unreserved.passages.some((passage) => passage.documentId === lessonId), false);

  const reserved = await retrieveLibrary(query, {
    documents, searchIndex, loadSource, maxPassages: 8, selectedDocumentId: lessonId,
    reservedDocumentId: lessonId, reservedPassages: 4,
  });
  const lessonPassages = reserved.passages.filter((passage) => passage.documentId === lessonId);
  assert.equal(lessonPassages.length, 4);
  assert.deepEqual(reserved.passages.slice(0, 4).map((passage) => passage.documentId), Array(4).fill(lessonId), "reserved passages must lead the evidence list");
  assert.ok(lessonPassages.every((passage) => passage.reserved === true));
  assert.equal(new Set(lessonPassages.map((passage) => passage.section)).size, 4, "reserved passages should span distinct sections");
  assert.deepEqual([...lessonPassages].sort((left, right) => left.startLine - right.startLine).map((passage) => passage.id), lessonPassages.map((passage) => passage.id), "reserved passages keep reading order");
  assert.equal(reserved.trace.selection.reservedDocumentId, lessonId);
  assert.equal(reserved.trace.selection.reservedPassages, 4);
  assert.equal(reserved.trace.webFallback.recommended, false, "a question about the attached open lesson does not need current-web evidence");
  assert.equal(reserved.trace.webFallback.code, "open_lesson_reserved");
  assert.ok(lessonPassages.every((passage) => passage.text.replace(/^#+\s.*$/gmu, "").trim().length >= 40), "a bare heading line is not reserved as evidence");
  assert.ok(reserved.passages.length <= 8);
  assert.ok(reserved.passages.every((passage) => !("matched" in passage) && !("ordinal" in passage)));
});

test("reserved passages respect the byte budget and do not weaken an unrelated match", async () => {
  const { documents, searchIndex } = await loadGeneratedCorpus();
  const lessonId = "notes/part-05-supervised-learning/01-linear-regression.md";
  const loadSource = (id) => loadNote(id);
  const bounded = await retrieveLibrary("Explain this lesson", {
    documents, searchIndex, loadSource, reservedDocumentId: lessonId, reservedPassages: 4, maxBytes: 2_000, maxPassageBytes: 600,
  });
  assert.ok(bounded.passages.length >= 1 && bounded.passages[0].documentId === lessonId);
  assert.ok(bounded.passages.reduce((sum, passage) => sum + utf8Bytes(passage.text), 0) <= 2_000);

  const focused = await retrieveLibrary("How does the PPO clipped surrogate objective limit policy updates?", {
    documents, searchIndex, loadSource, reservedDocumentId: lessonId, reservedPassages: 2,
  });
  assert.ok(focused.passages.some((passage) => /policy-gradients-actor-critic-ppo/.test(passage.documentId)));
  assert.equal(focused.trace.confidence.level, "high", "open-lesson passages must not lower confidence in a strong unrelated match");
  assert.equal(focused.trace.webFallback.recommended, false);

  const missing = await retrieveLibrary("Explain this lesson", { documents, searchIndex, loadSource, reservedDocumentId: "notes/missing.md", reservedPassages: 4 });
  assert.equal(missing.trace.selection.reservedPassages, 0);
});

test("an aborted retrieval stops before loading source documents", async () => {
  const controller = new AbortController();
  controller.abort(new DOMException("cancelled", "AbortError"));
  await assert.rejects(
    retrieveLibrary("bounded cancellation", {
      documents: [{ id: "custom/abort.md", title: "Abort", source: "custom", raw: "bounded cancellation" }],
      searchIndex: {},
      signal: controller.signal,
    }),
    (error) => error?.name === "AbortError",
  );
});

test("code in a passage keeps its lines where the lesson has them", async () => {
  const { documents, searchIndex } = await loadGeneratedCorpus();
  const id = "notes/part-07-deep-learning/05-pytorch-and-systems.md";
  const lesson = await loadNote(id);
  const { passages } = await retrieveLibrary("PyTorch module design forward training loop", {
    documents: documents.filter((document) => document.id === id),
    searchIndex,
    loadSource: async () => lesson,
    maxPassages: 8,
    maxPassagesPerDocument: 8,
  });
  const text = passages.map((passage) => passage.text).join("\n");
  for (const line of ["    def forward(self, x: torch.Tensor) -> torch.Tensor:", "        with torch.autocast(device_type=device.type, enabled=scaler is not None):", "    return total_loss / seen"]) {
    assert.ok(lesson.includes(`\n${line}\n`), `the lesson changed: ${line}`);
    assert.ok(`\n${text}\n`.includes(`\n${line}\n`), `moved to the left: ${line}`);
  }
});

// The passages of one note of the learner's own, at most three, in reading
// order: by where the note has their first line about zeta.
const passagesOf = async (raw, query) => {
  const { passages } = await retrieveLibrary(query, { documents: [{ id: "custom/note", title: "Zeta", source: "custom", raw }], maxPassages: 3, maxPassagesPerDocument: 3 });
  const place = (text) => raw.indexOf(text.split("\n").find((line) => line.includes("zeta")).trim());
  return passages.map((passage) => passage.text).sort((left, right) => place(left) - place(right));
};

test("a long block of code is cut between its lines, and each piece keeps its first line's indentation", async () => {
  const code = Array.from({ length: 70 }, (_, index) => `${"    ".repeat(1 + (index % 3))}for (zeta_${index} = 0; alpha < ${index}; beta += ${index}) compute(alpha);`);
  const passages = await passagesOf(`\`\`\`js\n    first = indented\n\n${code.join("\n")}\n\`\`\``, "zeta compute alpha beta first");
  assert.ok(passages.length > 1, "the block was not cut");
  const shown = passages.map((text) => {
    assert.match(text, /^```js\n[^]*\n```$/, "a piece is not a code block of its own");
    return text.slice(6, -4);
  }).join("\n").split("\n").filter(Boolean);
  assert.deepEqual(shown, ["    first = indented", ...code]);
});

test("a code block longer than a passage is closed at the cut and opened again with its language", async () => {
  const blocks = Array.from({ length: 24 }, (_, index) => [`# Vectorized step ${index}`, `def zeta_${index}(alpha):`, `    beta = alpha * ${index}  # ${"wide ".repeat(18)}`, "    return beta"].join("\n"));
  const code = blocks.join("\n\n");
  assert.ok(code.length > 4_000, `the block has only ${code.length} characters`);
  for (const [open, close] of [["```python", "```"], ["~~~ python", "~~~"], ["````python", "````"]]) {
    const passages = await passagesOf(`# Notes\n\n## Zeta\n\nBefore the code.\n\n${open}\n${code}\n${close}\n\nAfter the code, zeta ends.`, "zeta alpha beta vectorized");
    assert.equal(passages.length, 3);
    assert.equal(passages[0].split("\n").at(-1), close, "the first passage leaves its code block open");
    for (const text of passages.slice(1)) assert.ok(text.startsWith(`${open}\n# Vectorized step`), `begins with ${JSON.stringify(text.slice(0, 40))}`);
    for (const text of passages) assert.equal(text.split("\n").filter((line) => line === open || line === close).length % 2, 0, "a code block is open or closed twice");
    assert.ok(passages.at(-1).endsWith(`${close}\n\nAfter the code, zeta ends.`), "the text after the code became code");
    const inside = passages.join("\n\n").split("\n").filter((line) => ![open, close].includes(line)).join("\n");
    assert.ok(inside.includes(code), "a line of the code changed or is missing");
    // What the learner is shown keeps the first line too: it is a comment, no heading.
    const shown = passagesToShow(passages.map((text, index) => ({ id: String(index), documentId: String(index), text })), [], { limit: 9 });
    assert.deepEqual(shown.slice(1).map(({ markdown }) => markdown), passages.slice(1));
  }
});

test("a code block inside a list stays one when it is cut or begins a passage", async () => {
  const code = Array.from({ length: 60 }, (_, index) => `    zeta_${index} = compute(alpha=${index}, beta=${index})${index % 5 === 4 ? "\n" : ""}`).join("\n");
  const passages = await passagesOf(`1. Do this:\n\n    \`\`\`python\n${code}\n        deeper = zeta\n    \`\`\`\n\n    Then go on with zeta.`, "zeta compute alpha beta");
  assert.ok(passages.length >= 2);
  assert.match(passages[0], /^1\. Do this:\n\n {4}```python\n {4}zeta_0 [^]*\n {4}```$/);
  // As it stands in the item, whose text begins one column before the code.
  assert.match(passages[1], /^ ```python\n zeta_\d+ [^]*\n {5}deeper = zeta\n ```\n\n Then go on with zeta\.$/);
  const [block, after] = marked.lexer(passages[1]).filter(({ type }) => type !== "space");
  assert.match(block.text, /^zeta_\d+ [^]*\n {4}deeper = zeta$/);
  assert.deepEqual([block.type, after.type, after.text.trim()], ["code", "paragraph", "Then go on with zeta."]);
});

// The passages of a note with the words of `queries`, and what the page would
// draw of them: the code of their blocks, and their text.
const drawnPassages = async (raw, queries) => {
  const passages = new Map();
  for (const query of queries) {
    const found = await retrieveLibrary(query, { documents: [{ id: "custom/note", title: "Zeta", source: "custom", raw }], maxPassages: 3, maxPassagesPerDocument: 3 });
    for (const passage of found.passages) {
      const code = [];
      const prose = [];
      marked.walkTokens(marked.lexer(passage.text), (token) => {
        if (token.type === "code") code.push(token.text);
        else if (["heading", "paragraph", "text"].includes(token.type)) prose.push(token.text);
      });
      passages.set(passage.text, { text: passage.text, section: passage.section, code: code.join("\n"), prose: prose.join("\n") });
    }
  }
  return [...passages.values()];
};
const proseLines = Array.from({ length: 12 }, (_, index) => `Sentence ${index} is ordinary text about gamma and delta, and ${"no more than that ".repeat(8)}.`);
const proseDrawnAsText = (passages, section) => {
  for (const line of proseLines) {
    const holders = passages.filter((passage) => passage.text.includes(line));
    assert.ok(holders.length, `not found: ${line.slice(0, 11)}`);
    for (const { code, prose, section: under } of holders) {
      assert.ok(prose.includes(line) && !code.includes("Sentence"), `${line.slice(0, 11)} is drawn as code`);
      assert.equal(under, section, `${line.slice(0, 11)} is under the wrong heading`);
    }
  }
};

test("a code block that opens on the line of a list marker ends where the note ends it", async () => {
  const spaces = (marker) => " ".repeat(marker.length);
  for (const marker of ["- ", "* ", "1. ", "10) ", "- 1. ", "  - "]) for (const fence of ["```", "~~~", "````"]) for (const [indent, end] of [[spaces(marker), fence], [spaces(marker), ""], ...(marker === "- " ? [["\t", fence]] : [])]) {
    const note = `# Setup\n\n${marker}${fence}bash\n${indent}npm install zeta\n${indent}${end}\n\n## Usage\n\n${proseLines.join("\n\n")}`;
    const passages = await drawnPassages(note, ["zeta install", "gamma delta ordinary sentence"]);
    const where = `${JSON.stringify(marker + fence)}${end ? "" : ", never closed"}${indent === "\t" ? ", with a tab" : ""}`;
    assert.deepEqual(passages.map(({ code }) => code.trim()).filter(Boolean), ["npm install zeta"], where);
    for (const { text } of passages) assert.doesNotMatch(text, /^(?:```|~~~)/, `${where}: a passage begins with a fence the note doesn't have there`);
    proseDrawnAsText(passages, "Usage");
  }
});

test("a long code block that opens on the line of a list marker is closed at the cut and opened again", async () => {
  const code = Array.from({ length: 48 }, (_, index) => `${"    ".repeat(index % 3)}zeta_${index} = compute(alpha=${index}, beta=${index})`);
  for (const marker of ["- ", "1. ", "- 1. ", "    - "]) for (const fence of ["```", "~~~"]) {
    const indent = " ".repeat(marker.length);
    const body = code.map((line, index) => `${indent}${line}${index % 6 === 5 ? "\n" : ""}`).join("\n");
    // Long enough for the block to begin a passage of its own.
    const before = `Before the list of zeta: ${"alpha ".repeat(290).trim()}.`;
    // Four spaces deep, a marker is one only inside another item.
    const inItem = marker === "    - ";
    for (const start of inItem ? ["- The list.\n\n", `- ${before}\n\n`] : ["", `${before}\n\n`]) {
      const passages = await passagesOf(`${start}${marker}${fence}python\n${body}\n${indent}${fence}\n\nAfter the list, zeta ends.`, "zeta compute alpha beta before list");
      const where = `${JSON.stringify(marker + fence)}${start.includes(before) ? " after a passage" : ""}`;
      const blocks = passages.filter((text) => text.includes("zeta_"));
      assert.ok(blocks.length > 1, `${where}: the block was not cut`);
      const opening = inItem && !start.includes(before) ? `${start}${marker}` : inItem ? "  - " : marker;
      assert.ok(blocks[0].startsWith(`${opening}${fence}python\n`), `${where}: ${JSON.stringify(blocks[0].slice(0, 40))}`);
      for (const text of blocks.slice(1)) assert.ok(text.startsWith(`${fence}python\n`), `${where}: opened again without its language: ${JSON.stringify(text.slice(0, 20))}`);
      const drawn = blocks.map((text) => marked.lexer(text).flatMap(function codeIn(token) { return token.type === "code" ? [token.text] : [...(token.items || []), ...(token.tokens || [])].flatMap(codeIn); }).join("\n"));
      assert.deepEqual(drawn.join("\n").split("\n").filter(Boolean), code, where);
      assert.ok(blocks.at(-1).endsWith("\n\nAfter the list, zeta ends."), where);
    }
  }
});

const codeDrawn = (passages) => passages.flatMap(({ code }) => code.split("\n")).filter(Boolean);
const codeLines = (indent) => Array.from({ length: 56 }, (_, index) => `${indent(index)}zeta_${index} = compute(alpha=${index}, beta=${index})`);

test("nested code in a list keeps its levels when tabs indent it and it is cut", async () => {
  const code = codeLines((index) => "\t".repeat(index % 3));
  const note = `- \`\`\`python\n${code.map((line, index) => `\t${line}${index % 6 === 5 ? "\n" : ""}`).join("\n")}\n\t\`\`\`\n\nAfter the list.`;
  const passages = await drawnPassages(note, ["zeta compute alpha beta"]);
  assert.ok(passages.length > 1, "the block was not cut");
  // The first tab reaches two columns past the item's text.
  const places = codeDrawn(passages).map((line) => [line.trim(), line.replace(/\t/g, "    ").search(/\S/u)]);
  assert.deepEqual(new Map(places), new Map(code.map((line, index) => [line.trim(), 2 + 4 * (index % 3)])));
});

test("a line of code longer than a passage stays code in both halves, and so does what follows", async () => {
  const words = Array.from({ length: 420 }, (_, index) => `zeta${index}`).join(" ");
  const passages = await drawnPassages(`- \`\`\`bash\n  run\n  ${words}\n  zeta_last\n  \`\`\`\n\nAfter the list.`, ["zeta1 zeta400 run zeta_last"]);
  assert.ok(passages.length > 1, "the line was not cut");
  for (const { prose } of passages) assert.doesNotMatch(prose, /zeta/, "a part of the line is drawn as text");
});

test("a cut code block that its list item ends without a fence ends there in the passage too", async () => {
  const code = codeLines(() => "");
  const passages = await drawnPassages(`- \`\`\`python\n${code.map((line, index) => `  ${line}${index % 6 === 5 ? "\n" : ""}`).join("\n")}\n\nAfter the list, zeta ends.`, ["zeta compute alpha beta ends list"]);
  assert.ok(passages.length > 1, "the block was not cut");
  assert.deepEqual(codeDrawn(passages).sort(), [...code].sort());
  assert.ok(passages.some(({ prose }) => prose.includes("After the list, zeta ends.")), "the text after the list is drawn as code");
});

test("a fence inside a code block that can't close it is text of the block", async () => {
  const code = (inner) => ["def zeta(alpha):", '    """Call it:', "", ...inner, '    """', "    return alpha", "", "# A comment, no heading", ...Array.from({ length: 30 }, (_, index) => `zeta(${index})  # ${"wide ".repeat(12).trim()}`)];
  const cases = {
    "a pair, four spaces deeper": ["```", ["    ```python", "    zeta(1)", "    ```"]],
    "one alone, four spaces deeper": ["```", ["    ```"]],
    "tildes, four spaces deeper": ["~~~", ["    ~~~python", "    zeta(1)", "    ~~~"]],
    "a pair after a tab": ["```", ["\t```python", "\tzeta(1)", "\t```"]],
    "a shorter pair": ["````", ["```python", "zeta(1)", "```"]],
    "the other kind": ["~~~", ["```python", "zeta(1)", "```"]],
    "on the line of a list marker": ["```", ["- ```", "1. ```"]],
  };
  for (const [name, [fence, inner]] of Object.entries(cases)) for (const marker of ["", "- "]) {
    const indent = " ".repeat(marker.length);
    const lines = code(inner);
    const note = `# Setup\n\n## Code\n\n${marker}${fence}python\n${lines.map((line) => line && indent + line).join("\n")}\n${indent}${fence}\n\n## Usage\n\n${proseLines.join("\n\n")}`;
    const passages = await drawnPassages(note, ["zeta alpha call comment", "gamma delta ordinary sentence"]);
    const where = `${name}${marker && ", in a list"}`;
    const blocks = passages.filter(({ text }) => text.includes("zeta("));
    assert.ok(blocks.length > 1, `${where}: the block was not cut`);
    for (const { prose, section } of blocks) {
      assert.doesNotMatch(prose, /zeta|comment/, `${where}: code is drawn as text`);
      assert.equal(section, "Code", where);
    }
    const drawn = blocks.sort((left, right) => note.indexOf(left.code.split("\n").at(-1)) - note.indexOf(right.code.split("\n").at(-1))).flatMap((block) => block.code.split("\n"));
    // The page draws a tab inside a list as four spaces.
    const spaced = (rows) => rows.filter(Boolean).map((line) => line.replace(/\t/g, "    "));
    assert.deepEqual(spaced(drawn), spaced(lines), where);
    proseDrawnAsText(passages, "Usage");
  }
});

// Every passage of a note, past the three a search returns: one search for the
// words of each of its lines.
const allPassages = async (raw) => {
  const passages = new Map();
  for (const line of new Set(raw.split("\n").map((text) => text.trim()).filter((text) => /\w{3}/.test(text)))) {
    for (const passage of await drawnPassages(raw, [line])) passages.set(passage.text, passage);
  }
  return [...passages.values()];
};
const readLikeThePage = async (name, raw, { section } = {}) => {
  const drawnLines = (text, kinds) => {
    const lines = new Set();
    marked.walkTokens(marked.lexer(text), (token) => {
      if (kinds.includes(token.type) && !(token.type === "text" && token.tokens)) for (const line of token.text.split("\n")) if (line.trim()) lines.add(line.trim());
    });
    return lines;
  };
  const code = drawnLines(raw, ["code"]);
  const prose = drawnLines(raw, ["paragraph", "text"]);
  const passages = await allPassages(raw);
  const seen = { code: new Set(), prose: new Set() };
  for (const { text } of passages) {
    for (const line of drawnLines(text, ["code"])) { seen.code.add(line); assert.ok(code.has(line), `${name}: drawn as code: ${line.slice(0, 50)}`); }
    for (const line of drawnLines(text, ["paragraph", "text"])) { seen.prose.add(line); assert.ok(prose.has(line), `${name}: drawn as text: ${line.slice(0, 50)}`); }
  }
  for (const line of code) assert.ok(seen.code.has(line), `${name}: missing: ${line.slice(0, 50)}`);
  for (const line of proseLines) if (raw.includes(line)) assert.ok(seen.prose.has(line), `${name}: missing: ${line.slice(0, 50)}`);
  if (section) for (const passage of passages.filter(({ text }) => text.includes("Sentence"))) assert.equal(passage.section, section, `${name}: under the wrong heading`);
};

test("notes that fence rules of our own read differently from the page", async () => {
  const usage = `\n\n## Usage\n\n${proseLines.join("\n\n")}`;
  const long = (pad, count = 48) => Array.from({ length: count }, (_, index) => `${pad}zeta_${index} = compute(alpha=${index}, beta=${index})${index % 6 === 5 ? "\n" : ""}`).join("\n");
  const notes = {
    "a tab after the marker, tabs in front of the code": `# Zeta\n\n-\t\`\`\`bash\n\tnpm install zeta\n\t\`\`\`${usage}`,
    "a tab after the marker, spaces in front of the code": `# Zeta\n\n-\t\`\`\`bash\n    npm install zeta\n    \`\`\`${usage}`,
    "a tab after a number": `# Zeta\n\n1.\t\`\`\`bash\n\tnpm install zeta\n\t\`\`\`${usage}`,
    "a space and a tab after the marker": `# Zeta\n\n- \t\`\`\`bash\n\tnpm install zeta\n\t\`\`\`${usage}`,
    "a long block after a marker and a tab": `# Zeta\n\n-\t\`\`\`python\n${long("\t")}\n\t\`\`\`${usage}`,
    "a fence two spaces deep with a pair at four": `# Zeta\n\n  \`\`\`python\n  def zeta():\n    \`\`\`\n${long("    ").replace(/\n\n/g, "\n")}\n    \`\`\`\n  return zeta\n  \`\`\`${usage}`,
    "a fence two spaces deep with one marker at four": `# Zeta\n\n  \`\`\`python\n  x = zeta\n    \`\`\`\n  return zeta\n  \`\`\`${usage}`,
    "a block never closed, then an item with a block": `# Zeta\n\n- \`\`\`python\n${long("  ")}\n- \`\`\`bash\n  npm install\n  \`\`\`\n\nAfter the list.${usage}`,
    "text of the item after a cut block": `# Zeta\n\n10. \`\`\`python\n${long("    ")}\n    \`\`\`\n\n    Then go on.${usage}`,
    "text of a nested item after a cut block": `# Zeta\n\n1.  Outer\n\n    - \`\`\`python\n${long("      ")}\n      \`\`\`\n\n      Then go on.\n\n    Back outside.${usage}`,
    "a code line left of its item": `# Zeta\n\n- \`\`\`python\n  x = 1\ny = 2\n  \`\`\`${usage}`,
    "a block never closed below the marker's line": `# Zeta\n\n1. Install:\n\n   \`\`\`bash\n   npm install zeta${usage}`,
    "a long block never closed below the marker's line": `# Zeta\n\n1. Install:\n\n   \`\`\`bash\n${long("   ")}\n\nAfter the list.${usage}`,
    "code of nested markers behind tabs": `# Zeta\n\n- 1. ~~~python\n\tnested = zeta\n\t~~~${usage}`,
    "a block in a quotation": `# Zeta\n\n> \`\`\`python\n${long("> ").replace(/\n\n/g, "\n>\n").trimEnd()}\n> \`\`\`${usage}`,
    "code without a fence": `# Zeta\n\nBefore.\n\n${long("    ")}${usage}`,
  };
  const wrong = [];
  for (const [name, raw] of Object.entries(notes)) await readLikeThePage(name, raw, { section: "Usage" }).catch((error) => wrong.push(error.message));
  assert.deepEqual(wrong, []);
});

test("no passage begins or ends with an empty code block", async () => {
  const filler = (characters) => `zeta${characters} ${"alpha ".repeat(400)}`.slice(0, characters).trimEnd();
  const lines = Array.from({ length: 30 }, (_, index) => `zeta_${index} = ${"alpha ".repeat(8)}`.trimEnd());
  // The cut falls right before the closing line, then right after the opening one.
  const closing = await passagesOf(`\`\`\`python\n${lines.join("\n")}\n\n\`\`\`\n${filler(600)}`, "zeta alpha");
  const opening = await passagesOf(`${filler(1_600)}\n\`\`\`python\n${filler(900)}\n\`\`\``, "zeta alpha");
  for (const text of [...closing, ...opening]) assert.doesNotMatch(text, /```python\n\s*```/);
  assert.ok(closing.length === 2 && opening.length === 2, `${closing.length} and ${opening.length} passages`);
  assert.equal(closing[1], filler(600));
  assert.equal(opening[0], filler(1_600));
});

test("a passage that begins with an indented list item or paragraph is text, not code", async () => {
  const start = `- ${"zeta alpha ".repeat(155).trim()}`;
  for (const line of ["    - beta inside the list of zeta", "    More about zeta in the same item."]) {
    const [, second] = await passagesOf(`${start}\n\n${line}\n    ${"zeta ".repeat(30).trim()}`, "zeta alpha beta");
    // The item's own text begins at the left edge, a list in it two columns on.
    assert.ok(second.startsWith(line.replace(/^ {4}(?=-)/, "  ").replace(/^ {4}/, "")), JSON.stringify(second.slice(0, 40)));
    marked.walkTokens(marked.lexer(second), ({ type }) => assert.notEqual(type, "code", line));
  }
});
