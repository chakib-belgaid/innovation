import {
  answer,
  cloneData,
  dataEqual,
  hashData,
  KernelError,
  matchLegal,
  matchView,
  reopen,
  resolve,
  RuleViolation,
  startMatch,
  submit,
  toErrorInfo,
  validateAction,
  redactEvent,
  type Action,
  type Answer,
  type ConfigLayer,
  type ErrorInfo,
  type Json,
  type KernelState,
  type MatchOptions,
  type MatchRecord,
  type Notice,
  type OpenResolution,
  type RedactedEvent,
  type Ruleset,
  type Seat,
  type ValidationResult,
} from "@innovation/engine";
import { ServerError, sha256Hex } from "./errors.js";
import {
  CryptoIdGenerator,
  defaultPluginRegistry,
  InMemoryEventBus,
  NoopNotifier,
  SystemClock,
  type Clock,
  type CommandLogRow,
  type EventBus,
  type IdGenerator,
  type IncidentRow,
  type MatchRow,
  type MatchSnapshotPayload,
  type MatchStore,
  type NotificationType,
  type Notifier,
  type OpenResolutionRow,
  type PluginRegistry,
  type PushSubscriptionRow,
  type ReplayBundle,
  type ReplayFrame,
  type ReplayFrames,
  type ResolutionCursor,
  type SeatEventDraft,
  type StoredSeatEvent,
  type StreamFrame,
  type StreamListener,
  type StreamNotice,
} from "./ports.js";

class MatchLock {
  private readonly tails = new Map<string, Promise<void>>();

  async run<T>(matchId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.tails.get(matchId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const queued = prev.then(() => next);
    this.tails.set(matchId, queued);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.tails.get(matchId) === queued) {
        this.tails.delete(matchId);
      }
    }
  }
}

export function computePreviewHash(open: OpenResolution): string {
  return hashData({
    preview: open.preview,
    choices: open.choices,
    eventsAtChoice: open.eventsAtChoice,
  } as unknown as Json);
}

export interface CreateMatchInput {
  seats: Seat[];
  plugins?: string[];
  preset?: string | ConfigLayer;
  config?: ConfigLayer;
}

export interface CreateMatchOutput {
  matchId: string;
  rulesetHash: string;
  version: number;
  seats: Seat[];
  joinCodes: Record<Seat, string>;
}

export interface JoinMatchOutput {
  matchId: string;
  seat: Seat;
  token: string;
}

export type CommandInput =
  | {
      commandId: string;
      expectedVersion: number;
      action: Record<string, Json>;
    }
  | {
      commandId: string;
      resolutionId: string;
      choiceIndex: number;
      selected: Answer;
    };

export interface CommandHttpResult {
  statusCode: number;
  body: Record<string, Json>;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: Record<string, Json>;
}

export const DEFAULT_MAX_CACHED_MATCHES = 256;
const DEFAULT_NOTIFIER = Object.freeze(new NoopNotifier());

export interface MatchServiceOptions {
  store: MatchStore;
  registry?: PluginRegistry;
  eventBus?: EventBus;
  notifier?: Notifier;
  clock?: Clock;
  idGenerator?: IdGenerator;
  matchOptions?: MatchOptions;
  /** Maximum number of matches retained in the in-memory LRU cache. Defaults to 256; 0 disables caching. */
  maxCachedMatches?: number;
}

interface LoadedMatch {
  row: MatchRow;
  ruleset: Ruleset;
  record: MatchRecord;
  resolutionId: string | null;
  actionCommandId: string | null;
  resolutionCreatedAt: string | null;
}

const MAX_COMMAND_ID_LEN = 128;
const MAX_PUSH_ENDPOINT_LEN = 2048;

function isPlainObject(value: unknown): value is Record<string, Json> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function assertAllowedKeys(obj: Record<string, Json>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "unknown_field", field: key });
    }
  }
}

function cloneRequestData(value: unknown, where: string): Json {
  try {
    return cloneData(value, where) as Json;
  } catch (err) {
    if (err instanceof KernelError) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: err.code, where });
    }
    throw err;
  }
}

function validatePushEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > MAX_PUSH_ENDPOINT_LEN) {
    throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_push_endpoint" });
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_push_endpoint" });
  }
  if (parsed.protocol !== "https:") {
    throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_push_endpoint" });
  }
  return endpoint;
}

function buildSeatEventDrafts(
  seats: readonly Seat[],
  version: number,
  events: ReadonlyArray<Parameters<typeof redactEvent>[0]>,
  notices: readonly Notice[],
  provisional: boolean,
  resolutionId: string | null,
): SeatEventDraft[] {
  const drafts: SeatEventDraft[] = [];
  for (const ev of events) {
    for (const seat of seats) {
      const redacted = redactEvent(ev, seat);
      if (redacted !== null) {
        drafts.push({
          seat,
          version,
          frameType: "event",
          provisional,
          resolutionId,
          payload: redacted as unknown as Json,
        });
      }
    }
  }
  for (const notice of notices) {
    let streamNotice: StreamNotice | null = null;
    if (notice.type === "resolution_committed") {
      streamNotice = { type: "resolution_committed", version: notice.version };
    } else if (notice.type === "choice_requested") {
      streamNotice = {
        type: "choice_requested",
        seat: notice.seat,
        prompt: notice.prompt,
        index: notice.index,
        resolutionId: resolutionId!,
      };
    }
    if (!streamNotice) continue;
    for (const seat of seats) {
      drafts.push({
        seat,
        version,
        frameType: "notice",
        provisional,
        resolutionId,
        payload: streamNotice as unknown as Json,
      });
    }
  }
  return drafts;
}

