import assert from "node:assert/strict";
import test from "node:test";
import { createSimulatedBrowser, settleStorage } from "../../scripts/simulated_storage.mjs";
import { mergeBoardVersions } from "./boardSync.js";
import { initialProfile, normalizeBoardDocument, normalizeProfile } from "./db.js";
import { learnerErrorText } from "./learnerError.js";
import { mergeProfileVersions, prepareProfileReplacement } from "./profileSync.js";
import { gradeReviewItem, recordReviewUsage } from "./review.js";

// Saved work and a browser whose database fails for a moment. The study data is
// invented; db.js, the merges and the scheduler are the app's own. Every case
// compares ids and texts and ends with a fresh start of the data layer.

const DAY = 86_400_000;
const at = (days, milliseconds = 0) => new Date(Date.parse("2026-06-01T09:00:00.000Z") + days * DAY + milliseconds).toISOString();
const CUSTOM = "custom/mine.md";
const LECTURE = "notes/00-roadmap.md";

let copies = 0;

/** A tab as App.jsx and Whiteboard.jsx run it: what is on the screen, and the version it was built on. */
const openTab = async (browser, name = "tab") => {
  const tab = browser.openTab();
  copies += 1;
  tab.db = await import(`./db.js?copy=${copies}`);
  tab.writerId = `${name}-${copies}`;
  tab.base = normalizeProfile(undefined);
  tab.shown = tab.base;
  tab.boards = new Map();

  tab.start = async () => {
    tab.base = normalizeProfile(await tab.run(() => tab.db.getData("profile")));
    tab.shown = tab.base;
    return tab.shown;
  };
  tab.save = async (change) => {
    const base = tab.base;
    const local = normalizeProfile({ ...tab.shown, ...change(tab.shown) });
    tab.shown = local;
    const committed = normalizeProfile(await tab.run(() => tab.db.updateData("profile", (stored) => mergeProfileVersions(base, local, stored, { writerId: tab.writerId }).profile)));
    tab.base = committed;
    tab.shown = tab.shown === local ? committed : mergeProfileVersions(local, tab.shown, committed, { advanceRevision: false }).profile;
    return tab.shown;
  };
  tab.reset = async (profile, reason) => {
    const replacement = prepareProfileReplacement(profile, { reason, writerId: tab.writerId });
    await tab.run(() => tab.db.replaceAllData({ profile: replacement }));
    tab.base = replacement;
    tab.shown = replacement;
  };
  tab.openBoard = async (id) => {
    const [board, profile] = await Promise.all([tab.run(() => tab.db.getData(`board:${id}`)), tab.run(() => tab.db.getData("profile"))]);
    const base = normalizeBoardDocument(board);
    tab.boards.set(id, { base, shown: base, generation: profile?.syncMeta?.generation || "" });
    return base;
  };
  tab.saveBoard = async (id, change) => {
    const open = tab.boards.get(id);
    const { base, generation } = open;
    const local = normalizeBoardDocument(change(open.shown));
    const result = await tab.run(() => tab.db.updateDataGuarded(`board:${id}`, "profile", (profile) => (
      (profile?.syncMeta?.generation || "") === generation
      && !(profile?.deletedCustomDocumentIds || []).includes(id)
    ), (stored) => mergeBoardVersions(base, local, stored, { writerId: tab.writerId }).board));
    if (result.applied) Object.assign(open, { base: normalizeBoardDocument(result.value), shown: normalizeBoardDocument(result.value) });
    return result.applied;
  };
  tab.all = () => tab.run(() => tab.db.getAllData());
  return tab;
};

const startedTab = async (browser, name) => {
  const tab = await openTab(browser, name);
  await tab.start();
  return tab;
};
const freshStart = async (browser) => (await startedTab(browser, "fresh")).shown;

const note = (id, text) => (profile) => ({ personalNotes: { ...profile.personalNotes, [id]: text } });
const theme = (value) => (profile) => ({ settings: { ...profile.settings, theme: value } });
const card = (id) => ({ id, type: "basic", front: `Question ${id}`, back: `Answer ${id}`, documentId: LECTURE, tags: [], dueAt: at(0), createdAt: at(0), updatedAt: at(0) });
const grade = (id, rating, when, attemptId) => (profile) => {
  const item = profile.reviewItems.find((candidate) => candidate.id === id);
  const now = new Date(when);
  const usage = recordReviewUsage(profile.reviewSessions, item, now, { timeZone: "Asia/Kolkata" });
  const result = gradeReviewItem(item, rating, now, 900, { confidence: 4, sessionKind: usage.kind, sessionKey: usage.sessionKey, scheduler: profile.reviewSettings.scheduler });
  return {
    reviewItems: profile.reviewItems.map((candidate) => candidate.id === id ? result.item : candidate),
    reviewAttempts: [...profile.reviewAttempts, { ...result.attempt, id: attemptId }],
    reviewSessions: usage.sessions,
  };
};
const schedules = (profile) => Object.fromEntries(profile.reviewItems
  .map((item) => [item.id, [item.dueAt, item.intervalDays, item.ease, item.repetitions, item.reviewCount, item.stability, item.difficulty]])
  .sort(([left], [right]) => left.localeCompare(right)));
