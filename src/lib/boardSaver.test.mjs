import assert from "node:assert/strict";
import test, { afterEach } from "node:test";
import { createSimulatedBrowser, settleStorage } from "../../scripts/simulated_storage.mjs";
import { createBoardSaver, draftBusy, draftChanged } from "./boardSaver.js";
import { initialProfile, normalizeBoardDocument, normalizeProfile } from "./db.js";
import { prepareProfileReplacement, PROFILE_REPLACEMENT_EVENT } from "./profileSync.js";

// The order in which whiteboards are saved, above all while a save gets no
// answer, and what happens to a drawing that no store has taken. The board
// comes from db.js on a simulated browser; every case ends with a fresh start
// and compares ids and positions.

const LECTURE = "notes/00-roadmap.md";
const SECOND = "notes/01-introduction.md";
const NEW_NOTE = "custom/new.md";

const shape = (id, x) => ({ id, tool: "line", color: "#17283e", fill: "#fff1a8", width: 3, fontSize: 24, text: "", points: [{ x, y: 0.2 }, { x: x + 0.05, y: 0.5 }] });
const onFirstPage = (change) => (board) => ({ ...board, pages: board.pages.map((page, index) => index ? page : { ...page, objects: change(page.objects) }) });
const add = (id, x) => onFirstPage((objects) => [...objects, shape(id, x)]);
const undo = (id) => onFirstPage((objects) => objects.filter((object) => object.id !== id));
const move = (id, x) => onFirstPage((objects) => objects.map((object) => object.id === id ? shape(id, x) : object));
const shapes = (board) => (board?.pages || []).flatMap((page) => page.objects.map((object) => [object.id, object.points[0].x]));

let copies = 0;
// No test leaves a retry timer behind that would keep this file running.
const listening = [];
afterEach(() => listening.splice(0).forEach((stop) => stop()));
/** A tab with one Whiteboard: `open` shows a board and leaves the one before. */
const openTab = async (browser) => {
  const tab = browser.openTab();
  copies += 1;
  tab.db = await import(`./db.js?board=${copies}`);
  tab.transactions = 0;
  tab.saver = createBoardSaver((...change) => {
    tab.transactions += 1;
    return tab.run(() => tab.db.updateDataGuarded(...change));
  });
  tab.window = new EventTarget();
  tab.told = [];
  tab.signalled = [];
  listening.push(tab.saver.listen({
    page: new EventTarget(),
    network: tab.window,
    onLeftUnsaved: (error) => tab.told.push(error.message),
    onLeftStored: (documentId, board) => tab.signalled.push([documentId, shapes(board)]),
  }));
  tab.writerId = `tab-${copies}`;
  tab.save = (draft = tab.draft) => tab.saver.save(draft, tab.writerId);
  tab.leave = () => {
    if (tab.draft) tab.saver.leave(tab.draft.documentId, tab.writerId);
    tab.draft = null;
  };
  tab.read = (id) => tab.run(() => Promise.all([tab.db.getData(`board:${id}`), tab.db.getData("profile")]));
  tab.open = async (id) => {
    tab.leave();
    await tab.saver.returnTo(id);
    tab.draft = tab.saver.open(id, ...await tab.read(id));
    return shapes(tab.draft.board);
  };
  tab.draw = (change) => { tab.draft.board = normalizeBoardDocument(change(tab.draft.board)); };
  /** What a backup is made of: everything stored, with the drawings that aren't. */
  tab.exported = async () => {
    const records = await tab.run(() => tab.db.getAllData({ lastSeen: true }));
    const unsaved = tab.saver.join(records);
    return { unsaved, boards: Object.fromEntries(Object.keys(records).filter((key) => key.startsWith("board:")).map((key) => [key.slice(6), shapes(records[key])])) };
  };
  return tab;
};
const browserWith = async (profile = {}) => {
  const browser = createSimulatedBrowser();
  const tab = await openTab(browser);
  await tab.run(() => tab.db.updateData("profile", () => normalizeProfile({ ...initialProfile, ...profile })));
  await tab.open(LECTURE);
  tab.draw(add("o1", 0.1));
  await tab.save();
  return browser;
};
/** Neither store takes a change: the database fails, and localStorage is blocked or full. */
const refuseEverything = (tab, webStorage) => {
  tab.webStorage = webStorage;
  tab.fail("transaction");
};
const everythingWorks = (tab) => {
  tab.webStorage = "ok";
  tab.heal();
};
const freshBoard = async (browser, id) => (await openTab(browser)).open(id);

