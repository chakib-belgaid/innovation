import { cloneData, deepFreeze, type Frozen, type Json } from "./data.js";
import { kernelError, KernelError, toErrorInfo, type ErrorInfo } from "./errors.js";
import type { Ruleset } from "./ruleset.js";
import {
  answerProblem,
  createMatch,
  legalActions,
  resolve,
  validateActionInState,
  type HostOptions,
  type MatchConfig,
  type ResolveOptions,
} from "./run.js";
import type { Action, Answer, Budgets, KernelState, KEvent, PendingChoice, Seat } from "./types.js";
import { project, type KernelView } from "./view.js";

interface OpenResolutionData {
  action: Action;
  answers: Answer[];
  choices: Frozen<PendingChoice>[];
  eventsAtChoice: number[];
  preview: Frozen<KEvent>[];
  previewState: KernelState;
  pending: Frozen<PendingChoice>;
}

/**
 * A resolution waiting for a decision (§A5). Nothing in it is committed. It is
 * deep-frozen: it is the expectation the next re-run is checked against.
 */
export type OpenResolution = Frozen<OpenResolutionData>;

/** The durable record of a match: committed state plus at most one open resolution. */
export interface MatchRecord {
  committed: KernelState;
  open: OpenResolution | null;
}

type NoticeData =
  | { type: "resolution_committed"; version: number }
  | { type: "resolution_voided"; error: ErrorInfo }
  | { type: "choice_requested"; seat: Seat; prompt: string; index: number };

export type Notice = Frozen<NoticeData>;

type OutcomeData =
  | { status: "committed"; events: Frozen<KEvent>[]; newEvents: Frozen<KEvent>[]; notices: NoticeData[] }
  /** Events are provisional: they describe a chain that has not committed yet. */
  | {
      status: "pending";
      events: Frozen<KEvent>[];
      newEvents: Frozen<KEvent>[];
      provisional: true;
      pending: Frozen<PendingChoice>;
      notices: NoticeData[];
    }
  /** The command was refused; the match record is unchanged. */
  | { status: "rejected"; error: ErrorInfo }
  /** A fault inside an open chain: the whole chain is void, committed state untouched. */
  | { status: "voided"; error: ErrorInfo; notices: NoticeData[] };

/** What a command produced. Deep-frozen. */
export type Outcome = Frozen<OutcomeData>;

export interface StepResult {
  match: MatchRecord;
  outcome: Outcome;
}

/**
 * A step before sealing. A new open record and every outcome are built from
 * kernel-owned objects; a refused step hands back the caller's record as is.
 */
interface Draft {
  match: { committed: KernelState; open: OpenResolution | OpenResolutionData | null };
  outcome: OutcomeData;
}

export interface MatchOptions extends HostOptions {
  budgets?: Partial<Budgets>;
}

export function startMatch(
  ruleset: Ruleset,
  config: MatchConfig,
  options: HostOptions = {},
): { match: MatchRecord; events: Frozen<KEvent[]> } {
  const { state, events } = createMatch(ruleset, config, options);
  return { match: { committed: state, open: null }, events: deepFreeze(events) };
}

function rejected(code: ConstructorParameters<typeof KernelError>[0], params: Record<string, Json> = {}): OutcomeData {
  return { status: "rejected", error: toErrorInfo(kernelError(code, params)) };
}

/** Submits a new action. Refused while a resolution is open: no interleaving. */
export function submit(
  ruleset: Ruleset,
  match: MatchRecord,
  action: Action,
  options: MatchOptions = {},
): StepResult {
  return sealed(match, submitStep(ruleset, match, action, options));
}

function submitStep(
  ruleset: Ruleset,
  match: MatchRecord,
  action: Action,
  options: MatchOptions,
): Draft {
  if (match.open) {
    return {
      match,
      outcome: rejected("RESOLUTION_OPEN", { chooser: match.open.pending.seat }),
    };
  }
  const result = resolve(ruleset, match.committed, action, [], resolveOptions(options));
  switch (result.kind) {
    case "done":
      return {
        match: { committed: result.newState, open: null },
        outcome: {
          status: "committed",
          events: result.events,
          newEvents: result.events.slice(0),
          notices: [{ type: "resolution_committed", version: result.newState.version }],
        },
      };
    case "needs":
      return openWith(match.committed, cloneData(action, "action"), [], result, 0);
    case "rejected":
      return { match, outcome: { status: "rejected", error: result.error } };
    case "fault":
      return {
        match,
        outcome: {
          status: "voided",
          error: result.error,
          notices: [{ type: "resolution_voided", error: result.error }],
        },
      };
  }
}

