import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { startApplicationServer, silentLogger } from "../server/server.mjs";
import contentIndex from "../src/generated/content-index.json" with { type: "json" };
import { createReviewItem } from "../src/lib/review.js";
import { settled } from "./audit_waits.mjs";

const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profile = await mkdtemp(join(tmpdir(), "lumen-visual-audit-"));
const failures = [];
const runtimeErrors = [];

const assert = (condition, message) => {
  if (!condition) failures.push(message);
};

let offlineChecks = "";

const startIsolatedServer = async () => {
  const app = await startApplicationServer({ env: { HOST: "127.0.0.1", PORT: "0", AI_ENABLED: "false", WEB_SEARCH_ENABLED: "false" }, logger: silentLogger });
  let running = true;
  return {
    url: `http://127.0.0.1:${app.server.address().port}/`,
    stop: () => {
      if (!running) return Promise.resolve();
      running = false;
      return new Promise((resolve) => { app.server.closeAllConnections(); app.server.close(resolve); });
    },
  };
};

// Checks the route list the installed worker stored against its own cache.
const missingRouteFiles = (page) => page.evaluate(async () => {
  const list = await (await caches.match(new URL("./offline-routes.json", location.href).href))?.json();
  const files = list?.files || [];
  const missing = [];
  for (const file of files) if (!(await caches.match(new URL(file, location.href).href))) missing.push(file);
  return { files: files.length, missing };
});

// The warm tools (issue #95) that same list names, once the worker has
// fetched them after the first idle.
const missingWarmFiles = (page) => page.evaluate(async () => {
  const list = await (await caches.match(new URL("./offline-routes.json", location.href).href))?.json();
  const warm = Array.isArray(list?.warm) ? list.warm : [];
  const missing = [];
  for (const file of warm) if (!(await caches.match(new URL(file, location.href).href))) missing.push(file);
  return { files: warm.length, missing };
});

const openControlledPage = async (url, errors) => {
  const page = await browser.newPage();
  await page.setViewport({ width: 402, height: 874, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) errors.push(message.text());
  });
  await page.goto(url, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".welcome-block", { timeout: 15_000 });
  // Stop a server only after its release finished installing and claimed the page.
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller), { timeout: 30_000 });
  return page;
};

// Stopping the server is not enough: fingerprinted assets are served
// `immutable`, so Chrome's HTTP cache (filled by the worker's own install
// fetches) would answer them and hide a worker that never serves its cache.
// Clear it browser-wide; Cache Storage is separate and stays.
const goOffline = async (page, server) => {
  await server.stop();
  const session = await page.createCDPSession();
  await session.send("Network.clearBrowserCache");
  await session.detach();
  const answered = await page.evaluate(() => fetch(`/api/health?offline-audit=${Date.now()}`, { cache: "no-store" }).then(() => true, () => false));
  assert(!answered, "the stopped isolated server still answered; the offline checks would prove nothing");
};

const shellState = (page) => page.evaluate(() => ({
  fatal: document.querySelector(".fatal-error h1")?.textContent || "",
  routeError: document.querySelector(".route-error :is(h1, h2)")?.textContent || "",
  bottomNav: Boolean(document.querySelector(".bottom-nav button")),
}));

const tapBottomNav = (page, label) => page.$$eval(".bottom-nav button", (buttons, wanted) => {
  const button = buttons.find((item) => item.textContent.trim() === wanted);
  button?.click();
  return Boolean(button);
}, label);

