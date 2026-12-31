import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { describeMarkdown, describeNote, FALLBACK_DESCRIPTION } from "./contentDescription.js";

const rootUrl = new URL("../../", import.meta.url);
const index = JSON.parse(readFileSync(new URL("src/generated/content-index.json", rootUrl), "utf8"));
const PROSE = "Prose starts here.";

const words = (count, word = "word") => Array.from({ length: count }, () => word).join(" ");
// A sentence that never fits behind another one.
const REST = `Then ${words(40)}.`;
// An image that is part of the note itself, as other apps export it.
const IMAGE = `![plot](data:image/png;base64,${"iVBORw0K".repeat(400)})`;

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

test("no text holds a trace of the marks that were set aside", () => {
  // Code, maths, addresses and escaped characters step aside while the other
  // marks go, and may sit inside each other.
  const pieces = ["`a`", "``b`c``", "$x$", "$`y`$", "$$z$$", "\\_", "\\$", "<https://a.b/c\\_d>", "*", "**", "_", "~~", "[", "](x)", "![", "<b>", "|", " ", "word", "1", "\0"];
  for (const one of pieces) for (const two of pieces) for (const three of pieces) for (const describe of [describeNote, describeMarkdown]) {
    const raw = `Word ${one}${two}${three}${one} end`;
    assert.ok(!describe(raw).includes("\0"), JSON.stringify([raw, describe(raw)]));
  }
  assert.equal(describeMarkdown("See <https://example.org/a\\_b>."), "See https://example.org/a_b.");
});

test("only the beginning of a very long note is read", () => {
  const start = "- one\n\n";
  assert.equal(describeNote(`${start}${"\n".repeat(50_000)}A sentence.`), "A sentence.");
  assert.equal(describeNote(`${start}${"\n".repeat(2 * 1024 * 1024)}A sentence.`), "one");
  // Marks cost far more than lines, so less of a note is searched for them.
  const numbers = `${"1 2 3 ".repeat(300)}\n\n`;
  assert.equal(describeNote(`${numbers.repeat(5)}A sentence.`), "A sentence.");
  assert.match(describeNote(`${numbers.repeat(30)}A sentence.`), /^1 2 3 /);
});

test("two megabytes of loose marks take no longer than a short note", () => {
  const size = 2 * 1024 * 1024;
  const line = (mark) => mark.repeat(Math.floor(1_998 / mark.length));
  for (const mark of ["*b ", "**b ", "_b ", "`b ", "[b ", "![b ", "[b](", "<b ", "~~b ", "$b ", "| *b ", "|", "1 *1 ", "data:a;", "[^", "!["]) {
    for (const [name, block] of [["list items", `- ${line(mark)}\n`], ["quotes", `> ${line(mark)}\n\n`], ["paragraphs", `${line(mark)}\n\n`]]) {
      const raw = block.repeat(Math.floor(size / block.length));
      for (const describe of [describeNote, describeMarkdown]) {
        const started = performance.now();
        describe(raw);
        const ms = performance.now() - started;
        // About a tenth of this on a laptop; without a limit, up to 4 seconds.
        assert.ok(ms < 1_000, `${name} of ${JSON.stringify(mark)} took ${Math.round(ms)} ms`);
      }
    }
  }
});

test("a document without prose gets the stock sentence", () => {
  assert.equal(FALLBACK_DESCRIPTION, "Detailed AI/ML learning notes and practical exercises.");
  for (const raw of ["", "# Title", "# Title\n\n- a\n- b\n", "```\ncode without an end", undefined, null]) {
    assert.equal(describeMarkdown(raw), FALLBACK_DESCRIPTION);
  }
});

for (const [name, raw, words] of [
  ["a list", "# Groceries\n\n- Milk\n- Bread\n- Eggs\n", "Milk · Bread · Eggs"],
  ["a numbered list", "1. Read\n2) Repeat\n3. 42\n", "Read · Repeat · 42"],
  ["wrapped, nested and ticked items", "- [ ] Call the\n  bank\n- [x] Done\n    * **bold** [link](https://example.org) and `code`\n", "Call the bank · Done · bold link and code"],
  ["a list and a rule", "* One item\n---\n", "One item"],
  ["a label over a list", "To do:\n\n- Milk\n- Bread\n", "To do: Milk · Bread"],
  ["a quote", "> *Make it as simple as possible.*\n>\n> — Somebody\n", "Make it as simple as possible. — Somebody"],
  ["a quote over two lines", "> As simple as\n> possible\n", "As simple as possible"],
  ["a quoted list", "> - One\n> - Two\n", "One · Two"],
  ["maths", "The loss $L = y_i - x_j$ falls.\n", "The loss L = y_i - x_j falls."],
  ["maths around code", "The loss $`L = 1`$ falls.\n", "The loss L = 1 falls."],
  ["prices", "Tea was $5 and lunch $10-$12.\n", "Tea was $5 and lunch $10-$12."],
  ["a bar", "P(A|B) is the *posterior*.\n", "P(A|B) is the posterior."],
  ["a table", "| Model | Recall |\n|:---|---:|\n| Tree | 0.9 |\n", "Model · Recall · Tree · 0.9"],
  ["a table without outer bars", "Reader | Pass\n--- | ---\nBeginner | First\n", "Reader · Pass · Beginner · First"],
  ["a quoted table", "> Reader | Pass\n> --- | ---\n> Beginner | First\n", "Reader · Pass · Beginner · First"],
  ["a quote with a heading", "> ## Key idea\n> Keep it simple\n", "Keep it simple"],
  ["a quote with an underlined heading", "> Key idea\n> ---\n> Keep it simple\n", "Keep it simple"],
  ["a quote over a rule", "> Keep it simple\n---\n", "Keep it simple"],
  // A line that only holds a link's address is shown like any other line.
  ["a list and a link's address", "- one\n- two\n\n[g]: https://example.org/guide\n", "[g]: https://example.org/guide"],
  ["an image and its caption", `- ${IMAGE} Loss by epoch\n`, "Loss by epoch"],
  ["HTML", "<p>Hello <b>there</b></p>\n", "Hello there"],
  ["a heading over a list", "Shopping\n========\n\n- Milk\n", "Milk"],
]) {
  test(`a learner's note that is only ${name} shows its own words`, () => {
    assert.equal(describeNote(raw), words);
  });
}

