import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { LESSONS, lessonProblems } from "./audit_lesson_code.mjs";

// A lesson in small: one program, its output, and a section that repeats it.
const LESSON = `# A lesson

## 1. By hand

The list [3, 4] is scaled to [1.500, 2.000], and 1.500 + 2.000 = 3.500.

| Word | a | b |
|---|---:|---:|
| scaled | 1.500 | 2.000 |

After the mask it is [1.500, −∞]. See [Part 9](../part-09/README.md).

## 2. The program

\`\`\`python
# halve.py: a program of the lesson
from math import inf
scaled = [number / 2 for number in [3, 4]]
print("scaled", *(f"{number:.3f}" for number in scaled))
print("masked", f"{scaled[0]:.3f}", -inf)
print("sum", f"{sum(scaled):.3f}")
\`\`\`

It prints:

\`\`\`text
scaled 1.500 2.000
masked 1.500 -inf
sum 3.500
\`\`\`

## 3. Another subject

Nobody computed 77 here.
`;
const halve = { name: "halve.py", sections: ["By hand", "The program"] };
const lesson = { programs: [halve] };
const problemsOf = (source, options) => lessonProblems(source, { ...lesson, ...options }).join("\n");
const changed = (from, to) => {
  assert.ok(LESSON.includes(from), `the lesson has no “${from}” to change`);
  return LESSON.replace(from, to);
};

test("a lesson that repeats what its program prints has no problem", () => {
  assert.equal(problemsOf(LESSON), "");
});