const serverStoppedChecks = async (readerId, readerTitle) => {
  const errors = [];
  // Fresh profile, Home only, then the server stops: every primary screen opens.
  const homeOnly = await startIsolatedServer();
  let page;
  try {
    page = await openControlledPage(homeOnly.url, errors);
    const routes = await missingRouteFiles(page);
    assert(routes.files > 0 && routes.missing.length === 0, `a Home-only visit did not precache the route screens: ${routes.missing.join(", ") || "no route list"}`);
    await goOffline(page, homeOnly);

    assert(await tapBottomNav(page, "Read"), "offline: the Read tab was not found");
    await page.waitForFunction(() => document.querySelector(".markdown-body h1, #main-content .empty-state, .route-error, .fatal-error"), { timeout: 15_000 }).catch(() => {});
    let shell = await shellState(page);
    assert(!shell.fatal && !shell.routeError && shell.bottomNav, `offline Read after a Home-only visit left the shell: ${shell.fatal || shell.routeError || "bottom navigation missing"}`);
    assert(await page.$(".markdown-body h1, #main-content .empty-state"), "offline Read after a Home-only visit rendered neither the lecture nor an in-page message");

    assert(await tapBottomNav(page, "AI Tutor"), "offline: the AI Tutor tab was not found");
    const studio = await page.waitForSelector('[data-ai-engine-option="phone-local"]', { timeout: 15_000 }).catch(() => null);
    assert(Boolean(studio), "offline AI Tutor did not render the AI learning studio after a Home-only visit");
    assert(Boolean(await page.waitForSelector(".ai-learning-studio .ai-tutor", { timeout: 15_000 }).catch(() => null)), "offline Mac-local tutor did not render after a Home-only visit");
    if (studio) {
      await page.click('[data-ai-engine-option="phone-local"]');
      assert(Boolean(await page.waitForSelector(".phone-local-ai", { timeout: 15_000 }).catch(() => null)), "offline On-device Lite tutor did not render after a Home-only visit");
    }
    shell = await shellState(page);
    assert(!shell.fatal && !shell.routeError, `offline AI Tutor degraded: ${shell.fatal || shell.routeError}`);

    await page.evaluate((id) => { location.hash = `#/board/${id}`; }, readerId);
    assert(Boolean(await page.waitForSelector(".board-canvas", { timeout: 15_000 }).catch(() => null)), "offline Whiteboard did not render after a Home-only visit");
    await page.evaluate(() => { location.hash = "#/review"; });
    assert(Boolean(await page.waitForSelector(".review-center-page", { timeout: 15_000 }).catch(() => null)), "offline Review did not render after a Home-only visit");
    await page.evaluate(() => { location.hash = "#/device-evidence"; });
    assert(Boolean(await page.waitForSelector(".device-evidence-page", { timeout: 15_000 }).catch(() => null)), "offline Device evidence did not render after a Home-only visit");
    // The Notebook and Settings left the startup bundle (issue #95); both are
    // install-tier screens and must open from the cached shell.
    assert(await tapBottomNav(page, "Notebook"), "offline: the Notebook tab was not found");
    assert(Boolean(await page.waitForSelector(".notebook-page .notebook-actions", { timeout: 15_000 }).catch(() => null)), "offline Notebook did not render after a Home-only visit");
    shell = await shellState(page);
    assert(!shell.fatal && !shell.routeError, `offline Notebook degraded: ${shell.fatal || shell.routeError}`);

    await page.evaluate(() => { location.hash = "#/home"; });
    const settingsButton = await page.waitForSelector('[aria-label="Open settings"]', { timeout: 10_000 }).catch(() => null);
    assert(Boolean(settingsButton), "offline: the shell lost its Settings button");
    if (settingsButton) {
      await settingsButton.click();
      assert(Boolean(await page.waitForSelector(".settings-page .theme-choices", { timeout: 15_000 }).catch(() => null)), "offline Settings did not render after a Home-only visit");
      assert(Boolean(await page.waitForSelector(".storage-health", { timeout: 15_000 }).catch(() => null)), "offline Settings did not render Storage health after a Home-only visit");
      const exportBackup = await page.$$eval(".settings-drawer button", (buttons) => buttons.some((button) => /Export (?:encrypted )?backup/.test(button.textContent) && !button.disabled));
      assert(exportBackup, "offline Settings lost the backup export");
    }
    shell = await shellState(page);
    assert(!shell.fatal, `offline Settings replaced the app: ${shell.fatal}`);

    // Read above mounts the Reader only because Home already loaded the first
    // lecture into memory; another lecture would show the in-page message.
    // Evaluate every route screen's module (and its static imports) from the
    // offline cache, whichever screens the steps above happened to mount.
    const screens = await page.evaluate(async () => {
      const list = await (await caches.match(new URL("./offline-routes.json", location.href).href)).json();
      const failed = [];
      // Each module with the export the app renders from it.
      // The reader's TeX renderer is a warm tool now (issue #95); audit:chunks
      // loads it and the other warm modules from the cache after warming.
      const modules = [["Reader", "default"], ["Whiteboard", "default"], ["AiLearningStudio", "default"], ["AiTutor", "default"], ["PhoneLocalAiTutor", "default"], ["ReviewCenter", "default"], ["ReviewCenter", "ReviewCardDialog"], ["AssessmentDialog", "default"], ["StorageHealth", "default"], ["DeviceEvidence", "default"], ["Settings", "default"], ["Notebook", "default"]];
      for (const [name, exported] of modules) {
        const file = list.files.find((item) => item.startsWith(`assets/${name}-`) && item.endsWith(".js"));
        try {
          if (!file) failed.push(`${name}: not in the route list`);
          else if (typeof (await import(new URL(file, location.href).href))[exported] !== "function") failed.push(`${name}: no ${exported} export`);
        } catch (error) {
          failed.push(`${name}: ${error.message}`);
        }
      }
      return failed;
    });
    assert(screens.length === 0, `route screens did not load from the offline cache: ${screens.join(" | ")}`);

    // A launch taken offline: the shell boots from the cache, and the
    // Notebook and Settings, no longer in the startup bundle (issue #95),
    // load their chunks from it in this fresh document.
    await page.evaluate(() => { window.lumenOnlineDocument = true; location.hash = "#/home"; });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    await page.waitForSelector(".welcome-block", { timeout: 15_000 });
    assert(!(await page.evaluate(() => window.lumenOnlineDocument === true)), "the offline launch check did not reload the document");
    assert(await tapBottomNav(page, "Notebook"), "offline launch: the Notebook tab was not found");
    assert(Boolean(await page.waitForSelector(".notebook-page .notebook-actions", { timeout: 15_000 }).catch(() => null)), "the Notebook did not open in a launch taken offline");
    await page.$eval('[aria-label="Open settings"]', (button) => button.click());
    assert(Boolean(await page.waitForSelector(".settings-page .theme-choices", { timeout: 15_000 }).catch(() => null)), "Settings did not open in a launch taken offline");
    shell = await shellState(page);
    assert(!shell.fatal && !shell.routeError, `the offline launch degraded: ${shell.fatal || shell.routeError}`);
  } catch (error) {
    // A reload or a replaced app detaches the page mid-check; report it as a failure.
    assert(false, `offline screens after a Home-only visit broke: ${error.message}`);
  } finally {
    await page?.close().catch(() => {});
    await homeOnly.stop();
  }

  // A lecture visited online reopens after a full reload with the server stopped.
  const visited = await startIsolatedServer();
  let lectureChars = 0;
  try {
    page = await openControlledPage(visited.url, errors);
    // Repair app files deletes every Lumen cache and unregisters the worker
    // (update() would not reinstall the same URL). Its reload must install
    // this build again, route screens included.
    await page.evaluate(async () => {
      for (const key of await caches.keys()) if (key.startsWith("lumen-ai-notes-v")) await caches.delete(key);
      await (await navigator.serviceWorker.getRegistration())?.unregister();
    });
    await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
    const reinstalled = await page.waitForFunction(async () => {
      const list = await (await caches.match(new URL("./offline-routes.json", location.href).href))?.json();
      if (!navigator.serviceWorker.controller || !list?.files?.length) return false;
      for (const file of list.files) if (!(await caches.match(new URL(file, location.href).href))) return false;
      return true;
    }, { timeout: 30_000, polling: 250 }).then(() => true, () => false);
    assert(reinstalled, "after the repair sequence the worker did not reinstall this build's route screens");
    await page.goto(`${visited.url}#/read/${readerId}`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForSelector(".markdown-body h1", { timeout: 15_000 });
    // Let the lecture's lazy diagram finish loading while the server is up.
    await page.waitForFunction(() => document.querySelectorAll(".diagram-shell svg").length > 0, { timeout: 15_000 }).catch(() => {});
    await page.waitForFunction(() => caches.match(performance.getEntriesByType("resource").map((entry) => entry.name).find((name) => /01-ai-ml-mental-model[^/]*\.js$/.test(name)) || "missing").then(Boolean), { timeout: 15_000 }).catch(() => {});
    await goOffline(page, visited);
    // goto() to the URL already shown is a same-document fragment navigation
    // that keeps the online DOM; reload() really boots the app from the cache.
    await page.evaluate(() => { window.lumenOnlineDocument = true; });
    await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 });
    assert(!(await page.evaluate(() => window.lumenOnlineDocument === true)), "the visited-lecture check did not reload the document");
    const lecture = await page.waitForSelector(".markdown-body h1", { timeout: 15_000 }).catch(() => null);
    assert(Boolean(lecture), "visited lecture did not reload with the server stopped");
    const offlineLecture = lecture ? await page.$eval(".markdown-body", (node) => ({ text: node.textContent.length, heading: node.querySelector("h1")?.textContent || "" })) : { text: 0, heading: "" };
    lectureChars = offlineLecture.text;
    assert(offlineLecture.text > 10_000, "visited lecture did not fully reload from the offline cache with the server stopped");
    assert(offlineLecture.heading === readerTitle, "offline lecture heading did not match the visited source");
  } catch (error) {
    assert(false, `visited lecture offline reload broke: ${error.message}`);
  } finally {
    await page?.close().catch(() => {});
    await visited.stop();
  }
  assert(errors.length === 0, `offline browser errors: ${errors.join(" | ")}`);
  return `Read, AI Tutor, Whiteboard, Review, Device evidence, the Notebook, and Settings opened after a Home-only visit, every route screen loaded from the cache, and the Notebook and Settings opened in a launch taken offline; the repair sequence reinstalled the route screens; a visited lecture reloaded (${lectureChars} characters)`;
};

