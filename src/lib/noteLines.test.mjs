import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { marked } from "marked";

import { passagesOfNote } from "./libraryRetrieval.js";
import { noteLines } from "./noteLines.js";

test("each line of a note knows its text in every list item around it, and its code block", () => {
  const lines = noteLines("1. Do this:\n\n   - ```bash\n     npm install\n     ```\n\n   Then that.\n\n-\t~~~\n\tcode\n> - quoted");
  assert.deepEqual(lines[3].levels, ["     npm install", "  npm install", "npm install"]);
  assert.deepEqual(lines[3].leads, ["     ", "  ", ""]);
  assert.deepEqual(lines[3].items, [{ first: 0 }, { first: 2 }]);
  assert.equal(lines[3].block.opening, lines[2]);
  assert.deepEqual([lines[3].block.marks, lines[3].block.last, lines[3].block.closed], ["```", 4, true]);
  assert.deepEqual([lines[6].levels[1], lines[6].block], ["Then that.", null]);
  assert.deepEqual([lines[9].levels[1], lines[9].leads[0], lines[9].block.marks, lines[9].block.closed], ["code", "    ", "~~~", false]);
  assert.deepEqual([lines[10].levels, lines[10].leads], [["> - quoted", "> quoted"], [">   ", "> "]]);
});

test("the box of a task and a link defined twice don't move the lines after them", () => {
  const code = (note) => noteLines(note).filter(({ block }) => block).map(({ index }) => index);
  assert.deepEqual(code("- [x] Do this:\n  ```\n  code\n  ```\n  Then that.\n- [ ] Or:\n\n  ```\n  code\n  ```\n\n  After."), [1, 2, 3, 7, 8, 9]);
  assert.deepEqual(code("[a]: https://a.example\n\n[a]: https://b.example\n\n```\ncode\n```\n\nAfter."), [4, 5, 6]);
});

test("a link may have any name, also one that every object in JavaScript knows", () => {
  for (const name of ["constructor", "__proto__", "toString"]) {
    const note = `[${name}]: https://a.example\n\n## Classes\n\nA subclass calls super first.\n\n## Example\n\n\`\`\`js\nsuper();\n\`\`\``;
    assert.deepEqual(noteLines(note).filter(({ block }) => block).map(({ index }) => index), [8, 9, 10], name);
    assert.ok(passagesOfNote(note).join("\n").includes("A subclass calls super first."), name);
  }
});

test("lines that look like definitions of links but are text stay text where a passage begins", () => {
  const links = Array.from({ length: 80 }, (_, index) => `[${index}]: https://example.com/a-long-address-for-this-source/${index}`);
  const passages = passagesOfNote(`Sources:\n${links.join("\n")}`);
  assert.ok(passages.length > 1);
  const shown = passages.map((passage) => marked.parse(passage).replace(/<[^>]+>/gu, "")).join("\n");
  for (const link of links) assert.ok(shown.includes(link), link);
});

test("a quotation that goes on without its \">\" keeps every line in its own block", () => {
  const blocks = (note) => noteLines(note).map(({ block }) => block && [block.opening.index, block.last]);
  assert.deepEqual(blocks("> - ```\nno code\n\n```\ncode\n```"), [[0, 0], null, null, [3, 5], [3, 5], [3, 5]]);
  assert.deepEqual(blocks("> > - ```\n> >   code\n> >\n> >   more\n> last\n\nAfter."), [[0, 4], [0, 4], [0, 4], [0, 4], [0, 4], null, null]);
});

