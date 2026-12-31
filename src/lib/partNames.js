/** Next to its number, a Part's title goes without the "Part 1 — " in front. */
export const partName = (title) => String(title || "").replace(/^Part \d+\s+[—-]\s+/, "");

/** A Part where its number and name stand together: "20 · Reinforcement Learning". */
export const partLabel = (number, title) => `${number} · ${partName(title)}`;

/**
 * The line under the curriculum map, whose circles show only numbers: the Part
 * with the focus or under the pointer, otherwise the one to read next. Empty
 * when that is no Part (a learner's own note, or everything read).
 */
export const mapCaption = (parts, { pointed, next }) => {
  const part = parts.find(({ partNumber }) => partNumber === (pointed ?? next));
  if (!part) return "";
  return `${pointed ? "" : "Next: "}Part ${part.partNumber}, ${partName(part.partTitle)}`;
};
