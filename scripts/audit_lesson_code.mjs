/**
 * Runs the programs of a lesson and compares them with the lesson's text.
 *
 * The lesson shows a program in a ```python block that begins with a comment
 * naming it, and its output in the next ```text block. That output must be
 * what the program prints, letter by letter. Numbers that no program on the
 * page prints can come from a program in this folder.
 *
 * Each program vouches for the sections listed with it. There, every number,
 * in diagrams too, must be printed by it or written in its code, and every list
 * ([0.029, 0.486] or (1, 3, 8)) or run of numbers in a table row must be one
 * whole line of them, in the same order. What the code has in quotes doesn't count, because
 * print formats such as "8.3f" stand there. Numbers in the code's comments count
 * too, although nothing calculates them. A section listed with two programs
 * takes the numbers of both.
 *
 * A calculation with +, −, ·, ×, / and ln, such as "−ln 0.5 + 1 = 1.693", must also
 * be right, up to rounding. A line that ends in one of these signs or "=" goes on in
 * the next. One with e, another function or a list is not calculated again.
 *
 * It can't notice a number replaced by another one that counts as well, unless
 * a calculation becomes wrong by it.
 *
 *   node scripts/audit_lesson_code.mjs            the lessons below
 *   node scripts/audit_lesson_code.mjs <file>     the same checks on a copy of
 *                                                 one lesson, under its own name
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const LESSONS = [
  {
    file: "notes/part-07-deep-learning/01-neural-networks-and-backprop.md",
    programs: [
      {
        name: "lamp.py",
        sections: [
          "Three neurons and nine numbers",
          "Forward: from the switches to a guess",
          "The loss: how wrong the guess is",
          "Backward: which way each number should move",
          "Check the slopes by nudging",
          "One step of learning",
          "The same steps as a program",
        ],
      },
      { name: "ledger.py", sections: ["A program that finds the slopes by itself"] },
      {
        beside: "backprop_lesson_numbers.py",
        sections: [
          "A lamp that one neuron can't control",
          "Three neurons and nine numbers",
          "Forward: from the switches to a guess",
          "The loss: how wrong the guess is",
          "Backward: which way each number should move",
          "Check the slopes by nudging",
          "One step of learning",
          "The same steps as a program",
          "Random start numbers",
          "When your network is stuck",
          "Many layers: slopes that vanish or explode",
          "A whole batch with matrices",
          "Check your understanding",
          "Reference",
        ],
      },
      { beside: "backprop_lesson_starts.py", sections: ["Random start numbers", "When your network is stuck"] },
    ],
  },
  {
    file: "notes/part-08-nlp-transformers-llms/02-transformers.md",
    programs: [
      {
        name: "attention.py",
        sections: [
          "Query, key and value",
          "Self-attention by hand, step by step",
          "The same steps as a program",
          "Check your understanding",
        ],
      },
      { name: "writer.py", sections: ["How attention writes the next word"] },
      {
        beside: "transformer_lesson_numbers.py",
        sections: [
          "From one head to the transformer block",
          "Where word order comes from",
          "Why it is fast or slow",
          "Check your understanding",
        ],
      },
    ],
  },
];

const FENCE = /^```([^\n`]*)\n([\s\S]*?)^```[ \t]*$/gmu;
// A number such as 0.029 or 16,777,216, not the digits of a name such as python3 or W₂.
const NUMBER = /(?<![\p{L}\p{N}._])[-−]?(?:(?:\d{1,3}(?:,\d{3})+(?!\d)|\d+)(?:\.\d+)?|inf\b|∞)/gu;
const INFINITY = /^[-−](?:inf|∞)$/u;

const numbersOf = (text) => (text.match(NUMBER) || []).map((number) => (INFINITY.test(number) ? "-inf" : number.replace("−", "-").replaceAll(",", "")));
const keyOf = (numbers) => numbers.map(Number).map((number, index) => (Number.isNaN(number) ? numbers[index] : number)).join(" ");
const listsOf = (text, brackets = /\[([^[\]]*)\]/gu) => [...text.matchAll(brackets)].map((match) => match[1])
  .filter((list) => list.split(",").every((cell) => numbersOf(cell).length === 1 && !cell.replace(NUMBER, "").trim()));

/** Shapes such as (1, 3, 8), which a sentence puts in round brackets. */
const shapesOf = (text) => listsOf(text, /\(([^()]*,[^()]*)\)/gu);