// Notes as people write them and worse: blocks fenced in every way or not at
// all, in lists, task lists, nested lists and quotations, behind tabs, cut short
// or never closed, beside tables, HTML and links defined twice. Every word is a
// character of its own, which no cut can split. The seed is fixed, so that a
// failure comes back.
const WORDS = /[\u4e00-\u9fff]/gu;
const randomNotes = (seed) => {
  let state = seed;
  const random = () => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const upTo = (count) => Math.floor(random() * count);
  const pick = (values) => values[upTo(values.length)];
  const chance = (share) => random() < share;
  return () => {
    let word = 0;
    const words = (count, between = " ") => Array.from({ length: count }, () => String.fromCodePoint(0x4e00 + word++)).join(between);
    const inside = () => pick(["", "", "", "  ", "    ", "\t", "        "]);
    const codeBlock = () => {
      if (chance(0.08)) return Array.from({ length: 1 + upTo(12) }, () => `    ${inside()}${words(1 + upTo(4))}`);
      const fence = pick(["```", "```", "```", "~~~", "````"]);
      const indent = chance(0.15) ? pick([" ", "  ", "   "]) : "";
      const lines = [`${indent}${fence}${pick(["", "python", "bash", "js title"])}`];
      for (let left = chance(0.2) ? 12 + upTo(40) : 1 + upTo(9); left; left -= 1) {
        lines.push(chance(0.15) ? "" : `${indent}${inside()}${chance(0.03) ? words(30 + upTo(150), pick([" ", "; ", "-"])) : words(1 + upTo(12))}`);
        // Fences that don't close this one.
        if (chance(0.06)) lines.push(...pick([[`${indent}    ${fence}`], [`    ${fence}python`, `    ${words(1)}`, `    ${fence}`], [`\t${fence}`], [`- ${fence}`], [fence[0] === "~" ? "```" : "~~~"], [`${fence}python`]]));
      }
      if (chance(0.88)) lines.push(`${chance(0.1) ? pick([" ", "  ", "   "]) : indent}${fence}`);
      return lines;
    };
    const text = () => [chance(0.1) ? words(30 + upTo(150), pick([" ", ". "])) : words(2 + upTo(30)), ...(chance(0.2) ? [`${inside()}${words(1 + upTo(6))}`] : [])];
    const item = (depth) => {
      const marker = pick(["- ", "- ", "- ", "* ", "1. ", "1. ", "10. ", "10) ", "-   ", " - ", "  - ", "-\t", "1.\t", "- \t", "> ", "> - ", "- > ", "- 1. ", "- - ", "-\t1. ", "- [ ] ", "1. [x] "]);
      const width = [...marker.replace(/\[.\] /u, "")].reduce((column, character) => column + (character === "\t" ? 4 - (column % 4) : 1), 0);
      const pad = marker.includes(">") ? marker.replace(/[^>]/g, " ") : pick([" ".repeat(width), " ".repeat(width), " ".repeat(width), "\t"]);
      const parts = [chance(0.45) ? codeBlock() : text()];
      while (chance(0.45)) parts.push(chance(0.5) ? codeBlock() : depth < 3 && chance(0.5) ? item(depth + 1) : text());
      return parts.flatMap((lines, index) => (index && chance(0.8) ? ["", ...lines] : lines))
        .map((line, index) => (index ? (line ? `${chance(0.01) ? "" : pad}${line}` : marker.includes(">") && chance(0.7) ? pad.trimEnd() : "") : marker + line));
    };
    const lines = [];
    for (let left = 2 + upTo(6); left; left -= 1) {
      const kind = random();
      if (kind < 0.15) lines.push(`## ${words(2)}`, "");
      else if (kind < 0.35) lines.push(...text(), "");
      else if (kind < 0.47) lines.push(...codeBlock(), "");
      else if (kind < 0.52) lines.push(...pick([
        ["[a]: https://a.example", "[b]: https://b.example", "[a]: https://a.example/again"],
        [`[${pick(["constructor", "__proto__", "toString"])}]: https://a.example`],
        [...(chance(0.7) ? [words(3)] : []), ...Array.from({ length: 1 + upTo(20) }, () => `[${words(1)}]: https://a.example/${words(1)}`)],
        ["| A | B |", "| - | - |", `| ${words(2)} | ${words(3)} |`, `| ${words(1)} | ${words(4)} |`],
        ["<details>", `<summary>${words(3)}</summary>`, "", words(9), "", "</details>"],
        ["---"],
        [words(4), "---"],
      ]), ...(chance(0.8) ? [""] : []));
      else for (let items = 1 + upTo(3); items; items -= 1) lines.push(...item(1), ...(chance(0.5) || items === 1 ? [""] : []));
    }
    return lines.join("\n");
  };
};

