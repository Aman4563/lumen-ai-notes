import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import puppeteer from "puppeteer-core";
import { pollValue, settled } from "./audit_waits.mjs";

/**
 * Minimal EPUB fixture (issue #12), zipped by hand: local headers + central
 * directory + EOCD. The importer never checks CRCs, so they stay zero.
 */
const buildAuditEpubBase64 = () => {
  const files = [
    ["META-INF/container.xml", '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ["OEBPS/book.opf", '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Audit Field Notes</dc:title></metadata><manifest><item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="two.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>'],
    ["OEBPS/one.xhtml", "<html><head><title>Optimizers</title></head><body><h1>Optimizers</h1><p>Momentum accumulates a running average of gradients so descent keeps moving through flat regions.</p></body></html>"],
    ["OEBPS/two.xhtml", "<html><head><title>Schedulers</title></head><body><h1>Schedulers</h1><p>Cosine decay anneals the learning rate smoothly toward zero across the training budget.</p></body></html>"],
  ];
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, "utf-8");
    const raw = Buffer.from(content, "utf-8");
    const data = zlib.deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    chunks.push(local, nameBytes, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(raw.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    central.push(Buffer.concat([entry, nameBytes]));
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(directory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, directory, eocd]).toString("base64");
};

const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-workflow-profile-"));
const downloadDirectory = await mkdtemp(join(tmpdir(), "lumen-workflow-downloads-"));
const runtimeErrors = [];
let browser;
let acceptDialogs = true;
let nativeDialogs = 0;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const clickByText = async (page, selector, text) => {
  const clicked = await page.$$eval(selector, (nodes, expected) => {
    const node = nodes.find((item) => item.textContent.replace(/\s+/g, " ").trim().includes(expected));
    node?.click();
    return Boolean(node);
  }, text);
  assert.ok(clicked, `could not find ${selector} containing “${text}”`);
};

const readStored = (page, key) => page.evaluate((storageKey) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction("study-data", "readonly");
    const get = transaction.objectStore("study-data").get(storageKey);
    get.onsuccess = () => resolve(get.result);
    get.onerror = () => reject(get.error);
  };
}), key);

const writeStored = (page, key, value) => page.evaluate(([storageKey, record]) => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction("study-data", "readwrite");
    transaction.objectStore("study-data").put(record, storageKey);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  };
}), [key, value]);

// The whiteboard page is fitted inside the canvas (issue #55); coordinates are
// fractions of the fitted page, which the canvas exposes as data attributes.
const boardPageBox = async (page) => {
  await page.waitForFunction(() => Number(document.querySelector(".board-canvas")?.dataset.pageWidth) > 0);
  return page.$eval(".board-canvas", (canvas) => {
    const rect = canvas.getBoundingClientRect();
    return { left: rect.left + Number(canvas.dataset.pageLeft), top: rect.top + Number(canvas.dataset.pageTop), width: Number(canvas.dataset.pageWidth), height: Number(canvas.dataset.pageHeight) };
  });
};
// On phones, shapes, ink, and page tools live in toolbar panels; open the
// panel that holds a control before clicking it like a user would.
const revealBoardControl = async (page, selector) => {
  const panel = await page.$eval(selector, (node) => {
    const container = node.closest("[data-board-panel]");
    return container?.hidden ? container.getAttribute("data-board-panel") : "";
  });
  if (!panel) return;
  await page.click(`[data-board-toggle="${panel}"]`);
  await page.waitForSelector(`[data-board-panel="${panel}"]:not([hidden])`);
};
// Selecting a tool re-renders the toolbar; tapping before the board reports
// the tool as active (or before layout settles) can land on the old tool.
const chooseBoardTool = async (page, label) => {
  await clickBoardControl(page, `button[aria-label="${label}"]`);
  await page.waitForFunction((name) => document.querySelector(`button[aria-label="${name}"]`)?.getAttribute("aria-pressed") === "true", { timeout: 5_000 }, label)
    .catch(() => assert.fail(`the ${label} tool never became active`));
};
// Records every pointer and click event so a missing board dialog can be
// explained from a CI log: did the click arrive, and on what?
const recordBoardEvents = (page) => page.evaluate(() => {
  window.__boardEvents = [];
  for (const type of ["pointerdown", "pointerup", "pointercancel", "lostpointercapture", "click"]) {
    window.addEventListener(type, (event) => window.__boardEvents.push(`${Math.round(event.timeStamp)} ${type} ${event.pointerType || ""}#${event.pointerId ?? ""} on ${event.target?.tagName}.${String(event.target?.className || "").slice(0, 40)}${event.defaultPrevented ? " (prevented)" : ""}`), { capture: true });
  }
});
// Explains a missing board dialog: the active tool, what the tap hit, any open
// toolbar panel, and the recorded event sequence.
const boardTapDiagnostics = (page, x, y) => page.evaluate(([px, py]) => {
  const hit = document.elementFromPoint(px, py);
  return JSON.stringify({ tool: document.querySelector('.board-primary-tools button[aria-pressed="true"], .tool-segment button[aria-pressed="true"]')?.getAttribute("aria-label"), canvasClass: document.querySelector(".board-canvas")?.className, hit: hit ? `${hit.tagName}.${hit.className}` : null, openPanel: document.querySelector("[data-board-panel]:not([hidden])")?.getAttribute("data-board-panel") || null, hint: document.querySelector(".board-hint")?.textContent, dialogs: document.querySelectorAll('[role="dialog"]').length, events: (window.__boardEvents || []).slice(-24) });
}, [x, y]);
const clickBoardControl = async (page, selector) => {
  await revealBoardControl(page, selector);
  await page.click(selector);
};
// Exports live in one labelled Export menu (issue #55).
const exportBoardAs = async (page, label) => {
  await page.click('[data-board-toggle="export"]');
  await page.waitForSelector("#board-export-menu:not([hidden])");
  await clickByText(page, '#board-export-menu [role="menuitem"]', label);
};
const boardCompositePixel = (page, fx, fy) => page.evaluate(([x, y]) => {
  const ink = document.querySelector(".board-canvas");
  const composite = document.createElement("canvas");
  composite.width = ink.width;
  composite.height = ink.height;
  const context = composite.getContext("2d");
  context.drawImage(document.querySelector(".board-canvas-backdrop"), 0, 0);
  context.drawImage(ink, 0, 0);
  const scale = ink.width / ink.getBoundingClientRect().width;
  const px = Math.round((Number(ink.dataset.pageLeft) + Number(ink.dataset.pageWidth) * x) * scale);
  const py = Math.round((Number(ink.dataset.pageTop) + Number(ink.dataset.pageHeight) * y) * scale);
  return [...context.getImageData(px, py, 1, 1).data];
}, [fx, fy]);

// Polls the persisted record until the predicate holds, so assertions target the
// durable IndexedDB state rather than racing the debounced whiteboard save.
const waitForStored = async (page, key, predicate, message, timeout = 10_000) => {
  const deadline = Date.now() + timeout;
  do {
    const value = await readStored(page, key).catch(() => null);
    if (value && predicate(value)) return value;
    await delay(150);
  } while (Date.now() < deadline);
  return assert.fail(message);
};

