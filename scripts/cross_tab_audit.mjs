import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer from "puppeteer-core";
import { pollValue } from "./audit_waits.mjs";

const baseUrl = process.env.LUMEN_URL || "http://127.0.0.1:4173/";
const chromePath = process.env.CHROME_PATH || "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const profileDirectory = await mkdtemp(join(tmpdir(), "lumen-cross-tab-profile-"));
const errors = [];
let browser;

const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const readProfile = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const request = indexedDB.open("lumen-ai-notes", 1);
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const transaction = request.result.transaction("study-data", "readonly");
    const profileRequest = transaction.objectStore("study-data").get("profile");
    profileRequest.onsuccess = () => resolve(profileRequest.result);
    profileRequest.onerror = () => reject(profileRequest.error);
  };
}));

const openCreateDialog = async (page, title, label) => {
  await page.bringToFront();
  await page.evaluate(() => { location.hash = "#/notebook"; });
  console.log(`Cross-tab audit: ${label} routed`);
  await page.waitForSelector(".notebook-page .notebook-actions .primary", { timeout: 15_000 });
  console.log(`Cross-tab audit: ${label} notebook ready`);
  await page.click(".notebook-page .notebook-actions .primary");
  console.log(`Cross-tab audit: ${label} new-note clicked`);
  await page.waitForSelector(".create-note-dialog input[required]");
  await page.type(".create-note-dialog input[required]", title);
  console.log(`Cross-tab audit: ${label} draft typed`);
};

