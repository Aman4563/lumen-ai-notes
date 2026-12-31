import assert from "node:assert/strict";
import test from "node:test";
import { initialProfile, normalizeProfile } from "./db.js";
import { isProfileReplacementNewer, mergeProfileVersions, prepareProfileReplacement } from "./profileSync.js";
import { createReviewItem, gradeReviewItem, recordReviewUsage, restoreReviewItemFromAttempt, reverseReviewUsage } from "./review.js";
import { foldPeerSnapshots } from "./syncVault.js";

const NOW = "2026-08-23T10:00:00.000Z";
const earlier = "2026-08-23T09:00:00.000Z";
const later = "2026-08-23T09:30:00.000Z";

const documentRecord = (id, title, raw, updatedAt = earlier) => ({
  id,
  title,
  raw,
  tags: [],
  createdAt: earlier,
  updatedAt,
});

const annotationRecord = (id, quote) => ({
  id,
  documentId: "notes/00-roadmap.md",
  quote,
  start: 0,
  end: quote.length,
  color: "gold",
  purpose: "important",
  comment: "",
  tags: [],
  createdAt: earlier,
  updatedAt: earlier,
});

const reviewRecord = (id, front) => ({
  id,
  type: "basic",
  front,
  back: `Answer for ${front}`,
  documentId: "notes/00-roadmap.md",
  tags: [],
  dueAt: earlier,
  createdAt: earlier,
  updatedAt: earlier,
});

// `scheduleRule` grades under that rule instead of the build's current one;
// `olderBuild` drops it from the attempt, as a build from before #148 saved it.
const gradeProfile = (profileValue, id, rating, reviewedAt, attemptId, { scheduleRule, olderBuild = false } = {}) => {
  const profile = normalizeProfile(profileValue);
  const item = profile.reviewItems.find((candidate) => candidate.id === id);
  const now = new Date(reviewedAt);
  const usage = recordReviewUsage(profile.reviewSessions, item, now, { timeZone: "Asia/Kolkata" });
  const result = gradeReviewItem(item, rating, now, 1_250, {
    confidence: 4,
    sessionKind: usage.kind,
    sessionKey: usage.sessionKey,
    scheduleRule,
  });
  const attempt = { ...result.attempt, id: attemptId };
  if (olderBuild) delete attempt.scheduleRule;
  return normalizeProfile({
    ...profile,
    reviewItems: profile.reviewItems.map((candidate) => candidate.id === id ? result.item : candidate),
    reviewAttempts: [...profile.reviewAttempts, attempt],
    reviewSessions: usage.sessions,
  });
};

const undoLastGrade = (profileValue) => {
  const profile = normalizeProfile(profileValue);
  const attempt = profile.reviewAttempts.at(-1);
  return normalizeProfile({
    ...profile,
    reviewItems: profile.reviewItems.map((item) => item.id === attempt.reviewItemId ? restoreReviewItemFromAttempt(item, attempt) : item),
    reviewAttempts: profile.reviewAttempts.slice(0, -1),
    reviewSessions: reverseReviewUsage(profile.reviewSessions, attempt),
  });
};

const reviewMergeProjection = (profile) => ({
  items: profile.reviewItems,
  attempts: profile.reviewAttempts,
  sessions: profile.reviewSessions,
});

test("two serialized tab writes union concurrent unique learning records", () => {
  const base = normalizeProfile(initialProfile);
  const tabA = normalizeProfile({
    ...base,
    customDocuments: [documentRecord("custom/a.md", "A", "# A")],
    annotations: [annotationRecord("annotation-a", "A quote")],
    reviewItems: [reviewRecord("review-a", "A prompt")],
  });
  const tabB = normalizeProfile({
    ...base,
    customDocuments: [documentRecord("custom/b.md", "B", "# B")],
    annotations: [annotationRecord("annotation-b", "B quote")],
    reviewItems: [reviewRecord("review-b", "B prompt")],
  });

  const firstCommit = mergeProfileVersions(base, tabA, base, { now: NOW, writerId: "tab-a" }).profile;
  const secondCommit = mergeProfileVersions(base, tabB, firstCommit, { now: NOW, writerId: "tab-b" }).profile;

  assert.deepEqual(new Set(secondCommit.customDocuments.map((item) => item.id)), new Set(["custom/a.md", "custom/b.md"]));
  assert.deepEqual(new Set(secondCommit.annotations.map((item) => item.id)), new Set(["annotation-a", "annotation-b"]));
  assert.deepEqual(new Set(secondCommit.reviewItems.map((item) => item.id)), new Set(["review-a", "review-b"]));
  assert.equal(secondCommit.syncMeta.revision, 2);
});

test("an uncontested deletion persists", () => {
  const record = documentRecord("custom/delete.md", "Delete me", "# Delete me");
  const base = normalizeProfile({ ...initialProfile, customDocuments: [record] });
  const local = normalizeProfile({ ...base, customDocuments: [] });
  const merged = mergeProfileVersions(base, local, base, { now: NOW }).profile;
  assert.equal(merged.customDocuments.length, 0);
});

test("a concurrent edit wins over a deletion and records the decision", () => {
  const original = documentRecord("custom/conflict.md", "Original", "# Original");
  const updated = documentRecord("custom/conflict.md", "Updated", "# Updated safely", later);
  const base = normalizeProfile({ ...initialProfile, customDocuments: [original] });
  const localDeletion = normalizeProfile({ ...base, customDocuments: [] });
  const remoteEdit = normalizeProfile({ ...base, customDocuments: [updated] });
  const result = mergeProfileVersions(base, localDeletion, remoteEdit, { now: NOW });

  assert.equal(result.profile.customDocuments[0].raw, "# Updated safely");
  assert.equal(result.conflicts[0].kind, "delete-vs-update");
  assert.equal(result.profile.syncMeta.conflicts[0].kind, "delete-vs-update");
});

test("an explicit custom-document deletion tombstone defeats a stale edit and prevents private board resurrection guards", () => {
  const original = documentRecord("custom/private.md", "Private", "# Private");
  const base = normalizeProfile({ ...initialProfile, customDocuments: [original] });
  const deletingTab = normalizeProfile({
    ...base,
    customDocuments: [],
    deletedCustomDocumentIds: [original.id],
  });
  const staleEditingTab = normalizeProfile({
    ...base,
    customDocuments: [{ ...original, raw: "# Stale private edit", updatedAt: later }],
  });
  const merged = mergeProfileVersions(base, deletingTab, staleEditingTab, { now: NOW }).profile;

  assert.equal(merged.customDocuments.some((document) => document.id === original.id), false);
  assert.deepEqual(merged.deletedCustomDocumentIds, [original.id]);
});

