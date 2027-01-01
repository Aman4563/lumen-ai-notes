import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import contentIndex from "../src/generated/content-index.json" with { type: "json" };
import bodies from "../src/generated/content-search.json" with { type: "json" };
import { createMistake } from "../src/lib/mistakes.js";
import { createReviewItem } from "../src/lib/review.js";
import { searchDocuments } from "../src/lib/search.js";
import { settled, waitForTheme } from "./audit_waits.mjs";
import { clippedValueProblems, selectValueFit } from "./select_contract.mjs";

// How someone finds the way: what the first screen says and where each of its
// buttons leads, for a first visit and for a learner with progress.
const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-navigation-audit-"));
const axeSource = await readFile(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8");
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"];
const failures = [];
let axeRuns = 0;
const runtimeErrors = [];
const WIDTHS = [320, 390, 1440];

const assert = (condition, message) => {
  if (!condition) failures.push(message);
};
const same = (actual, expected, message) => assert(actual === expected, `${message}: “${actual}”, not “${expected}”`);

const chapters = contentIndex.filter((doc) => doc.partNumber > 0 && !doc.isIndex);
const partPages = contentIndex.filter((doc) => doc.partNumber > 0 && doc.isIndex);
const nameOf = (page) => page.title.replace(/^Part \d+\s+[—-]\s+/, "");
const routeOf = (id) => `#/read/${encodeURIComponent(id)}`;
const finished = (list) => Object.fromEntries(list.map((doc) => [doc.id, 1]));

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  userDataDir: profileDirectory,
  // Headless Chrome on Linux reports no mouse, and the app then names no keys.
  // Desktop pages get a fine, hovering pointer; phone pages still emulate touch.
  args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check", "--blink-settings=primaryPointerType=4,availablePointerTypes=4,primaryHoverType=2,availableHoverTypes=2"],
});

// A fresh browser profile on Home; `study` stores a learner's records first.
const openHome = async (width, study = null) => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const phone = width < 700;
  await page.setViewport({ width, height: phone ? 844 : 900, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone });
  page.on("pageerror", (error) => runtimeErrors.push(`${width}px: ${error.message}`));
  await page.goto(`${baseUrl}#/home`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".dashboard-page");
  if (study) {
    await page.evaluate((record) => new Promise((resolve, reject) => {
      const request = indexedDB.open("lumen-ai-notes", 1);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const transaction = request.result.transaction("study-data", "readwrite");
        transaction.objectStore("study-data").put(record, "profile");
        transaction.oncomplete = () => { request.result.close(); resolve(); };
        transaction.onerror = () => reject(transaction.error);
      };
    }), study);
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".dashboard-page");
  }
  return { context, page };
};

// Runs one check in its own browser profile; a crash is one more failure.
const visit = async (label, width, study, check) => {
  const { context, page } = await openHome(width, study);
  try {
    await check(page);
  } catch (error) {
    assert(false, `${label} broke: ${error.message}`);
  } finally {
    await context.close();
  }
};

const textOf = (page, selector) => page.$eval(selector, (node) => node.innerText.replace(/\s+/g, " ").trim());
const press = (page, selector) => page.$eval(selector, (node) => node.click());
const pressNamed = async (page, selector, name) => {
  const pressed = await page.$$eval(selector, (nodes, wanted) => {
    const node = nodes.find((item) => item.checkVisibility() && item.textContent.replace(/\s+/g, " ").trim() === wanted);
    node?.click();
    return Boolean(node);
  }, name);
  if (!pressed) throw new Error(`no ${selector} says “${name}”`);
};
const arrived = (page, hash) => page.waitForFunction((wanted) => location.hash === wanted, { timeout: 10_000 }, hash).then(() => true, () => false);
const goHome = async (page) => {
  await page.evaluate(() => { location.hash = "#/home"; });
  await page.waitForSelector(".dashboard-page");
};
const noSidewaysScroll = async (page, where) => {
  const beyond = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert(beyond <= 1, `${where} scrolls sideways by ${beyond}px`);
};
const readableSize = async (page, where, selectors) => {
  const small = await page.evaluate((list) => list.flatMap((selector) => {
    const nodes = [...document.querySelectorAll(selector)].filter((node) => node.checkVisibility());
    if (!nodes.length) return [`${selector} is not on the page`];
    const least = Math.min(...nodes.map((node) => Number.parseFloat(getComputedStyle(node).fontSize)));
    return least < 12 ? [`${selector} is ${least}px`] : [];
  }), selectors);
  assert(small.length === 0, `${where}, text under 12px: ${small.join("; ")}`);
};

// The accessibility suite scans each screen at rest; here are the states only
// a search, a filter or a card to review shows, in light and dark.
const accessible = async (page, where) => {
  if (!await page.evaluate(() => typeof window.axe !== "undefined")) await page.evaluate(axeSource);
  for (const theme of ["paper", "dark"]) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    const themed = await waitForTheme(page, theme);
    assert(themed.ok, `${where}, ${theme}: ${themed.reason}`);
    const violations = await page.evaluate(async (tags) => {
      const { violations: found } = await window.axe.run(document, { runOnly: { type: "tag", values: tags }, resultTypes: ["violations"] });
      return found.flatMap(({ id, nodes }) => nodes.map((node) => `${id} on ${node.target.join(" ")}`));
    }, AXE_TAGS);
    axeRuns += 1;
    assert(violations.length === 0, `${where}, ${theme}: axe ${violations.join("; ")}`);
  }
};

const HERO = ".welcome-block .button";
const CARD = ".continue-card .button";
const TILE = ".today-widget--wide";
const LEARNERS = [
  { who: "a first visit", study: null, hero: "Start learning", heroOpens: chapters[0], card: "Open Chapter 1", tile: "Browse the library", tileOpens: null },
  { who: "a chapter half read", study: { progress: { [chapters[4].id]: 0.4 }, recent: [chapters[4].id], lastDocumentId: chapters[4].id }, hero: "Continue learning", heroOpens: chapters[4], card: "Resume lecture", tile: "Continue", tileOpens: chapters[4] },
  { who: "two chapters read", study: { progress: finished(chapters.slice(0, 2)), recent: [chapters[1].id], lastDocumentId: chapters[1].id }, hero: "Continue learning", heroOpens: chapters[2], card: "Open Chapter 3", tile: "Browse the library", tileOpens: null },
  { who: "everything read", study: { progress: finished(chapters), recent: [chapters.at(-1).id], lastDocumentId: chapters.at(-1).id }, hero: "Browse the library", heroOpens: null, card: "Start lecture", tile: "Browse the library", tileOpens: null },
];

// The first screen says what this is, and its three doors agree with each other.
const homeChecks = async (width) => {
  for (const { who, study, hero, heroOpens, card, tile, tileOpens } of LEARNERS) {
    const at = `Home at ${width}px, ${who}`;
    await visit(at, width, study, async (page) => {
      same(await textOf(page, HERO), hero, `${at}: the main button`);
      same(await textOf(page, CARD), card, `${at}: the card's button`);
      same(await textOf(page, `${TILE} strong`), tile, `${at}: the wide tile`);
      const starts = await page.$$eval("button", (buttons) => buttons.filter((button) => button.checkVisibility() && button.textContent.trim().startsWith("Start")).map((button) => button.textContent.trim()));
      if (!study) assert(starts.length === 1, `${at}: ${starts.length} buttons start with “Start” (${starts.join(" | ")})`);
      for (const [name, selector, opens] of [["main button", HERO, heroOpens], ["wide tile", TILE, tileOpens]]) {
        await press(page, selector);
        const wanted = opens ? routeOf(opens.id) : "#/library";
        assert(await arrived(page, wanted), `${at}: the ${name} opened ${await page.evaluate(() => decodeURIComponent(location.hash))}, not ${decodeURIComponent(wanted)}`);
        await goHome(page);
      }
    });
  }

  const at = `Home at ${width}px`;
  await visit(at, width, null, async (page) => {
    same(await textOf(page, ".welcome-block p"), `A free AI and machine learning course: ${chapters.length} chapters to read, listen to and annotate. No account needed.`, `${at}: the line under the title`);
    if (width < 700) {
      const view = await page.evaluate(() => ({ text: document.querySelector(".welcome-block p").getBoundingClientRect().bottom, bar: document.querySelector(".bottom-nav").getBoundingClientRect().top }));
      assert(view.text <= view.bar, `${at}: the number of chapters is not on the first screen (${Math.round(view.text)}px, the bar starts at ${Math.round(view.bar)}px)`);
    } else {
      const labels = await page.$$eval(".orbit-label", (nodes) => nodes.map((node) => {
        const style = getComputedStyle(node);
        return { text: node.textContent, hidden: Boolean(node.closest('[aria-hidden="true"]')), plain: Number.parseFloat(style.borderTopWidth) === 0 && style.boxShadow === "none" && style.backgroundColor === "rgba(0, 0, 0, 0)" };
      }));
      assert(labels.length === 3 && labels.every((label) => label.hidden && label.plain), `${at}: the words in the banner still look like buttons (${JSON.stringify(labels)})`);
      await readableSize(page, at, [".orbit-label"]);
    }
    same(await textOf(page, ".mastery-section .section-heading .text-button"), "Open the library", `${at}: the button beside the list of Parts`);
    same((await textOf(page, ".concept-map-section .eyebrow")).toLowerCase(), "suggested order", `${at}: the words above the map`);

    const caption = () => textOf(page, ".concept-map-part");
    same(await caption(), `Next: Part 1, ${nameOf(partPages[0])}`, `${at}: the line under the map`);
    await page.focus('.concept-node[data-part="20"]');
    same(await caption(), "Part 20, Reinforcement Learning", `${at}: the line under the map with the focus on Part 20`);
    if (width > 700) {
      const node = await page.$('.concept-node[data-part="8"]');
      await node.evaluate((button) => button.scrollIntoView({ block: "center", behavior: "instant" }));
      await node.hover();
      same(await caption(), `Part 8, ${nameOf(partPages[7])}`, `${at}: the line under the map with the pointer on Part 8`);
      await page.mouse.move(2, 2);
      same(await caption(), "Part 20, Reinforcement Learning", `${at}: the line under the map once the pointer has left`);
    }
    await page.evaluate(() => document.activeElement.blur());
    same(await caption(), `Next: Part 1, ${nameOf(partPages[0])}`, `${at}: the line under the map once the focus has left`);
    await readableSize(page, at, [".concept-map-part", `${TILE} span`]);
    // The longest name, at twice the text size.
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await page.focus('.concept-node[data-part="23"]');
    await settled(page, `${at} with 200% text`);
    const line = await page.$eval(".concept-map-part", (node) => ({ text: node.textContent, whole: node.scrollWidth <= node.clientWidth + 1 && node.scrollHeight <= node.clientHeight + 2 }));
    assert(line.whole && line.text.endsWith(nameOf(partPages[22])), `${at} with 200% text: the name of Part 23 under the map is cut (${line.text})`);
    await noSidewaysScroll(page, `${at} with 200% text`);
  });
};