// The curriculum as the index has it: every number Home shows must come from here.
const chapters = contentIndex.filter((doc) => doc.partNumber > 0 && !doc.isIndex);
const partPages = contentIndex.filter((doc) => doc.partNumber > 0 && doc.isIndex);
const byTitleLength = (left, right) => right.title.length - left.title.length;
const withoutPrefix = (title) => title.replace(/^Part \d+\s+[—-]\s+/, "");
const minutesOf = (docs) => docs.reduce((sum, doc) => sum + doc.minutes, 0);

const openPage = async (width, textSize = "") => {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const phone = width < 700;
  await page.setViewport({ width, height: phone ? 844 : 900, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone });
  page.on("pageerror", (error) => runtimeErrors.push(`${width}px: ${error.message}`));
  // Larger text from the first paint, as a browser's text-size setting gives.
  if (textSize) await page.evaluateOnNewDocument((size) => {
    const apply = () => { document.documentElement.style.fontSize = size; };
    if (document.documentElement) apply();
    else new MutationObserver((_, observer) => { if (document.documentElement) { observer.disconnect(); apply(); } }).observe(document, { childList: true });
  }, textSize);
  await page.goto(`${baseUrl}#/home`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".dashboard-page");
  return { context, page };
};

// Stores exactly these study records, as an older build may have left them
// (a missing field stays missing), and opens Home with them.
const openHomeWith = async (page, record) => {
  await page.evaluate((recordJson) => new Promise((resolve, reject) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const transaction = request.result.transaction("study-data", "readwrite");
      transaction.objectStore("study-data").put(JSON.parse(recordJson), "profile");
      transaction.oncomplete = () => { request.result.close(); resolve(); };
      transaction.onerror = () => reject(transaction.error);
    };
  }), JSON.stringify(record));
  await page.evaluate(() => { location.hash = "#/home"; });
  await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".dashboard-page");
};