const attemptIds = (profile) => profile.reviewAttempts.map((attempt) => attempt.id).sort();
const dayCounts = (profile) => profile.reviewSessions.map((day) => [day.id, day.newIntroduced, day.reviewCompleted]).sort();

const NOTES = { n1: "one", n2: "two" };
/** A profile as the app stores it after weeks: two notes, bookmarks, a note document, graded cards. */
const studied = () => {
  let profile = normalizeProfile({
    ...initialProfile,
    personalNotes: NOTES,
    bookmarks: ["A", "B"],
    customDocuments: [{ id: CUSTOM, title: "Mine", raw: "# Mine", tags: [], createdAt: at(0), updatedAt: at(0) }],
    reviewItems: ["c1", "c2", "c3"].map(card),
  });
  ["c1", "c2", "c3", "c1", "c2"].forEach((id, index) => { profile = normalizeProfile({ ...profile, ...grade(id, "good", at(index * 3), `a${index}`)(profile) }); });
  return normalizeProfile({ ...profile, syncMeta: { ...profile.syncMeta, revision: 7, writerId: "earlier" } });
};
/** A browser in which `studied()` was saved by a healthy tab. */
const studiedBrowser = async () => {
  const browser = createSimulatedBrowser();
  const tab = await openTab(browser, "first");
  await tab.run(() => tab.db.updateData("profile", () => studied()));
  return browser;
};
const shape = (id, x) => ({ id, tool: "line", color: "#17283e", fill: "#fff1a8", width: 3, fontSize: 24, text: "", points: [{ x, y: 0.2 }, { x: x + 0.05, y: 0.5 }] });
const addShape = (id, x) => (board) => ({ ...board, pages: board.pages.map((page, index) => index ? page : { ...page, objects: [...page.objects, shape(id, x)] }) });
const shapes = (board) => (board?.pages || []).flatMap((page) => page.objects.map((object) => [object.id, object.points[0].x]));
const versionOf = ({ syncMeta }) => ({ generation: syncMeta.generation || "", revision: syncMeta.revision, writerId: syncMeta.writerId });
const waiting = (browser) => Object.keys(browser.journal()).filter((key) => !key.startsWith("__lumen"));

for (const kind of ["transaction", "closed", "request", "commit", "open"]) {
  for (const steps of [1, 2, 3, Infinity]) {
    test(`a note typed while the database fails (${kind}, ${steps} steps) is still there after the next save`, async () => {
      const browser = await studiedBrowser();
      const tab = await startedTab(browser);
      const before = tab.base;
      if (kind === "open") tab.loseConnection();
      tab.fail(kind, steps);
      await tab.save(note("n3", "typed while it failed"));
      assert.deepEqual(tab.shown.personalNotes, { ...NOTES, n3: "typed while it failed" }, "on the screen during the failure");
      if (steps === Infinity) {
        assert.deepEqual(waiting(browser), ["profile"], "the note waits in the reserve store");
        assert.deepEqual(browser.journal().profile.basedOn, versionOf(before), "with the version it was built on");
        assert.deepEqual(browser.stored("profile").personalNotes, NOTES, "the database has not taken it");
      }
      tab.heal();
      await tab.save(theme("dark"));
      assert.deepEqual(tab.shown.personalNotes, { ...NOTES, n3: "typed while it failed" }, "on the screen after the next save");
      assert.deepEqual(browser.stored("profile").personalNotes, { ...NOTES, n3: "typed while it failed" }, "in the database");
      assert.deepEqual(waiting(browser), [], "nothing waits any more");
      const fresh = await freshStart(browser);
      assert.deepEqual(fresh.personalNotes, { ...NOTES, n3: "typed while it failed" });
      assert.equal(fresh.settings.theme, "dark");
      assert.deepEqual(schedules(fresh), schedules(before));
      assert.deepEqual(fresh.bookmarks, ["A", "B"]);
      assert.deepEqual(fresh.customDocuments.map((doc) => [doc.id, doc.raw]), [[CUSTOM, "# Mine"]], "no recovered copies");
    });
  }
}