const QUERY = "reinforcement learning";
const corpus = contentIndex.map((doc) => ({ ...doc, partTitle: partPages.find((page) => page.partNumber === doc.partNumber)?.title || "Curriculum guides", searchText: bodies[doc.id] || "" }));
const found = (query, inPart = null) => searchDocuments(corpus.filter((doc) => inPart === null || doc.partNumber === inPart), query);
const results = (count) => `${count} ${count === 1 ? "result" : "results"}`;
const inPart = (number) => `in Part ${number}: ${nameOf(partPages[number - 1])}`;
const wholeLibrary = `${contentIndex.length} documents: ${chapters.length} chapters, ${partPages.length} part overviews and ${contentIndex.length - chapters.length - partPages.length} guides`;

const COUNT = ".library-results-meta > span:first-child";
const FIELD = ".library-search input";
const PART_SELECT = '.filter-row select[aria-label="Choose a part"]';

const countSays = async (page, expected, message) => {
  // The full text is searched in the background, so the count settles late.
  await page.waitForFunction((selector, wanted) => document.querySelector(selector)?.textContent.trim() === wanted, { timeout: 15_000 }, COUNT, expected).catch(() => {});
  same(await textOf(page, COUNT).catch(() => "no count on the page"), expected, message);
};
const openNavigationTo = (page, name) => pressNamed(page, page.viewport().width <= 980 ? ".bottom-nav button" : ".sidebar-primary button", name);
const openNavigation = async (page, name) => {
  await openNavigationTo(page, name);
  await page.waitForSelector(name === "Home" ? ".dashboard-page" : ".library-page");
};
const openLibraryAt = async (page) => {
  await page.evaluate(() => { location.hash = "#/library"; });
  await page.waitForSelector(".library-page .document-card");
};
const choosePart = (page, number) => page.select(PART_SELECT, String(number));
const chosenPart = (page) => page.$eval(PART_SELECT, (select) => select.value || "none");
// What the row of filters says is chosen: the select's own words and the pressed button.
const chosenFilter = (page) => page.$eval(".filter-row", (row) => `${row.querySelector("select")?.selectedOptions[0].textContent ?? "no select"}, ${row.querySelector('[aria-pressed="true"]')?.textContent ?? "no button"} pressed`);
const nothingChosen = "Choose a part, All pressed";
const search = async (page, query) => {
  await page.$eval(FIELD, (field) => { field.focus(); field.select(); });
  await page.keyboard.type(query);
  const typed = await page.$eval(FIELD, (field) => field.value);
  if (typed !== query) throw new Error(`the field holds “${typed}”, not “${query}”`);
};
const pressShortcut = async (page) => {
  await page.keyboard.down("Control");
  await page.keyboard.press("k");
  await page.keyboard.up("Control");
};
const sidebar = async (page, selector) => {
  if (page.viewport().width <= 980) {
    await press(page, ".menu-button");
    await page.waitForSelector(".app-sidebar.open");
  }
  await press(page, selector);
};

// Whoever starts from one of these doors means the whole library.
const wholeLibraryDoors = (width) => [
  ["Ctrl K", pressShortcut, true],
  width > 740
    ? ["the search at the top", (page) => press(page, ".top-search"), true]
    : ["the search button at the top", (page) => press(page, '.app-topbar button[aria-label="Search the library"]'), true],
  ["“Open the library” on Home", (page) => press(page, ".mastery-section .section-heading .text-button"), false],
  ["the wide tile on Home", (page) => press(page, TILE), false],
  ["“View all” beside “Curriculum”", (page) => sidebar(page, '.sidebar-section-title button[aria-label="View all lessons in the library"]'), false],
];