/** The runs of two or more cells in a table row that hold a number and nothing else. */
const runsOf = (row) => row.split("|").reduce((runs, cell) => {
  if (numbersOf(cell).length === 1 && !cell.replace(NUMBER, "").trim()) runs.at(-1).push(cell.trim());
  else runs.push([]);
  return runs;
}, [[]]).filter((run) => run.length > 1).map((run) => run.join(", "));

/** The text under a `##` heading, whatever its number, or null. Of the blocks, only diagrams stay. */
const sectionOf = (source, title) => {
  const parts = source.replace(FENCE, (block, language, text) => (language.trim() === "mermaid" ? text : "")).split(/^## /mu).slice(1);
  const found = parts.find((part) => part.split("\n")[0].replace(/^\d+\.\s+/u, "").trim() === title);
  return found === undefined ? null : found.slice(found.indexOf("\n") + 1);
};

/** What a reader reads: no headings, no list markers, no links, and no "section 3" or "Python 3". */
const proseOf = (section) => section
  .replace(/^#{3,}\s.*$/gmu, "")
  .replace(/^\s*\d+\.\s/gmu, "")
  .replace(/\[[^\]]*\]\([^)]*\)/gu, "")
  .replace(/\b(?:sections?|steps?|parts?|chapters?|python)\s+[\d.]*\d(?:\s+(?:to|and)\s+\d+)?/giu, "");

