import assert from "node:assert/strict";
import test from "node:test";
import { createSimulatedBrowser, settleStorage } from "../../scripts/simulated_storage.mjs";
import { createBoardDraft, createBoardSaver, draftChanged } from "./boardSaver.js";
import { initialProfile, normalizeBoardDocument, normalizeProfile } from "./db.js";

// The order in which whiteboards are saved, above all while a save gets no
// answer. The board comes from db.js on a simulated browser; every case ends
// with a fresh start and compares ids and positions.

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
  tab.save = (draft = tab.draft) => tab.saver.save(draft, `tab-${copies}`);
  tab.leave = () => {
    if (!tab.draft) return null;
    tab.draft.left = true;
    return draftChanged(tab.draft) ? tab.save() : null;
  };
  tab.open = async (id) => {
    tab.leave();
    await tab.saver.settled(id);
    const [board, profile] = await tab.run(() => Promise.all([tab.db.getData(`board:${id}`), tab.db.getData("profile")]));
    tab.draft = createBoardDraft(id, normalizeBoardDocument(board), profile?.syncMeta?.generation || "");
    return shapes(tab.draft.board);
  };
  tab.draw = (change) => { tab.draft.board = normalizeBoardDocument(change(tab.draft.board)); };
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
