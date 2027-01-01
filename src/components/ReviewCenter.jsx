import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { exportReviewCards } from "../lib/cardInterchange.js";
import { INTERVIEW_ANSWER_SECONDS, INTERVIEW_PREP_SECONDS, selectInterviewRound } from "../lib/interview.js";
import { checkLabAnswer, labMistakeDraft, normalizeLabBank } from "../lib/labs.js";
import { MISTAKE_CATEGORIES, mistakeAnalytics, mistakeHintsForCard, mistakesMarkdown } from "../lib/mistakes.js";
import { mistakeTutorRequest } from "../lib/tutorBridge.js";
import { UndoStrip, withUndoSlot } from "./UndoStrip.jsx";
import { useCommitOnHide } from "../hooks/useCommitOnHide.js";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  BookOpen,
  Brain,
  BrainCircuit,
  CalendarCheck,
  CalendarClock,
  CheckCircle2,
  Clock3,
  Download,
  Edit3,
  Eye,
  FilePlus2,
  Flame,
  Gauge,
  History,
  Lightbulb,
  MessageCircleQuestion,
  Pause,
  Play,
  RotateCcw,
  Search,
  TimerReset,
  Trash2,
  Undo2,
  Upload,
  X,
} from "lucide-react";
import { renderMarkdown } from "../lib/markdown";
import { renderUntrustedMarkdown } from "../lib/untrustedMarkdown.js";
import { AI_DRAFT_TAG, aiClippingIds, isAiAuthoredReviewItem } from "../lib/aiProvenance.js";
import { retentionWorkloadCurve } from "../lib/retentionPlanner.js";
import {
  buildReviewQueue,
  currentTimeZone,
  classifyReviewItem,
  formatInterval,
  hasClozeMarkup,
  renderClozePrompt,
  formatLatency,
  getTodayReviewUsage,
  isAvailableToday,
  isLearningStep,
  isNewReviewItem,
  learnAheadCards,
  localDayKey,
  previewReviewIntervals,
  REVIEW_CARD_TYPES,
  REVIEW_RATINGS,
  ratingButtonName,
  reviewAnalytics,
  reviewLimitUse,
  reviewStats,
  waitingStepsCopy,
} from "../lib/review";

const FOCUSABLE = "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])";

// A card the tutor wrote renders as untrusted text (issue #81): model HTML
// stays text, images do not load and links to the app stay text. Learner
// cards keep the Reader's renderer.
const cardHtml = (text, aiAuthored) => ({ __html: aiAuthored ? renderUntrustedMarkdown(text) : renderMarkdown(text) });
const REVIEW_DECK_PAGE_SIZE = 24;
const MISTAKE_PAGE_SIZE = 100;
// How many scheduled reviews a recall figure is computed from (issue #151), so a thin sample
// reads as thin: "0 scheduled reviews" stands beside "—".
const scheduledReviewsLabel = (count) => `${count} scheduled review${count === 1 ? "" : "s"}`;

export function ReviewCardDialog({ draft, onClose, onSave }) {
  const [front, setFront] = useState("");
  const [back, setBack] = useState("");
  const [tags, setTags] = useState("");
  const [type, setType] = useState("basic");
  const [preview, setPreview] = useState(false);
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!draft) return undefined;
    setFront(draft.front || "");
    setBack(draft.back || "");
    setTags((draft.tags || []).join(", "));
    setType(REVIEW_CARD_TYPES.some((entry) => entry.id === draft.type) ? draft.type : "basic");
    setPreview(false);
    const previous = document.activeElement;
    dialogRef.current?.querySelector("textarea")?.focus();
    const onKeyDown = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll(FOCUSABLE) || [])];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      // This cleanup runs during child unmount, before the host un-inerts the
      // background; focusing an inert opener is a silent no-op, so defer a
      // frame (BUG-003 focus-restoration defect).
      const target = previous;
      requestAnimationFrame(() => {
        if (target?.isConnected && !target.closest?.("[inert]")) target.focus?.();
        else if (target?.isConnected) requestAnimationFrame(() => { if (target.isConnected) target.focus?.(); });
      });
    };
  }, [draft]);

  if (!draft) return null;
  const aiAuthored = Boolean(draft.aiAuthored) || (draft.tags || []).includes(AI_DRAFT_TAG);
  const submit = (event) => {
    event.preventDefault();
    if (!front.trim() || !back.trim()) return;
    onSave({
      ...draft,
      aiAuthored,
      type,
      front: front.trim(),
      back: back.trim(),
      tags: [...new Set(tags.split(",").map((tag) => tag.trim()).filter(Boolean))],
    });
  };
  const editing = Boolean(draft.id);

  return (
    <div className="modal-layer review-dialog-layer">
      <button className="modal-scrim" onClick={onClose} aria-label="Close review card dialog" type="button" />
      <form ref={dialogRef} className="review-card-dialog" onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="review-card-dialog-title">
        <button className="icon-button review-dialog-close" onClick={onClose} aria-label="Close review card dialog" type="button"><X size={19} /></button>
        <div className="dialog-icon"><Brain size={22} /></div>
        <span className="eyebrow">Active recall</span>
        <h2 id="review-card-dialog-title">{editing ? "Edit review card" : "Create a review card"}</h2>
        <p>Use one precise retrieval task. Markdown, fenced code, and formulas are preserved and rendered safely.</p>
        <div className="review-dialog-toolbar">
          <label><span>Card type</span><select className="ui-select ui-select--block" value={type} onChange={(event) => setType(event.target.value)}>{REVIEW_CARD_TYPES.map((entry) => <option value={entry.id} key={entry.id}>{entry.label}</option>)}</select></label>{type === "cloze" && <small className="cloze-hint">Wrap the hidden text in {"{{double braces}}"} — it shows as a blank until you reveal the answer.</small>}
          <button className={preview ? "button secondary active" : "button ghost"} onClick={() => setPreview((value) => !value)} aria-pressed={preview} type="button"><Eye size={16} /> {preview ? "Edit fields" : "Preview"}</button>
        </div>
        {preview ? (
          <div className="review-markdown-preview" aria-label="Review card Markdown preview">
            <span>Prompt</span><div className="review-markdown" dangerouslySetInnerHTML={cardHtml(front || "*No prompt yet*", aiAuthored)} />
            <span>Answer</span><div className="review-markdown" dangerouslySetInnerHTML={cardHtml(back || "*No answer yet*", aiAuthored)} />
          </div>
        ) : (
          <>
            <label><span>Prompt</span><textarea value={front} maxLength={10_000} onChange={(event) => setFront(event.target.value)} placeholder="What should you be able to explain without looking?" required /></label>
            <label><span>Answer</span><textarea value={back} maxLength={20_000} onChange={(event) => setBack(event.target.value)} placeholder="Write the minimum complete answer…" required /></label>
          </>
        )}
        <label><span>Tags <small>optional, comma separated</small></span><input className="text-input" value={tags} maxLength={500} onChange={(event) => setTags(event.target.value)} placeholder="transformers, interview, fundamentals" /></label>
        {draft.sourceTitle && <p className="review-source-note"><BookOpen size={15} /> Linked to {draft.sourceTitle}</p>}
        {aiAuthored && <p className="review-source-note review-ai-note"><BrainCircuit size={15} /> AI draft: HTML shows as text, images as links, and the ai-draft tag stays.</p>}
        <div className="modal-actions"><button className="button ghost" onClick={onClose} type="button">Cancel</button><button className="button primary" disabled={!front.trim() || !back.trim()} type="submit">{editing ? "Save changes" : "Add to review"}</button></div>
      </form>
    </div>
  );
}