const libraryChecks = async (width) => {
  const at = `Library at ${width}px`;
  await visit(at, width, null, async (page) => {
    await openLibraryAt(page);
    await countSays(page, wholeLibrary, `${at}: the count`);
    same((await textOf(page, ".library-page .eyebrow")).toLowerCase(), "all chapters and guides", `${at}: the words above the title`);
    const list = await page.$$eval(".document-card strong", (titles) => titles.map((title) => title.textContent));
    const audits = contentIndex.filter((doc) => /coverage-audit/.test(doc.id)).map((doc) => doc.title);
    assert(list.length === contentIndex.length && audits.length === 2 && list.slice(-2).every((title) => audits.includes(title)), `${at}: the two audits do not stand last (${list.slice(-2).join(" | ")})`);
    const options = await page.$$eval(`${PART_SELECT} option`, (nodes) => nodes.map((node) => node.textContent));
    same(options.join(" | "), ["Choose a part", ...partPages.map((doc) => `${doc.partNumber} · ${nameOf(doc)}`)].join(" | "), `${at}: the Parts to choose from`);
    // With a mouse the select has the one height of every select in the app
    // (control_audit.mjs holds it to that); a finger gets 44px for it too.
    const low = await page.$$eval(width <= 740 ? ".filter-row :is(button, select)" : ".filter-row button", (nodes) => nodes.filter((node) => node.getBoundingClientRect().height < 44).map((node) => node.textContent.slice(0, 20)));
    assert(low.length === 0, `${at}: filters under 44px: ${low.join(", ")}`);
    await readableSize(page, at, [".filter-row button", ".library-results-meta"]);
    await noSidewaysScroll(page, at);

    // Every Part's own page is one press away in the menu.
    for (const page20 of [partPages[19], partPages[0]]) {
      await sidebar(page, `.sidebar-parts button:nth-child(${page20.partNumber})`);
      assert(await arrived(page, routeOf(page20.id)), `${at}: Part ${page20.partNumber} in the menu opened ${await page.evaluate(() => decodeURIComponent(location.hash))}`);
    }
    await openNavigation(page, "Library");
    await countSays(page, wholeLibrary, `${at}: a Part opened from the menu must not filter the library; the count`);
  });

  await visit(`${at}, a chosen Part`, width, null, async (page) => {
    await openLibraryAt(page);
    same(await chosenFilter(page), nothingChosen, `${at}: the filters of a first visit`);
    // The chosen Part stands out as a pressed button does, its arrow included.
    const look = (selector) => page.$eval(selector, (node) => {
      const { color, backgroundColor, borderTopColor, backgroundImage, appearance } = getComputedStyle(node);
      const arrow = appearance === "base-select" ? getComputedStyle(node, "::picker-icon").backgroundImage : backgroundImage;
      return { colors: [color, backgroundColor, borderTopColor].join(" / "), arrow: !node.matches("select") || arrow.includes(color) };
    });
    for (const theme of ["paper", "dark"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      await pressNamed(page, ".filter-row button", "All");
      await settled(page, `${at} in ${theme}`);
      const pressed = await look('.filter-row [aria-pressed="true"]');
      await choosePart(page, 23);
      await countSays(page, `${contentIndex.filter((doc) => doc.partNumber === 23).length} documents ${inPart(23)}`, `${at}, ${theme}: the count of Part 23`);
      same(await chosenFilter(page), `23 · ${nameOf(partPages[22])}, no button pressed`, `${at}, ${theme}: the filters with Part 23 chosen`);
      await settled(page, `${at} in ${theme} with a Part chosen`);
      const chosen = await look(PART_SELECT);
      same(chosen.colors, pressed.colors, `${at}, ${theme}: text, fill and edge of the chosen Part, beside those of a pressed button`);
      assert(chosen.arrow, `${at}, ${theme}: the arrow of the chosen Part has another colour than its name`);
    }
    await accessible(page, `${at} with Part 23 chosen`);
    await pressNamed(page, ".filter-row button", "All");
    await countSays(page, wholeLibrary, `${at}: the count after “All”`);
    same(await chosenFilter(page), nothingChosen, `${at}: the filters after “All”`);
  });

  await visit(`${at}, a filter and the doors`, width, null, async (page) => {
    for (const [filter, choose, stays] of [
      ["Part 1", (target) => choosePart(target, 1), async () => (await chosenPart(page)) === "1"],
      ["Bookmarks", (target) => pressNamed(target, ".filter-row button", "Bookmarks"), async () => (await textOf(page, '.filter-row [aria-pressed="true"]')) === "Bookmarks"],
    ]) {
      for (const [door, open, toField] of wholeLibraryDoors(width)) {
        const where = `${at}, ${filter} chosen, then ${door}`;
        await openLibraryAt(page);
        await choose(page);
        await openNavigation(page, "Home");
        await openNavigation(page, "Library");
        assert(await stays(), `${where}: the Library entry lost the filter`);
        await openNavigation(page, "Home");
        await open(page);
        await page.waitForSelector(".library-page");
        same(await page.evaluate(() => document.activeElement?.matches(".library-search input") ? "the field" : document.activeElement?.tagName), toField ? "the field" : "H1", `${where}: the focus`);
        await search(page, QUERY);
        await countSays(page, results(found(QUERY).length), `${where}: the count`);
        await press(page, ".search-clear");
      }
    }
  });

  await visit(`${at}, a search`, width, null, async (page) => {
    await openLibraryAt(page);
    await choosePart(page, 1);
    await search(page, QUERY);
    await countSays(page, `${results(found(QUERY, 1).length)} ${inPart(1)}`, `${at}: the count of a search in Part 1`);
    await noSidewaysScroll(page, `${at} with a search in Part 1`);
    await accessible(page, `${at} with a search in Part 1`);
    // A typed query is never lost on the way through a door.
    await pressShortcut(page);
    await countSays(page, results(found(QUERY).length), `${at}: the count after Ctrl K with a typed query`);
    same(await page.$eval(FIELD, (field) => field.value), QUERY, `${at}: the query after Ctrl K`);
    same(await textOf(page, ".document-card strong"), partPages[19].title, `${at}: the first result for a Part's name`);

    await choosePart(page, 1);
    await countSays(page, `${results(found(QUERY, 1).length)} ${inPart(1)}`, `${at}: the count of a search in Part 1 again`);
    await pressNamed(page, ".library-results-toolbar button", "Search all parts");
    await countSays(page, results(found(QUERY).length), `${at}: the count after “Search all parts”`);
    same(await page.evaluate(() => document.activeElement?.textContent), "All", `${at}: the focus after “Search all parts”`);
    same(await chosenFilter(page), nothingChosen, `${at}: the filters after “Search all parts”`);

    const facets = await page.$$eval(".library-facets button", (nodes) => nodes.map((node) => ({ name: node.textContent.replace(/\s+/g, " ").trim(), label: node.getAttribute("aria-label"), count: Number(node.querySelector("strong").textContent) })));
    same(facets.reduce((sum, facet) => sum + facet.count, 0), found(QUERY).length, `${at}: the sum of the numbers under the search`);
    assert(facets.every((facet) => !facet.label && /^(Part \d+ · \S.*|Guides) \d+ results?$/.test(facet.name)), `${at}: the names under the search (${facets.map((facet) => facet.name).join(" | ")})`);
    assert(facets.at(-1).name.startsWith("Guides"), `${at}: Guides does not stand last under the search`);
    await readableSize(page, at, [".library-facets button", ".library-facets strong"]);
    await accessible(page, `${at} with a search of everything`);
    await press(page, ".library-facets button:last-child");
    await countSays(page, `${results(found(QUERY, 0).length)} in the guides`, `${at}: the count of a search in the guides`);

    const empty = partPages.find((doc) => found("kubernetes", doc.partNumber).length === 0);
    await choosePart(page, empty.partNumber);
    await search(page, "kubernetes");
    await countSays(page, `0 results ${inPart(empty.partNumber)}`, `${at}: the count of a search without a result in its Part`);
    await pressNamed(page, ".empty-state button", "Search all parts");
    await countSays(page, results(found("kubernetes").length), `${at}: the count after “Search all parts” from the empty list`);

    // The longest name, at twice the text size.
    await choosePart(page, 23);
    await search(page, "capstone");
    await countSays(page, `${results(found("capstone", 23).length)} ${inPart(23)}`, `${at}: the count of a search in Part 23`);
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await settled(page, `${at} with 200% text`);
    await noSidewaysScroll(page, `${at} with 200% text`);
    await press(page, ".filter-row button");
    await page.waitForSelector(".library-facets");
    await settled(page, `${at} with 200% text and all Parts`);
    await noSidewaysScroll(page, `${at} with 200% text and all Parts`);
  });

  await visit(`${at}, back from a lesson`, width, null, async (page) => {
    const place = () => page.evaluate(() => ({ top: Math.round(scrollY), query: document.querySelector(".library-search input").value, sort: document.querySelector(".library-view-controls select").value, list: Boolean(document.querySelector(".document-grid.list-layout")) }));
    const openCard = async (number) => {
      const top = await page.evaluate((index) => {
        const card = document.querySelectorAll(".document-card")[index];
        card.scrollIntoView({ block: "center", behavior: "instant" });
        const position = Math.round(scrollY);
        (card.matches("button") ? card : card.querySelector("button")).click();
        return position;
      }, number);
      await page.waitForSelector(".library-page", { hidden: true });
      await page.waitForFunction(() => location.hash.startsWith("#/read/"));
      return top;
    };
    const backAt = async (top) => {
      await page.goBack();
      await page.waitForSelector(".library-page .document-card");
      await page.waitForFunction((wanted) => Math.abs(scrollY - wanted) <= 2, { timeout: 10_000 }, top).catch(() => {});
    };
    for (const query of ["", "gradient"]) {
      const where = `${at}, back from a lesson${query ? " found by a search" : ""}`;
      await openLibraryAt(page);
      if (query) {
        await search(page, query);
        await countSays(page, results(found(query).length), `${where}: the count`);
      }
      await page.select(".library-view-controls select", "title");
      await press(page, '[aria-label="List layout"]');
      const top = await openCard(20);
      assert(top > 400, `${where}: the list was not scrolled (${top}px), so this proves nothing`);
      await backAt(top);
      const back = await place();
      assert(Math.abs(back.top - top) <= 2 && back.query === query && back.sort === "title" && back.list, `${where}: left at ${top}px, came back to ${JSON.stringify(back)}`);
      // The entry in the navigation keeps the choices and opens at the top.
      await openCard(20);
      await openNavigation(page, "Library");
      if (query) await countSays(page, results(found(query).length), `${where}, through the Library entry: the count`);
      const entry = await place();
      assert(entry.top === 0 && entry.query === query && entry.sort === "title" && entry.list, `${where}: the Library entry shows ${JSON.stringify(entry)}`);
      // Another list than the one that was left opens at its top.
      await choosePart(page, 20);
      await page.goBack();
      await page.goBack();
      await page.waitForSelector(".library-page .document-card");
      await settled(page, `${where}, with another list`);
      same((await place()).top, 0, `${where}: the position in another list`);
      await pressNamed(page, ".filter-row button", "All");
    }
  });

  // Archived ones are found by a search, so its count and its chip hold them;
  // without one, no list and no count does.
  const documents = ["one", "two", "three"].map((name) => ({ id: `custom/${name}.md`, title: `My note ${name}`, raw: `# My note ${name}\n\nReinforcement learning in my own words.`, archived: name === "three" }));
  await visit(`${at}, own documents`, width, { customDocuments: documents }, async (page) => {
    await openLibraryAt(page);
    await countSays(page, `${contentIndex.length + 2} documents: ${chapters.length} chapters, ${partPages.length} part overviews, 4 guides and 2 in My documents`, `${at}: the count with own documents`);
    await search(page, QUERY);
    await countSays(page, results(found(QUERY).length + 3), `${at}: the count of a search that finds own documents`);
    await pressNamed(page, ".library-facets button", "My documents 3 results");
    await countSays(page, "3 results in My documents", `${at}: the count of own documents`);
    await press(page, ".search-clear");
    await countSays(page, "2 documents in My documents", `${at}: the count of own documents without a search`);
  });
};

// The library opens on documents, not on a screen of filters.
const firstScreenChecks = async ([width, height]) => {
  const at = `Library at ${width} x ${height}px`;
  await visit(at, width, null, async (page) => {
    await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await openLibraryAt(page);
    await settled(page, at);
    const screen = await page.evaluate(() => {
      const cards = [...document.querySelectorAll(".document-card")].map((card) => card.getBoundingClientRect());
      const bar = document.querySelector(".bottom-nav");
      return { rowEnds: Math.round(Math.max(...cards.filter((card) => Math.abs(card.top - cards[0].top) < 2).map((card) => card.bottom))), screenEnds: Math.round(bar?.checkVisibility() ? bar.getBoundingClientRect().top : innerHeight), filters: Math.round(document.querySelector(".filter-row").getBoundingClientRect().height) };
    });
    assert(screen.rowEnds <= screen.screenEnds, `${at}: the first row of documents ends at ${screen.rowEnds}px, the screen at ${screen.screenEnds}px; the filters take ${screen.filters}px`);
    // The longest name reads in full.
    await choosePart(page, 23);
    for (const problem of clippedValueProblems(await selectValueFit(page, PART_SELECT))) assert(false, `${at}: the chosen Part is cut: ${problem}`);
  });
};

// The Parts of a broad search stand on one line that scrolls sideways, so
// that the results under it are on the first screen.
const broadSearchChecks = async ([width, height]) => {
  const at = `A broad search at ${width} x ${height}px`;
  const phone = width < 700;
  const CHIP = ".library-facets button";
  await visit(at, width, null, async (page) => {
    if (!phone) await page.setViewport({ width, height, deviceScaleFactor: 1 });
    await openLibraryAt(page);
    await search(page, "gradient");
    await countSays(page, results(found("gradient").length), `${at}: the count`);
    await settled(page, at);
    const line = await page.evaluate((selector) => {
      const row = document.querySelector(".library-facets");
      const chips = [...document.querySelectorAll(selector)];
      const boxes = chips.map((chip) => chip.getBoundingClientRect());
      const edge = row.getBoundingClientRect().right;
      const bar = getComputedStyle(row, "::-webkit-scrollbar");
      const nav = document.querySelector(".bottom-nav");
      return {
        chips: chips.length,
        // A name on two lines makes a chip taller than the one for the guides.
        plain: boxes.every((box) => Math.abs(box.top - boxes[0].top) < 1 && Math.abs(box.height - boxes.at(-1).height) < 1) && chips.every((chip) => chip.scrollWidth <= chip.clientWidth),
        cut: boxes.some((box) => box.left < edge && box.right > edge + 1),
        bar: getComputedStyle(row).scrollbarWidth === "auto" && bar.display !== "none" && Number.parseFloat(bar.height) >= 6,
        title: Math.round(document.querySelector(".document-card strong").getBoundingClientRect().bottom),
        screen: Math.round(nav?.checkVisibility() ? nav.getBoundingClientRect().top : innerHeight),
      };
    }, CHIP);
    assert(line.cut, `${at}: no chip is cut off at the edge, so nothing shows that there are more`);
    // The test browser hides every bar, so this reads the style, not the bar.
    same(line.bar, !phone, `${at}: a scroll bar under the chips`);
    if (!phone) {
      assert(line.plain, `${at}: the chips are not on one line with their whole names`);
      assert(line.title <= line.screen, `${at}: the title of the first result ends at ${line.title}px, the screen at ${line.screen}px`);
    }

    // The keyboard reaches every chip, and none hides its focus ring.
    const tabTo = async (index) => {
      await page.focus('[aria-label="List layout"]');
      const hidden = [];
      for (let step = 0; step <= index; step += 1) {
        await page.keyboard.press("Tab");
        const problem = await page.evaluate((selector, wanted) => {
          const chip = document.activeElement;
          if (chip !== document.querySelectorAll(selector)[wanted]) return `the focus is on ${chip.textContent.slice(0, 30)}`;
          const { outlineStyle, outlineWidth, outlineOffset, boxShadow } = getComputedStyle(chip);
          const ring = outlineStyle === "none" ? NaN : Math.max(Number.parseFloat(outlineWidth) + Number.parseFloat(outlineOffset), Number.parseFloat(boxShadow.match(/([\d.]+)px$/)?.[1] || 0));
          const box = chip.getBoundingClientRect();
          const row = chip.parentElement.getBoundingClientRect();
          const room = Math.min(box.left - row.left, row.right - box.right, box.top - row.top, row.top + chip.parentElement.clientHeight - box.bottom);
          return room >= ring - 0.5 ? "" : `${Math.round(room * 10) / 10}px of room for a ${ring}px ring`;
        }, CHIP, step);
        if (problem) hidden.push(`chip ${step + 1}: ${problem}`);
      }
      assert(hidden.length === 0, `${at}, by keyboard: ${hidden.join("; ")}`);
    };
    for (const index of [line.chips - 2, line.chips - 1]) {
      const name = await page.$$eval(CHIP, (chips, wanted) => chips[wanted].textContent, index);
      const number = Number(name.match(/^Part (\d+)/)?.[1] || 0);
      await tabTo(index);
      await page.keyboard.press("Enter");
      await countSays(page, `${results(found("gradient", number).length)} ${number ? inPart(number) : "in the guides"}`, `${at}: the count after “${name}” by keyboard`);
      await pressNamed(page, ".filter-row button", "All");
      await page.waitForSelector(CHIP);
    }
    await noSidewaysScroll(page, at);
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await settled(page, `${at} with 200% text`);
    await noSidewaysScroll(page, `${at} with 200% text`);
  });
};

// A pressed chip goes away with its line, so the focus goes to what shows the
// filter now. A ring shows it to the keyboard only.
const chipFocusChecks = async (width) => {
  const at = `The focus after a chip at ${width}px`;
  const own = { id: "custom/one.md", title: "My note", raw: "# My note\n\nA gradient in my own words." };
  await visit(at, width, { customDocuments: [own] }, async (page) => {
    await openLibraryAt(page);
    await search(page, "gradient");
    await countSays(page, results(found("gradient").length + 1), `${at}: the count`);
    for (const [name, holder] of [["Part 5 ·", "Choose a part"], ["My documents", "My documents"], ["Guides", "Guides"]]) {
      for (const [how, pressIt, ring] of [
        [width < 700 ? "finger" : "mouse", (chip) => (width < 700 ? chip.tap() : chip.click()), ""],
        ["keyboard", (chip) => chip.press("Enter"), " with a ring"],
      ]) {
        const where = `${at}, “${name}” by ${how}`;
        const chip = await page.evaluateHandle((start) => [...document.querySelectorAll(".library-facets button")].find((button) => button.textContent.startsWith(start)), name);
        await pressIt(chip);
        await page.waitForSelector(".library-facets", { hidden: true });
        same(await page.evaluate(() => {
          const holds = document.activeElement;
          return `${holds.getAttribute("aria-label") || holds.textContent.trim().slice(0, 40)}${holds.matches(":focus-visible") ? " with a ring" : ""}`;
        }), `${holder}${ring}`, `${where}: the focus`);
        assert(await page.evaluate(() => document.activeElement.matches(".filter-row .active")), `${where}: the focus is not on the chosen filter`);
        await pressNamed(page, ".filter-row button", "All");
        await page.waitForSelector(".library-facets");
      }
    }
  });
};

const lessonTitle = (page) => page.waitForSelector(".reader-view .markdown-body h1", { timeout: 15_000 }).then((node) => node.evaluate((heading) => heading.textContent.trim()), () => "no lesson");
const boardTitle = async (page) => {
  if (page.viewport().width <= 980) await sidebar(page, ".sidebar-primary button:last-child");
  else await pressNamed(page, ".sidebar-primary button", "Board");
  await page.waitForSelector(".board-canvas", { timeout: 15_000 });
  return page.evaluate(() => decodeURIComponent(location.hash).replace("#/board/", ""));
};
const dueCards = (count) => Array.from({ length: count }, (_, index) => createReviewItem({ front: `What does a holdout estimate? (${index})`, back: "Generalization.", documentId: chapters[0].id }));

const whereNow = (page) => page.evaluate(() => location.hash);
const complaint = (page) => page.evaluate(() => [...document.querySelectorAll(".toast.error")].map((toast) => toast.innerText.replace(/\s+/g, " ").trim()).join(" | "));
// A link opened from outside: the app starts at it.
const startAt = async (page, hash) => {
  await page.goto("about:blank");
  await page.goto(`${baseUrl}${hash}`, { waitUntil: "networkidle2", timeout: 30_000 });
};
const storedLastLesson = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const reading = request.result.transaction("study-data").objectStore("study-data").get("profile");
    reading.onsuccess = () => { request.result.close(); resolve(reading.result?.lastDocumentId); };
    reading.onerror = () => reject(reading.error);
  };
}));