test("a lesson without its program is reported", () => {
  assert.match(problemsOf("# A lesson\n\n## 1. By hand\n\n## 2. The program\n"), /no program that begins with “# halve\.py”/u);
});

test("a number changed in a sentence is reported", () => {
  assert.match(problemsOf(changed("= 3.500", "= 3.600")), /By hand.*3\.600/u);
});

test("the number of a section, a step or a Python version is no result", () => {
  assert.equal(problemsOf(changed("After the mask", "Sections 7 to 9, step 8 and Python 3.14 follow. After the mask")), "");
});

test("a list or a table row whose numbers changed places is reported", () => {
  assert.match(problemsOf(changed("to [1.500, 2.000]", "to [2.000, 1.500]")), /2\.000, 1\.500/u);
  assert.match(problemsOf(changed("| 1.500 | 2.000 |", "| 2.000 | 1.500 |")), /2\.000, 1\.500/u);
  assert.match(problemsOf(changed("[1.500, −∞]", "[−∞, 1.500]")), /−∞, 1\.500/u);
});

test("the width of a printed column is no result", () => {
  const wide = changed("{sum(scaled):.3f}", "{sum(scaled):5.3f}");
  assert.equal(problemsOf(wide), "");
  assert.match(problemsOf(wide.replace("= 3.500", "= 5.3")), /By hand.*5\.3/u);
});

test("a number changed in the program is reported", () => {
  assert.match(problemsOf(changed("in [3, 4]", "in [3, 5]")), /prints “scaled 1\.500 2\.500”.*“scaled 1\.500 2\.000”/u);
});

test("a number changed in the printed output is reported", () => {
  assert.match(problemsOf(changed("sum 3.500", "sum 3.501")), /prints “sum 3\.500”.*“sum 3\.501”/u);
});

test("a checked section that is gone is reported", () => {
  assert.match(problemsOf(changed("## 1. By hand", "## 1. On paper")), /no section “By hand”/u);
});

test("a shape in round brackets is a list as well", () => {
  assert.equal(problemsOf(changed("After the mask", "The shape is (3, 4). After the mask")), "");
  assert.match(problemsOf(changed("After the mask", "The shape is (4, 3). After the mask")), /4, 3/u);
});

test("a number with commas is one number, and its groups can't change places", () => {
  const beside = { text: 'print(f"{4096 * 4096:,} scores")', sections: ["Another subject"] };
  const source = changed("Nobody computed 77 here.", "That makes 16,777,216 scores.");
  assert.equal(problemsOf(source, { programs: [halve, beside] }), "");
  assert.match(problemsOf(source.replace("16,777,216", "16,216,777"), { programs: [halve, beside] }), /Another subject.*16,216,777/u);
});

test("a calculation with a wrong sign is reported, although the program prints that number too", () => {
  const program = { text: 'print(0.378, -0.378, 0.5, 1, -1, 0)', sections: ["Another subject"] };
  const says = (text) => problemsOf(changed("Nobody computed 77 here.", text), { programs: [halve, program] });
  assert.equal(says("> slope of h = slope of z · v = −0.378 · (−1) = 0.378"), "");
  assert.match(says("> slope of h = slope of z · v = −0.378 · (−1) = −0.378"), /Another subject.*−0\.378 · \(−1\) = −0\.378/u);
  assert.match(says("The slope is 0.5 − 0.5 = 0.5 here."), /Another subject.*0\.5 − 0\.5 = 0\.5/u);
  assert.match(says("> a = 0.5 + 0.5 = 1 = 0.5 · 0"), /Another subject.*1 = 0\.5 · 0/u);
});

test("rounded numbers and parts of a longer formula are no wrong calculation", () => {
  const program = { text: 'print(0.513, 0.474, 0.1, 0.389, 2, 3, 0.5, 0.693, 1, 1024, 6)', sections: ["Another subject"] };
  const says = (text) => problemsOf(changed("Nobody computed 77 here.", text), { programs: [halve, program] });
  for (const right of ["(0.513 − 0.474) / 0.1 = 0.389", "a − 2 · 3 = 1", "√0.5 + 1 = 2", "(log 0.5 + 1) / 2 = 3", "2 · 3 = 0.5 · x", "2 · 1 = 1,024³", "x · 2 + 1 = 6", "2 · 3 = 6."]) {
    assert.equal(says(`> ${right}`), "", right);
  }
});

test("a wrong natural logarithm is reported, although the program prints that number too", () => {
  const program = { text: 'print(0.1, -0.1, 0.9, 2.303, 0.693, 0.325, 0.5, 1)', sections: ["Another subject"] };
  const says = (text) => problemsOf(changed("Nobody computed 77 here.", text), { programs: [halve, program] });
  for (const right of ["The loss is −ln 0.1 = 2.303.", "> −0.1 · ln 0.1 − 0.9 · ln 0.9 = 0.325", "> −ln(1 − 0.5) = 0.693", "> −ln p = 2.303", "> −ln(0.1 · p) = 0.5"]) {
    assert.equal(says(right), "", right);
  }
  assert.match(says("The loss is −ln 0.1 = 0.693."), /Another subject.*−ln 0\.1 = 0\.693/u);
  assert.match(says("> −0.1 · ln 0.1 − 0.9 · ln 0.9 = 0.693"), /Another subject.*= 0\.693/u);
  assert.match(says("The loss is −ln 0.1 = 0.693. (In Python, ln is `math.log`.)"), /Another subject.*−ln 0\.1 = 0\.693/u);
});

test("a calculation that goes on in the next line is read as one", () => {
  const program = { text: "print(0.5, 0.3, 2, -2, 0.1, -0.05, 0.05)", sections: ["Another subject"] };
  const says = (text) => problemsOf(changed("Nobody computed 77 here.", text), { programs: [halve, program] });
  for (const right of ["> 0.5 · 0.3 +  \n> (−2) · 0.1 = −0.05", "> 0.5 · 0.3 − 2 · 0.1 =  \n> −0.05", "So 0.5 · 0.3 +\n(−2) · 0.1 = −0.05."]) {
    assert.equal(says(right), "", right);
  }
  assert.match(says("> 0.5 · 0.3 +  \n> (−2) · 0.1 = 0.05"), /Another subject.*0\.5 · 0\.3 \+ \(−2\) · 0\.1 = 0\.05/u);
  assert.match(says("> 0.5 · 0.3 − 2 · 0.1 =  \n> 0.05"), /Another subject.*0\.5 · 0\.3 − 2 · 0\.1 = 0\.05/u);
});

test("a calculation with × is read like one with ·", () => {
  const program = { text: "print(2, 3, 4, 5, 6)", sections: ["Another subject"] };
  const says = (text) => problemsOf(changed("Nobody computed 77 here.", text), { programs: [halve, program] });
  for (const right of ["So 2 × 3 = 6.", "So 6 = 2 × 3.", "So n × 2 = 6."]) assert.equal(says(right), "", right);
  assert.match(says("So 2 × 3 = 5."), /Another subject.*2 × 3 = 5/u);
});

test("the numbers on the arrows of a diagram count as well", () => {
  const diagram = (number) => changed("Nobody computed 77 here.", `\`\`\`mermaid\nflowchart LR\n    X1["switch 1"] -->|"${number}"| H2["sum"]\n\`\`\``);
  const program = { text: "print(1, -0.622)", sections: ["Another subject"] };
  assert.equal(problemsOf(diagram("−0.622"), { programs: [halve, program] }), "");
  assert.match(problemsOf(diagram("0.622"), { programs: [halve, program] }), /Another subject.* 0\.622/u);
});

test("a program beside the check vouches for its own section only", () => {
  const beside = { text: 'print("twice", 77 * 2)', sections: ["Another subject"] };
  const source = changed("Nobody computed 77 here.", "Twice 77 is 154.");
  assert.equal(problemsOf(source, { programs: [halve, beside] }), "");
  assert.match(problemsOf(source.replace("is 154", "is 155"), { programs: [halve, beside] }), /Another subject.*155/u);
  assert.match(problemsOf(source.replace("= 3.500", "= 154"), { programs: [halve, beside] }), /By hand.*154/u);
});

test("a section of two programs takes the numbers of both and no others", () => {
  const beside = { text: 'print("twice", 77 * 2)', sections: ["By hand"] };
  const source = changed("= 3.500.", "= 3.500. Twice 77 is 154.");
  assert.equal(problemsOf(source, { programs: [halve, beside] }), "");
  assert.match(problemsOf(source.replace("is 154", "is 155"), { programs: [halve, beside] }), /By hand.*155/u);
});

test("another angle in transformer_lesson_numbers.py no longer fits the transformer lesson", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const source = read("../notes/part-08-nlp-transformers-llms/02-transformers.md");
  const text = read("transformer_lesson_numbers.py");
  const numbers = (program) => lessonProblems(source, { programs: [{ text: program, sections: ["Where word order comes from"] }] }).join("\n");
  assert.equal(numbers(text), "");
  assert.match(numbers(text.replaceAll("30 *", "40 *")), /Where word order comes from.*3\.464/u);
});