test("when only one of two tabs fails, both tabs' notes and grades are kept, in either order of saving", async () => {
  for (const order of ["failing tab first", "healthy tab first"]) {
    const browser = await studiedBrowser();
    const tabA = await startedTab(browser, "a");
    const tabB = await startedTab(browser, "b");
    const before = tabA.base;
    tabA.fail("request");
    const saves = [
      async () => { await tabA.save(note("n3", "from A")); await tabA.save(grade("c1", "good", at(20), "a-a")); },
      async () => { await tabB.save(note("n4", "from B")); await tabB.save(grade("c2", "hard", at(20, 60_000), "a-b")); },
    ];
    if (order === "healthy tab first") saves.reverse();
    for (const save of saves) await save();
    const shown = { ...schedules(before), c1: schedules(tabA.shown).c1, c2: schedules(tabB.shown).c2 };
    tabA.heal();
    await tabA.save(theme("dark"));
    for (const [place, profile] of [["tab A", tabA.shown], ["a fresh start", await freshStart(browser)]]) {
      assert.deepEqual(profile.personalNotes, { ...NOTES, n3: "from A", n4: "from B" }, `${order}, ${place}`);
      assert.deepEqual(schedules(profile), shown, `${order}, ${place}: each card has the date its tab showed`);
      assert.deepEqual(attemptIds(profile), [...attemptIds(before), "a-a", "a-b"].sort(), `${order}, ${place}`);
      assert.deepEqual(profile.customDocuments.map((doc) => doc.id), [CUSTOM], `${order}, ${place}: no recovered copies`);
    }
    assert.deepEqual(waiting(browser), []);
  }
});

for (const [moment, releases] of [["writing", 0], ["reading once more", 1]]) {
  test(`two failing tabs don't overwrite each other's waiting work: one saves while the other waits for the database, ${moment}`, async () => {
    const browser = await studiedBrowser();
    const tabA = await startedTab(browser, "a");
    const tabB = await startedTab(browser, "b");
    tabA.fail("transaction");
    tabB.fail("held");
    const savingB = tabB.save(note("n4", "from B"));
    await settleStorage();
    for (let round = 0; round < releases; round += 1) { tabB.release(); await settleStorage(); }
    await tabA.save(note("n3", "from A"));
    assert.deepEqual(browser.journal().profile.value.personalNotes, { ...NOTES, n3: "from A" }, "A's note waits while B's save is still under way");
    for (let round = 0; round < 5; round += 1) { tabB.release(); await settleStorage(); }
    await savingB;
    assert.deepEqual(browser.journal().profile.value.personalNotes, { ...NOTES, n3: "from A", n4: "from B" });
    tabA.heal();
    tabB.heal();
    await tabA.save(theme("dark"));
    await tabB.save(theme("paper"));
    assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "from A", n4: "from B" });
  });
}

test("a second save during one failure keeps the first one and the version it was built on", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  const before = tab.base;
  tab.fail("request");
  await tab.save(note("n3", "first"));
  await tab.save(note("n4", "second"));
  assert.deepEqual(browser.journal().profile.basedOn, versionOf(before));
  const fresh = await freshStart(browser);
  assert.deepEqual(fresh.personalNotes, { ...NOTES, n3: "first", n4: "second" });
  assert.deepEqual(waiting(browser), [], "a start with a healthy database takes the waiting work over");
  assert.deepEqual(browser.stored("profile").personalNotes, { ...NOTES, n3: "first", n4: "second" });
});

test("what is removed stays removed, during a failure and without one", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  tab.fail("commit");
  await tab.save(() => ({ bookmarks: ["A"] }));
  assert.deepEqual(waiting(browser), ["profile"]);
  tab.heal();
  await tab.save(theme("dark"));
  assert.deepEqual((await freshStart(browser)).bookmarks, ["A"], "the bookmark removed during the failure");
  await tab.save(() => ({ personalNotes: { n1: "one" } }));
  assert.deepEqual((await freshStart(browser)).personalNotes, { n1: "one" }, "the note removed in a healthy session");
});

test("an empty profile waiting from an earlier version removes nothing and moves no date", async () => {
  const legacy = studied();
  delete legacy.syncMeta;
  for (const [label, stored] of [["a stored profile", studied()], ["a stored profile without version details", legacy]]) {
    const browser = createSimulatedBrowser();
    browser.store("profile", stored);
    browser.writeJournal({ profile: { __lumenFallback: 1, revision: "old-entry", updatedAt: at(30), deleted: false, value: normalizeProfile(undefined) } });
    const fresh = await freshStart(browser);
    for (const [place, profile] of [["shown", fresh], ["stored", browser.stored("profile")], ["shown at the next start", await freshStart(browser)]]) {
      assert.deepEqual(profile.personalNotes, NOTES, `${label}, ${place}`);
      assert.deepEqual(schedules(profile), schedules(studied()), `${label}, ${place}`);
      assert.deepEqual(dayCounts(profile), dayCounts(studied()), `${label}, ${place}`);
      assert.deepEqual(attemptIds(profile), attemptIds(studied()), `${label}, ${place}`);
      assert.deepEqual(profile.bookmarks, ["A", "B"], `${label}, ${place}`);
    }
    assert.deepEqual(waiting(browser), []);
  }
});