// Addresses and records of a lesson that the course doesn't have. They are
// said once, on Home, and no door leads back to them.
const missingLessonChecks = async (width) => {
  const at = `A missing lesson at ${width}px`;
  const ROADMAP = "notes/00-roadmap.md";
  const GONE = "notes/gone.md";
  const MESSAGE = "The linked document could not be found.";
  const halfRead = { progress: { [chapters[4].id]: 0.4 }, recent: [chapters[4].id], lastDocumentId: chapters[4].id };
  const saidOnHome = async (page, where) => {
    assert(await page.waitForSelector(".dashboard-page", { timeout: 10_000 }).then(() => true, () => false), `${where}: Home does not open, but “${(await textOf(page, "#root")).slice(0, 90)}”`);
    assert(await page.waitForFunction((words) => document.querySelector(".toast.error")?.textContent.includes(words), { timeout: 5_000 }, MESSAGE).then(() => true, () => false), `${where}: nothing says that the lesson was not found`);
    same(await whereNow(page), "#/home", `${where}: the address`);
    await press(page, ".toast button").catch(() => {});
    await page.waitForSelector(".toast", { hidden: true });
  };
  const readOpens = async (page, id, where) => {
    await openNavigationTo(page, "Read");
    assert(await arrived(page, routeOf(id)), `${where}: “Read” opened ${await whereNow(page)}`);
    same(await lessonTitle(page), contentIndex.find((doc) => doc.id === id).title, `${where}: the lesson behind “Read”`);
    same(await complaint(page), "", `${where}: a message after “Read”`);
  };
  const boardOpens = async (page, id, where) => {
    same(await boardTitle(page).catch(() => "no board"), id, `${where}: the lesson of the board`);
    same(await complaint(page), "", `${where}: a message after “Board”`);
  };

  for (const [who, study, reads, draws] of [["a first visit", null, chapters[0].id, ROADMAP], ["a chapter half read", halfRead, chapters[4].id, chapters[4].id]]) {
    await visit(`${at}, ${who}`, width, study, async (page) => {
      // "notes%2" is an address cut off inside its encoded "/". The boards come
      // first: they leave no lesson opened.
      for (const [address, door, id] of [[`#/board/${encodeURIComponent(GONE)}`, boardOpens, draws], ["#/board/notes%2", boardOpens, draws], [`#/read/${encodeURIComponent(GONE)}`, readOpens, reads], ["#/read/notes%2", readOpens, reads]]) {
        const where = `${at}, ${who} at ${address}`;
        await startAt(page, address);
        await saidOnHome(page, where);
        await door(page, id, where);
      }
      // The same address while the app is open at a lesson.
      for (const address of [`#/read/${encodeURIComponent(GONE)}`, "#/read/notes%2"]) {
        const where = `${at}, ${who}, then ${address}`;
        await page.evaluate((hash) => { location.hash = hash; }, address);
        await saidOnHome(page, where);
        await readOpens(page, reads, where);
      }
    });
  }

  // The last lesson on record left the course. Looking around leaves the record
  // as it is, for a version of the course that has the lesson again.
  const lost = { recent: [GONE], lastDocumentId: GONE };
  for (const [who, study, reads] of [
    ["nothing else opened", lost, chapters[0].id],
    ["another chapter half read", { ...lost, progress: halfRead.progress, recent: [GONE, chapters[4].id] }, chapters[4].id],
    ["everything read", { ...lost, progress: finished(chapters) }, ROADMAP],
  ]) {
    const where = `${at}, the last lesson gone and ${who}`;
    await visit(where, width, study, async (page) => {
      await openNavigation(page, "Library");
      await openNavigation(page, "Home");
      await boardOpens(page, ROADMAP, where);
      await goHome(page);
      same(await storedLastLesson(page), GONE, `${where}: the record after looking around`);
      same(await complaint(page), "", `${where}: a message on Home`);
      await readOpens(page, reads, where);
    });
  }

  // A learner's own document is known only once the records are read.
  const own = { id: "custom/one.md", title: "My note", raw: "# My note\n\nIn my own words." };
  await visit(`${at}, an own document by its address`, width, { customDocuments: [own] }, async (page) => {
    await startAt(page, routeOf(own.id));
    same(await lessonTitle(page), own.title, `${at}: the own document behind its address`);
    same(await whereNow(page), routeOf(own.id), `${at}: the address of an own document`);
    same(await complaint(page), "", `${at}: a message at an own document`);
  });
};