test("a program that fails is reported with its last words", () => {
  assert.match(problemsOf(changed("from math import inf", "from math import fin")), /stopped with an error: ImportError/u);
});

test("a program that does not end is stopped", () => {
  assert.match(problemsOf(changed("from math import inf", "while True: pass"), { timeout: 500 }), /did not finish within 0\.5 seconds/u);
});

test("a missing Python is named in a sentence", () => {
  assert.match(problemsOf(LESSON, { python: "python3-that-is-not-there" }), /python3-that-is-not-there was not found\. .*Install Python 3/u);
});

const auditOf = (path) => spawnSync(process.execPath, ["audit_lesson_code.mjs", fileURLToPath(new URL(path, import.meta.url))], { cwd: import.meta.dirname, encoding: "utf8" });

test("a copy of one lesson is checked with the programs of that lesson only", () => {
  const { status, stdout, stderr } = auditOf("../notes/part-08-nlp-transformers-llms/02-transformers.md");
  assert.equal(stderr, "");
  assert.equal(status, 0);
  assert.match(stdout, /compared with their lessons: 3$/mu);
});

test("a file with the name of no lesson is reported", () => {
  const { status, stderr } = auditOf("../notes/part-08-nlp-transformers-llms/README.md");
  assert.equal(status, 1);
  assert.match(stderr, /README\.md has the name of no lesson in the list/u);
});

test("other start numbers in backprop_lesson_numbers.py no longer fit the backpropagation lesson", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const source = read("../notes/part-07-deep-learning/01-neural-networks-and-backprop.md");
  const text = read("backprop_lesson_numbers.py");
  const numbers = (program) => lessonProblems(source, { programs: [{ text: program, sections: ["A lamp that one neuron can't control", "One step of learning"] }] }).join("\n");
  const other = text.replace("START = [[1, 1, 1]", "START = [[1, 2, 1]");
  assert.notEqual(other, text);
  assert.doesNotMatch(numbers(text), /0\.933/u);
  assert.match(numbers(other), /One step of learning.*0, 1, 0\.622, 0\.933/u);
});

test("a number changed in the reference section of the backpropagation lesson is reported", () => {
  const { file, programs } = LESSONS.find(({ file: name }) => name.includes("backprop"));
  const { sections } = programs.find(({ beside }) => beside === "backprop_lesson_numbers.py");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const source = read(`../${file}`);
  const other = source.replace("at most 0.25", "at most 0.35");
  assert.notEqual(other, source);
  assert.match(lessonProblems(other, { programs: [{ text: read("backprop_lesson_numbers.py"), sections }] }).join("\n"), /“Reference” says 0\.35/u);
});

/** What a program prints after the given changes, each of which must find its text once. */
const printed = (source, ...changes) => {
  const input = changes.reduce((program, [from, to]) => {
    assert.equal(program.split(from).length, 2, `“${from}” stands once in the program`);
    return program.replace(from, to);
  }, source);
  const { status, stdout, stderr } = spawnSync("python3", ["-I", "-"], { input, encoding: "utf8" });
  assert.equal(status, 0, stderr);
  return stdout;
};