function storedEventToFrame(row: StoredSeatEvent): StreamFrame {
  if (row.frameType === "event") {
    return {
      type: "event",
      streamSeq: row.streamSeq,
      data: {
        streamSeq: row.streamSeq,
        version: row.version,
        provisional: row.provisional,
        resolutionId: row.resolutionId,
        event: row.payload as unknown as RedactedEvent,
      },
    };
  }
  if (row.frameType === "notice") {
    return {
      type: "notice",
      streamSeq: row.streamSeq,
      data: {
        streamSeq: row.streamSeq,
        version: row.version,
        provisional: row.provisional,
        resolutionId: row.resolutionId,
        notice: row.payload as unknown as StreamNotice,
      },
    };
  }
  throw new ServerError("INTERNAL_ERROR", 500, { reason: "unexpected_resync_row" });
}

/**
 * Replays a finished match bundle from scratch against a PluginRegistry,
 * failing closed with `RULESET_MISMATCH` or `REPLAY_DRIFT` on any divergence.
 */
export function verifyReplayBundle(
  registry: PluginRegistry,
  bundle: ReplayBundle,
  matchOptions: MatchOptions = {},
  onStep?: ReplayStep,
): KernelState {
  const ruleset = registry.resolveStrict(bundle.plugins, bundle.preset, bundle.config, bundle.rulesetHash);
  const step = onStep && ((state: KernelState, command?: ReplayCommand) => onStep(ruleset, state, command));
  const state = replayCommands(
    ruleset,
    bundle.matchId,
    bundle.seats,
    bundle.seed,
    bundle.commands,
    matchOptions,
    step,
  );
  if (state.version !== bundle.version) {
    throw new ServerError("REPLAY_DRIFT", 500, { reason: "version_mismatch" });
  }
  if (!state.status.finished || !dataEqual(state.status, bundle.status)) {
    throw new ServerError("REPLAY_DRIFT", 500, { reason: "status_mismatch" });
  }
  const finalHash = hashData(state as unknown as Json);
  if (finalHash !== bundle.finalStateHash) {
    throw new ServerError("REPLAY_DRIFT", 500, {
      reason: "final_state_hash_mismatch",
      expectedHash: bundle.finalStateHash,
      actualHash: finalHash,
    });
  }
  return state;
}

type ReplayCommand = ReplayBundle["commands"][number];
/** Sees the opening state, then the state after each verified command, in order. */
export type ReplayStep = (ruleset: Ruleset, state: KernelState, command?: ReplayCommand) => void;

/** Recovery and finished replay must agree on every committed command. */
function replayCommands(
  ruleset: Ruleset,
  matchId: string,
  seats: Seat[],
  seed: string,
  commands: ReplayBundle["commands"],
  matchOptions: MatchOptions,
  onStep?: (state: KernelState, command?: ReplayCommand) => void,
): KernelState {
  const started = startMatch(ruleset, { matchId, seats, seed }, matchOptions);
  let state = started.match.committed;
  onStep?.(state);

  for (let i = 0; i < commands.length; i++) {
    const cmd = commands[i]!;
    const expectedSeq = i + 1;
    if (cmd.seq !== expectedSeq) {
      throw new ServerError("REPLAY_DRIFT", 500, { matchId, seq: cmd.seq, expectedSeq, reason: "seq_gap" });
    }
    if (cmd.seat !== cmd.action.seat) {
      throw new ServerError("REPLAY_DRIFT", 500, { matchId, seq: cmd.seq, reason: "seat_mismatch" });
    }
    const res = resolve(ruleset, state, cmd.action, cmd.answers, matchOptions);
    if (res.kind !== "done") {
      throw new ServerError("REPLAY_DRIFT", 500, { matchId, seq: cmd.seq, reason: res.kind });
    }
    const actualHash = hashData(res.newState as unknown as Json);
    if (actualHash !== cmd.stateHashAfter) {
      throw new ServerError("REPLAY_DRIFT", 500, {
        matchId,
        seq: cmd.seq,
        expectedHash: cmd.stateHashAfter,
        actualHash,
      });
    }
    state = res.newState;
    onStep?.(state, cmd);
  }

  return state;
}

export class MatchService {
  readonly store: MatchStore;
  readonly registry: PluginRegistry;
  readonly eventBus: EventBus;
  readonly notifier: Notifier;
  readonly clock: Clock;
  readonly idGen: IdGenerator;
  private readonly matchOptions: MatchOptions;
  private readonly maxCachedMatches: number;
  private readonly lock = new MatchLock();
  private readonly cache = new Map<string, LoadedMatch>();

  constructor(options: MatchServiceOptions) {
    this.store = options.store;
    this.registry = options.registry ?? defaultPluginRegistry();
    this.eventBus = options.eventBus ?? new InMemoryEventBus();
    this.notifier = options.notifier ?? DEFAULT_NOTIFIER;
    this.clock = options.clock ?? new SystemClock();
    this.idGen = options.idGenerator ?? new CryptoIdGenerator();
    this.matchOptions = options.matchOptions ?? {};
    const maxCached = options.maxCachedMatches ?? DEFAULT_MAX_CACHED_MATCHES;
    if (!Number.isInteger(maxCached) || maxCached < 0) {
      throw new RangeError("maxCachedMatches must be a non-negative integer");
    }
    this.maxCachedMatches = maxCached;
  }

  /** Number of matches currently held in the in-memory LRU cache. */
  get cachedMatchCount(): number {
    return this.cache.size;
  }

  /** Clears the in-memory cache (useful for simulating a server restart against the same DB). */
  clearCache(): void {
    this.cache.clear();
  }

  private cacheGet(matchId: string): LoadedMatch | undefined {
    const entry = this.cache.get(matchId);
    if (!entry) return undefined;
    // Refresh recency in insertion-ordered Map.
    this.cache.delete(matchId);
    this.cache.set(matchId, entry);
    return entry;
  }

  private cacheSet(matchId: string, loaded: LoadedMatch): void {
    if (this.maxCachedMatches === 0) return;
    if (this.cache.has(matchId)) {
      this.cache.delete(matchId);
    }
    this.cache.set(matchId, loaded);
    while (this.cache.size > this.maxCachedMatches) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
  }