// The doors beside the library: Read, Board, the menu, and what the top bar shows.
const doorChecks = async (width) => {
  const at = `Doors at ${width}px`;
  const phone = width <= 740;
  const menu = async (page) => page.$eval(".menu-button", (button) => ({ name: button.getAttribute("aria-label"), here: button.classList.contains("active"), count: button.querySelector("small")?.textContent || "" }));

  for (const offline of [false, true]) {
    const where = `${at}, a first visit${offline ? " offline" : ""}`;
    await visit(where, width, null, async (page) => {
      // The screens and the first lesson arrive behind Home.
      if (offline) {
        const file = chapters[0].id.split("/").at(-1).replace(/\.md$/, "");
        const stored = await page.waitForFunction(async (name) => {
          const asset = performance.getEntriesByType("resource").find((entry) => entry.name.includes(`/assets/${name}-`));
          return Boolean(navigator.serviceWorker.controller && asset && await caches.match(asset.name));
        }, { timeout: 30_000, polling: 250 }, file).then(() => true, () => false);
        assert(stored, `${where}: Home did not store the first lesson for reading offline`);
        await page.setOfflineMode(true);
      } else {
        same(await boardTitle(page), "notes/00-roadmap.md", `${where}: the lesson of the board`);
        await goHome(page);
      }
      await openNavigationTo(page, "Read");
      assert(await arrived(page, routeOf(chapters[0].id)), `${where}: “Read” opened ${await page.evaluate(() => decodeURIComponent(location.hash))}`);
      same(await lessonTitle(page), chapters[0].title, `${where}: the lesson behind “Read”`);
    });
  }

  if (!phone) await visit(`${at}, a page reloaded past the worker`, width, null, async (page) => {
    // Loaded here the lesson would not be stored, not even when it is read later.
    await page.waitForFunction(() => navigator.serviceWorker.controller, { timeout: 30_000 });
    await page.setBypassServiceWorker(true);
    await page.reload({ waitUntil: "networkidle0", timeout: 30_000 });
    await page.waitForSelector(".dashboard-page");
    const file = chapters[0].id.split("/").at(-1).replace(/\.md$/, "");
    const loaded = () => page.evaluate((name) => performance.getEntriesByType("resource").some((entry) => entry.name.includes(`/assets/${name}-`)), file);
    same(await page.evaluate(() => Boolean(navigator.serviceWorker.controller)), false, `${at}: a worker serves the page reloaded past it`);
    same(await loaded(), false, `${at}: the first lesson loaded ahead past the worker`);
    await openNavigationTo(page, "Read");
    same(await lessonTitle(page), chapters[0].title, `${at}: the lesson behind “Read” past the worker`);
    same(await loaded(), true, `${at}: the first lesson loaded by “Read”`);
  });

  for (const [who, study, opens] of [
    ["a chapter half read", { progress: { [chapters[4].id]: 0.4 }, recent: [chapters[4].id], lastDocumentId: chapters[4].id }, chapters[4]],
    ["another lesson opened last", { progress: { [chapters[4].id]: 0.4 }, recent: [chapters[9].id, chapters[4].id], lastDocumentId: chapters[9].id }, chapters[9]],
  ]) {
    await visit(`${at}, ${who}`, width, study, async (page) => {
      await openNavigationTo(page, "Read");
      assert(await arrived(page, routeOf(opens.id)), `${at}, ${who}: “Read” opened ${await page.evaluate(() => decodeURIComponent(location.hash))}`);
    });
  }

  // A lesson opened by its address stays the one that "Read" means.
  await visit(`${at}, a shared address`, width, null, async (page) => {
    await page.evaluate((hash) => { location.hash = hash; }, routeOf(chapters[30].id));
    same(await lessonTitle(page), chapters[30].title, `${at}: the lesson of a shared address`);
    await openNavigationTo(page, "Read");
    same(await page.evaluate(() => location.hash), routeOf(chapters[30].id), `${at}: “Read” pressed in the lesson of a shared address`);
    await goHome(page);
    await openNavigationTo(page, "Read");
    assert(await arrived(page, routeOf(chapters[30].id)), `${at}: “Read” after a shared address opened ${await page.evaluate(() => decodeURIComponent(location.hash))}`);
  });

  await visit(`${at}, the top bar`, width, null, async (page) => {
    const icons = await page.$$eval(".topbar-actions button", (buttons) => buttons.filter((button) => button.checkVisibility()).map((button) => {
      const { width: across, height } = button.getBoundingClientRect();
      return { name: button.getAttribute("aria-label"), across, height, gear: Boolean(button.querySelector(".lucide-settings")) };
    }));
    assert(icons.some((icon) => icon.name === "Open settings" && icon.gear), `${at}: the button that opens Settings is not a gear`);
    if (phone) assert(icons.every((icon) => icon.across >= 44 && icon.height >= 44), `${at}: top bar buttons under 44px (${JSON.stringify(icons)})`);
    same(phone, icons.some((icon) => icon.name === "Search the library"), `${at}: a search button at the top`);
    if (width <= 980) same(JSON.stringify(await menu(page)), JSON.stringify({ name: "Open menu", here: false, count: "" }), `${at}: the menu button on Home`);
    await noSidewaysScroll(page, at);
    if (width > 740) {
      // Which keys there are depends on the computer; a touch screen has none.
      assert(/^(⌘|Ctrl) K$/.test(await textOf(page, ".top-search kbd")), `${at}: the keys beside the search are “${await textOf(page, ".top-search kbd")}”`);
    }
    await press(page, '[aria-label="Open settings"]');
    await page.waitForSelector(".settings-drawer .help-card", { timeout: 15_000 });
    const source = await page.$$eval(".help-card a", (links) => links.map((link) => ({ words: link.textContent.replace(/\s+/g, " ").trim(), href: link.href, target: link.target, rel: link.rel, height: link.getBoundingClientRect().height })));
    assert(source.length === 1 && source[0].words === "Source code on GitHub (opens in a new tab)" && source[0].href === "https://github.com/Aman4563/lumen-ai-notes" && source[0].target === "_blank" && source[0].rel === "noreferrer" && source[0].height >= 44, `${at}: the link to the source code in Settings is ${JSON.stringify(source)}`);
    await press(page, ".settings-close");
    await page.waitForSelector(".settings-drawer", { hidden: true });

    if (width <= 980) await press(page, ".menu-button");
    const all = await page.$eval(".sidebar-section-title button", (button) => ({ words: button.textContent.trim(), name: button.getAttribute("aria-label"), height: button.getBoundingClientRect().height, size: Number.parseFloat(getComputedStyle(button).fontSize) }));
    assert(all.words === "View all" && all.name === "View all lessons in the library" && all.height >= 44 && all.size >= 12, `${at}: the button beside “Curriculum” is ${JSON.stringify(all)}`);
  });

  await visit(`${at}, cards due`, width, { progress: finished(chapters.slice(0, 1)), recent: [chapters[0].id], lastDocumentId: chapters[0].id, reviewItems: dueCards(2) }, async (page) => {
    if (width <= 980) {
      for (const [hash, ready, here] of [["#/home", ".dashboard-page", false], ["#/review", ".review-center-page", true], [`#/board/${encodeURIComponent(chapters[0].id)}`, ".board-canvas", true]]) {
        await page.evaluate((next) => { location.hash = next; }, hash);
        await page.waitForSelector(ready, { timeout: 15_000 });
        same(JSON.stringify(await menu(page)), JSON.stringify({ name: "Open menu, 2 cards due", here, count: "2" }), `${at}: the menu button on ${hash.split("/")[1]}`);
        await readableSize(page, at, [".menu-button small"]);
        await accessible(page, `${at}, ${hash.split("/")[1]} with two cards due`);
      }
      await press(page, ".menu-button");
      same((await menu(page)).name, "Close menu", `${at}: the menu button while the menu is open`);
      await accessible(page, `${at}, the open menu`);
      await press(page, ".sidebar-close");
    }
    await page.evaluate(() => { location.hash = "#/review"; });
    await page.waitForSelector(".review-hero button");
    await pressNamed(page, ".review-hero button", "Start review");
    await page.waitForSelector(".review-reveal");
    const hints = () => page.$$eval(".top-search kbd, .review-session-page kbd", (keys) => keys.filter((key) => key.checkVisibility()).map((key) => key.textContent.trim()).join(" | "));
    const revealHints = await hints();
    await press(page, ".review-reveal");
    await page.waitForSelector(".review-ratings");
    const ratingHints = await hints();
    if (phone) same(`${revealHints}${ratingHints}`, "", `${at}: keys named on a touch screen`);
    else assert(/ K \| Space$/.test(revealHints) && /· 1 \| · 2 \| · 3 \| · 4$/.test(ratingHints), `${at}: the keys of a review session are “${revealHints}” and “${ratingHints}”`);
  });
};

// A lecture: three tools above its title, every other one in Actions, and the
// bar on a selection for its text.
const TOOLS = ".document-tools button";
const ACTIONS = '[aria-label="Open lecture actions"]';
const ENTRIES = ".reader-action-grid button";
const lectureAt = async (page, doc) => {
  await page.evaluate((next) => { location.hash = next; }, routeOf(doc.id));
  await page.waitForFunction((title) => document.querySelector(".reader-view .markdown-body h1")?.textContent.trim() === title, { timeout: 15_000 }, doc.title);
};
const wordsOf = (page, selector) => page.$$eval(selector, (nodes) => nodes.filter((node) => node.checkVisibility()).map((node) => node.innerText.replace(/\s+/g, " ").trim()).join(" | "));
const pressEntry = async (page, name) => {
  await press(page, ACTIONS);
  await page.waitForSelector(ENTRIES);
  await page.$$eval(ENTRIES, (buttons, wanted) => buttons.find((button) => button.querySelector("strong").textContent === wanted).click(), name);
};
// By the keyboard: the button has the focus when it goes away with its bar.
const keyNamed = async (page, selector, name) => {
  await page.$$eval(selector, (nodes, wanted) => nodes.find((node) => node.textContent.trim() === wanted).focus(), name);
  await page.keyboard.press("Enter");
};
const focused = (page) => page.evaluate(() => document.activeElement.getAttribute("aria-label") || document.activeElement.textContent.replace(/\s+/g, " ").trim().slice(0, 60));
const selectionHint = "To highlight or clip, select text in the lecture.";

