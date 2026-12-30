import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { describeMarkdown, FALLBACK_DESCRIPTION } from "./contentDescription.js";

const rootUrl = new URL("../../", import.meta.url);
const index = JSON.parse(readFileSync(new URL("src/generated/content-index.json", rootUrl), "utf8"));
const PROSE = "Prose starts here.";

const words = (count, word = "word") => Array.from({ length: count }, () => word).join(" ");
// A sentence that never fits behind another one.
const REST = `Then ${words(40)}.`;

test("the description is the first paragraph of prose, joined across its lines", () => {
  assert.equal(describeMarkdown("# Title\n\nFirst line\nof a sentence.\n\nSecond paragraph.\n"), "First line of a sentence.");
  assert.equal(describeMarkdown("# Title\r\n\r\nWindows\r\nline ends.\r\n"), "Windows line ends.");
});

for (const [name, block] of [
  ["a heading", "## Purpose of this chapter"],
  ["an underlined heading", "Purpose of this chapter\n======================="],
  ["a bullet list", "- one thing\n- another thing\n  that goes on"],
  ["a list with loose items", "* one thing\n\n  A paragraph inside the item.\n\n* another thing"],
  ["a numbered list", "1. one thing\n2) another thing"],
  ["a task list", "- [ ] one thing\n- [x] another thing"],
  ["a table", "| Reader | Pass |\n|---|---|\n| Beginner | First |"],
  ["a table without outer bars", "Reader | Pass\n--- | ---\nBeginner | First"],
  ["a quote", "> ŷ = wᵀx + b\nand its lazy second line."],
  ["a code block", "```python\n\nprint('One sentence.')\n\n```"],
  ["a code block with tildes", "~~~\nOne sentence.\n\n```\nStill code.\n~~~"],
  ["an indented code block", "    print('One sentence.')\n\n    print('Another.')"],
  ["an HTML block", "<details>\n<summary>One sentence.</summary>\n</details>"],
  ["an HTML comment", "<!-- One sentence.\n\nAnother one. -->"],
  ["a comment on one line", "<!-- One sentence. -->"],
  ["a paragraph with HTML in it", "The state s<sub>t</sub> changes."],
  ["display maths", "$$\nL = 1.\n\nM = 2.\n$$"],
  ["display maths in brackets", "\\[\nL = 1.\n\\]"],
  ["a paragraph with maths in it", "The loss $L$ falls."],
  ["a paragraph that ends in a colon", "You will learn:"],
  ["a bold paragraph that ends in a colon", "**You will learn:**"],
  ["a rule", "---"],
  ["an image", "![A diagram. With a sentence.](diagram.webp)"],
  ["front matter", "---\ntitle: One sentence.\n---"],
]) {
  test(`${name} is not prose`, () => {
    // Front matter only counts at the very top of a file.
    const raw = name === "front matter" ? `${block}\n\n${PROSE}\n` : `# Title\n\n${block}\n\n${PROSE}\n`;
    assert.equal(describeMarkdown(raw), PROSE);
  });
}

test("a paragraph ends where a heading, list or quote starts without a blank line", () => {
  assert.equal(describeMarkdown("## Purpose\nProse starts here.\n- a list item"), PROSE);
  assert.equal(describeMarkdown("You will learn:\n- a list item\n\nProse starts here.\n> a quote"), PROSE);
});

test("a wrapped line that starts with a year or a dash stays in its paragraph", () => {
  assert.equal(describeMarkdown("The network won in\n2012. It was deep."), "The network won in 2012. It was deep.");
  assert.equal(describeMarkdown("A gap - of ten\n-5 degrees counts."), "A gap - of ten -5 degrees counts.");
});

test("Markdown marks go and their text stays", () => {
  assert.equal(
    describeMarkdown("A **bold** and *slanted* and __strong__ and _soft_ [link](a.md) to `final_v7`, ~~old~~ new."),
    "A bold and slanted and strong and soft link to final_v7, old new.",
  );
  assert.equal(describeMarkdown("Read [the `fit` guide][guide] or <https://example.org/a_b_c>."), "Read the fit guide or https://example.org/a_b_c.");
  assert.equal(describeMarkdown("Use snake_case_names, 2 * 3 * 4 and `a ** b`, not \\*stars\\*."), "Use snake_case_names, 2 * 3 * 4 and a ** b, not *stars*.");
  assert.equal(describeMarkdown("Research &amp; development&nbsp;costs."), "Research & development costs.");
  assert.equal(describeMarkdown("Keep `List<int>` as code."), "Keep List<int> as code.");
});

test("no space stays before a closing mark", () => {
  assert.equal(describeMarkdown("One , two ; three : four ! Five ?"), "One, two; three: four! Five?");
  assert.equal(describeMarkdown("See ![icon](i.png) . Then go on."), "See. Then go on.");
});

test("whole sentences are added while the text stays within 160 characters", () => {
  const first = `${words(15)}.`; // 75 characters
  const exact = `B${"b".repeat(82)}.`; // with its space: 160
  assert.equal(describeMarkdown(`${first} ${exact} Third.`), `${first} ${exact}`);
  assert.equal(`${first} ${exact}`.length, 160);
  assert.equal(describeMarkdown(`${first} B${"b".repeat(83)}. Third.`), first, "161 characters are one too many");
});