/** The value of "0.5 · 1 + ln 2", or null for words, lists and parts of a longer formula. */
const valueOf = (written, before, after) => {
  const text = written.replace(/\s\($/u, " "); // a bracket such as "= 0.974. (In Python"
  const sum = text.trim().replace(/[.,]+$/u, "").replace(/(?<=\d),(?=\d{3}(?!\d))/gu, "");
  const isPart = /^(?:[+·×/]|− )|[+−·×/]$/u.test(sum) || /(?:log|exp|sin|cos|√)\s*$/u.test(before)
    || (/^\S/u.test(text) && /\S$/u.test(before)) || (/\S$/u.test(text) && /^\S/u.test(after));
  if (isPart || !/^[\d.()+−·×/ ]*\d[\d.()+−·×/ ]*$/u.test(sum.replaceAll("ln", ""))) return null;
  const code = sum.replaceAll("−", "-").replace(/[·×]/gu, "*").replace(/ln\s*([\d.]+)/gu, "ln($1)").replaceAll("ln", "Math.log");
  try {
    return Function(`return ${code}`)();
  } catch {
    return null; // such as a bracket that opens further left
  }
};

/** Lines that end in an operator or "=" joined with the next, which goes on with the calculation. */
const joined = (prose) => prose.replace(/([+−·×/=])[ \t]*\n(?:>[ \t]*)?/gu, "$1 ");

/** Calculations whose two sides differ by more than rounded numbers explain. */
const wrongCalculations = (prose) => joined(prose).split("\n").flatMap((line) => line.split("=").flatMap((left, index, sides) => {
  if (index + 1 === sides.length) return [];
  const [leftSum] = left.match(/(?:[\d.,()+−·×/ ]|(?<!\p{L})ln(?!\p{L}))*$/u);
  const [rightSum] = sides[index + 1].match(/^(?:[\d.,()+−·×/ ]|ln(?!\p{L}))*/u);
  const a = valueOf(leftSum, left.slice(0, left.length - leftSum.length), "");
  const b = valueOf(rightSum, "", sides[index + 1].slice(rightSum.length));
  if (a === null || b === null || Math.abs(a - b) <= 0.002 * Math.max(1, Math.abs(a), Math.abs(b))) return [];
  return [`${leftSum.trim()} = ${rightSum.trim()}`];
}));

const run = (program, python, timeout) => {
  const result = spawnSync(python, ["-I", "-"], { input: program, encoding: "utf8", timeout, killSignal: "SIGKILL" });
  if (result.error?.code === "ENOENT") return { problem: `${python} was not found. Install Python 3 and try again: the lesson's program runs on it.` };
  if (result.error?.code === "ETIMEDOUT") return { problem: `the program did not finish within ${timeout / 1000} seconds.` };
  if (result.error) return { problem: `the program could not be started: ${result.error.message}` };
  if (result.status !== 0) return { problem: `the program stopped with an error: ${result.stderr.trim().split("\n").at(-1)}` };
  return { output: result.stdout.trimEnd() };
};

/** Where the lesson shows something else than its program prints, and what that program vouches for. */
const compare = (fences, { name, text }, python, timeout) => {
  const at = fences.findIndex((fence) => fence.language === "python" && fence.text.startsWith(`# ${name}`));
  if (!text && at < 0) return { problem: `there is no program that begins with “# ${name}”.` };
  const program = text || fences[at].text;
  const { output, problem } = run(program, python, timeout);
  if (problem) return { problem };

  const printed = output.split("\n");
  const code = program.replace(/"[^"\n]*"/gu, "");
  const proof = {
    rows: new Set([...printed, ...listsOf(program)].map((row) => keyOf(numbersOf(row)))),
    known: new Set([...numbersOf(output), ...numbersOf(code)].map((number) => keyOf([number]))),
  };
  if (text) return { proof };
  const shown = fences.slice(at + 1).find(({ language }) => language === "text")?.text.trimEnd().split("\n") || [];
  for (let line = 0; line < Math.max(shown.length, printed.length); line += 1) {
    if (shown[line] !== printed[line]) {
      return { proof, problem: `the program prints “${printed[line] ?? "nothing more"}” where the lesson shows “${shown[line] ?? "nothing more"}”.` };
    }
  }
  return { proof };
};

/** One sentence for each place where the lesson and its programs disagree. */
export const lessonProblems = (source, { programs, python = "python3", timeout = 60_000 }) => {
  const fences = [...source.matchAll(FENCE)].map(([, language, text]) => ({ language: language.trim(), text }));
  const problems = [];
  const proofs = new Map();
  for (const program of programs) {
    const { proof, problem } = compare(fences, program, python, timeout);
    if (problem) problems.push(problem);
    if (proof) for (const title of program.sections) proofs.set(title, [...(proofs.get(title) || []), proof]);
  }

  for (const [title, vouching] of proofs) {
    const section = sectionOf(source, title);
    if (section === null) {
      problems.push(`there is no section “${title}”.`);
      continue;
    }
    const prose = proseOf(section);
    for (const number of new Set(prose.match(NUMBER) || [])) {
      if (!vouching.some(({ known }) => known.has(keyOf(numbersOf(number))))) problems.push(`“${title}” says ${number}, which its program neither holds nor prints.`);
    }
    for (const calculation of wrongCalculations(prose)) problems.push(`“${title}” calculates ${calculation}, which is not right.`);
    const tableRows = prose.split("\n").filter((line) => line.startsWith("|"));
    for (const list of [...listsOf(prose), ...shapesOf(prose), ...tableRows.flatMap(runsOf)]) {
      if (!vouching.some(({ rows }) => rows.has(keyOf(numbersOf(list))))) problems.push(`“${title}” shows ${list}, which is no line of its program or the output.`);
    }
  }
  return problems;
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(import.meta.dirname, "..");
  const copy = process.argv[2];
  const lessons = LESSONS.filter(({ file }) => !copy || basename(file) === basename(copy));
  if (!lessons.length) {
    console.error(`Lesson code audit failed: ${basename(copy)} has the name of no lesson in the list.`);
    process.exit(1);
  }
  const problems = lessons.flatMap(({ file, programs }) => {
    const path = copy ? resolve(copy) : resolve(root, file);
    const withText = programs.map(({ beside, ...program }) => (
      beside ? { ...program, text: readFileSync(resolve(import.meta.dirname, beside), "utf8") } : program));
    return lessonProblems(readFileSync(path, "utf8"), { programs: withText }).map((problem) => `${file}: ${problem}`);
  });
  if (problems.length) {
    console.error(`Lesson code audit failed:\n${problems.map((problem) => `- ${problem}`).join("\n")}`);
    process.exit(1);
  }
  const ran = lessons.reduce((sum, { programs }) => sum + programs.length, 0);
  console.log(`Lesson code audit passed. Programs run and compared with their lessons: ${ran}`);
}