const lectureChecks = async (width) => {
  const phone = width < 700;
  const lecture = chapters[0];
  const at = `A lecture at ${width}px`;
  await visit(at, width, null, async (page) => {
    await lectureAt(page, lecture);
    same(await wordsOf(page, TOOLS), "Ask AI | Teach | Actions", `${at}: the tools above the title`);
    await press(page, ACTIONS);
    await page.waitForSelector(ENTRIES);
    const entries = await page.$$eval(ENTRIES, (buttons) => buttons.map((button) => ({ name: button.querySelector("strong").textContent, line: button.querySelector("small").textContent, width: button.offsetWidth, height: button.offsetHeight })));
    same(entries.map(({ name }) => name).join(" | "), "Find in lecture | Edit copy | Whiteboard | Share | Copy link | Export Markdown | Export HTML | Print / Save PDF | Mark complete | Back to top", `${at}: what Actions offers`);
    assert(entries.every(({ line, width: wide, height }) => line && wide >= 44 && height >= 44), `${at}: an entry of Actions has no line that explains it, or is under 44px`);
    const hint = await page.$$eval(".reader-action-menu *", (nodes, words) => nodes.filter((node) => node.textContent.trim() === words).map((node) => Boolean(node.closest("button"))), selectionHint);
    assert(hint.length === 1 && !hint[0], `${at}: Actions doesn't say once, and as text, how to highlight or clip (${JSON.stringify(hint)})`);
    await noSidewaysScroll(page, `${at}, Actions`);
    await accessible(page, `${at}, Actions`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(ENTRIES, { hidden: true });

    // Both exports hand over the lecture that is open.
    await page.evaluate(() => {
      window.exported = [];
      const create = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => { window.exported.push(blob.text()); return create(blob); };
      HTMLAnchorElement.prototype.click = function click() { window.exported.push(this.download); };
    });
    for (const [name, ending] of [["Export Markdown", ".md"], ["Export HTML", ".html"]]) {
      await pressEntry(page, name);
      await page.waitForFunction(() => window.exported.length === 2, { timeout: 5_000 }).catch(() => {});
      const [text, file] = await page.evaluate(() => Promise.all(window.exported.splice(0)));
      assert(file?.endsWith(ending) && text.includes(lecture.title), `${at}: ${name} made “${file}” without the lecture's text`);
    }

    // The editor: its own way out, and no second way in while it is open.
    await pressEntry(page, "Edit copy");
    await page.waitForSelector(".markdown-editor");
    same(await wordsOf(page, TOOLS), "Ask AI | Teach | Actions", `${at}: the tools above the title while editing`);
    await press(page, ACTIONS);
    await page.waitForSelector(ENTRIES);
    const whileEditing = await wordsOf(page, ".reader-action-menu");
    assert(!whileEditing.includes("Edit copy") && !whileEditing.includes(selectionHint), `${at}: while editing, Actions says “${whileEditing}”`);
    await page.keyboard.press("Escape");
    await page.waitForSelector(ENTRIES, { hidden: true });
    await noSidewaysScroll(page, `${at}, the editor`);
    await keyNamed(page, ".editor-toolbar button", "Close editor");
    await page.waitForSelector(".markdown-editor", { hidden: true });
    await settled(page, `${at}, the editor closed`);
    same(await focused(page), "Open lecture actions", `${at}: the focus once the editor is closed`);

    await pressEntry(page, "Whiteboard");
    await page.waitForSelector(".board-canvas", { timeout: 15_000 });
    same(await whereNow(page), `#/board/${encodeURIComponent(lecture.id)}`, `${at}: the whiteboard Actions opens`);
  });

  await visit(`${at}, tutor off`, width, { settings: { aiFeaturesEnabled: false } }, async (page) => {
    await lectureAt(page, lecture);
    same(await wordsOf(page, TOOLS), "Teach | Actions", `${at}: the tools above the title with the tutor off`);
    await selectParagraph(page);
    same(await wordsOf(page, ".selection-toolbar button"), await page.evaluate(() => ("speechSynthesis" in window ? "Highlight | Clip | Listen" : "Highlight | Clip")), `${at}: the selection's tools with the tutor off`);
  });

  // The bar says what the card in the library says: how much is read, not
  // where the page stands.
  for (const [progress, says] of [[0, ""], [0.004, ""], [0.45, "45% read"], [0.954, "95% read"], [0.96, "Done"], [1, "Done"]]) {
    const where = `${at}, read to ${progress}`;
    await visit(where, width, { progress: { [lecture.id]: progress }, readingPositions: { [lecture.id]: progress > 0.3 ? 0.3 : 0 } }, async (page) => {
      await openLibraryAt(page);
      const card = await page.$$eval(".document-card", (cards, title) => cards.find((node) => node.querySelector("strong").textContent === title).querySelector(".document-card-state")?.textContent.replace(" · ", "") || "", lecture.title);
      same(card, says, `${where}: the library card`);
      await lectureAt(page, lecture);
      same(await wordsOf(page, ".reader-crumb strong"), says, `${where}: the bar`);
      const done = progress >= 0.96;
      if (progress > 0.3 && !done) await page.waitForSelector(".reading-time-left", { timeout: 5_000 });
      await settled(page, where);
      same((await page.$$(".reading-time-left")).length, progress > 0.3 && !done ? 1 : 0, `${where}: how often the bar names the minutes that are left`);
      const broken = await page.$$eval(".reader-crumb strong, .reading-time-left", (nodes) => nodes.filter((node) => {
        const words = document.createRange();
        words.selectNodeContents(node);
        return words.getBoundingClientRect().width > node.getBoundingClientRect().width + 0.5 || new Set([...words.getClientRects()].map(({ top }) => Math.round(top))).size > 1;
      }).map((node) => node.textContent));
      assert(!broken.length, `${where}: the bar cuts or breaks “${broken.join("”, “")}”`);
      if (progress < 1) return;
      // After a reset the bar counts from the place the page is scrolled to.
      await pressEntry(page, "Reset progress");
      await page.waitForFunction(() => !document.querySelector(".reader-crumb strong"), { timeout: 5_000 });
      const read = await page.$eval(".reader-scroll", (box) => { box.scrollTop += 40; return Math.round(box.scrollTop / (box.scrollHeight - box.clientHeight) * 100); });
      await page.waitForSelector(".reader-crumb strong", { timeout: 5_000 });
      same(await wordsOf(page, ".reader-crumb strong"), `${read}% read`, `${where}: the bar after a reset and a scroll`);
    });
  }

  // Half-way through a lecture the editor closes at the reading place, and the
  // keyboard goes on from there, not from the top of the page.
  await visit(`${at}, edited half-way`, width, { progress: { [lecture.id]: 0.5 }, readingPositions: { [lecture.id]: 0.5 } }, async (page) => {
    await lectureAt(page, lecture);
    await pressEntry(page, "Edit copy");
    await page.waitForSelector(".markdown-editor");
    await keyNamed(page, ".editor-toolbar button", "Close editor");
    await page.waitForSelector(".markdown-editor", { hidden: true });
    await settled(page, `${at}, the editor closed half-way`);
    const place = await page.evaluate(() => {
      const box = document.querySelector(".reader-scroll");
      const [view, held] = [box.getBoundingClientRect(), document.activeElement.getBoundingClientRect()];
      window.placeLeft = document.activeElement;
      return { inText: Boolean(document.activeElement.closest(".markdown-body")), inView: held.bottom > view.top && held.top < view.bottom, far: box.scrollTop > view.height, top: box.scrollTop };
    });
    assert(place.inText && place.inView && place.far, `${at}: with the editor closed the focus is on ${JSON.stringify(place)}, not at the reading place`);
    await page.keyboard.press("Tab");
    const next = await page.evaluate(() => ({ follows: Boolean(window.placeLeft.compareDocumentPosition(document.activeElement) & Node.DOCUMENT_POSITION_FOLLOWING), top: document.querySelector(".reader-scroll").scrollTop, on: document.activeElement.textContent.trim().slice(0, 40) }));
    assert(next.follows && next.top >= place.top - 1, `${at}: with the editor closed the next Tab goes back to “${next.on}”`);

    // The preview has its own way out. Its bar stands above the lecture, so
    // closing it leaves the reader there.
    await pressEntry(page, "Edit copy");
    await page.waitForSelector(".markdown-editor");
    await page.type(".markdown-editor", "Unsaved words. ");
    await pressNamed(page, ".editor-toolbar button", "Preview");
    await page.waitForSelector(".preview-banner");
    same(await wordsOf(page, ".preview-banner button"), "Back to edit | Close editor | Save", `${at}: the ways out of the preview`);
    await noSidewaysScroll(page, `${at}, the preview`);
    const outside = await page.$eval(".preview-banner", (bar) => [...bar.querySelectorAll("button")].filter((button) => button.scrollWidth > button.clientWidth || button.getBoundingClientRect().right > bar.getBoundingClientRect().right - 3).map((button) => button.textContent.trim()));
    same(outside.join(" | "), "", `${at}: buttons that leave the preview's bar`);
    page.once("dialog", (dialog) => dialog.dismiss());
    await keyNamed(page, ".preview-banner button", "Close editor");
    assert(await page.$(".preview-banner"), `${at}: the preview closed although its words were to be kept`);
    page.once("dialog", (dialog) => dialog.accept());
    await keyNamed(page, ".preview-banner button", "Close editor");
    await page.waitForSelector(".preview-banner", { hidden: true });
    await settled(page, `${at}, the preview closed`);
    same(await focused(page), "Open lecture actions", `${at}: the focus once the preview is closed`);
    assert(!(await textOf(page, ".markdown-body")).includes("Unsaved words."), `${at}: the lecture keeps words that were discarded`);
  });

  // A selection keeps its tools within one press: by mouse, finger or keyboard.
  await visit(`${at}, a selection`, width, null, async (page) => {
    await lectureAt(page, lecture);
    for (const how of phone ? ["finger", "keyboard"] : ["mouse", "keyboard"]) {
      const quote = how === "mouse" ? await dragOverParagraph(page) : await selectParagraph(page);
      same(await wordsOf(page, ".selection-toolbar button"), await page.evaluate(() => ("speechSynthesis" in window ? "Highlight | Clip | Ask AI | Listen" : "Highlight | Clip | Ask AI")), `${at}: the selection's tools`);
      const box = await page.$eval(".selection-toolbar", (bar) => { const edge = bar.getBoundingClientRect(); return { inside: edge.left >= 0 && edge.right <= innerWidth && edge.top >= 0 && edge.bottom <= innerHeight, low: Math.min(...[...bar.querySelectorAll("button")].map((button) => button.getBoundingClientRect().height)) }; });
      assert(box.inside && box.low >= 44, `${at}: the selection's tools are off the screen or under 44px (${JSON.stringify(box)})`);
      const highlight = await page.$(".selection-toolbar button");
      if (how === "finger") await highlight.tap();
      else if (how === "mouse") await highlight.click();
      else await highlight.press("Enter");
      await page.waitForSelector(".annotation-dialog blockquote", { timeout: 5_000 });
      const shown = await page.$eval(".annotation-dialog blockquote", (node) => node.textContent.replace(/\s+/g, " ").trim());
      assert(quote.length > 10 && shown === quote, `${at}: Highlight by ${how} took “${shown.slice(0, 60)}”, not “${quote.slice(0, 60)}”`);
      await page.keyboard.press("Escape");
      await page.waitForSelector(".annotation-dialog", { hidden: true });
      await page.evaluate(() => getSelection().removeAllRanges());
      await page.waitForSelector(".selection-toolbar", { hidden: true });
    }
  });
};

// Selects the first long paragraph in view and returns its words.
const selectParagraph = async (page) => {
  const quote = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll(".markdown-body p")].find((node) => node.textContent.trim().length > 60);
    paragraph.scrollIntoView({ block: "center", behavior: "instant" });
    getSelection().selectAllChildren(paragraph);
    document.dispatchEvent(new Event("selectionchange"));
    return paragraph.textContent.replace(/\s+/g, " ").trim();
  });
  await page.waitForSelector(".selection-toolbar", { timeout: 5_000 });
  return quote;
};
const dragOverParagraph = async (page) => {
  const line = await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll(".markdown-body p")].find((node) => node.textContent.trim().length > 60);
    paragraph.scrollIntoView({ block: "center", behavior: "instant" });
    const box = paragraph.getBoundingClientRect();
    return { left: box.left + 2, right: box.left + box.width / 2, top: box.top + 12 };
  });
  await settled(page, "the paragraph to drag over");
  await page.mouse.move(line.left, line.top);
  await page.mouse.down();
  await page.mouse.move(line.right, line.top, { steps: 6 });
  await page.mouse.up();
  await page.waitForSelector(".selection-toolbar", { timeout: 5_000 });
  return page.evaluate(() => getSelection().toString().replace(/\s+/g, " ").trim());
};

// A low window, a phone on its side or 200% text: the whole dialog can be reached.
const lowActionsChecks = async ([width, height, text]) => {
  const at = `Actions at ${width} x ${height}px${text ? ` with ${text} text` : ""}`;
  await visit(at, width, null, async (page) => {
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 900, hasTouch: width < 900 });
    if (text) await page.evaluate((size) => { document.documentElement.style.fontSize = size; }, text);
    await lectureAt(page, chapters[0]);
    await noSidewaysScroll(page, at);
    await press(page, ACTIONS);
    await page.waitForSelector(ENTRIES);
    await settled(page, at);
    const reach = await page.$eval(".reader-action-menu", (menu) => {
      const inside = (node) => { const box = node.getBoundingClientRect(); return box.top >= -1 && box.bottom <= innerHeight + 1 && box.left >= -1 && box.right <= innerWidth + 1; };
      const whole = inside(menu);
      const hidden = [...menu.querySelectorAll("button, p")].filter((node) => { node.scrollIntoView({ block: "nearest", behavior: "instant" }); return !inside(node); }).map((node) => node.textContent.trim() || node.getAttribute("aria-label"));
      const cut = [...menu.querySelectorAll("strong, small, p")].filter((node) => node.getBoundingClientRect().right > (node.closest("button") || menu).getBoundingClientRect().right - 8).map((node) => node.textContent.trim());
      return { whole, hidden, cut };
    });
    assert(reach.whole && !reach.hidden.length && !reach.cut.length, `${at}: ${JSON.stringify(reach)}`);
  });
};