const readHome = (page) => page.evaluate(() => {
  const root = document.querySelector(".dashboard-page");
  const text = (node) => (node?.innerText || "").replace(/\s+/g, " ").trim();
  const names = [...root.querySelectorAll("[aria-label], [title]")].flatMap((node) => [node.getAttribute("aria-label"), node.getAttribute("title")]).filter(Boolean);
  const tiles = document.querySelector(".today-widgets").getBoundingClientRect();
  const wide = document.querySelector(".today-widget--wide").getBoundingClientRect();
  return {
    // 0, 0% and 0/8 stand alone; 10 min and Part 20 do not count.
    zeros: `${root.innerText} ${names.join(" ")}`.split(/\s+/).map((word) => word.replace(/^[(“"]+|[.,;:)”"]+$/g, "")).filter((word) => /^0(?:%|\/\S*)?$/.test(word)),
    headings: [...root.querySelectorAll("h1, h2")].map(text),
    card: text(document.querySelector(".stats-card")),
    ring: document.querySelector(".continue-card .progress-ring")?.innerText.trim() ?? null,
    tiles: [...document.querySelectorAll(".today-widget")].map(text),
    tileGap: Math.round(tiles.width - wide.width),
    rows: [...document.querySelectorAll(".mastery-row")].map((row) => ({
      number: row.querySelector(".mastery-part").textContent,
      title: text(row.querySelector(".mastery-copy strong")),
      line: text(row.querySelector(".mastery-copy span")),
      pill: text(row.querySelector(".mastery-state")),
      text: text(row),
      target: Math.round(row.querySelector(".mastery-copy button")?.getBoundingClientRect().height ?? 0),
      tooltip: row.title,
    })),
  };
});

// Home says what is inside until there is something of the learner's to
// count, and lists every Part once.
const homeChecks = async () => {
  for (const width of [390, 1440]) {
    const { context, page } = await openPage(width);
    const label = `Home at ${width}px`;
    try {
      const fresh = await readHome(page);
      assert(fresh.zeros.length === 0, `${label}, nothing started: ${fresh.zeros.length} bare zeros (${[...new Set(fresh.zeros)].join(" ")})`);
      assert(fresh.rows.length === partPages.length, `${label} lists ${fresh.rows.length} of ${partPages.length} Parts`);
      assert(fresh.headings.includes(`${partPages.length} parts, in order`), `${label}: the list's heading does not count its Parts (${fresh.headings.join(" | ")})`);
      const order = ["Learn deeply.", "Chapter 1", "Today’s plan", `${partPages.length} parts, in order`, "Curriculum map", "Study goal", "Read →"].map((start) => fresh.headings.findIndex((heading) => heading.startsWith(start)));
      assert(order.every((position, index) => position >= 0 && (!index || position > order[index - 1])), `${label}: its sections are out of order (${fresh.headings.join(" | ")})`);
      const inside = `What’s inside ${chapters.length} chapters in ${partPages.length} parts Reading time about ${Math.round(minutesOf(chapters) / 60)} hours Account None needed Your notes Saved on this device`;
      assert(fresh.card.toLowerCase() === inside.toLowerCase(), `${label}: the card beside Up next reads “${fresh.card}”, not “${inside}”`);
      assert(fresh.ring === null, `${label}: a progress ring with nothing read (${fresh.ring})`);
      assert(fresh.tiles.length === 1 && fresh.tileGap === 0, `${label}: the reading tile should stand alone and fill its row (${fresh.tiles.join(" | ")}; ${fresh.tileGap}px free)`);
      const rowProblems = fresh.rows.flatMap((row, index) => {
        const own = chapters.filter((doc) => doc.partNumber === index + 1);
        const title = withoutPrefix(partPages.find((doc) => doc.partNumber === index + 1).title);
        const line = `${own.length} ${own.length === 1 ? "chapter" : "chapters"} · ${minutesOf(own)} min`;
        const plain = row.text === `${String(index + 1).padStart(2, "0")} ${title} ${line}` && row.title === title && row.line === line && !row.tooltip;
        return [...(plain ? [] : [`${JSON.stringify(row)} is not just “${title}” and “${line}”`]), ...(row.target >= 44 ? [] : [`“${row.title}” is a ${row.target}px target`])];
      });
      assert(rowProblems.length === 0, `${label}, nothing started: ${rowProblems.length} problems in the list of Parts: ${rowProblems.slice(0, 2).join("; ")}`);

      // One finished chapter: the pulse is back, with only what is above zero.
      const first = chapters.filter((doc) => doc.partNumber === 1);
      await openHomeWith(page, { progress: { [first[0].id]: 1 }, recent: [first[0].id] });
      const read = await readHome(page);
      const percent = Math.round(100 / chapters.length);
      assert(read.card.toLowerCase() === `study pulse 1 lecture completed overall progress ${percent}%`, `${label}, one chapter read: the card reads “${read.card}”`);
      assert(read.ring === null, `${label}, one chapter read: the next, unopened chapter shows a ring (${read.ring})`);
      assert(read.rows[0].line === `1/${first.length} chapters` && /reading/i.test(read.rows[0].pill) && /Finish the remaining chapters\./.test(read.rows[0].text), `${label}, one chapter read: Part 1 lost its state (${read.rows[0].text})`);
      assert(!read.rows[1].pill, `${label}, one chapter read: Part 2 was not started and has a pill`);

      // A chapter left in the middle: the ring says how far.
      await openHomeWith(page, { progress: { [first[0].id]: 0.4 }, recent: [first[0].id] });
      const middle = await readHome(page);
      assert(middle.ring === "40%", `${label}, a chapter at 40%: the ring shows ${middle.ring}`);

      // Cards but no reading, from a profile without mistakes or bookmarks.
      const card = createReviewItem({ front: "What does a holdout estimate?", back: "Generalization.", documentId: chapters.find((doc) => doc.partNumber === 5).id });
      await openHomeWith(page, { reviewItems: [card] });
      const cards = await readHome(page);
      assert(cards.tiles.length === 3 && /^1 due card$/.test(cards.tiles[0]) && /^0 open mistakes$/.test(cards.tiles[1]), `${label}, one card: the review tiles are not back (${cards.tiles.join(" | ")})`);
      assert(cards.card.toLowerCase().startsWith("what’s inside"), `${label}, one card and nothing read: the pulse shows (${cards.card})`);
      assert(/Check unlocks at 3 cards · 1\/3/.test(cards.rows[4].text), `${label}, one card: Part 5 does not say what its card counts for (${cards.rows[4].text})`);
    } catch (error) {
      assert(false, `${label} broke: ${error.message}`);
    } finally {
      await context.close();
    }
  }
};

// Uploads a note in the Notebook and shows its card in the Library.
const openOwnNote = async (page, markdown) => {
  await page.evaluate(() => { location.hash = "#/notebook"; });
  await page.waitForSelector('.notebook-actions input[type="file"]');
  await page.$eval('.notebook-actions input[type="file"]', (input, text) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([text], "own.md", { type: "text/markdown" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, markdown);
  await page.waitForSelector(".notebook-document-row", { timeout: 10_000 });
  await page.evaluate(() => { location.hash = "#/library"; });
  await page.waitForSelector(".filter-row button");
  await page.$$eval(".filter-row button", (buttons) => buttons.find((button) => button.textContent.trim() === "My documents").click());
  await page.waitForFunction(() => document.querySelectorAll(".library-page .document-card").length === 1, { timeout: 5_000 });
};

// The least the responsive audit accepts on any screen.
const roomToDraw = async (page, title) => {
  const drawing = await page.$eval(".board-canvas", (node) => node.getBoundingClientRect().height);
  assert(drawing >= 120, `${title} leaves ${Math.round(drawing)}px of the whiteboard to draw on`);
};

// A learner's own title can be longer than a phone's whiteboard has room for.
// It scrolls in its place: a finger and the keyboard reach its last word, a
// screen reader gets all of it, and the drawing surface stays.
// With the focus on a title that scrolls, the arrow keys scroll it. They move
// the selected object only while the focus is elsewhere on the board.
const titleKeepsItsArrowKeys = async (page, id, at) => {
  const heights = () => page.evaluate((key) => new Promise((resolve, reject) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const read = request.result.transaction("study-data", "readonly").objectStore("study-data").get(key);
      read.onsuccess = () => { request.result.close(); resolve((read.result?.pages?.[0]?.objects || []).map((object) => object.points[0].y)); };
      read.onerror = () => { request.result.close(); reject(read.error); };
    };
  }), `board:${id}`);
  const stored = async (matches) => {
    for (const started = Date.now(); Date.now() - started < 5_000;) {
      if (matches(await heights())) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  };
  const canvas = await page.$eval(".board-canvas", (node) => node.getBoundingClientRect().toJSON());
  await page.mouse.move(canvas.x + canvas.width * 0.3, canvas.y + canvas.height * 0.4);
  await page.mouse.down();
  await page.mouse.move(canvas.x + canvas.width * 0.6, canvas.y + canvas.height * 0.6, { steps: 8 });
  await page.mouse.up();
  assert(await stored((found) => found.length === 1), `drawing under a very long whiteboard title ${at} stored no object`);
  const [before] = await heights();
  await page.focus(".board-canvas");
  await page.keyboard.press("Tab");
  await page.waitForSelector(".board-selection-actions", { timeout: 5_000 });

  await page.$eval(".board-header h1", (node) => { node.scrollTop = 0; node.focus(); });
  await page.keyboard.press("ArrowDown");
  const scrolled = await page.waitForFunction(() => document.querySelector(".board-header h1").scrollTop > 0, { timeout: 3_000 }).then(() => true, () => false);
  assert(scrolled, `ArrowDown does not scroll a very long whiteboard title that has the focus ${at}`);

  // One step up from the drawing and one from a tool's button: the object only
  // ends two steps above its first place if the key in the title left it alone.
  for (const place of [".board-canvas", '.board-toolbar button[aria-pressed="true"]']) {
    await page.focus(place);
    await page.keyboard.press("ArrowUp");
  }
  const kept = await stored(([now]) => Math.abs(now - (before - 0.02)) < 0.002);
  assert(kept, `the arrow keys took the selected object from ${before} to ${await heights()} instead of two steps up, with one ArrowDown in a very long whiteboard title ${at}`);
  await page.keyboard.press("Escape");
  await page.waitForSelector(".board-selection-actions", { hidden: true, timeout: 5_000 });
};

const longBoardTitle = async (page, at) => {
  const id = "custom/long-title.md";
  // Lumen keeps 180 characters of a title. Wide ones, and a word without an
  // end, need the most room.
  const title = `${"長いノートの題名、".repeat(14)}${"Heteroscedasticity".repeat(3)}`;
  assert(title.length === 180, `the long title has ${title.length} characters`);
  await openHomeWith(page, { customDocuments: [{ id, title, raw: "One sentence." }] });
  await page.evaluate((hash) => { location.hash = hash; }, `#/board/${encodeURIComponent(id)}`);
  await page.waitForFunction((text) => document.querySelector(".board-canvas") && document.querySelector(".board-header h1")?.textContent === text, { timeout: 15_000 }, title);
  await settled(page, `the whiteboard with a long title ${at}`, { selector: ".board-view" });
  await roomToDraw(page, `a very long title of the learner's own ${at}`);
  const endInView = () => page.$eval(".board-header h1", (node) => {
    const end = document.createRange();
    end.setStart(node.firstChild, node.textContent.length - 1);
    end.setEnd(node.firstChild, node.textContent.length);
    const [last, box] = [end.getBoundingClientRect(), node.getBoundingClientRect()];
    return last.top >= box.top - 1 && last.bottom <= box.bottom + 1 && last.right <= box.right + 1;
  });
  const reached = async () => {
    for (const started = Date.now(); Date.now() - started < 3_000;) {
      if (await endInView()) return true;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return false;
  };
  assert(!(await endInView()), `the very long title ${at} fits, so this check shows nothing`);
  const box = await page.$eval(".board-header h1", (node) => {
    const { left, top, width, height } = node.getBoundingClientRect();
    return { x: Math.round(left + width / 2), y: Math.round(top + height / 2) };
  });
  const client = await page.createCDPSession();
  // Swipes as a finger makes them, from the middle of the title. With Chrome's
  // own command for one long swipe the title stopped short on GitHub's Linux.
  const touch = (type, ...touchPoints) => client.send("Input.dispatchTouchEvent", { type, touchPoints });
  for (let swipe = 0; swipe < 12 && !(await endInView()); swipe += 1) {
    await touch("touchStart", box);
    for (let moved = 12; moved <= 96; moved += 12) await touch("touchMove", { x: box.x, y: box.y - moved });
    await touch("touchEnd");
  }
  const atTheEnd = await reached();
  const where = await page.$eval(".board-header h1", (node) => `${Math.round(node.scrollTop)} of ${node.scrollHeight - node.clientHeight}px`);
  assert(atTheEnd, `a finger does not reach the end of a very long whiteboard title ${at}: ${where}`);
  await page.$eval(".board-header h1", (node) => { node.scrollTop = 0; });
  // Chrome lets the Tab key into anything that scrolls; Safari needs a tabindex.
  assert(await page.$eval(".board-header h1", (node) => node.getAttribute("tabindex")) === "0", `the Tab key does not stop at a whiteboard title that scrolls ${at}`);
  await page.$eval(".board-header h1", (node) => { node.focus(); });
  await page.keyboard.press("End");
  assert(await reached(), `the End key does not reach the end of a very long whiteboard title ${at}`);
  await titleKeepsItsArrowKeys(page, id, at);
  const heading = await page.$(".board-header h1");
  const spoken = await page.accessibility.snapshot({ root: heading, interestingOnly: false });
  assert(spoken?.role === "heading" && spoken.name === title, `a screen reader gets “${String(spoken?.name).slice(0, 60)}…” as the whiteboard's title ${at}`);
  // A shorter phone, and one on its side, where the whole page scrolls.
  const phone = page.viewport();
  await page.setViewport({ ...phone, height: 667 });
  await settled(page, `the whiteboard with a long title ${at}, 667px tall`, { selector: ".board-view" });
  await roomToDraw(page, `a very long title of the learner's own ${at} and 667px tall`);
  await page.setViewport({ ...phone, width: 844, height: 390 });
  await settled(page, `the whiteboard with a long title ${at}, on its side`, { selector: ".board-view" });
  const whole = await page.$eval(".board-header h1", (node) => node.scrollHeight <= node.clientHeight + 1 && !node.hasAttribute("tabindex"));
  assert(whole, `a very long whiteboard title ${at} is not shown whole on a phone on its side`);
  await page.setViewport(phone);
};

// A title that cannot be read in full is no title: it wraps, whatever the width.
const titleChecks = async () => {
  const longestPart = [...partPages].sort(byTitleLength)[0];
  const longestChapter = [...chapters].sort(byTitleLength)[0];
  const beside = contentIndex[contentIndex.indexOf(longestChapter) - 1];
  const inLongestPart = chapters.find((doc) => doc.partNumber === longestPart.partNumber);
  const show = async (page, hash, ready) => {
    await page.evaluate((value) => { location.hash = value; }, hash);
    await page.waitForSelector(ready, { timeout: 15_000 });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  };
  for (const [width, textSize] of [[320], [320, "200%"], [390], [1440]]) {
    const { context, page } = await openPage(width, textSize);
    const at = `at ${width}px${textSize ? ` and ${textSize} text` : ""}`;
    const readable = async (screen, selectors) => {
      const problems = await page.evaluate((list) => list.flatMap(([selector, atLeast]) => {
        const nodes = [...document.querySelectorAll(selector)].filter((node) => node.checkVisibility());
        // Nothing to measure must never count as nothing cut.
        if (nodes.length < atLeast) return [`${selector}: ${nodes.length} shown, ${atLeast} expected`];
        return nodes.flatMap((node) => {
          const name = `${selector} “${node.textContent.trim().slice(0, 60)}”`;
          if (!node.clientWidth || !node.clientHeight) return [`${name} has no box to measure`];
          if (node.scrollWidth > node.clientWidth + 1 || node.scrollHeight > node.clientHeight + 2) return [`${name} needs ${node.scrollWidth}×${node.scrollHeight}px and has ${node.clientWidth}×${node.clientHeight}px`];
          const box = node.getBoundingClientRect();
          if (box.right > innerWidth + 1 || box.left < -1) return [`${name} runs off the screen`];
          // Readable also means that no other text of the list lies across it.
          const row = node.closest("button, article, header, .reader-toolbar").getBoundingClientRect();
          return box.top < row.top - 1 || box.bottom > row.bottom + 1 ? [`${name} runs out of its row`] : [];
        });
      }), selectors);
      assert(problems.length === 0, `${screen} ${at} cuts ${problems.length} titles: ${problems.slice(0, 4).join("; ")}`);
      const sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
      assert(sideways <= 1, `${screen} ${at} scrolls sideways by ${sideways}px`);
    };
    try {
      await openHomeWith(page, { progress: { [longestChapter.id]: 0.4 }, recent: [longestChapter.id, longestPart.id, ...[...chapters].sort(byTitleLength).slice(1, 4).map((doc) => doc.id)] });
      await readable("Home", [[".mastery-copy strong", partPages.length], [".document-card-copy > strong", 4], [".continue-card h2", 1], [".today-widget--wide span", 1]]);
      if (width < 981) {
        await page.$eval(".menu-button", (button) => button.click());
        await page.waitForSelector(".app-sidebar.open");
        await settled(page, `the menu ${at}`, { selector: ".app-sidebar" });
      }
      await readable("The menu", [[".sidebar-parts strong", partPages.length]]);
      if (width < 981) await page.$eval(".sidebar-close", (button) => button.click());
      await show(page, "#/library", ".library-page .document-card");
      await readable("The library", [[".document-card-copy > strong", 20]]);

      await show(page, `#/read/${encodeURIComponent(inLongestPart.id)}`, ".reader-view .markdown-body h1");
      await readable("A chapter", [[".reader-crumb > span", 1]]);
      const crumb = await page.$eval(".reader-crumb > span", (node) => ({ text: node.textContent, title: node.title }));
      const expected = width < 700 ? `Part ${inLongestPart.partNumber} · Chapter ${inLongestPart.chapterNumber}` : longestPart.title;
      assert(crumb.text === expected && crumb.title === longestPart.title, `a chapter ${at} is labelled “${crumb.text}” (${crumb.title}), not “${expected}”`);
      await show(page, `#/read/${encodeURIComponent(beside.id)}`, ".document-pagination button.next");
      await page.waitForFunction((title) => document.querySelector(".document-pagination button.next")?.textContent.includes(title), { timeout: 15_000 }, longestChapter.title);
      await readable("A chapter's end", [[".document-pagination button span", 2]]);
      if (width < 700) {
        // Pages without a chapter number never invent one.
        await show(page, `#/read/${encodeURIComponent(longestPart.id)}`, ".reader-view .markdown-body h1");
        await page.waitForFunction((title) => document.querySelector(".reader-view .markdown-body h1")?.textContent.includes(title), { timeout: 15_000 }, withoutPrefix(longestPart.title));
        assert(await page.$eval(".reader-crumb > span", (node) => node.textContent) === `Part ${longestPart.partNumber}`, "a Part's own page is not labelled with its number alone");
        const track = chapters.find((doc) => doc.title.startsWith("Track 2 "));
        await show(page, `#/read/${encodeURIComponent(track.id)}`, ".reader-view .markdown-body h1");
        await page.waitForFunction((title) => document.querySelector(".reader-view .markdown-body h1")?.textContent.includes(title), { timeout: 15_000 }, withoutPrefix(track.title));
        const trackLabel = await page.$eval(".reader-crumb > span", (node) => node.textContent);
        assert(trackLabel === `Part ${track.partNumber} · Track 2`, `“${track.title}” is labelled “${trackLabel}”`);
        await show(page, "#/read/notes%2F00-roadmap.md", ".reader-view .markdown-body h1");
        await page.waitForFunction(() => /Roadmap/.test(document.querySelector(".reader-view .markdown-body h1")?.textContent || ""), { timeout: 15_000 });
        assert(await page.$eval(".reader-crumb > span", (node) => node.textContent) === "Curriculum guides", "a guide lost its label");
      }
      await show(page, `#/board/${encodeURIComponent(longestPart.id)}`, ".board-canvas");
      await readable("The whiteboard", [[".board-header h1", 1]]);
      await roomToDraw(page, `the longest lecture's title ${at}`);
      assert(await page.$eval(".board-header h1", (node) => !node.hasAttribute("tabindex")), `a whiteboard title that fits ${at} takes a Tab stop`);
      if (width === 320) {
        // A learner's own title can be one endless word.
        const word = "Heteroscedasticity".repeat(7);
        await openOwnNote(page, `# ${word}\n\nOne sentence.`);
        await readable("An endless word in the library", [[".document-card-copy > strong", 1]]);
        await show(page, "#/notebook", ".notebook-document-row");
        await readable("An endless word in the notebook", [[".notebook-document-row .document-card-copy > strong", 1]]);
        const id = "custom/endless.md";
        await openHomeWith(page, { customDocuments: [{ id, title: word, raw: `# ${word}\n\nOne sentence.` }], progress: { [id]: 0.4 }, recent: [id], lastDocumentId: id });
        await page.waitForFunction((title) => document.querySelector(".continue-card h2")?.textContent === title, { timeout: 5_000 }, word);
        await readable("An endless word on Home", [[".continue-card h2", 1], [".today-widget--wide span", 1]]);
      }
      if (width < 700) await longBoardTitle(page, at);
    } catch (error) {
      assert(false, `titles ${at} broke: ${error.message}`);
    } finally {
      await context.close();
    }
  }
};

// A learner's own note gets its card text by the same rule as the lectures,
// here with a list and a table before its first sentence. A note without prose
// shows its own words, and one without words has no empty line in their place.
const ownNoteChecks = async () => {
  for (const [kind, note, expected] of [
    ["with a first sentence", "# My own note\n\n- a list item that is long enough to be taken for prose\n\n| a | table |\n|---|---|\n\nThe first sentence. And the start of ano", "The first sentence."],
    ["that is only a list", "# My list\n\n- **Milk**\n- Bread\n", "Milk · Bread"],
    ["that is only a title", "# My title\n", null],
  ]) {
    const { context, page } = await openPage(390);
    try {
      await openOwnNote(page, note);
      const teaser = await page.evaluate(() => document.querySelector(".library-page .document-card p")?.textContent ?? null);
      assert(teaser === expected, `an uploaded note ${kind}: its card reads ${JSON.stringify(teaser)}, not ${JSON.stringify(expected)}`);
      const id = "custom/own.md";
      await openHomeWith(page, { customDocuments: [{ id, title: "My own", raw: note }], progress: { [id]: 0.4 }, recent: [id], lastDocumentId: id });
      await page.waitForFunction(() => document.querySelector(".continue-card h2")?.textContent === "My own", { timeout: 5_000 });
      const home = await page.evaluate(() => {
        const card = document.querySelector(".continue-card");
        const above = card.querySelector(".continue-meta").previousElementSibling;
        return {
          text: card.querySelector(":scope > p")?.textContent ?? null,
          gap: Math.round(card.querySelector(".continue-meta").getBoundingClientRect().top - above.getBoundingClientRect().bottom),
        };
      });
      assert(home.text === expected && home.gap === 15, `an own note ${kind}: Home's card reads ${JSON.stringify(home.text)}, ${home.gap}px above the reading time`);
    } catch (error) {
      assert(false, `the card of an own note ${kind} broke: ${error.message}`);
    } finally {
      await context.close();
    }
  }
};

// A formula is a quoted line of text with low and high signs.
const readFormula = (page, start) => page.evaluate((text) => {
  const quote = [...document.querySelectorAll(".markdown-body blockquote")].find((node) => node.textContent.trim().startsWith(text));
  if (!quote) return { marks: "no such formula" };
  const box = quote.getBoundingClientRect();
  const range = document.createRange();
  range.selectNodeContents(quote);
  return {
    marks: [...quote.querySelectorAll("sub, sup")].map((node) => `${node.localName} ${node.textContent}`).join(", "),
    whole: box.left >= 0 && box.right <= innerWidth + 1 && quote.scrollWidth <= quote.clientWidth + 1
      && [...range.getClientRects()].every((rect) => rect.left >= box.left - 1 && rect.right <= box.right + 1 && rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1),
  };
}, start);
const smallestMark = (page) => page.$$eval(".markdown-body :is(sub, sup)", (nodes) => Math.min(...nodes.map((node) => Number.parseFloat(getComputedStyle(node).fontSize))));

// The chapter with the widest formulas and a low sign within a high one, on
// the narrowest phone; and MathML, which a learner's own text may still hold.
const formulaChecks = async () => {
  const { context, page } = await openPage(320);
  const open = async (id, title) => {
    await page.evaluate((value) => { location.hash = `#/read/${encodeURIComponent(value)}`; }, id);
    await page.waitForFunction((text) => document.querySelector(".reader-view .markdown-body h1")?.textContent.includes(text), { timeout: 15_000 }, title);
  };
  try {
    await open("notes/part-01-foundations/04-evaluation-and-metrics.md", "Evaluation and Metrics");
    const gain = await readFormula(page, "DCG@K");
    assert(gain.marks === "sub i=1, sup K, sup reli, sub i, sub 2" && gain.whole, `the formula of DCG@K at 320px is not whole: ${JSON.stringify(gain)}`);
    const smallest = await smallestMark(page);
    assert(smallest >= 12, `a low or high sign of chapter 4 has ${smallest}px at 320px`);
    const sideways = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert(sideways <= 1, `chapter 4 scrolls sideways by ${sideways}px at 320px`);

    const note = (title) => `# ${title}\n\n<math display="block"><mi>m</mi><mo>=</mo><mfrac><mi>a</mi><mi>b</mi></mfrac></math>\n`;
    const edited = "notes/part-01-foundations/01-ai-ml-mental-model.md";
    await openHomeWith(page, { customDocuments: [{ id: "custom/mathml.md", title: "My MathML", raw: note("My MathML") }], edits: { [edited]: note("My edited lesson") } });
    for (const [id, title] of [["custom/mathml.md", "My MathML"], [edited, "My edited lesson"]]) {
      await open(id, title);
      const drawn = await page.evaluate(() => {
        const [above, below] = [...document.querySelectorAll(".markdown-body math mfrac > mi")].map((node) => node.getBoundingClientRect());
        return Boolean(above?.width && below?.width) && above.bottom <= below.top + 1;
      });
      assert(drawn, `“${title}” does not draw its MathML fraction`);
    }
  } catch (error) {
    assert(false, `formulas at 320px broke: ${error.message}`);
  } finally {
    await context.close();
  }
};

const browser = await puppeteer.launch({
  executablePath: chromePath,
  headless: true,
  userDataDir: profile,
  args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
});

try {
  const page = await browser.newPage();
  // iPhone 16 Pro logical viewport in portrait orientation.
  await page.setViewport({ width: 402, height: 874, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text());
  });

  await page.goto(baseUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".welcome-block", { timeout: 10_000 });

  const home = await page.evaluate(() => ({
    width: window.innerWidth,
    rootWidth: document.documentElement.scrollWidth,
    title: document.title,
    partCount: document.querySelectorAll(".mastery-row").length,
    overflow: [...document.querySelectorAll("body *")]
      .filter((node) => {
        const style = getComputedStyle(node);
        return style.display !== "none" && style.visibility !== "hidden" && !node.closest('[aria-hidden="true"], [inert]');
      })
      .map((node) => {
        const rect = node.getBoundingClientRect();
        return { tag: node.tagName, className: node.className?.baseVal || node.className || "", left: rect.left, right: rect.right, width: rect.width };
      })
      .filter((item) => item.width > 1 && (item.left < -1 || item.right > window.innerWidth + 1))
      .slice(0, 12),
  }));
  assert(home.title === "Lumen AI Notes", "home title did not render");
  assert(home.partCount === partPages.length, `Home lists ${home.partCount} of the ${partPages.length} Parts`);
  assert(home.rootWidth <= home.width + 1, `home has horizontal overflow: ${home.rootWidth}px in a ${home.width}px viewport`);

  const readerId = encodeURIComponent("notes/part-01-foundations/01-ai-ml-mental-model.md");
  await page.goto(`${baseUrl}#/read/${readerId}`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".markdown-body blockquote sub", { timeout: 10_000 });
  await page.waitForFunction(() => document.querySelectorAll(".diagram-shell svg").length > 0, { timeout: 15_000 }).catch(() => {});
  const reader = await page.evaluate(() => ({
    title: document.querySelector(".markdown-body h1")?.textContent || "",
    formulas: [...document.querySelectorAll(".markdown-body blockquote")].filter((node) => node.querySelector("sub, sup")).length,
    diagrams: document.querySelectorAll(".diagram-shell svg").length,
    diagramNodes: [...document.querySelectorAll(".diagram-shell")].map((node) => node.outerHTML.slice(0, 500)),
    width: window.innerWidth,
    rootWidth: document.documentElement.scrollWidth,
  }));
  assert(reader.title.length > 0, "reader heading did not render");
  const discounted = await readFormula(page, "Gt =");
  assert(discounted.marks === "sub t, sub k=0, sup ∞, sub t+k+1" && discounted.whole, `chapter 1's formula of the discounted return is not whole: ${JSON.stringify(discounted)}`);
  const smallest = await smallestMark(page);
  assert(smallest >= 12, `a low or high sign of chapter 1 has ${smallest}px`);
  assert(reader.diagrams > 0, "Mermaid diagram did not render to SVG");
  assert(reader.rootWidth <= reader.width + 1, `reader has horizontal overflow: ${reader.rootWidth}px in a ${reader.width}px viewport`);

  const readerDiagramBeforeTheme = await page.$eval(".diagram-shell .mermaid", (node) => ({
    count: Number(node.dataset.diagramRenderCount),
    sourceLabel: node.querySelector("svg")?.textContent || "",
    originalTheme: document.documentElement.getAttribute("data-theme"),
    dark: getComputedStyle(document.documentElement).colorScheme.includes("dark"),
  }));
  const alternateTheme = readerDiagramBeforeTheme.dark ? "paper" : "dark";
  const setTheme = async (theme) => {
    await page.$eval('[aria-label="Open settings"]', (button) => button.click());
    await page.waitForSelector(".theme-choices");
    await page.$$eval(".theme-choices button", (buttons, label) => buttons.find((button) => button.textContent.includes(label)).click(), { system: "System", paper: "Paper", dark: "Night", contrast: "Contrast" }[theme]);
    await page.waitForFunction((value) => document.documentElement.dataset.theme === value, {}, theme);
    await page.$eval(".settings-close", (button) => button.click());
  };
  await setTheme(alternateTheme);
  await page.waitForFunction((count) => Number(document.querySelector(".diagram-shell .mermaid")?.dataset.diagramRenderCount) > count, { timeout: 15_000 }, readerDiagramBeforeTheme.count).catch(() => {});
  const readerDiagramAfterTheme = await page.$eval(".diagram-shell .mermaid", (node) => ({
    count: Number(node.dataset.diagramRenderCount),
    sourceLabel: node.querySelector("svg")?.textContent || "",
    failed: Boolean(node.querySelector(".diagram-diagnostic")),
  }));
  assert(readerDiagramAfterTheme.count > readerDiagramBeforeTheme.count, "Reader Mermaid did not rerender after a theme change");
  assert(readerDiagramAfterTheme.sourceLabel.includes("Artificial Intelligence"), "Reader theme rerender lost the original Mermaid definition");
  assert(!readerDiagramAfterTheme.failed, "Reader theme rerender converted a valid built-in diagram into an error");
  await setTheme(readerDiagramBeforeTheme.originalTheme || "system");

  const teachClicked = await page.$$eval(".document-tools .text-button", (buttons) => {
    const button = buttons.find((item) => item.textContent.includes("Teach"));
    button?.click();
    return Boolean(button);
  });
  assert(teachClicked, "teaching mode control was not found");
  const teachMode = await page.waitForSelector(".teach-mode", { timeout: 8_000 }).catch(() => null);
  assert(Boolean(teachMode), "teaching mode did not open");
  if (teachMode) {
    assert(await page.$(".teach-card"), "teaching mode did not render a teaching card");
    await page.click('button[aria-label="Next section"]');
    const teachingDiagram = await page.waitForSelector('.teach-mode .diagram-shell[data-diagram-status="rendered"] svg', { timeout: 15_000 }).catch(() => null);
    assert(Boolean(teachingDiagram), "teaching mode did not render the built-in Mermaid diagram");
    assert(!(await page.$(".teach-mode .diagram-diagnostic")), "teaching mode displayed an error for a valid built-in diagram");
    await page.click('button[aria-label="Exit teaching mode"]');
  }

  await page.click('.document-tools [aria-label="Open lecture actions"]');
  await page.waitForSelector(".reader-action-grid");
  const boardClicked = await page.$$eval(".reader-action-grid button", (buttons) => {
    const button = buttons.find((item) => item.textContent.includes("Whiteboard"));
    button?.click();
    return Boolean(button);
  });
  assert(boardClicked, "whiteboard control was not found");
  const boardCanvas = await page.waitForSelector(".board-canvas", { timeout: 8_000 }).catch(() => null);
  assert(Boolean(boardCanvas), "whiteboard did not open");
  if (boardCanvas) {
    const board = await page.$eval(".board-canvas", (canvas) => ({ width: canvas.width, height: canvas.height }));
    assert(board.width > 0 && board.height > 0, "whiteboard canvas has no drawing surface");
  }

  await openHomeWith(page, { reviewItems: [createReviewItem({ front: "What does a holdout estimate?", back: "Generalization.", documentId: "" })] });
  await page.goto(`${baseUrl}#/review`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".review-center-page");
  const review = await page.evaluate(() => ({ width: innerWidth, rootWidth: document.documentElement.scrollWidth, statCount: document.querySelectorAll(".review-stat-grid article").length }));
  assert(review.rootWidth <= review.width + 1, `review center has horizontal overflow: ${review.rootWidth}px in a ${review.width}px viewport`);
  assert(review.statCount === 4, "review center did not render all mastery summaries");
  await page.$eval(".review-title > button", (button) => button.click());
  await page.waitForSelector(".review-card-dialog");
  const reviewDialog = await page.$eval(".review-card-dialog", (node) => { const rect = node.getBoundingClientRect(); return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }; });
  assert(reviewDialog.left >= -1 && reviewDialog.right <= review.width + 1, "review authoring dialog overflows horizontally");
  assert(reviewDialog.top >= -1 && reviewDialog.bottom <= 875, "review authoring dialog is not contained in the iPhone viewport");

  await page.goto(baseUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".welcome-block");
  const cachedUrls = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    const cacheName = (await caches.keys()).find((name) => name.startsWith("lumen-ai-notes-v"));
    const cache = await caches.open(cacheName);
    return (await cache.keys()).map((request) => request.url);
  });
  const cachedCount = cachedUrls.length;
  assert(cachedCount >= 7, `offline cache is missing the application shell (${cachedCount} requests)`);
  assert(cachedUrls.some((url) => url.endsWith("/manifest.webmanifest")), "offline cache omitted the web app manifest");
  assert(cachedUrls.some((url) => /01-ai-ml-mental-model[^/]*\.js$/.test(url)), "visited lecture source was not cached on demand");
  assert(!cachedUrls.some((url) => /content-search[^/]*\.js$/.test(url)), "unused full-text search corpus was eagerly cached");

  const routeCache = await missingRouteFiles(page);
  assert(routeCache.files > 0 && routeCache.missing.length === 0, `service worker did not precache the route screens: ${routeCache.missing.join(", ") || "no route list"}`);
  // Warm tools arrive after the first idle, not at install (issue #95).
  const warmed = await page.waitForFunction(async () => {
    const list = await (await caches.match(new URL("./offline-routes.json", location.href).href))?.json();
    if (!Array.isArray(list?.warm) || !list.warm.length) return false;
    for (const file of list.warm) if (!(await caches.match(new URL(file, location.href).href))) return false;
    return true;
  }, { timeout: 30_000, polling: 250 }).then(() => true, () => false);
  const warmCache = await missingWarmFiles(page);
  assert(warmed && warmCache.files > 0, `the service worker did not warm the tools after the first idle: ${warmCache.missing.join(", ") || "no warm list"}`);

  // "Remove optional offline files" drops visited lectures but keeps the
  // route screens, or every screen would be unavailable offline again.
  const lectureUrl = cachedUrls.find((url) => /01-ai-ml-mental-model[^/]*\.js$/.test(url));
  await page.$eval('[aria-label="Open settings"]', (button) => button.click());
  const cleanup = await page.waitForSelector(".storage-cleanup:not([disabled])", { timeout: 15_000 }).catch(() => null);
  assert(Boolean(cleanup), "Storage health did not offer optional offline file cleanup");
  if (cleanup) {
    page.once("dialog", (dialog) => dialog.accept());
    await cleanup.click();
    const cleaned = await page.waitForFunction(() => /optional cached assets? removed/.test(document.body.textContent), { timeout: 15_000 }).catch(() => null);
    assert(Boolean(cleaned), "optional offline file cleanup did not report its result");
    assert(!(await page.evaluate((url) => caches.match(url).then(Boolean), lectureUrl)), "optional offline file cleanup kept the visited lecture");
    const afterCleanup = await missingRouteFiles(page);
    assert(afterCleanup.files > 0 && afterCleanup.missing.length === 0, `optional offline file cleanup removed route screens: ${afterCleanup.missing.join(", ") || "no route list"}`);
    // Warm tools are app code: cleanup keeps them rather than downloading them again.
    const warmAfterCleanup = await missingWarmFiles(page);
    assert(warmAfterCleanup.files > 0 && warmAfterCleanup.missing.length === 0, `optional offline file cleanup removed warm tools: ${warmAfterCleanup.missing.join(", ") || "no warm list"}`);
  }
  await page.$eval(".settings-close", (button) => button.click());

  await ownNoteChecks();
  await formulaChecks();
  await homeChecks();
  await titleChecks();

  // True offline: setOfflineMode does not block service-worker fetches, so it
  // cannot prove anything about the offline cache. Each case below gets its
  // own server (a fresh origin, service worker, and cache) and stops it.
  offlineChecks = await serverStoppedChecks(readerId, reader.title);

  assert(runtimeErrors.length === 0, `browser errors: ${runtimeErrors.join(" | ")}`);

  if (failures.length) {
    console.error("Visual audit failed:\n" + failures.map((failure) => `- ${failure}`).join("\n"));
    console.error("Current page excerpt:\n" + (await page.$eval("body", (body) => body.innerText.slice(0, 2_000))).replace(/\n{3,}/g, "\n\n"));
    if (home.overflow.length) console.error("Overflowing elements:\n" + JSON.stringify(home.overflow, null, 2));
    if (reader.diagramNodes.length) console.error("Diagram DOM:\n" + reader.diagramNodes.join("\n"));
    if (runtimeErrors.length) console.error("Runtime errors:\n" + runtimeErrors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Visual audit passed.");
    console.log(`Viewport: ${home.width}px; formulas: ${reader.formulas}; diagrams: ${reader.diagrams}; cached requests: ${cachedCount}`);
    console.log(`Server stopped: ${offlineChecks}`);
  }
} finally {
  await browser.close();
  await rm(profile, { recursive: true, force: true });
}
