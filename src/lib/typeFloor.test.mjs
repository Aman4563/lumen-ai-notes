import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

// Nothing to read is smaller than 12px: every size in the stylesheets is
// worked out at its least. A size in em follows the text around it, so one
// under 1em names the floor itself. Left out by name: the scripts of a
// formula and the words in a drawing, which scale with the whole. KaTeX and
// Mermaid set those, not these files.
const FLOOR = 12;
const ROOT = 16;
const SMALLEST_READING_SIZE = 0.85;
const SRC = new URL("../", import.meta.url);
// The narrowest screen is 320px wide.
const PIXELS = { px: 1, pt: 4 / 3, rem: ROOT, vw: 3.2 };

const argumentsOf = (list) => {
  const found = [""];
  let depth = 0;
  for (const sign of list) {
    if (sign === "(") depth += 1;
    if (sign === ")") depth -= 1;
    if (sign === "," && depth === 0) found.push("");
    else found[found.length - 1] += sign;
  }
  return found.map((one) => one.trim());
};

// The least a size can come to, in pixels; Infinity for one that is never
// smaller than the text around it.
const least = (size) => {
  const value = size.trim();
  const [, name, inner] = value.match(/^([a-z-]+)\((.*)\)$/s) || [];
  if (name === "max") return Math.max(...argumentsOf(inner).map(least));
  if (name === "min") return Math.min(...argumentsOf(inner).map(least));
  if (name === "clamp") return least(argumentsOf(inner)[0]);
  // The learner's text size: a length times --font-scale.
  if (name === "calc" && inner.includes("--font-scale")) return least(inner.split("*")[0]) * SMALLEST_READING_SIZE;
  if (name === "var") return argumentsOf(inner).length > 1 ? least(argumentsOf(inner).slice(1).join(",")) : SIZES[argumentsOf(inner)[0]] ?? 0;
  if (["inherit", "initial", "unset", "0"].includes(value)) return Infinity;
  const [, number, unit] = value.match(/^(\d*\.?\d+)([a-z%]+)$/) || [];
  if (unit in PIXELS) return Number(number) * PIXELS[unit];
  if (unit === "em" || unit === "%") return Number(number) * (unit === "%" ? 0.01 : 1) >= 1 ? Infinity : 0;
  return 0;
};

// Comments go, their line breaks stay, so a finding names its line.
// On-device Lite's own two are not held to it yet.
const NOT_YET = ["phone-local-ai-tutor.css", "phone-local-ai.css"];
const sheets = readdirSync(SRC, { recursive: true }).filter((name) => name.endsWith(".css") && !NOT_YET.includes(name)).sort()
  .map((name) => ({ name, css: readFileSync(new URL(name, SRC), "utf8").replace(/\/\*.*?\*\//gs, (comment) => comment.replace(/[^\n]/g, " ")) }));
const SIZES = {};
for (const { css } of sheets) {
  for (const [, name, value] of css.matchAll(/(--reader-(?:size|text)):\s*([^;}]+)/g)) SIZES[name] = Math.min(SIZES[name] ?? Infinity, least(value));
}

const sizesIn = (css) => [...css.matchAll(/(?<![\w-])(font-size|font)\s*:\s*([^;}]+)/g)].flatMap(({ 1: property, 2: text, index }) => {
  const value = text.replace("!important", "").trim();
  // In the shorthand the size stands right before the line height or the family.
  const size = property === "font-size" ? value : value.match(/(?:^|\s)((?:max|min|clamp|calc)\(.*?\)|\d*\.?\d+(?:px|pt|rem|em|%))(?=\/|\s)/)?.[1];
  return size ? [{ size, line: css.slice(0, index).split("\n").length }] : [];
});

test("the least a size comes to is worked out as a browser does", () => {
  const pixels = { "0.75rem": 12, ".72rem": 11.52, "11px": 11, "12pt": 16, "0.8em": 0, "1.05em": Infinity, "max(0.75rem, 0.77em)": 12, "min(2.35rem, 11px)": 11, "clamp(1.25rem, 4vw, 1.65rem)": 20, "calc(1rem * var(--font-scale, 1))": 13.6, "var(--unknown, 10px)": 10, "var(--unknown)": 0, inherit: Infinity };
  assert.deepEqual(Object.fromEntries(Object.keys(pixels).map((size) => [size, Number(least(size).toFixed(2))])), pixels);
  assert.deepEqual(sizesIn(".a { font: 700 0.7rem/1.5 serif; }\n.b { font-size: 11px !important }\n.c { font: inherit; }"), [{ size: "0.7rem", line: 1 }, { size: "11px", line: 2 }]);
  assert.ok(SIZES["--reader-size"] >= FLOOR && SIZES["--reader-text"] >= FLOOR, `the lecture's own text comes to ${JSON.stringify(SIZES)}`);
});

test("no stylesheet sets a text under 12px", () => {
  const sizes = sheets.flatMap(({ name, css }) => sizesIn(css).map((size) => ({ name, ...size })));
  assert.ok(sizes.length > 400, `only ${sizes.length} sizes were read`);
  const small = sizes.filter(({ size }) => least(size) < FLOOR);
  assert.equal(small.length, 0, `${small.length} sizes come under ${FLOOR}px:\n${small.map(({ name, line, size }) => `${name}:${line} ${size}`).join("\n")}`);
});