/** Lets the save that hangs fail after its 8 seconds, and everything behind it run. */
const endOfWaiting = async (context) => {
  await settleStorage();
  context.mock.timers.tick(8_100);
  await settleStorage();
};

for (const [what, change, expected] of [
  ["undone", undo("o2"), [["o1", 0.1], ["o3", 0.3]]],
  ["moved", move("o2", 0.6), [["o1", 0.1], ["o2", 0.6], ["o3", 0.3]]],
]) {
  test(`a line that is ${what} while its save hangs is ${what} afterwards, on the screen and in the store`, async (context) => {
    const browser = await browserWith();
    const tab = await openTab(browser);
    await tab.open(LECTURE);
    context.mock.timers.enable({ apis: ["setTimeout"] });
    tab.fail("hang", 1);
    tab.draw(add("o2", 0.2));
    const first = tab.save();
    await settleStorage();
    tab.draw(change);
    tab.draw(add("o3", 0.3));
    const second = tab.save();
    await endOfWaiting(context);
    const conflicts = [...(await first).conflicts, ...(await second).conflicts];
    assert.deepEqual(conflicts, [], "one tab alone has no concurrent work");
    assert.deepEqual(shapes(tab.draft.board).sort(), expected);
    assert.deepEqual(await freshBoard(browser, LECTURE), expected);
  });

  test(`a board that is left while its save hangs keeps its own last drawing (${what})`, async (context) => {
    const browser = await browserWith();
    const tab = await openTab(browser);
    await tab.open(LECTURE);
    context.mock.timers.enable({ apis: ["setTimeout"] });
    tab.fail("hang", 1);
    tab.draw(add("o2", 0.2));
    tab.save();
    await settleStorage();
    tab.draw(change);
    if (what === "moved") tab.draw(add("o3", 0.3));
    // The database answers nobody before the save that hangs has been given up.
    const other = tab.open(SECOND);
    await endOfWaiting(context);
    assert.deepEqual(await other, []);
    tab.draw(add("p1", 0.5));
    await tab.save();
    assert.deepEqual(shapes(tab.draft.board), [["p1", 0.5]]);
    assert.deepEqual(await freshBoard(browser, LECTURE), what === "moved" ? expected : [["o1", 0.1]]);
    assert.deepEqual(await freshBoard(browser, SECOND), [["p1", 0.5]]);
  });
}

test("a board that is opened again while it waits shows its last drawing", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("hang", 1);
  tab.draw(add("o2", 0.2));
  tab.save();
  await settleStorage();
  tab.draw(move("o2", 0.6));
  tab.leave();
  const again = tab.open(LECTURE);
  await endOfWaiting(context);
  assert.deepEqual(await again, [["o1", 0.1], ["o2", 0.6]]);
  tab.draw(move("o2", 0.7));
  assert.deepEqual((await tab.save()).conflicts, []);
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.7]]);
});

test("many edits behind one save take one more save, and none if it stored them already", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("hang", 1);
  tab.draw(add("o2", 0.2));
  tab.save();
  await settleStorage();
  tab.save();
  for (const x of [0.3, 0.4, 0.5]) {
    tab.draw(add(`later-${x}`, x));
    assert.equal(tab.save(), null, "one waits already and takes the latest drawing");
  }
  await endOfWaiting(context);
  assert.equal(tab.transactions, 2);
  const unchanged = await tab.save();
  assert.equal(unchanged.committed, null);
  assert.equal(tab.transactions, 2);
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2], ["later-0.3", 0.3], ["later-0.4", 0.4], ["later-0.5", 0.5]]);
});

