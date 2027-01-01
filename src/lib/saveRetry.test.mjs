import assert from "node:assert/strict";
import test from "node:test";
import { createSimulatedBrowser, settleStorage } from "../../scripts/simulated_storage.mjs";
import { normalizeProfile } from "./db.js";
import { mergeProfileVersions } from "./profileSync.js";
import { createSaveRetry } from "./saveRetry.js";

// A change that neither store took stays on the screen. It must reach the
// database by itself once the browser takes changes again.

const NOTES = { n1: "one", n2: "two" };
let copies = 0;

/** A tab that saves as App.jsx does: a change is tried at once, and again when the retry says so. */
const openTab = async (browser) => {
  const tab = browser.openTab();
  copies += 1;
  const db = await import(`./db.js?retry=${copies}`);
  tab.attempts = 0;
  tab.start = async () => { tab.base = tab.shown = normalizeProfile(await tab.run(() => db.getData("profile"))); };
  tab.save = async () => {
    const { base, shown } = tab;
    tab.attempts += 1;
    try {
      tab.base = tab.shown = normalizeProfile(await tab.run(() => db.updateData("profile", (stored) => mergeProfileVersions(base, shown, stored).profile)));
      tab.retry.saved();
    } catch {
      tab.retry.failed();
    }
  };
  tab.retry = createSaveRetry(() => { tab.save(); });
  tab.type = (id, text) => {
    tab.shown = normalizeProfile({ ...tab.shown, personalNotes: { ...tab.shown.personalNotes, [id]: text } });
    return tab.save();
  };
  return tab;
};
const studiedBrowser = async () => {
  const browser = createSimulatedBrowser();
  const tab = await openTab(browser);
  await tab.start();
  await tab.type("n1", "one");
  await tab.type("n2", "two");
  return browser;
};
const freshNotes = async (browser) => {
  const tab = await openTab(browser);
  await tab.start();
  return tab.shown.personalNotes;
};
const pass = async (context, milliseconds) => {
  context.mock.timers.tick(milliseconds);
  await settleStorage();
};

test("a note neither store took is saved within 30 seconds after both work again, without more typing", async (context) => {
  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  await tab.start();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("request");
  tab.webStorage = "full";
  await tab.type("n3", "typed while both failed");
  assert.deepEqual(tab.shown.personalNotes, { ...NOTES, n3: "typed while both failed" }, "it stays on the screen");
  assert.deepEqual(browser.stored("profile").personalNotes, NOTES);
  assert.equal(tab.retry.failing, true);

  await pass(context, 4_900);
  assert.equal(tab.attempts, 1);
  await pass(context, 200);
  assert.equal(tab.attempts, 2, "again after 5 seconds");
  await pass(context, 29_800);
  assert.equal(tab.attempts, 2);
  await pass(context, 300);
  assert.equal(tab.attempts, 3, "then every 30");
  await pass(context, 30_000);
  assert.equal(tab.attempts, 4);

  tab.heal();
  tab.webStorage = "ok";
  await pass(context, 30_000);
  assert.deepEqual(browser.stored("profile").personalNotes, { ...NOTES, n3: "typed while both failed" });
  assert.equal(tab.retry.failing, false);
  assert.deepEqual(await freshNotes(browser), { ...NOTES, n3: "typed while both failed" });
  await pass(context, 120_000);
  assert.equal(tab.attempts, 5, "a saved change is not tried again");

  tab.fail("request");
  tab.webStorage = "full";
  await tab.type("n4", "a later failure");
  await pass(context, 5_000);
  assert.equal(tab.attempts, 7, "a later failure starts with 5 seconds again");
  tab.heal();
  tab.webStorage = "ok";
  await tab.type("n5", "typed before the next try");
  await pass(context, 120_000);
  assert.equal(tab.attempts, 8, "a save in between ends the tries");
  assert.deepEqual(await freshNotes(browser), { ...NOTES, n3: "typed while both failed", n4: "a later failure", n5: "typed before the next try" });
});

test("a change the reserve store took counts as saved", async (context) => {
  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  await tab.start();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("request");
  await tab.type("n3", "in the reserve store");
  assert.equal(tab.retry.failing, false);
  await pass(context, 120_000);
  assert.equal(tab.attempts, 1);
  assert.deepEqual(await freshNotes(browser), { ...NOTES, n3: "in the reserve store" });
});

test("when the tab comes back or the network returns, a failed save is tried at once, and only then", async (context) => {
  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  await tab.start();
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const network = new EventTarget();
  const stop = tab.retry.listen(page, network);
  const comeBack = async () => { page.dispatchEvent(new Event("visibilitychange")); await settleStorage(); };
  await comeBack();
  assert.equal(tab.attempts, 0, "nothing failed yet");

  tab.fail("request");
  tab.webStorage = "blocked";
  await tab.type("n3", "typed while both failed");
  page.visibilityState = "hidden";
  await comeBack();
  assert.equal(tab.attempts, 1, "a tab that is left tries nothing");
  page.visibilityState = "visible";
  await comeBack();
  assert.equal(tab.attempts, 2);
  await pass(context, 29_000);
  assert.equal(tab.attempts, 2, "the next try is 30 seconds away again");
  tab.heal();
  tab.webStorage = "ok";
  network.dispatchEvent(new Event("online"));
  await settleStorage();
  assert.equal(tab.attempts, 3);
  assert.deepEqual(await freshNotes(browser), { ...NOTES, n3: "typed while both failed" });

  tab.fail("request");
  tab.webStorage = "blocked";
  await tab.type("n4", "typed later");
  stop();
  await comeBack();
  await pass(context, 120_000);
  assert.equal(tab.attempts, 4, "a page that is gone tries nothing");
});