test("reading everything joins waiting work with newer stored work and removes nothing", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  tabA.fail("request");
  await tabA.save(note("n3", "from A"));
  await tabB.save(note("n4", "from B"));
  // B's save took A's note over. A types on, B saves again.
  await tabA.save(note("n5", "from A, later"));
  browser.store("profile", mergeProfileVersions(browser.stored("profile"), normalizeProfile({ ...browser.stored("profile"), ...note("n6", "newer")(browser.stored("profile")) }), browser.stored("profile"), { writerId: "elsewhere" }).profile);
  const reader = await openTab(browser, "reader");
  const all = await reader.all();
  assert.deepEqual(all.profile.personalNotes, { ...NOTES, n3: "from A", n4: "from B", n5: "from A, later", n6: "newer" });
  assert.deepEqual(waiting(browser), ["profile"], "reading everything leaves the waiting work where it is");
  assert.deepEqual((await freshStart(browser)).personalNotes, all.profile.personalNotes);
});

test("work another tab puts aside while a save commits is not removed with the entry the save took over", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  tabA.fail("request");
  tabB.fail("transaction");
  await tabA.save(note("n3", "from A"));
  tabA.heal();
  // B's save starts in the moment between A's commit and A hearing of it.
  let savingB = null;
  tabA.beforeComplete = () => { tabA.beforeComplete = null; savingB = tabB.save(note("n4", "from B")); };
  await tabA.save(theme("dark"));
  await savingB;
  assert.deepEqual(waiting(browser), ["profile"], "B's work still waits");
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "from A", n4: "from B" });
  assert.deepEqual(waiting(browser), []);
});

test("an entry written between the join and the end of the save stays", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  tab.fail("request");
  await tab.save(note("n3", "typed first"));
  tab.heal();
  const other = normalizeProfile({ ...browser.journal().profile.value, personalNotes: { ...browser.journal().profile.value.personalNotes, n4: "from another tab" } });
  tab.beforeComplete = () => {
    tab.beforeComplete = null;
    const entries = browser.journal();
    browser.writeJournal({ ...entries, profile: { ...entries.profile, revision: "another-entry", value: other } });
  };
  await tab.save(theme("dark"));
  assert.equal(browser.journal().profile?.revision, "another-entry");
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "typed first", n4: "from another tab" });
});

test("after a reset in another tab, work put aside for the old profile does not come back", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabA.openBoard(LECTURE);
  await tabA.saveBoard(LECTURE, addShape("o1", 0.1));
  tabA.fail("request");
  await tabB.reset(initialProfile, "reset");
  await tabA.save(note("n3", "typed into the old profile"));
  await tabA.saveBoard(LECTURE, addShape("o2", 0.2));
  assert.deepEqual(waiting(browser).sort(), [`board:${LECTURE}`, "profile"]);
  const reader = await openTab(browser, "reader");
  assert.equal((await reader.all())[`board:${LECTURE}`], undefined, "reading everything does not show the old board");
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(fresh.shown.personalNotes, {});
  assert.equal(fresh.shown.syncMeta.replacementReason, "reset");
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)), []);
  assert.equal(browser.stored(`board:${LECTURE}`), undefined);
  assert.deepEqual(waiting(browser), []);
});

test("a board put aside does not return after its document was deleted, and a waiting deletion is carried out", async () => {
  const deleted = (profile) => ({ customDocuments: [], deletedCustomDocumentIds: [...profile.deletedCustomDocumentIds, CUSTOM] });
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabA.openBoard(CUSTOM);
  await tabA.saveBoard(CUSTOM, addShape("o1", 0.1));
  tabA.fail("request");
  await tabA.saveBoard(CUSTOM, addShape("o2", 0.2));
  await tabB.save(deleted);
  await tabB.run(() => tabB.db.deleteData(`board:${CUSTOM}`));
  await tabA.saveBoard(CUSTOM, addShape("o3", 0.3)).catch(() => {});
  let fresh = await startedTab(browser, "fresh");
  assert.deepEqual(shapes(await fresh.openBoard(CUSTOM)), []);
  assert.equal(browser.stored(`board:${CUSTOM}`), undefined);
  assert.deepEqual(waiting(browser), []);

  // The other way round: the document is deleted, the database fails before its board is.
  const second = await studiedBrowser();
  const tab = await startedTab(second, "a");
  const other = await startedTab(second, "b");
  await tab.openBoard(CUSTOM);
  await tab.saveBoard(CUSTOM, addShape("o1", 0.1));
  await other.openBoard(CUSTOM);
  await tab.save(deleted);
  tab.fail("request");
  await tab.run(() => tab.db.deleteData(`board:${CUSTOM}`));
  assert.deepEqual(waiting(second), [`board:${CUSTOM}`]);
  fresh = await startedTab(second, "fresh");
  assert.equal((await fresh.all())[`board:${CUSTOM}`], undefined);
  assert.deepEqual(shapes(await fresh.openBoard(CUSTOM)), []);
  assert.equal(second.stored(`board:${CUSTOM}`), undefined, "the board is gone from the database too");
  assert.deepEqual(waiting(second), []);
});