test("a learner's note without any words gets no text", () => {
  for (const raw of ["", undefined, null, "# Only a title", "# A\n\n## B\n", "```\ncode\n```\n", "$$\nx^2\n$$\n", "<!-- later -->\n", "---\n", "- \n- \n", "![plot](plot.png)\n", IMAGE, IMAGE.replace("png", "svg+xml;charset=utf-8"), `![plot](data:image/svg+xml,${"%3Cpath%20d".repeat(400)})`, `<img src="data:image/png;base64,${"iVBORw0K".repeat(400)}">`]) {
    assert.equal(describeNote(raw), "", String(raw).slice(0, 80));
  }
  // The address of a link counts as words: the line is shown as it stands.
  assert.equal(describeNote("[g]: https://example.org/guide\n"), "[g]: https://example.org/guide");
  assert.equal(describeNote("[g]: <https://example.org> 'A guide'\n"), "[g]: https://example.org 'A guide'");
  assert.equal(describeNote("[Note]: remember to buy milk"), "[Note]: remember to buy milk", "words after a label are no address");
});

test("a learner's line that starts with a name in brackets keeps its words", () => {
  for (const raw of ["[Anna]: agreed (finally) to ship on Friday.", "[Ben]: agreed"]) assert.equal(describeNote(raw), raw);
  assert.equal(describeNote("Anna writes\n[Ben]: agreed\nand we ship."), "Anna writes [Ben]: agreed and we ship.");
});

test("a learner's note with a paragraph of prose follows the lectures' rule", () => {
  for (const raw of ["- a list item\n\nThe first sentence. And the start of ano", "Only a short label", `${words(60, "words,")} end.`]) {
    assert.equal(describeNote(raw), describeMarkdown(raw));
  }
  assert.equal(describeNote("> A quote first.\n\nThe first sentence."), "The first sentence.");
  assert.equal(describeNote(`${`${IMAGE}\n\n`.repeat(50)}The first sentence.`), "The first sentence.", "behind fifty images");
  assert.equal(describeNote(`${"1 2 3 ".repeat(10_000)}\n\nThe first sentence.`), "The first sentence.", "behind a long row of numbers");
  assert.equal(describeNote("Use `data:image/png;base64,` in a page."), "Use data:image/png;base64, in a page.", "words about such an address stay");
});

test("a learner's own words keep to the lectures' lengths", () => {
  const items = Array.from({ length: 60 }, (_, item) => `- item number ${item}`).join("\n");
  const list = describeNote(items);
  assert.ok(list.length > 130 && list.length <= 160, `${list.length} characters`);
  assert.match(list, /^item number 0 · item number 1 · .* · item number \d$/, "an item was cut");
  const long = describeNote(`- ${words(60, "words,")}\n- next`);
  assert.ok(long.length > 230 && long.length <= 240, `${long.length} characters`);
  assert.match(long, /words…$/);
  assert.equal(describeNote(`> One whole sentence. ${REST}`), "One whole sentence.");
});

test("a huge note without prose does not stall the app", () => {
  for (const [name, raw] of [
    ["list items", "- item\n".repeat(100_000)],
    ["empty items", "- \n".repeat(100_000)],
    ["items on one line", "- a *b ".repeat(20_000)],
    ["quoted lines", "> a *b\n".repeat(100_000)],
    ["quote marks", "> ".repeat(100_000)],
    ["dollars", "$a ".repeat(50_000)],
    ["table cells", "| a ".repeat(50_000)],
    ["empty cells", "|".repeat(200_000)],
    ["open tags", "<a ".repeat(50_000)],
    ["headings", "# a\n".repeat(100_000)],
  ]) {
    const started = performance.now();
    describeNote(raw);
    const ms = performance.now() - started;
    assert.ok(ms < 1_000, `${name} took ${Math.round(ms)} ms`);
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
