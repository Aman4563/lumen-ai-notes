const MERMAID_LANGUAGE_ALIASES = new Set(["mermaid", "mermaid-js", "mmd"]);
const MERMAID_TYPED_FENCES = new Set(["diagram", "flowchart"]);
const MERMAID_HEADER_PATTERN = /^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b|^(?:sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|architecture-beta)\b/u;
const FLOWCHART_DIRECTION_PATTERN = /^(?:TB|TD|BT|RL|LR)\b/u;
const MAX_DIAGRAMS_PER_SURFACE = 16;
const MAX_DEFINITION_CHARACTERS = 30_000;
const SAFE_FONT_FAMILY = "-apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
const sourceByNode = new WeakMap();
let mermaidImportPromise = null;
let renderQueue = Promise.resolve();
let renderSequence = 0;
let themeObserver = null;
let themeMediaQuery = null;
let observedTheme = null;
const themeSubscribers = new Set();

const normalizeLineEndings = (value) => String(value ?? "").replace(/\r\n?/g, "\n");

const firstDiagramLine = (definition) => {
  const lines = normalizeLineEndings(definition).split("\n");
  let inFrontmatter = false;
  let frontmatterSeen = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!frontmatterSeen && trimmed === "---") {
      inFrontmatter = true;
      frontmatterSeen = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") inFrontmatter = false;
      continue;
    }
    if (trimmed.startsWith("%%")) continue;
    return trimmed;
  }
  return "";
};

/**
 * Returns a normalized Mermaid definition when a fenced Markdown block is
 * explicitly Mermaid-compatible. Ambiguous `diagram`/`flowchart` aliases are
 * accepted only when their content has a Mermaid header, so ordinary code is
 * never silently executed as a diagram.
 */