test("a deletion that waits does not remove a board another tab went on drawing", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabA.openBoard(LECTURE);
  await tabA.saveBoard(LECTURE, addShape("o1", 0.1));
  await tabB.openBoard(LECTURE);
  tabA.fail("request");
  await tabA.run(() => tabA.db.deleteData(`board:${LECTURE}`));
  tabB.fail("request");
  browser.store(`board:${LECTURE}`, mergeBoardVersions(browser.stored(`board:${LECTURE}`), addShape("o2", 0.2)(browser.stored(`board:${LECTURE}`)), browser.stored(`board:${LECTURE}`), { writerId: "b" }).board);
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)), [["o1", 0.1], ["o2", 0.2]]);
});

test("a board drawn on during a failure keeps its old and new objects, also with another tab's", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabA.openBoard(LECTURE);
  await tabA.saveBoard(LECTURE, addShape("o1", 0.1));
  await tabB.openBoard(LECTURE);
  tabA.fail("request");
  assert.equal(await tabA.saveBoard(LECTURE, addShape("o2", 0.2)), true);
  assert.equal(await tabA.saveBoard(LECTURE, addShape("o3", 0.3)), true);
  assert.deepEqual(waiting(browser), [`board:${LECTURE}`]);
  // Reading does not take the entry over here: B saves straight on.
  assert.equal(await tabB.saveBoard(LECTURE, addShape("o4", 0.4)), true);
  tabA.heal();
  assert.equal(await tabA.saveBoard(LECTURE, addShape("o5", 0.5)), true);
  const expected = [["o1", 0.1], ["o2", 0.2], ["o3", 0.3], ["o4", 0.4], ["o5", 0.5]];
  assert.deepEqual(shapes(tabA.boards.get(LECTURE).shown).sort(), expected);
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)).sort(), expected);
  assert.deepEqual(waiting(browser), []);
});

test("a board save looks at the profile that waits, not at the older one in the database", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser, "a");
  const other = await startedTab(browser, "b");
  await other.openBoard(CUSTOM);
  tab.fail("request");
  await tab.save((profile) => ({ customDocuments: [], deletedCustomDocumentIds: [...profile.deletedCustomDocumentIds, CUSTOM] }));
  assert.equal(await other.saveBoard(CUSTOM, addShape("o1", 0.1)), false, "the document is already deleted");
  assert.equal(browser.stored(`board:${CUSTOM}`), undefined);
  assert.deepEqual((await freshStart(browser)).customDocuments, []);
});

test("after the browser closed the connection, the next save reaches the database", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  tab.loseConnection();
  await tab.save(note("n3", "after the connection was lost"));
  assert.deepEqual(browser.stored("profile").personalNotes, { ...NOTES, n3: "after the connection was lost" });
  assert.deepEqual(waiting(browser), []);
  // The same without a word from the browser: opening the transaction throws.
  tab.fail("closed", 1);
  await tab.save(note("n4", "after a silent loss"));
  assert.deepEqual(waiting(browser), []);
  // And both in a row: a connection the browser reported lost is not tried again.
  tab.loseConnection();
  tab.fail("closed", 1);
  await tab.save(note("n5", "after two losses"));
  assert.deepEqual(waiting(browser), []);
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "after the connection was lost", n4: "after a silent loss", n5: "after two losses" });
});

test("the first opening of a page is given 8 seconds, a later one less", async (context) => {
  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("slow open", 1);
  const starting = tab.start();
  await settleStorage();
  context.mock.timers.tick(7_900);
  await settleStorage();
  tab.release();
  await starting;
  assert.deepEqual(tab.shown.personalNotes, NOTES, "a slow start still shows the stored work");

  tab.loseConnection();
  tab.fail("slow open", 1);
  const saving = tab.save(note("n3", "typed while it was slow"));
  await settleStorage();
  context.mock.timers.tick(1_900);
  await saving;
  assert.deepEqual(waiting(browser), ["profile"], "a save doesn't wait 8 seconds for a later opening");
  tab.release();
  await tab.save(theme("dark"));
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "typed while it was slow" });
  assert.deepEqual(waiting(browser), []);
});