try {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    headless: true,
    userDataDir: profileDirectory,
    // Both tabs must keep running: a starved runner can otherwise throttle or
    // freeze the background tab (CI saw tab B stop responding for minutes),
    // which tests Chrome's tab management instead of Lumen's merge.
    args: ["--disable-background-networking", "--no-first-run", "--no-default-browser-check", "--disable-background-timer-throttling", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding"],
  });
  const pageA = await browser.newPage();
  const pageB = await browser.newPage();
  for (const page of [pageA, pageB]) {
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !message.text().includes("Failed to load resource")) errors.push(message.text());
    });
  }

  await pageA.goto(baseUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  console.log("Cross-tab audit: initial page loaded");
  await pageA.waitForSelector(".app-shell");
  await pageB.goto(baseUrl, { waitUntil: "networkidle2", timeout: 30_000 });
  await pageB.waitForSelector(".app-shell");
  console.log("Cross-tab audit: two clean tabs hydrated");

  await openCreateDialog(pageA, "Concurrent note from tab A", "tab A");
  await openCreateDialog(pageB, "Concurrent note from tab B", "tab B");
  console.log("Cross-tab audit: concurrent drafts ready");
  await Promise.all([
    pageA.$eval('.create-note-dialog button[type="submit"]', (button) => button.click()),
    pageB.$eval('.create-note-dialog button[type="submit"]', (button) => button.click()),
  ]);
  console.log("Cross-tab audit: concurrent creates submitted");

  // Wait for both specific notes, not merely two records: on a slow runner the
  // second debounced save can land well after the first.
  const wanted = ["Concurrent note from tab A", "Concurrent note from tab B"];
  const submittedAt = Date.now();
  let stored;
  do {
    await delay(150);
    stored = await readProfile(pageA);
  } while (!wanted.every((title) => stored?.customDocuments?.some((document) => document.title === title)) && Date.now() - submittedAt < 45_000);
  console.log(`Cross-tab audit: durable merge observed after ${Date.now() - submittedAt} ms`);

  const titles = new Set(stored.customDocuments.map((document) => document.title));
  if (!wanted.every((title) => titles.has(title))) {
    // Distinguish a lost update from a slow one: what is durable, what each tab
    // still shows, and each tab's save state.
    const tabState = (page) => page.evaluate(() => ({
      saveStatus: document.querySelector(".save-status, [data-save-status]")?.textContent?.trim() || null,
      visibleNotes: [...document.querySelectorAll(".notebook-document-row, .document-card")].map((node) => node.textContent.trim().slice(0, 40)).slice(0, 6),
    })).catch((error) => ({ error: error.message }));
    console.error(JSON.stringify({ waitedMs: Date.now() - submittedAt, storedTitles: [...titles], revision: stored?.syncMeta?.revision, tabA: await tabState(pageA), tabB: await tabState(pageB), errors }));
  }
  assert.ok(titles.has("Concurrent note from tab A"), "tab A's unique note was overwritten");
  assert.ok(titles.has("Concurrent note from tab B"), "tab B's unique note was overwritten");
  assert.ok(stored.syncMeta.revision >= 2, "serialized cross-tab writes did not advance the profile revision");

  await Promise.all([
    pageA.reload({ waitUntil: "networkidle2", timeout: 30_000 }),
    pageB.reload({ waitUntil: "networkidle2", timeout: 30_000 }),
  ]);
  await delay(600);
  for (const page of [pageA, pageB]) {
    const reloaded = await readProfile(page);
    assert.deepEqual(
      new Set(reloaded.customDocuments.map((document) => document.title)),
      titles,
      "both tabs must converge on the same durable notes after reload",
    );
  }

  // A background profile commit also rebuilds the document map. Revalidating
  // that map must not dismiss mobile navigation while the user is choosing.
  await pageA.setViewport({ width: 390, height: 680 });
  await pageA.bringToFront();
  await pageA.locator('[aria-label="Open menu"]').click();
  await pageA.waitForSelector(".app-sidebar.open");
  await pageB.bringToFront();
  await pageB.locator('[aria-label="Open settings"]').click();
  await pageB.waitForSelector(".theme-choices");
  const night = (await pageB.$$(".theme-choices button"))[2];
  assert.ok(await night.evaluate((node) => node.textContent.includes("Night")), "Night theme control moved");
  await night.asLocator().click();
  await pageB.waitForFunction(() => document.documentElement.dataset.theme === "dark");
  await pageA.bringToFront();
  await pageA.waitForFunction(() => document.documentElement.dataset.theme === "dark", { timeout: 10_000 });
  await pageA.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await pageA.$eval(".app-sidebar", (node) => node.classList.contains("open") && !node.inert), true, "a background profile update dismissed mobile navigation");

  // Issue #52: opening a lecture by link records it in Recent once. Two idle
  // tabs on different lectures must not keep rewriting Recent at each other.
  const lectureA = "notes/part-01-foundations/01-ai-ml-mental-model.md";
  const lectureB = "notes/part-01-foundations/02-problem-framing-and-objectives.md";
  await pageA.evaluate((id) => { location.hash = `#/read/${encodeURIComponent(id)}`; }, lectureA);
  await pageA.waitForSelector(".markdown-body h1", { timeout: 15_000 });
  // Each tab's Recent write lands before the next step (#138): B opens its
  // lecture only after A's is stored, so the order below is the order opened.
  await pollValue(() => readProfile(pageA), (profile) => profile.recent[0] === lectureA);
  await pageB.evaluate((id) => { location.hash = `#/read/${encodeURIComponent(id)}`; }, lectureB);
  await pageB.waitForSelector(".markdown-body h1", { timeout: 15_000 });
  const landed = await pollValue(() => readProfile(pageA), (profile) => profile.recent[0] === lectureB);
  assert.equal(landed.recent[0], lectureB, "the second tab's Recent write was not stored");
  // The baseline is the revision once it has held for a second (at most
  // 10 s, so tabs that never stop rewriting still reach the check below).
  let settledRevision = landed.syncMeta.revision;
  for (let stableSince = Date.now(), giveUpAt = Date.now() + 10_000; Date.now() - stableSince < 1_000 && Date.now() < giveUpAt;) {
    await delay(250);
    const revision = (await readProfile(pageA)).syncMeta.revision;
    if (revision !== settledRevision) {
      settledRevision = revision;
      stableSince = Date.now();
    }
  }
  // The second tab's Recent write is the last one expected, so writes while
  // the revision settles count as well: a burst of echoes that stops before
  // the idle window is still the ping-pong this guards against.
  assert.ok(settledRevision - landed.syncMeta.revision <= 1, `two reader tabs kept rewriting the profile after the second opened its lecture (${settledRevision - landed.syncMeta.revision} revisions before it held still)`);
  // The idle window itself: nothing should write during it.
  await delay(3_000);
  const idle = await readProfile(pageA);
  assert.ok(idle.syncMeta.revision - settledRevision <= 1, `two idle reader tabs kept rewriting the profile (${idle.syncMeta.revision - settledRevision} revisions in 3s)`);
  assert.deepEqual(idle.recent.slice(0, 2), [lectureB, lectureA], "the most recently opened lecture must lead Recent");

  // Something is changed in tab A while its deletion of a document is being
  // stored, after another tab saved a note tab A has not heard of. Tab A's next
  // save must not take that note for deleted.
  await pageA.setViewport({ width: 1280, height: 800 });
  await pageA.bringToFront();
  await pageA.evaluate(() => { location.hash = "#/notebook"; });
  await pageA.waitForSelector('button[aria-label="Delete Concurrent note from tab A"]', { timeout: 15_000 });
  pageA.on("dialog", (dialog) => dialog.accept().catch(() => {}));
  await pageA.evaluate((noteDocument) => new Promise((resolve, reject) => {
    const request = indexedDB.open("lumen-ai-notes", 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const transaction = request.result.transaction("study-data", "readwrite");
      const store = transaction.objectStore("study-data");
      store.get("profile").onsuccess = ({ target: { result: profile } }) => store.put({
        ...profile,
        personalNotes: { ...profile.personalNotes, [noteDocument]: "Saved in another tab." },
        syncMeta: { ...profile.syncMeta, revision: profile.syncMeta.revision + 1, writerId: "another-tab" },
      }, "profile");
      transaction.oncomplete = () => { request.result.close(); resolve(); };
      transaction.onabort = () => reject(transaction.error);
    };
  }), lectureB);
  await pageA.evaluate(() => {
    const { put } = IDBObjectStore.prototype;
    IDBObjectStore.prototype.put = function firstPutOfTheDeletion(value, key) {
      if (key === "profile" && !value.customDocuments.some((document) => document.title === "Concurrent note from tab A")) {
        IDBObjectStore.prototype.put = put;
        document.querySelector('button[aria-label="Duplicate Concurrent note from tab B"]').click();
      }
      return put.call(this, value, key);
    };
    document.querySelector('button[aria-label="Delete Concurrent note from tab A"]').click();
  });
  const titlesOf = (profile) => profile.customDocuments.map((document) => document.title).sort();
  const afterDeletion = ["Concurrent note from tab B", "Concurrent note from tab B copy"];
  const rebased = await pollValue(() => readProfile(pageA), (profile) => JSON.stringify(titlesOf(profile)) === JSON.stringify(afterDeletion));
  assert.deepEqual(titlesOf(rebased), afterDeletion, "the deletion and the copy made meanwhile were not both stored");
  assert.equal(rebased.personalNotes[lectureB], "Saved in another tab.", "deleting a document while something else changed removed a note another tab had saved");
  await pageA.reload({ waitUntil: "domcontentloaded" });
  await pageA.waitForSelector('button[aria-label="Delete Concurrent note from tab B copy"]', { timeout: 15_000 });
  const reopened = await readProfile(pageA);
  assert.deepEqual(titlesOf(reopened), afterDeletion, "after a reload the deletion and the copy were not both there");
  assert.equal(reopened.personalNotes[lectureB], "Saved in another tab.", "after a reload the other tab's note was gone");
  assert.ok(await pageA.$$eval(".note-card p", (notes) => notes.some((note) => note.textContent === "Saved in another tab.")), "after a reload the Notebook did not show the other tab's note");

  assert.deepEqual(errors, [], `runtime errors: ${errors.join(" | ")}`);
  console.log("Cross-tab audit passed: simultaneous unique notes were atomically merged, broadcast, and durable after two-tab reload; background settings updates preserve an open mobile menu; two idle reader tabs leave Recent settled; a document deleted while something else changes leaves another tab's note in place.");
} finally {
  await browser?.close();
  await rm(profileDirectory, { recursive: true, force: true });
}