  /** Eagerly rehydrates all matches that currently have an open resolution row. */
  async rehydrateOpenMatches(): Promise<Array<{ matchId: string; status: "rehydrated" | "voided_on_drift" }>> {
    const ids = this.store.listOpenMatchIds();
    const results: Array<{ matchId: string; status: "rehydrated" | "voided_on_drift" }> = [];
    for (const matchId of ids) {
      const status = await this.lock.run(matchId, () => {
        const loaded = this.loadMatchUnlocked(matchId);
        return loaded.record.open ? ("rehydrated" as const) : ("voided_on_drift" as const);
      });
      results.push({ matchId, status });
    }
    return results;
  }

  async createMatch(input: unknown): Promise<CreateMatchOutput> {
    if (!isPlainObject(input)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "body_must_be_object" });
    }
    const allowedCreateKeys = new Set(["seats", "plugins", "preset", "config"]);
    for (const key of Object.keys(input)) {
      if (key === "seed") {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "client_seed_forbidden" });
      }
      if (!allowedCreateKeys.has(key)) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "unknown_field", field: key });
      }
    }
    if (!Array.isArray(input.seats) || input.seats.length === 0) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "seats_required" });
    }
    const seats: Seat[] = [];
    const seen = new Set<string>();
    for (const s of input.seats) {
      if (typeof s !== "string" || s.length === 0 || seen.has(s)) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_seats" });
      }
      seen.add(s);
      seats.push(s);
    }

    let plugins: string[];
    if (input.plugins !== undefined) {
      if (!Array.isArray(input.plugins) || input.plugins.length === 0 || !input.plugins.every((p) => typeof p === "string")) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_plugins" });
      }
      plugins = input.plugins as string[];
    } else {
      const defaults = this.registry.getDefaultPlugins();
      if (defaults.length === 0) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "plugins_required" });
      }
      plugins = [...defaults];
    }

    let presetInput: string | ConfigLayer | null = null;
    if (input.preset !== undefined && input.preset !== null) {
      if (typeof input.preset !== "string" && !isPlainObject(input.preset)) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_preset" });
      }
      presetInput = input.preset as string | ConfigLayer;
    }

    let matchConfig: ConfigLayer | null = null;
    if (input.config !== undefined && input.config !== null) {
      if (!isPlainObject(input.config)) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_config" });
      }
      matchConfig = input.config as unknown as ConfigLayer;
    }

    let ruleset: Ruleset;
    let resolvedPreset: ConfigLayer | null;
    try {
      const resolved = this.registry.resolve(plugins, { preset: presetInput, match: matchConfig });
      ruleset = resolved.ruleset;
      resolvedPreset = resolved.resolvedPreset;
    } catch (err) {
      if (err instanceof ServerError) throw err;
      if (err instanceof KernelError || err instanceof RuleViolation) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: err.code }, { engineError: toErrorInfo(err) as unknown as Json });
      }
      throw err;
    }

    const matchId = this.idGen.id("m");
    const seed = this.idGen.secret(32);
    const now = this.clock.now();

    let started: ReturnType<typeof startMatch>;
    try {
      started = startMatch(ruleset, { matchId, seats, seed }, this.matchOptions);
    } catch (err) {
      if (err instanceof KernelError || err instanceof RuleViolation) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: err.code }, { engineError: toErrorInfo(err) as unknown as Json });
      }
      throw err;
    }

    const joinCodes: Record<Seat, string> = {};
    const seatJoinCodeHashes: Record<Seat, string> = {};
    for (const seat of seats) {
      const code = this.idGen.secret(24);
      joinCodes[seat] = code;
      seatJoinCodeHashes[seat] = sha256Hex(code);
    }

    const stateHash = hashData(started.match.committed as unknown as Json);
    const initialEvents = buildSeatEventDrafts(seats, 0, started.events, [], false, null);

    const matchRow: MatchRow = {
      id: matchId,
      rulesetHash: ruleset.hash,
      plugins: [...plugins],
      preset: resolvedPreset ? (cloneData(resolvedPreset as unknown as Json, "preset") as unknown as ConfigLayer) : null,
      matchConfig: matchConfig ? (cloneData(matchConfig as unknown as Json, "config") as unknown as ConfigLayer) : null,
      seed,
      seats: [...seats],
      version: 0,
      finished: started.match.committed.status.finished,
      createdAt: now,
      updatedAt: now,
    };

    return this.lock.run(matchId, () => {
      this.store.createMatch({
        match: matchRow,
        seatJoinCodeHashes,
        initialSnapshot: {
          matchId,
          version: 0,
          state: started.match.committed,
          stateHash,
          createdAt: now,
        },
        initialEvents,
      });

      this.cacheSet(matchId, {
        row: matchRow,
        ruleset,
        record: started.match,
        resolutionId: null,
        actionCommandId: null,
        resolutionCreatedAt: null,
      });

      return {
        matchId,
        rulesetHash: ruleset.hash,
        version: 0,
        seats: [...seats],
        joinCodes,
      };
    });
  }

  async joinMatch(matchId: string, input: unknown): Promise<JoinMatchOutput> {
    if (!isPlainObject(input)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "body_must_be_object" });
    }
    assertAllowedKeys(input, new Set(["joinCode"]));
    if (typeof input.joinCode !== "string" || input.joinCode.length === 0) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "join_code_required" });
    }
    const existing = this.store.getMatch(matchId);
    if (!existing) {
      throw new ServerError("MATCH_NOT_FOUND", 404, { matchId });
    }

    const token = this.idGen.secret(32);
    const tokenHash = sha256Hex(token);
    const joinCodeHash = sha256Hex(input.joinCode);
    const now = this.clock.now();

    const seat = this.store.claimJoinCode(matchId, joinCodeHash, tokenHash, now);
    if (!seat) {
      throw new ServerError("INVALID_JOIN_CODE", 401);
    }

    return { matchId, seat, token };
  }

  authenticate(matchId: string, authorizationHeader: string | undefined): Seat {
    if (!authorizationHeader) {
      throw new ServerError("UNAUTHORIZED", 401);
    }
    const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader.trim());
    if (!match || !match[1]) {
      throw new ServerError("UNAUTHORIZED", 401);
    }
    const tokenHash = sha256Hex(match[1]);
    const res = this.store.authenticateSeat(matchId, tokenHash);
    if (res.kind === "ok") return res.seat;
    if (res.kind === "forbidden") {
      throw new ServerError("FORBIDDEN", 403);
    }
    throw new ServerError("UNAUTHORIZED", 401);
  }

  async getMatchState(matchId: string, seat: Seat): Promise<MatchSnapshotPayload> {
    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);
      const streamSeq = this.store.getLatestStreamSeq(matchId, seat);
      return this.buildSnapshotPayload(loaded, seat, streamSeq);
    });
  }

  /**
   * The spectator projection: only what every player can see, with no legal actions. Any seat
   * of the match may read it, for example to show the table to someone who has no seat.
   * `streamSeq` is the committed version, since a spectator has no seat stream.
   */
  async getPublicState(matchId: string): Promise<MatchSnapshotPayload> {
    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);
      const version = loaded.record.committed.version;
      return {
        version,
        streamSeq: version,
        view: matchView(loaded.ruleset, loaded.record, null, this.matchOptions),
        legalActions: [],
        resolution: null,
      };
    });
  }

  async validateMatchAction(matchId: string, seat: Seat, input: unknown): Promise<ValidationResult> {
    if (!isPlainObject(input)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "body_must_be_object" });
    }
    assertAllowedKeys(input, new Set(["action"]));
    if (!isPlainObject(input.action)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "action_required" });
    }
    const rawAction = input.action;
    if (typeof rawAction.type !== "string" || rawAction.type.length === 0) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "action_type_required" });
    }
    if (rawAction.seat !== undefined && rawAction.seat !== seat) {
      throw new ServerError("FORBIDDEN", 403, { reason: "seat_mismatch" });
    }
    const normalizedAction: Action = {
      ...(cloneRequestData(rawAction, "action") as Record<string, Json>),
      type: rawAction.type,
      seat,
    };
    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);
      return validateAction(loaded.ruleset, loaded.record, normalizedAction, this.matchOptions);
    });
  }

  async executeCommand(matchId: string, seat: Seat, input: unknown): Promise<CommandHttpResult> {
    const parsed = this.parseCommandInput(seat, input);

    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);

      // 1. Idempotency check keyed strictly on (match_id, seat, command_id) BEFORE cursor checks.
      const existing = this.store.getCommandResult(matchId, seat, parsed.commandId);
      if (existing) {
        if (existing.requestHash !== parsed.requestHash) {
          throw new ServerError("COMMAND_ID_REUSED", 409, { commandId: parsed.commandId });
        }
        return {
          statusCode: existing.statusCode,
          body: { ...existing.response, replayed: true },
        };
      }

      const now = this.clock.now();
      const committed = loaded.record.committed;
      const open = loaded.record.open;
      const currentCursor = this.currentResolutionCursor(loaded);

      // 2. Strict cursor / expectedVersion check (not stored in command_results; client retries).
      if (parsed.kind === "action") {
        if (open !== null || parsed.expectedVersion !== committed.version) {
          const streamSeq = this.store.getLatestStreamSeq(matchId, seat);
          throw new ServerError(
            "STALE_VERSION",
            409,
            open !== null ? { reason: "resolution_open" } : { expectedVersion: parsed.expectedVersion },
            {
              version: committed.version,
              streamSeq,
              resolution: currentCursor as unknown as Json,
            },
          );
        }
      } else {
        if (
          open === null ||
          loaded.resolutionId !== parsed.resolutionId ||
          open.pending.index !== parsed.choiceIndex
        ) {
          const streamSeq = this.store.getLatestStreamSeq(matchId, seat);
          throw new ServerError(
            "STALE_VERSION",
            409,
            { reason: "stale_resolution_cursor" },
            {
              version: committed.version,
              streamSeq,
              resolution: currentCursor as unknown as Json,
            },
          );
        }
      }

      // 3. Execute kernel step (pure in-memory; does not mutate loaded.record).
      const step =
        parsed.kind === "action"
          ? submit(loaded.ruleset, loaded.record, parsed.action, this.matchOptions)
          : answer(loaded.ruleset, loaded.record, seat, parsed.selected, this.matchOptions);

      const outcome = step.outcome;

      // 4. Persist atomically BEFORE updating cache or fanning out to EventBus/Notifier.
      if (outcome.status === "rejected") {
        const statusCode = outcome.error.code === "NOT_PENDING_CHOOSER" ? 403 : 422;
        const streamSeq = this.store.getLatestStreamSeq(matchId, seat);
        const response: Record<string, Json> = {
          error: outcome.error as unknown as Json,
          version: committed.version,
          streamSeq,
          resolution: currentCursor as unknown as Json,
        };
        this.store.saveCommandResult({
          matchId,
          seat,
          commandId: parsed.commandId,
          requestHash: parsed.requestHash,
          statusCode,
          response,
          createdAt: now,
        });
        return { statusCode, body: response };
      }

      if (outcome.status === "pending") {
        const nextOpen = step.match.open!;
        const resolutionId = loaded.resolutionId ?? this.idGen.id("res");
        const actionCommandId = loaded.actionCommandId ?? parsed.commandId;
        const resolutionCreatedAt = loaded.resolutionCreatedAt ?? now;
        const openRow: OpenResolutionRow = {
          matchId,
          resolutionId,
          actionCommandId,
          baseVersion: committed.version,
          choiceIndex: nextOpen.pending.index,
          action: nextOpen.action as Action,
          answers: nextOpen.answers.map((a) => [...a]),
          previewHash: computePreviewHash(nextOpen),
          previewCount: nextOpen.preview.length,
          createdAt: resolutionCreatedAt,
          updatedAt: now,
        };
        const seatEvents = buildSeatEventDrafts(
          loaded.row.seats,
          committed.version,
          outcome.newEvents,
          outcome.notices,
          true,
          resolutionId,
        );
        const cursor: ResolutionCursor = { resolutionId, choiceIndex: nextOpen.pending.index };
        const view = matchView(loaded.ruleset, step.match, seat, this.matchOptions);
        const legalActions = matchLegal(loaded.ruleset, step.match, seat, this.matchOptions);

        const persisted = this.store.persistPending({
          matchId,
          open: openRow,
          seatEvents,
          commandResult: {
            matchId,
            seat,
            commandId: parsed.commandId,
            requestHash: parsed.requestHash,
            statusCode: 200,
            createdAt: now,
          },
          buildResponse: (callerSeq) => ({
            version: committed.version,
            streamSeq: callerSeq,
            view: view as unknown as Json,
            legalActions: legalActions as unknown as Json,
            resolution: cursor as unknown as Json,
          }),
          now,
        });

        // Commit succeeded: update in-memory state, fan out, then notify offline chooser.
        loaded.record = step.match;
        loaded.resolutionId = resolutionId;
        loaded.actionCommandId = actionCommandId;
        loaded.resolutionCreatedAt = resolutionCreatedAt;

        this.fanOutStoredEvents(matchId, persisted.appendedEvents);
        this.notifyOfflineSeat(
          matchId,
          nextOpen.pending.seat,
          "choice_requested",
          committed.version,
          persisted.seatStreamSeqs,
          now,
        );

        return { statusCode: 200, body: persisted.savedResponse! };
      }

      if (outcome.status === "committed") {
        const newCommitted = step.match.committed;
        const newVersion = newCommitted.version;
        const stateHashAfter = hashData(newCommitted as unknown as Json);
        const committedAction: Action =
          parsed.kind === "action" ? parsed.action : (loaded.record.open!.action as Action);
        const committedAnswers: Answer[] =
          parsed.kind === "action"
            ? []
            : [...loaded.record.open!.answers.map((a) => [...a]), [...parsed.selected]];
        const actionCommandId = parsed.kind === "action" ? parsed.commandId : loaded.actionCommandId!;

        const commandRow: CommandLogRow = {
          seq: newVersion,
          commandId: actionCommandId,
          seat: committedAction.seat,
          action: committedAction,
          answers: committedAnswers,
          stateHashAfter,
          createdAt: now,
        };
        const seatEvents = buildSeatEventDrafts(
          loaded.row.seats,
          newVersion,
          outcome.newEvents,
          outcome.notices,
          false,
          loaded.resolutionId,
        );
        const view = matchView(loaded.ruleset, step.match, seat, this.matchOptions);
        const legalActions = matchLegal(loaded.ruleset, step.match, seat, this.matchOptions);

        const persisted = this.store.persistCommit({
          matchId,
          command: commandRow,
          snapshot: {
            matchId,
            version: newVersion,
            state: newCommitted,
            stateHash: stateHashAfter,
            createdAt: now,
          },
          finished: newCommitted.status.finished,
          seatEvents,
          commandResult: {
            matchId,
            seat,
            commandId: parsed.commandId,
            requestHash: parsed.requestHash,
            statusCode: 200,
            createdAt: now,
          },
          buildResponse: (callerSeq) => ({
            version: newVersion,
            streamSeq: callerSeq,
            view: view as unknown as Json,
            legalActions: legalActions as unknown as Json,
            resolution: null,
          }),
          now,
        });

        // Commit succeeded: update in-memory state, fan out, then notify offline seats.
        const prevRecord = loaded.record;
        loaded.record = step.match;
        loaded.resolutionId = null;
        loaded.actionCommandId = null;
        loaded.resolutionCreatedAt = null;
        loaded.row = {
          ...loaded.row,
          version: newVersion,
          finished: newCommitted.status.finished,
          updatedAt: now,
        };

        this.fanOutStoredEvents(matchId, persisted.appendedEvents);

        if (newCommitted.status.finished) {
          for (const s of loaded.row.seats) {
            this.notifyOfflineSeat(
              matchId,
              s,
              "game_finished",
              newVersion,
              persisted.seatStreamSeqs,
              now,
            );
          }
        } else {
          for (const s of loaded.row.seats) {
            if (s === seat) continue;
            this.notifyOfflineSeat(matchId, s, "your_turn", newVersion, persisted.seatStreamSeqs, now, () =>
              matchLegal(loaded.ruleset, prevRecord, s, this.matchOptions).length === 0 &&
              matchLegal(loaded.ruleset, step.match, s, this.matchOptions).length > 0,
            );
          }
        }

        return { statusCode: 200, body: persisted.savedResponse! };
      }

      // outcome.status === "voided"
      const incidentId = this.idGen.id("inc");
      const voidedResolutionId = loaded.resolutionId;
      const voidedAction: Action =
        parsed.kind === "action" ? parsed.action : (loaded.record.open!.action as Action);
      const voidedAnswers: Answer[] =
        parsed.kind === "action"
          ? []
          : [...loaded.record.open!.answers.map((a) => [...a]), [...parsed.selected]];

      const incident: IncidentRow = {
        id: incidentId,
        matchId,
        resolutionId: voidedResolutionId,
        baseVersion: committed.version,
        error: outcome.error,
        bundle: {
          rulesetHash: loaded.row.rulesetHash,
          commandId: parsed.commandId,
          seat,
          action: voidedAction as unknown as Json,
          answers: voidedAnswers as unknown as Json,
        },
        createdAt: now,
      };

      let callerView: Json | null = null;
      let callerLegal: Json | null = null;
      let projectionOk = false;
      try {
        callerView = matchView(loaded.ruleset, step.match, seat, this.matchOptions) as unknown as Json;
        callerLegal = matchLegal(loaded.ruleset, step.match, seat, this.matchOptions) as unknown as Json;
        projectionOk = true;
      } catch {
        // Post-void view/legal projection failed (e.g. faulting visibility/legal hook).
        // Still persist the void + incident and return an error-only 500 body.
      }

      const persisted = this.store.persistVoid({
        matchId,
        voidedResolutionId,
        incident,
        resyncSeats: loaded.row.seats,
        version: committed.version,
        error: outcome.error,
        commandResult: {
          matchId,
          seat,
          commandId: parsed.commandId,
          requestHash: parsed.requestHash,
          statusCode: 500,
          createdAt: now,
        },
        buildResponse: (callerSeq) => ({
          error: outcome.error as unknown as Json,
          resolutionVoided: true,
          incidentId,
          version: committed.version,
          streamSeq: callerSeq,
          ...(projectionOk ? { view: callerView!, legalActions: callerLegal! } : {}),
          resolution: null,
        }),
        now,
      });

      // Commit succeeded: restore committed-only in-memory state and fan out resync frames.
      loaded.record = step.match;
      loaded.resolutionId = null;
      loaded.actionCommandId = null;
      loaded.resolutionCreatedAt = null;

      this.fanOutResync(loaded, persisted.seatStreamSeqs, "resolution_voided", outcome.error);

      return { statusCode: 500, body: persisted.savedResponse! };
    });
  }

  /**
   * Atomically captures the initial snapshot / replay gap / resync frame AND
   * subscribes `listener` inside the per-match lock so clients never miss or
   * double-apply events.
   */
  async openStream(
    matchId: string,
    seat: Seat,
    lastEventIdRaw: string | undefined,
    listener: StreamListener,
  ): Promise<{ initialFrames: StreamFrame[]; unsubscribe: () => void }> {
    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);
      const headSeq = this.store.getLatestStreamSeq(matchId, seat);

      let initialFrames: StreamFrame[];
      const trimmed = lastEventIdRaw?.trim();
      if (!trimmed) {
        initialFrames = [
          {
            type: "snapshot",
            streamSeq: headSeq,
            data: this.buildSnapshotPayload(loaded, seat, headSeq),
          },
        ];
      } else if (!/^(0|[1-9][0-9]*)$/.test(trimmed)) {
        initialFrames = [
          {
            type: "resync",
            streamSeq: headSeq,
            data: {
              ...this.buildSnapshotPayload(loaded, seat, headSeq),
              reason: "stale_cursor",
            },
          },
        ];
      } else {
        const parsedId = Number(trimmed);
        if (!Number.isSafeInteger(parsedId) || parsedId > headSeq) {
          initialFrames = [
            {
              type: "resync",
              streamSeq: headSeq,
              data: {
                ...this.buildSnapshotPayload(loaded, seat, headSeq),
                reason: "stale_cursor",
              },
            },
          ];
        } else if (this.store.hasResyncAfter(matchId, seat, parsedId)) {
          initialFrames = [
            {
              type: "resync",
              streamSeq: headSeq,
              data: {
                ...this.buildSnapshotPayload(loaded, seat, headSeq),
                reason: "resolution_voided",
              },
            },
          ];
        } else {
          const rows = this.store.getSeatEventsAfter(matchId, seat, parsedId);
          initialFrames = rows.map(storedEventToFrame);
        }
      }

      const unsubscribe = this.eventBus.subscribe(matchId, seat, (frame) => {
        if (frame.streamSeq <= headSeq) return;
        listener(frame);
      });

      return { initialFrames, unsubscribe };
    });
  }

  /**
   * Participant-gated, finished-only match replay (§A8, §A9). Verifies
   * rulesetHash and every committed stateHashAfter outside MatchLock once the
   * immutable finished match data has been captured.
   */
  async getReplay(matchId: string, _seat: Seat): Promise<ReplayBundle> {
    const bundle = await this.captureReplay(matchId);
    // Fail closed on ruleset or state-hash drift before serving replay (outside MatchLock).
    verifyReplayBundle(this.registry, bundle, this.matchOptions);
    return bundle;
  }

  /**
   * Every position of a finished match as `seat` saw it, for watching the game back: the opening,
   * then the position after each committed command. It is gated and verified like getReplay, and
   * discloses no more than that bundle does.
   */
  async getReplayFrames(matchId: string, seat: Seat): Promise<ReplayFrames> {
    const bundle = await this.captureReplay(matchId);
    const frames: ReplayFrame[] = [];
    verifyReplayBundle(this.registry, bundle, this.matchOptions, (ruleset, state, command) => {
      frames.push({
        seq: command?.seq ?? 0,
        seat: command?.seat ?? null,
        action: command?.action ?? null,
        view: matchView(ruleset, { committed: state, open: null }, seat, this.matchOptions),
      });
    });
    return { matchId: bundle.matchId, viewer: seat, status: bundle.status, frames };
  }

  /** Captures a finished match's immutable replay data under its MatchLock. */
  private captureReplay(matchId: string): Promise<ReplayBundle> {
    return this.lock.run(matchId, () => {
      const loaded = this.loadMatchUnlocked(matchId);
      if (!loaded.record.committed.status.finished) {
        throw new ServerError("MATCH_NOT_FINISHED", 409, { matchId });
      }
      const commands = this.store.getCommands(matchId);
      const finalStateHash = hashData(loaded.record.committed as unknown as Json);
      return {
        matchId: loaded.row.id,
        rulesetHash: loaded.row.rulesetHash,
        plugins: [...loaded.row.plugins],
        preset: loaded.row.preset,
        config: loaded.row.matchConfig,
        seats: [...loaded.row.seats],
        seed: loaded.row.seed,
        version: loaded.record.committed.version,
        status: {
          finished: loaded.record.committed.status.finished,
          winners: [...loaded.record.committed.status.winners],
          reason: loaded.record.committed.status.reason,
        },
        finalStateHash,
        commands: commands.map((c) => ({
          seq: c.seq,
          commandId: c.commandId,
          seat: c.seat,
          action: c.action,
          answers: c.answers,
          stateHashAfter: c.stateHashAfter,
        })),
      } satisfies ReplayBundle;
    });
  }

  async addPushSubscription(matchId: string, seat: Seat, input: unknown): Promise<PushSubscriptionRow> {
    if (!isPlainObject(input)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "body_must_be_object" });
    }
    assertAllowedKeys(input, new Set(["endpoint", "keys"]));
    const endpoint = validatePushEndpoint(input.endpoint);
    if (!isPlainObject(input.keys)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_push_subscription" });
    }
    const row: PushSubscriptionRow = {
      id: this.idGen.id("psub"),
      matchId,
      seat,
      endpoint,
      keys: cloneRequestData(input.keys, "keys") as Record<string, Json>,
      createdAt: this.clock.now(),
    };
    return this.store.upsertPushSubscription(row);
  }

  async removePushSubscription(matchId: string, seat: Seat, endpoint: string): Promise<{ removed: boolean }> {
    if (!endpoint) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "endpoint_required" });
    }
    return { removed: this.store.deletePushSubscription(matchId, seat, endpoint) };
  }

  getIncidents(matchId: string): IncidentRow[] {
    return this.store.getIncidents(matchId);
  }

  // -------------------------------------------------------------------------
  // Internals (always called inside MatchLock for the given matchId)
  // -------------------------------------------------------------------------

  private loadMatchUnlocked(matchId: string): LoadedMatch {
    const cached = this.cacheGet(matchId);
    if (cached) return cached;

    const row = this.store.getMatch(matchId);
    if (!row) {
      throw new ServerError("MATCH_NOT_FOUND", 404, { matchId });
    }

    // Fail closed with RULESET_MISMATCH if plugin is missing or hash changed.
    const ruleset = this.registry.resolveStrict(row.plugins, row.preset, row.matchConfig, row.rulesetHash);

    const committed = this.loadCommittedStateUnlocked(row, ruleset);
    const openRow = this.store.getOpenResolution(matchId);

    if (!openRow) {
      const loaded: LoadedMatch = {
        row,
        ruleset,
        record: { committed, open: null },
        resolutionId: null,
        actionCommandId: null,
        resolutionCreatedAt: null,
      };
      this.cacheSet(matchId, loaded);
      return loaded;
    }

    // Rehydrate open resolution via kernel reopen() and verify previewHash + previewCount (§A5, §A8).
    const reopened = reopen(ruleset, committed, openRow.action, openRow.answers, this.matchOptions);
    const actualOpen = reopened.match.open;
    const actualHash = actualOpen ? computePreviewHash(actualOpen) : null;
    const actualCount = actualOpen ? actualOpen.preview.length : null;

    const matches =
      openRow.baseVersion === committed.version &&
      reopened.outcome.status === "pending" &&
      actualOpen !== null &&
      actualHash === openRow.previewHash &&
      actualCount === openRow.previewCount &&
      actualOpen.pending.index === openRow.choiceIndex;

    if (matches && actualOpen) {
      const loaded: LoadedMatch = {
        row,
        ruleset,
        record: reopened.match,
        resolutionId: openRow.resolutionId,
        actionCommandId: openRow.actionCommandId,
        resolutionCreatedAt: openRow.createdAt,
      };
      this.cacheSet(matchId, loaded);
      return loaded;
    }

    // Fail closed on reopen drift: void open resolution, write incident, append resync markers.
    const now = this.clock.now();
    const driftError: ErrorInfo = {
      kind: "kernel",
      code: "NONDETERMINISM",
      params: { reason: "reopen_preview_drift" },
    };
    const incident: IncidentRow = {
      id: this.idGen.id("inc"),
      matchId,
      resolutionId: openRow.resolutionId,
      baseVersion: committed.version,
      error: driftError,
      bundle: {
        rulesetHash: row.rulesetHash,
        resolutionId: openRow.resolutionId,
        action: openRow.action as unknown as Json,
        answers: openRow.answers as unknown as Json,
        expectedPreviewHash: openRow.previewHash,
        actualPreviewHash: actualHash,
        expectedPreviewCount: openRow.previewCount,
        actualPreviewCount: actualCount,
        reopenOutcomeStatus: reopened.outcome.status,
      },
      createdAt: now,
    };

    const persisted = this.store.persistVoid({
      matchId,
      voidedResolutionId: openRow.resolutionId,
      incident,
      resyncSeats: row.seats,
      version: committed.version,
      error: driftError,
      now,
    });

    const loaded: LoadedMatch = {
      row,
      ruleset,
      record: { committed, open: null },
      resolutionId: null,
      actionCommandId: null,
      resolutionCreatedAt: null,
    };
    this.cacheSet(matchId, loaded);
    this.fanOutResync(loaded, persisted.seatStreamSeqs, "resolution_voided", driftError);
    return loaded;
  }

  private loadCommittedStateUnlocked(row: MatchRow, ruleset: Ruleset): KernelState {
    const snap = this.store.getLatestSnapshot(row.id);
    if (snap && snap.version === row.version) {
      const state = snap.state;
      if (
        snap.matchId !== row.id || state?.matchId !== row.id || state.version !== row.version ||
        state.status?.finished !== row.finished || !dataEqual(state.seats, row.seats) ||
        hashData(state as unknown as Json) !== snap.stateHash
      ) {
        throw new ServerError("STATE_CORRUPTED", 500, { matchId: row.id, version: row.version });
      }
      // Version zero precedes the first command. Later snapshots must agree
      // with the independent hash recorded when that command committed.
      if (row.version > 0) {
        const committedHash = this.store.getCommandStateHash
          ? this.store.getCommandStateHash(row.id, row.version)
          : this.store.getCommands(row.id).find((cmd) => cmd.seq === row.version)?.stateHashAfter;
        if (committedHash !== snap.stateHash) {
          throw new ServerError("STATE_CORRUPTED", 500, { matchId: row.id, version: row.version });
        }
      }
      return state;
    }

    // Rebuild from the authoritative log when the snapshot is missing or stale.
    const state = replayCommands(ruleset, row.id, row.seats, row.seed, this.store.getCommands(row.id), this.matchOptions);
    if (state.version !== row.version || state.status.finished !== row.finished) {
      throw new ServerError("STATE_CORRUPTED", 500, {
        matchId: row.id,
        expectedVersion: row.version,
        actualVersion: state.version,
      });
    }
    return state;
  }

  private currentResolutionCursor(loaded: LoadedMatch): ResolutionCursor | null {
    if (!loaded.record.open || !loaded.resolutionId) return null;
    return {
      resolutionId: loaded.resolutionId,
      choiceIndex: loaded.record.open.pending.index,
    };
  }

  private buildSnapshotPayload(loaded: LoadedMatch, seat: Seat, streamSeq: number): MatchSnapshotPayload {
    return {
      version: loaded.record.committed.version,
      streamSeq,
      view: matchView(loaded.ruleset, loaded.record, seat, this.matchOptions),
      legalActions: matchLegal(loaded.ruleset, loaded.record, seat, this.matchOptions),
      resolution: this.currentResolutionCursor(loaded),
    };
  }

  private parseCommandInput(
    seat: Seat,
    input: unknown,
  ):
    | { kind: "action"; commandId: string; expectedVersion: number; action: Action; requestHash: string }
    | { kind: "answer"; commandId: string; resolutionId: string; choiceIndex: number; selected: Answer; requestHash: string } {
    if (!isPlainObject(input)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "body_must_be_object" });
    }
    const commandId = input.commandId;
    if (typeof commandId !== "string" || commandId.length === 0 || commandId.length > MAX_COMMAND_ID_LEN) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_command_id" });
    }

    const hasActionFields = input.action !== undefined || input.expectedVersion !== undefined;
    const hasAnswerFields =
      input.resolutionId !== undefined || input.choiceIndex !== undefined || input.selected !== undefined;

    if (hasActionFields === hasAnswerFields) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "ambiguous_command_shape" });
    }

    if (hasActionFields) {
      assertAllowedKeys(input, new Set(["commandId", "expectedVersion", "action"]));
      if (!isNonNegInt(input.expectedVersion)) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_expected_version" });
      }
      if (!isPlainObject(input.action) || typeof input.action.type !== "string" || input.action.type.length === 0) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_action" });
      }
      if (input.action.seat !== undefined && input.action.seat !== seat) {
        throw new ServerError("FORBIDDEN", 403, { reason: "seat_mismatch" });
      }
      const action: Action = {
        ...(cloneRequestData(input.action, "action") as Record<string, Json>),
        type: input.action.type,
        seat,
      };
      const requestHash = hashData({
        kind: "action",
        expectedVersion: input.expectedVersion,
        action: action as unknown as Json,
      });
      return {
        kind: "action",
        commandId,
        expectedVersion: input.expectedVersion,
        action,
        requestHash,
      };
    }

    assertAllowedKeys(input, new Set(["commandId", "resolutionId", "choiceIndex", "selected"]));
    if (typeof input.resolutionId !== "string" || input.resolutionId.length === 0) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_resolution_id" });
    }
    if (!isNonNegInt(input.choiceIndex)) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_choice_index" });
    }
    if (!Array.isArray(input.selected) || !input.selected.every((x) => typeof x === "string")) {
      throw new ServerError("INVALID_REQUEST", 400, { reason: "invalid_selected" });
    }
    const selected = [...(input.selected as string[])];
    const requestHash = hashData({
      kind: "answer",
      resolutionId: input.resolutionId,
      choiceIndex: input.choiceIndex,
      selected,
    });
    return {
      kind: "answer",
      commandId,
      resolutionId: input.resolutionId,
      choiceIndex: input.choiceIndex,
      selected,
      requestHash,
    };
  }

  private publishFrame(matchId: string, seat: Seat, frame: StreamFrame): void {
    try {
      this.eventBus.publish(matchId, seat, frame);
    } catch {
      // Delivery is best effort. A reconnect can recover from the persisted stream.
    }
  }

  private fanOutStoredEvents(matchId: string, rows: readonly StoredSeatEvent[]): void {
    for (const row of rows) {
      this.publishFrame(matchId, row.seat, storedEventToFrame(row));
    }
  }

  private fanOutResync(
    loaded: LoadedMatch,
    seatStreamSeqs: Record<Seat, number>,
    reason: "resolution_voided" | "stale_cursor",
    error?: ErrorInfo,
  ): void {
    for (const seat of loaded.row.seats) {
      try {
        const streamSeq = seatStreamSeqs[seat] ?? this.store.getLatestStreamSeq(loaded.row.id, seat);
        const frame: StreamFrame = {
          type: "resync",
          streamSeq,
          data: {
            ...this.buildSnapshotPayload(loaded, seat, streamSeq),
            reason,
            ...(error ? { error } : {}),
          },
        };
        this.publishFrame(loaded.row.id, seat, frame);
      } catch {
        // Isolate per-seat projection/delivery errors so remaining seats still resync
        // and already-persisted voids never fail the HTTP response.
      }
    }
  }

  private notifyOfflineSeat(
    matchId: string,
    seat: Seat,
    type: NotificationType,
    version: number,
    seatStreamSeqs: Record<Seat, number>,
    at: string,
    shouldNotify?: () => boolean,
  ): void {
    if (this.notifier === DEFAULT_NOTIFIER) return;
    try {
      // All post-commit notification work, including plugin calls, is isolated per seat.
      if (this.eventBus.hasSubscribers(matchId, seat) || (shouldNotify && !shouldNotify())) return;
      const streamSeq = seatStreamSeqs[seat] ?? this.store.getLatestStreamSeq(matchId, seat);
      const result = this.notifier.notify({ matchId, seat, type, version, streamSeq, at });
      if (result && typeof (result as PromiseLike<void>).then === "function") {
        Promise.resolve(result).catch(() => {
          // Isolate async notifier rejections so they never trigger unhandledRejection crashes.
        });
      }
    } catch {
      // Isolate synchronous notifier failures from committed commands.
    }
  }
}