/**
 * Answers the pending decision. Only the pending chooser may answer, and an
 * answer is final: there is no cancel or undo. The chain re-runs from the
 * action start with all answers and must reproduce what was previewed.
 */
export function answer(
  ruleset: Ruleset,
  match: MatchRecord,
  seat: Seat,
  selected: Answer,
  options: MatchOptions = {},
): StepResult {
  return sealed(match, answerStep(ruleset, match, seat, selected, options));
}

function answerStep(
  ruleset: Ruleset,
  match: MatchRecord,
  seat: Seat,
  selected: Answer,
  options: MatchOptions,
): Draft {
  const open = match.open;
  if (!open) return { match, outcome: rejected("NO_OPEN_RESOLUTION") };
  if (seat !== open.pending.seat) {
    return { match, outcome: rejected("NOT_PENDING_CHOOSER", { chooser: open.pending.seat, seat }) };
  }
  const problem = answerProblem(open.pending as PendingChoice, selected);
  if (problem) return { match, outcome: rejected("INVALID_ANSWER", { reason: problem }) };

  // Copies: the caller's record may not be frozen (a host can rebuild it from
  // storage), and sealing must never freeze a caller's objects in place.
  const action = cloneData(open.action as Action, "action");
  const answers = [...open.answers.map((a) => [...a]), [...selected]];
  const result = resolve(ruleset, match.committed, action, answers, {
    ...resolveOptions(options),
    expect: { events: open.preview, choices: open.choices, eventsAtChoice: open.eventsAtChoice },
  });
  const prevCount = open.preview.length;
  switch (result.kind) {
    case "done":
      return {
        match: { committed: result.newState, open: null },
        outcome: {
          status: "committed",
          events: result.events,
          newEvents: result.events.slice(prevCount),
          notices: [{ type: "resolution_committed", version: result.newState.version }],
        },
      };
    case "needs":
      return openWith(match.committed, action, answers, result, prevCount);
    case "rejected":
    case "fault":
      return {
        match: { committed: match.committed, open: null },
        outcome: {
          status: "voided",
          error: result.error,
          notices: [{ type: "resolution_voided", error: result.error }],
        },
      };
  }
}

/**
 * Freezes everything a step hands back except committed state: the outcome and
 * a newly opened resolution. The open record is the expectation the next re-run
 * is checked against (§A5), so no caller may alter it; outcomes share objects
 * with it (the preview, the pending choice), so they are frozen with it. Drafts
 * hold kernel-owned objects only, so this never freezes what the caller passed
 * in; a record handed back unchanged is not frozen by this call.
 */
function sealed(previous: MatchRecord, draft: Draft): StepResult {
  const open = draft.match.open;
  if (open !== null && open !== previous.open) deepFreeze(open);
  return {
    match: draft.match as MatchRecord,
    outcome: deepFreeze(draft.outcome) as Outcome,
  };
}

function openWith(
  committed: KernelState,
  action: Action,
  answers: Answer[],
  result: Extract<ReturnType<typeof resolve>, { kind: "needs" }>,
  prevCount: number,
): Draft {
  return {
    match: {
      committed,
      open: {
        action,
        answers,
        choices: result.choices,
        eventsAtChoice: result.eventsAtChoice,
        preview: result.previewEvents,
        previewState: result.previewState,
        pending: result.choice,
      },
    },
    outcome: {
      status: "pending",
      events: result.previewEvents,
      newEvents: result.previewEvents.slice(prevCount),
      provisional: true,
      pending: result.choice,
      notices: [
        {
          type: "choice_requested",
          seat: result.choice.seat,
          prompt: result.choice.prompt,
          index: result.choice.index,
        },
      ],
    },
  };
}

function resolveOptions(options: MatchOptions): ResolveOptions {
  const out: ResolveOptions = {};
  if (options.budgets) out.budgets = options.budgets;
  if (options.onPluginError) out.onPluginError = options.onPluginError;
  return out;
}