export const mermaidDefinitionForFence = (language, source) => {
  const normalizedLanguage = String(language || "").trim().toLocaleLowerCase().split(/[\s,{]/u, 1)[0];
  let definition = normalizeLineEndings(source).trim();
  if (!definition) return "";
  if (normalizedLanguage === "flowchart" && FLOWCHART_DIRECTION_PATTERN.test(firstDiagramLine(definition))) {
    definition = `flowchart ${definition}`;
  }
  if (MERMAID_LANGUAGE_ALIASES.has(normalizedLanguage)) return definition;
  if (MERMAID_TYPED_FENCES.has(normalizedLanguage) && MERMAID_HEADER_PATTERN.test(firstDiagramLine(definition))) return definition;
  return "";
};

const codePointText = (value) => (Number.isSafeInteger(value) && value >= 0 && value <= 0x10ffff ? String.fromCodePoint(value) : "");
// Anything a browser could resolve to another host: a web scheme (a special
// scheme needs no slashes), a network-path `//` or `\\`, and any backslash,
// which is how YAML, JSON and CSS escapes spell those characters. CSS url(),
// image-set() and @import are refused even when relative.
const RESOURCE_SYNTAX = /(?:https?|ftp|wss?|file):|\/\/|\\|url\s*\(|image-set|@import/iu;

/**
 * True when a Mermaid definition written by the model could name a resource
 * the browser would fetch while drawing it (issue #81): a flowchart node's
 * `@{ img: … }`, a sequence actor's `properties` icon, or a CSS url() in a
 * classDef. Mermaid fetches these as it lays the diagram out, before any SVG
 * sanitizer runs, so such a diagram is shown as its source instead.
 * Numeric entities (`&#58;`, Mermaid's own `#58;`) are decoded first, and
 * tabs and line breaks, which a URL parser drops, are removed.
 */
export const mermaidDefinitionNamesResource = (definition) => RESOURCE_SYNTAX.test(String(definition ?? "")
  .replace(/&#x([\da-f]{1,6});?/giu, (_match, hex) => codePointText(Number.parseInt(hex, 16)))
  .replace(/&?#(\d{1,7});?/gu, (_match, decimal) => codePointText(Number(decimal)))
  .replace(/[\t\n\r]/gu, ""));

// The keys Mermaid's own defaults already protect, plus the ones a directive
// could use to reach CSS or HTML. Used when Mermaid does not expose its
// default configuration.
const LOCKED_CONFIG_KEYS = Object.freeze([
  "secure", "securityLevel", "startOnLoad", "maxTextSize", "suppressErrorRendering", "maxEdges",
  "theme", "themeVariables", "themeCSS", "fontFamily", "altFontFamily", "fontSize", "htmlLabels",
  "darkMode", "look", "layout", "markdownAutoWrap", "wrap", "flowchart", "sequence", "class", "state",
  "er", "gantt", "journey", "timeline", "mindmap", "kanban", "gitGraph", "c4", "requirement",
  "architecture", "block", "packet", "pie", "quadrantChart", "xyChart", "sankey", "radar",
]);

// Flowchart settings for a diagram too wide for its place. Shorter label lines
// narrow it further, but can split a long word (see splitsWords).
const TIGHT_SPACING = Object.freeze({ nodeSpacing: 12, rankSpacing: 30, padding: 8 });
const SHORT_LINES = Object.freeze({ ...TIGHT_SPACING, wrappingWidth: 150 });

/**
 * Site configuration for one render. A diagram can override site settings
 * with an `%%{init: …}%%` directive or a frontmatter `config:` block, and
 * Mermaid applies neither to a key listed in `secure`. For a diagram the
 * model wrote every key is secure, so a directive cannot set fontFamily or
 * themeCSS (both reach the SVG's <style>, where a url() loads) or turn
 * htmlLabels back on (an HTML label's <img> loads while Mermaid measures it).
 * Learner diagrams keep Mermaid's defaults.
 */
export const mermaidSiteConfig = ({ theme, modelAuthored = false, defaultConfig, spacing } = {}) => ({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
  theme,
  fontFamily: SAFE_FONT_FAMILY,
  htmlLabels: false,
  maxTextSize: MAX_DEFINITION_CHARACTERS,
  maxEdges: 300,
  logLevel: "fatal",
  flowchart: { htmlLabels: false, useMaxWidth: true, ...spacing },
  sequence: { useMaxWidth: true },
  ...(modelAuthored ? { secure: [...new Set([...LOCKED_CONFIG_KEYS, ...Object.keys(defaultConfig || {})])] } : {}),
});

/** A diagram the untrusted Markdown profile emitted. */
const isModelDiagram = (node) => node?.dataset?.diagramAuthor === "model";

const DIAGRAM_KINDS = [
  [/^(?:flowchart|graph)\b/u, "Flowchart"],
  [/^sequenceDiagram\b/u, "Sequence diagram"],
  [/^classDiagram/u, "Class diagram"],
  [/^stateDiagram/u, "State diagram"],
  [/^erDiagram\b/u, "Entity relationship diagram"],
  [/^journey\b/u, "User journey"],
  [/^gantt\b/u, "Gantt chart"],
  [/^pie\b/u, "Pie chart"],
  [/^mindmap\b/u, "Mind map"],
  [/^timeline\b/u, "Timeline"],
];
const MAX_DESCRIPTION_CHARACTERS = 700;
const SKIPPED_LINE = /^(?:%%|classDef\b|class\b|style\b|linkStyle\b|click\b|subgraph\b|end\b|direction\b|note\b|autonumber\b|participant\b|actor\b|activate\b|deactivate\b|loop\b|alt\b|else\b|opt\b|par\b|and\b|rect\b|title\b|accTitle\b|accDescr\b)/u;
// An id followed by one Mermaid node shape, each closed by its own bracket:
// ((..)) [[..]] [(..)] ([..]) {{..}} [/..] [\..] [..] (..) {..} >..]
const NODE_DECLARATION = /([A-Za-z0-9_][\w-]*)\s*(?:\(\(([^)\n]*)\)\)|\[\[([^\]\n]*)\]\]|\[\(([^)\n]*)\)\]|\(\[([^\]\n]*)\]\)|\{\{([^}\n]*)\}\}|\[[/\\]([^\]\n]*?)[/\\]\]|\[("[^"\n]*"|[^\]\n]*)\]|\(("[^"\n]*"|[^)\n]*)\)|\{("[^"\n]*"|[^}\n]*)\}|>([^\]\n]*)\])/gu;
const FLOW_EDGE = /\s*(<?(?:-{2,}|={2,}|-\.+-|~{3,})[>xo]?)\s*(?:\|([^|]*)\|)?\s*/u;

const cleanLabel = (value) => String(value || "")
  .replace(/"/gu, "")
  .replace(/<br\s*\/?>/giu, " ")
  .replace(/<[^>]*>/gu, "")
  .replace(/[`*]/gu, "")
  .replace(/\s+/gu, " ")
  .trim();

const describeEdges = (edges) => {
  const parts = [];
  let path = null;
  for (const edge of edges) {
    if (path && !edge.label && !path.closed && path.nodes.at(-1) === edge.from) {
      path.nodes.push(edge.to);
      continue;
    }
    path = { nodes: [edge.from, edge.to], label: edge.label, closed: Boolean(edge.label) };
    parts.push(path);
  }
  return parts.map((part) => `${part.nodes.join(" → ")}${part.label ? ` (${part.label})` : ""}`);
};

const flowchartParts = (lines) => {
  const labels = new Map();
  const order = [];
  const nameOf = (id) => labels.get(id) || id;
  const edges = [];
  for (const line of lines) {
    const bare = line
      .replace(/--\s+([^-|>][^>|]*?)\s+-->/gu, "-->|$1|")
      .replace(/==\s+([^=|>][^>|]*?)\s+==>/gu, "==>|$1|")
      .replace(/-\.\s+([^.|>][^>|]*?)\s+\.->/gu, "-.->|$1|")
      .replace(NODE_DECLARATION, (match, id, ...shapes) => {
        const label = shapes.slice(0, 10).find((value) => value !== undefined);
        if (!labels.has(id)) labels.set(id, cleanLabel(label) || id);
        if (!order.includes(id)) order.push(id);
        return id;
      })
      .replace(/:::[\w-]+/gu, "");
    const pieces = bare.split(FLOW_EDGE);
    if (pieces.length < 4) {
      pieces[0]?.split("&").map((id) => id.trim()).filter((id) => /^[\w-]+$/u.test(id)).forEach((id) => { if (!order.includes(id)) order.push(id); });
      continue;
    }
    for (let index = 0; index + 3 < pieces.length; index += 3) {
      const sources = pieces[index].split("&").map((id) => id.trim()).filter(Boolean);
      const targets = pieces[index + 3].split("&").map((id) => id.trim()).filter(Boolean);
      const label = cleanLabel(pieces[index + 2]);
      sources.forEach((from) => targets.forEach((to) => {
        [from, to].forEach((id) => { if (!order.includes(id)) order.push(id); });
        edges.push({ from, to, label });
      }));
    }
  }
  const named = edges.map((edge) => ({ ...edge, from: nameOf(edge.from), to: nameOf(edge.to) }));
  const parts = describeEdges(named);
  const connected = new Set(edges.flatMap((edge) => [edge.from, edge.to]));
  const isolated = order.filter((id) => !connected.has(id)).map(nameOf);
  return isolated.length ? [...parts, ...isolated] : parts;
};

const sequenceParts = (lines) => {
  const aliases = new Map();
  const parts = [];
  for (const line of lines) {
    const participant = line.match(/^(?:participant|actor)\s+(\S+)(?:\s+as\s+(.+))?$/u);
    if (participant) {
      aliases.set(participant[1], cleanLabel(participant[2] || participant[1]));
      continue;
    }
    const message = line.match(/^([^-+\s][^-]*?)\s*(?:-{1,2}>>|-{1,2}>|-{1,2}x|-{1,2}\))\s*[+-]?\s*([^:]+?)\s*:\s*(.*)$/u);
    if (message) {
      const [, from, to, text] = message;
      parts.push(`${aliases.get(from.trim()) || from.trim()} to ${aliases.get(to.trim()) || to.trim()}: ${cleanLabel(text)}`);
    }
  }
  return parts;
};

const stateParts = (lines) => {
  const edges = [];
  for (const line of lines) {
    const transition = line.match(/^(\S+)\s*-->\s*([^:]+?)\s*(?::\s*(.*))?$/u);
    if (!transition) continue;
    const name = (value, fallback) => (value.trim() === "[*]" ? fallback : cleanLabel(value));
    edges.push({ from: name(transition[1], "Start"), to: name(transition[2], "End"), label: cleanLabel(transition[3]) });
  }
  return describeEdges(edges);
};

/**
 * A plain-language text alternative built from the preserved Mermaid
 * definition (never from generated SVG), e.g. "Flowchart: Parameters →
 * Forward prediction → Loss". It becomes the rendered diagram's accessible
 * name so assistive technology gets the node labels a role=img would hide.
 */
export const describeMermaidDefinition = (definition) => {
  const lines = normalizeLineEndings(definition).split("\n").map((line) => line.trim()).filter(Boolean);
  let header = "";
  let body = [];
  let inFrontmatter = false;
  for (const [index, line] of lines.entries()) {
    if (!header && index === 0 && line === "---") { inFrontmatter = true; continue; }
    if (inFrontmatter) { if (line === "---") inFrontmatter = false; continue; }
    if (line.startsWith("%%")) continue;
    if (!header) { header = line; continue; }
    body.push(line);
  }
  const kind = DIAGRAM_KINDS.find(([pattern]) => pattern.test(header))?.[1] || "Diagram";
  const sequence = kind === "Sequence diagram";
  const classes = kind === "Class diagram";
  body = body.filter((line) => (sequence && /^(?:participant|actor)\b/u.test(line)) || (classes && /^class\b/u.test(line)) || !SKIPPED_LINE.test(line));
  let parts = [];
  if (kind === "Flowchart") parts = flowchartParts(body);
  else if (sequence) parts = sequenceParts(body);
  else if (kind === "State diagram") parts = stateParts(body);
  else {
    parts = body
      .map((line) => cleanLabel(line.replace(/^class\s+/u, "").replace(/[{}]/gu, "")))
      .filter((line) => /[\p{L}\p{N}]/u.test(line));
  }
  const summary = parts.filter(Boolean).join("; ");
  const text = summary ? `${kind}: ${summary}` : kind;
  return text.length > MAX_DESCRIPTION_CHARACTERS ? `${text.slice(0, MAX_DESCRIPTION_CHARACTERS - 1).trimEnd()}…` : text;
};

export const mermaidErrorLocation = (error) => {
  const location = error?.hash?.loc || error?.loc || error?.location;
  const lineCandidate = location?.first_line ?? location?.line ?? error?.line;
  const columnCandidate = location?.first_column ?? location?.column ?? error?.column;
  const message = String(error?.message || "");
  const lineFromMessage = message.match(/\bline\s+(\d+)\b/iu)?.[1];
  const line = Number(lineCandidate ?? lineFromMessage);
  const column = Number(columnCandidate);
  return {
    line: Number.isSafeInteger(line) && line > 0 ? line : null,
    column: Number.isSafeInteger(column) && column >= 0 ? column + (location?.first_column !== undefined ? 1 : 0) : null,
  };
};

const currentMermaidTheme = () => {
  if (typeof document === "undefined") return "neutral";
  const scheme = globalThis.getComputedStyle?.(document.documentElement)?.colorScheme || document.documentElement.style.colorScheme || "";
  return /\bdark\b/iu.test(scheme) ? "dark" : "neutral";
};

const notifyThemeSubscribers = () => {
  const nextTheme = currentMermaidTheme();
  // Dialog scroll locks also change root.style. Rebuilding every diagram for
  // those changes clears visible SVGs and can interrupt an active theme render.
  if (nextTheme === observedTheme) return;
  observedTheme = nextTheme;
  themeSubscribers.forEach((listener) => listener());
};

/** One document-level observer serves every rendered answer and reader view. */
export const subscribeToMermaidTheme = (listener) => {
  if (typeof listener !== "function" || typeof document === "undefined") return () => {};
  themeSubscribers.add(listener);
  if (!themeObserver) {
    observedTheme = currentMermaidTheme();
    themeObserver = new MutationObserver(notifyThemeSubscribers);
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "style", "class"] });
    themeMediaQuery = globalThis.matchMedia?.("(prefers-color-scheme: dark)") || null;
    themeMediaQuery?.addEventListener?.("change", notifyThemeSubscribers);
  }
  return () => {
    themeSubscribers.delete(listener);
    if (themeSubscribers.size) return;
    themeObserver?.disconnect();
    themeObserver = null;
    themeMediaQuery?.removeEventListener?.("change", notifyThemeSubscribers);
    themeMediaQuery = null;
    observedTheme = null;
  };
};

const loadMermaid = async () => {
  if (!mermaidImportPromise) {
    mermaidImportPromise = import("mermaid")
      .then((module) => module.default || module)
      .catch((error) => {
        // A stale/offline chunk must be retryable after the learner reloads or
        // connectivity returns; never permanently cache a rejected import.
        mermaidImportPromise = null;
        throw error;
      });
  }
  return mermaidImportPromise;
};

const enqueueRender = (operation) => {
  const result = renderQueue.then(operation, operation);
  renderQueue = result.catch(() => {});
  return result;
};

const makeRenderId = () => {
  renderSequence = (renderSequence + 1) % Number.MAX_SAFE_INTEGER;
  const random = globalThis.crypto?.randomUUID?.().replaceAll("-", "") || Math.random().toString(36).slice(2);
  return `lumen-diagram-${renderSequence}-${random}`;
};

const abortRequested = (signal) => signal?.aborted === true;

const safeSvgElement = (svgText) => {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(String(svgText || ""), "image/svg+xml");
  if (parsed.querySelector("parsererror") || parsed.documentElement.localName !== "svg") return null;
  parsed.querySelectorAll("script, foreignObject, iframe, object, embed, link, meta, audio, video, canvas").forEach((element) => element.remove());
  parsed.querySelectorAll("*").forEach((element) => {
    // A diagram link is never kept, even to "#…": a Mermaid `click` line
    // could otherwise open an in-app route (#/read/…) from author or model
    // text. Mermaid 11.17 leaves xlink undeclared, so such diagrams fail to
    // parse today. Fragment references on other elements (<use>) stay.
    const link = element.localName === "a";
    [...element.attributes].forEach((attribute) => {
      const name = attribute.name.toLocaleLowerCase();
      if (name.startsWith("on")) element.removeAttribute(attribute.name);
      if ((name === "href" || name === "xlink:href") && (link || !attribute.value.trim().startsWith("#"))) {
        element.removeAttribute(attribute.name);
      }
    });
  });
  // Mermaid puts each line of a wrapped label in its own row, with no space
  // between them, so the text would read "Developmentdecisions". The space is
  // given no width to leave the drawing as it was laid out.
  parsed.querySelectorAll("tspan.text-outer-tspan + tspan.text-outer-tspan").forEach((row) => {
    const space = parsed.createElementNS(row.namespaceURI, "tspan");
    space.setAttribute("style", "font-size:0");
    space.textContent = " ";
    row.before(space);
  });
  return document.importNode(parsed.documentElement, true);
};

const diagramSource = (node) => {
  if (sourceByNode.has(node)) return sourceByNode.get(node);
  const source = normalizeLineEndings(node.textContent).trim();
  sourceByNode.set(node, source);
  return source;
};

const clearDiagramState = (node) => {
  const shell = node.closest(".diagram-shell");
  shell?.classList.remove("diagram-failed");
  if (shell) shell.dataset.diagramStatus = "rendering";
  node.dataset.diagramStatus = "rendering";
  node.dataset.rendering = "true";
  delete node.dataset.processed;
  node.setAttribute("aria-busy", "true");
  node.setAttribute("aria-label", "Rendering Mermaid diagram");
};

const showDiagramFailure = (node, definition, error, kind = "syntax") => {
  if (!node?.isConnected) return;
  const shell = node.closest(".diagram-shell");
  const { line, column } = mermaidErrorLocation(error);
  const diagnostic = document.createElement("div");
  diagnostic.className = "diagram-diagnostic";
  diagnostic.setAttribute("role", "alert");

  const title = document.createElement("strong");
  title.textContent = kind === "load" ? "Diagram renderer unavailable" : kind === "limit" ? "Diagram is too large to render safely" : kind === "resource" ? "Diagram not drawn" : "Diagram syntax needs attention";
  const explanation = document.createElement("p");
  const location = line ? ` near line ${line}${column ? `, column ${column}` : ""}` : "";
  explanation.textContent = kind === "load"
    ? "The Mermaid module could not be loaded. Reload after reconnecting; the original source remains available below."
    : kind === "limit"
      ? `This diagram exceeds Lumen's ${MAX_DEFINITION_CHARACTERS.toLocaleString()}-character rendering limit. Split it into smaller diagrams.`
      : kind === "resource"
        ? "This AI-written diagram names a web address or uses an escape sequence, and drawing it could load that address. Its source is under Show Mermaid source."
        : `Mermaid could not parse or draw this definition${location}. Check the diagram type, arrows, quotes, brackets, and subgraph boundaries.`;
  const details = document.createElement("details");
  const summary = document.createElement("summary");
  summary.textContent = "Show Mermaid source";
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  code.textContent = definition.slice(0, MAX_DEFINITION_CHARACTERS);
  pre.append(code);
  details.append(summary, pre);
  const actions = document.createElement("div");
  actions.className = "diagram-diagnostic-actions";
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "button secondary";
  retry.dataset.diagramAction = "retry";
  retry.textContent = "Retry diagram";
  retry.addEventListener("click", () => {
    if (!node.isConnected) return;
    node.textContent = definition;
    void renderMermaidDiagrams(shell || node.parentElement || node);
  });
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "button secondary";
  copy.dataset.diagramAction = "copy";
  copy.textContent = "Copy source";
  const copyStatus = document.createElement("span");
  copyStatus.setAttribute("role", "status");
  copyStatus.setAttribute("aria-live", "polite");
  copy.addEventListener("click", async () => {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(definition);
        copied = true;
      } else {
        const field = document.createElement("textarea");
        field.value = definition;
        field.setAttribute("readonly", "");
        field.style.position = "fixed";
        field.style.opacity = "0";
        document.body.append(field);
        field.select();
        copied = document.execCommand("copy");
        field.remove();
      }
    } catch {
      copied = false;
    }
    copy.textContent = copied ? "Copied" : "Copy failed";
    copyStatus.textContent = copied ? "Mermaid source copied." : "Copy failed. Expand the source and copy it manually.";
    globalThis.setTimeout?.(() => {
      if (copy.isConnected) copy.textContent = "Copy source";
    }, 1_500);
  });
  actions.append(retry, copy, copyStatus);
  diagnostic.append(title, explanation, actions, details);
  node.replaceChildren(diagnostic);
  node.dataset.diagramStatus = "error";
  delete node.dataset.rendering;
  delete node.dataset.processed;
  node.removeAttribute("aria-busy");
  node.setAttribute("aria-label", title.textContent);
  if (shell) {
    shell.classList.remove("diagram-failed");
    shell.dataset.diagramStatus = "error";
  }
};

// Mermaid draws 16px labels. Below this fit scale (about 11.5px on screen)
// they stop being legible, so a diagram never shrinks past this share of its
// natural width. It is never drawn larger than its natural width either.
const READABLE_DIAGRAM_SCALE = 0.72;

export const readableDiagramWidth = (naturalWidth) => Math.round((Number(naturalWidth) || 0) * READABLE_DIAGRAM_SCALE);

const TURNED_DIRECTIONS = { LR: "TB", RL: "BT", TB: "LR", TD: "LR", BT: "RL" };
const FLOWCHART_HEADER = /^([ \t]*(?:flowchart|graph)[ \t]+)(TB|TD|BT|RL|LR)\b/mu;

/** The same flowchart drawn along the other axis, or "" for other diagrams. */
export const turnedFlowchart = (definition) => {
  const source = String(definition ?? "");
  if (!FLOWCHART_HEADER.test(source)) return "";
  return source.replace(FLOWCHART_HEADER, (_match, header, direction) => `${header}${TURNED_DIRECTIONS[direction]}`);
};

// A flowchart too wide for its place is drawn again, in this order: compact,
// then compact along the other axis. Each extra drawing costs as much as the
// first, so the list is short.
const DIAGRAM_LAYOUTS = Object.freeze([
  Object.freeze({ turned: false, compact: false }),
  Object.freeze({ turned: false, compact: true }),
  Object.freeze({ turned: true, compact: true }),
]);
// Compact spacing rarely saves more than this share of a drawing's width.
const MOST_COMPACTION = 0.6;

/**
 * Which layout to show, given the natural widths measured so far in
 * DIAGRAM_LAYOUTS order: the first that fits at a readable size, or once all
 * are measured the narrowest, which scrolls the least. -1 asks for the next
 * measurement. A width of 0 marks a layout that could not be drawn.
 */
export const pickDiagramLayout = (widths, availableWidth) => {
  const fits = widths.findIndex((width) => width > 0 && readableDiagramWidth(width) <= availableWidth);
  if (fits >= 0) return fits;
  if (widths.length < DIAGRAM_LAYOUTS.length) return -1;
  return Math.max(0, widths.indexOf(Math.min(...widths.filter((width) => width > 0))));
};

const labelWords = (svgText) => Array.from(svgText.matchAll(/>([^<>]+)<\/tspan>/gu), (match) => match[1].trim().split(/\s+/u)).flat().filter(Boolean);

/** True when a drawing breaks a label word that the authored one kept whole. */
export const splitsWords = (authoredSvg, svg) => {
  const words = new Set(labelWords(authoredSvg));
  return labelWords(svg).some((word) => !words.has(word));
};

const naturalWidthOf = (svgText) => Number(/<svg\b[^>]*?\sviewBox="\s*\S+\s+\S+\s+([\d.]+)/u.exec(svgText)?.[1]) || 0;

// The width a drawing can take inside its node: 0 while the node is hidden.
const availableDiagramWidth = (node) => {
  const style = globalThis.getComputedStyle?.(node);
  return Math.max(0, (node.clientWidth || 0) - (Number.parseFloat(style?.paddingLeft) || 0) - (Number.parseFloat(style?.paddingRight) || 0));
};

/** True when a resize has changed which layout a drawn flowchart needs. */
export const diagramNeedsRefit = (node) => {
  const widths = node.dataset.diagramWidths?.split(",").map(Number);
  const availableWidth = availableDiagramWidth(node);
  if (!widths || !availableWidth || node.dataset.diagramStatus !== "rendered") return false;
  return pickDiagramLayout(widths, availableWidth) !== Number(node.dataset.diagramLayout);
};

// Short label lines save the most width. Where they would split a word, only
// the spacing is tightened. "" when the drawing fails: the authored one scrolls.
const drawCompact = async (mermaid, definition, config, authoredSvg) => {
  for (const spacing of [SHORT_LINES, TIGHT_SPACING]) {
    try {
      mermaid.initialize(mermaidSiteConfig({ ...config, spacing }));
      const { svg } = await mermaid.render(makeRenderId(), definition);
      if (!splitsWords(authoredSvg, svg)) return svg;
    } catch {
      return "";
    }
  }
  return "";
};

// Draws a diagram, trying other flowchart layouts only when it does not fit.
const drawDiagram = async (mermaid, node, definition, config) => {
  delete node.dataset.diagramWidths;
  delete node.dataset.diagramLayout;
  const availableWidth = availableDiagramWidth(node);
  const turned = turnedFlowchart(definition);
  mermaid.initialize(mermaidSiteConfig(config));
  const { svg } = await mermaid.render(makeRenderId(), definition);
  if (!turned || !availableWidth) {
    // A hidden flowchart is measured when a resize gives it a width.
    if (turned) Object.assign(node.dataset, { diagramWidths: String(naturalWidthOf(svg)), diagramLayout: "0" });
    return svg;
  }
  const drawings = [svg];
  const widths = [naturalWidthOf(svg)];
  let choice = pickDiagramLayout(widths, availableWidth);
  while (choice < 0) {
    const layout = DIAGRAM_LAYOUTS[widths.length];
    const hopeless = !layout.turned && readableDiagramWidth(widths[0] * MOST_COMPACTION) > availableWidth;
    const drawing = hopeless ? "" : await drawCompact(mermaid, layout.turned ? turned : definition, config, svg);
    drawings.push(drawing);
    widths.push(naturalWidthOf(drawing));
    choice = pickDiagramLayout(widths, availableWidth);
  }
  Object.assign(node.dataset, { diagramWidths: widths.join(","), diagramLayout: String(choice) });
  return drawings[choice];
};

const showRenderedDiagram = (node, svgText, definition = "") => {
  if (!node?.isConnected) return false;
  const svg = safeSvgElement(svgText);
  if (!svg) return false;
  const naturalWidth = Number(svg.viewBox?.baseVal?.width) || Number.parseFloat(svg.getAttribute("viewBox")?.split(/[\s,]+/u)[2]) || 0;
  if (naturalWidth > 0) svg.style.setProperty("--diagram-readable-width", `${readableDiagramWidth(naturalWidth)}px`);
  node.replaceChildren(svg);
  node.dataset.diagramRenderCount = String((Number(node.dataset.diagramRenderCount) || 0) + 1);
  node.dataset.diagramStatus = "rendered";
  node.dataset.processed = "true";
  delete node.dataset.rendering;
  node.removeAttribute("aria-busy");
  node.setAttribute("aria-label", describeMermaidDefinition(definition));
  const shell = node.closest(".diagram-shell");
  shell?.classList.remove("diagram-failed");
  if (shell) shell.dataset.diagramStatus = "rendered";
  return true;
};

/**
 * Lazily and serially renders every Mermaid block in one Markdown surface.
 * Mermaid configuration is global, so serialization prevents two surfaces or
 * themes from racing each other's initialization. Aborted/stale renders never
 * write into a replaced React subtree.
 */
export const renderMermaidDiagrams = (root, {
  signal,
  theme,
  importer = loadMermaid,
} = {}) => {
  if (!root?.querySelectorAll || abortRequested(signal)) return Promise.resolve({ rendered: 0, failed: 0, skipped: 0 });
  const nodes = [...root.querySelectorAll(".diagram-shell > .mermaid")].slice(0, MAX_DIAGRAMS_PER_SURFACE);
  if (!nodes.length) return Promise.resolve({ rendered: 0, failed: 0, skipped: 0 });
  nodes.forEach(clearDiagramState);
  return enqueueRender(async () => {
    if (abortRequested(signal)) return { rendered: 0, failed: 0, skipped: nodes.length };
    let mermaid;
    try {
      mermaid = await importer();
    } catch (error) {
      if (!abortRequested(signal)) nodes.forEach((node) => showDiagramFailure(node, diagramSource(node), error, "load"));
      return { rendered: 0, failed: abortRequested(signal) ? 0 : nodes.length, skipped: abortRequested(signal) ? nodes.length : 0 };
    }
    if (abortRequested(signal)) return { rendered: 0, failed: 0, skipped: nodes.length };

    const renderTheme = theme || currentMermaidTheme();

    let rendered = 0;
    let failed = 0;
    let skipped = 0;
    for (const node of nodes) {
      if (abortRequested(signal) || !root.isConnected || !node.isConnected) {
        skipped += 1;
        continue;
      }
      const definition = diagramSource(node);
      if (!definition || definition.length > MAX_DEFINITION_CHARACTERS) {
        showDiagramFailure(node, definition, null, "limit");
        failed += 1;
        continue;
      }
      // The untrusted profile already shows a resource-naming model diagram
      // as code; this check also covers markup that did not pass through it.
      const modelAuthored = isModelDiagram(node);
      if (modelAuthored && mermaidDefinitionNamesResource(definition)) {
        showDiagramFailure(node, definition, null, "resource");
        failed += 1;
        continue;
      }
      // Restore the original definition before each render. This is essential
      // after a theme change: textContent of the existing SVG is not Mermaid.
      node.textContent = definition;
      try {
        const svg = await drawDiagram(mermaid, node, definition, { theme: renderTheme, modelAuthored, defaultConfig: mermaid.mermaidAPI?.defaultConfig });
        if (abortRequested(signal) || !root.isConnected || !node.isConnected) {
          skipped += 1;
          continue;
        }
        if (!showRenderedDiagram(node, svg, definition)) throw new Error("Mermaid returned invalid SVG");
        rendered += 1;
      } catch (error) {
        if (abortRequested(signal) || !root.isConnected || !node.isConnected) {
          skipped += 1;
          continue;
        }
        showDiagramFailure(node, definition, error);
        failed += 1;
      }
    }
    return { rendered, failed, skipped };
  });
};

export const MERMAID_RENDER_LIMITS = Object.freeze({
  diagramsPerSurface: MAX_DIAGRAMS_PER_SURFACE,
  definitionCharacters: MAX_DEFINITION_CHARACTERS,
});