test("same-ID note edits preserve the losing text as a visible recovered document", () => {
  const original = documentRecord("custom/shared.md", "Shared", "# Original");
  const editA = documentRecord("custom/shared.md", "Shared A", "# Text from A", later);
  const editB = documentRecord("custom/shared.md", "Shared B", "# Text from B", NOW);
  const base = normalizeProfile({ ...initialProfile, customDocuments: [original] });
  const result = mergeProfileVersions(
    base,
    normalizeProfile({ ...base, customDocuments: [editA] }),
    normalizeProfile({ ...base, customDocuments: [editB] }),
    { now: NOW },
  );

  assert.equal(result.profile.customDocuments.length, 2);
  assert.ok(result.profile.customDocuments.some((item) => item.raw === "# Text from A"));
  assert.ok(result.profile.customDocuments.some((item) => item.raw === "# Text from B"));
  assert.ok(result.profile.customDocuments.some((item) => item.id.startsWith("custom/sync-conflict-")));
});

test("same-source personal-note conflicts create a readable recovery document", () => {
  const base = normalizeProfile({ ...initialProfile, personalNotes: { "notes/00-roadmap.md": "Base text" } });
  const local = normalizeProfile({ ...base, personalNotes: { "notes/00-roadmap.md": "Local thought" } });
  const remote = normalizeProfile({ ...base, personalNotes: { "notes/00-roadmap.md": "Remote thought" } });
  const result = mergeProfileVersions(base, local, remote, { now: NOW });

  const values = [result.profile.personalNotes["notes/00-roadmap.md"], ...result.profile.customDocuments.map((item) => item.raw)];
  assert.ok(values.some((value) => value.includes("Local thought")));
  assert.ok(values.some((value) => value.includes("Remote thought")));
});

test("concurrent review usage adds independent deltas and unions reviewed IDs", () => {
  const session = {
    id: "2026-08-23@Asia/Kolkata",
    localDate: "2026-08-23",
    timeZone: "Asia/Kolkata",
    newIntroduced: 0,
    reviewCompleted: 3,
    crunchCompleted: 0,
    reviewedItemIds: [],
    createdAt: earlier,
    updatedAt: earlier,
  };
  const cards = [reviewRecord("r-a", "A"), reviewRecord("r-b", "B")];
  const base = normalizeProfile({ ...initialProfile, reviewItems: cards, reviewSessions: [session] });
  const local = normalizeProfile({ ...base, reviewSessions: [{ ...session, reviewCompleted: 4, reviewedItemIds: ["r-a"], updatedAt: later }] });
  const remote = normalizeProfile({ ...base, reviewSessions: [{ ...session, reviewCompleted: 4, reviewedItemIds: ["r-b"], updatedAt: NOW }] });
  const merged = mergeProfileVersions(base, local, remote, { now: NOW }).profile.reviewSessions[0];

  assert.equal(merged.reviewCompleted, 5);
  assert.deepEqual(new Set(merged.reviewedItemIds), new Set(["r-a", "r-b"]));
});

test("review-session undo decreases persist and concurrent signed deltas reconcile", () => {
  const cards = [reviewRecord("r-a", "A"), reviewRecord("r-b", "B")];
  const session = {
    id: "2026-08-23@Asia/Kolkata",
    localDate: "2026-08-23",
    timeZone: "Asia/Kolkata",
    newIntroduced: 0,
    reviewCompleted: 1,
    crunchCompleted: 0,
    reviewedItemIds: ["r-a"],
    createdAt: earlier,
    updatedAt: earlier,
  };
  const base = normalizeProfile({ ...initialProfile, reviewItems: cards, reviewSessions: [session] });
  const undone = normalizeProfile({ ...base, reviewSessions: [{ ...session, reviewCompleted: 0, reviewedItemIds: [], updatedAt: later }] });
  const remoteUnchanged = normalizeProfile(base);
  const singleUndo = mergeProfileVersions(base, undone, remoteUnchanged, { now: NOW }).profile.reviewSessions[0];
  assert.equal(singleUndo.reviewCompleted, 0);
  assert.deepEqual(singleUndo.reviewedItemIds, []);

  const remoteReview = normalizeProfile({ ...base, reviewSessions: [{ ...session, reviewCompleted: 2, reviewedItemIds: ["r-a", "r-b"], updatedAt: NOW }] });
  const concurrent = mergeProfileVersions(base, undone, remoteReview, { now: NOW }).profile.reviewSessions[0];
  assert.equal(concurrent.reviewCompleted, 1, "base 1 - one undo + one review should remain 1");
  assert.deepEqual(concurrent.reviewedItemIds, ["r-b"]);
});

test("concurrent grades on one card replay both attempts and converge in either merge order", () => {
  const card = reviewRecord("shared-review", "Shared card");
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const tabA = gradeProfile(base, card.id, "hard", later, "attempt-a");
  const tabB = gradeProfile(base, card.id, "easy", later, "attempt-b");

  const leftFirst = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, tabB, tabA, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(leftFirst), reviewMergeProjection(rightFirst));

  const mergedCard = leftFirst.reviewItems[0];
  const [first, second] = leftFirst.reviewAttempts;
  assert.equal(mergedCard.reviewCount, 2);
  assert.equal(leftFirst.reviewAttempts.length, 2);
  assert.equal(first.id, "attempt-a", "same-time attempts use ID as the stable replay tie-breaker");
  assert.equal(first.previousState.reviewCount, 0);
  assert.equal(second.previousState.reviewCount, 1);
  assert.equal(second.previousState.dueAt, first.nextDueAt);
  assert.equal(second.nextDueAt, mergedCard.dueAt);
  assert.equal(leftFirst.reviewSessions[0].newIntroduced, 1);
  assert.equal(leftFirst.reviewSessions[0].reviewCompleted, 1);
});

test("same attempt ID and timestamp collision preserves both review events deterministically", () => {
  const card = reviewRecord("collision-review", "Collision card");
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const tabA = gradeProfile(base, card.id, "hard", later, "attempt-collision");
  const tabB = gradeProfile(base, card.id, "easy", later, "attempt-collision");

  const leftFirst = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, tabB, tabA, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(leftFirst), reviewMergeProjection(rightFirst));
  assert.equal(leftFirst.reviewItems[0].reviewCount, 2);
  assert.equal(leftFirst.reviewAttempts.length, 2);
  assert.equal(new Set(leftFirst.reviewAttempts.map((attempt) => attempt.id)).size, 2);
  assert.ok(leftFirst.reviewAttempts.some((attempt) => attempt.id.startsWith("sync-conflict-")));
  assert.ok(leftFirst.syncMeta.conflicts.some((conflict) => conflict.collection === "reviewAttempts" && conflict.kind === "concurrent-create"));
});

test("attempts that collide on ID but differ in time or card stay two events (#195)", () => {
  const card = reviewRecord("time-collision", "Time collision card");
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const tabA = gradeProfile(base, card.id, "good", earlier, "attempt-collision");
  const tabB = gradeProfile(base, card.id, "good", later, "attempt-collision");
  const merged = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(merged.reviewAttempts.map((attempt) => attempt.reviewedAt), [earlier, later]);
  assert.equal(merged.reviewItems[0].reviewCount, 2);

  // The same for two cards graded at the same moment.
  const other = reviewRecord("other-card", "Other card");
  const twoCards = normalizeProfile({ ...initialProfile, reviewItems: [card, other] });
  const both = mergeProfileVersions(
    twoCards,
    gradeProfile(twoCards, card.id, "good", later, "attempt-collision"),
    gradeProfile(twoCards, other.id, "good", later, "attempt-collision"),
    { now: NOW, advanceRevision: false },
  ).profile;
  assert.deepEqual(both.reviewAttempts.map((attempt) => attempt.reviewItemId).sort(), ["other-card", "time-collision"]);
  assert.deepEqual(both.reviewItems.map((item) => item.reviewCount), [1, 1]);
});