/**
 * Rehydrates an open resolution from durable storage (`open_resolutions`:
 * `action` + `answers`) after a server restart (§A5, §A8). Re-runs from
 * `committed` without mutating it and returns a sealed step result (`pending`,
 * `committed`, or `voided`).
 */
export function reopen(
  ruleset: Ruleset,
  committed: KernelState,
  action: Action,
  answers: readonly Answer[],
  options: MatchOptions = {},
): StepResult {
  const previous: MatchRecord = { committed, open: null };
  let copiedAction: Action;
  let copiedAnswers: Answer[];
  try {
    copiedAction = cloneData(action, "action");
    if (!Array.isArray(answers)) {
      const error = toErrorInfo(kernelError("INVALID_ANSWER", { reason: "not_an_array" }));
      return sealed(previous, {
        match: previous,
        outcome: { status: "voided", error, notices: [{ type: "resolution_voided", error }] },
      });
    }
    copiedAnswers = cloneData([...answers], "answers") as Answer[];
  } catch (err) {
    const error = toErrorInfo(err);
    return sealed(previous, {
      match: previous,
      outcome: { status: "voided", error, notices: [{ type: "resolution_voided", error }] },
    });
  }
  const result = resolve(ruleset, committed, copiedAction, copiedAnswers, resolveOptions(options));
  switch (result.kind) {
    case "done":
      return sealed(previous, {
        match: { committed: result.newState, open: null },
        outcome: {
          status: "committed",
          events: result.events,
          newEvents: result.events.slice(0),
          notices: [{ type: "resolution_committed", version: result.newState.version }],
        },
      });
    case "needs":
      return sealed(previous, openWith(committed, copiedAction, copiedAnswers, result, 0));
    case "rejected":
    case "fault":
      return sealed(previous, {
        match: { committed, open: null },
        outcome: {
          status: "voided",
          error: result.error,
          notices: [{ type: "resolution_voided", error: result.error }],
        },
      });
  }
}

export type ValidationResult = Frozen<{ ok: true } | { ok: false; error: ErrorInfo }>;

/**
 * Read-only action validation for client confirm (§A5). Returns legal/illegal
 * plus reason and never mutates state or reveals outcomes.
 */
export function validateAction(
  ruleset: Ruleset,
  match: MatchRecord,
  action: Action,
  options: HostOptions = {},
): ValidationResult {
  if (match.open) {
    return deepFreeze({
      ok: false as const,
      error: toErrorInfo(kernelError("RESOLUTION_OPEN", { chooser: match.open.pending.seat })),
    });
  }
  return deepFreeze(validateActionInState(ruleset, match.committed, action, options));
}

export interface MatchView extends KernelView {
  /** True while an open resolution's preview is shown instead of committed state. */
  provisional: boolean;
  /** The pending decision: full detail for the chooser; chooser, prompt and index for others. */
  pending:
    | (PendingChoice & { own: true })
    | { own: false; seat: Seat; prompt: string; index: number }
    | null;
}

export function matchView(
  ruleset: Ruleset,
  match: MatchRecord,
  viewer: Seat | null,
  options: HostOptions = {},
): MatchView {
  const open = match.open;
  const projected = project(ruleset, open ? (open.previewState as KernelState) : match.committed, viewer, options);
  let pending: MatchView["pending"] = null;
  if (open) {
    pending =
      viewer === open.pending.seat
        ? { ...cloneData(open.pending as PendingChoice, "pending"), own: true }
        : { own: false, seat: open.pending.seat, prompt: open.pending.prompt, index: open.pending.index };
  }
  return { ...projected, provisional: open !== null, pending };
}

export type LegalAction = Json | { type: "answer"; choice: PendingChoice };

/** While a resolution is open, the chooser's only legal command is an answer. */
export function matchLegal(
  ruleset: Ruleset,
  match: MatchRecord,
  seat: Seat,
  options: HostOptions = {},
): LegalAction[] {
  if (match.open) {
    return seat === match.open.pending.seat
      ? [{ type: "answer", choice: cloneData(match.open.pending as PendingChoice, "pending") }]
      : [];
  }
  return legalActions(ruleset, match.committed, seat, options);
}