test("a write that never ends counts as failed after 8 seconds and does not hold up the next save", async (context) => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("hang", 1);
  const first = tab.save(note("n3", "typed while it hung"));
  await settleStorage();
  context.mock.timers.tick(7_900);
  await settleStorage();
  assert.deepEqual(waiting(browser), [], "a slow database gets its time");
  context.mock.timers.tick(200);
  await settleStorage();
  assert.deepEqual(waiting(browser), ["profile"]);
  assert.deepEqual(browser.journal().profile.value.personalNotes, { ...NOTES, n3: "typed while it hung" });
  await first;
  await tab.save(note("n4", "typed afterwards"));
  assert.deepEqual(browser.stored("profile").personalNotes, { ...NOTES, n3: "typed while it hung", n4: "typed afterwards" });
  assert.deepEqual(waiting(browser), []);
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "typed while it hung", n4: "typed afterwards" });
});

test("a restore that takes long but goes on is not cut off", async (context) => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("slow", 1);
  const boards = Object.fromEntries(["one", "two", "three"].map((id) => [`board:notes/${id}.md`, addShape(id, 0.1)(normalizeBoardDocument(undefined))]));
  let finished = false;
  const restoring = tab.run(() => tab.db.replaceAllData({ profile: prepareProfileReplacement(studied(), { reason: "restore" }), ...boards })).then(() => { finished = true; });
  for (let step = 0; step < 20 && !finished; step += 1) {
    await settleStorage();
    context.mock.timers.tick(3_000);
    tab.release();
    await settleStorage();
  }
  await restoring;
  assert.deepEqual(waiting(browser), [], "it reached the database");
  const all = await (await startedTab(browser, "fresh")).all();
  assert.deepEqual(all.profile.personalNotes, NOTES);
  assert.deepEqual(Object.keys(boards).flatMap((key) => shapes(all[key])), [["one", 0.1], ["two", 0.1], ["three", 0.1]]);
});

test("a restore that waited is not carried out a second time over work saved after it", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  tabA.fail("request");
  await tabA.reset({ ...initialProfile, personalNotes: { r1: "restored" } }, "restore");
  const restore = browser.journal();
  const tabB = await startedTab(browser, "b");
  assert.deepEqual(tabB.shown.personalNotes, { r1: "restored" });
  assert.deepEqual(waiting(browser), [], "B carried the restore out");
  await tabB.save(note("r2", "typed after the restore"));

  // This tab read the waiting restore before B carried it out, and only now gets its turn.
  const carriedOut = browser.journal();
  browser.writeJournal(restore);
  const late = await openTab(browser, "late");
  const opening = late.start();
  browser.writeJournal(carriedOut);
  await opening;
  assert.deepEqual(late.shown.personalNotes, { r1: "restored", r2: "typed after the restore" });
  assert.deepEqual((await freshStart(browser)).personalNotes, { r1: "restored", r2: "typed after the restore" });
});

test("a restore another tab puts aside in the middle of a save stays complete", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  const before = browser.journal();
  tabA.fail("request");
  await tabA.reset({ ...initialProfile, personalNotes: { r1: "restored" } }, "restore");
  const restore = browser.journal();
  browser.writeJournal(before);
  const savingB = tabB.save(note("n3", "typed into the old profile"));
  browser.writeJournal(restore);
  await savingB;
  assert.deepEqual(tabB.shown.personalNotes, { r1: "restored" }, "the restore wins over the older profile");
  assert.deepEqual((await freshStart(browser)).personalNotes, { r1: "restored" });
  assert.deepEqual(browser.stored("profile").personalNotes, { r1: "restored" });
});

test("a board put aside while a waiting restore is carried out is not cleared with it", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  tabA.fail("request");
  await tabA.reset({ ...initialProfile, personalNotes: { r1: "restored" } }, "restore");
  await tabA.openBoard(LECTURE);
  const tabB = await openTab(browser, "b");
  let drawing = null;
  tabB.beforeComplete = () => { tabB.beforeComplete = null; drawing = tabA.saveBoard(LECTURE, addShape("o1", 0.1)); };
  await tabB.start();
  assert.equal(await drawing, true);
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(fresh.shown.personalNotes, { r1: "restored" });
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)), [["o1", 0.1]]);
  assert.deepEqual(shapes(browser.stored(`board:${LECTURE}`)), [["o1", 0.1]]);
  assert.deepEqual(waiting(browser), []);
});

test("waiting work that cannot be joined stays where it is, and later saves are added to it", async () => {
  const merges = globalThis[Symbol.for("lumen.record-merges")] || {};
  const merge = merges.profile;
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabB.save(note("n4", "from B"));
  tabA.fail("request");
  await tabA.save(note("n3", "from A"));
  tabA.heal();
  merges.profile = () => { throw new Error("cannot be merged"); };
  try {
    await tabA.save(note("n5", "from A, later"));
    assert.deepEqual(waiting(browser), ["profile"]);
    assert.equal(browser.stored("profile").personalNotes.n4, "from B", "the stored work is not touched");
  } finally {
    merges.profile = merge;
  }
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "from A", n4: "from B", n5: "from A, later" });
});