/** Manual mistake capture (LEARN-005): log an error you caught yourself. */
export function MistakeDialog({ open, onClose, onLog, onModalChange }) {
  const [prompt, setPrompt] = useState("");
  const [expected, setExpected] = useState("");
  const [response, setResponse] = useState("");
  const [category, setCategory] = useState("misconception");
  const [hints, setHints] = useState("");
  const [tags, setTags] = useState("");
  const dialogRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // The shell goes inert through the App's modal flag (REV-8), so an App
  // dialog opened or closed over this one never re-exposes the background,
  // and closing this one restores each region to the state the App renders.
  // A layout effect sets the flag before the dialog is painted.
  useLayoutEffect(() => {
    if (!open || !onModalChange) return undefined;
    onModalChange(true);
    return () => onModalChange(false);
  }, [onModalChange, open]);

  useEffect(() => {
    if (!open) return undefined;
    setPrompt("");
    setExpected("");
    setResponse("");
    setCategory("misconception");
    setHints("");
    setTags("");
    const previous = document.activeElement;
    dialogRef.current?.querySelector("textarea")?.focus();
    const onKeyDown = (event) => {
      // A dialog stacked over this one (the ? shortcut sheet) owns the keys:
      // Tab must not pull focus back here and Escape must not discard the draft.
      const active = document.activeElement;
      if (active && !dialogRef.current?.contains(active) && active.closest('[aria-modal="true"]')) return;
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll(FOCUSABLE) || [])];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      const target = previous;
      requestAnimationFrame(() => {
        if (target?.isConnected && !target.closest?.("[inert]")) target.focus?.();
        else if (target?.isConnected) requestAnimationFrame(() => { if (target.isConnected) target.focus?.(); });
      });
    };
  }, [open]);

  if (!open) return null;
  const submit = (event) => {
    event.preventDefault();
    if (!prompt.trim() || !expected.trim()) return;
    onLog({
      prompt: prompt.trim(),
      expected: expected.trim(),
      response: response.trim(),
      category,
      hints: hints.split(",").map((hint) => hint.trim()).filter(Boolean),
      tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
    });
  };

  // Portaled out of the route view (#main-content), which goes inert behind it.
  return createPortal(
    <div className="modal-layer review-dialog-layer">
      <button className="modal-scrim" onClick={onClose} aria-label="Close mistake dialog" type="button" />
      <form ref={dialogRef} className="review-card-dialog mistake-dialog" onSubmit={submit} role="dialog" aria-modal="true" aria-labelledby="mistake-dialog-title">
        <button className="icon-button review-dialog-close" onClick={onClose} aria-label="Close mistake dialog" type="button"><X size={19} /></button>
        <div className="dialog-icon"><Flame size={22} /></div>
        <span className="eyebrow">Learn from failure</span>
        <h2 id="mistake-dialog-title">Log a mistake</h2>
        <p>Capture an error you caught outside review — a wrong answer, a shaky derivation, a bug. Repeats of the same prompt merge into one entry.</p>
        <label><span>What went wrong <small>the prompt or task you missed</small></span><textarea value={prompt} maxLength={2_000} onChange={(event) => setPrompt(event.target.value)} placeholder="e.g. Derive the gradient of the softmax cross-entropy loss" required /></label>
        <label><span>Expected reasoning or answer</span><textarea value={expected} maxLength={4_000} onChange={(event) => setExpected(event.target.value)} placeholder="What the correct answer or reasoning looks like…" required /></label>
        <label><span>Your answer <small>optional</small></span><textarea value={response} maxLength={4_000} onChange={(event) => setResponse(event.target.value)} placeholder="What you actually said or did…" /></label>
        <div className="review-dialog-toolbar">
          <label><span>Category</span><select className="ui-select ui-select--block" value={category} onChange={(event) => setCategory(event.target.value)}>{MISTAKE_CATEGORIES.map((entry) => <option value={entry.id} key={entry.id}>{entry.label}</option>)}</select></label>
        </div>
        <label><span>Hints <small>optional, comma separated</small></span><input className="text-input" value={hints} maxLength={600} onChange={(event) => setHints(event.target.value)} placeholder="chain rule first, watch the indices" /></label>
        <label><span>Tags <small>optional, comma separated</small></span><input className="text-input" value={tags} maxLength={500} onChange={(event) => setTags(event.target.value)} placeholder="softmax, derivations" /></label>
        <div className="modal-actions"><button className="button ghost" onClick={onClose} type="button">Cancel</button><button className="button primary" disabled={!prompt.trim() || !expected.trim()} type="submit">Log mistake</button></div>
      </form>
    </div>,
    document.body,
  );
}


/**
 * The correction field keeps keystrokes local and commits on blur: writing
 * through the profile on every keypress re-renders the whole center and can
 * drop characters typed between commits.
 */
function MistakeCorrectionField({ mistake, onEditMistake }) {
  const [value, setValue] = useState(mistake.correction);
  const focusedRef = useRef(false);
  const commitRef = useRef(null);
  commitRef.current = () => {
    if (value !== mistake.correction) onEditMistake?.(mistake.id, { correction: value });
  };
  useCommitOnHide(commitRef);
  useEffect(() => {
    if (!focusedRef.current) setValue(mistake.correction);
  }, [mistake.correction]);
  return (
    <textarea
      value={value}
      maxLength={4_000}
      placeholder="Write the correction in your own words — why was the expected answer right?"
      aria-label={`Correction for mistake: ${mistake.prompt.slice(0, 60)}`}
      onFocus={() => { focusedRef.current = true; }}
      onChange={(event) => setValue(event.target.value)}
      onBlur={(event) => {
        focusedRef.current = false;
        if (event.target.value !== mistake.correction) onEditMistake?.(mistake.id, { correction: event.target.value });
      }}
    />
  );
}

/**
 * Worksheet lab bench (LAB-001/002 slice): inline dataset, deterministic
 * self-checks, reveal, and honest self-assessment — misses feed the mistake
 * notebook. No code execution happens in the app; the learner works in their
 * own editor/terminal and checks results here.
 */
function LabBench({ lab, onClose, onLogMistake, onOpenSource }) {
  const [taskIndex, setTaskIndex] = useState(0);
  const [response, setResponse] = useState("");
  const [outcome, setOutcome] = useState(null);
  const [results, setResults] = useState([]);
  const task = lab.tasks[taskIndex];
  const finished = taskIndex >= lab.tasks.length;

  const check = () => {
    const correct = checkLabAnswer(task.selfCheck.expected, response);
    setOutcome(correct ? "correct" : "incorrect");
    if (!correct) onLogMistake?.(labMistakeDraft(lab, task, response));
    setResults((current) => [...current, correct]);
  };
  const advance = () => {
    setResponse("");
    setOutcome(null);
    setTaskIndex((current) => current + 1);
  };

  return (
    <div className="page review-session-page lab-bench">
      <h1 className="visually-hidden">Lab: {lab.title}</h1>
      <header className="review-session-header">
        <button className="button ghost" onClick={onClose} type="button"><ArrowLeft size={17} /> {finished ? "Done" : "Exit lab"}</button>
        <div><strong>{Math.min(taskIndex + 1, lab.tasks.length)}/{lab.tasks.length}</strong><span>task</span></div>
        <span className="lab-minutes"><Clock3 size={15} /> ~{lab.estimatedMinutes} min</span>
      </header>
      <div className="review-stage lab-stage">
        {!finished && (
          <article className="review-flashcard revealed lab-card">
            <span className="eyebrow">{lab.kind} lab · work in your own editor, check here</span>
            <div className="review-markdown lab-prompt" dangerouslySetInnerHTML={{ __html: renderMarkdown(taskIndex === 0 ? `${lab.prompt}\n\n\`\`\`\n${lab.dataset}\n\`\`\`` : lab.prompt) }} />
            <div className="lab-task">
              <strong>{task.instruction}</strong>
              <label><span>{task.selfCheck.question}</span><input className="text-input" value={response} onChange={(event) => setResponse(event.target.value)} disabled={outcome !== null} autoComplete="off" aria-label="Your computed answer" /></label>
              {outcome === null && <button className="button primary" onClick={check} disabled={!response.trim()} type="button">Check answer</button>}
              {outcome === "correct" && <p className="lab-outcome is-correct"><CheckCircle2 size={16} /> Correct. {task.selfCheck.explanation}</p>}
              {outcome === "incorrect" && <p className="lab-outcome is-incorrect"><Flame size={16} /> Expected <strong>{task.selfCheck.expected}</strong>. {task.selfCheck.explanation} Logged to your mistake notebook.</p>}
              {outcome !== null && <button className="button secondary" onClick={advance} type="button">{taskIndex + 1 < lab.tasks.length ? "Next task" : "Finish lab"}</button>}
            </div>
          </article>
        )}
        {finished && (
          <article className="review-flashcard revealed lab-card">
            <span className="eyebrow">Lab complete · {results.filter(Boolean).length}/{results.length} checks passed</span>
            <div className="review-markdown" dangerouslySetInnerHTML={{ __html: renderMarkdown(`**Worked solution**\n\n${lab.solution}${lab.complexityNote ? `\n\n*${lab.complexityNote}*` : ""}`) }} />
            <div className="review-session-actions">
              {lab.documentId && onOpenSource && <button className="button ghost" onClick={() => onOpenSource(lab.documentId)} type="button"><BookOpen size={16} /> Open the source lecture</button>}
              <button className="button primary" onClick={onClose} type="button">Back to review center</button>
            </div>
          </article>
        )}
      </div>
    </div>
  );
}

/**
 * Timed interview round (INTERVIEW-002 slice): prep/answer countdowns over a
 * bounded weak-first selection. Practice-only — the scheduler is untouched —
 * and a miss logs an interview-category mistake.
 */