test("the board of a note that is not stored yet is tried again; a deleted note or a reset stops it, and only it", async () => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(NEW_NOTE);
  tab.draw(add("m1", 0.4));
  await assert.rejects(tab.save(), /not stored yet/);
  assert.equal(tab.draft.stopped, false);
  const storedNote = { id: NEW_NOTE, title: "New", raw: "# New", tags: [], createdAt: "2026-06-01T09:00:00.000Z", updatedAt: "2026-06-01T09:00:00.000Z" };
  await tab.run(() => tab.db.updateData("profile", (profile) => normalizeProfile({ ...profile, customDocuments: [storedNote] })));
  await tab.save();
  assert.deepEqual(await freshBoard(browser, NEW_NOTE), [["m1", 0.4]]);

  await tab.run(() => tab.db.updateData("profile", (profile) => normalizeProfile({ ...profile, customDocuments: [], deletedCustomDocumentIds: [NEW_NOTE] })));
  tab.draw(add("m2", 0.5));
  const deleted = tab.draft;
  await tab.open(LECTURE);
  await tab.saver.settled(NEW_NOTE);
  assert.equal(deleted.stopped, true);
  tab.draw(add("o2", 0.2));
  await tab.save();
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]], "the board opened afterwards is saved");

  await tab.run(() => tab.db.updateData("profile", (profile) => normalizeProfile({ ...profile, syncMeta: { ...profile.syncMeta, generation: "after a reset" } })));
  tab.draw(add("o3", 0.3));
  assert.equal((await tab.save()).committed, null);
  assert.equal(tab.draft.stopped, true);
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

for (const webStorage of ["blocked", "full"]) {
  test(`a drawing neither store took is there when its board is opened again, and is stored later (localStorage ${webStorage})`, async () => {
    const browser = await browserWith();
    const tab = await openTab(browser);
    await tab.open(LECTURE);
    refuseEverything(tab, webStorage);
    tab.draw(add("o2", 0.2));
    await assert.rejects(tab.save());
    // Leaving tries once more. The learner is told once that it isn't saved.
    tab.leave();
    await settleStorage();
    // Both stores still fail; the stored board is the one this tab read last.
    assert.deepEqual(await tab.open(LECTURE), [["o1", 0.1], ["o2", 0.2]]);
    assert.equal(tab.told.length, 1);
    assert.deepEqual(shapes(tab.draft.base), [["o1", 0.1]], "the drawing is not taken for the stored version");
    assert.equal(draftChanged(tab.draft), true);
    assert.equal(tab.saver.failing(), true, "it is still not saved");
    assert.deepEqual(shapes(browser.stored(`board:${LECTURE}`)), [["o1", 0.1]]);
    everythingWorks(tab);
    assert.deepEqual((await tab.save()).conflicts, []);
    assert.equal(tab.saver.failing(), false);
    assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
  });

  test(`a backup holds every drawing that is not saved, on the screen and left, and stores nothing (localStorage ${webStorage})`, async () => {
    const browser = await browserWith();
    const tab = await openTab(browser);
    await tab.open(SECOND);
    tab.draw(add("p1", 0.5));
    await tab.save();
    assert.equal((await tab.exported()).unsaved, "", "everything is saved");
    refuseEverything(tab, webStorage);
    tab.draw(add("p2", 0.6));
    await assert.rejects(tab.save());
    await tab.open(LECTURE);
    tab.draw(undo("o1"));
    tab.draw(add("o2", 0.2));
    // Not even tried yet: the learner opens Settings at once.
    const first = await tab.exported();
    assert.deepEqual(first.boards, { [LECTURE]: [["o2", 0.2]], [SECOND]: [["p1", 0.5], ["p2", 0.6]] });
    assert.notEqual(first.unsaved, "");
    assert.equal((await tab.exported()).unsaved, first.unsaved, "nothing changed since");
    tab.draw(add("o3", 0.3));
    assert.notEqual((await tab.exported()).unsaved, first.unsaved, "a restore must not take this for the drawing in its recovery file");
    assert.deepEqual([shapes(browser.stored(`board:${LECTURE}`)), shapes(browser.stored(`board:${SECOND}`))], [[["o1", 0.1]], [["p1", 0.5]]]);
    assert.deepEqual(Object.keys(browser.journal()).filter((key) => key.startsWith("board:")), []);
    // Making the file changed nothing this tab knows of the stored boards.
    assert.deepEqual([shapes((await tab.read(LECTURE))[0]), shapes((await tab.read(SECOND))[0])], [[["o1", 0.1]], [["p1", 0.5]]]);
    assert.deepEqual(shapes(tab.draft.base), [["o1", 0.1]]);
    everythingWorks(tab);
    await tab.save();
    tab.window.dispatchEvent(new Event("online"));
    await settleStorage();
    assert.equal((await tab.exported()).unsaved, "");
    assert.deepEqual([await freshBoard(browser, LECTURE), await freshBoard(browser, SECOND)], [[["o2", 0.2], ["o3", 0.3]], [["p1", 0.5], ["p2", 0.6]]]);
  });
}