const unreadable = (error) => {
  assert.equal(error.code, "STORED_DATA_UNREADABLE");
  assert.equal(learnerErrorText(error), "Your saved work could not be read. Nothing was changed.");
  return true;
};
const SECOND = "notes/01-python.md";

for (const [kind, steps] of [["transaction", 1], ["request", 1], ["open", 1], ["request", Infinity], ["open", Infinity]]) {
  test(`a start that can't read the saved work says so and changes nothing (${kind}, ${steps} steps); the next try shows everything`, async () => {
    const browser = await studiedBrowser();
    const [stored, journal] = [browser.stored("profile"), browser.journal()];
    const tab = await openTab(browser);
    tab.fail(kind, steps);
    await assert.rejects(tab.start(), unreadable);
    assert.deepEqual(browser.stored("profile"), stored);
    assert.deepEqual(browser.journal(), journal);
    tab.heal();
    await tab.start();
    assert.deepEqual(tab.shown.personalNotes, NOTES);
    assert.deepEqual(schedules(tab.shown), schedules(studied()));
    await tab.save(note("n3", "typed after the second try"));
    assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "typed after the second try" });
  });
}

test("a start during a failure shows the work that waits", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  tab.fail("request");
  await tab.save(note("n3", "typed while it failed"));
  const later = await openTab(browser, "later");
  later.fail("request");
  await later.start();
  assert.deepEqual(later.shown.personalNotes, { ...NOTES, n3: "typed while it failed" });
  assert.deepEqual((await freshStart(browser)).personalNotes, { ...NOTES, n3: "typed while it failed" });
});

test("without a record list a start is as before: a first visit opens, and nothing stored is lost", async () => {
  const first = await openTab(createSimulatedBrowser());
  first.fail("open");
  assert.equal(await first.run(() => first.db.getData("profile")), undefined, "a first visit in a browser without a database");

  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  tab.webStorage = "blocked";
  tab.fail("request");
  await tab.start();
  assert.deepEqual(tab.shown.personalNotes, {});
  await assert.rejects(tab.save(note("n3", "typed before the first good read")));
  assert.deepEqual(tab.shown.personalNotes, { n3: "typed before the first good read" }, "it stays on the screen");
  tab.heal();
  await tab.save(theme("dark"));
  const fresh = await freshStart(browser);
  assert.deepEqual(fresh.personalNotes, { ...NOTES, n3: "typed before the first good read" });
  assert.deepEqual(schedules(fresh), schedules(studied()));
});

test("a board that can't be read is not taken for an empty one; one that was never drawn on opens", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  // The record list in the reserve store has to stay current after a failure:
  // a board made afterwards is named there too.
  tabA.fail("request");
  for (const text of ["typed", "typed while", "typed while it failed"]) await tabA.save(note("n3", text));
  tabA.heal();
  await tabA.save(theme("dark"));
  await tabA.openBoard(LECTURE);
  await tabA.saveBoard(LECTURE, addShape("o1", 0.1));
  assert.deepEqual(waiting(browser), []);

  const tabB = await startedTab(browser, "b");
  tabB.fail("request");
  await assert.rejects(tabB.openBoard(LECTURE), unreadable);
  assert.deepEqual(waiting(browser), []);
  assert.deepEqual(shapes(await tabB.openBoard(SECOND)), []);
  assert.equal(await tabB.saveBoard(SECOND, addShape("p1", 0.5)), true);
  tabB.heal();
  assert.deepEqual(shapes(await tabB.openBoard(LECTURE)), [["o1", 0.1]]);

  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)), [["o1", 0.1]]);
  assert.deepEqual(shapes(await fresh.openBoard(SECOND)), [["p1", 0.5]]);
});

test("a board another tab drew on since is not taken for the empty one seen earlier, and both drawings are kept", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  const tabB = await startedTab(browser, "b");
  await tabA.openBoard(LECTURE);
  await tabB.openBoard(LECTURE);
  await tabB.saveBoard(LECTURE, addShape("o2", 0.2));
  tabA.fail("request");
  await assert.rejects(tabA.openBoard(LECTURE), unreadable, "opening it again");
  assert.equal(await tabA.saveBoard(LECTURE, addShape("o1", 0.1)), true, "what was drawn meanwhile is still put aside");
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(shapes(await fresh.openBoard(LECTURE)).sort(), [["o1", 0.1], ["o2", 0.2]]);
});