function InterviewRound({ cards, isAiCard, onClose, onLogMistake }) {
  const [index, setIndex] = useState(0);
  const [phase, setPhase] = useState("prep");
  const [secondsLeft, setSecondsLeft] = useState(INTERVIEW_PREP_SECONDS);
  const [results, setResults] = useState([]);
  const card = cards[index];

  useEffect(() => {
    if (phase !== "prep" && phase !== "answer") return undefined;
    // The updater stays pure (StrictMode double-invokes it); expiry
    // transitions happen in the effect below, atomically with the reset.
    const timer = window.setInterval(() => setSecondsLeft((current) => Math.max(0, current - 1)), 1_000);
    return () => window.clearInterval(timer);
  }, [phase, index]);

  useEffect(() => {
    if (secondsLeft > 0) return;
    if (phase === "prep") {
      setPhase("answer");
      setSecondsLeft(card?.answerSeconds || INTERVIEW_ANSWER_SECONDS);
    } else if (phase === "answer") {
      setPhase("revealed");
    }
  }, [secondsLeft, phase]);

  if (!card && phase !== "summary") return null;

  const grade = (hit) => {
    if (!hit) {
      onLogMistake?.({
        prompt: card.front,
        expected: card.back,
        category: card.mistakeCategory || "interview",
        reviewItemId: card.id,
        documentId: card.documentId || "",
        tags: [...new Set([...(card.tags || []), "interview"])],
      });
    }
    setResults((previous) => [...previous, { id: card.id, hit }]);
    if (index + 1 < cards.length) {
      setIndex(index + 1);
      setPhase("prep");
      setSecondsLeft(INTERVIEW_PREP_SECONDS);
    } else {
      setPhase("summary");
    }
  };

  if (phase === "summary") {
    const hits = results.filter((result) => result.hit).length;
    const misses = results.length - hits;
    return (
      <div className="page review-session-page interview-round">
        <h1 className="visually-hidden">Interview round summary</h1>
        <header className="review-session-header"><button className="button ghost" onClick={onClose} type="button"><ArrowLeft size={17} /> Done</button><div><strong>{hits}/{results.length}</strong><span>answered well</span></div><span /></header>
        <div className="review-stage">
          <article className="review-flashcard revealed interview-summary">
            <span className="eyebrow">Round complete</span>
            <h3>{misses === 0 ? "Clean round — raise the difficulty next time." : `${misses} miss${misses === 1 ? "" : "es"} logged to your mistake notebook.`}</h3>
            <p className="microcopy">Interview rounds are timed practice and never change your review schedule; corrective work lives in the mistake notebook.</p>
            <button className="button primary" onClick={onClose} type="button">Back to review center</button>
          </article>
        </div>
      </div>
    );
  }

  return (
    <div className="page review-session-page interview-round">
      <h1 className="visually-hidden">Timed interview round</h1>
      <header className="review-session-header">
        <button className="button ghost" onClick={onClose} type="button"><ArrowLeft size={17} /> End round</button>
        <div><strong>{index + 1}/{cards.length}</strong><span>question</span></div>
        <div className={`interview-timer${phase === "answer" && secondsLeft <= 15 ? " is-low" : ""}`} role="timer" aria-label={`${phase === "prep" ? "Preparation" : "Answer"} time remaining`}><Clock3 size={16} /> {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")}</div>
      </header>
      <div className="review-stage" aria-live="polite">
        <article className={phase === "revealed" ? "review-flashcard revealed" : "review-flashcard"}>
          <span className="eyebrow">{phase === "prep" ? "Structure your answer out loud" : phase === "answer" ? "Answer as if the interviewer is listening" : "Compare against the expected answer"}</span>
          <div className="review-markdown review-question" dangerouslySetInnerHTML={cardHtml(card.front, isAiCard(card))} />
          {phase === "revealed" && <div className="review-answer review-markdown" dangerouslySetInnerHTML={cardHtml(card.back, isAiCard(card))} />}
        </article>
        <div className="review-session-actions">
          {phase === "prep" && <button className="button primary large" onClick={() => { setPhase("answer"); setSecondsLeft(card?.answerSeconds || INTERVIEW_ANSWER_SECONDS); }} type="button">Start answering</button>}
          {phase === "answer" && <button className="button primary large" onClick={() => setPhase("revealed")} type="button"><Eye size={18} /> Show expected answer</button>}
          {phase === "revealed" && <div className="interview-grades"><button className="button secondary" onClick={() => grade(false)} type="button"><Flame size={16} /> Missed it — log the mistake</button><button className="button primary" onClick={() => grade(true)} type="button"><CheckCircle2 size={16} /> Answered well</button></div>}
        </div>
      </div>
    </div>
  );
}

export default function ReviewCenter({
  profile,
  documents,
  onCreate,
  onEdit,
  onGrade,
  onUndo,
  onBury,
  onOpenSource,
  onToggleSuspend,
  onToggleArchive,
  onDelete,
  onSettingsChange,
  onCalibrate,
  mistakes = [],
  onEditMistake,
  onDeleteMistake,
  onRestoreMistake,
  onScheduleCorrective,
  onLogMistake,
  onImportCards,
  onModalChange,
  onAskTutor,
  onOpenLecture,
}) {
  const [session, setSession] = useState(false);
  const [mistakeFilter, setMistakeFilter] = useState("all");
  const [mistakeDialogOpen, setMistakeDialogOpen] = useState(false);
  const [interviewCards, setInterviewCards] = useState(null);
  const [trackChoice, setTrackChoice] = useState("mle");
  const [roundTypeChoice, setRoundTypeChoice] = useState("");
  const [activeLab, setActiveLab] = useState(null);
  const [showCorrectedMistakes, setShowCorrectedMistakes] = useState(false);
  const [mistakeLimit, setMistakeLimit] = useState(MISTAKE_PAGE_SIZE);
  useEffect(() => setMistakeLimit(MISTAKE_PAGE_SIZE), [mistakeFilter, showCorrectedMistakes]);
  const [removedMistake, setRemovedMistake] = useState(null);
  const mistakeSectionRef = useRef(null);
  const [revealed, setRevealed] = useState(false);
  // How many of the current card's hints are shown (issue #153); reset wherever `revealed` is.
  const [hintsShown, setHintsShown] = useState(0);
  const [currentId, setCurrentId] = useState("");
  const [confidence, setConfidence] = useState(3);
  const [crunch, setCrunch] = useState(false);
  const [sessionSeen, setSessionSeen] = useState([]);
  // Extra practice asks a card failed once more, after the rest of the session (issue #149):
  // the cards failed so far, in fail order, and the ones already asked the second time.
  const [crunchFailedIds, setCrunchFailedIds] = useState([]);
  const [crunchRetriedIds, setCrunchRetriedIds] = useState([]);
  const [deckQuery, setDeckQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [deckPage, setDeckPage] = useState(1);
  const [clock, setClock] = useState(() => new Date());
  const [sessionDone, setSessionDone] = useState(0);
  const [announcement, setAnnouncement] = useState("");
  // Learning steps the learner asked to see before they are due (Retry now, issue #149).
  const [learnAheadIds, setLearnAheadIds] = useState([]);
  // A grade's outcome, announced once the grade has landed (the queue effect).
  const pendingOutcomeRef = useRef("");
  const startedAt = useRef(Date.now());
  const promptRef = useRef(null);
  const answerRef = useRef(null);
  const showAnswerRef = useRef(null);
  const retryHeadingRef = useRef(null);
  const startButtonRef = useRef(null);
  const titleRef = useRef(null);
  const startRef = useRef(null);
  const deckHeadingRef = useRef(null);
  const wasInSessionRef = useRef(false);
  const deckSectionRef = useRef(null);
  const importInputRef = useRef(null);
  const timeZone = useMemo(() => currentTimeZone(), []);

  useEffect(() => {
    const refresh = () => setClock(new Date());
    const timer = setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  useEffect(() => {
    setClock(new Date());
  }, [profile.reviewAttempts.length, profile.reviewItems.length]);

  // A newly created card can be milliseconds newer than the last interval
  // tick. Use a render-time monotonic floor so it is immediately eligible
  // instead of briefly showing an empty queue before the effect runs.
  const queueNow = new Date(Math.max(clock.getTime(), Date.now()));
  // Steps shown early belong to the daily session only: the hero, like Home and
  // the badges, counts what is due now.
  const baseQueue = useMemo(() => buildReviewQueue(
    profile.reviewItems,
    profile.reviewSettings,
    queueNow,
    profile.reviewSessions,
    { timeZone, crunch, crunchLimit: 20, ...(session && !crunch ? { learnAheadIds } : {}) },
  ), [crunch, learnAheadIds, profile.reviewItems, profile.reviewSessions, profile.reviewSettings, queueNow.getTime(), session, timeZone]);
  // Learning steps due within 20 minutes, earliest first: in a daily session, the
  // cards a failed card waits on instead of the session ending (issue #149).
  const aheadCards = useMemo(() => (session && !crunch ? learnAheadCards(profile.reviewItems, queueNow, { timeZone }) : []), [crunch, profile.reviewItems, queueNow.getTime(), session, timeZone]);
  const exportMistakes = () => {
    const blob = new Blob([mistakesMarkdown(mistakes)], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `lumen-mistakes-${new Date().toISOString().slice(0, 10)}.md`;
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      link.remove();
    }, 2_000);
  };

  const exportDeck = () => {
    const envelope = exportReviewCards(profile.reviewItems);
    const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `lumen-review-cards-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(link);
    link.click();
    setTimeout(() => {
      URL.revokeObjectURL(url);
      link.remove();
    }, 2_000);
  };
  const interviewPool = useMemo(() => selectInterviewRound(profile.reviewItems), [profile.reviewItems]);
  const aiClippingIdSet = useMemo(() => aiClippingIds(profile.clippings), [profile.clippings]);
  const isAiCard = useCallback((item) => isAiAuthoredReviewItem(item, aiClippingIdSet), [aiClippingIdSet]);
  // The authored banks are sizeable JSON: load them lazily so they never
  // weigh on the startup bundle (the app audit gates entry size). The track
  // helpers load with their bank; the AI tutor loads them the same way, so
  // they stay out of the offline shell.
  const [trackBankRaw, setTrackBankRaw] = useState(null);
  const [trackLib, setTrackLib] = useState(null);
  const [labBankRaw, setLabBankRaw] = useState(null);
  useEffect(() => {
    let active = true;
    Promise.all([
      import("../data/interviewTracks.v1.json"),
      import("../lib/interviewTracks.js"),
      import("../data/labs.v1.json"),
    ]).then(([tracks, lib, labs]) => {
      if (!active) return;
      setTrackBankRaw(tracks.default);
      setTrackLib(lib);
      setLabBankRaw(labs.default);
    }).catch(() => { /* strips simply stay hidden if the banks fail to load */ });
    return () => { active = false; };
  }, []);
  const trackBank = useMemo(() => (trackLib ? trackLib.normalizeTrackBank(trackBankRaw) : { tracks: [], questions: [] }), [trackBankRaw, trackLib]);
  const labBank = useMemo(() => normalizeLabBank(labBankRaw), [labBankRaw]);
  // Extra practice: the cards failed and not yet asked again, in fail order, as the profile
  // now has them; one buried, paused or archived since is left out.
  const crunchRetryCards = useMemo(() => {
    if (!session || !crunch) return [];
    const todayKey = localDayKey(queueNow, timeZone);
    return crunchFailedIds
      .filter((id) => !crunchRetriedIds.includes(id))
      .map((id) => profile.reviewItems.find((item) => item.id === id))
      .filter((item) => item && isAvailableToday(item, todayKey));
  }, [crunch, crunchFailedIds, crunchRetriedIds, profile.reviewItems, queueNow.getTime(), session, timeZone]);
  // Extra practice asks the cards not yet seen first, then those to ask again. A card waiting to
  // be asked again is always seen, so no card is in both parts; keeping the first occurrence of
  // each id is a guard.
  const queue = session && crunch
    ? [...baseQueue.filter((item) => !sessionSeen.includes(item.id)), ...crunchRetryCards].filter((item, index, all) => all.findIndex((other) => other.id === item.id) === index)
    : baseQueue;
  const queueSignature = queue.map((item) => `${String(item.id).length}:${item.id}`).join("");
  // With the queue empty and a step a few minutes out, the session offers to retry it.
  const retryCards = aheadCards.filter((item) => !queue.some((entry) => entry.id === item.id));
  const retrySignature = retryCards.map((item) => `${String(item.id).length}:${item.id}`).join("");
  const retrying = session && !crunch && !queue.length && retryCards.length > 0;
  const stats = useMemo(() => reviewStats(profile.reviewItems, queueNow, timeZone), [profile.reviewItems, queueNow.getTime(), timeZone]);
  const analytics = useMemo(() => reviewAnalytics(profile.reviewAttempts, profile.reviewItems, queueNow, timeZone), [profile.reviewAttempts, profile.reviewItems, queueNow.getTime(), timeZone]);
  const usage = useMemo(() => getTodayReviewUsage(profile.reviewSessions, queueNow, timeZone), [profile.reviewSessions, queueNow.getTime(), timeZone]);
  const documentMap = useMemo(() => new Map(documents.map((document) => [document.id, document])), [documents]);
  const current = queue.find((item) => item.id === currentId) || queue[0];
  // The learner's own hints for this card, while the mistake linked to it is open.
  const cardHints = session && current ? mistakeHintsForCard(mistakes, current.id) : [];
  const lastAttempt = profile.reviewAttempts.at(-1);
  const normalizedDeckQuery = deckQuery.trim().toLocaleLowerCase();
  const deckItems = useMemo(() => profile.reviewItems.filter((item) => (
    item.archived === showArchived
    && (!normalizedDeckQuery || [item.front, item.back, item.type, ...(item.tags || [])].some((value) => String(value).toLocaleLowerCase().includes(normalizedDeckQuery)))
  )), [normalizedDeckQuery, profile.reviewItems, showArchived]);
  const deckPageCount = Math.max(1, Math.ceil(deckItems.length / REVIEW_DECK_PAGE_SIZE));
  const visibleDeckPage = Math.min(deckPage, deckPageCount);
  const deckPageStart = (visibleDeckPage - 1) * REVIEW_DECK_PAGE_SIZE;
  const visibleDeckItems = deckItems.slice(deckPageStart, deckPageStart + REVIEW_DECK_PAGE_SIZE);

  useEffect(() => {
    setDeckPage(1);
  }, [deckQuery, showArchived]);

  useEffect(() => {
    setDeckPage((page) => Math.min(page, deckPageCount));
  }, [deckPageCount]);

  const changeDeckPage = (page) => {
    setDeckPage(Math.max(1, Math.min(deckPageCount, page)));
    requestAnimationFrame(() => deckSectionRef.current?.scrollIntoView({ block: "start", behavior: "auto" }));
  };

  useEffect(() => {
    if (!session) return;
    setCurrentId((existing) => queue.some((item) => item.id === existing) ? existing : (queue[0]?.id || ""));
    // A grade is announced from the queue it leaves behind, once it has landed: a
    // count taken before the grade misses a step that comes back or a card the
    // limit holds. The outcome is read and cleared here only, so a repeated run of
    // this effect cannot announce it twice.
    const outcome = pendingOutcomeRef.current;
    if (outcome) {
      pendingOutcomeRef.current = "";
      const cards = (count) => `${count} card${count === 1 ? "" : "s"}`;
      setAnnouncement(`${outcome} ${queue.length ? `${cards(queue.length)} left.` : retrying ? `${waitingStepsCopy(retryCards, profile.reviewAttempts).count}.` : "Session complete."}`);
    }
    if (!queue.length && !retryCards.length) endSession();
  // Queue arrays can be recomputed when the wall clock advances even when
  // membership is unchanged, so this transition is keyed to IDs. The reveal
  // resets with the card shown (below), so a card joining the queue never
  // hides an answer the learner has already revealed. Failing the last card of
  // Extra practice leaves the same card queued, so a grade also keys it through
  // the lists of failed and asked-again cards, or its outcome would go unheard.
  }, [queueSignature, retrySignature, session, crunchFailedIds, crunchRetriedIds]);

  const grade = useCallback((rating) => {
    if (!current) return;
    const { scheduler, requestRetention, fsrsWeights } = profile.reviewSettings;
    const interval = previewReviewIntervals(current, { scheduler, requestRetention, weights: fsrsWeights, now: new Date() })[rating];
    const label = REVIEW_RATINGS.find((entry) => entry.id === rating)?.label || rating;
    // Graded outcomes have no toast, so this polite status line is the only
    // announcement; focus then moves to the next prompt. The queue effect
    // completes it once the grade lands. Clearing it now lets the same outcome
    // twice in a row be announced twice.
    pendingOutcomeRef.current = `Rated ${label}: next review in ${formatInterval(interval)}.`;
    setAnnouncement("");
    onGrade(current.id, rating, Date.now() - startedAt.current, { confidence, crunch, timeZone });
    if (crunch) {
      setSessionSeen((seen) => [...seen, current.id]);
      // A card's first Again queues it once more after the rest; its second grade, whatever
      // it is, ends that.
      if (crunchFailedIds.includes(current.id)) setCrunchRetriedIds((ids) => (ids.includes(current.id) ? ids : [...ids, current.id]));
      else if (rating === "again") setCrunchFailedIds((ids) => [...ids, current.id]);
    }
    // A graded card leaves the steps shown early, so failing it again offers it again.
    setLearnAheadIds((ids) => (ids.includes(current.id) ? ids.filter((id) => id !== current.id) : ids));
    setSessionDone((done) => done + 1);
    setRevealed(false);
    setHintsShown(0);
    setCurrentId("");
    setConfidence(3);
    startedAt.current = Date.now();
  }, [confidence, crunch, crunchFailedIds, current, onGrade, profile.reviewSettings, timeZone]);

  const bury = useCallback(() => {
    if (!current) return;
    onBury(current.id, timeZone);
    setSessionSeen((seen) => [...seen, current.id]);
    setSessionDone((done) => done + 1);
    setHintsShown(0);
    setCurrentId("");
  }, [current, onBury, timeZone]);

  const undo = useCallback(() => {
    if (!lastAttempt) return;
    onUndo();
    // Undoing a second grade asks the card again, still after the rest of the session: its first
    // Again stands, so it stays seen. Undoing any other grade makes the card unseen, and undoing
    // a first Again also takes back the queueing it caused.
    if (crunchRetriedIds.includes(lastAttempt.reviewItemId)) {
      setCrunchRetriedIds((ids) => ids.filter((id) => id !== lastAttempt.reviewItemId));
    } else {
      setSessionSeen((seen) => seen.filter((id) => id !== lastAttempt.reviewItemId));
      setCrunchFailedIds((ids) => (ids.includes(lastAttempt.reviewItemId) ? ids.filter((id) => id !== lastAttempt.reviewItemId) : ids));
    }
    setSessionDone((done) => Math.max(0, done - 1));
    setCurrentId(lastAttempt.reviewItemId);
    // The card brought back can be the one already on screen, which the per-card reset below
    // never sees: hide its answer again and start its confidence and timer over.
    setRevealed(false);
    setHintsShown(0);
    setConfidence(3);
    startedAt.current = Date.now();
    // A step that was shown early comes back not yet due: admit it again so it
    // returns as the current card. A due card or a longer interval admits nothing.
    setLearnAheadIds((ids) => (ids.includes(lastAttempt.reviewItemId) ? ids : [...ids, lastAttempt.reviewItemId]));
    // The undone grade is not announced, and grading the card again is.
    pendingOutcomeRef.current = "";
    setAnnouncement("");
  }, [crunchRetriedIds, lastAttempt, onUndo]);

  // The card on screen; empty outside a session and on the retry panel.
  const sessionCardId = session ? current?.id || "" : "";
  // Each card shown starts hidden, at the default confidence, with its own answer
  // timer. Keyed to the card itself, not the queue: a step that rejoins the queue
  // while an answer is revealed leaves that answer, its focus and its timer alone.
  useEffect(() => {
    setRevealed(false);
    setHintsShown(0);
    setConfidence(3);
    startedAt.current = Date.now();
  }, [sessionCardId]);

  useEffect(() => {
    if (!session) return undefined;
    const onKeyDown = (event) => {
      const typing = event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target?.closest?.("select");
      if (typing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase() === "z") { event.preventDefault(); undo(); return; }
      // The retry panel shows no card: Space, the digits and B do nothing there,
      // and its buttons take Enter and Space themselves.
      if (!sessionCardId) return;
      if (event.code === "Space" && !revealed) { event.preventDefault(); setRevealed(true); return; }
      if (revealed) {
        const rating = REVIEW_RATINGS.find((entry) => entry.key === event.key);
        if (rating) { event.preventDefault(); grade(rating.id); return; }
      }
      if (event.key.toLocaleLowerCase() === "b") { event.preventDefault(); bury(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [bury, grade, revealed, session, sessionCardId, undo]);

  // Crunch mode ends with its session: left on, it kept the hero showing the
  // weak-card practice pool instead of today's queue (REV-5).
  const endSession = () => {
    setSession(false);
    setCrunch(false);
    setLearnAheadIds([]);
    pendingOutcomeRef.current = "";
  };

  const startSession = (useCrunch = false) => {
    setCrunch(useCrunch);
    setSessionSeen([]);
    setCrunchFailedIds([]);
    setCrunchRetriedIds([]);
    setSessionDone(0);
    setAnnouncement("");
    setLearnAheadIds([]);
    pendingOutcomeRef.current = "";
    setSession(true);
    setCurrentId("");
  };

  // One more hint per press (issue #153). The status line speaks the hint itself: focus stays on the
  // button, so nothing else would read it. The last hint takes the button away and hands its focus on.
  const showHint = () => {
    const shown = hintsShown + 1;
    setHintsShown(shown);
    setAnnouncement(`Hint ${shown} of ${cardHints.length}: ${cardHints[shown - 1]}`);
    if (shown === cardHints.length) showAnswerRef.current?.focus();
  };

  // Retry now shows the waiting steps before they are due, earliest first.
  const retryNow = () => {
    setLearnAheadIds(retryCards.map((item) => item.id));
    setAnnouncement(`Retrying ${retryCards.length} card${retryCards.length === 1 ? "" : "s"}.`);
  };

  // Focus follows the session (REV-7): each new card focuses its prompt, a
  // reveal focuses the answer, and leaving the session returns to Start.
  useEffect(() => {
    if (!sessionCardId) return;
    if (!revealed) {
      if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "auto" });
      promptRef.current?.focus({ preventScroll: true });
      return;
    }
    const answer = answerRef.current;
    if (!answer) return;
    answer.focus({ preventScroll: true });
    // Scroll only when the answer starts under the (possibly sticky) grading
    // panel, so the prompt stays in view whenever both fit.
    const top = answer.getBoundingClientRect().top;
    const panelTop = document.querySelector(".review-rating-panel")?.getBoundingClientRect().top ?? window.innerHeight;
    if (top > Math.min(panelTop, window.innerHeight) - 48) window.scrollBy({ top: top - window.innerHeight * 0.3, behavior: "auto" });
  }, [revealed, sessionCardId]);

  // The retry panel replaces the last card: its title takes focus, so it is read
  // first and Tab reaches Retry now.
  useEffect(() => {
    if (!retrying) return;
    if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: "auto" });
    retryHeadingRef.current?.focus({ preventScroll: true });
  }, [retrying]);

  useEffect(() => {
    if (session) { wasInSessionRef.current = true; return; }
    if (!wasInSessionRef.current) return;
    wasInSessionRef.current = false;
    const start = startButtonRef.current;
    (start && !start.disabled ? start : titleRef.current)?.focus();
  }, [session]);

  // Leaving an interview round or a lab returns focus to the center.
  const practiceOpen = Boolean(activeLab || interviewCards);
  // A pending mistake Undo belongs to the list the learner just edited; it
  // must not reappear (and take focus) after a session or practice round.
  useEffect(() => {
    if (session || practiceOpen) setRemovedMistake(null);
  }, [practiceOpen, session]);
  const wasPracticingRef = useRef(false);
  useEffect(() => {
    if (practiceOpen) { wasPracticingRef.current = true; return; }
    if (!wasPracticingRef.current) return;
    wasPracticingRef.current = false;
    titleRef.current?.focus();
  }, [practiceOpen]);

  const removeMistake = (mistake) => {
    const index = mistakes.findIndex((entry) => entry.id === mistake.id);
    onDeleteMistake?.(mistake.id);
    setRemovedMistake(onRestoreMistake ? { mistake, index } : null);
  };
  const undoRemoveMistake = () => {
    if (!removedMistake) return;
    const { mistake, index } = removedMistake;
    onRestoreMistake?.(mistake, index);
    setRemovedMistake(null);
    requestAnimationFrame(() => {
      const section = mistakeSectionRef.current;
      const restored = [...(section?.querySelectorAll(".mistake-card") || [])].find((card) => card.dataset.mistakeId === mistake.id);
      (restored?.querySelector('button[aria-label="Delete this mistake entry"]') || [...(section?.querySelectorAll(".mistake-controls button") || [])].at(-1))?.focus();
    });
  };

  const shownMistakes = mistakes.filter((mistake) => (mistakeFilter === "all" || mistake.category === mistakeFilter) && (showCorrectedMistakes || !mistake.correctedAt));
  const showMoreMistakes = () => {
    setMistakeLimit((limit) => limit + MISTAKE_PAGE_SIZE);
    requestAnimationFrame(() => mistakeSectionRef.current?.querySelectorAll(".mistake-card")[mistakeLimit]?.focus());
  };

  // Without a card, archived ones included, one start stands in place of the
  // queue and its figures. The button that made the first card goes with it,
  // and what was looked for in the old deck would hide that card.
  const noCards = profile.reviewItems.length === 0;
  const hadNoCardsRef = useRef(noCards);
  useEffect(() => {
    if (noCards) {
      setShowArchived(false);
      setDeckQuery("");
    }
    const first = hadNoCardsRef.current && !noCards;
    hadNoCardsRef.current = noCards;
    if (!first) return undefined;
    const frame = requestAnimationFrame(() => { if (document.activeElement === document.body) titleRef.current?.focus(); });
    return () => cancelAnimationFrame(frame);
  }, [noCards]);

  // Archive/delete remove the focused row: hand focus to the row that takes
  // its place, or the deck heading when the list is empty (REV-7). With the
  // last card of all, the page starts over at its title.
  const actOnDeckCard = (action, id) => {
    const index = visibleDeckItems.findIndex((item) => item.id === id);
    action(id);
    requestAnimationFrame(() => {
      const rows = [...(deckSectionRef.current?.querySelectorAll(".review-deck-card") || [])];
      if (rows.some((row) => row.dataset.cardId === id)) return;
      const next = rows[Math.min(Math.max(index, 0), rows.length - 1)];
      (next?.querySelector(".review-card-actions button") || (startRef.current ? titleRef : deckHeadingRef).current)?.focus();
    });
  };

  if (activeLab) {
    return <LabBench lab={activeLab} onClose={() => setActiveLab(null)} onLogMistake={onLogMistake} onOpenSource={onOpenSource} />;
  }

  if (interviewCards) {
    return <InterviewRound cards={interviewCards} isAiCard={isAiCard} onClose={() => setInterviewCards(null)} onLogMistake={onLogMistake} />;
  }

  // The retry panel keeps the session view, its status line included, so the
  // polite region stays mounted from the last grade to the retry.
  if (session && (current || retrying)) {
    const source = current ? documentMap.get(current.documentId) : null;
    const intervals = current ? previewReviewIntervals(current, { scheduler: profile.reviewSettings.scheduler, requestRetention: profile.reviewSettings.requestRetention, weights: profile.reviewSettings.fsrsWeights, now: queueNow }) : null;
    // Cards waiting to be retried are still to review: the bar never reads complete.
    const sessionTotal = sessionDone + queue.length + retryCards.length;
    const waiting = retrying ? waitingStepsCopy(retryCards, profile.reviewAttempts) : null;
    const retryMinutes = retrying ? Math.max(1, Math.ceil((Date.parse(retryCards[0].dueAt) - queueNow.getTime()) / 60_000)) : 0;
    return (
      <div className="page review-session-page">
        <h1 className="visually-hidden">{crunch ? "Extra practice" : "Review session"}</h1>
        <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
        <header className="review-session-header">
          <button className="button ghost" onClick={endSession} type="button"><ArrowLeft size={17} /> End session</button>
          <div><strong>{retrying ? retryCards.length : queue.length}</strong><span>{retrying ? waiting.label : crunch ? "practice cards left" : "remaining today"}</span></div>
          <button className="button ghost" onClick={undo} disabled={!lastAttempt} title={!lastAttempt ? "Grade a card before using undo" : "Undo the most recent grade"} type="button"><Undo2 size={16} /> Undo</button>
        </header>
        <div className="review-stage">
          <div className="review-progress" role="progressbar" aria-label="Session progress" aria-valuemin={0} aria-valuemax={sessionTotal} aria-valuenow={sessionDone} aria-valuetext={`${sessionDone} of ${sessionTotal} reviewed`}><span style={{ width: `${sessionTotal ? (sessionDone / sessionTotal) * 100 : 0}%` }} /></div>
          {/* Answers still reschedule cards, and the rating buttons show the true intervals, so the notice promises no interval of its own. */}
          {crunch && <p className="review-crunch-notice"><Flame size={15} /> Extra practice doesn’t use today’s limits. Your answers still reschedule cards: the rating buttons show when each card comes back.</p>}
          {retrying ? (
            // Only steps a few minutes out are left: offer them now (issue #149).
            <section className="review-retry" aria-labelledby="review-retry-title">
              <RotateCcw size={26} />
              <h2 ref={retryHeadingRef} id="review-retry-title" tabIndex={-1}>{`${waiting.count} · ${retryCards.length === 1 ? "due" : "next due"} in ${retryMinutes} min`}</h2>
              <p>{retryCards.length === 1 ? "Retry now shows it early. If you end the session, it comes back when it is due." : "Retry now shows them early. If you end the session, they come back when they are due."}</p>
              <div className="review-session-actions">
                <button className="button primary large" onClick={retryNow} type="button"><RotateCcw size={18} /> Retry now</button>
                <button className="button secondary large" onClick={endSession} type="button">End session</button>
              </div>
            </section>
          ) : (
            <>
              <article className={revealed ? "review-flashcard revealed" : "review-flashcard"}>
                <span className="eyebrow">{(() => {
                  const queueClass = classifyReviewItem(current);
                  const overdueDays = queueClass === "overdue" ? Math.floor((Date.now() - Date.parse(current.dueAt)) / 86_400_000) : 0;
                  // A step shown before it is due (Retry now) classifies as scheduled.
                  const label = queueClass === "new" ? "New card"
                    : queueClass === "overdue" ? `Overdue by ${overdueDays} day${overdueDays === 1 ? "" : "s"}`
                      : queueClass === "learning" || (queueClass === "scheduled" && isLearningStep(current)) ? `Learning · ${formatInterval(current.intervalDays)} interval`
                        : `Review · ${formatInterval(current.intervalDays)} interval`;
                  return label;
                })()} · {REVIEW_CARD_TYPES.find((type) => type.id === current.type)?.label || "Basic Q&A"}</span>
                <div ref={promptRef} className="review-markdown review-question" tabIndex={-1} role="region" aria-label="Prompt" dangerouslySetInnerHTML={cardHtml(current.type === "cloze" && hasClozeMarkup(current.front) ? renderClozePrompt(current.front, revealed) : current.front, isAiCard(current))} />
                {/* The learner's own words, as text: never Markdown. */}
                {cardHints.length > 0 && hintsShown > 0 && <ol className="review-hints" aria-label="Your hints">{cardHints.slice(0, hintsShown).map((hint, index) => <li key={index}>{hint}</li>)}</ol>}
                {source && <button className="review-source-link" onClick={() => onOpenSource(source.id)} type="button"><BookOpen size={15} /> {source.title}</button>}
                {revealed && <div ref={answerRef} className="review-answer" tabIndex={-1} role="region" aria-label="Answer"><span aria-hidden="true">Answer</span><div className="review-markdown" dangerouslySetInnerHTML={cardHtml(current.back, isAiCard(current))} /></div>}
              </article>
              {!revealed ? (
                <div className="review-session-actions"><button className="button ghost" onClick={bury} type="button"><TimerReset size={17} /> Skip until tomorrow</button>{hintsShown < cardHints.length && <button className="button secondary large review-hint-button" onClick={showHint} type="button"><Lightbulb size={17} /> {`Show hint (${hintsShown + 1} of ${cardHints.length})`}</button>}<button ref={showAnswerRef} className="button primary large review-reveal" onClick={() => setRevealed(true)} type="button"><Eye size={19} /> Show answer <kbd>Space</kbd></button></div>
              ) : (
                <div className="review-rating-panel">
                  <div className="review-confidence"><span aria-hidden="true">Confidence</span><div role="group" aria-label="Retrieval confidence">{[1, 2, 3, 4, 5].map((value) => <button className={confidence === value ? "active" : ""} onClick={() => setConfidence(value)} aria-label={`Confidence ${value} of 5`} aria-pressed={confidence === value} key={value} type="button">{value}</button>)}</div></div>
                  <p id="review-ratings-label">How well did you retrieve the answer?</p>
                  <div className="review-ratings" role="group" aria-labelledby="review-ratings-label">{REVIEW_RATINGS.map((rating) => <button className={`review-rating ${rating.id}`} onClick={() => grade(rating.id)} aria-label={ratingButtonName(rating.label, intervals[rating.id])} key={rating.id} type="button"><strong>{rating.label}</strong><span>{formatInterval(intervals[rating.id])}<kbd> · {rating.key}</kbd></span></button>)}</div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  const activeCardCount = profile.reviewItems.length - stats.archived - stats.suspended;
  const limitUse = reviewLimitUse(usage.reviewCompleted, profile.reviewSettings.dailyReviewLimit);
  // Paused decks, spent limits, and a truly clear queue each
  // get their own copy (REV-14): "caught up" is wrong when no cards exist.
  const heroStatus = baseQueue.length
    ? `${stats.due} total due; workload is capped by today’s remaining limits.`
    : activeCardCount <= 0
      ? "Every card is paused or archived. Resume or restore one below to review again."
      : stats.due > 0
        ? `Today’s limits are complete; ${stats.due} due card${stats.due === 1 ? " waits" : "s wait"} for tomorrow. Raise the daily limits below to keep going.`
        : "You are caught up: nothing is due right now.";
  const forecastTotal = analytics.forecast.reduce((sum, value) => sum + value, 0);
  const forecastMax = Math.max(...analytics.forecast, 1);
  // Calendar arithmetic (not +24h) keeps the weekday labels on the same
  // local days as the calendar-day buckets across DST changes.
  const forecastDay = (index) => { const day = new Date(queueNow.getTime()); day.setHours(12, 0, 0, 0); day.setDate(day.getDate() + index); return day; };
  const forecastLabel = (index) => (index === 0 ? "Today" : index === 1 ? "Tomorrow" : forecastDay(index).toLocaleDateString(undefined, { weekday: "long" }));
  const forecastTick = (index) => forecastDay(index).toLocaleDateString(undefined, { weekday: "narrow" });
  const trendHasData = analytics.retentionTrend.some((week) => week.percent !== null);
  // With Adaptive on, the 30-day recall sits beside the retention the scheduler aims for.
  const adaptive = (profile.reviewSettings.scheduler || "sm2") === "fsrs";
  const targetRetention = Math.round((profile.reviewSettings.requestRetention ?? 0.9) * 100);
  const weeksAgo = (index) => (index === 11 ? "This week" : `${11 - index} week${11 - index === 1 ? "" : "s"} ago`);

  return (
    <div className="page review-center-page">
      <p className="visually-hidden" role="status" aria-live="polite" aria-atomic="true">{announcement}</p>
      <header className="page-title review-title"><div><span className="eyebrow">Remember what you learn</span><h1 ref={titleRef} tabIndex={-1}>Review center</h1><p>Cards that bring back what you read, just before you would forget it.</p></div>{!noCards && <button className="button primary" onClick={() => onCreate(null)} type="button"><FilePlus2 size={17} /> New card</button>}</header>
      {noCards ? <section ref={startRef} className="empty-state review-start">
        <Brain size={30} />
        <h2>No cards yet</h2>
        <p>Highlight a sentence in a lecture and make a card from it, or write one here.</p>
        <div className="empty-state-actions"><button className="button primary" onClick={onOpenLecture} type="button">Open a lecture</button><button className="button secondary" onClick={() => onCreate(null)} type="button">New card</button></div>
      </section> : <>
      <section className="review-overview">
        <article className="review-hero"><div><span className="eyebrow">Today’s queue</span><strong>{baseQueue.length}</strong><p id="review-hero-status">{heroStatus}</p><small>{usage.newIntroduced}/{profile.reviewSettings.dailyNewLimit} new · {limitUse.completed}/{profile.reviewSettings.dailyReviewLimit} reviews{limitUse.pastLimit > 0 ? ` · ${limitUse.pastLimit} past the limit` : ""} · {usage.crunchCompleted} extra{stats.overdue > 0 ? ` · ${stats.overdue} overdue` : ""}{stats.suspended > 0 ? ` · ${stats.suspended} suspended` : ""}</small></div><div className="review-hero-actions"><button ref={startButtonRef} className="button primary large" onClick={() => startSession(false)} disabled={!baseQueue.length} aria-describedby="review-hero-status" type="button"><Play size={19} /> Start review</button>{activeCardCount > 0 && <button className="button ghost" onClick={() => startSession(true)} title="Practice up to 20 weak cards beyond the daily queue" type="button"><Flame size={17} /> Extra practice</button>}{lastAttempt?.previousState && <button className="button ghost" onClick={undo} title="Restore the card and today’s allowance" type="button"><Undo2 size={16} /> Undo last grade</button>}{interviewPool.length > 0 && <button className="button ghost" onClick={() => setInterviewCards(selectInterviewRound(profile.reviewItems))} title="Timed prep/answer practice; misses feed the mistake notebook" type="button"><Clock3 size={16} /> Interview round</button>}{activeCardCount > 0 && !interviewPool.length && <p className="review-hero-hint">Tag a card “interview”, or use a scenario, compare, or debugging card, to unlock timed interview rounds.</p>}</div></article>
        <div className="review-stat-grid"><article><CalendarClock size={20} /><strong>{stats.due}</strong><span>Due now</span></article><article><RotateCcw size={20} /><strong>{stats.learning}</strong><span>Learning</span></article><article><CheckCircle2 size={20} /><strong>{stats.mastered}</strong><span>Mastered</span></article><article className="review-recall-tile"><Brain size={20} /><strong>{analytics.retention30 === null ? "—" : `${analytics.retention30}%`}</strong><span>30-day recall</span><span className="review-recall-count">{scheduledReviewsLabel(analytics.scheduledReviews30)}</span>{adaptive && <span className="review-recall-target">{`Target ${targetRetention}%`}</span>}</article></div>
      </section>
      <section className="review-analytics" aria-label="Review analytics">
        {/* Rolling counts (#152): a rest day takes at most one off and nothing resets (PLAN-002). Screen readers get one sentence in place of the two short lines. */}
        <article className="review-active-days"><CalendarCheck size={18} /><div><p className="visually-hidden">{`Active review days: ${analytics.activeDays7} of the last 7, ${analytics.activeDays30} of the last 30`}</p><div aria-hidden="true"><strong>{`${analytics.activeDays7} of the last 7 · ${analytics.activeDays30} of the last 30`}</strong><span>Active days</span></div></div></article>
        <article className="review-recall-week"><Gauge size={18} /><div><strong>{analytics.retention7 === null ? "—" : `${analytics.retention7}%`}</strong><span>7-day recall</span><span className="review-recall-count">{scheduledReviewsLabel(analytics.scheduledReviews7)}</span></div></article>
        <article><History size={18} /><div><strong>{formatLatency(analytics.medianLatencyMs)}</strong><span>Median answer time</span></div></article>
        <article className="review-forecast"><div><strong>Next 7 days</strong><span>{forecastTotal ? `${forecastTotal} review${forecastTotal === 1 ? "" : "s"} scheduled` : "Nothing scheduled yet"}</span></div>{forecastTotal ? <div className="forecast-chart" role="img" aria-label={`Seven-day review forecast: ${analytics.forecast.map((value, index) => `${forecastLabel(index)} ${value}`).join(", ")}`}><div className="forecast-bars">{analytics.forecast.map((value, index) => <span key={index} className={value ? "" : "is-empty"} style={{ height: `${value ? Math.max(10, (value / forecastMax) * 100) : 0}%` }} title={`${forecastLabel(index)}: ${value} review${value === 1 ? "" : "s"}`} />)}</div><div className="forecast-ticks" aria-hidden="true">{analytics.forecast.map((_, index) => <span className={index === 0 ? "is-today" : undefined} key={index}>{forecastTick(index)}</span>)}</div></div> : <p className="forecast-empty">Graded cards appear here once their next reviews are scheduled.</p>}</article>
        <article className="review-forecast review-retention-trend"><div><strong>12-week recall</strong><span>How much you remembered, week by week</span></div>{trendHasData ? <div className="forecast-chart" role="img" aria-label={`Twelve-week recall on scheduled reviews, oldest first: ${analytics.retentionTrend.map((week) => week.percent === null ? "no scheduled reviews" : `${week.percent}% of ${scheduledReviewsLabel(week.count)}`).join(", ")}`}><div className="forecast-bars">{analytics.retentionTrend.map((week, index) => <span key={index} className={week.percent === null ? "is-empty" : ""} style={{ height: `${week.percent === null ? 0 : Math.max(10, week.percent)}%` }} title={week.percent === null ? `${weeksAgo(index)}: no scheduled reviews` : `${weeksAgo(index)}: ${week.percent}% recalled over ${scheduledReviewsLabel(week.count)}`} />)}</div><div className="forecast-ticks forecast-ticks--ends" aria-hidden="true"><span>12 wk</span><span>Now</span></div></div> : <p className="forecast-empty">Your weekly recall trend appears after your first scheduled reviews.</p>}</article>
      </section>
      </>}
      {trackBank.tracks.length > 0 && <section className="interview-track-strip" aria-label="Structured interview practice">
        <div><strong>Interview tracks</strong><span>Practice interviews by role. What you miss goes into the mistake notebook.</span></div>
        <label>Track<select className="ui-select" value={trackChoice} onChange={(event) => setTrackChoice(event.target.value)} aria-label="Interview track">{trackBank.tracks.map((track) => <option value={track.id} key={track.id} disabled={!track.seeded}>{track.label}{track.seeded ? "" : " (coming soon)"}</option>)}</select></label>
        <label>Round<select className="ui-select" value={roundTypeChoice} onChange={(event) => setRoundTypeChoice(event.target.value)} aria-label="Interview round type"><option value="">Mixed</option>{trackLib.ROUND_TYPES.map((round) => <option value={round.id} key={round.id}>{round.label}</option>)}</select></label>
        <button className="button secondary" onClick={() => {
          const round = trackLib.buildTrackRound(trackBankRaw, { trackId: trackChoice, roundType: roundTypeChoice }, mistakes);
          if (!round.ok) return;
          setInterviewCards(round.cards);
        }} disabled={!trackLib.buildTrackRound(trackBankRaw, { trackId: trackChoice, roundType: roundTypeChoice }, mistakes).ok} type="button"><Clock3 size={16} /> Start track round</button>
      </section>}

      {labBank.labs.length > 0 && <section className="lab-strip" aria-label="Worksheet labs">
        <div><strong>Worksheet labs</strong><span>Work in your own editor; check exact results here. No code runs in the app.</span></div>
        <div className="lab-list">{labBank.labs.map((lab) => <button className="lab-tile" onClick={() => setActiveLab(lab)} key={lab.id} type="button"><span className="lab-kind">{lab.kind}</span><strong>{lab.title}</strong><small>~{lab.estimatedMinutes} min · {lab.tasks.length} checks</small></button>)}</div>
      </section>}

      <section className="review-settings-strip" aria-label="Daily review limits"><div><strong>Daily limits</strong><span>Counted per day in your time zone ({timeZone}). Deleting a card you reviewed doesn’t make room for another.</span></div><label>New<select className="ui-select ui-select--sm" value={profile.reviewSettings.dailyNewLimit} onChange={(event) => onSettingsChange({ dailyNewLimit: Number(event.target.value) })}>{[5, 10, 15, 20, 30, 50].map((value) => <option value={value} key={value}>{value}</option>)}</select></label><label>Reviews<select className="ui-select ui-select--sm" value={profile.reviewSettings.dailyReviewLimit} onChange={(event) => onSettingsChange({ dailyReviewLimit: Number(event.target.value) })}>{[20, 50, 100, 200, 500].map((value) => <option value={value} key={value}>{value}</option>)}</select></label><label>Scheduler<select className="ui-select ui-select--sm" value={profile.reviewSettings.scheduler || "sm2"} onChange={(event) => onSettingsChange({ scheduler: event.target.value })} aria-label="Scheduling algorithm" aria-describedby="review-scheduler-line" title="Adaptive (FSRS-4.5) models each card's memory stability and difficulty; Classic is the fixed-ease SM-2 family. Switching is safe — enabling Adaptive calibrates from your review history once."><option value="sm2">Classic</option><option value="fsrs">Adaptive (FSRS)</option></select><small id="review-scheduler-line">Decides when a card comes back.</small></label>{(profile.reviewSettings.scheduler || "sm2") === "fsrs" && <label>Retention<select className="ui-select ui-select--sm" value={String(profile.reviewSettings.requestRetention ?? 0.9)} onChange={(event) => onSettingsChange({ requestRetention: Number(event.target.value) })} aria-label="Target retention" title="Target recall probability at review time: higher retention means shorter intervals and more daily reviews"><option value="0.8">80%</option><option value="0.85">85%</option><option value="0.9">90%</option><option value="0.95">95%</option></select></label>}{(profile.reviewSettings.scheduler || "sm2") === "fsrs" && <div className="review-calibrate">{(profile.reviewSettings.fsrsWeights || []).length === 17 ? <><span className="review-calibrated-badge" title="Grading uses weights fitted to your own review history">Calibrated</span><button className="text-button" onClick={() => onSettingsChange({ fsrsWeights: [] })} title="Return to the published FSRS-4.5 weights" type="button">Reset</button></> : <button className="text-button" onClick={onCalibrate} title="Fit the scheduler to your own review history (needs 50+ spaced reviews including some lapses)" type="button">Calibrate from my history</button>}</div>}</section>
      {(profile.reviewSettings.scheduler || "sm2") === "fsrs" && (() => {
        const curve = retentionWorkloadCurve(profile.reviewItems);
        if (!curve.seededCount) return null;
        return <section className="review-workload-strip" aria-label="Retention versus workload"><div><strong>Workload planner</strong><span>About how many reviews a day your {curve.seededCount} card{curve.seededCount === 1 ? "" : "s"} will need{curve.unseededCount ? ` (${curve.unseededCount} not counted yet)` : ""}.</span></div><div className="review-workload-options">{curve.rows.map((row) => <button className={Math.abs((profile.reviewSettings.requestRetention ?? 0.9) - row.retention) < 0.001 ? "active" : ""} key={row.retention} onClick={() => onSettingsChange({ requestRetention: row.retention })} title={`Average interval ${row.averageIntervalDays} days`} type="button"><strong>{Math.round(row.retention * 100)}%</strong><span>~{row.dailyReviews}/day</span></button>)}</div></section>;
      })()}
      {(mistakes.length > 0 || onLogMistake) && <section ref={mistakeSectionRef} className="review-mistakes" aria-label="Mistake notebook">
        <div className="section-heading"><div><span className="eyebrow">Learn from failures</span><h2>Mistake notebook</h2></div><div className="mistake-controls"><label>Category<select className="ui-select" value={mistakeFilter} onChange={(event) => setMistakeFilter(event.target.value)}><option value="all">All</option>{MISTAKE_CATEGORIES.map((category) => <option value={category.id} key={category.id}>{category.label}</option>)}</select></label><label className="mistake-corrected-toggle"><input type="checkbox" checked={showCorrectedMistakes} onChange={(event) => setShowCorrectedMistakes(event.target.checked)} /> Show corrected</label>{mistakes.length > 0 && <button className="button ghost" onClick={exportMistakes} type="button"><Download size={15} /> Export</button>}{onLogMistake && <button className="button ghost" onClick={() => setMistakeDialogOpen(true)} type="button"><Flame size={15} /> Log mistake</button>}</div></div>
        <p className="microcopy">Grading a card “Again” logs or reopens its mistake automatically; repeats merge into one entry. Write the correction in your own words, then schedule a corrective review.</p>
        {(() => {
          const summary = mistakeAnalytics(mistakes);
          if (!mistakes.length) return null;
          return <div className="mistake-summary" aria-label="Mistake notebook summary">
            <span><strong>{summary.open}</strong> open</span>
            <span><strong>{summary.corrected}</strong> corrected</span>
            {MISTAKE_CATEGORIES.filter((category) => summary.byCategory[category.id] > 0).map((category) => <span key={category.id}>{category.label}: <strong>{summary.byCategory[category.id]}</strong></span>)}
            {summary.mostRepeated.length > 0 && <span className="mistake-summary-repeats">Most repeated: {summary.mostRepeated.map((entry) => `“${entry.prompt.slice(0, 40)}${entry.prompt.length > 40 ? "…" : ""}” ×${entry.occurrences}`).join(" · ")}</span>}
          </div>;
        })()}
        {mistakes.length === 0 && <div className="empty-state compact"><Flame size={24} /><h2>No mistakes logged yet</h2><p>Grade a card “Again” or log one manually — captured errors become your highest-value review material.</p></div>}
        <div className="mistake-list">
          {(() => {
            const visibleMistakes = shownMistakes.slice(0, mistakeLimit);
            const position = removedMistake ? new Map(mistakes.map((mistake, index) => [mistake.id, index])) : null;
            const strip = removedMistake && <UndoStrip key={`undo-${removedMistake.mistake.id}`} message={`Mistake removed: “${removedMistake.mistake.prompt.slice(0, 60)}${removedMistake.mistake.prompt.length > 60 ? "…" : ""}”`} onUndo={undoRemoveMistake} onExpire={() => setRemovedMistake(null)} />;
            return withUndoSlot(visibleMistakes.map((mistake) => {
              const doc = documents.find((item) => item.id === mistake.documentId);
              const categoryLabel = MISTAKE_CATEGORIES.find((category) => category.id === mistake.category)?.label || mistake.category;
              return <article className={`mistake-card${mistake.correctedAt ? " is-corrected" : ""}`} data-mistake-id={mistake.id} aria-labelledby={`mistake-${mistake.id}`} tabIndex={-1} key={mistake.id}>
                <div className="mistake-meta"><span className="mistake-category">{categoryLabel}</span>{mistake.occurrences > 1 && <span className="mistake-count">×{mistake.occurrences}</span>}{mistake.correctedAt && <span className="mistake-corrected">Corrected</span>}<span className="mistake-when">{new Date(mistake.lastSeenAt).toLocaleDateString()}</span></div>
                <p className="mistake-prompt" id={`mistake-${mistake.id}`}>{mistake.prompt}</p>
                {mistake.hints?.length > 0 && <div className="mistake-hints"><strong>Your hints</strong><ul>{mistake.hints.map((hint, index) => <li key={index}>{hint}</li>)}</ul></div>}
                {mistake.expected && <p className="mistake-expected"><strong>Expected:</strong> {mistake.expected}</p>}
                <MistakeCorrectionField mistake={mistake} onEditMistake={onEditMistake} />
                <div className="mistake-actions">
                  {doc && <button className="text-button" onClick={() => onOpenSource(doc.id)} type="button">{doc.title}</button>}
                  <span>
                    {/* Only with AI features on: the tutor gets the mistake as a question to review and send. */}
                    {onAskTutor && <button className="button ghost mistake-tutor" onClick={() => onAskTutor(mistakeTutorRequest(mistake))} type="button"><MessageCircleQuestion size={15} /> Work through with tutor</button>}
                    <button className="button ghost" onClick={() => onScheduleCorrective?.(mistake)} type="button">Schedule corrective review</button>
                    <button className="button ghost" onClick={() => onEditMistake?.(mistake.id, { correctedAt: mistake.correctedAt ? "" : new Date().toISOString() })} type="button">{mistake.correctedAt ? "Reopen" : "Mark corrected"}</button>
                    <button className="icon-button small danger" onClick={() => removeMistake(mistake)} aria-label="Delete this mistake entry" title="Delete" type="button"><Trash2 size={15} /></button>
                  </span>
                </div>
              </article>;
            }), position ? visibleMistakes.map((mistake) => position.get(mistake.id)) : [], removedMistake?.index ?? 0, strip);
          })()}
        </div>
        {shownMistakes.length > mistakeLimit && <button className="button secondary" onClick={showMoreMistakes} type="button">Show more</button>}
      </section>}
      <MistakeDialog open={mistakeDialogOpen} onClose={() => setMistakeDialogOpen(false)} onLog={(draft) => { onLogMistake?.(draft); setMistakeDialogOpen(false); }} onModalChange={onModalChange} />
      <section className="review-deck-section" ref={deckSectionRef}>
        <div className="section-heading review-deck-heading"><div><span className="eyebrow">Your knowledge deck</span><h2 ref={deckHeadingRef} tabIndex={-1}>{deckItems.length} {showArchived ? "archived" : "active"} card{deckItems.length === 1 ? "" : "s"}</h2></div><div className="review-deck-tools"><label className="review-deck-search"><Search size={16} aria-hidden="true" /><input value={deckQuery} onChange={(event) => setDeckQuery(event.target.value)} aria-label="Search review cards" placeholder="Search cards or tags" /></label><button className="button ghost" onClick={() => setShowArchived((value) => !value)} aria-pressed={showArchived} type="button">{showArchived ? <ArchiveRestore size={16} /> : <Archive size={16} />} {showArchived ? "Show active" : `Archived (${stats.archived})`}</button><button className="button ghost" onClick={exportDeck} disabled={!profile.reviewItems.some((item) => !item.archived)} title="Download the deck as a shareable JSON file (authoring fields only — no schedule)" type="button"><Download size={16} /> Export deck</button><input ref={importInputRef} type="file" accept=".json,application/json" hidden onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) onImportCards?.(file); }} /><button className="button ghost" onClick={() => importInputRef.current?.click()} disabled={!onImportCards} title="Import a lumen.cards.v1 JSON file; duplicates are skipped and imported cards start as new" type="button"><Upload size={16} /> Import</button></div></div>
        {deckItems.length ? <>{(deckPageCount > 1 || normalizedDeckQuery || showArchived) && <p className="review-deck-range">Showing {deckPageStart + 1}–{deckPageStart + visibleDeckItems.length} of {deckItems.length}</p>}<div className="review-deck-list">{visibleDeckItems.map((item) => { const source = documentMap.get(item.documentId); return <article className={item.suspended ? "review-deck-card suspended" : "review-deck-card"} data-card-id={item.id} key={item.id}><div className="review-card-state"><Brain size={18} /><span>{item.suspended ? "Paused" : isNewReviewItem(item) ? "New" : `${formatInterval(item.intervalDays)} interval`}</span><small>{REVIEW_CARD_TYPES.find((type) => type.id === item.type)?.label}</small></div><div className="review-card-copy"><div className="review-markdown" dangerouslySetInnerHTML={cardHtml(item.front, isAiCard(item))} /><div className="review-deck-answer review-markdown" dangerouslySetInnerHTML={cardHtml(item.back, isAiCard(item))} />{item.tags?.length > 0 && <div className="review-tags">{item.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>}{source && <button className="text-button" onClick={() => onOpenSource(source.id)} type="button"><BookOpen size={14} /> {source.title}</button>}</div><div className="review-card-actions"><button className="icon-button" onClick={() => onEdit(item)} aria-label="Edit review card" title="Edit" type="button"><Edit3 size={17} /></button><button className="icon-button" onClick={() => onToggleSuspend(item.id)} aria-label={item.suspended ? "Resume review card" : "Pause review card"} title={item.suspended ? "Resume" : "Pause"} type="button">{item.suspended ? <Play size={17} /> : <Pause size={17} />}</button><button className="icon-button" onClick={() => actOnDeckCard(onToggleArchive, item.id)} aria-label={item.archived ? "Restore review card" : "Archive review card"} title={item.archived ? "Restore" : "Archive"} type="button">{item.archived ? <ArchiveRestore size={17} /> : <Archive size={17} />}</button><button className="icon-button danger" onClick={() => actOnDeckCard(onDelete, item.id)} aria-label="Delete review card" title="Delete permanently" type="button"><Trash2 size={17} /></button></div></article>; })}</div>{deckPageCount > 1 && <nav className="review-deck-pagination" aria-label="Review card pages"><span aria-live="polite" aria-atomic="true">Page {visibleDeckPage} of {deckPageCount}</span><div><button className="button ghost" onClick={() => changeDeckPage(1)} disabled={visibleDeckPage === 1} aria-label="First review card page" type="button">First</button><button className="button ghost" onClick={() => changeDeckPage(visibleDeckPage - 1)} disabled={visibleDeckPage === 1} aria-label="Previous review card page" type="button">Previous</button><button className="button ghost" onClick={() => changeDeckPage(visibleDeckPage + 1)} disabled={visibleDeckPage === deckPageCount} aria-label="Next review card page" type="button">Next</button><button className="button ghost" onClick={() => changeDeckPage(deckPageCount)} disabled={visibleDeckPage === deckPageCount} aria-label="Last review card page" type="button">Last</button></div></nav>}</> : !noCards && <div className="empty-state review-empty"><Brain size={34} /><h2>{normalizedDeckQuery ? "No matching review card" : showArchived ? "No archived cards" : "Build your first recall prompt"}</h2><p>{normalizedDeckQuery ? "Try a broader prompt, answer, type, or tag." : "Create one manually, or turn any clipping or highlight into a source-linked card."}</p>{!normalizedDeckQuery && !showArchived && <button className="button primary" onClick={() => onCreate(null)} type="button">Create first card</button>}</div>}
      </section>
    </div>
  );
}