test("the first sentence is kept whole up to 240 characters", () => {
  const sentence = `${"a".repeat(119)} ${"b".repeat(119)}.`;
  assert.equal(sentence.length, 240);
  assert.equal(describeMarkdown(`${sentence} Second.`), sentence);
});

test("a longer first sentence is cut at a word and says so", () => {
  const long = `${words(60, "words,")} end.`;
  const description = describeMarkdown(long);
  assert.ok(description.length <= 240, `${description.length} characters`);
  assert.match(description, /words…$/, "the cut left a comma or half a word");
  assert.ok(long.startsWith(description.slice(0, -1)));
  assert.ok(description.length > 230, "the cut threw away more than one word");
  const token = describeMarkdown(`${"𝐱".repeat(200)}.`);
  assert.ok(token.length <= 240 && token.endsWith("…"));
  assert.ok(token.isWellFormed(), "the cut split a character in two");
});

for (const [name, start] of [
  ["e.g.", "Use a metric, e.g. Recall"],
  ["i.e.", "Use the mean, i.e. The average"],
  ["vs.", "Compare precision vs. Recall"],
  ["3.5", "Set the threshold to 3.5 units"],
  ["U.S.", "The U.S. Census"],
  ["an initial", "Read what J. Pearl wrote"],
  ["Dr.", "Ask Dr. Bayes"],
  ["et al.", "Vaswani et al. Published"],
  ["Fig. 2", "The curve in Fig. 2 bends"],
  ["a file name", "Open data.csv in model.fit now"],
  ["a mark before a small letter", "Ask why? and how"],
]) {
  test(`"${name}" does not end a sentence`, () => {
    // Too long to join a sentence before it, so a wrong end shows as a cut.
    const sentence = `${start} ${words(32)}.`;
    assert.ok(sentence.length > 160 && sentence.length <= 240);
    assert.equal(describeMarkdown(sentence), sentence);
  });
}

test("a sentence may end in a question, a call, a quote or a bracket", () => {
  assert.equal(describeMarkdown(`What does one row mean? ${REST}`), "What does one row mean?");
  assert.equal(describeMarkdown(`Do not peek! ${REST}`), "Do not peek!");
  assert.equal(describeMarkdown(`He said “stop.” ${REST}`), "He said “stop.”");
  assert.equal(describeMarkdown(`It works (mostly.) ${REST}`), "It works (mostly.)");
  assert.equal(describeMarkdown(`Models, tools, etc. ${REST}`), "Models, tools, etc.");
});

test("words without an end mark after a whole sentence are left out", () => {
  assert.equal(describeMarkdown("One whole sentence. And then nothing"), "One whole sentence.");
  assert.equal(describeMarkdown("Only a short label"), "Only a short label", "a reader's own short note keeps its words");
});

test("one huge paragraph of loose marks does not stall the app", () => {
  // The app describes a learner's notes while it starts.
  for (const mark of ["a *b ", "a _b ", "[a ", "<!-- ", "a `b ``c "]) {
    const started = performance.now();
    describeMarkdown(mark.repeat(20_000));
    const ms = performance.now() - started;
    assert.ok(ms < 1_000, `${JSON.stringify(mark)} took ${Math.round(ms)} ms`);
  }
});

test("a document without prose gets the stock sentence", () => {
  assert.equal(FALLBACK_DESCRIPTION, "Detailed AI/ML learning notes and practical exercises.");
  for (const raw of ["", "# Title", "# Title\n\n- a\n- b\n", "```\ncode without an end", undefined, null]) {
    assert.equal(describeMarkdown(raw), FALLBACK_DESCRIPTION);
  }
});

test("every lecture's description is made of whole sentences", () => {
  const descriptions = index.map(({ id }) => ({ id, text: describeMarkdown(readFileSync(new URL(id, rootUrl), "utf8")) }));
  const wrong = (rule) => descriptions.filter(({ text }) => !rule(text)).map(({ id, text }) => `${id}: ${text}`);
  assert.equal(descriptions.length, 143);
  assert.deepEqual(wrong((text) => /[.!?…]["'”’)\]]*$/.test(text)), [], "ends in the middle of a sentence");
  assert.deepEqual(wrong((text) => !text.includes("|") && !text.includes("---")), [], "holds a piece of a table or a rule");
  assert.deepEqual(wrong((text) => !/^(?:[-*+] |\d+[.)] )/.test(text)), [], "starts like a list");
  assert.deepEqual(wrong((text) => !/[$*`#]|<\/?\w|\]\(/.test(text)), [], "holds Markdown, HTML or maths");
  assert.deepEqual(wrong((text) => !/\s[.,;:!?]/.test(text) && text === text.trim()), [], "has a space before a closing mark");
  assert.deepEqual(wrong((text) => text.length <= 240), [], "is longer than 240 characters");
  // Pinned, so an edited lecture that loses its sentence or its prose shows.
  assert.equal(descriptions.filter(({ text }) => text.endsWith("…")).length, 4, "first sentences too long to keep whole");
  assert.equal(descriptions.filter(({ text }) => text === FALLBACK_DESCRIPTION).length, 0, "lectures without any prose");
});

test("the committed index holds these descriptions", () => {
  // A generator that stopped using the rule, or an index nobody regenerated.
  const stale = index.filter(({ id, description }) => description !== describeMarkdown(readFileSync(new URL(id, rootUrl), "utf8")));
  assert.deepEqual(stale.map(({ id }) => id), []);
});