test("the changes that the backpropagation lesson suggests do to lamp.py what it says", () => {
  const source = readFileSync(new URL("../notes/part-07-deep-learning/01-neural-networks-and-backprop.md", import.meta.url), "utf8");
  const [, lamp] = source.match(/^```python\n(# lamp\.py[\s\S]*?)^```$/mu);
  /** What the program prints after the given changes: the cells of each line, by its first word. */
  const lines = (...changes) => {
    const stdout = printed(lamp, ...changes);
    return new Map(stdout.trimEnd().split("\n").map((line) => [line.slice(0, 12).trim(), line.slice(12).trim().split(/\s+/u)]));
  };
  const rate = (number) => ["- 0.5 * sum", `- ${number} * sum`];
  const same = (p) => Array(4).fill(p);

  assert.deepEqual(lines().get("largest gap"), ["0.000"]);
  const straight = lines(["max(0, s1), max(0, s2)", "s1, s2"], [" if s1 > 0 else 0", ""], [" if s2 > 0 else 0", ""]);
  assert.deepEqual(straight.get("2000"), [...same("0.500"), "0.693"]);
  assert.deepEqual(lines(rate(0.01)).get("2000").slice(0, 4), ["0.485", "0.741", "0.769", "0.141"]);
  const large = lines(rate(3));
  assert.deepEqual([large.get("0"), large.get("1")].map((cells) => cells.at(-1)), ["0.684", "0.944"]);
  assert.deepEqual(large.get("2000"), [...same("0.500"), "0.693"]);
  assert.equal(large.get("v1 v2 c").at(-1), "0.000");
  const [, start] = source.match(/Set `START` in `lamp\.py` to\s+`([^`]+)`/u);
  const equal = lines(["[1, 1, 1] + [2, 1, -0.5] + [0.5, -1, 0]", start]);
  assert.deepEqual(equal.get("largest gap"), ["0.000"]);
  assert.deepEqual(equal.get("2000"), [...same("0.500"), "0.693"]);
  assert.deepEqual(equal.get("w11 w12 b1"), equal.get("w21 w22 b2"));
  const mistake = lines(["numbers[7] if", "numbers[6] if"]);
  const wrong = ["w11", "w12", "b1", "w21", "w22", "b2", "v1", "v2", "c"].filter((name) => mistake.get(name)[1] !== mistake.get(name)[2]);
  assert.deepEqual(wrong, ["w21", "b2"]);
  assert.deepEqual(mistake.get("largest gap"), ["0.934"]);
  assert.ok(mistake.get("2000").slice(0, 4).every((p) => Math.abs(p - 0.5) < 0.01));
});

test("the arrows of the way back in the backpropagation lesson carry the slopes that lamp.py prints", () => {
  const source = readFileSync(new URL("../notes/part-07-deep-learning/01-neural-networks-and-backprop.md", import.meta.url), "utf8");
  const [, lamp] = source.match(/^```python\n(# lamp\.py[\s\S]*?)^```$/mu);
  const arrows = [...source.matchAll(/-->\|"(\S+): (−?)([\d.]+)"\|/gu)].map(([, name, minus, size]) => [name, Number(size) * (minus ? -1 : 1)]);
  const slope = (name) => Number(printed(lamp).match(new RegExp(`^${name} +\\S+ +(\\S+)`, "mu"))[1]);
  // ReLU changes nothing here, so h₁ and h₂ have the slopes of the biases behind them, and z has that of c.
  assert.deepEqual(new Map(arrows), new Map([["z", slope("c")], ["h₁", slope("b1")], ["h₂", slope("b2")],
    ["w₁₁", slope("w11")], ["w₁₂", slope("w12")], ["w₂₁", slope("w21")], ["w₂₂", slope("w22")]]));
});

test("the change that the backpropagation lesson suggests for ledger.py gives the slopes of another case", () => {
  const source = readFileSync(new URL("../notes/part-07-deep-learning/01-neural-networks-and-backprop.md", import.meta.url), "utf8");
  const [, ledger] = source.match(/^```python\n(# ledger\.py[\s\S]*?)^```$/mu);
  const [, from, to] = source.match(/change\s+`(loss\(.*?\))`\s+to\s+`(loss\(.*?\))`/u);
  assert.match(printed(ledger, [from, to]), /^0\.000 -0\.189 -0\.189 0\.000 0\.378 0\.378 -0\.755 -0\.189 -0\.378$/mu);
});