try {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDirectory,
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check"],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 402, height: 874, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  // A speech engine and clipboard the audit controls, in place before the app
  // runs. The lecture link checks' page installs the same ones.
  const installAuditMocks = () => {
    class TestUtterance {
      constructor(text) {
        this.text = text;
        this.rate = 1;
        this.pitch = 1;
        this.volume = 1;
      }
    }
    const listeners = new Map();
    const synthesis = {
      current: null,
      getVoices: () => [{ name: "Test Voice", lang: "en-IN", voiceURI: "test-voice", default: true, localService: true }],
      speak(utterance) { this.current = utterance; },
      cancel() { this.current = null; },
      pause() {},
      resume() {},
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); },
    };
    Object.defineProperty(window, "SpeechSynthesisUtterance", { configurable: true, value: TestUtterance });
    Object.defineProperty(window, "speechSynthesis", { configurable: true, value: synthesis });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value) => { window.__lumenCopiedText = String(value); } } });
  };
  await page.evaluateOnNewDocument(installAuditMocks);
  page.on("pageerror", (error) => runtimeErrors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(message.text());
  });
  page.on("dialog", (dialog) => {
    nativeDialogs += 1;
    return acceptDialogs ? dialog.accept() : dialog.dismiss();
  });

  const client = await page.createCDPSession();
  await client.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDirectory, eventsEnabled: true });

  const documentId = "notes/part-01-foundations/01-ai-ml-mental-model.md";
  await page.goto(`${baseUrl}#/read/${encodeURIComponent(documentId)}`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".markdown-body h1", { timeout: 15_000 });
  // READER-13: every lecture tool is on screen on a phone; none hides in an
  // unmarked sideways scroller.
  const hiddenTools = await page.$$eval(".document-tools button", (buttons) => buttons
    .filter((button) => button.getClientRects().length)
    .filter((button) => { const box = button.getBoundingClientRect(); return box.left < 0 || box.right > innerWidth; })
    .map((button) => button.textContent.trim()));
  assert.deepEqual(hiddenTools, [], "lecture tools overflow the phone screen");
  // Issue #52: a lecture opened by link (not a card) still counts as opened.
  await waitForStored(page, "profile", (stored) => stored.recent?.[0] === documentId, "a lecture opened by link never reached Recent");

  await page.click('button[aria-label="Open menu"]');
  await page.waitForFunction(() => document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.waitForFunction(() => document.querySelector(".app-sidebar")?.getBoundingClientRect().left >= -1);
  assert.equal(await page.$eval('.menu-button', (button) => button.getAttribute("aria-expanded")), "true", "menu did not expose its open state");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Close menu", "focus did not enter the opened sidebar");
  assert.equal(await page.evaluate(() => document.body.style.overflow), "hidden", "opening the mobile sidebar did not lock body scrolling");
  assert.equal(await page.$eval(".app-main", (node) => node.inert), true, "opening the mobile sidebar did not make the background inert");
  await page.click('.sidebar-close');
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.waitForFunction(() => !document.querySelector(".app-main")?.inert);
  assert.equal(await page.$eval('.menu-button', (button) => button.getAttribute("aria-expanded")), "false", "sidebar close did not update menu state");
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("menu-button")), true, "closing the sidebar did not return focus to the menu opener");
  assert.equal(await page.evaluate(() => document.body.style.overflow), "", "closing the sidebar did not restore body scrolling");
  await page.$eval('button[aria-label="Open menu"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.waitForFunction(() => !document.querySelector(".app-main")?.inert);
  await page.$eval('button[aria-label="Open menu"]', (button) => button.click());
  await page.waitForSelector('.sidebar-scrim');
  await page.mouse.click(390, 430);
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.setViewport({ width: 360, height: 800, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.$eval('button[aria-label="Open menu"]', (button) => { button.click(); button.click(); });
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open") && !document.querySelector(".sidebar-scrim"));
  await page.waitForFunction(() => !document.querySelector(".app-main")?.inert);
  await page.$eval('button[aria-label="Open menu"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".app-sidebar")?.getBoundingClientRect().left >= -1);
  await page.click(".sidebar-close");
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open"));
  await page.setViewport({ width: 402, height: 874, deviceScaleFactor: 1, isMobile: true, hasTouch: true });

  // CONTENT-002: the standalone HTML export downloads a self-contained page.
  await page.$eval('button[aria-label="Open lecture actions"]', (button) => button.click());
  await page.waitForSelector(".reader-action-menu");
  await clickByText(page, ".reader-action-grid button", "Export HTML");
  {
    let htmlPath = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !htmlPath) {
      const files = await readdir(downloadDirectory);
      const htmlName = files.find((name) => name.endsWith(".html"));
      if (htmlName) htmlPath = join(downloadDirectory, htmlName);
      else await delay(100);
    }
    assert.ok(htmlPath, "HTML export was not downloaded");
    const exported = await readFile(htmlPath, "utf8");
    assert.match(exported, /^<!doctype html>/);
    assert.ok(exported.includes("Exported from Lumen AI Notes"), "HTML export is missing its provenance footer");
    assert.doesNotMatch(exported, /src="https?:/, "HTML export must not reference external assets");
  }

  // Issue #12: Print / Save PDF opens the browser print dialog over the
  // print stylesheet. Headless Chrome has no dialog, so stub window.print.
  await page.evaluate(() => { window.__printCalls = 0; window.print = () => { window.__printCalls += 1; }; });
  await page.$eval('button[aria-label="Open lecture actions"]', (button) => button.click());
  await page.waitForSelector(".reader-action-menu");
  await clickByText(page, ".reader-action-grid button", "Print / Save PDF");
  await page.waitForFunction(() => window.__printCalls === 1, { timeout: 5_000 })
    .catch(() => assert.fail("the Print / Save PDF action did not invoke window.print"));

  // Quick-insert: a lecture selection lands in the AI tutor prompt.
  await page.$eval(".markdown-body", (article) => {
    const paragraph = [...article.querySelectorAll("p")].find((node) => node.textContent.trim().length > 80);
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  await page.waitForFunction(() => [...document.querySelectorAll(".document-tools button")].some((button) => button.classList.contains("selection-ready") && button.textContent.includes("Ask AI")), { timeout: 5_000 });
  await clickByText(page, ".document-tools button", "Ask AI");
  await page.waitForSelector(".ai-tutor__composer textarea", { timeout: 20_000 });
  const insertedPrompt = await page.$eval(".ai-tutor__composer textarea", (field) => field.value);
  assert.ok(insertedPrompt.includes("Explain this excerpt"), "the selection was not inserted into the AI prompt");
  await page.goto(`${baseUrl}#/read/${encodeURIComponent(documentId)}`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".markdown-body h1", { timeout: 15_000 });

  await page.$eval('button[aria-label="Open menu"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".app-sidebar")?.classList.contains("open"));
  await clickByText(page, ".sidebar-primary button", "Library");
  await page.waitForSelector(".library-page");
  await page.waitForFunction(() => !document.querySelector(".app-sidebar")?.classList.contains("open") && !document.querySelector(".sidebar-scrim"));
  await page.click('button[aria-label="Open menu"]');
  await clickByText(page, ".sidebar-primary button", "Read");
  await page.waitForSelector(".reader-view");

  await page.click(".markdown-body .code-copy");
  await page.waitForFunction(() => window.__lumenCopiedText?.length > 10);
  assert.ok((await page.evaluate(() => window.__lumenCopiedText)).length > 10, "code copy did not write the code block to the clipboard");

  await clickByText(page, ".document-tools button", "Actions");
  await page.waitForSelector(".reader-action-menu");
  await clickByText(page, ".reader-action-grid button", "Find in lecture");
  await page.waitForSelector(".reader-find input");
  await page.type(".reader-find input", "machine learning");
  await page.waitForFunction(() => document.querySelector(".reader-find > span")?.textContent.includes("/"));
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".reader-find", { hidden: true });

  await page.$eval(".reader-scroll", (node) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.62; node.dispatchEvent(new Event("scroll")); });
  // Measure once the reader has reacted to the scroll: the estimate shows
  // and the chrome has stopped moving (#138), not after a guessed 700 ms.
  await page.waitForFunction(() => /min/u.test(document.querySelector(".reading-time-left")?.textContent || ""), { timeout: 5_000 }).catch(() => {});
  await settled(page, "the reader after scrolling to 62%");
  // READER-6: the minutes-left estimate is visible, not under the toolbar.
  const timeLeft = await page.$eval(".reading-time-left", (node) => {
    const box = node.getBoundingClientRect();
    return { text: node.textContent, visible: node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)) };
  }).catch(() => null);
  assert.ok(timeLeft?.visible && /min/u.test(timeLeft.text), `the minutes-left estimate is not visible: ${JSON.stringify(timeLeft)}`);
  await page.$eval(".reader-scroll", (node) => { node.scrollTop = 0; node.dispatchEvent(new Event("scroll")); });
  await settled(page, "the reader back at its top");

  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Mark complete");
  await page.waitForFunction(() => document.querySelector(".complete-label")?.textContent.includes("Completed"));

  await page.click('button[aria-label="Bookmark"]');
  await page.click('button[aria-label="Personal notes"]');
  await page.waitForSelector('.personal-note-panel textarea');
  await page.type('.personal-note-panel textarea', "Use this for the SDE-III systems interview.");
  await page.click('.side-panel-mobile-head button[aria-label="Close panel"]');

  const selection = await page.$eval(".markdown-body", (article) => {
    const paragraph = [...article.querySelectorAll("p")].find((node) => node.textContent.trim().length > 90);
    if (!paragraph) return "";
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selected = window.getSelection();
    selected.removeAllRanges();
    selected.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    return paragraph.textContent.replace(/\s+/g, " ").trim().slice(0, 4_000);
  });
  assert.ok(selection.length > 90, "test lecture did not expose a selectable paragraph");
  await page.waitForSelector(".selection-toolbar");
  await clickByText(page, ".selection-toolbar button", "Clip");

  // Use a DOM click here because Safari-style retained text selection can keep
  // a transient native selection layer over the toolbar coordinates.
  await page.$eval('button[aria-label="Listen"]', (button) => button.click());
  await page.waitForSelector(".speech-popover");
  await clickByText(page, ".speech-popover button", "Read");
  await page.waitForSelector('.audio-bar');
  assert.equal(await page.$eval('.audio-bar', (node) => node.getAttribute("aria-label")), "Narration controls");
  await page.$eval('button[aria-label="Pause narration"]', (button) => button.click());
  await page.waitForSelector('button[aria-label="Resume narration"]');
  await page.$eval('button[aria-label="Resume narration"]', (button) => button.click());
  await page.waitForSelector('button[aria-label="Pause narration"]');
  await page.$eval('button[aria-label="Stop narration"]', (button) => button.click());

  await page.$eval(".reader-scroll", (node) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.62; node.dispatchEvent(new Event("scroll")); });
  await settled(page, "the finished lecture after scrolling to 62%");
  assert.equal(await page.$(".reading-time-left"), null, "a finished lecture names minutes that are left");
  // A text-size change keeps the passage being read in place instead of
  // jumping to the same scroll fraction of a longer article.
  const readingAnchor = await page.evaluate(() => {
    const top = document.querySelector(".reader-scroll").getBoundingClientRect().top;
    const block = [...document.querySelector(".markdown-body").children].find((node) => node.getBoundingClientRect().bottom > top + 1);
    block.dataset.auditAnchor = "true";
    return Math.round(block.getBoundingClientRect().top - top);
  });
  await page.$eval('button[aria-label="Reading appearance"]', (button) => button.click());
  await page.waitForSelector(".display-popover");
  const textSizeBefore = await page.$eval(".markdown-body", (node) => getComputedStyle(node).fontSize);
  await page.$eval('.display-popover input[type="range"]', (input) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "1.3");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The new size applies, then the reader re-anchors: read the passage's
  // place once it has held still for five frames, not 400 ms later (#138).
  const anchorAfterResize = await page.evaluate(async (before) => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const offset = () => Math.round(document.querySelector("[data-audit-anchor]").getBoundingClientRect().top - document.querySelector(".reader-scroll").getBoundingClientRect().top);
    const giveUpAt = performance.now() + 5_000;
    while (getComputedStyle(document.querySelector(".markdown-body")).fontSize === before && performance.now() < giveUpAt) await frame();
    let last = offset();
    for (let still = 0; still < 5 && performance.now() < giveUpAt;) {
      await frame();
      const now = offset();
      still = now === last ? still + 1 : 0;
      last = now;
    }
    return last;
  }, textSizeBefore);
  assert.ok(Math.abs(anchorAfterResize - readingAnchor) <= 24, `a text-size change moved the reading position (${readingAnchor}px to ${anchorAfterResize}px)`);
  // Restoring the text size re-anchors again. A jump the reader makes
  // itself (Back to top) must end that hold, so late layout, such as a
  // diagram finishing below, cannot pull the page back to the old passage.
  // Reduced motion makes the jump instant and one evaluate keeps every step
  // inside the hold's 900 ms window.
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  const afterBackToTop = await page.evaluate(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const textSize = document.querySelector('.display-popover input[type="range"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(textSize, "1");
    textSize.dispatchEvent(new Event("input", { bubbles: true }));
    await frame();
    document.querySelector('button[aria-label="Open lecture actions"]').click();
    await frame();
    [...document.querySelectorAll(".reader-action-grid button")].find((button) => button.textContent.includes("Back to top")).click();
    await frame();
    const lateLayout = document.createElement("div");
    lateLayout.style.height = "600px";
    document.querySelector(".markdown-body").append(lateLayout);
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    lateLayout.remove();
    return Math.round(document.querySelector(".reader-scroll").scrollTop);
  });
  await page.emulateMediaFeatures([]);
  assert.ok(afterBackToTop < 400, `late layout pulled Back to top back to the old passage (scrollTop ${afterBackToTop})`);
  // Return to the 62% reading place that later persistence checks expect.
  await page.$eval(".reader-scroll", (node) => { node.scrollTop = (node.scrollHeight - node.clientHeight) * 0.62; node.dispatchEvent(new Event("scroll")); });
  await waitForStored(page, "profile", (profile) => profile.readingPositions?.[documentId] >= 0.6, "the 62% reading place was not recorded");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".display-popover", { hidden: true });

  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Edit copy");
  await page.waitForSelector(".markdown-editor");
  await page.$eval(".markdown-editor", (textarea) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, `${textarea.value}\n\n## Production audit marker\n\nThis edit must persist across a complete reload. Its weights $w^T x$ render as math.\n`);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickByText(page, ".editor-toolbar button", "Save");
  await page.waitForFunction(() => document.querySelector(".markdown-body")?.innerText.includes("Production audit marker"));
  // READER-22: TeX in an edited copy renders through the sanitized KaTeX path.
  await page.waitForSelector(".markdown-body .katex", { timeout: 10_000 })
    .catch(() => assert.fail("TeX in an edited copy did not render as math"));

  // READER-9: Reset asks inside the app before discarding anything, and
  // Keep editing leaves the unsaved draft untouched.
  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Edit copy");
  await page.waitForSelector(".markdown-editor");
  await page.$eval(".markdown-editor", (textarea) => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(textarea, `${textarea.value}\nUnsaved reset guard marker.\n`);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const dialogsBeforeReset = nativeDialogs;
  await clickByText(page, ".editor-toolbar button", "Reset");
  await page.waitForSelector(".reset-confirm");
  assert.equal(nativeDialogs, dialogsBeforeReset, "Reset used a native dialog instead of the in-app confirmation");
  assert.match(await page.$eval(".reset-confirm", (node) => node.textContent), /unsaved changes/u, "the reset confirmation did not mention the unsaved changes it keeps");
  await clickByText(page, ".reset-confirm button", "Keep editing");
  await page.waitForSelector(".reset-confirm", { hidden: true });
  assert.ok((await page.$eval(".markdown-editor", (node) => node.value)).includes("Unsaved reset guard marker."), "cancelling Reset lost the unsaved draft");
  await clickByText(page, ".editor-toolbar button", "Close editor");
  await page.waitForSelector(".markdown-editor", { hidden: true });

  await clickByText(page, ".document-tools button", "Teach");
  await page.waitForSelector(".teach-mode");
  await page.click('button[aria-label="Hide teaching content for recall"]');
  await page.waitForSelector(".teach-recall");
  await clickByText(page, ".teach-recall button", "Reveal section");
  await page.waitForSelector(".teaching-markdown");
  await page.click('button[aria-label="Increase teaching text size"]');
  await page.click('button[aria-label="Reset teaching timer"]');
  await page.click('button[aria-label="Next section"]');
  assert.ok((await page.$eval(".teach-section-label", (node) => node.textContent)).includes("02"), "teaching mode did not advance sections");
  await page.click('button[aria-label="Exit teaching mode"]');

  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Whiteboard");
  await page.waitForSelector(".board-canvas");
  const boardKey = `board:${documentId}`;
  let canvasBox = await boardPageBox(page);
  // Let the browser synthesize the whole tap (touch events, then the click) with
  // real tap timing. Two separate touchStart/touchEnd messages could arrive far
  // apart on a starved CI runner, which Chrome reads as a long press: no click.
  const touchTap = (x, y) => client.send("Input.synthesizeTapGesture", { x, y, duration: 40, tapCount: 1, gestureSourceType: "touch" });
  await clickBoardControl(page, 'button[aria-label="Straight line"]');
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: canvasBox.left + canvasBox.width * 0.14, y: canvasBox.top + canvasBox.height * 0.14 }] });
  await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: canvasBox.left + canvasBox.width * 0.72, y: canvasBox.top + canvasBox.height * 0.2 }] });
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("1 object"));

  await clickBoardControl(page, 'button[aria-label="Arrow"]');
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.2, canvasBox.top + canvasBox.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.78, canvasBox.top + canvasBox.height * 0.68, { steps: 8 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));
  // Issue #55: a page records its authoring size on its first edit, so its
  // drawings keep their proportions on any other screen shape.
  await waitForStored(page, boardKey, (stored) => stored.pages?.[0]?.size?.width > 0 && stored.pages[0].objects.length === 2, "the first edit did not record the page's authoring size");
  await clickBoardControl(page, 'button[aria-label="Clear current page"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("0 objects"));
  await page.click('button[aria-label="Undo"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));

  // BOARD-1: text and sticky placement must survive a real touch tap in the
  // upper half of the board, where the tap's follow-up click used to land on
  // the new dialog's scrim and close it immediately.
  await recordBoardEvents(page);
  await chooseBoardTool(page, "Text");
  // Toolbar panels opened above (shapes, page tools) push the canvas down, and
  // wrap to more rows with wider fonts: re-measure before tapping.
  canvasBox = await boardPageBox(page);
  const textTap = [canvasBox.left + canvasBox.width * 0.28, canvasBox.top + canvasBox.height * 0.2];
  await touchTap(...textTap);
  await page.waitForSelector(".board-text-dialog", { timeout: 10_000 })
    .catch(async () => assert.fail(`a touch tap with the Text tool opened no dialog: ${await boardTapDiagnostics(page, ...textTap)}`));
  await delay(450);
  assert.ok(await page.$(".board-text-dialog"), "a touch tap for Text opened the dialog and closed it again");
  await page.type('.board-text-dialog textarea', "Gradient flow");
  await clickByText(page, ".board-text-dialog button", "Add to board");
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("3 objects"));

  // A browser may deliver a tap's pointer events but synthesize no click
  // (seen on Linux Chrome). Placement must not depend on that click.
  await chooseBoardTool(page, "Text");
  canvasBox = await boardPageBox(page);
  await page.evaluate(() => {
    window.__blockClicks = (event) => { event.stopImmediatePropagation(); event.preventDefault(); };
    window.addEventListener("click", window.__blockClicks, { capture: true });
  });
  const noClickTap = [canvasBox.left + canvasBox.width * 0.55, canvasBox.top + canvasBox.height * 0.82];
  await touchTap(...noClickTap);
  await page.waitForSelector(".board-text-dialog", { timeout: 10_000 })
    .catch(async () => assert.fail(`a touch tap with no synthesized click opened no Text dialog: ${await boardTapDiagnostics(page, ...noClickTap)}`));
  await page.evaluate(() => window.removeEventListener("click", window.__blockClicks, { capture: true }));
  await page.keyboard.press("Escape");
  await page.waitForSelector(".board-text-dialog", { hidden: true });

  await chooseBoardTool(page, "Sticky note");
  canvasBox = await boardPageBox(page);
  const stickyTap = [canvasBox.left + canvasBox.width * 0.7, canvasBox.top + canvasBox.height * 0.2];
  await touchTap(...stickyTap);
  await page.waitForSelector(".board-text-dialog", { timeout: 10_000 })
    .catch(async () => assert.fail(`a touch tap with the Sticky note tool opened no dialog: ${await boardTapDiagnostics(page, ...stickyTap)}`));
  await delay(450);
  assert.ok(await page.$(".board-text-dialog"), "a touch tap for Sticky note opened the dialog and closed it again");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".board-text-dialog", { hidden: true });
  await touchTap(canvasBox.left + canvasBox.width * 0.12, canvasBox.top + canvasBox.height * 0.58);
  await page.waitForSelector(".board-text-dialog");
  await page.type('.board-text-dialog textarea', "Explain the optimization trade-off");
  await clickByText(page, ".board-text-dialog button", "Add to board");
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("4 objects"));

  // BOARD-EDIT: double-clicking placed text reopens it for editing, prefilled.
  canvasBox = await boardPageBox(page);
  await page.mouse.click(canvasBox.left + canvasBox.width * 0.28 + 12, canvasBox.top + canvasBox.height * 0.2 + 10);
  await page.mouse.click(canvasBox.left + canvasBox.width * 0.28 + 12, canvasBox.top + canvasBox.height * 0.2 + 10, { clickCount: 2 });
  await page.waitForFunction(() => document.querySelector(".board-text-dialog textarea")?.value === "Gradient flow", { timeout: 5_000 })
    .catch(() => assert.fail("double-clicking placed text did not open it for editing"));
  // The editor focuses the text with the caret at its end, so typing appends.
  await page.waitForFunction(() => {
    const field = document.querySelector(".board-text-dialog textarea");
    return document.activeElement === field && field.selectionStart === field.value.length;
  }, { timeout: 5_000 }).catch(() => assert.fail("the text editor did not focus the text with the caret at its end"));
  await page.keyboard.type(" field");
  await clickByText(page, ".board-text-dialog button", "Save changes");
  await page.waitForSelector(".board-text-dialog", { hidden: true });
  await waitForStored(page, boardKey, (stored) => stored.pages[0].objects.some((item) => item.tool === "text" && item.text === "Gradient flow field"), "editing placed text was not persisted");

  // BOARD-13: with the drawing surface focused, Tab selects objects in z-order
  // and announces each one; focus stays on the surface while it does.
  await page.keyboard.press("Escape");
  await page.focus(".board-canvas");
  await page.keyboard.press("Tab");
  await page.waitForFunction(() => /1 of 4/.test(document.querySelector('.board-view > p[role="status"]')?.textContent || ""), { timeout: 5_000 })
    .catch(() => assert.fail("Tab on the drawing surface did not select and announce the first object"));
  assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("board-canvas")), true, "keyboard selection moved focus off the drawing surface");
  assert.ok(await page.$(".board-selection-actions"), "keyboard selection did not show the selection actions");
  await page.keyboard.press("Escape");

  await clickBoardControl(page, 'button[aria-label="Ellipse"]');
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.42, canvasBox.top + canvasBox.height * 0.24);
  await page.mouse.down();
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.72, canvasBox.top + canvasBox.height * 0.5, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("5 objects"));

  await page.click('button[aria-label="Select and move objects"]');
  await page.mouse.click(canvasBox.left + canvasBox.width * 0.16, canvasBox.top + canvasBox.height * 0.63);
  await page.waitForSelector('button[aria-label="Duplicate selected object"]');
  await page.click('button[aria-label="Duplicate selected object"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("6 objects"));
  await page.click('button[aria-label="Delete selected object"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("5 objects"));

  await clickBoardControl(page, 'button[aria-label="Dot background"]');
  await clickBoardControl(page, 'button[aria-label="Add whiteboard page"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 pages"));
  await clickBoardControl(page, 'button[aria-label="Duplicate whiteboard page"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("3 pages"));
  await page.$eval('.board-page-controls select', (select) => { select.value = select.options[0].value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("5 objects"));
  await clickBoardControl(page, 'button[aria-label="Rename whiteboard page"]');
  await page.waitForSelector(".board-rename-dialog input");
  await page.$eval(".board-rename-dialog input", (input) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "Core concepts");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickByText(page, ".board-rename-dialog button", "Save name");
  await page.waitForFunction(() => document.querySelector(".board-page-controls select")?.selectedOptions[0]?.textContent.includes("Core concepts"));

  // BUG-002 line matrix on the empty page 2: mouse line, pen-pressure line,
  // rejected tap, undo/redo, move/recolor/resize, page-switch + reload
  // persistence, and PNG export.
  await page.$eval(".board-page-controls select", (select) => { select.value = select.options[1].value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("0 objects"));
  await clickBoardControl(page, 'button[aria-label="Straight line"]');

  await page.mouse.move(canvasBox.left + canvasBox.width * 0.15, canvasBox.top + canvasBox.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.6, canvasBox.top + canvasBox.height * 0.35, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("1 object"));
  const mouseLineBoard = await waitForStored(page, boardKey, (stored) => stored.pages?.[1]?.objects?.length === 1, "mouse-drawn line was not persisted");
  const mouseLine = mouseLineBoard.pages[1].objects[0];
  assert.equal(mouseLine.tool, "line", "mouse-drawn object is not a line");
  assert.equal(mouseLine.points.length, 2, "mouse-drawn line does not store exactly two points");

  // CDP mouse events with pointerType "pen" reach the page as real pen pointer
  // events; force maps to PointerEvent.pressure (verified: pressure 0.9 arrives).
  await client.send("Input.dispatchMouseEvent", { type: "mousePressed", x: canvasBox.left + canvasBox.width * 0.15, y: canvasBox.top + canvasBox.height * 0.6, button: "left", buttons: 1, clickCount: 1, pointerType: "pen", force: 0.9 });
  await client.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: canvasBox.left + canvasBox.width * 0.4, y: canvasBox.top + canvasBox.height * 0.65, button: "left", buttons: 1, pointerType: "pen", force: 0.9 });
  await client.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: canvasBox.left + canvasBox.width * 0.6, y: canvasBox.top + canvasBox.height * 0.7, button: "left", buttons: 0, clickCount: 1, pointerType: "pen" });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));
  const penBoard = await waitForStored(page, boardKey, (stored) => stored.pages?.[1]?.objects?.length === 2, "pen-drawn line was not persisted");
  const penLine = penBoard.pages[1].objects[1];
  assert.equal(penLine.tool, "line", "pen-drawn object is not a line");
  assert.equal(penLine.points.length, 2, "pen-drawn line does not store exactly two points");
  assert.notEqual(penLine.width, mouseLine.width, "pen pressure did not change the stored stroke width, so the pen pointer path was not exercised");

  await page.mouse.move(canvasBox.left + canvasBox.width * 0.8, canvasBox.top + canvasBox.height * 0.85);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Drag across the board"));
  assert.ok((await page.$eval(".toast-live[role=status]", (node) => node.textContent)).includes("Drag across the board"), "the tap-rejection toast was not announced through the persistent status region");
  assert.ok((await page.$eval(".board-hint", (node) => node.textContent)).includes("2 objects"), "a rejected zero-length tap changed the object count");

  assert.equal(await page.$eval('button[aria-label="Redo"]', (button) => button.disabled), true, "Redo was enabled before any undo");
  await page.click('button[aria-label="Undo"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("1 object"));
  assert.equal(await page.$eval('button[aria-label="Redo"]', (button) => button.disabled), false, "undoing the pen line did not enable Redo");
  await page.click('button[aria-label="Redo"]');
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));
  assert.equal(await page.$eval('button[aria-label="Redo"]', (button) => button.disabled), true, "Redo did not disable again after restoring the pen line");

  await page.click('button[aria-label="Select and move objects"]');
  const grabX = canvasBox.left + canvasBox.width * 0.375;
  const grabY = canvasBox.top + canvasBox.height * 0.325;
  await page.mouse.click(grabX, grabY);
  await page.waitForSelector('button[aria-label="Duplicate selected object"]');
  await page.mouse.move(grabX, grabY);
  await page.mouse.down();
  await page.mouse.move(grabX + canvasBox.width * 0.1, grabY + canvasBox.height * 0.18, { steps: 5 });
  await page.mouse.up();
  await waitForStored(page, boardKey, (stored) => {
    const object = stored.pages?.[1]?.objects?.find((item) => item.id === mouseLine.id);
    return Boolean(object) && (object.points[0].x !== mouseLine.points[0].x || object.points[0].y !== mouseLine.points[0].y);
  }, "dragging the selected line did not persist moved points");
  await clickBoardControl(page, 'button[aria-label="Coral ink"]');
  assert.equal(await page.$eval('button[aria-label="Coral ink"]', (button) => button.getAttribute("aria-pressed")), "true", "the chosen ink is not exposed as pressed");
  await waitForStored(page, boardKey, (stored) => stored.pages?.[1]?.objects?.find((item) => item.id === mouseLine.id)?.color === "#e36f4a", "recoloring the selected line was not persisted");
  await page.$eval('input[aria-label="Stroke size"]', (input) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "8");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await waitForStored(page, boardKey, (stored) => stored.pages?.[1]?.objects?.find((item) => item.id === mouseLine.id)?.width === 8, "resizing the selected line stroke was not persisted");
  if (await page.$("[data-board-panel]:not([hidden])")) {
    await page.keyboard.press("Escape");
    await page.waitForSelector("[data-board-panel]:not([hidden])", { hidden: true });
  }

  // BOARD-001 multi-select: a marquee over both lines selects them, arrows
  // nudge the group, and copy/paste round-trips through the keyboard.
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.05, canvasBox.top + canvasBox.height * 0.15);
  await page.mouse.down();
  await page.mouse.move(canvasBox.left + canvasBox.width * 0.95, canvasBox.top + canvasBox.height * 0.95, { steps: 6 });
  await page.mouse.up();
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 objects selected"), { timeout: 5_000 })
    .catch(() => assert.fail("the marquee did not select both lines"));
  const beforeNudge = await readStored(page, boardKey);
  const nudgeReference = beforeNudge.pages[1].objects.find((item) => item.id === mouseLine.id).points[0].x;
  await page.keyboard.press("ArrowRight");
  await waitForStored(page, boardKey, (stored) => {
    const moved = stored.pages?.[1]?.objects?.find((item) => item.id === mouseLine.id);
    return Boolean(moved) && Math.abs(moved.points[0].x - nudgeReference - 0.01) < 0.001;
  }, "arrow nudging did not move the selected group by one percent");
  await page.keyboard.down("Control");
  await page.keyboard.press("c");
  await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 objects copied"), { timeout: 5_000 })
    .catch(() => assert.fail("copying the selection did not confirm"));
  await page.keyboard.down("Control");
  await page.keyboard.press("v");
  await page.keyboard.up("Control");
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("4 objects"), { timeout: 5_000 })
    .catch(() => assert.fail("pasting did not add the copied objects"));
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"), { timeout: 5_000 })
    .catch(() => assert.fail("deleting the pasted group did not restore the two-line page"));

  // Issue #55 regressions on the same page: edge nudges translate the whole
  // object instead of squashing it (BOARD-5); board keys never act from a
  // focused native control or behind a modal (BOARD-6); and the eraser removes
  // ink only, never the page background (BOARD-7).
  {
    await clickBoardControl(page, 'button[aria-label="Rectangle"]');
    await page.mouse.move(canvasBox.left + canvasBox.width * 0.8, canvasBox.top + canvasBox.height * 0.76);
    await page.mouse.down();
    await page.mouse.move(canvasBox.left + canvasBox.width * 0.95, canvasBox.top + canvasBox.height * 0.86, { steps: 4 });
    await page.mouse.up();
    const drawn = await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.length === 3, "the edge rectangle was not persisted");
    const edge = drawn.pages[1].objects[2];
    const edgeWidth = edge.points[1].x - edge.points[0].x;
    await page.$eval('button[aria-label="Select and move objects"]', (button) => button.click());
    await page.mouse.click(canvasBox.left + canvasBox.width * 0.875, canvasBox.top + canvasBox.height * 0.81);
    await page.waitForSelector(".board-selection-actions");
    for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "ArrowLeft", "ArrowLeft"]) {
      await page.keyboard.down("Shift");
      await page.keyboard.press(key);
      await page.keyboard.up("Shift");
    }
    const nudged = await waitForStored(page, boardKey, (stored) => {
      const item = stored.pages[1].objects.find((object) => object.id === edge.id);
      return Boolean(item) && item.points[0].x < edge.points[0].x - 0.05;
    }, "nudging the edge rectangle out and back did not persist");
    const nudgedEdge = nudged.pages[1].objects.find((object) => object.id === edge.id);
    assert.ok(Math.abs((nudgedEdge.points[1].x - nudgedEdge.points[0].x) - edgeWidth) < 1e-6, `edge nudges squashed the rectangle from ${edgeWidth} to ${nudgedEdge.points[1].x - nudgedEdge.points[0].x}`);

    await page.focus(".board-page-controls select");
    await page.keyboard.press("Delete");
    await page.focus(".board-canvas");
    await page.keyboard.press("?");
    await page.waitForSelector('[role="dialog"][aria-modal="true"]');
    await page.keyboard.press("Backspace");
    await page.keyboard.press("ArrowUp");
    await delay(600);
    const guarded = await readStored(page, boardKey);
    const guardedEdge = guarded.pages[1].objects.find((object) => object.id === edge.id);
    assert.ok(guardedEdge, "Delete on the page select or Backspace behind the shortcuts sheet removed the selected object");
    assert.deepEqual(guardedEdge.points, nudgedEdge.points, "an arrow key behind the shortcuts sheet moved the selected object");
    await page.keyboard.press("Escape");
    await page.waitForSelector('[role="dialog"][aria-modal="true"]', { hidden: true });
    await page.focus(".board-canvas");
    await page.keyboard.press("Delete");
    await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"), { timeout: 5_000 })
      .catch(() => assert.fail("deleting the edge rectangle from the drawing surface failed"));

    await page.click('button[aria-label="Pen"]');
    await page.mouse.move(canvasBox.left + canvasBox.width * 0.1, canvasBox.top + canvasBox.height * 0.9);
    await page.mouse.down();
    await page.mouse.move(canvasBox.left + canvasBox.width * 0.45, canvasBox.top + canvasBox.height * 0.9, { steps: 6 });
    await page.mouse.up();
    await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("3 objects"));
    await page.click('button[aria-label="Eraser"]');
    const pageSize = (await readStored(page, boardKey)).pages[1].size;
    // A dot of the 24px dot grid inside the eraser's path, clear of the stroke.
    const dotX = (24 * Math.round((0.25 * pageSize.width) / 24)) / pageSize.width;
    const dotY = (24 * Math.round((0.9 * pageSize.height) / 24) - 24) / pageSize.height;
    const referenceDot = await boardCompositePixel(page, dotX + 72 / pageSize.width, dotY);
    await page.mouse.move(canvasBox.left + canvasBox.width * dotX, canvasBox.top + canvasBox.height * 0.8);
    await page.mouse.down();
    await page.mouse.move(canvasBox.left + canvasBox.width * dotX, canvasBox.top + canvasBox.height * 0.98, { steps: 6 });
    await page.mouse.up();
    await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.some((object) => object.tool === "eraser"), "the eraser stroke was not persisted");
    const erasedDot = await boardCompositePixel(page, dotX, dotY);
    assert.equal(erasedDot[3], 255, `the eraser punched a transparent hole through the page (${erasedDot})`);
    assert.ok(erasedDot.slice(0, 3).every((channel, index) => Math.abs(channel - referenceDot[index]) <= 8), `the eraser removed the dot grid: ${erasedDot} vs ${referenceDot}`);
    assert.ok((await page.$eval(".board-hint", (node) => node.textContent)).includes("3 objects"), "eraser marks must not count as objects");
    await page.click('button[aria-label="Undo"]');
    await page.click('button[aria-label="Undo"]');
    await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.length === 2, "undoing the eraser test did not restore the two-line page");
    await page.$eval('button[aria-label="Select and move objects"]', (button) => button.click());
  }

  // BOARD-003: the SVG export is a valid standalone image of the page.
  await exportBoardAs(page, "SVG image");
  {
    let svgPath = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !svgPath) {
      const files = await readdir(downloadDirectory);
      const svgName = files.find((name) => name.endsWith(".svg"));
      if (svgName) svgPath = join(downloadDirectory, svgName);
      else await delay(100);
    }
    assert.ok(svgPath, "whiteboard SVG was not downloaded");
    const svgText = await readFile(svgPath, "utf8");
    assert.match(svgText, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.ok((svgText.match(/<path |<polyline /g) || []).length >= 2, "the SVG export is missing the drawn lines");
  }

  // BOARD-003 zoom: stepping in changes the level readout; reset restores it.
  assert.equal(await page.$eval('button[aria-label="Zoom out"]', (button) => button.disabled), true, "zoom out must disable at 100%");
  await page.$eval('button[aria-label="Zoom in"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".board-zoom-level")?.textContent === "125%", { timeout: 5_000 })
    .catch(() => assert.fail("zooming in did not reach 125%"));
  await page.$eval('button[aria-label="Reset zoom"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector(".board-zoom-level")?.textContent === "100%", { timeout: 5_000 })
    .catch(() => assert.fail("reset did not restore the identity view"));

  // Issue #11: lock refuses deletion, z-order reorders persist, snapped lines
  // land on the 24px grid, and the JSON interchange round-trips undoably.
  await page.mouse.click(grabX + canvasBox.width * 0.1, grabY + canvasBox.height * 0.18);
  await page.waitForSelector('button[aria-label="Lock selection"]', { timeout: 5_000 });
  await page.$eval('button[aria-label="Lock selection"]', (button) => button.click());
  await page.keyboard.press("Delete");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("locked"), { timeout: 5_000 })
    .catch(() => assert.fail("deleting a locked object did not refuse with the lock notice"));
  assert.ok((await page.$eval(".board-hint", (node) => node.textContent)).includes("2 objects"), "a locked object was deleted");
  await page.$eval('button[aria-label="Unlock selection"]', (button) => button.click());

  const orderBefore = (await readStored(page, boardKey)).pages[1].objects.map((item) => item.id);
  await page.$eval('button[aria-label="Bring selection forward"]', (button) => button.click());
  await waitForStored(page, boardKey, (stored) => {
    const order = stored.pages[1].objects.map((item) => item.id);
    return JSON.stringify(order) !== JSON.stringify(orderBefore);
  }, "bringing forward did not persist the new z-order");
  await page.$eval('button[aria-label="Send selection backward"]', (button) => button.click());
  await waitForStored(page, boardKey, (stored) => JSON.stringify(stored.pages[1].objects.map((item) => item.id)) === JSON.stringify(orderBefore), "sending backward did not restore the original order");
  await page.keyboard.press("Escape");

  await page.$eval('button[aria-label="Snap to grid"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelector('button[aria-label="Snap to grid"]')?.getAttribute("aria-pressed") === "true", { timeout: 5_000 })
    .catch(() => assert.fail("the snap toggle did not arm"));
  await page.$eval('button[aria-label="Straight line"]', (button) => button.click());
  // Measure the fitted page fresh for drawing; the grid lives in the page's
  // stored authoring pixels (issue #55), so the assertion uses that size.
  const snapBox = await boardPageBox(page);
  await page.mouse.move(snapBox.left + snapBox.width * 0.31, snapBox.top + snapBox.height * 0.11);
  await page.mouse.down();
  await page.mouse.move(snapBox.left + snapBox.width * 0.52, snapBox.top + snapBox.height * 0.23, { steps: 4 });
  await page.mouse.up();
  await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.length === 3, "the snapped line was not persisted");
  {
    const stored = await readStored(page, boardKey);
    const snapped = stored.pages[1].objects[2];
    const pageSize = stored.pages[1].size;
    assert.ok(pageSize?.width > 0 && pageSize?.height > 0, "the drawn page has no authoring size");
    for (const point of snapped.points) {
      const pixelX = point.x * pageSize.width;
      const pixelY = point.y * pageSize.height;
      assert.ok(Math.abs(pixelX - Math.round(pixelX / 24) * 24) < 0.6, `snapped x ${pixelX} is off-grid`);
      assert.ok(Math.abs(pixelY - Math.round(pixelY / 24) * 24) < 0.6, `snapped y ${pixelY} is off-grid`);
    }
  }
  await page.$eval('button[aria-label="Snap to grid"]', (button) => button.click());
  await page.$eval('button[aria-label="Select and move objects"]', (button) => button.click());
  await page.evaluate(() => {
    const buttons = [...document.querySelectorAll("button")];
    buttons.find((node) => node.getAttribute("aria-label") === "Undo")?.click();
  });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));

  // Issue #11: rotation — the handle above a single selection spins the
  // object about its bounds center; hit-testing follows the rotated shape;
  // the SVG export carries the transform.
  {
    const resetDisabled = await page.$eval(".board-zoom-level", (button) => button.disabled);
    if (!resetDisabled) {
      await page.$eval(".board-zoom-level", (button) => button.click());
      // Measure the page once the reset has rendered and settled (#138).
      await page.waitForFunction(() => document.querySelector(".board-zoom-level")?.disabled, { timeout: 5_000 });
      await settled(page, "the whiteboard after resetting zoom");
    }
    const rotateBox = await boardPageBox(page);
    await page.$eval('button[aria-label="Rectangle"]', (button) => button.click());
    await page.mouse.move(rotateBox.left + rotateBox.width * 0.6, rotateBox.top + rotateBox.height * 0.6);
    await page.mouse.down();
    await page.mouse.move(rotateBox.left + rotateBox.width * 0.8, rotateBox.top + rotateBox.height * 0.7, { steps: 4 });
    await page.mouse.up();
    await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.length === 3, "the rotation-test rectangle was not persisted");
    await page.$eval('button[aria-label="Select and move objects"]', (button) => button.click());
    await page.mouse.click(rotateBox.left + rotateBox.width * 0.7, rotateBox.top + rotateBox.height * 0.65);
    await page.waitForSelector(".board-selection-actions", { timeout: 5_000 });
    // The selection bar floats over the canvas, so selecting no longer
    // resizes it; measure the fitted page fresh anyway.
    const selectedBox = await boardPageBox(page);
    const centerX = selectedBox.left + selectedBox.width * 0.7;
    const centerY = selectedBox.top + selectedBox.height * 0.65;
    // Grab the rotate handle (top-center, 33px above the box) and swing the
    // pointer to due-east of the center: −90° of handle travel = +90° spin.
    const handleY = selectedBox.top + selectedBox.height * 0.6 - 33;
    await page.mouse.move(centerX, handleY);
    await page.mouse.down();
    await page.mouse.move(centerX + 50, (handleY + centerY) / 2, { steps: 3 });
    await page.mouse.move(centerX + 80, centerY, { steps: 5 });
    await page.mouse.up();
    const rotatedBoard = await waitForStored(page, boardKey, (stored) => Math.abs((stored.pages[1].objects[2].rotation || 0) - Math.PI / 2) < 0.05, "the rectangle's rotation did not persist near 90°");
    const rotation = rotatedBoard.pages[1].objects[2].rotation;
    // Hit-test in the rotated frame: a point below center at ~45% of the
    // object's pixel WIDTH is inside the rotated rectangle (its long side is
    // now vertical) but outside the unrotated bounds plus margin.
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".board-selection-actions"), { timeout: 5_000 });
    const deselectedBox = await boardPageBox(page);
    await page.mouse.click(deselectedBox.left + deselectedBox.width * 0.7, deselectedBox.top + deselectedBox.height * 0.65 + Math.round(deselectedBox.width * 0.09));
    await page.waitForSelector(".board-selection-actions", { timeout: 5_000 })
      .catch(() => assert.fail(`clicking inside the rotated footprint (rotation ${rotation}) did not select the object`));
    // SVG export carries the center-anchored transform.
    const svgExportStarted = Date.now();
    await exportBoardAs(page, "SVG image");
    let rotatedSvg = "";
    const svgDeadline = Date.now() + 10_000;
    while (Date.now() < svgDeadline && !rotatedSvg) {
      for (const name of await readdir(downloadDirectory)) {
        if (!name.endsWith(".svg")) continue;
        const candidate = await readFile(join(downloadDirectory, name), "utf8").catch(() => "");
        if (candidate.includes('transform="rotate(')) rotatedSvg = candidate;
      }
      if (!rotatedSvg) await delay(150);
    }
    assert.ok(rotatedSvg, `no exported SVG carried the rotation transform within ${Date.now() - svgExportStarted}ms`);
    assert.match(rotatedSvg, /transform="rotate\((8[5-9]|9[0-5])\./, "the exported rotation must be near 90 degrees");
    // BOARD-5 for rotated objects: the upright footprint would let the bar
    // travel past the edge, but its stored points must never be clamped into
    // a narrower shape. Nudge right into the edge, then back past the start.
    {
      const [start, end] = rotatedBoard.pages[1].objects[2].points;
      const storedWidth = end.x - start.x;
      await page.focus(".board-canvas");
      for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "ArrowLeft", "ArrowLeft", "ArrowLeft", "ArrowLeft"]) {
        await page.keyboard.down("Shift");
        await page.keyboard.press(key);
        await page.keyboard.up("Shift");
      }
      const nudged = await waitForStored(page, boardKey, (stored) => {
        const [first, last] = stored.pages[1].objects[2].points;
        return Math.abs(first.x - (start.x - (0.25 - Math.min(0.25, 1 - end.x)))) < 0.004 || last.x - first.x < storedWidth - 1e-6;
      }, "nudging the rotated rectangle out and back did not persist");
      const [first, last] = nudged.pages[1].objects[2].points;
      assert.ok(Math.abs((last.x - first.x) - storedWidth) < 1e-6, `edge nudges squashed the rotated rectangle's stored width from ${storedWidth} to ${last.x - first.x}`);
    }
    // Clean up: delete the test rectangle so later object-count pins hold.
    await page.keyboard.press("Delete");
    await waitForStored(page, boardKey, (stored) => stored.pages[1].objects.length === 2, "deleting the rotation-test rectangle did not persist");
  }

  await exportBoardAs(page, "Board JSON");
  {
    let boardJsonPath = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !boardJsonPath) {
      const files = await readdir(downloadDirectory);
      const name = files.find((file) => file.endsWith("-board.json"));
      if (name) boardJsonPath = join(downloadDirectory, name);
      else await delay(100);
    }
    assert.ok(boardJsonPath, "the board JSON export was not downloaded");
    const exported = JSON.parse(await readFile(boardJsonPath, "utf8"));
    assert.equal(exported.format, "lumen.board.v1");
    assert.ok(exported.pages.length >= 2, "the export must carry every page");
    assert.equal(exported.pages.flatMap((pageEntry) => pageEntry.objects).some((objectEntry) => "id" in objectEntry), false, "object ids must never travel");
    await page.$eval('input[type="file"][accept*="json"]', (input, payload) => {
      const file = new File([payload], "reimport-board.json", { type: "application/json" });
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, JSON.stringify(exported));
    await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("imported"), { timeout: 5_000 })
      .catch(() => assert.fail("importing the board JSON did not confirm"));
    // Empty pages deliberately do not import; expect 3 + the non-empty count.
    const expectedPages = 3 + exported.pages.filter((pageEntry) => pageEntry.objects.length).length;
    await page.waitForFunction((total) => document.querySelector(".board-hint")?.textContent.includes(`${total} pages`), { timeout: 5_000 }, expectedPages)
      .catch(() => assert.fail("imported pages did not append"));
    await page.evaluate(() => {
      const buttons = [...document.querySelectorAll("button")];
      buttons.find((node) => node.getAttribute("aria-label") === "Undo")?.click();
    });
    await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("3 pages"), { timeout: 5_000 })
      .catch(() => assert.fail("the board import was not undoable"));
  }

  await page.$eval(".board-page-controls select", (select) => { select.value = select.options[0].value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("5 objects"));
  await page.$eval(".board-page-controls select", (select) => { select.value = select.options[1].value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("2 objects"));
  await waitForStored(page, boardKey, (stored) => stored.activePageId === stored.pages[1].id && stored.pages[1].objects.length === 2, "line-matrix page state was not persisted before reload");
  await page.reload({ waitUntil: "networkidle2" });
  await page.waitForSelector(".board-canvas", { timeout: 15_000 });
  await page.waitForFunction(() => {
    const hint = document.querySelector(".board-hint")?.textContent || "";
    return hint.includes("2 objects") && hint.includes("3 pages");
  }, { timeout: 15_000 });

  await exportBoardAs(page, "PNG image");
  let boardPngPath;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const files = await readdir(downloadDirectory);
    const pngName = files.find((name) => name.endsWith(".png"));
    if (pngName) {
      boardPngPath = join(downloadDirectory, pngName);
      break;
    }
    await delay(100);
  }
  assert.ok(boardPngPath, "whiteboard PNG was not downloaded");
  // Read it once its size has stopped changing, not 150 ms later (#138).
  for (let previous = -1, attempt = 0; attempt < 50; attempt += 1) {
    const size = (await stat(boardPngPath).catch(() => null))?.size ?? -1;
    if (size > 0 && size === previous) break;
    previous = size;
    await delay(100);
  }
  const pngBytes = await readFile(boardPngPath);
  assert.ok(pngBytes.length > 0, "exported whiteboard PNG is empty");
  assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], "exported whiteboard file does not start with the PNG signature");

  // Issue #55 migration: a legacy page (no stored size) that has content keeps
  // every point, and a phone in landscape never freezes its short canvas onto
  // it, not even on the first edit there; shown in portrait, it adopts that
  // canvas without rewriting a point.
  {
    const legacyDocument = "notes/part-01-foundations/02-problem-framing-and-objectives.md";
    const legacyKey = `board:${legacyDocument}`;
    const legacyLine = { id: "legacy-line", tool: "line", color: "#17283e", fill: "#fff1a8", width: 3, fontSize: 24, text: "", locked: false, points: [{ x: 0.2, y: 0.3 }, { x: 0.6, y: 0.5 }] };
    await writeStored(page, legacyKey, { version: 2, activePageId: "legacy-page", background: "grid", pages: [{ id: "legacy-page", name: "Page 1", objects: [legacyLine] }], syncMeta: { revision: 1, updatedAt: "", writerId: "", conflicts: [] } });
    await page.setViewport({ width: 852, height: 393, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.goto(`${baseUrl}#/board/${encodeURIComponent(legacyDocument)}`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("1 object"), { timeout: 15_000 });
    await page.$eval('button[aria-label="Pen"]', (button) => button.click());
    const landscapeBox = await boardPageBox(page);
    await page.mouse.move(landscapeBox.left + landscapeBox.width * 0.3, landscapeBox.top + landscapeBox.height * 0.5);
    await page.mouse.down();
    await page.mouse.move(landscapeBox.left + landscapeBox.width * 0.5, landscapeBox.top + landscapeBox.height * 0.6, { steps: 5 });
    await page.mouse.up();
    const edited = await waitForStored(page, legacyKey, (stored) => stored.pages[0].objects.length === 2, "a pen stroke on a legacy page in landscape was not persisted");
    assert.equal("size" in edited.pages[0], false, `a landscape phone froze its short canvas ${JSON.stringify(edited.pages[0].size)} onto a legacy page with content`);
    assert.deepEqual(edited.pages[0].objects[0].points, legacyLine.points, "editing a legacy page rewrote its stored points");
    await page.setViewport({ width: 402, height: 874, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
    await page.reload({ waitUntil: "networkidle2" });
    await page.waitForSelector(".board-canvas", { timeout: 15_000 });
    const adopted = await waitForStored(page, legacyKey, (stored) => Boolean(stored.pages[0].size), "the legacy page did not adopt the portrait canvas it is shown on");
    const portraitCanvas = await page.$eval(".board-canvas", (canvas) => {
      const rect = canvas.getBoundingClientRect();
      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    });
    assert.deepEqual(adopted.pages[0].size, portraitCanvas, "the legacy page adopted a size other than the canvas it is shown on");
    assert.deepEqual(adopted.pages[0].objects[0].points, legacyLine.points, "adopting a size rewrote the legacy page's points");
    await page.goto(`${baseUrl}#/board/${encodeURIComponent(documentId)}`, { waitUntil: "networkidle2", timeout: 30_000 });
    await page.waitForFunction(() => document.querySelector(".board-hint")?.textContent.includes("3 pages"), { timeout: 15_000 });
  }

  await clickByText(page, ".bottom-nav button", "Notebook");
  await page.waitForSelector(".notebook-page");
  const notebookText = await page.$eval(".notebook-page", (node) => node.innerText);
  assert.match(notebookText, /1\s+Bookmarks/);
  assert.match(notebookText, /1\s+Personal notes/);
  assert.match(notebookText, /1\s+Edited copies/);
  assert.match(notebookText, /1\s+Clippings/);
  await page.type('.clipping-card textarea', "Connect this excerpt to model-system tradeoffs.");
  await page.click('button[aria-label="Create review card from clipping"]');
  await page.waitForSelector(".review-card-dialog");
  await page.waitForFunction((expected) => (
    [...document.querySelectorAll(".review-card-dialog textarea")][1]?.value.includes(expected)
  ), {}, selection.slice(0, 40));
  const clippingReviewAnswer = await page.$$eval(".review-card-dialog textarea", (nodes) => nodes[1]?.value || "");
  assert.ok(clippingReviewAnswer.includes(selection.slice(0, 40)), `clipping text was not carried into the review answer (received ${clippingReviewAnswer.length} characters)`);
  await clickByText(page, ".review-card-dialog button", "Add to review");
  await page.waitForSelector(".review-card-dialog", { hidden: true });
  await page.click('button[aria-label="Copy clipping"]');
  await page.waitForFunction((expected) => window.__lumenCopiedText?.includes(expected.slice(0, 40)), {}, selection);
  await page.type(".notebook-search input", "SDE-III systems interview");
  await page.waitForFunction(() => document.querySelectorAll(".note-card").length === 1);
  await page.click('.notebook-search button[aria-label="Clear notebook search"]');

  await clickByText(page, ".notebook-actions button", "New note");
  await page.waitForSelector(".create-note-dialog");
  await page.type('.create-note-dialog input[placeholder*="Transformer"]', "Acceptance Study Note");
  await page.type('.create-note-dialog input[placeholder*="transformers"]', "production, interview");
  await clickByText(page, ".create-note-dialog button", "Create and edit");
  await page.waitForSelector(".markdown-editor", { timeout: 15_000 });
  await page.$eval(".markdown-editor", (textarea) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, "# Acceptance Study Note Updated\n\nA production persistence proof for search and editing.\n");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickByText(page, ".editor-toolbar button", "Save");

  // CONTENT-001 revisions: the pre-save text became a revision; the history
  // dialog (in the editing surface) diffs it against the current draft and
  // can load it back. Saving closes the editor, so reopen it first.
  await page.waitForFunction(() => !document.querySelector(".editor-toolbar"), { timeout: 5_000 });
  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Edit copy");
  await page.waitForSelector(".editor-toolbar");
  await page.waitForFunction(() => [...document.querySelectorAll(".editor-toolbar button")].some((button) => button.textContent.includes("History (1)")), { timeout: 5_000 })
    .catch(() => assert.fail("saving over existing content did not create a revision"));
  await clickByText(page, ".editor-toolbar button", "History (1)");
  await page.waitForSelector(".revision-dialog");
  // READER-10: the history dialog is modal (focus inside, background inert)
  // and closes on Escape.
  assert.equal(await page.evaluate(() => document.querySelector(".revision-dialog").contains(document.activeElement) && document.querySelector(".reader-scroll").inert), true, "revision history did not take focus or make the reader inert");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".revision-dialog", { hidden: true });
  await clickByText(page, ".editor-toolbar button", "History (1)");
  await page.waitForSelector(".revision-dialog");
  await page.waitForFunction(() => [...document.querySelectorAll(".revision-dialog .diff-line.diff-removed")].some((line) => line.textContent.includes("Start writing here")), { timeout: 5_000 })
    .catch(() => assert.fail("the revision diff did not show the replaced line"));
  await clickByText(page, ".revision-dialog button", "Load into editor");
  await page.waitForFunction(() => document.querySelector(".markdown-editor")?.value.includes("Start writing here"), { timeout: 5_000 })
    .catch(() => assert.fail("loading a revision did not fill the editor"));
  await page.$eval(".markdown-editor", (textarea) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(textarea, "# Acceptance Study Note Updated\n\nA production persistence proof for search and editing.\n");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await clickByText(page, ".editor-toolbar button", "Save");
  await clickByText(page, ".bottom-nav button", "Notebook");
  await page.waitForFunction(() => document.querySelector(".notebook-page")?.innerText.includes("Acceptance Study Note Updated"));

  await page.$eval('.notebook-actions input[type="file"]', (input) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["# Uploaded Persistence Proof\n\nUploaded Markdown remains searchable."], "uploaded-proof.md", { type: "text/markdown" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".notebook-page")?.innerText.toLocaleLowerCase().includes("uploaded persistence proof"));
  assert.equal(await page.$$eval(".notebook-document-row", (rows) => rows.length), 2, "created and uploaded document controls were not rendered");
  await page.$eval('.notebook-document-row button[aria-label^="Duplicate"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 3);
  await page.$eval('.notebook-document-row button[aria-label^="Delete"]', (button) => button.click());
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 2);

  // DATA-003 recoverable trash: the deleted duplicate sits in the 30-day
  // trash, restores under a fresh id, and delete-forever really removes it.
  await page.waitForSelector(".notebook-trash .trash-row", { timeout: 5_000 });
  const trashCopy = await page.$eval(".notebook-trash .trash-row", (node) => node.textContent);
  assert.ok(trashCopy.includes("copy") && trashCopy.includes("30 days left"), `trash row did not show title and retention: ${trashCopy}`);
  await clickByText(page, ".notebook-trash .trash-row button", "Restore");
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 3, { timeout: 5_000 })
    .catch(() => assert.fail("restoring from trash did not return the document to the notebook"));
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".notebook-document-row")].find((node) => node.textContent.includes("copy"));
    row?.querySelector('button[aria-label^="Delete"]')?.click();
  });
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 2);
  await page.$eval('.notebook-trash button[aria-label$="forever"]', (button) => button.click());
  await page.waitForFunction(() => !document.querySelector(".notebook-trash"), { timeout: 5_000 })
    .catch(() => assert.fail("delete-forever did not empty the trash"));

  // CONTENT-001 duplicate detection: identical content is skipped, not doubled.
  await page.$eval('.notebook-actions input[type="file"]', (input) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["# Uploaded Persistence Proof\n\nUploaded Markdown remains searchable."], "uploaded-proof-again.md", { type: "text/markdown" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("duplicate"), { timeout: 5_000 })
    .catch(() => assert.fail("a duplicate upload did not warn"));
  assert.equal(await page.$$eval(".notebook-document-row", (rows) => rows.length), 2, "a duplicate upload must not grow the notebook");

  // CONTENT-001 organize: rename, pin, and a new collection with filter chips.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".notebook-document-row")].find((node) => node.textContent.includes("Acceptance Study Note Updated"));
    row?.querySelector('button[aria-label^="Organize"]')?.click();
  });
  await page.waitForSelector(".manage-doc-dialog");
  await page.$eval(".manage-doc-dialog input.text-input", (input) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "Acceptance Study Note Organized");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.select(".manage-doc-dialog select", "__new__");
  await page.type('.manage-doc-dialog input[placeholder*="Interview prep"]', "Interview prep");
  await page.$eval('.manage-doc-dialog .setting-toggle input[type="checkbox"]', (input) => input.click());
  await clickByText(page, ".manage-doc-dialog button", "Save");
  await page.waitForFunction(() => document.querySelector(".notebook-page")?.innerText.includes("Acceptance Study Note Organized"), { timeout: 5_000 });
  await page.waitForSelector(".collection-chips");
  await page.waitForFunction(() => [...document.querySelectorAll(".collection-chips button")].some((chip) => chip.textContent.includes("Interview prep (1)")), { timeout: 5_000 })
    .catch(async () => {
      const chips = await page.$$eval(".collection-chips button", (nodes) => nodes.map((node) => node.textContent));
      const stored = await readStored(page, "profile");
      assert.fail(`collection chip missing; chips=${JSON.stringify(chips)} collections=${JSON.stringify(stored?.collections)} docs=${JSON.stringify((stored?.customDocuments || []).map((doc) => ({ title: doc.title, collectionId: doc.collectionId })))}`);
    });
  await clickByText(page, ".collection-chips button", "Interview prep (1)");
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 1);
  assert.ok(await page.$(".pinned-marker"), "the pinned marker did not render");
  await clickByText(page, ".collection-chips button", "All (2)");
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 2);
  assert.ok((await page.$eval(".notebook-document-row", (node) => node.textContent)).includes("Organized"), "the pinned document must sort first");

  // Archive hides from the default list but stays reachable via the chip.
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".notebook-document-row")].find((node) => node.textContent.includes("Uploaded Persistence Proof"));
    row?.querySelector('button[aria-label^="Organize"]')?.click();
  });
  await page.waitForSelector(".manage-doc-dialog");
  await page.$eval(".manage-doc-dialog .setting-toggle:last-of-type input", (input) => input.click());
  await clickByText(page, ".manage-doc-dialog button", "Save");
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length === 1, { timeout: 5_000 })
    .catch(() => assert.fail("archiving did not hide the document from the default list"));
  await clickByText(page, ".collection-chips button", "Archived (1)");
  await page.waitForFunction(() => document.querySelector(".notebook-page")?.innerText.includes("Uploaded Persistence Proof"));
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".notebook-document-row")].find((node) => node.textContent.includes("Uploaded Persistence Proof"));
    row?.querySelector('button[aria-label^="Organize"]')?.click();
  });
  await page.waitForSelector(".manage-doc-dialog");
  await page.$eval(".manage-doc-dialog .setting-toggle:last-of-type input", (input) => input.click());
  await clickByText(page, ".manage-doc-dialog button", "Save");
  await page.waitForFunction(() => document.querySelectorAll(".collection-chips button").length === 2, { timeout: 5_000 });

  // The archive round-trip leaves the (now empty) Archived filter active;
  // return to All so new uploads are visible.
  await clickByText(page, ".collection-chips button", "All (");
  // Issue #12: HTML upload converts to Markdown; the link audit reports a
  // broken internal link; batch select archives and restores two documents.
  await page.$eval('.notebook-actions input[type="file"]', (input) => {
    const html = "<html><head><title>HTML Import Proof</title></head><body><h1>HTML Import Proof</h1><p>Converted <strong>cleanly</strong>.</p><p><a href=\"./missing-lecture.md\">a broken internal link</a></p><script>evil()</scr" + "ipt></body></html>";
    const transfer = new DataTransfer();
    transfer.items.add(new File([html], "import-proof.html", { type: "text/html" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".notebook-page")?.innerText.includes("HTML Import Proof"), { timeout: 5_000 })
    .catch(() => assert.fail("the HTML upload did not import"));
  {
    const stored = await waitForStored(page, "profile", (profile) => profile.customDocuments.some((doc) => doc.title === "HTML Import Proof"), "the converted document was not persisted");
    const imported = stored.customDocuments.find((doc) => doc.title === "HTML Import Proof");
    assert.ok(imported.raw.includes("**cleanly**"), "HTML did not convert to Markdown emphasis");
    assert.equal(imported.raw.includes("evil()"), false, "script content leaked through the importer");
  }
  await clickByText(page, ".notebook-heading-actions button", "Check links");
  await page.waitForSelector(".link-report.has-findings", { timeout: 5_000 });
  assert.ok((await page.$eval(".link-report", (node) => node.textContent)).includes("missing-lecture.md"), "the link audit missed the broken link");
  assert.ok((await page.$eval(".link-report li", (node) => node.textContent)).startsWith("HTML Import Proof"), "the link report must name the document by its title, not its storage id");
  await page.$eval('.link-report button[aria-label="Dismiss link report"]', (button) => button.click());

  await clickByText(page, ".notebook-heading-actions button", "Select");
  await page.$$eval(".batch-check input", (boxes) => boxes.slice(0, 2).forEach((box) => box.click()));
  await page.waitForSelector(".batch-toolbar", { timeout: 5_000 });
  await clickByText(page, ".batch-toolbar button", "Archive");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 documents updated"), { timeout: 5_000 })
    .catch(() => assert.fail("batch archive did not confirm"));
  await clickByText(page, ".collection-chips button", "Archived");
  await page.waitForFunction(() => document.querySelectorAll(".notebook-document-row").length >= 2, { timeout: 5_000 });
  await clickByText(page, ".notebook-heading-actions button", "Select");
  await page.$$eval(".batch-check input", (boxes) => boxes.slice(0, 2).forEach((box) => box.click()));
  await page.waitForSelector(".batch-toolbar");
  await page.evaluate(() => {
    const select = document.querySelector('.batch-toolbar select[aria-label="Assign selection to a collection"]');
    select.value = "__none__";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 documents updated"), { timeout: 5_000 });
  // Unarchive them back (the toolbar flips to Unarchive in the archived view).
  await clickByText(page, ".notebook-heading-actions button", "Select");
  await page.$$eval(".batch-check input", (boxes) => boxes.slice(0, 2).forEach((box) => box.click()));
  await page.waitForSelector(".batch-toolbar");
  await clickByText(page, ".batch-toolbar button", "Unarchive");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 documents updated"), { timeout: 5_000 });
  await clickByText(page, ".collection-chips button", "All (");

  // Issue #12: an EPUB fans out to one document per spine chapter through
  // the dependency-free zip reader, and the toast carries the book report.
  await page.$eval('.notebook-actions input[type="file"]', (input, base64) => {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], "field-notes.epub", { type: "application/epub+zip" }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, buildAuditEpubBase64());
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("2 chapters"), { timeout: 5_000 })
    .catch(() => assert.fail("the EPUB upload did not report its chapters"));
  {
    const stored = await waitForStored(page, "profile", (profile) => profile.customDocuments.some((doc) => doc.title === "Audit Field Notes: Schedulers"), "EPUB chapters were not persisted");
    const chapterOne = stored.customDocuments.find((doc) => doc.title === "Audit Field Notes: Optimizers");
    assert.ok(chapterOne, "the first spine chapter is missing");
    assert.ok(chapterOne.raw.includes("# Optimizers"), "EPUB XHTML did not convert to Markdown");
    assert.deepEqual(chapterOne.tags, ["epub"], "EPUB documents must carry the epub tag");
  }

  // Issues #7/#17: the device-evidence page probes capabilities, records a
  // manual verdict, and downloads a dated report.
  await page.goto(`${baseUrl}#/device-evidence`, { waitUntil: "networkidle2", timeout: 30_000 });
  await page.waitForSelector(".evidence-grid", { timeout: 10_000 });
  const evidenceText = (await page.$eval(".device-evidence-page", (node) => node.innerText)).toLocaleLowerCase();
  assert.ok(evidenceText.includes("secure context"), "auto checks did not render");
  assert.ok(evidenceText.includes("speech voices"), "the voice inventory row is missing");
  // Assisted check (machine-verified): run it and drive the mocked synthesis
  // to completion — the page must record its own pass with the voice used.
  await clickByText(page, ".evidence-assisted button", "Run speech check");
  await page.waitForFunction(() => window.speechSynthesis?.current, { timeout: 5_000 });
  await page.evaluate(() => window.speechSynthesis.current.onend());
  await page.waitForFunction(() => document.querySelector(".evidence-assisted-verdict")?.textContent.includes("pass"), { timeout: 5_000 })
    .catch(() => assert.fail("the assisted speech check did not record its own verdict"));
  await page.evaluate(() => {
    const check = document.querySelector(".evidence-checklist .evidence-check");
    [...check.querySelectorAll(".evidence-verdict button")].find((button) => button.textContent.includes("Pass"))?.click();
  });
  await page.type(".evidence-checklist .evidence-check .text-input", "desktop-audit smoke entry");
  // Simulate a failed endpoint explicitly: the same audit also runs against
  // the integrated server, where a real report upload should succeed.
  await page.setRequestInterception(true);
  const failEvidenceUpload = (request) => {
    if (new URL(request.url()).pathname === "/api/evidence") {
      void request.respond({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false }) });
    } else void request.continue();
  };
  page.on("request", failEvidenceUpload);
  await clickByText(page, ".evidence-actions button", "Send report to the Mac");
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Could not reach the Mac"), { timeout: 5_000 })
    .catch(() => assert.fail("the send action did not report its failure honestly"));
  await page.setRequestInterception(false);
  page.off("request", failEvidenceUpload);
  await clickByText(page, ".evidence-actions button", "Download JSON");
  {
    let evidencePath = "";
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !evidencePath) {
      const files = await readdir(downloadDirectory);
      const name = files.find((file) => file.startsWith("lumen-device-evidence-") && file.endsWith(".json"));
      if (name) evidencePath = join(downloadDirectory, name);
      else await delay(100);
    }
    assert.ok(evidencePath, "the evidence report was not downloaded");
    const report = JSON.parse(await readFile(evidencePath, "utf8"));
    assert.equal(report.format, "lumen.device-evidence.v1");
    assert.equal(typeof report.auto.secureContext, "boolean");
    assert.ok(report.auto.voices.total >= 1, "the voice inventory must reflect the mocked voice");
    const first = report.manual[0];
    assert.equal(first.result, "pass");
    assert.equal(first.verifiedBy, "human");
    assert.equal(first.note, "desktop-audit smoke entry");
    assert.ok(report.manual.length >= 8, "every tracker checklist item must be in the report");
    assert.ok(report.manual.slice(1).every((entry) => entry.result === "" && entry.verifiedBy === ""), "unanswered checks must export empty, never fabricated");
    const speechAssist = report.assisted.find((entry) => entry.id === "speech-liveness");
    assert.equal(speechAssist.result, "pass", "the assisted speech verdict must ride the report");
    assert.equal(speechAssist.verifiedBy, "automation");
    assert.ok(speechAssist.note.includes("on-device"), "the assisted note must name the voice class used");
  }
  await clickByText(page, ".bottom-nav button", "Notebook");
  await page.waitForSelector(".notebook-page");

  // DATA-003 activity ledger: the Home panel narrates the content operations.
  await clickByText(page, ".bottom-nav button", "Home");
  await page.waitForSelector(".activity-list", { timeout: 5_000 });
  const activityText = await page.$eval(".activity-list", (node) => node.innerText);
  assert.ok(activityText.includes("narchived 2 documents") && activityText.includes("Uploaded"), `activity ledger is missing the recent batch and upload entries: ${activityText.slice(0, 200)}`);
  await clickByText(page, ".bottom-nav button", "Notebook");
  await page.waitForSelector(".notebook-page");

  await clickByText(page, ".bottom-nav button", "Library");
  await page.waitForSelector(".library-search input");
  await page.click('button[aria-label="List layout"]');
  assert.ok(await page.$(".document-grid.list-layout"), "library list layout did not activate");
  assert.equal(await page.$eval('button[aria-label="List layout"]', (node) => node.getAttribute("aria-pressed")), "true", "the layout toggle must expose its pressed state");
  await page.type(".library-search input", "Uploaded Persistence Proof");
  await page.waitForFunction(() => /^1 result(?!s)/.test(document.querySelector(".library-results-meta")?.textContent || ""));
  assert.equal(await page.$eval('.library-view-controls select', (select) => select.selectedOptions[0].textContent), "Relevance", "search did not default to relevance sorting");
  await page.select('.library-view-controls select', "title");
  // Library search now resolves asynchronously in a Web Worker after the corpus
  // lazy-loads, so wait for the uploaded title instead of asserting immediately.
  await page.waitForFunction(
    () => document.querySelector(".document-grid")?.innerText.includes("Uploaded Persistence Proof"),
    { timeout: 10_000 },
  ).catch(() => assert.fail("uploaded document was not searchable"));

  // SEARCH-001 advanced lexical slice: saved searches, typo tolerance,
  // exclusions, and highlighted snippets.
  await page.click('button[aria-label="Save this search"]');
  await page.waitForFunction(() => document.querySelector('button[aria-label="Remove this saved search"]'), { timeout: 5_000 });
  await page.click('button[aria-label="Clear search"]');
  await page.waitForSelector(".library-search-shortcuts", { timeout: 5_000 });
  assert.ok(
    (await page.$eval(".library-search-shortcuts", (node) => node.textContent)).includes("Uploaded Persistence Proof"),
    "the saved search chip did not appear",
  );
  await page.$$eval(".library-search-shortcuts .search-chip button", (nodes) => nodes.find((node) => node.getAttribute("aria-label")?.startsWith("Run saved search"))?.click());
  await page.waitForFunction(
    () => document.querySelector(".library-search input")?.value === "Uploaded Persistence Proof"
      && document.querySelector(".document-grid")?.innerText.includes("Uploaded Persistence Proof"),
    { timeout: 10_000 },
  );
  await page.click('button[aria-label="Grid layout"]');
  await page.waitForFunction(() => Boolean(document.querySelector(".document-card mark")), { timeout: 5_000 })
    .catch(() => assert.fail("matched search terms were not highlighted in the snippet"));

  // A one-character typo in a long term must still find the document.
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "Uploaded Persistance Proof");
  await page.waitForFunction(
    () => document.querySelector(".document-grid")?.innerText.includes("Uploaded Persistence Proof"),
    { timeout: 10_000 },
  ).catch(() => assert.fail("typo tolerance did not surface the uploaded document"));
  await page.waitForFunction(() => document.querySelector(".library-correction")?.textContent.includes("persistence"), { timeout: 5_000 })
    .catch(() => assert.fail("a typo-only result set did not say which corrected word it matched"));

  // The -term operator excludes documents containing the term.
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "uploaded -persistence");
  await page.waitForFunction(
    () => {
      const grid = document.querySelector(".document-grid")?.innerText || "";
      const meta = document.querySelector(".library-results-meta")?.textContent || "";
      return meta.length > 0 && !grid.includes("Uploaded Persistence Proof");
    },
    { timeout: 10_000 },
  ).catch(() => assert.fail("-term exclusion still returned the excluded document"));
  // Field filters, plural folding, and per-Part facet counts (Wave 8).
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "title:uploaded");
  await page.waitForFunction(
    () => /^1 result(?!s)/.test(document.querySelector(".library-results-meta")?.textContent || "")
      && document.querySelector(".document-grid")?.innerText.includes("Uploaded Persistence Proof"),
    { timeout: 10_000 },
  ).catch(() => assert.fail("the title: field filter did not restrict to title matches"));
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "gradients");
  await page.waitForFunction(
    () => (document.querySelector(".document-grid")?.innerText || "").toLocaleLowerCase().includes("gradient"),
    { timeout: 10_000 },
  ).catch(() => assert.fail("plural folding did not match the singular form"));
  await page.waitForSelector(".library-facets", { timeout: 5_000 });
  // The chips are rebuilt as each result set lands: a chip found in one round trip can be gone by
  // the next, and its click would reach no one. So find, read and click it in one page task.
  const facet = await page.evaluate(() => {
    const chip = document.querySelector(".library-facets button");
    if (!chip) return null;
    const record = { label: chip.textContent, part: chip.textContent.match(/^Part (\d+ · .+?) \d+ results?$/)?.[1] };
    chip.click();
    return record;
  });
  assert.ok(facet, "no facet chip was on the page to click");
  assert.match(facet.label, /^Part \d+ · \S.* \d+ results?$/, `facet chips must show a part, its name and its count, saw “${facet.label}”`);
  const active = await pollValue(
    () => page.$eval(".filter-row select", (select) => (select.value ? select.selectedOptions[0].textContent : "no Part")),
    (text) => text === facet.part,
    { timeout: 5_000 },
  );
  assert.equal(active, facet.part, `clicking a facet chip did not focus its Part: clicked “${facet.label}”, the active filter is ${active}`);
  await page.$$eval(".filter-row button", (nodes) => nodes.find((node) => node.textContent === "All")?.click());
  await page.click('button[aria-label="Clear search"]');
  // The worker caps ranked results at 100, while the pre-search candidate list
  // shows every document — wait for a settled (capped) count before reading,
  // and require two identical consecutive reads: while the background index
  // is still filling, early queries return partial counts that then grow.
  const settledResultCount = async () => {
    await page.waitForFunction(() => {
      const match = document.querySelector(".library-results-meta")?.textContent.match(/(\d+) results?/);
      return match && Number(match[1]) <= 100;
    }, { timeout: 10_000 });
    let previous = -1;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const current = await page.$eval(".library-results-meta", (node) => Number(node.textContent.match(/(\d+) results?/)?.[1] || 0));
      if (current === previous) return current;
      previous = current;
      await delay(500);
    }
    return previous;
  };
  let formulaCount = 0;
  let plainCount = 0;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await page.type(".library-search input", "has:formula attention");
    formulaCount = await settledResultCount();
    await page.click('button[aria-label="Clear search"]');
    await page.type(".library-search input", "attention");
    plainCount = await settledResultCount();
    if (formulaCount > 0 && formulaCount <= plainCount) break;
    // Index still filling between the two reads — clear and try again.
    await page.click('button[aria-label="Clear search"]');
    await delay(1_000);
  }
  assert.ok(formulaCount > 0 && formulaCount <= plainCount, `has:formula must narrow results (${formulaCount} of ${plainCount})`);

  // Issue #52: built-in lectures show highlighted match context, not only uploads.
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "backpropagation");
  await page.waitForFunction(() => [...document.querySelectorAll(".document-card")].some((card) => /^Part \d/.test(card.querySelector(".document-card-copy > span")?.textContent || "") && card.querySelector("p mark")), { timeout: 10_000 })
    .catch(() => assert.fail("no built-in lecture showed a highlighted match snippet"));

  // Recents hold committed searches only (Enter commits), never each typed
  // prefix, and a query abandoned with Clear is not recorded.
  await page.keyboard.press("Enter");
  await page.click('button[aria-label="Clear search"]');
  await page.type(".library-search input", "attenti");
  await page.click('button[aria-label="Clear search"]');
  await page.waitForSelector(".library-search-shortcuts", { timeout: 5_000 });
  assert.equal(await page.$('.library-search-shortcuts button[aria-label="Repeat recent search attenti"]'), null, "a query abandoned with Clear was recorded as a recent search");
  const typedQueries = ["Uploaded Persistence Proof", "Uploaded Persistance Proof", "uploaded -persistence", "title:uploaded", "gradients", "has:formula attention", "attention", "backpropagation"];
  const recentLabels = await page.$$eval('.library-search-shortcuts .search-chip button[aria-label^="Repeat recent search"]', (nodes) => nodes.map((node) => node.textContent.trim()));
  assert.ok(recentLabels.includes("backpropagation"), `Enter did not record the search as recent: ${recentLabels.join(" | ")}`);
  assert.ok(recentLabels.every((label) => typedQueries.includes(label)), `recent searches recorded partial queries: ${recentLabels.join(" | ")}`);

  await page.$$eval(".library-search-shortcuts .search-chip button", (nodes) => nodes.find((node) => node.getAttribute("aria-label")?.startsWith("Remove saved search"))?.click());
  await page.waitForFunction(() => !document.querySelector('.library-search-shortcuts .search-chip button[aria-label^="Remove saved search"]'), { timeout: 5_000 });
  await page.type(".library-search input", "Uploaded Persistence Proof");
  await page.waitForFunction(() => document.querySelector(".document-grid")?.innerText.includes("Uploaded Persistence Proof"), { timeout: 10_000 });
  await page.select('.library-view-controls select', "title");

  // The grid lists other lectures until the typed search lands, and its cards are rebuilt as each set lands:
  // pick the note's card by its title and click it in one page task, not the first card found a round trip ago.
  const found = await page.evaluate((title) => {
    const card = [...document.querySelectorAll(".document-grid .document-card")]
      .find((node) => node.querySelector("strong")?.textContent.includes(title));
    card?.click();
    return Boolean(card);
  }, "Uploaded Persistence Proof");
  assert.ok(found, "the uploaded note's card was not in the grid to open");
  await page.waitForSelector(".reader-view");
  await page.waitForFunction((title) => document.querySelector(".reader-view .markdown-body h1")?.textContent.includes(title), { timeout: 10_000 }, "Uploaded Persistence Proof")
    .catch(() => assert.fail("the card opened another lecture, not the uploaded note"));
  await clickByText(page, ".document-tools button", "Actions");
  await clickByText(page, ".reader-action-grid button", "Edit copy");
  await page.waitForSelector(".markdown-editor");
  await page.type(".markdown-editor", "\nUnsaved navigation guard marker.");
  acceptDialogs = false;
  await page.goBack({ waitUntil: "domcontentloaded" });
  // The app puts the reader route back after the declined leave: it calls
  // history.forward() and, 80 ms later, pushes the route if it is still
  // missing. Wait for the route (#138), then let that 80 ms check pass, or
  // it can push the reader back over the next, accepted Back.
  await page.waitForFunction(() => location.hash.startsWith("#/read/") && document.querySelector(".markdown-editor"), { timeout: 5_000 }).catch(() => {});
  await delay(250);
  assert.ok(await page.$(".markdown-editor"), "canceling Back did not preserve the dirty editor");
  assert.ok(new URL(page.url()).hash.startsWith("#/read/"), "canceling Back did not restore the reader route");
  acceptDialogs = true;
  await page.goBack({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".library-page");
  assert.equal(new URL(page.url()).hash, "#/library", "browser Back did not restore the prior application route");

  await clickByText(page, ".bottom-nav button", "Notebook");
  await page.waitForSelector(".notebook-page");
  // Reload once what the reload check reads is stored (#138).
  await waitForStored(page, "profile", (profile) => profile.customDocuments.some((item) => item.title === "Acceptance Study Note Organized")
    && profile.customDocuments.some((item) => item.title.toLocaleLowerCase().includes("uploaded persistence proof"))
    && profile.personalNotes[documentId]?.includes("SDE-III systems interview"), "the notes were not stored before the reload");
  await page.reload({ waitUntil: "networkidle2" });
  await page.waitForSelector(".notebook-page");
  const reloadedText = await page.$eval(".notebook-page", (node) => node.innerText);
  assert.ok(reloadedText.includes("Acceptance Study Note Organized"), "created note (renamed via Organize) did not survive reload");
  assert.ok(reloadedText.toLocaleLowerCase().includes("uploaded persistence proof"), "uploaded note did not survive reload");
  assert.ok(reloadedText.includes("SDE-III systems interview"), "personal note did not survive reload");

  await page.click('button[aria-label="Open settings"]');
  await page.waitForSelector(".settings-drawer .settings-page");
  await clickByText(page, ".settings-drawer button", "Export backup");
  let backupPath;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const files = await readdir(downloadDirectory);
    const backupName = files.find((name) => name.startsWith("lumen-notes-backup-") && name.endsWith(".json"));
    if (backupName) {
      backupPath = join(downloadDirectory, backupName);
      break;
    }
    await delay(100);
  }
  assert.ok(backupPath, "backup JSON was not downloaded");
  const backup = JSON.parse(await readFile(backupPath, "utf8"));
  assert.equal(backup.format, "lumen-ai-notes-backup");
  assert.equal(backup.version, 4);
  assert.equal(backup.profileVersion, 4);
  assert.equal(backup.integrity.algorithm, "SHA-256");
  assert.equal(backup.integrity.cryptographic, true);
  assert.match(backup.integrity.digest, /^[0-9a-f]{64}$/);
  assert.equal(backup.summary.counts.customDocuments, 5, "created + uploaded + the HTML import proof + two EPUB chapters");
  assert.ok(backup.data.profile.clippings.length === 1, "backup omitted clippings");
  assert.equal(backup.data.profile.clippings[0].note, "Connect this excerpt to model-system tradeoffs.");
  assert.equal(backup.data.profile.reviewItems.length, 1, "backup omitted the source-linked review card");
  assert.equal(backup.data.profile.reviewItems[0].sourceClippingId, backup.data.profile.clippings[0].id, "review card lost its clipping source link");
  assert.ok(backup.data.profile.customDocuments.length === 5, "backup omitted created, uploaded, HTML-imported, or EPUB notes");

  // Issue #14 (SYNC-001): create a vault, export this device's sync file,
  // then fold a peer's file end to end — vault admission, decrypt, merge,
  // and idempotent re-import all proven against the real UI.
  const vaultPassphrase = "orbit-lantern-42-vault";
  await page.$eval('.sync-card input[type="password"]', (input, value) => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, vaultPassphrase);
  await clickByText(page, ".sync-card button", "Create sync vault");
  await page.waitForSelector(".sync-status-line", { timeout: 5_000 });
  await clickByText(page, ".sync-card button", "Export my sync file");
  let syncFilePath = "";
  {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && !syncFilePath) {
      const files = await readdir(downloadDirectory);
      const name = files.find((entry) => entry.endsWith(".lumenc"));
      if (name) syncFilePath = join(downloadDirectory, name);
      else await delay(150);
    }
  }
  assert.ok(syncFilePath, "the sync file did not download");
  const { decryptBackupFile, encryptBackupJson, readEncryptedHeader } = await import("../src/lib/backupCrypto.js");
  const { createBackup, preflightBackup } = await import("../src/lib/backup.js");
  const syncBytes = new Uint8Array(await readFile(syncFilePath));
  const syncHeader = readEncryptedHeader(syncBytes).header;
  assert.equal(syncHeader.format, "lumen.backup.enc.v2", "sync files must use the v2 container");
  assert.ok(syncHeader.vaultId && syncHeader.deviceId, "sync headers carry vault and device identity");
  assert.ok(syncFilePath.endsWith(`${syncHeader.deviceId}.lumenc`), "the file is named after its writing device");
  const syncChecked = await preflightBackup(await decryptBackupFile(syncBytes.buffer, vaultPassphrase));
  const peerRecords = {
    ...syncChecked.data,
    profile: {
      ...syncChecked.data.profile,
      customDocuments: [
        { id: "custom/peer-sync.md", title: "Synced Over The Vault", raw: "# Synced Over The Vault\n\nWritten on the peer device.", createdAt: "2026-09-02T09:00:00.000Z", updatedAt: "2026-09-02T09:00:00.000Z", tags: [] },
        ...syncChecked.data.profile.customDocuments,
      ],
    },
  };
  const peerBackup = await createBackup(peerRecords, { exportedAt: new Date().toISOString(), secureContext: true });
  const peerEncrypted = await encryptBackupJson(peerBackup.json, vaultPassphrase, { vaultId: syncHeader.vaultId, deviceId: "peer-device-0001", iterations: 100_000 });
  const peerPath = join(downloadDirectory, "peer-device-0001.lumenc");
  await writeFile(peerPath, Buffer.concat(peerEncrypted.blobParts.map((part) => Buffer.from(part))));
  const syncInput = await page.$('.sync-card input[type="file"]');
  await syncInput.uploadFile(peerPath);
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Merged 1 peer file"), { timeout: 20_000 })
    .catch(() => assert.fail("the peer sync file did not fold in"));
  await waitForStored(page, "profile", (profile) => profile.customDocuments.some((doc) => doc.id === "custom/peer-sync.md"), "the peer's document did not arrive through sync");
  // Idempotence: folding the same peer file again must not duplicate.
  // Dismiss the first toast so the wait below sees the SECOND import's toast.
  await page.$eval('.toast button[aria-label="Dismiss notification"]', (button) => button.click());
  await page.waitForFunction(() => !document.querySelector(".toast"), { timeout: 5_000 });
  await syncInput.uploadFile(peerPath);
  await page.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("Export your sync file now"), { timeout: 20_000 });
  {
    const stored = await readStored(page, "profile");
    assert.equal(stored.customDocuments.filter((doc) => doc.title === "Synced Over The Vault").length, 1, "re-importing the same sync file duplicated records");
    assert.equal(stored.customDocuments.length, 6, "sync fold changed unrelated documents");
  }

  await clickByText(page, ".theme-choices button", "Night");
  await clickByText(page, ".settings-drawer button", "Restore reading defaults");
  assert.ok(await page.$('.theme-choices button.active:nth-child(1)'), "reading defaults did not restore the system theme");
  await clickByText(page, ".settings-drawer button", "Show installation steps");
  await page.waitForSelector(".install-sheet");
  await page.keyboard.press("Escape");
  await page.waitForSelector(".install-sheet", { hidden: true });

  const storedProfile = await readStored(page, "profile");
  const storedBoard = await readStored(page, `board:${documentId}`);
  assert.ok(storedProfile.bookmarks.includes(documentId), "bookmark was not persisted");
  assert.equal(storedProfile.personalNotes[documentId], "Use this for the SDE-III systems interview.");
  assert.ok(storedProfile.edits[documentId].includes("Production audit marker"), "edited source was not persisted");
  assert.ok(storedProfile.progress[documentId] >= 0.6, "maximum reading progress was not persisted");
  assert.ok(storedProfile.readingPositions[documentId] >= 0.6, "reading position was not persisted");
  assert.equal(storedProfile.clippings.length, 1);
  assert.equal(storedProfile.customDocuments.length, 6, "5 local + 1 arrived through the sync vault");
  assert.equal(storedBoard.version, 2, "whiteboard was not stored in the versioned document format");
  assert.equal(storedBoard.background, "dots", "whiteboard background was not persisted");
  assert.equal(storedBoard.pages.length, 3, "whiteboard pages were not persisted");
  assert.equal(storedBoard.pages[0].name, "Core concepts", "whiteboard page rename was not persisted");
  assert.equal(storedBoard.pages[0].objects.length, 5, "advanced whiteboard objects were not persisted");
  assert.ok(storedBoard.pages[0].objects.some((object) => object.tool === "line" && object.points.length === 2), "touch-drawn straight line was not persisted");
  const lineMatrixObjects = storedBoard.pages[1].objects;
  assert.equal(lineMatrixObjects.length, 2, "line-matrix page did not persist both lines");
  assert.ok(lineMatrixObjects.every((object) => object.tool === "line" && object.points.length === 2), "line-matrix page contains a non two-point line object");
  const storedMouseLine = lineMatrixObjects.find((object) => object.id === mouseLine.id);
  const storedPenLine = lineMatrixObjects.find((object) => object.id === penLine.id);
  assert.equal(storedMouseLine.color, "#e36f4a", "recolored line did not survive to the end of the session");
  assert.equal(storedMouseLine.width, 8, "resized line stroke did not survive to the end of the session");
  assert.notEqual(storedPenLine.width, mouseLine.width, "pen-pressure stroke width did not survive to the end of the session");
  // Issue #9: a per-Part readiness check builds from the learner's own cards,
  // grades with the self rubric, records an assessment, and feeds misses into
  // the mistake notebook.
  await page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const transaction = request.result.transaction("study-data", "readwrite");
      const store = transaction.objectStore("study-data");
      const get = store.get("profile");
      get.onsuccess = () => {
        const profile = get.result;
        const stamp = new Date().toISOString();
        // Part 02 has no cards from earlier flows, so the pool is exactly
        // these four: three prose answers (choice questions — each has three
        // distinct distractors) plus one numeric answer (auto-graded).
        const partDoc = "notes/part-02-mathematics/01-notation-algebra-functions.md";
        profile.reviewItems = [...(profile.reviewItems || []), ...[1, 2, 3, 4].map((index) => ({
          id: `readiness-card-${index}`,
          type: "basic",
          front: `Readiness prompt ${index}?`,
          back: index === 4 ? "42" : `Readiness answer ${index}`,
          documentId: partDoc,
          tags: [],
          suspended: false,
          archived: false,
          buriedOnDay: "",
          dueAt: stamp,
          intervalDays: 1,
          ease: 2.5,
          repetitions: 1,
          reviewCount: 1,
          lapses: 0,
          createdAt: stamp,
          updatedAt: stamp,
          lastReviewedAt: stamp,
        }))];
        store.put(profile, "profile");
      };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    };
  }));
  await page.reload({ waitUntil: "networkidle2", timeout: 30_000 });
  await clickByText(page, ".bottom-nav button", "Home");
  await page.waitForSelector(".mastery-grid");
  await page.evaluate(() => {
    const row = [...document.querySelectorAll(".mastery-row")].find((node) => node.querySelector(".mastery-part")?.textContent === "02");
    row?.querySelector(".mastery-check")?.click();
  });
  await page.waitForSelector(".assessment-dialog", { timeout: 5_000 });
  await clickByText(page, ".assessment-dialog button", "Start");
  // Answer helper: choice questions pick right/wrong by text; the numeric
  // question types a tolerant variant of the answer ("42.0" for "42").
  // Issue #54 (REV-7/REV-12/REV-15): each question takes focus, a stray scrim
  // tap mid-check asks before discarding answers, and choices are a radio group.
  let guardChecked = false;
  let radioChecked = false;
  const checkLeaveGuard = async () => {
    await page.waitForFunction(() => document.activeElement?.id === "assessment-title" && document.activeElement.textContent.includes("Question 2"), { timeout: 5_000 })
      .catch(() => assert.fail("the next question must take focus"));
    await page.$eval(".assessment-layer .modal-scrim", (node) => node.click());
    await page.waitForSelector(".assessment-leave", { timeout: 5_000 });
    assert.ok((await page.$eval(".assessment-leave", (node) => node.textContent)).includes("1 answer so far will be lost"), "the leave prompt must say what would be lost");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".assessment-leave") && document.querySelector(".assessment-dialog h2")?.textContent.includes("Question 2"), { timeout: 5_000 })
      .catch(() => assert.fail("Escape on the leave prompt must return to the same question"));
    guardChecked = true;
  };
  const checkRadioKeys = async () => {
    const before = await page.$$eval(".assessment-option", (nodes) => nodes.map((node) => node.tabIndex));
    assert.equal(before.filter((index) => index === 0).length, 1, "a radio group exposes exactly one tab stop");
    await page.focus(".assessment-option");
    await page.keyboard.press("ArrowDown");
    const after = await page.$$eval(".assessment-option", (nodes) => nodes.map((node) => [node.getAttribute("aria-checked"), document.activeElement === node]));
    assert.deepEqual(after[1], ["true", true], "ArrowDown must move focus and selection to the next option");
    radioChecked = true;
  };
  const answerRound = async (wrongOnQuestions, guard = false) => {
    for (let answered = 0; answered < 4; answered += 1) {
      await page.waitForFunction(() => document.querySelector(".assessment-options") || document.querySelector(".assessment-numeric"), { timeout: 5_000 });
      if (guard && answered === 1) await checkLeaveGuard();
      if (guard && !radioChecked && await page.$(".assessment-option")) await checkRadioKeys();
      if (await page.$(".assessment-numeric")) {
        await page.$eval(".assessment-numeric input", (input, value) => {
          const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
          setter.call(input, value);
          input.dispatchEvent(new Event("input", { bubbles: true }));
        }, wrongOnQuestions.has(answered) ? "41" : "42.0");
        await clickByText(page, ".assessment-numeric button", "Submit answer");
        continue;
      }
      const prompt = await page.$eval(".assessment-prompt", (node) => node.textContent);
      const cardNumber = prompt.match(/Readiness prompt (\d)/)?.[1];
      await page.$$eval(".assessment-option", (options, expected) => {
        const right = options.find((option) => option.textContent.trim() === expected);
        const wrong = options.find((option) => option.textContent.trim() !== expected);
        (expected ? right : wrong)?.click();
      }, wrongOnQuestions.has(answered) ? "" : `Readiness answer ${cardNumber}`);
      await clickByText(page, ".assessment-options .button", "Submit answer");
    }
    await page.waitForFunction(() => document.querySelector(".assessment-dialog h2")?.textContent.includes("%"), { timeout: 5_000 });
  };
  // Round 1: miss two of four (questions 2 and 3) → 50%.
  await answerRound(new Set([1, 2]), true);
  assert.ok(guardChecked && radioChecked, "the leave guard and radio keys must both be exercised");
  assert.ok(await page.evaluate(() => document.activeElement?.id === "assessment-title" && document.activeElement.textContent.includes("%")), "the result heading must take focus so the score is read");
  assert.ok((await page.$eval(".assessment-dialog", (node) => node.textContent)).includes("2 misses added to your mistake notebook"), "misses did not report to the notebook");
  assert.equal((await page.$$(".assessment-missed-link")).length, 2, "each missed question must link its source lecture");
  // Retry (issue #9): same frozen questions, a fresh attempt, all correct.
  await clickByText(page, ".assessment-dialog button", "Retry this check");
  await answerRound(new Set());
  assert.ok((await page.$eval(".assessment-dialog h2", (node) => node.textContent)).includes("100%"), "the retry round must score 100%");
  await clickByText(page, ".assessment-dialog button", "Done");
  const assessedProfile = await waitForStored(page, "profile", (stored) => (stored.assessments || []).length === 2, "both assessment attempts must persist");
  const percents = assessedProfile.assessments.map((record) => record.percent).sort((left, right) => left - right);
  assert.deepEqual(percents, [50, 100], "the two attempts must score 50% then 100%");
  assert.ok(assessedProfile.assessments.every((record) => record.questions.length === 4), "questions must be embedded frozen in each record");
  assert.ok(assessedProfile.assessments.some((record) => record.questions.some((question) => question.type === "numeric")), "the numeric question type must be recorded");
  assert.ok(assessedProfile.mistakes.filter((mistake) => (mistake.tags || []).includes("assessment")).length >= 2, "assessment misses must land in the mistake notebook");
  await page.waitForFunction(() => document.querySelector(".mastery-grid")?.textContent.includes("last check 100%"), { timeout: 5_000 })
    .catch(() => assert.fail("the mastery row did not surface the latest readiness score"));

  // Issue #204: a browser's own error text never reaches a toast or the speech check. Both
  // failures below throw the same planted sentence.
  {
    const PLANTED = "Planted browser sentence: https://internal.example/x.js";
    const errorContext = await browser.createBrowserContext();
    try {
      const errorPage = await errorContext.newPage();
      errorPage.on("pageerror", (error) => runtimeErrors.push(`raw-error page: ${error.message}`));
      await errorPage.evaluateOnNewDocument((planted) => {
        const realFetch = window.fetch.bind(window);
        window.fetch = (input, init) => String(input?.url || input).includes("/api/auth/pair") ? Promise.reject(new TypeError(planted)) : realFetch(input, init);
        Object.defineProperty(window, "speechSynthesis", { configurable: true, value: { getVoices: () => [], cancel() {}, addEventListener() {}, removeEventListener() {}, speak() { throw new DOMException(planted, "NotAllowedError"); } } });
      }, PLANTED);
      await errorPage.goto(`${baseUrl}#/pair?ticket=audit-ticket`, { waitUntil: "networkidle2", timeout: 30_000 });
      const pairing = "The pairing link did not work: the Lumen server could not be reached. Check the connection, then scan the code again.";
      await errorPage.waitForFunction(() => document.querySelector(".toast")?.textContent.includes("pairing link"), { timeout: 5_000 })
        .catch(() => assert.fail("a pairing link that failed must say so"));
      const toast = await errorPage.$eval(".toast", (node) => node.innerText.replace(/\s+/g, " ").trim());
      assert.ok(toast.includes(pairing) && !toast.includes("Planted"), `the toast must say what failed in Lumen's words, not “${toast}”`);
      const live = await errorPage.$$eval("[aria-live]", (nodes) => nodes.map((node) => node.textContent).filter(Boolean));
      assert.deepEqual(live, [`Error: ${pairing}`], "one live region must hold the failure, in the same words");

      await errorPage.goto(`${baseUrl}#/device-evidence`, { waitUntil: "networkidle2", timeout: 30_000 });
      await errorPage.waitForSelector(".evidence-assisted button", { timeout: 10_000 });
      await clickByText(errorPage, ".evidence-assisted button", "Run speech check");
      await errorPage.waitForFunction(() => document.querySelector(".evidence-assisted-verdict")?.textContent.includes("threw"), { timeout: 5_000 })
        .catch(() => assert.fail("a speech engine that throws must be recorded"));
      const speech = await errorPage.$eval(".evidence-assisted", (node) => node.innerText);
      assert.ok(speech.includes("speak() threw NotAllowedError.") && !speech.includes("Planted"), `the speech check must record the error's name only, not “${speech}”`);
    } finally {
      await errorContext.close();
    }
  }

  // Issue #150: lecture links land on their heading. A fragment moves within
  // the lecture and leaves the hash route alone, a lecture link opens that
  // lecture at its heading, and a relative link to anything else stays in the
  // app with a notice. Its own browser context keeps the seeded note out of
  // the main profile, whose document counts the flows above pin. Each case
  // opens its own route, and failures are collected, so one run reports
  // every case.
  {
    const linkContext = await browser.createBrowserContext();
    try {
      const linkPage = await linkContext.newPage();
      await linkPage.evaluateOnNewDocument(installAuditMocks); // Teaching Mode's Space narrates
      await linkPage.setViewport({ width: 393, height: 852, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
      await linkPage.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      linkPage.on("pageerror", (error) => runtimeErrors.push(`links: ${error.message}`));
      linkPage.on("console", (message) => {
        if (message.type() === "error" && !message.text().includes("Failed to load resource")) runtimeErrors.push(`links: ${message.text()}`);
      });
      // Every document the tab loads. goto and reload load one too, so a case
      // compares the count before and after its click.
      const navigations = [];
      linkPage.on("request", (request) => {
        if (request.isNavigationRequest() && request.frame() === linkPage.mainFrame()) navigations.push(request.url());
      });
      const linkFailures = [];
      const expectLink = (condition, message) => {
        if (!condition) linkFailures.push(message);
      };
      const linkCase = async (name, run) => {
        try {
          await run();
        } catch (error) {
          expectLink(false, `${name}: ${error.message}`);
        }
      };
      const nextFrames = () => linkPage.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      // Where a case left the learner: the route, the focus, and how far the
      // heading sits below the top of the reading view. A jump leaves that
      // distance equal to the heading's scroll-margin-top.
      const readLinkState = (headingId = "") => linkPage.evaluate((id) => {
        const scroller = document.querySelector(".reader-scroll");
        const heading = id ? scroller?.querySelector(`.markdown-body #${CSS.escape(id)}`) : null;
        const active = document.activeElement;
        return {
          hash: location.hash,
          home: Boolean(document.querySelector(".dashboard-page")),
          scrollTop: scroller ? Math.round(scroller.scrollTop) : null,
          active: active ? `${active.tagName}${active.id ? `#${active.id}` : ""}` : "nothing",
          focused: Boolean(heading) && heading === active,
          offset: heading ? Math.round(heading.getBoundingClientRect().top - scroller.getBoundingClientRect().top) : null,
          margin: heading ? Number.parseFloat(getComputedStyle(heading).scrollMarginTop) || 0 : null,
        };
      }, headingId);
      const waitForLinkState = async (headingId, done, timeout) => {
        const deadline = Date.now() + timeout;
        let state = await readLinkState(headingId);
        while (!done(state) && Date.now() < deadline) {
          await delay(100);
          state = await readLinkState(headingId);
        }
        return state;
      };
      const atTop = (state) => state.offset !== null && Math.abs(state.offset - state.margin) <= 4;
      const landing = (state) => `focus on ${state.active}, ${state.offset === null ? "the heading is not on the page" : `the heading ${state.offset} px below the top of the reading view (scroll-margin-top ${state.margin} px)`}, scrollTop ${state.scrollTop}`;
      const expectRoute = (label, state, route) => expectLink(state.hash === route, `${label}: the hash became ${state.hash || "empty"}${state.home ? " and Home is shown" : ""}, not ${route}`);
      const expectNoNavigation = async (label, before) => {
        await delay(300); // a navigation request is reported a moment after its click
        expectLink(navigations.length === before, `${label}: the click loaded ${navigations.slice(before).join(", ")}`);
      };
      // A notice is a warning toast, announced through the polite live region.
      const waitForNotice = (text) => linkPage.waitForFunction(
        (expected) => [".toast.warning", ".toast-live--polite"].every((selector) => document.querySelector(selector)?.textContent.includes(expected)),
        { timeout: 5_000 },
        text,
      ).then(() => true, () => false);
      // Lecture links are DOM-clicked, so a toast or the phone sheet over the
      // article cannot take the click; "focus" readies a keyboard case. `article`
      // is the Reader's, or Teaching Mode's slide.
      const articleLink = (text, method, article = ".reader-scroll .markdown-body") => linkPage.evaluate((label, action, scope) => {
        const link = [...document.querySelectorAll(`${scope} a[href]`)].find((node) => node.textContent.trim() === label);
        if (!link) throw new Error(`the lecture has no “${label}” link`);
        link[action]();
        if (action === "focus" && document.activeElement !== link) throw new Error(`the “${label}” link did not take focus`);
      }, text, method, article);
      // Opens a lecture by its route and waits for its own content, since
      // another lecture's can still be on screen. A case starts with no toast
      // and the reading view at the top, whatever the case before it left.
      const openLinkRoute = async (documentId, readySelector) => {
        const route = `#/read/${encodeURIComponent(documentId)}`;
        await linkPage.goto(`${baseUrl}${route}`, { waitUntil: "networkidle2", timeout: 30_000 });
        await linkPage.waitForFunction((hash, selector) => location.hash === hash && Boolean(document.querySelector(selector)), { timeout: 15_000 }, route, readySelector);
        await nextFrames(); // a lecture restores its saved place a frame after it opens
        await linkPage.evaluate(() => document.querySelector('.toast button[aria-label="Dismiss notification"]')?.click());
        await linkPage.waitForFunction(() => !document.querySelector(".toast"), { timeout: 5_000 });
        await linkPage.$eval(".reader-scroll", (node) => { node.scrollTop = 0; });
        return route;
      };

      const coverageAudit = "notes/01-advanced-curriculum-coverage-audit.md";
      const coverageReady = '.reader-scroll .markdown-body a[href="README.md#all-parts"]';
      const linkFixtureId = "custom/link-fixture.md";
      const fixtureReady = ".reader-scroll .markdown-body h2#third-section";
      const filler = Array(12).fill("Filler that keeps the page long enough for every heading to reach the top of the reading view.").join("\n\n");
      const linkFixture = [
        "# Link fixture",
        "[Jump to second](#2-second-section) · [Jump to detail](#detail-point) · [Missing](#no-such-heading) · [Top](#) · [Third by file name](link-fixture.md#third-section) · [Figure](figure.png) · [Docs](https://example.com/docs)",
        "## First section",
        filler,
        "## 2. Second section",
        filler,
        "[Down to the detail](#detail-point)",
        "### Detail point",
        filler,
        "## Third section",
        filler,
      ].join("\n\n");
      // Seeded as the readiness cards are, once the first lecture has stored
      // a profile to add the note to.
      await linkPage.goto(`${baseUrl}#/read/${encodeURIComponent(coverageAudit)}`, { waitUntil: "networkidle2", timeout: 30_000 });
      await linkPage.waitForSelector(coverageReady, { timeout: 15_000 });
      await waitForStored(linkPage, "profile", (stored) => stored.recent?.[0] === coverageAudit, "the link checks' first lecture never reached the stored profile");
      await linkPage.evaluate((id, raw) => new Promise((resolve, reject) => {
        const request = indexedDB.open("lumen-ai-notes", 1);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const transaction = request.result.transaction("study-data", "readwrite");
          const store = transaction.objectStore("study-data");
          const get = store.get("profile");
          get.onsuccess = () => {
            const profile = get.result;
            const stamp = new Date().toISOString();
            profile.customDocuments = [...(profile.customDocuments || []), { id, title: "Link fixture", raw, createdAt: stamp, updatedAt: stamp, tags: [], collectionId: "", archived: false, pinned: false }];
            store.put(profile, "profile");
          };
          transaction.oncomplete = () => resolve();
          transaction.onerror = () => reject(transaction.error);
        };
      }), linkFixtureId, linkFixture);
      // replaceState sets the hash without a hashchange: the running app has
      // not loaded the note, and would send that route Home before the reload.
      await linkPage.evaluate((route) => history.replaceState(null, "", route), `#/read/${encodeURIComponent(linkFixtureId)}`);
      await linkPage.reload({ waitUntil: "networkidle2", timeout: 30_000 });
      await linkPage.waitForSelector(fixtureReady, { timeout: 15_000 });

      await linkCase("(a) README.md#all-parts", async () => {
        await openLinkRoute(coverageAudit, coverageReady);
        await linkPage.$eval('article a[href="README.md#all-parts"]', (link) => link.click());
        const state = await waitForLinkState("all-parts", (current) => current.focused && atTop(current), 10_000);
        expectRoute("(a) README.md#all-parts", state, `#/read/${encodeURIComponent("notes/README.md")}`);
        expectLink(state.focused && atTop(state), `(a) README.md#all-parts: README did not open at #all-parts within 10 s — ${landing(state)}`);
      });
      await linkCase("(b) Jump to second", async () => {
        const route = await openLinkRoute(linkFixtureId, fixtureReady);
        const before = navigations.length;
        await articleLink("Jump to second", "click");
        await nextFrames(); // reduced motion: the jump is instant
        const state = await readLinkState("2-second-section");
        expectLink(state.focused && atTop(state), `(b) Jump to second: h2#2-second-section was not at the top and focused two frames after the click — ${landing(state)}`);
        expectRoute("(b) Jump to second", state, route);
        await expectNoNavigation("(b) Jump to second", before);
      });
      // No heading has the empty id "Top" links to, so it stays put too.
      for (const text of ["Missing", "Top"]) {
        await linkCase(`(c) ${text}`, async () => {
          const route = await openLinkRoute(linkFixtureId, fixtureReady);
          const start = await linkPage.$eval(".reader-scroll", (node) => node.scrollTop);
          await articleLink(text, "click");
          const noticed = await waitForNotice("That section isn't in this lecture");
          const state = await readLinkState();
          expectLink(noticed, `(c) ${text}: no “That section isn't in this lecture” notice`);
          expectRoute(`(c) ${text}`, state, route);
          expectLink(state.scrollTop !== null && Math.abs(state.scrollTop - start) <= 1, `(c) ${text}: the reading view moved from scrollTop ${start} to ${state.scrollTop ?? "nothing (no reading view)"}`);
        });
      }
      await linkCase("(d) Third by file name", async () => {
        const route = await openLinkRoute(linkFixtureId, fixtureReady);
        const before = navigations.length;
        await articleLink("Third by file name", "click");
        await nextFrames();
        const state = await readLinkState("third-section");
        expectLink(state.focused && atTop(state), `(d) Third by file name: h2#third-section was not at the top and focused — ${landing(state)}`);
        expectRoute("(d) Third by file name", state, route);
        await expectNoNavigation("(d) Third by file name", before);
      });
      await linkCase("(e) Jump to detail by keyboard", async () => {
        const route = await openLinkRoute(linkFixtureId, fixtureReady);
        await articleLink("Jump to detail", "focus");
        await linkPage.keyboard.press("Enter");
        await nextFrames();
        const state = await readLinkState("detail-point");
        expectLink(state.focused && atTop(state), `(e) Enter on Jump to detail: h3#detail-point was not at the top and focused — ${landing(state)}`);
        expectRoute("(e) Enter on Jump to detail", state, route);
      });
      await linkCase("(f) Figure", async () => {
        const route = await openLinkRoute(linkFixtureId, fixtureReady);
        const before = navigations.length;
        await articleLink("Figure", "click");
        const noticed = await waitForNotice("That link isn't a lecture or note");
        await expectNoNavigation("(f) Figure", before);
        expectLink(noticed, "(f) Figure: no “That link isn't a lecture or note” notice");
        expectRoute("(f) Figure", await readLinkState(), route);
      });
      // Review Focus 1: the article stays live behind the phone's outline
      // sheet, and a link there must find the sheet open and close it.
      await linkCase("(g) Jump to second behind the outline sheet", async () => {
        const route = await openLinkRoute(linkFixtureId, fixtureReady);
        // What a tap at the button's centre lands on, so a sheet that does not
        // open says what took the tap.
        const tableOfContents = 'button[aria-label="Table of contents"]';
        const hitTarget = () => linkPage.$eval(tableOfContents, (button) => {
          const box = button.getBoundingClientRect();
          const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
          const name = hit ? `${hit.tagName.toLowerCase()}${hit.id ? `#${hit.id}` : ""}${[...hit.classList].map((item) => `.${item}`).join("")}` : "nothing";
          return `${button.contains(hit) ? "the button" : name} (button at ${Math.round(box.left)},${Math.round(box.top)}, scrollY ${Math.round(scrollY)}, aria-expanded ${button.getAttribute("aria-expanded")})`;
        });
        const beforeTap = await hitTarget();
        await linkPage.click(tableOfContents);
        const opened = await linkPage.waitForSelector("#reader-side-panel.open", { timeout: 5_000 }).then(() => true, () => false);
        if (!opened) throw new Error(`the sheet did not open; the tap's point hit ${beforeTap}, and after 5 s hits ${await hitTarget()}`);
        await articleLink("Jump to second", "click");
        const closed = await linkPage.waitForFunction(() => !document.querySelector("#reader-side-panel.open"), { timeout: 5_000 }).then(() => true, () => false);
        const state = await waitForLinkState("2-second-section", (current) => current.focused, 5_000);
        expectLink(closed, "(g) Jump to second behind the outline sheet: the sheet stayed open");
        expectLink(state.focused, `(g) Jump to second behind the outline sheet: focus ended on ${state.active}, not h2#2-second-section`);
        expectRoute("(g) Jump to second behind the outline sheet", state, route);
      });

      // Teaching Mode follows the same links. Its slide is a second article
      // over the Reader's, and only the Reader gives headings ids, so a case
      // reads the slide label and the focused element. Each case opens
      // Teaching Mode afresh, except (c), which needs the focus (b) left.
      const slide = ".teach-mode .teaching-markdown";
      const readTeachingState = () => linkPage.evaluate(() => {
        const active = document.activeElement;
        const onSlide = Boolean(active?.closest(".teaching-markdown")) && active.matches("h2, h3");
        return {
          path: location.pathname,
          hash: location.hash,
          home: Boolean(document.querySelector(".dashboard-page")),
          shell: Boolean(document.querySelector("#main-content")),
          open: Boolean(document.querySelector(".teach-mode")),
          label: document.querySelector(".teach-section-label")?.textContent.trim() ?? null,
          active: !active ? "nothing" : active === document.body ? "BODY" : `${active.tagName} “${(active.getAttribute("aria-label") || active.textContent).trim().slice(0, 48)}”`,
          slideHeading: onSlide ? `${active.tagName} ${active.textContent.trim()}` : null,
          lectureTitle: active?.matches(".reader-scroll .markdown-body h1") ? active.textContent.trim() : null,
        };
      });
      const waitForTeaching = async (done, timeout) => {
        const deadline = Date.now() + timeout;
        let state = await readTeachingState();
        while (!done(state) && Date.now() < deadline) {
          await delay(100);
          state = await readTeachingState();
        }
        return state;
      };
      // The Reader keeps Teaching Mode open across a route change, so a case
      // that opens another lecture leaves it first.
      const exitTeaching = async () => {
        await linkPage.evaluate(() => document.querySelector('.teach-mode button[aria-label="Exit teaching mode"]')?.click());
        await linkPage.waitForFunction(() => !document.querySelector(".teach-mode"), { timeout: 5_000 });
      };
      // Teach is focused and then pressed, as a keyboard or VoiceOver press
      // leaves it, so Teaching Mode has an opener to return focus to.
      const openTeaching = async (documentId, readySelector) => {
        await exitTeaching();
        const route = await openLinkRoute(documentId, readySelector);
        await linkPage.$$eval(".document-tools button", (buttons) => {
          const teach = buttons.find((button) => button.textContent.trim() === "Teach");
          teach.focus();
          teach.click();
        });
        await linkPage.waitForSelector(slide, { timeout: 5_000 });
        return route;
      };
      const showSlide = async (title) => {
        const picker = '.teach-mode select[aria-label="Jump to teaching section"]';
        const value = await linkPage.$$eval(`${picker} option`, (options, text) => options.find((option) => option.textContent.includes(text))?.value, title);
        await linkPage.select(picker, value);
        await linkPage.waitForFunction((text) => document.querySelector(".teach-section-label")?.textContent.includes(text), { timeout: 5_000 }, title);
      };
      // Next section, pressed until a slide shows `selector`, as a presenter steps through.
      const stepToSlideWith = async (selector) => {
        for (let step = 0; step < 30 && !await linkPage.$(selector); step += 1) {
          await linkPage.$eval('.teach-mode button[aria-label="Next section"]', (button) => button.click());
          await nextFrames();
        }
        if (!await linkPage.$(selector)) throw new Error(`no slide shows ${selector}`);
      };

      await linkCase("Teaching (a) Jump to second", async () => {
        const name = "Teaching (a) Jump to second";
        const route = await openTeaching(linkFixtureId, fixtureReady);
        const before = navigations.length;
        await articleLink("Jump to second", "click", slide);
        const state = await waitForTeaching((current) => current.slideHeading === "H2 2. Second section", 5_000);
        expectLink(state.open, `${name}: Teaching Mode closed`);
        expectLink(Boolean(state.label?.includes("2. Second section")), `${name}: the slide label reads ${state.label ?? "nothing"}, not 2. Second section`);
        expectLink(state.slideHeading === "H2 2. Second section", `${name}: focus on ${state.active}, not the slide's h2 “2. Second section”`);
        expectRoute(name, state, route);
        await expectNoNavigation(name, before);
      });
      // Review Focus 5: the heading is on the slide already shown, so the
      // slide index does not change, and focus must still move.
      await linkCase("Teaching (b) Enter on Down to the detail", async () => {
        const name = "Teaching (b) Enter on Down to the detail";
        const route = await openTeaching(linkFixtureId, fixtureReady);
        await showSlide("2. Second section");
        const label = await linkPage.$eval(".teach-section-label", (node) => node.textContent.trim());
        await articleLink("Down to the detail", "focus", slide);
        await linkPage.keyboard.press("Enter");
        const state = await waitForTeaching((current) => current.slideHeading === "H3 Detail point", 5_000);
        expectLink(state.open, `${name}: Teaching Mode closed`);
        expectLink(state.label === label, `${name}: the slide label changed from ${label} to ${state.label ?? "nothing"}`);
        expectLink(state.slideHeading === "H3 Detail point", `${name}: focus on ${state.active}, not the slide's h3 “Detail point”`);
        expectRoute(name, state, route);
      });
      // Review Focus 4: a heading a jump focused is not a control, so Space
      // narrates. On a fresh Teaching Mode, Space would press the focused
      // narration button and pass for the wrong reason, so (c) needs the focus
      // (b) left.
      await linkCase("Teaching (c) Space after the jump", async () => {
        const name = "Teaching (c) Space after the jump";
        const state = await readTeachingState();
        if (state.slideHeading !== "H3 Detail point") throw new Error(`focus is on ${state.active}, not the slide's h3 “Detail point” that (b) jumped to, so Space was not pressed`);
        if (await linkPage.evaluate(() => Boolean(window.speechSynthesis.current))) throw new Error("narration was already running before Space");
        await linkPage.keyboard.press("Space");
        const narrated = await linkPage.waitForFunction(() => Boolean(window.speechSynthesis.current), { timeout: 5_000 }).then(() => true, () => false);
        expectLink(narrated, `${name}: Space with focus on the slide's h3 “Detail point” did not narrate`);
        await linkPage.evaluate(() => document.querySelector('.teach-mode button[aria-label="Stop narration"]')?.click());
        await linkPage.waitForFunction(() => !window.speechSynthesis.current, { timeout: 5_000 });
      });
      // A fresh Teaching Mode opens on slide 1, where the fixture's links are.
      await linkCase("Teaching (d) Missing", async () => {
        const name = "Teaching (d) Missing";
        const route = await openTeaching(linkFixtureId, fixtureReady);
        const label = await linkPage.$eval(".teach-section-label", (node) => node.textContent.trim());
        await articleLink("Missing", "click", slide);
        const noticed = await waitForNotice("That section isn't in this lecture");
        const state = await readTeachingState();
        expectLink(noticed, `${name}: no “That section isn't in this lecture” notice`);
        expectLink(state.open, `${name}: Teaching Mode closed`);
        expectLink(state.label === label, `${name}: the slide label changed from ${label} to ${state.label ?? "nothing"}`);
        expectRoute(name, state, route);
      });
      await linkCase("Teaching (e) Figure", async () => {
        const name = "Teaching (e) Figure";
        await openTeaching(linkFixtureId, fixtureReady);
        const before = navigations.length;
        await articleLink("Figure", "click", slide);
        const noticed = await waitForNotice("That link isn't a lecture or note");
        await expectNoNavigation(name, before);
        expectLink(noticed, `${name}: no “That link isn't a lecture or note” notice`);
        expectLink((await readTeachingState()).open, `${name}: Teaching Mode closed`);
      });
      // A guard: a web link keeps its new tab, so the app leaves its click alone.
      await linkCase("Teaching (f) Docs", async () => {
        const name = "Teaching (f) Docs";
        await openTeaching(linkFixtureId, fixtureReady);
        const click = await linkPage.evaluate(() => {
          const link = [...document.querySelectorAll(".teach-mode .teaching-markdown a[href]")].find((node) => node.textContent.trim() === "Docs");
          if (!link) throw new Error("the slide has no “Docs” link");
          const seen = {};
          // Runs after the app's handlers: it records their verdict, then
          // cancels the click so no tab opens.
          window.addEventListener("click", (event) => { seen.defaultPrevented = event.defaultPrevented; event.preventDefault(); }, { once: true });
          link.click();
          return { target: link.getAttribute("target"), defaultPrevented: seen.defaultPrevented };
        });
        expectLink(click.target === "_blank", `${name}: the link's target is ${click.target}, not _blank`);
        expectLink(click.defaultPrevented === false, `${name}: the app cancelled the click (defaultPrevented ${click.defaultPrevented})`);
      });
      await linkCase("Teaching (g) README.md#all-parts", async () => {
        const name = "Teaching (g) README.md#all-parts";
        const link = '.teach-mode a[href="README.md#all-parts"]';
        await openTeaching(coverageAudit, coverageReady);
        await stepToSlideWith(link);
        const before = navigations.length;
        await linkPage.$eval(link, (node) => node.click());
        await expectNoNavigation(name, before);
        await waitForLinkState("all-parts", (current) => current.focused && atTop(current), 10_000);
        await nextFrames(); // a closed dialog returns focus to its opener a frame later
        const state = await readLinkState("all-parts");
        expectLink(!await linkPage.$(".teach-mode"), `${name}: Teaching Mode stayed open`);
        expectRoute(name, state, `#/read/${encodeURIComponent("notes/README.md")}`);
        expectLink(state.focused && atTop(state), `${name}: README did not open at #all-parts — ${landing(state)}`);
      });
      // Offline, a lecture whose source is in memory opens with no request.
      // Last: before the fix this click leaves the app for a 404 page.
      await linkCase("Teaching (h) part-01-foundations/README.md offline", async () => {
        const name = "Teaching (h) part-01-foundations/README.md offline";
        const partOne = "notes/part-01-foundations/README.md";
        const link = '.teach-mode a[href="part-01-foundations/README.md"]';
        await exitTeaching();
        await openLinkRoute(partOne, ".reader-scroll .markdown-body h2#chapter-map"); // now its source is in memory
        await openTeaching("notes/README.md", ".reader-scroll .markdown-body h2#all-parts");
        await stepToSlideWith(link);
        await linkPage.setOfflineMode(true);
        try {
          navigations.length = 0;
          await linkPage.$eval(link, (node) => node.click());
          await delay(300); // a navigation request is reported a moment after its click
          expectLink(navigations.length === 0, `${name}: the click sent a main-frame navigation request (${navigations.join(", ")}). Page offline emulation does not reach the service worker, which can still answer it, so the absence of a navigation request is the proof that the app holds offline`);
          await waitForTeaching((current) => Boolean(current.lectureTitle?.startsWith("Part 1")), 5_000);
          await nextFrames(); // a closed dialog returns focus to its opener a frame later
          const state = await readTeachingState();
          expectLink(state.path === "/" && state.shell, `${name}: the app shell is gone (path ${state.path}, #main-content ${state.shell ? "present" : "missing"})`);
          expectLink(!state.open, `${name}: Teaching Mode stayed open`);
          expectRoute(name, state, `#/read/${encodeURIComponent(partOne)}`);
          expectLink(Boolean(state.lectureTitle?.startsWith("Part 1")), `${name}: focus on ${state.active}, not the lecture's h1`);
        } finally {
          await linkPage.setOfflineMode(false);
        }
      });

      assert.equal(linkFailures.length, 0, `lecture link checks failed:\n${linkFailures.join("\n")}`);
    } finally {
      await linkContext.close();
    }
  }

  assert.equal(runtimeErrors.length, 0, `browser errors: ${runtimeErrors.join(" | ")}`);

  console.log("Workflow audit passed.");
  console.log("Verified narration, bookmark, note, clipping, progress, edit, teaching, whiteboard history, touch-tap text and sticky placement, in-place text editing, keyboard object selection, edge-safe nudging, modal-safe board keys, background-safe erasing, the complete straight-line matrix (mouse, pen pressure, tap rejection, undo/redo, move/recolor/resize, marquee multi-select with group nudge, copy/paste, lock refusal, persisted z-order, grid snapping, handle rotation with rotated-frame hit-testing and SVG transform export, undoable JSON interchange, page-switch and reload persistence, PNG and SVG export), create, upload, duplicate-upload rejection, organize (rename, pin-first ordering, collection chips, archive round-trip), 30-day trash (restore under a fresh id, delete forever), HTML-to-Markdown import with script stripping, EPUB chapter fan-out with its lossy report, the print/PDF action, the broken-link audit, batch select/assign/archive/trash, the Home activity ledger, the device-evidence capture page (probed capabilities, the self-recording assisted speech check, honest send-failure off the LAN serve, recorded human verdict, exported dated report with unanswered checks left honestly empty), per-Part readiness checks with choice/numeric auto-grading, missed-question source links, an in-place retry, and mistake capture, the sync vault (v2 container identity, peer fold with tombstone-safe merge, idempotent re-import), advanced search (saved-search chips, typo tolerance, -term exclusion, title:/has:formula field filters, plural folding, facet counts, highlighted snippets), routing, reload persistence, and backup.");
} finally {
  await browser?.close();
  await rm(profileDirectory, { recursive: true, force: true });
  await rm(downloadDirectory, { recursive: true, force: true });
}