test("a backup made while a save hangs holds the drawing, on the screen and on a board that was left", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  tab.draw(add("o2", 0.2));
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("hang", 1);
  const hanging = tab.save();
  await settleStorage();
  const joined = () => {
    const records = { profile: normalizeProfile(initialProfile), [`board:${LECTURE}`]: browser.stored(`board:${LECTURE}`) };
    tab.saver.join(records);
    return shapes(records[`board:${LECTURE}`]);
  };
  assert.deepEqual(joined(), [["o1", 0.1], ["o2", 0.2]]);
  tab.leave();
  assert.deepEqual(joined(), [["o1", 0.1], ["o2", 0.2]]);
  await endOfWaiting(context);
  await hanging;
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

test("a board that was left is tried again by itself, without another board being touched", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  refuseEverything(tab, "full");
  tab.draw(add("o2", 0.2));
  tab.leave();
  await settleStorage();
  tab.heal();
  await tab.open(SECOND);
  refuseEverything(tab, "full");
  context.mock.timers.tick(5_100);
  await settleStorage();
  everythingWorks(tab);
  context.mock.timers.tick(30_100);
  await settleStorage();
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
  assert.equal(tab.told.length, 1, "one message, not one for every new try");
  assert.deepEqual(tab.signalled, [[LECTURE, [["o1", 0.1], ["o2", 0.2]]]], "other tabs that show this board hear of it");
  assert.equal(browser.stored(`board:${LECTURE}`).syncMeta.writerId, tab.writerId);
  assert.equal(tab.saver.failing(), false);
  assert.deepEqual(shapes(tab.draft.board), []);
  assert.deepEqual(await freshBoard(browser, SECOND), []);
});

test("a drawing whose note is not stored yet is kept when its board is left, and stored once the note is", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(NEW_NOTE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.draw(add("m1", 0.4));
  await tab.open(LECTURE);
  await settleStorage();
  assert.deepEqual(await tab.open(NEW_NOTE), [["m1", 0.4]]);
  assert.equal(tab.told.length, 1);
  tab.leave();
  await settleStorage();
  const storedNote = { id: NEW_NOTE, title: "New", raw: "# New", tags: [], createdAt: "2026-06-01T09:00:00.000Z", updatedAt: "2026-06-01T09:00:00.000Z" };
  await tab.run(() => tab.db.updateData("profile", (profile) => normalizeProfile({ ...profile, customDocuments: [storedNote] })));
  context.mock.timers.tick(30_100);
  await settleStorage();
  assert.equal(tab.saver.failing(), false);
  assert.deepEqual(await freshBoard(browser, NEW_NOTE), [["m1", 0.4]]);
});

test("a kept drawing is joined with what another tab stored meanwhile, and nothing is doubled or comes back", async () => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  tab.draw(add("gone", 0.7));
  await tab.save();
  refuseEverything(tab, "full");
  tab.draw(undo("gone"));
  tab.draw(add("o2", 0.2));
  tab.leave();
  await settleStorage();
  const other = await openTab(browser);
  await other.open(LECTURE);
  other.draw(move("o1", 0.9));
  other.draw(add("o3", 0.3));
  await other.save();
  everythingWorks(tab);
  const expected = [["o1", 0.9], ["o2", 0.2], ["o3", 0.3]];
  assert.deepEqual((await tab.exported()).boards[LECTURE].sort(), expected);
  assert.deepEqual((await tab.open(LECTURE)).sort(), expected);
  tab.draw(move("o2", 0.5));
  assert.deepEqual((await tab.save()).conflicts, []);
  assert.deepEqual((await freshBoard(browser, LECTURE)).sort(), [["o1", 0.9], ["o2", 0.5], ["o3", 0.3]]);
});