// Names that share one row stand apart and inside it, beside whole icons: the
// bottom bar, the tools of a selection and the tabs of the lecture's panel, at
// 320px and with 200% text too.
const rowChecks = async ([width, height, text]) => {
  const at = `A lecture at ${width} x ${height}px${text ? ` with ${text} text` : ""}`;
  await visit(at, width, null, async (page) => {
    await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 900, hasTouch: width < 900 });
    await lectureAt(page, chapters[0]);
    if (text) await page.evaluate((size) => { document.documentElement.style.fontSize = size; }, text);
    await selectParagraph(page);
    await settled(page, at);
    for (const row of [width > 980 ? ".side-panel-tabs" : ".bottom-nav", ".selection-toolbar"]) {
      const crowded = await page.$eval(row, (node) => {
        const frame = node.getBoundingClientRect();
        const names = [...node.querySelectorAll("button")].map((button) => {
          const range = document.createRange();
          range.selectNodeContents(button);
          const box = range.getBoundingClientRect();
          return { name: button.textContent.trim(), left: box.left, right: box.right, icon: [...button.querySelectorAll("svg")].find((svg) => svg.checkVisibility())?.getBoundingClientRect().width ?? 99 };
        });
        return names.filter((name, index) => name.left < frame.left + 3 || name.right > frame.right - 3 || name.icon < 12 || name.left - (names[index - 1]?.right ?? -99) < 6)
          .map(({ name, left, right, icon }) => `${name} ${Math.round(left)}–${Math.round(right)}, icon ${Math.round(icon)}px`);
      });
      same(crowded.join("; "), "", `${at}: names in ${row} that touch or leave it`);
    }
  });
};

// The review center before the first card, with one that is put away, and
// with a deck: what it shows, and that its words hold.
const REVIEW_TILES = [".review-hero", ".review-stat-grid", ".review-analytics"];
const openReview = async (page) => {
  await page.evaluate(() => { location.hash = "#/review"; });
  await page.waitForSelector(".review-center-page .lab-strip", { timeout: 10_000 });
};
const shown = (page, selectors) => page.evaluate((list) => list.filter((selector) => document.querySelector(selector)), selectors);
const laterCard = (front, more = {}) => ({ ...createReviewItem({ front, back: "An answer.", documentId: chapters[0].id }), dueAt: new Date(Date.now() + 4 * 86_400_000).toISOString(), intervalDays: 6, repetitions: 3, reviewCount: 3, lastReviewedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), ...more });
const startWords = "No cards yet Highlight a sentence in a lecture and make a card from it, or write one here. Open a lecture New card";
const reviewChecks = async (width) => {
  const at = `The review center at ${width}px`;
  const noCards = `${at}, without a card`;
  const startsAgain = async (page, where) => {
    same(await textOf(page, ".review-start").catch(() => ""), startWords, `${where}: the start`);
    same((await shown(page, [...REVIEW_TILES, ".review-empty", ".review-deck-range"])).join(" | "), "", `${where}: what shows figures of no card`);
  };
  await visit(noCards, width, null, async (page) => {
    page.on("dialog", (dialog) => dialog.accept());
    await openReview(page);
    same(await textOf(page, ".review-title p"), "Cards that bring back what you read, just before you would forget it.", `${noCards}: the line under the title`);
    await startsAgain(page, noCards);
    const stays = [".interview-track-strip", ".lab-strip", ".review-settings-strip", ".review-mistakes", ".review-deck-tools"];
    same((await shown(page, stays)).join(" | "), stays.join(" | "), `${noCards}: what stays`);
    const importing = await page.$$eval(".review-deck-tools button", (buttons) => buttons.some((button) => button.textContent.trim().startsWith("Import")));
    assert(importing, `${noCards}: the deck offers no Import`);
    await noSidewaysScroll(page, noCards);
    await accessible(page, noCards);

    const low = await page.$$eval(".review-start button", (buttons) => buttons.filter((button) => button.offsetHeight < 44).map((button) => button.textContent));
    same(low.join(" | "), "", `${noCards}: buttons of the start under 44px`);
    await pressNamed(page, ".review-start button", "Open a lecture");
    assert(await arrived(page, routeOf(chapters[0].id)), `${noCards}: Open a lecture opened ${await page.evaluate(() => location.hash)}`);
    await openReview(page);

    // The first card is in view, whatever was looked for in the empty deck.
    await pressNamed(page, ".review-deck-tools button", "Archived (0)");
    await page.type('[aria-label="Search review cards"]', "prior");

    // The first card takes the start away; focus is not lost with its button.
    await page.$$eval(".review-start button", (buttons) => buttons.find((button) => button.textContent.trim() === "New card").focus());
    await page.keyboard.press("Enter");
    await page.waitForSelector(".review-card-dialog");
    const [front, back] = await page.$$(".review-card-dialog textarea");
    await front.type("What does a validation split decide?");
    await back.type("Which settings to keep.");
    await pressNamed(page, ".review-card-dialog button", "Add to review");
    await page.waitForSelector(".review-hero");
    await settled(page, noCards);
    same((await shown(page, REVIEW_TILES)).join(" | "), REVIEW_TILES.join(" | "), `${at}, after the first card: the figures`);
    assert(!await page.$(".review-start"), `${at}, after the first card: the start is still there`);
    same(await page.evaluate(() => document.activeElement.textContent), "Review center", `${at}, after the first card: the focus`);
    same(await textOf(page, ".review-deck-heading h2"), "1 active card", `${at}, after the first card: the deck`);
    same(await page.$eval('[aria-label="Search review cards"]', (input) => input.value), "", `${at}, after the first card: the deck's search`);
    same((await page.$$(".review-deck-card")).length, 1, `${at}, after the first card: the cards it lists`);

    // The last card takes the figures with it.
    await page.$eval('[aria-label="Delete review card"]', (button) => { button.focus(); button.click(); });
    await page.waitForSelector(".review-start", { timeout: 5_000 }).catch(() => {});
    await settled(page, noCards);
    await startsAgain(page, `${at}, after the last card is deleted`);
    same(await page.evaluate(() => document.activeElement.textContent), "Review center", `${at}, after the last card is deleted: the focus`);
  });

  const put = `${at}, with one archived card`;
  await visit(put, width, { reviewItems: [laterCard("Put away", { archived: true })] }, async (page) => {
    await openReview(page);
    same((await shown(page, [...REVIEW_TILES, ".review-start"])).join(" | "), REVIEW_TILES.join(" | "), `${put}: the figures`);

    // The deck that starts over shows its first card, whatever was looked for
    // in the one before.
    page.on("dialog", (dialog) => dialog.accept());
    await pressNamed(page, ".review-deck-tools button", "Archived (1)");
    await page.type('[aria-label="Search review cards"]', "Put");
    await page.waitForSelector(".review-deck-card");
    await press(page, '[aria-label="Delete review card"]');
    await page.waitForSelector(".review-start");
    await pressNamed(page, ".review-start button", "New card");
    await page.waitForSelector(".review-card-dialog");
    const [front, back] = await page.$$(".review-card-dialog textarea");
    await front.type("What is a prior?");
    await back.type("A belief before the data.");
    await pressNamed(page, ".review-card-dialog button", "Add to review");
    await page.waitForSelector(".review-hero");
    await settled(page, put);
    same(await textOf(page, ".review-deck-heading h2"), "1 active card", `${put}, then a new one: the deck`);
    same(await page.$eval('[aria-label="Search review cards"]', (input) => input.value), "", `${put}, then a new one: the deck's search`);
    same((await page.$$(".review-deck-card")).length, 1, `${put}, then a new one: the cards it lists`);
  });

  // A small deck that Adaptive plans, one card of it not seeded yet.
  const deck = `${at}, with three cards`;
  const seeded = { stability: 8, difficulty: 5, fsrsState: "review" };
  await visit(deck, width, { reviewItems: [laterCard("One", seeded), laterCard("Two"), laterCard("Three")], reviewSettings: { scheduler: "fsrs" } }, async (page) => {
    await openReview(page);
    const words = await page.$eval(".review-center-page", (node) => node.textContent.replace(/\s+/g, " "));
    for (const phrase of [
      "About how many reviews a day your 1 card will need (2 not counted yet).",
      "How much you remembered, week by week",
      "Practice interviews by role. What you miss goes into the mistake notebook.",
      "Decides when a card comes back.",
      "Extra practice",
    ]) assert(words.includes(phrase), `${deck}: nowhere “${phrase}”`);
    assert(/Counted per day in your time zone \([^)]+\)\. Deleting a card you reviewed doesn’t make room for another\./.test(words), `${deck}: the daily limits don't say how they count`);
    for (const old of ["Steady-state", "FSRS-scheduled", "Counts persist", "Authored role", "Weekly retention trend", "Crunch weak cards"]) assert(!words.includes(old), `${deck}: still says “${old}”`);
    const described = await page.$eval('[aria-label="Scheduling algorithm"]', (select) => ({ names: [...select.options].map((option) => option.textContent).join(" | "), line: document.getElementById(select.getAttribute("aria-describedby"))?.textContent }));
    same(described.names, "Classic | Adaptive (FSRS)", `${deck}: the scheduler's names`);
    same(described.line, "Decides when a card comes back.", `${deck}: the line that describes the scheduler`);
    assert(!await page.$(".review-deck-range"), `${deck}: three cards on one page say which three they are`);
    await page.type('[aria-label="Search review cards"]', "Two");
    await page.waitForFunction(() => document.querySelectorAll(".review-deck-card").length === 1);
    same(await textOf(page, ".review-deck-range").catch(() => ""), "Showing 1–1 of 1", `${deck}: the count of a search`);
    await noSidewaysScroll(page, deck);
  });
};

// A list of more than a hundred mistakes can be read to its end.
const mistakeListChecks = async (width) => {
  const at = `The mistake notebook at ${width}px`;
  const mistakes = Array.from({ length: 101 }, (_, index) => createMistake({ prompt: `Mistake ${index + 1}`, expected: "The right answer.", category: index === 50 ? "code" : "formula", documentId: chapters[0].id }));
  await visit(at, width, { mistakes }, async (page) => {
    await openReview(page);
    const count = () => page.$$eval(".mistake-card", (cards) => cards.length);
    const more = (pressIt) => page.$$eval(".review-mistakes button", (buttons, pressing) => {
      const button = buttons.find((node) => node.textContent.trim() === "Show more");
      if (pressing) { button.focus(); button.click(); }
      return button ? { height: button.offsetHeight } : null;
    }, pressIt);
    same(await count(), 100, `${at}: entries before Show more`);
    assert((await more(false))?.height >= 44, `${at}: the entry after the hundredth can't be reached`);
    await more(true);
    await page.waitForFunction(() => document.querySelectorAll(".mistake-card").length === 101, { timeout: 5_000 }).catch(() => {});
    await settled(page, at);
    same(await page.evaluate(() => document.activeElement.closest(".mistake-card")?.querySelector(".mistake-prompt").textContent), "Mistake 101", `${at}: the focus after Show more`);
    assert(!await more(false), `${at}: Show more is still there with nothing more to show`);
    await page.select(".mistake-controls select", "formula");
    await page.waitForFunction(() => document.querySelectorAll(".mistake-card").length === 100);
    await page.select(".mistake-controls select", "all");
    await settled(page, at);
    same(await count(), 100, `${at}: entries after the filter changed`);
  });
};

