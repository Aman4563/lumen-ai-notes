import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import contentIndex from "../src/generated/content-index.json" with { type: "json" };
import { settled } from "./audit_waits.mjs";

// How someone finds the way: what the first screen says and where each of its
// buttons leads, for a first visit and for a learner with progress.
const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-navigation-audit-"));
const failures = [];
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
  args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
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

try {
  for (const width of WIDTHS) {
    await homeChecks(width);
  }
} finally {
  await browser.close();
  await rm(profileDirectory, { recursive: true, force: true });
}

assert(runtimeErrors.length === 0, `browser errors: ${runtimeErrors.join(" | ")}`);
if (failures.length) {
  console.error(`Navigation audit failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}`);
  process.exit(1);
}
console.log(`Navigation audit passed at ${WIDTHS.join(", ")}px: Home says what the course is, and its buttons lead a first visit, a half-read chapter, finished chapters and a finished course to the right place.`);