test("no new try comes between reading a board and opening it, or the older read would undo the drawing", async () => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  refuseEverything(tab, "full");
  tab.draw(add("o2", 0.2));
  await tab.open(SECOND);
  await settleStorage();
  tab.leave();
  everythingWorks(tab);
  await tab.saver.returnTo(LECTURE);
  const read = await tab.read(LECTURE);
  tab.window.dispatchEvent(new Event("online"));
  await settleStorage();
  tab.draft = tab.saver.open(LECTURE, ...read);
  assert.deepEqual(shapes(tab.draft.board), [["o1", 0.1], ["o2", 0.2]]);
  await tab.save();
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

test("a board that can't be read is not handed out, and its kept drawing is still tried again", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  refuseEverything(tab, "full");
  tab.draw(add("o2", 0.2));
  tab.leave();
  await settleStorage();
  // The Whiteboard comes back, the read fails, and it leaves the board again.
  await tab.saver.returnTo(LECTURE);
  tab.saver.leave(LECTURE);
  await settleStorage();
  everythingWorks(tab);
  context.mock.timers.tick(30_100);
  await settleStorage();
  assert.equal(tab.saver.failing(), false);
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

for (const [what, change] of [
  ["a reset", (other) => other.db.replaceAllData({ profile: prepareProfileReplacement(initialProfile, { reason: "reset", writerId: "other" }) })],
  ["a restore", (other, profile) => other.db.replaceAllData({ profile: prepareProfileReplacement(profile, { reason: "restore", writerId: "other" }), [`board:${LECTURE}`]: normalizeBoardDocument(add("restored", 0.8)(normalizeBoardDocument(undefined))) })],
  ["the deletion of its note", (other) => other.db.updateData("profile", (profile) => normalizeProfile({ ...profile, customDocuments: [], deletedCustomDocumentIds: [LECTURE] }))],
]) {
  test(`${what} ends a kept drawing: it is in no backup, on no screen and in no store`, async () => {
    const browser = await browserWith();
    const tab = await openTab(browser);
    await tab.open(LECTURE);
    refuseEverything(tab, "full");
    tab.draw(add("old", 0.2));
    await tab.open(SECOND);
    await settleStorage();
    assert.equal(tab.saver.failing(), true);
    const other = await openTab(browser);
    await other.run(() => change(other, browser.stored("profile")));
    everythingWorks(tab);
    const stored = shapes(browser.stored(`board:${LECTURE}`));
    assert.ok(!stored.some(([id]) => id === "old"));
    assert.deepEqual((await tab.exported()).boards[LECTURE] || [], stored, "in a backup");
    assert.deepEqual(await tab.open(LECTURE), stored, "on the screen");
    await tab.open(SECOND);
    tab.window.dispatchEvent(new Event("online"));
    await settleStorage();
    assert.equal(tab.saver.failing(), false);
    assert.deepEqual(shapes(browser.stored(`board:${LECTURE}`)), stored, "in the store");
  });
}

test("a kept drawing waits while the profile is replaced, and is kept if that fails", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const browser = await browserWith();
  const tab = await openTab(browser);
  const replacement = (phase) => tab.window.dispatchEvent(Object.assign(new Event(PROFILE_REPLACEMENT_EVENT), { detail: { phase } }));
  await tab.open(LECTURE);
  refuseEverything(tab, "full");
  tab.draw(add("o2", 0.2));
  await tab.open(SECOND);
  await settleStorage();
  replacement("begin");
  everythingWorks(tab);
  assert.equal(tab.saver.failing(), false, "nothing of the old profile is waiting any more");
  context.mock.timers.tick(30_100);
  await settleStorage();
  assert.deepEqual(shapes(browser.stored(`board:${LECTURE}`)), [["o1", 0.1]], "nothing is saved while the profile is replaced");
  // The learner opens the board and leaves it again before the replacement fails.
  assert.deepEqual(await tab.open(LECTURE), [["o1", 0.1], ["o2", 0.2]]);
  await tab.open(SECOND);
  replacement("cancel");
  await settleStorage();
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

test("a drawing that a sync import stored is saved: not doubled, not failing", async () => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  refuseEverything(tab, "full");
  tab.draw(add("o2", 0.2));
  await assert.rejects(tab.save());
  await tab.open(SECOND);
  await settleStorage();
  everythingWorks(tab);
  const records = await tab.run(() => tab.db.getAllData());
  tab.saver.join(records);
  await tab.run(() => tab.db.updateData(`board:${LECTURE}`, () => records[`board:${LECTURE}`]));
  assert.deepEqual(await tab.open(LECTURE), [["o1", 0.1], ["o2", 0.2]]);
  assert.equal(draftChanged(tab.draft), false);
  assert.equal(tab.saver.failing(), false);
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1], ["o2", 0.2]]);
});