test("a save is not built on work that was never read", async () => {
  const browser = await studiedBrowser();
  const journal = browser.journal();
  const tab = await openTab(browser);
  tab.fail("request");
  const changes = [];
  await assert.rejects(tab.run(() => tab.db.updateData("profile", (stored) => { changes.push(stored); return normalizeProfile(stored); })), unreadable);
  await assert.rejects(tab.run(() => tab.db.updateDataGuarded(`board:${LECTURE}`, "profile", () => true, (stored) => { changes.push(stored); return normalizeBoardDocument(stored); })), unreadable, "a board whose profile can't be checked");
  assert.deepEqual(changes, []);
  assert.deepEqual(browser.journal(), journal);
  assert.deepEqual((await freshStart(browser)).personalNotes, NOTES);
});

test("replacing or deleting a record needs no read of it", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  await tabA.openBoard(CUSTOM);
  await tabA.saveBoard(CUSTOM, addShape("m1", 0.3));
  const tabB = await startedTab(browser, "b");
  tabB.fail("request");
  await tabB.save((profile) => ({ customDocuments: [], deletedCustomDocumentIds: [...profile.deletedCustomDocumentIds, CUSTOM] }));
  await tabB.run(() => tabB.db.deleteData(`board:${CUSTOM}`));
  await tabB.run(() => tabB.db.setData(`board:${SECOND}`, normalizeBoardDocument(addShape("p1", 0.5)(normalizeBoardDocument(undefined)))));
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(fresh.shown.customDocuments, []);
  assert.deepEqual(shapes(await fresh.openBoard(CUSTOM)), []);
  assert.equal(browser.stored(`board:${CUSTOM}`), undefined);
  assert.deepEqual(shapes(await fresh.openBoard(SECOND)), [["p1", 0.5]]);
});

test("reading everything stops when a record can't be read; only the backup may use what this tab saw last", async () => {
  const browser = await studiedBrowser();
  const tabA = await startedTab(browser, "a");
  await tabA.openBoard(LECTURE);
  await tabA.saveBoard(LECTURE, addShape("o1", 0.1));
  const tabB = await startedTab(browser, "b");
  const lastSeen = () => tabB.run(() => tabB.db.getAllData({ lastSeen: true }));

  tabB.fail("request");
  await assert.rejects(tabB.all(), unreadable, "sync, recovery file and restore");
  await assert.rejects(lastSeen(), unreadable, "the board was never seen in this tab: no backup without it");
  tabB.heal();
  await tabB.openBoard(LECTURE);
  tabB.fail("request");
  await tabB.save(note("n3", "typed while it failed"));
  await assert.rejects(tabB.all(), unreadable, "waiting work may be older than the stored record");
  const backup = await lastSeen();
  assert.deepEqual(Object.keys(backup).sort(), [`board:${LECTURE}`, "profile"]);
  assert.deepEqual(backup.profile.personalNotes, { ...NOTES, n3: "typed while it failed" });
  assert.deepEqual(shapes(backup[`board:${LECTURE}`]), [["o1", 0.1]]);

  await tabA.openBoard(SECOND);
  await tabA.saveBoard(SECOND, addShape("p1", 0.5));
  await assert.rejects(lastSeen(), unreadable, "another tab has made a board since");
  tabB.heal();
  const all = await tabB.all();
  assert.deepEqual(Object.keys(all).sort(), [`board:${LECTURE}`, `board:${SECOND}`, "profile"]);
  const fresh = await startedTab(browser, "fresh");
  assert.deepEqual(fresh.shown.personalNotes, { ...NOTES, n3: "typed while it failed" });
  assert.deepEqual(shapes(await fresh.openBoard(SECOND)), [["p1", 0.5]]);
});

test("a deleted board is no longer missed by the backup, even if the record list could not be mirrored", async () => {
  const browser = await studiedBrowser();
  const tab = await startedTab(browser);
  await tab.openBoard(LECTURE);
  await tab.saveBoard(LECTURE, addShape("o1", 0.1));
  tab.webStorage = "full";
  await tab.run(() => tab.db.deleteData(`board:${LECTURE}`));
  tab.fail("request");
  const backup = await tab.run(() => tab.db.getAllData({ lastSeen: true }));
  assert.deepEqual(Object.keys(backup), ["profile"]);
  assert.deepEqual(backup.profile.personalNotes, NOTES);
  assert.deepEqual((await freshStart(browser)).personalNotes, NOTES);
});

test("storage health calls a workspace it can't read not measured", async () => {
  const browser = await studiedBrowser();
  const tab = await openTab(browser);
  tab.fail("request");
  await assert.rejects(tab.run(() => tab.db.getStorageBudgetSummary()), { code: "BUDGET_STATE_UNAVAILABLE" });
  assert.deepEqual((await freshStart(browser)).personalNotes, NOTES);
});