test("two devices that grade one card and then swap files keep one copy of each attempt (#195)", () => {
  const card = reviewRecord("swap-review", "Swap card");
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const phone = gradeProfile(base, card.id, "good", later, "attempt-phone");
  const mac = gradeProfile(base, card.id, "good", earlier, "attempt-mac");
  const options = { now: NOW, advanceRevision: false };
  // The Mac folds the phone's file: replay rewrites the phone attempt's snapshot, because the Mac's grade came first.
  const macMerged = mergeProfileVersions(base, mac, phone, options).profile;
  const rewritten = macMerged.reviewAttempts.find((attempt) => attempt.id === "attempt-phone");
  assert.notDeepEqual(rewritten, phone.reviewAttempts[0], "the two devices now hold differing copies of one attempt");
  // The phone folds the Mac's file from its own baseline, which has neither attempt.
  const phoneMerged = mergeProfileVersions(base, phone, macMerged, options).profile;
  const otherOrder = mergeProfileVersions(base, macMerged, phone, options).profile;
  assert.deepEqual(phoneMerged.reviewAttempts.map((attempt) => attempt.id), ["attempt-mac", "attempt-phone"]);
  assert.deepEqual(reviewMergeProjection(phoneMerged), reviewMergeProjection(otherOrder));
  assert.deepEqual(reviewMergeProjection(phoneMerged), reviewMergeProjection(macMerged), "both devices end on the same card");
  assert.equal(phoneMerged.reviewItems[0].reviewCount, 2);
  assert.deepEqual(phoneMerged.syncMeta.conflicts, []);
});

test("one attempt held with and without its rule merges to one grade, under the rule, in either order (#195)", () => {
  const gradedAt = new Date(earlier);
  const card = { ...reviewRecord("one-attempt", "One attempt card"), intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0, lastReviewedAt: new Date(gradedAt.getTime() - 86_400_000).toISOString(), dueAt: new Date(gradedAt.getTime() + 9 * 86_400_000).toISOString() };
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const graded = gradeProfile(base, card.id, "good", gradedAt.toISOString(), "attempt-shared", { scheduleRule: 2 });
  // The peer holds the same attempt as an older build saved it: no rule, and the interval that build worked out.
  const stripped = gradeProfile(base, card.id, "good", gradedAt.toISOString(), "attempt-shared", { scheduleRule: 1, olderBuild: true });
  assert.deepEqual([graded.reviewItems[0].intervalDays, stripped.reviewItems[0].intervalDays], [10, 25]);
  // The same rule-less copy where its text sorts first, so the rule decides and not the tie-break.
  const sortsFirst = normalizeProfile({ ...stripped, reviewAttempts: stripped.reviewAttempts.map((attempt) => ({ ...attempt, nextIntervalDays: 1, nextDueAt: attempt.previousDueAt })) });
  assert.ok(JSON.stringify(sortsFirst.reviewAttempts[0]) < JSON.stringify(graded.reviewAttempts[0]));
  for (const [local, remote] of [[graded, stripped], [stripped, graded], [graded, sortsFirst], [sortsFirst, graded]]) {
    const merged = mergeProfileVersions(base, local, remote, { now: NOW, advanceRevision: false }).profile;
    assert.deepEqual(merged.reviewAttempts.map((attempt) => [attempt.id, attempt.scheduleRule]), [["attempt-shared", 2]]);
    const { intervalDays, dueAt, reviewCount, repetitions } = merged.reviewItems[0];
    const single = graded.reviewItems[0];
    assert.deepEqual([intervalDays, dueAt, reviewCount, repetitions], [single.intervalDays, single.dueAt, single.reviewCount, single.repetitions]);
    assert.equal(merged.reviewSessions[0].reviewCompleted, 1);
    assert.deepEqual(merged.syncMeta.conflicts, []);
  }
});