// The words the page draws as code, and those it draws as text. It draws
// nothing for the definition of a link.
const drawn = (markdown) => {
  const code = new Set();
  const text = new Set();
  const walk = (tokens) => {
    for (const token of tokens || []) {
      if (token.type === "def") continue;
      if (token.type !== "code" && (token.tokens || token.items)) { walk(token.tokens); walk(token.items); } else {
        for (const word of (token.type === "code" ? token.text : token.raw || "").match(WORDS) || []) (token.type === "code" ? code : text).add(word);
      }
    }
  };
  walk(marked.lexer(markdown));
  return { code, text };
};

test("the passages of any note show as code what the page shows as code, as text what it shows as text, and miss no word", () => {
  const next = randomNotes(20_270_101);
  const wrong = [];
  const count = 2_000;
  for (let index = 0; index < count; index += 1) {
    const note = next();
    const page = drawn(note);
    const size = [120, 400, 1_800][index % 3];
    const shown = { code: new Set(), text: new Set() };
    for (const passage of passagesOfNote(note, size)) {
      const { code, text } = drawn(passage);
      for (const word of code) shown.code.add(word);
      for (const word of text) shown.text.add(word);
    }
    const asCode = [...page.text].filter((word) => shown.code.has(word));
    const asText = [...page.code].filter((word) => shown.text.has(word));
    const missing = [...page.text, ...page.code].filter((word) => !shown.code.has(word) && !shown.text.has(word));
    if (asCode.length || asText.length || missing.length) wrong.push({ size, asCode, asText, missing, note });
  }
  const [example] = wrong.sort((left, right) => left.note.length - right.note.length);
  assert.equal(wrong.length, 0, `${wrong.length} of ${count} notes differ from the page. The shortest, in passages of ${example?.size}: as code ${example?.asCode.join(" ")}; as text ${example?.asText.join(" ")}; missing ${example?.missing.join(" ")}\n${example?.note}`);
});

// Each line with one ">" less than the one before, as in a long thread of mail.
const thread = (levels) => Array.from({ length: levels }, (_, index) => `${"> ".repeat(levels - index)}line${index}x of the thread`).join("\n");

test("a quotation too deep to be read to its end misses no word", () => {
  for (const levels of [5, 25, 200]) {
    const shown = passagesOfNote(thread(levels)).join("\n");
    for (let index = 0; index < levels; index += 1) assert.ok(shown.includes(`line${index}x`), `line ${index} of ${levels}`);
  }
  const shown = passagesOfNote(`${"> ".repeat(50_000)}deep\nafter`).join("\n");
  assert.ok(shown.includes("deep") && shown.includes("after"));
});

test("a note of 1 MB, a line of 50,000 list markers and a long thread of mail are read in under a second", () => {
  const lines = (line) => line.repeat(Math.ceil(1_000_000 / line.length));
  const notes = {
    paragraphs: lines("Words of a long note about gradients.\n\n"),
    "one paragraph": lines("Words of a long note about gradients.\n"),
    "one line": lines("Words of a long note about gradients "),
    "one list": lines("- An item\n  with more\n"),
    "one list in a quotation": lines("> - An item\n>   with more\n"),
    "nested lists with blocks": lines("- Item\n\n  1. ```bash\n     npm install\n     ```\n\n"),
    "one code block": `\`\`\`\n${lines("x = compute(1)\n\n")}\`\`\``,
    markers: `${"- ".repeat(50_000)}x`,
    quotations: `${"> ".repeat(50_000)}x`,
    "quotations and a line after them": `${"> ".repeat(50_000)}x\ny`,
    "a thread of mail": thread(25),
  };
  for (const [name, note] of Object.entries(notes)) {
    // Another run where something else kept the machine busy.
    let took = Infinity;
    for (let run = 0; run < 3 && took >= 1_000; run += 1) {
      const start = performance.now();
      assert.ok(passagesOfNote(note).length, name);
      took = Math.min(took, performance.now() - start);
    }
    assert.ok(took < 1_000, `${name}: ${took.toFixed(0)} ms`);
  }
});