test("a save is under way until the store is right, also when the drawing was undone, and an undone failure no longer counts", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  await tab.open(LECTURE);
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const seen = [];
  const stop = tab.saver.subscribe(() => seen.push(tab.saver.failing()));
  tab.fail("hang", 1);
  tab.draw(add("o2", 0.2));
  const hanging = tab.save();
  assert.equal(draftBusy(tab.draft), true);
  await settleStorage();
  tab.draw(undo("o2"));
  assert.equal(draftChanged(tab.draft), false);
  assert.equal(draftBusy(tab.draft), true, "the hanging save can still store the line");
  await endOfWaiting(context);
  await hanging;
  assert.equal(draftBusy(tab.draft), false);
  assert.equal(draftChanged(tab.draft), true, "the store holds the line, so it is saved once more");
  await tab.save();
  assert.deepEqual(await freshBoard(browser, LECTURE), [["o1", 0.1]]);

  refuseEverything(tab, "full");
  tab.draw(add("o3", 0.3));
  await assert.rejects(tab.save());
  assert.equal(tab.saver.failing(), true);
  tab.draw(undo("o3"));
  tab.saver.undone(tab.draft);
  assert.equal(tab.saver.failing(), false);
  assert.deepEqual(seen.filter((value, index) => value !== seen[index - 1]).filter((value, index) => index || value), [true, false]);
  stop();
});

test("a drawing counts as unsaved from the stroke until it is stored, and no longer once its note is deleted or the profile is another one", async (context) => {
  const browser = await browserWith();
  const tab = await openTab(browser);
  const profile = async () => (await tab.read(LECTURE))[1];
  const stored = await profile();
  await tab.open(LECTURE);
  assert.equal(tab.saver.unsaved(stored), false);
  tab.draw(add("o2", 0.2));
  assert.deepEqual([tab.saver.unsaved(stored), tab.saver.failing()], [true, false], "drawn, and not even tried yet");
  await tab.save();
  assert.equal(tab.saver.unsaved(stored), false);

  refuseEverything(tab, "full");
  tab.draw(add("o3", 0.3));
  await assert.rejects(tab.save());
  await tab.open(SECOND);
  await tab.saver.settled(LECTURE);
  assert.equal(tab.saver.unsaved(stored), true, "refused, and its board left");
  everythingWorks(tab);
  tab.window.dispatchEvent(new Event("online"));
  await tab.saver.settled(LECTURE);
  assert.equal(tab.saver.unsaved(stored), false);
  assert.deepEqual(shapes(browser.stored(`board:${LECTURE}`)), [["o1", 0.1], ["o2", 0.2], ["o3", 0.3]]);

  tab.draw(add("p1", 0.5));
  assert.equal(tab.saver.unsaved(stored), true);
  assert.equal(tab.saver.unsaved({ ...stored, deletedCustomDocumentIds: [SECOND] }), false, "nothing of a deleted note will be saved");
  assert.equal(tab.saver.unsaved({ ...stored, syncMeta: { ...stored.syncMeta, generation: "after a reset" } }), false);

  context.mock.timers.enable({ apis: ["setTimeout"] });
  tab.fail("hang", 1);
  const hanging = tab.save();
  await settleStorage();
  tab.draw(undo("p1"));
  assert.equal(tab.saver.unsaved(stored), true, "the save that hangs can still store the line that was undone");
  await endOfWaiting(context);
  await hanging;
  await tab.save();
  assert.equal(tab.saver.unsaved(stored), false);
  assert.deepEqual(await freshBoard(browser, SECOND), []);
});