test("copies of one attempt that both changed since the common base still merge to one attempt (#195)", () => {
  const card = reviewRecord("rewritten-review", "Rewritten card");
  const base = gradeProfile(normalizeProfile({ ...initialProfile, reviewItems: [card] }), card.id, "good", later, "attempt-shared");
  const rewrite = (nextIntervalDays) => normalizeProfile({ ...base, reviewAttempts: base.reviewAttempts.map((attempt) => ({ ...attempt, nextIntervalDays })) });
  const leftFirst = mergeProfileVersions(base, rewrite(3), rewrite(5), { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, rewrite(5), rewrite(3), { now: NOW, advanceRevision: false }).profile;
  assert.equal(leftFirst.reviewAttempts.length, 1);
  assert.deepEqual(reviewMergeProjection(leftFirst), reviewMergeProjection(rightFirst));
  assert.deepEqual(leftFirst.reviewItems[0], base.reviewItems[0], "no grade was added, so the card stays as it was");
  assert.deepEqual(leftFirst.syncMeta.conflicts, []);
});

test("concurrent undo and grade rebuild a coherent card and reversible attempt snapshot", () => {
  const card = reviewRecord("undo-review", "Undo card");
  const pristine = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const base = gradeProfile(pristine, card.id, "good", earlier, "attempt-base");
  const tabUndo = undoLastGrade(base);
  const tabGrade = gradeProfile(base, card.id, "easy", later, "attempt-new");

  const merged = mergeProfileVersions(base, tabUndo, tabGrade, { now: NOW, advanceRevision: false }).profile;
  const reverseOrder = mergeProfileVersions(base, tabGrade, tabUndo, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(merged), reviewMergeProjection(reverseOrder));
  assert.deepEqual(merged.reviewAttempts.map((attempt) => attempt.id), ["attempt-new"]);
  assert.equal(merged.reviewItems[0].reviewCount, 1);
  assert.equal(merged.reviewAttempts[0].previousState.reviewCount, 0);
  assert.equal(merged.reviewSessions[0].newIntroduced, 1);
  const restored = restoreReviewItemFromAttempt(merged.reviewItems[0], merged.reviewAttempts[0]);
  assert.equal(restored.reviewCount, 0);
  assert.equal(restored.dueAt, pristine.reviewItems[0].dueAt);
});

test("an ordinary single-tab grade and undo keep their exact schedule semantics", () => {
  const card = reviewRecord("ordinary-review", "Ordinary card");
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  const graded = gradeProfile(base, card.id, "good", later, "attempt-only");
  const mergedGrade = mergeProfileVersions(base, graded, base, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(mergedGrade), reviewMergeProjection(graded));

  const undone = undoLastGrade(graded);
  const mergedUndo = mergeProfileVersions(graded, undone, graded, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(mergedUndo), reviewMergeProjection(undone));
});

test("a rule-1 and a rule-2 grade of one card merge to the same card in either order (#148)", () => {
  const gradedAt = new Date("2026-08-23T09:00:00.000Z");
  const card = { ...reviewRecord("rule-review", "Rule card"), intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0, lastReviewedAt: new Date(gradedAt.getTime() - 86_400_000).toISOString(), dueAt: new Date(gradedAt.getTime() + 9 * 86_400_000).toISOString() };
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  // The #148 build grades early: the card keeps 10 days and the attempt records rule 2.
  const newTab = gradeProfile(base, card.id, "good", gradedAt.toISOString(), "attempt-rule-2", { scheduleRule: 2 });
  // A tab still on an older build grades a minute later; it multiplied and wrote no rule.
  const oldTab = gradeProfile(base, card.id, "good", new Date(gradedAt.getTime() + 60_000).toISOString(), "attempt-rule-1", { scheduleRule: 1, olderBuild: true });
  const leftFirst = mergeProfileVersions(base, oldTab, newTab, { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, newTab, oldTab, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(leftFirst), reviewMergeProjection(rightFirst));
  assert.deepEqual(leftFirst.reviewAttempts.map((attempt) => [attempt.id, attempt.scheduleRule, attempt.nextIntervalDays]), [["attempt-rule-2", 2, 10], ["attempt-rule-1", undefined, 25]]);
  const merged = leftFirst.reviewItems[0];
  assert.deepEqual([merged.intervalDays, merged.repetitions, merged.reviewCount], [25, 5, 6]);
});

test("a rule-2 and a rule-3 Again of one card merge to the same card in either order (#149)", () => {
  const gradedAt = new Date("2026-08-23T09:00:00.000Z");
  const card = { ...reviewRecord("step-rules", "Step rule card"), intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0, lastReviewedAt: new Date(gradedAt.getTime() - 10 * 86_400_000).toISOString(), dueAt: gradedAt.toISOString() };
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card] });
  // A tab on the #148 build fails the card and stores the 0.01-day step;
  // a tab on this build fails it a minute later and stores 10 minutes.
  const oldTab = gradeProfile(base, card.id, "again", gradedAt.toISOString(), "attempt-rule-2", { scheduleRule: 2 });
  const newTab = gradeProfile(base, card.id, "again", new Date(gradedAt.getTime() + 60_000).toISOString(), "attempt-rule-3");
  assert.deepEqual([oldTab.reviewItems[0].intervalDays, newTab.reviewItems[0].intervalDays], [0.01, 10 / 1_440]); // main: 0.01, 0.01
  const leftFirst = mergeProfileVersions(base, oldTab, newTab, { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, newTab, oldTab, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(reviewMergeProjection(leftFirst), reviewMergeProjection(rightFirst));
  assert.deepEqual(leftFirst.reviewAttempts.map((attempt) => [attempt.id, attempt.scheduleRule, attempt.nextIntervalDays, Date.parse(attempt.nextDueAt) - Date.parse(attempt.reviewedAt)]), [["attempt-rule-2", 2, 0.01, 864_000], ["attempt-rule-3", 3, 10 / 1_440, 600_000]]);
  const merged = leftFirst.reviewItems[0];
  assert.deepEqual([merged.intervalDays, Date.parse(merged.dueAt) - Date.parse(merged.lastReviewedAt), merged.lapses, merged.reviewCount], [10 / 1_440, 600_000, 2, 6]);
});

// The rule is part of the event identity: an attempt whose rule an older build
// dropped is a changed event, and its card is rebuilt under rule 1.
test("an attempt that loses its rule in an older build is replayed under rule 1 (#148)", () => {
  const gradedAt = new Date("2026-08-23T09:00:00.000Z");
  const card = { ...reviewRecord("lost-rule", "Lost rule card"), intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0, lastReviewedAt: new Date(gradedAt.getTime() - 86_400_000).toISOString(), dueAt: new Date(gradedAt.getTime() + 9 * 86_400_000).toISOString() };
  const base = gradeProfile(normalizeProfile({ ...initialProfile, reviewItems: [card] }), card.id, "good", gradedAt.toISOString(), "attempt-kept", { scheduleRule: 2 });
  assert.deepEqual([base.reviewItems[0].intervalDays, base.reviewAttempts[0].scheduleRule], [10, 2]);
  const stripped = normalizeProfile({ ...base, reviewAttempts: base.reviewAttempts.map(({ scheduleRule: _dropped, ...attempt }) => attempt) });
  const merged = mergeProfileVersions(base, base, stripped, { now: NOW, advanceRevision: false }).profile;
  assert.equal("scheduleRule" in merged.reviewAttempts[0], false);
  assert.deepEqual([merged.reviewItems[0].intervalDays, merged.reviewItems[0].repetitions], [25, 5]);
});

test("a rule-less attempt and the same attempt with rule 1 are one event, so a concurrent reschedule survives (#148)", () => {
  const gradedAt = new Date("2026-08-23T09:00:00.000Z");
  const card = { ...reviewRecord("one-event", "One event card"), intervalDays: 10, ease: 2.5, repetitions: 4, reviewCount: 4, lapses: 0, lastReviewedAt: new Date(gradedAt.getTime() - 86_400_000).toISOString(), dueAt: new Date(gradedAt.getTime() + 9 * 86_400_000).toISOString() };
  // An attempt an older build recorded: graded under rule 1, no rule stored.
  const base = gradeProfile(normalizeProfile({ ...initialProfile, reviewItems: [card] }), card.id, "good", gradedAt.toISOString(), "attempt-old", { scheduleRule: 1, olderBuild: true });
  assert.equal("scheduleRule" in base.reviewAttempts[0], false);
  const explicit = normalizeProfile({ ...base, reviewAttempts: base.reviewAttempts.map((attempt) => ({ ...attempt, scheduleRule: 1 })) });
  const rescheduled = normalizeProfile({ ...base, reviewItems: base.reviewItems.map((item) => ({ ...item, dueAt: NOW, updatedAt: NOW })) });
  const merged = mergeProfileVersions(base, rescheduled, explicit, { now: NOW, advanceRevision: false }).profile;
  assert.equal(merged.reviewItems[0].dueAt, NOW);
});

test("rolling review-attempt retention never replays an expired oldest snapshot as an undo", () => {
  const card = {
    ...reviewRecord("full-history-review", "Full history card"),
    dueAt: NOW,
    intervalDays: 30,
    ease: 2.5,
    repetitions: 100,
    reviewCount: 50_000,
    lapses: 4,
    lastReviewedAt: earlier,
    updatedAt: earlier,
  };
  const attempts = Array.from({ length: 50_000 }, (_, index) => ({
    id: `old-attempt-${String(index).padStart(5, "0")}`,
    reviewItemId: card.id,
    rating: "good",
    confidence: 3,
    elapsedMs: 500,
    reviewedAt: earlier,
    previousDueAt: earlier,
    nextDueAt: NOW,
    previousIntervalDays: 29,
    nextIntervalDays: 30,
    previousState: index === 49_999 ? {
      dueAt: earlier,
      intervalDays: 29,
      ease: 2.5,
      repetitions: 99,
      reviewCount: 49_999,
      lapses: 4,
      lastReviewedAt: earlier,
      updatedAt: earlier,
    } : null,
    sessionKind: "review",
    sessionKey: "",
    crunch: false,
  }));
  const base = normalizeProfile({ ...initialProfile, reviewItems: [card], reviewAttempts: attempts });
  const local = gradeProfile(base, card.id, "good", later, "new-attempt");
  const merged = mergeProfileVersions(base, local, base, { now: NOW, advanceRevision: false }).profile;

  assert.equal(merged.reviewAttempts.length, 50_000);
  assert.equal(merged.reviewAttempts.some((attempt) => attempt.id === "old-attempt-00000"), false);
  assert.equal(merged.reviewAttempts.some((attempt) => attempt.id === "new-attempt"), true);
  assert.equal(merged.reviewItems[0].reviewCount, 50_001);
  assert.equal(merged.reviewSessions[0].reviewCompleted, 1);

  const concurrentUndo = undoLastGrade(base);
  const undoAndGrade = mergeProfileVersions(base, concurrentUndo, local, { now: NOW, advanceRevision: false }).profile;
  const replayedAttempt = undoAndGrade.reviewAttempts.find((attempt) => attempt.id === "new-attempt");
  assert.equal(undoAndGrade.reviewItems[0].reviewCount, 50_000);
  assert.equal(undoAndGrade.reviewAttempts.length, 49_999);
  assert.equal(replayedAttempt.previousState.reviewCount, 49_999);
});

test("a 499-document base never silently loses an existing note when two tabs fill the last slot", () => {
  const documents = Array.from({ length: 499 }, (_, index) => documentRecord(
    `custom/base-${String(index).padStart(3, "0")}.md`,
    `Base ${index}`,
    `# Base ${index}`,
  ));
  const base = normalizeProfile({ ...initialProfile, customDocuments: documents });
  const tabA = normalizeProfile({ ...base, customDocuments: [...base.customDocuments, documentRecord("custom/a.md", "A", "# A", NOW)] });
  const tabB = normalizeProfile({ ...base, customDocuments: [...base.customDocuments, documentRecord("custom/b.md", "B", "# B", NOW)] });
  const leftFirst = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;
  const rightFirst = mergeProfileVersions(base, tabB, tabA, { now: NOW, advanceRevision: false }).profile;

  assert.equal(leftFirst.customDocuments.length, 500);
  assert.ok(documents.every((document) => leftFirst.customDocuments.some((candidate) => candidate.id === document.id)));
  assert.deepEqual(leftFirst.customDocuments.map((item) => item.id), rightFirst.customDocuments.map((item) => item.id));
  const overflow = leftFirst.syncMeta.conflicts.find((conflict) => conflict.collection === "customDocuments" && conflict.kind === "capacity-overflow");
  assert.ok(overflow, "the concurrent addition that cannot fit must be visible in sync metadata");
  assert.ok(["custom/a.md", "custom/b.md"].includes(overflow.recordId));
  assert.equal(overflow.preservedRecordId, "");
});

test("front-capped durable collections protect base records and report concurrent overflow", () => {
  const cases = [
    {
      collection: "clippings",
      limit: 2_000,
      make: (id) => ({ id, documentId: "notes/00-roadmap.md", text: `Clip ${id}`, note: "", createdAt: earlier, updatedAt: earlier }),
    },
    {
      collection: "annotations",
      limit: 5_000,
      make: (id) => annotationRecord(id, `Quote ${id}`),
    },
    {
      collection: "reviewItems",
      limit: 10_000,
      make: (id) => reviewRecord(id, `Prompt ${id}`),
    },
  ];

  for (const { collection, limit, make } of cases) {
    const baseRecords = Array.from({ length: limit - 1 }, (_, index) => make(`base-${index}`));
    const base = normalizeProfile({ ...initialProfile, [collection]: baseRecords });
    const tabA = normalizeProfile({ ...base, [collection]: [...base[collection], { ...make("addition-a"), updatedAt: NOW }] });
    const tabB = normalizeProfile({ ...base, [collection]: [...base[collection], { ...make("addition-b"), updatedAt: NOW }] });
    const merged = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;
    assert.equal(merged[collection].length, limit, collection);
    assert.ok(baseRecords.every((record) => merged[collection].some((candidate) => candidate.id === record.id)), `${collection} displaced a base record`);
    assert.ok(merged.syncMeta.conflicts.some((conflict) => conflict.collection === collection && conflict.kind === "capacity-overflow"), `${collection} overflow was silent`);
  }
});

test("rolling AI history keeps the deterministic newest window and reports rollover", () => {
  const history = Array.from({ length: 49 }, (_, index) => ({
    id: `history-${String(index).padStart(2, "0")}`,
    role: index % 2 ? "assistant" : "user",
    content: `History ${index}`,
    mode: "explain",
    createdAt: new Date(Date.parse(earlier) + index * 1_000).toISOString(),
  }));
  const base = normalizeProfile({ ...initialProfile, aiTutorHistory: history });
  const tabA = normalizeProfile({ ...base, aiTutorHistory: [...base.aiTutorHistory, { id: "history-a", role: "user", content: "A", mode: "explain", createdAt: NOW }] });
  const tabB = normalizeProfile({ ...base, aiTutorHistory: [...base.aiTutorHistory, { id: "history-b", role: "assistant", content: "B", mode: "explain", createdAt: NOW }] });
  const merged = mergeProfileVersions(base, tabA, tabB, { now: NOW, advanceRevision: false }).profile;

  assert.equal(merged.aiTutorHistory.length, 50);
  assert.ok(merged.aiTutorHistory.some((message) => message.id === "history-a"));
  assert.ok(merged.aiTutorHistory.some((message) => message.id === "history-b"));
  assert.equal(merged.aiTutorHistory.some((message) => message.id === "history-00"), false);
  assert.ok(merged.syncMeta.conflicts.some((conflict) => conflict.collection === "aiTutorHistory" && conflict.kind === "history-rollover"));
});

test("AI history clear tombstones beat stale records while preserving a concurrent new message", () => {
  const message1 = { id: "message-1", role: "user", content: "Clear me", mode: "explain", createdAt: earlier };
  const message2 = { id: "message-2", role: "assistant", content: "Keep me", mode: "explain", createdAt: later };
  const base = normalizeProfile({ ...initialProfile, aiTutorHistory: [message1] });
  const clearingTab = normalizeProfile({ ...base, aiTutorHistory: [], aiTutorHistoryTombstones: [message1.id] });
  const addingTab = normalizeProfile({ ...base, aiTutorHistory: [message1, message2] });

  const merged = mergeProfileVersions(base, clearingTab, addingTab, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(merged.aiTutorHistory.map((message) => message.id), [message2.id]);
  assert.deepEqual(merged.aiTutorHistoryTombstones, [message1.id]);

  const staleCommit = mergeProfileVersions(base, addingTab, merged, { now: NOW, advanceRevision: false }).profile;
  assert.deepEqual(staleCommit.aiTutorHistory.map((message) => message.id), [message2.id]);
  assert.deepEqual(staleCommit.aiTutorHistoryTombstones, [message1.id]);
});

test("AI tutor history normalization is bounded and strips source text", () => {
  const profile = normalizeProfile({
    ...initialProfile,
    aiTutorHistory: Array.from({ length: 60 }, (_, index) => ({
      id: `message-${index}`,
      role: index % 2 ? "assistant" : "user",
      content: `Message ${index}`,
      mode: "explain",
      createdAt: NOW,
      data: { cards: [{ front: "F", back: "B" }] },
      webFallbackStatus: index % 2 ? "used" : "not-needed",
      conversationMemory: { compactedMessages: 4, summary: "Earlier bounded memory" },
      retrievalTrace: { strategy: "library-first", passages: 1, confidenceLevel: "medium", confidenceScore: 0.7 },
      approach: { summary: "Use the library", steps: ["Retrieve", "Answer"] },
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      responseProfile: "deep",
      durationMs: 1234,
      incomplete: index === 10,
      truncated: index === 10,
      citationSources: [{
        id: "source-1",
        title: "Roadmap",
        citationNumber: 123,
        text: "SECRET SOURCE BODY",
        original: { documentId: "notes/00-roadmap.md", title: "Roadmap", text: "SECRET SOURCE BODY" },
      }],
      webSources: [{ index: 2, title: "Second result", url: "https://example.com/second" }],
    })),
  });

  assert.equal(profile.aiTutorHistory.length, 50);
  assert.equal(profile.aiTutorHistory[0].id, "message-10");
  assert.equal(JSON.stringify(profile.aiTutorHistory).includes("SECRET SOURCE BODY"), false);
  assert.deepEqual(profile.aiTutorHistory[0].data, { cards: [{ front: "F", back: "B" }] });
  assert.equal(profile.aiTutorHistory[0].webFallbackStatus, "not-needed");
  assert.deepEqual(profile.aiTutorHistory[0].conversationMemory, { compactedMessages: 4, summary: "Earlier bounded memory" });
  assert.equal(profile.aiTutorHistory[0].retrievalTrace.passages, 1);
  assert.deepEqual(profile.aiTutorHistory[0].approach, { summary: "Use the library", steps: ["Retrieve", "Answer"] });
  assert.deepEqual(profile.aiTutorHistory[0].usage, { inputTokens: 100, outputTokens: 50, totalTokens: 150 });
  assert.equal(profile.aiTutorHistory[0].responseProfile, "deep");
  assert.equal(profile.aiTutorHistory[0].durationMs, 1234);
  assert.equal(profile.aiTutorHistory[0].incomplete, true);
  assert.equal(profile.aiTutorHistory[0].truncated, true);
  assert.equal(profile.aiTutorHistory[0].citationSources[0].citationNumber, 123);
  assert.equal(profile.aiTutorHistory[0].webSources[0].index, 2);
});

test("an explicit replacement epoch fences a stale dirty tab write", () => {
  const base = normalizeProfile(initialProfile);
  const dirtyTab = normalizeProfile({
    ...base,
    customDocuments: [documentRecord("custom/stale.md", "Stale dirty note", "# Must not resurrect")],
  });
  const replacement = prepareProfileReplacement(initialProfile, {
    reason: "reset",
    writerId: "reset-tab",
    now: NOW,
    generation: "replacement-generation",
  });
  const staleCommit = mergeProfileVersions(base, dirtyTab, replacement, {
    writerId: "stale-tab",
    now: "2026-08-23T10:00:01.000Z",
  });

  assert.equal(staleCommit.profile.customDocuments.length, 0, "stale work queued before reset must not resurrect after replacement");
  assert.equal(staleCommit.profile.syncMeta.generation, "replacement-generation");
  assert.equal(staleCommit.replacementApplied, true);
});

test("replacement generations are ordered by replacement time", () => {
  const first = prepareProfileReplacement(initialProfile, {
    reason: "restore",
    now: "2026-08-23T10:00:00.000Z",
    generation: "generation-a",
  });
  const second = prepareProfileReplacement({ ...initialProfile, bookmarks: ["notes/00-roadmap.md"] }, {
    reason: "reset",
    now: "2026-08-23T10:00:02.000Z",
    generation: "generation-b",
  });
  assert.equal(isProfileReplacementNewer(second, first), true);
  assert.equal(isProfileReplacementNewer(first, second), false);
  const merged = mergeProfileVersions(first, first, second, { now: "2026-08-23T10:00:03.000Z" }).profile;
  assert.deepEqual(merged.bookmarks, ["notes/00-roadmap.md"]);
  assert.equal(merged.syncMeta.generation, "generation-b");
});

test("concurrent mistake records union across tabs and edits beat stale copies", () => {
  const base = normalizeProfile(initialProfile);
  const mistakeRecord = (id, prompt, extra = {}) => ({
    id,
    prompt,
    expected: "expected reasoning",
    category: "misconception",
    correction: "",
    occurrences: 1,
    firstSeenAt: NOW,
    lastSeenAt: NOW,
    correctedAt: "",
    updatedAt: NOW,
    ...extra,
  });
  const tabA = normalizeProfile({ ...base, mistakes: [mistakeRecord("mistake-a", "A failed prompt")] });
  const tabB = normalizeProfile({ ...base, mistakes: [mistakeRecord("mistake-b", "B failed prompt")] });
  const firstCommit = mergeProfileVersions(base, tabA, base, { now: NOW, writerId: "tab-a" }).profile;
  const secondCommit = mergeProfileVersions(base, tabB, firstCommit, { now: NOW, writerId: "tab-b" }).profile;
  assert.deepEqual(new Set(secondCommit.mistakes.map((item) => item.id)), new Set(["mistake-a", "mistake-b"]), "unique mistakes from two tabs must union");

  // A newer correction on one tab must win over a stale unchanged copy.
  const corrected = normalizeProfile({
    ...secondCommit,
    mistakes: secondCommit.mistakes.map((item) => item.id === "mistake-a"
      ? { ...item, correction: "Corrected on tab A", updatedAt: "2026-09-02T00:00:00.000Z" }
      : item),
  });
  const thirdCommit = mergeProfileVersions(secondCommit, corrected, secondCommit, { now: NOW, writerId: "tab-a" }).profile;
  assert.equal(thirdCommit.mistakes.find((item) => item.id === "mistake-a").correction, "Corrected on tab A");
  assert.equal(thirdCommit.mistakes.length, 2);
});

test("Wave-7 collections, trash, activity, and revisions merge across tabs with deletion semantics", () => {
  const base = normalizeProfile(initialProfile);
  const tabA = normalizeProfile({
    ...base,
    collections: [{ id: "col-a", name: "Transformers", createdAt: NOW, updatedAt: NOW }],
    activity: [{ id: "act-a", at: NOW, kind: "upload", label: "Uploaded a.md", refId: "custom/a.md", updatedAt: NOW }],
    revisions: [{ id: "rev-a", documentId: "custom/a.md", text: "v1 text", label: "", savedAt: NOW, updatedAt: NOW }],
  });
  const tabB = normalizeProfile({
    ...base,
    collections: [{ id: "col-b", name: "Evaluation", createdAt: NOW, updatedAt: NOW }],
    trash: [{ id: "trash-b", documentId: "custom/b.md", title: "B", raw: "# b", tags: [], collectionId: "", deletedAt: NOW, updatedAt: NOW }],
  });
  const first = mergeProfileVersions(base, tabA, base, { now: NOW, writerId: "tab-a" }).profile;
  const second = mergeProfileVersions(base, tabB, first, { now: NOW, writerId: "tab-b" }).profile;
  assert.deepEqual(new Set(second.collections.map((item) => item.id)), new Set(["col-a", "col-b"]), "collections from two tabs must union");
  assert.equal(second.trash.length, 1);
  assert.equal(second.activity.length, 1);
  assert.equal(second.revisions.length, 1);

  // A rename with a newer updatedAt must beat the stale copy.
  const renamed = normalizeProfile({
    ...second,
    collections: second.collections.map((item) => item.id === "col-a"
      ? { ...item, name: "Attention & Transformers", updatedAt: "2026-09-02T00:00:00.000Z" }
      : item),
  });
  const third = mergeProfileVersions(second, renamed, second, { now: NOW, writerId: "tab-a" }).profile;
  assert.equal(third.collections.find((item) => item.id === "col-a").name, "Attention & Transformers");

  // Restoring from trash (deleting the entry) must not resurrect on merge.
  const restored = normalizeProfile({ ...third, trash: [] });
  const fourth = mergeProfileVersions(third, restored, third, { now: NOW, writerId: "tab-b" }).profile;
  assert.equal(fourth.trash.length, 0, "a restored/purged trash entry must stay deleted after a three-way merge");
});

test("cross-tab attempt replay under the merged FSRS scheduler is deterministic and convergent", () => {
  const createdAt = new Date("2026-08-20T10:00:00.000Z");
  const card = { ...createReviewItem({ front: "Q", back: "A" }, createdAt), id: "fsrs-card" };
  const base = normalizeProfile({
    ...initialProfile,
    reviewSettings: { ...initialProfile.reviewSettings, scheduler: "fsrs", requestRetention: 0.9 },
    reviewItems: [card],
  });

  // Tab A grades the card under FSRS; tab B never saw the attempt.
  const reviewedAt = new Date("2026-08-23T10:00:00.000Z");
  const graded = gradeReviewItem(card, "good", reviewedAt, 700, { scheduler: "fsrs", requestRetention: 0.9 });
  const tabA = normalizeProfile({
    ...base,
    reviewItems: [graded.item],
    reviewAttempts: [graded.attempt],
  });
  const tabB = normalizeProfile({ ...base });

  const forward = mergeProfileVersions(base, tabA, tabB, { now: NOW, writerId: "tab-a" }).profile;
  const reverse = mergeProfileVersions(base, tabB, tabA, { now: NOW, writerId: "tab-b" }).profile;
  const cardForward = forward.reviewItems.find((item) => item.id === "fsrs-card");
  const cardReverse = reverse.reviewItems.find((item) => item.id === "fsrs-card");

  assert.ok(cardForward.stability > 0, "the replayed card must carry FSRS stability");
  assert.equal(cardForward.fsrsState, graded.item.fsrsState, "replay must land in the same FSRS state as the original grade");
  assert.equal(cardForward.stability, graded.item.stability, "replay under the merged scheduler must reproduce the original stability exactly");
  assert.equal(cardForward.difficulty, graded.item.difficulty);
  assert.equal(cardForward.stability, cardReverse.stability, "A+B and B+A must converge on identical FSRS state");
  assert.equal(cardForward.difficulty, cardReverse.difficulty);
  assert.equal(cardForward.fsrsState, cardReverse.fsrsState);

  // Idempotence: merging the merged result again changes nothing.
  const again = mergeProfileVersions(forward, forward, forward, { now: NOW, writerId: "tab-a", advanceRevision: false }).profile;
  const cardAgain = again.reviewItems.find((item) => item.id === "fsrs-card");
  assert.equal(cardAgain.stability, cardForward.stability, "re-merging must be idempotent for FSRS state");
  assert.equal(cardAgain.fsrsState, cardForward.fsrsState);
});

// Invented study data: weeks of grades that both sides share, for merges in
// which nobody knows the version both were built on.
const DAY = 86_400_000;
const STUDY_START = Date.parse("2026-06-01T09:00:00.000Z");
const at = (days, milliseconds = 0) => new Date(STUDY_START + days * DAY + milliseconds).toISOString();
const studyProfile = (cards) => normalizeProfile({
  ...initialProfile,
  personalNotes: { n1: "one", n2: "two" },
  bookmarks: ["A", "B"],
  reviewItems: Array.from({ length: cards }, (_, index) => ({ ...reviewRecord(`c${index}`, `Question ${index}`), dueAt: at(0), createdAt: at(0), updatedAt: at(0) })),
});
const SCHEDULE = ["dueAt", "intervalDays", "ease", "repetitions", "reviewCount", "lapses", "stability", "difficulty", "fsrsState", "lastReviewedAt"];
const schedules = (profile) => Object.fromEntries(profile.reviewItems
  .map((card) => [card.id, Object.fromEntries(SCHEDULE.map((field) => [field, card[field]]))])
  .sort(([left], [right]) => left.localeCompare(right)));
const dayCounts = (profile) => Object.fromEntries(profile.reviewSessions
  .map((day) => [day.id, [day.newIntroduced, day.reviewCompleted, day.crunchCompleted]])
  .sort(([left], [right]) => left.localeCompare(right)));
const attemptIds = (profile) => profile.reviewAttempts.map((attempt) => attempt.id).sort();

// Thirty days of grades. A part of the old grades is gone, as after a change of
// scheduler or a trimmed history, and one card was moved by hand.
const sharedHistory = () => {
  let shared = studyProfile(20);
  let serial = 0;
  for (let day = 0; day < 30; day += 1) {
    for (let card = day % 4; card < 20; card += 4) {
      serial += 1;
      shared = gradeProfile(shared, `c${card}`, ["good", "good", "easy", "hard"][(day + card) % 4], at(day, card * 60_000), `a${serial}`);
    }
  }
  return normalizeProfile({
    ...shared,
    syncMeta: { ...shared.syncMeta, revision: 7, writerId: "tab-a" },
    reviewSettings: { ...shared.reviewSettings, scheduler: "fsrs", requestRetention: 0.95 },
    reviewAttempts: shared.reviewAttempts.filter((_, index) => index % 7 !== 3),
    reviewItems: shared.reviewItems.map((card) => card.id === "c11" ? { ...card, dueAt: at(200) } : card),
  });
};

test("without a known common version, two tabs merge to the dates and counts the true one gives, in either order", () => {
  const shared = sharedHistory();
  const tabA = normalizeProfile({
    ...gradeProfile(shared, "c3", "good", at(29, 3_600_000), "a-tab-a"),
    personalNotes: { ...shared.personalNotes, n3: "typed in tab A" },
    syncMeta: { ...shared.syncMeta, revision: 8, writerId: "tab-a" },
  });
  const tabB = normalizeProfile({
    ...gradeProfile(shared, "c7", "hard", at(29, 3_660_000), "a-tab-b"),
    personalNotes: { ...shared.personalNotes, n4: "typed in tab B" },
    syncMeta: { ...shared.syncMeta, revision: 8, writerId: "tab-b" },
  });
  const merge = (base, left, right) => mergeProfileVersions(base, left, right, { now: at(30), writerId: "merge" }).profile;
  const known = merge(shared, tabA, tabB);

  // What each tab showed its learner is what the merge keeps.
  const shown = { ...schedules(shared), c3: schedules(tabA).c3, c7: schedules(tabB).c7 };
  assert.deepEqual(schedules(known), shown, "a card graded in one tab only keeps the date that tab gave it");
  for (const [label, merged] of [["A then B", merge(undefined, tabA, tabB)], ["B then A", merge(undefined, tabB, tabA)]]) {
    assert.deepEqual(schedules(merged), shown, `${label}: every card keeps its date`);
    assert.deepEqual(dayCounts(merged), dayCounts(known), `${label}: every day keeps its counts`);
    assert.deepEqual(attemptIds(merged), attemptIds(known), `${label}: every grade is there once`);
    assert.deepEqual(merged.personalNotes, { n1: "one", n2: "two", n3: "typed in tab A", n4: "typed in tab B" }, label);
  }
});

test("merging a stored profile with an empty one, or with itself, moves no date and no count", () => {
  const stored = gradeProfile(sharedHistory(), "c7", "hard", at(29, 3_660_000), "a-last");
  for (const [label, other] of [["an empty profile", normalizeProfile(undefined)], ["itself", stored]]) {
    for (const [left, right] of [[other, stored], [stored, other]]) {
      const merged = mergeProfileVersions(undefined, left, right, { now: at(30), writerId: "merge" }).profile;
      assert.deepEqual(schedules(merged), schedules(stored), `${label}: dates`);
      assert.deepEqual(dayCounts(merged), dayCounts(stored), `${label}: counts`);
      assert.deepEqual(attemptIds(merged), attemptIds(stored), `${label}: grades`);
      assert.deepEqual(merged.personalNotes, stored.personalNotes, `${label}: notes`);
      assert.deepEqual(merged.bookmarks, stored.bookmarks, `${label}: bookmarks`);
    }
  }
});

test("the first sync of two devices with a shared history moves no date both agreed on", () => {
  let shared = studyProfile(12);
  let serial = 0;
  for (let day = 0; day < 24; day += 1) {
    if (day === 16) shared = normalizeProfile({ ...shared, reviewSettings: { ...shared.reviewSettings, scheduler: "fsrs" } });
    for (let card = day % 4; card < 12; card += 4) {
      serial += 1;
      shared = gradeProfile(shared, `c${card}`, ["good", "easy", "hard"][(day + card) % 3], at(day, card * 60_000), `a${serial}`);
    }
  }
  const laptop = gradeProfile(shared, "c1", "good", at(25), "a-laptop");
  const phone = gradeProfile(shared, "c2", "good", at(25, 60_000), "a-phone");
  const fold = (local, localId, peer, peerId) => foldPeerSnapshots({ baselineRecords: null, localRecords: { profile: local }, peers: [{ deviceId: peerId, records: { profile: peer } }], writerId: localId, now: at(26) }).profile;
  const expected = { ...schedules(shared), c1: schedules(laptop).c1, c2: schedules(phone).c2 };
  const onLaptop = fold(laptop, "laptop", phone, "phone");
  const onPhone = fold(phone, "phone", laptop, "laptop");
  assert.deepEqual(schedules(onLaptop), expected, "on the laptop");
  assert.deepEqual(schedules(onPhone), expected, "on the phone");
  assert.deepEqual(dayCounts(onLaptop), dayCounts(onPhone), "both devices count the same reviews");
  assert.deepEqual(attemptIds(onLaptop), [...attemptIds(shared), "a-laptop", "a-phone"].sort());
  const counted = Object.values(dayCounts(onLaptop)).flat().reduce((sum, count) => sum + count, 0);
  assert.equal(counted, onLaptop.reviewAttempts.length, "every grade is counted once");
});

test("two devices that each graded the same card before their first sync still agree on it", () => {
  let shared = studyProfile(2);
  shared = gradeProfile(shared, "c0", "good", at(0), "a1");
  shared = gradeProfile(shared, "c1", "easy", at(0, 60_000), "a2");
  const laptop = gradeProfile(shared, "c0", "good", at(2), "a-laptop");
  const phone = gradeProfile(shared, "c0", "again", at(2, 60_000), "a-phone");
  const merge = (left, right) => mergeProfileVersions(undefined, left, right, { now: at(3), writerId: "merge" }).profile;
  const forward = merge(laptop, phone);
  const reverse = merge(phone, laptop);
  assert.deepEqual(schedules(forward), schedules(reverse));
  assert.deepEqual(dayCounts(forward), dayCounts(reverse));
  assert.deepEqual(attemptIds(forward), ["a-laptop", "a-phone", "a1", "a2"]);
  assert.deepEqual(schedules(forward).c0, schedules(gradeProfile(laptop, "c0", "again", at(2, 60_000), "a-phone")).c0, "both grades count, in the order they were given");
  assert.deepEqual(schedules(forward).c1, schedules(shared).c1, "the other card stays where it was");
});

test("a card graded in one tab and reworded later in another keeps the time of the rewording, so an older rewording doesn't replace it", () => {
  const base = studyProfile(1);
  const reword = (profile, front, days) => normalizeProfile({ ...profile, reviewItems: profile.reviewItems.map((item) => ({ ...item, front, updatedAt: at(days) })) });
  const graded = gradeProfile(base, "c0", "good", at(1), "a1");
  const reworded = reword(base, "the later question", 3);
  const elsewhere = reword(base, "an older question", 2);
  const merge = (left, right) => mergeProfileVersions(base, left, right, { now: at(4), writerId: "merge" }).profile;
  for (const joined of [merge(graded, reworded), merge(reworded, graded)]) {
    assert.deepEqual(schedules(joined).c0, schedules(graded).c0);
    for (const last of [merge(joined, elsewhere), merge(elsewhere, joined)]) {
      assert.equal(last.reviewItems.find((item) => item.id === "c0").front, "the later question");
      assert.deepEqual(schedules(last).c0, schedules(graded).c0);
    }
  }
});