// A group of options is one stop for the Tab key; arrows, Home and End choose
// in it and take the focus along, as in the theme picker of the settings.
const optionKeys = async (page, group, where) => {
  const options = `${group} [role="radio"]`;
  const state = () => page.$$eval(options, (nodes) => ({ chosen: nodes.findIndex((node) => node.getAttribute("aria-checked") === "true"), focus: nodes.indexOf(document.activeElement), stops: nodes.filter((node) => node.tabIndex === 0).length, count: nodes.length }));
  await page.$eval(`${options}[aria-checked="true"]`, (node) => node.focus());
  const { chosen, stops, count } = await state();
  same(stops, 1, `${where}: how many options the Tab key stops at`);
  let at = chosen;
  for (const [key, to] of [["ArrowRight", (chosen + 1) % count], ["ArrowDown", (chosen + 2) % count], ["ArrowUp", (chosen + 1) % count], ["ArrowLeft", chosen], ["End", count - 1], ["ArrowRight", 0], ["ArrowLeft", count - 1], ["Home", 0]]) {
    await page.keyboard.press(key);
    await settled(page, where);
    const now = await state();
    if (now.chosen !== to || now.focus !== to || now.stops !== 1) {
      assert(false, `${where}: ${key} from option ${at + 1} of ${count} chose ${now.chosen + 1} with the focus on ${now.focus + 1}, not ${to + 1}`);
      return;
    }
    at = to;
  }
};

// A learner's own documents have one name everywhere, and the counts hold
// what their lists hold.
const ownDocumentChecks = async (width) => {
  const at = `The learner's own documents at ${width}px`;
  const mine = [["one", { collectionId: "k1" }], ["two", {}], ["three", { archived: true }]].map(([name, more]) => ({ id: `custom/${name}.md`, title: `Notes ${name}`, raw: `# Notes ${name}\n\nA gradient in my own words.`, ...more }));
  const [, two, three] = mine.map(({ id }) => id);
  const study = { customDocuments: mine, collections: [{ id: "k1", name: "Transformers" }], bookmarks: [two, three], progress: { [two]: 0.4, [three]: 0.4 }, recent: [three, two] };
  await visit(at, width, study, async (page) => {
    // An archived one leaves each list and each count: Home's, the notebook's
    // and the library's.
    const home = await textOf(page, ".dashboard-page");
    assert(home.includes("Notes two") && !home.includes("Notes three"), `${at}: Home's recent lectures don't hold the one in use, or hold the archived one`);
    assert(/Bookmarks\s*1(?!\d)/.test(home), `${at}: Home counts an archived bookmark`);
    await page.evaluate(() => { location.hash = "#/notebook"; });
    await page.waitForSelector(".notebook-document-row");
    const tiles = await page.$$eval(".notebook-summary > div", (nodes) => nodes.map((node) => `${node.querySelector("span").textContent} ${node.querySelector("strong").textContent}`));
    assert(tiles.includes("My documents 2"), `${at}: the notebook counts ${tiles.join(", ")}, its list holds 2`);
    assert(tiles.includes("Bookmarks 1"), `${at}: the notebook counts ${tiles.join(", ")}, with one bookmark archived`);
    assert((await page.$$eval(".notebook-section h2", (nodes) => nodes.map((node) => node.textContent))).includes("My documents"), `${at}: their list in the notebook has another name`);
    const field = await page.$eval(".notebook-search input", (input) => ({ shows: input.placeholder, name: input.getAttribute("aria-label"), whole: input.scrollWidth <= input.clientWidth }));
    same(`${field.shows} | ${field.name} | ${field.whole}`, "Search the notebook… | Search notebook | true", `${at}: the notebook's search field`);
    const meta = await page.$$eval(".notebook-document-row .document-card-copy > span", (nodes) => nodes.map((node) => node.textContent.split(" · ")[0]));
    same(meta.join(" | "), "My document | My document", `${at}: what a card calls one`);
    same(await wordsOf(page, ".collection-chips button"), "All (2) | Transformers (1) | Archived (1)", `${at}: the chips`);
    await optionKeys(page, ".collection-chips", `${at}, the chips`);
    await pressNamed(page, ".collection-chips button", "Archived (1)");
    await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 1);
    await noSidewaysScroll(page, at);

    await openLibraryAt(page);
    same(await textOf(page, ".library-count strong"), String(contentIndex.length + 2), `${at}: the number above the library`);
    for (const [filter, says] of [["Bookmarks", "1 document in your bookmarks"], ["In progress", "1 document in your lectures in progress"], ["Recent", "1 document in your recent lectures"], ["My documents", "2 documents in My documents"]]) {
      await pressNamed(page, ".filter-row button", filter);
      await countSays(page, says, `${at}: the library's count under ${filter}`);
    }
    await page.evaluate((hash) => { location.hash = hash; }, routeOf("custom/two.md"));
    await page.waitForFunction(() => document.querySelector(".markdown-body h1")?.textContent.includes("Notes two"));
    same(await wordsOf(page, ".part-pill"), "My document", `${at}: what the reader calls one`);
    same(await wordsOf(page, ".reader-crumb > span"), "My documents", `${at}: the reader's bar`);
  });

  // A filter that only archived ones would fill says where they are, not that
  // nothing was ever bookmarked, started or opened.
  const away = `${at}, the only one archived`;
  await visit(away, width, { customDocuments: [mine[2]], bookmarks: [three], progress: { [three]: 0.4 }, recent: [three] }, async (page) => {
    await openLibraryAt(page);
    for (const filter of ["Bookmarks", "In progress", "Recent", "My documents"]) {
      await pressNamed(page, ".filter-row button", filter);
      await settled(page, away);
      same(await textOf(page, ".empty-state").catch(() => ""), "Nothing to show here Archived documents stay in the Notebook. Show all lectures", `${away}: what ${filter} says`);
    }
  });
  const none = `${at}, without one`;
  await visit(none, width, null, async (page) => {
    await openLibraryAt(page);
    for (const [filter, says] of [["Bookmarks", "No bookmarks yet"], ["In progress", "Nothing in progress"], ["Recent", "No lectures opened yet"]]) {
      await pressNamed(page, ".filter-row button", filter);
      await settled(page, none);
      same(await textOf(page, ".empty-state h2").catch(() => ""), says, `${none}: what ${filter} says`);
    }
  });
};

// Markdown's two lowest headings, in a learner's own card and document, at the
// smallest text size.
const lowHeadingChecks = async (width) => {
  const at = `The lowest headings at ${width}px`;
  const text = "##### a\n\n###### b with `code`\n\nA sentence.";
  const own = { id: "custom/low.md", title: "Low", raw: `# Low\n\n${text}` };
  const headings = (within) => ["h5", "h6", "h6 code"].map((name) => `${within} ${name}`);
  await visit(at, width, { settings: { fontScale: 0.85 }, customDocuments: [own], reviewItems: [createReviewItem({ front: `Which one?\n\n${text}`, back: text })] }, async (page) => {
    await page.evaluate((hash) => { location.hash = hash; }, routeOf(own.id));
    await page.waitForSelector(".markdown-body h6");
    same(await page.$eval(".reader-layout", (node) => node.style.getPropertyValue("--font-scale")), "0.85", `${at}: the text size`);
    await readableSize(page, `${at}, a document`, headings(".markdown-body"));
    await openReview(page);
    await page.waitForSelector(".review-deck-card h6");
    await readableSize(page, `${at}, the deck`, [...headings(".review-card-copy > .review-markdown:first-child"), ...headings(".review-deck-answer")]);
    await pressNamed(page, ".review-hero button", "Start review");
    await page.waitForSelector(".review-reveal");
    await press(page, ".review-reveal");
    await page.waitForSelector(".review-answer h6");
    await readableSize(page, `${at}, a session`, [...headings(".review-question"), ...headings(".review-answer")]);
  });
};

const listenKeyChecks = async (width) => {
  const at = `Listen at ${width}px`;
  await visit(at, width, null, async (page) => {
    await lectureAt(page, chapters[0]);
    await press(page, '.reader-actions [aria-label^="Listen"]');
    await page.waitForSelector(".speech-popover");
    for (const group of ["Narration target", "Sleep timer"]) await optionKeys(page, `.speech-popover [aria-label="${group}"]`, `${at}, ${group}`);
  });
};

try {
  for (const width of WIDTHS) {
    await homeChecks(width);
    await libraryChecks(width);
    await doorChecks(width);
    await lectureChecks(width);
    await reviewChecks(width);
    await mistakeListChecks(width);
    await ownDocumentChecks(width);
    await lowHeadingChecks(width);
    await listenKeyChecks(width);
  }
  for (const width of [390, 1440]) {
    await chipFocusChecks(width);
    await missingLessonChecks(width);
  }
  for (const screen of [[1440, 900], [768, 1024]]) await firstScreenChecks(screen);
  for (const screen of [[1440, 420], [844, 390], [390, 844, "200%"], [320, 568, "200%"]]) await lowActionsChecks(screen);
  for (const screen of [[320, 844], [390, 844], [390, 844, "200%"], [320, 568, "200%"], [1440, 900]]) await rowChecks(screen);
  for (const screen of [[320, 844], [390, 844], [768, 1024], [1024, 768], [1440, 900]]) await broadSearchChecks(screen);
} finally {
  await browser.close();
  await rm(profileDirectory, { recursive: true, force: true });
}

assert(runtimeErrors.length === 0, `browser errors: ${runtimeErrors.join(" | ")}`);
if (failures.length) {
  console.error(`Navigation audit failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  process.exit(1);
}
console.log(`Navigation audit passed at ${WIDTHS.join(", ")}px with ${axeRuns} axe runs: Home says what the course is, and its buttons lead a first visit, a half-read chapter, finished chapters and a finished course to the right place; the library names its filters and its count, opens without a filter from every door that means the whole of it, keeps filter, sort, layout and query for its own entry, and Back returns to the place in the list; Read opens the lesson Home offers, also offline and after a lesson that is missing, the menu button tells what waits behind it, and a lecture has three tools above its title, the others in Actions, its editor or the selection, and a bar that says how much is read; and the review center starts with a lecture or a card of one's own, shows figures once there is a card, and holds every mistake; a learner's own documents have one name and one count, and the arrow keys choose in groups of options.`);
