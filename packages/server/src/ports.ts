import { randomBytes, randomUUID } from "node:crypto";
import {
  loadRuleset,
  type Action,
  type Answer,
  type ConfigLayer,
  type ErrorInfo,
  type Json,
  type KernelState,
  type LegalAction,
  type MatchStatus,
  type MatchView,
  type PluginBundle,
  type PluginPack,
  type RedactedEvent,
  type Ruleset,
  type Seat,
} from "@innovation/engine";
import { ServerError } from "./errors.js";

// ---------------------------------------------------------------------------
// Clock & IdGenerator ports (§A9)
// ---------------------------------------------------------------------------

export interface Clock {
  now(): string;
}

export class SystemClock implements Clock {
  now(): string {
    return new Date().toISOString();
  }
}

export interface IdGenerator {
  id(prefix?: string): string;
  secret(bytes?: number): string;
}

export class CryptoIdGenerator implements IdGenerator {
  id(prefix?: string): string {
    const raw = randomUUID().replace(/-/g, "");
    return prefix ? `${prefix}_${raw}` : raw;
  }

  secret(bytes = 32): string {
    return randomBytes(bytes).toString("hex");
  }
}

// ---------------------------------------------------------------------------
// PluginRegistry (injected, fail-closed on restart/replay)
// ---------------------------------------------------------------------------

export interface PluginRegistryOptions {
  plugins?: Iterable<PluginBundle>;
  presets?: Record<string, ConfigLayer>;
  /** Optional default plugin IDs used when `POST /matches` omits `plugins`. */
  defaultPlugins?: readonly string[];
}

export class PluginRegistry {
  private readonly plugins = new Map<string, PluginBundle>();
  private readonly presets = new Map<string, ConfigLayer>();
  private defaultPlugins: string[] = [];

  constructor(options: PluginRegistryOptions = {}) {
    if (options.plugins) {
      for (const bundle of options.plugins) {
        this.registerPlugin(bundle);
      }
    }
    if (options.presets) {
      for (const [name, layer] of Object.entries(options.presets)) {
        this.registerPreset(name, layer);
      }
    }
    if (options.defaultPlugins) {
      this.setDefaultPlugins(options.defaultPlugins);
    }
  }

  static fromPack(pack: PluginPack): PluginRegistry {
    return new PluginRegistry().registerPack(pack);
  }

  registerPlugin(bundle: PluginBundle): this {
    this.plugins.set(bundle.manifest.id, bundle);
    return this;
  }

  registerPreset(name: string, layer: ConfigLayer): this {
    this.presets.set(name, layer);
    return this;
  }

  registerPack(pack: PluginPack): this {
    for (const bundle of pack.plugins) {
      this.registerPlugin(bundle);
    }
    if (pack.presets) {
      for (const [name, layer] of Object.entries(pack.presets)) {
        this.registerPreset(name, layer);
      }
    }
    if (pack.defaultPlugins && pack.defaultPlugins.length > 0 && this.defaultPlugins.length === 0) {
      this.setDefaultPlugins(pack.defaultPlugins);
    }
    return this;
  }

  setDefaultPlugins(ids: readonly string[]): this {
    this.defaultPlugins = [...ids];
    return this;
  }

  getDefaultPlugins(): readonly string[] {
    return [...this.defaultPlugins];
  }

  hasPlugin(id: string): boolean {
    return this.plugins.has(id);
  }

  getPlugin(id: string): PluginBundle | undefined {
    return this.plugins.get(id);
  }

  listPlugins(): PluginBundle[] {
    return [...this.plugins.values()];
  }

  listPresets(): string[] {
    return [...this.presets.keys()];
  }

  getPreset(name: string): ConfigLayer | undefined {
    return this.presets.get(name);
  }

  /**
   * Resolves a Ruleset from plugin IDs plus optional preset (by registry name
   * or inline layer) and match config layer. Throws `ServerError` (`INVALID_REQUEST`)
   * on unknown plugin/preset when called for match creation, or caller can wrap
   * into `RULESET_MISMATCH` on restart/replay.
   */
  resolve(
    pluginIds: readonly string[],
    options: { preset?: string | ConfigLayer | null; match?: ConfigLayer | null } = {},
  ): { ruleset: Ruleset; resolvedPreset: ConfigLayer | null } {
    const bundles: PluginBundle[] = [];
    for (const id of pluginIds) {
      const bundle = this.plugins.get(id);
      if (!bundle) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "unknown_plugin", plugin: id });
      }
      bundles.push(bundle);
    }

    let resolvedPreset: ConfigLayer | null = null;
    if (typeof options.preset === "string") {
      const found = this.presets.get(options.preset);
      if (!found) {
        throw new ServerError("INVALID_REQUEST", 400, { reason: "unknown_preset", preset: options.preset });
      }
      resolvedPreset = found;
    } else if (options.preset && typeof options.preset === "object") {
      resolvedPreset = options.preset;
    }

    const ruleset = loadRuleset(bundles, {
      ...(resolvedPreset ? { preset: resolvedPreset } : {}),
      ...(options.match ? { match: options.match } : {}),
    });
    return { ruleset, resolvedPreset };
  }

  /**
   * Fail-closed ruleset resolution for match load, restart rehydration, and
   * replay verification. Any missing plugin, load failure, or hash mismatch
   * raises `RULESET_MISMATCH`.
   */
  resolveStrict(
    pluginIds: readonly string[],
    preset: ConfigLayer | null,
    matchConfig: ConfigLayer | null,
    expectedHash: string,
  ): Ruleset {
    let ruleset: Ruleset;
    try {
      ruleset = this.resolve(pluginIds, { preset, match: matchConfig }).ruleset;
    } catch {
      throw new ServerError("RULESET_MISMATCH", 500, { expectedHash });
    }
    if (ruleset.hash !== expectedHash) {
      throw new ServerError("RULESET_MISMATCH", 500, {
        expectedHash,
        actualHash: ruleset.hash,
      });
    }
    return ruleset;
  }
}

/** Returns an empty game-agnostic registry; register plugins or load a `PluginPack` explicitly. */
export function defaultPluginRegistry(): PluginRegistry {
  return new PluginRegistry();
}

// ---------------------------------------------------------------------------
// Client-facing DTOs & Stream frames (§A9)
// ---------------------------------------------------------------------------

export interface ResolutionCursor {
  resolutionId: string;
  choiceIndex: number;
}

export interface MatchSnapshotPayload {
  version: number;
  streamSeq: number;
  view: MatchView;
  legalActions: LegalAction[];
  resolution: ResolutionCursor | null;
}

export type StreamNotice =
  | { type: "resolution_committed"; version: number }
  | { type: "choice_requested"; seat: Seat; prompt: string; index: number; resolutionId: string }
  | { type: "resolution_voided"; error: ErrorInfo };

export type StreamFrame =
  | {
      type: "snapshot";
      streamSeq: number;
      data: MatchSnapshotPayload;
    }
  | {
      type: "event";
      streamSeq: number;
      data: {
        streamSeq: number;
        version: number;
        provisional: boolean;
        resolutionId: string | null;
        event: RedactedEvent;
      };
    }
  | {
      type: "notice";
      streamSeq: number;
      data: {
        streamSeq: number;
        version: number;
        provisional: boolean;
        resolutionId: string | null;
        notice: StreamNotice;
      };
    }
  | {
      type: "resync";
      streamSeq: number;
      data: MatchSnapshotPayload & {
        reason: "resolution_voided" | "stale_cursor";
        error?: ErrorInfo;
      };
    };

// ---------------------------------------------------------------------------
// EventBus port (§A9)
// ---------------------------------------------------------------------------

export type StreamListener = (frame: StreamFrame) => void;

export interface EventBus {
  subscribe(matchId: string, seat: Seat, listener: StreamListener): () => void;
  publish(matchId: string, seat: Seat, frame: StreamFrame): void;
  hasSubscribers(matchId: string, seat: Seat): boolean;
}

export class InMemoryEventBus implements EventBus {
  private readonly listeners = new Map<string, Set<StreamListener>>();

  private key(matchId: string, seat: Seat): string {
    return `${matchId}\0${seat}`;
  }

  subscribe(matchId: string, seat: Seat, listener: StreamListener): () => void {
    const k = this.key(matchId, seat);
    let set = this.listeners.get(k);
    if (!set) {
      set = new Set();
      this.listeners.set(k, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(k);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(k);
    };
  }

  publish(matchId: string, seat: Seat, frame: StreamFrame): void {
    const set = this.listeners.get(this.key(matchId, seat));
    if (!set) return;
    for (const listener of [...set]) {
      try {
        listener(frame);
      } catch {
        // Isolate a broken subscriber from other listeners.
      }
    }
  }

  hasSubscribers(matchId: string, seat: Seat): boolean {
    const set = this.listeners.get(this.key(matchId, seat));
    return set !== undefined && set.size > 0;
  }
}

// ---------------------------------------------------------------------------
// Notifier port (§A9)
// ---------------------------------------------------------------------------

export type NotificationType = "your_turn" | "choice_requested" | "game_finished";

/** Strictly carries no hidden information (§A9). */
export interface NotificationEvent {
  matchId: string;
  seat: Seat;
  type: NotificationType;
  version: number;
  streamSeq: number;
  at: string;
}

export interface Notifier {
  notify(event: NotificationEvent): void | Promise<void>;
}

export class NoopNotifier implements Notifier {
  notify(_event: NotificationEvent): void {
    // no-op
  }
}

// ---------------------------------------------------------------------------
// Persistence records & MatchStore port (§A8, §A9)
// ---------------------------------------------------------------------------

export interface MatchRow {
  id: string;
  rulesetHash: string;
  plugins: string[];
  preset: ConfigLayer | null;
  matchConfig: ConfigLayer | null;
  seed: string;
  seats: Seat[];
  version: number;
  finished: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface OpenResolutionRow {
  matchId: string;
  resolutionId: string;
  actionCommandId: string;
  baseVersion: number;
  choiceIndex: number;
  action: Action;
  answers: Answer[];
  previewHash: string;
  previewCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CommandLogRow {
  seq: number;
  commandId: string;
  seat: Seat;
  action: Action;
  answers: Answer[];
  stateHashAfter: string;
  createdAt: string;
}

export interface CommandResultRow {
  matchId: string;
  seat: Seat;
  commandId: string;
  requestHash: string;
  statusCode: number;
  response: Record<string, Json>;
  createdAt: string;
}

export type StoredSeatFrameType = "event" | "notice" | "resync";

export interface SeatEventDraft {
  seat: Seat;
  version: number;
  frameType: StoredSeatFrameType;
  provisional: boolean;
  resolutionId: string | null;
  payload: Json;
}

export interface StoredSeatEvent extends SeatEventDraft {
  matchId: string;
  streamSeq: number;
  voided: boolean;
  createdAt: string;
}

export interface SnapshotRow {
  matchId: string;
  version: number;
  state: KernelState;
  stateHash: string;
  createdAt: string;
}

export interface IncidentRow {
  id: string;
  matchId: string;
  resolutionId: string | null;
  baseVersion: number;
  error: ErrorInfo;
  bundle: Json;
  createdAt: string;
}

export interface PushSubscriptionRow {
  id: string;
  matchId: string;
  seat: Seat;
  endpoint: string;
  keys: Record<string, Json>;
  createdAt: string;
}

export interface ReplayBundle {
  matchId: string;
  rulesetHash: string;
  plugins: string[];
  preset: ConfigLayer | null;
  config: ConfigLayer | null;
  seats: Seat[];
  seed: string;
  version: number;
  status: MatchStatus;
  finalStateHash: string;
  commands: Array<{
    seq: number;
    commandId: string;
    seat: Seat;
    action: Action;
    answers: Answer[];
    stateHashAfter: string;
  }>;
}

/** One position of a finished match: the opening (seq 0), or the position after command `seq`. */
export interface ReplayFrame {
  seq: number;
  /** Who committed the command, or null for the opening. */
  seat: Seat | null;
  action: Action | null;
  view: MatchView;
}

export interface ReplayFrames {
  matchId: string;
  viewer: Seat;
  status: MatchStatus;
  frames: ReplayFrame[];
}

export interface CreateMatchRecord {
  match: MatchRow;
  seatJoinCodeHashes: Record<Seat, string>;
  initialSnapshot: SnapshotRow;
  initialEvents: SeatEventDraft[];
}

export interface PersistPendingStep {
  matchId: string;
  open: OpenResolutionRow;
  seatEvents: SeatEventDraft[];
  commandResult: Omit<CommandResultRow, "response">;
  buildResponse: (seatStreamSeq: number) => Record<string, Json>;
  now: string;
}

export interface PersistCommitStep {
  matchId: string;
  command: CommandLogRow;
  snapshot: SnapshotRow;
  finished: boolean;
  seatEvents: SeatEventDraft[];
  commandResult: Omit<CommandResultRow, "response">;
  buildResponse: (seatStreamSeq: number) => Record<string, Json>;
  now: string;
}

export interface PersistVoidStep {
  matchId: string;
  voidedResolutionId: string | null;
  incident: IncidentRow;
  resyncSeats: Seat[];
  version: number;
  error: ErrorInfo;
  commandResult?: Omit<CommandResultRow, "response">;
  buildResponse?: (seatStreamSeq: number) => Record<string, Json>;
  now: string;
}

export interface PersistStepResult {
  appendedEvents: StoredSeatEvent[];
  seatStreamSeqs: Record<Seat, number>;
  savedResponse?: Record<string, Json>;
}

export interface MatchStore {
  createMatch(input: CreateMatchRecord): PersistStepResult;
  getMatch(matchId: string): MatchRow | null;
  listOpenMatchIds(): string[];
  claimJoinCode(matchId: string, joinCodeHash: string, tokenHash: string, joinedAt: string): Seat | null;
  authenticateSeat(matchId: string, tokenHash: string): { kind: "ok"; seat: Seat } | { kind: "forbidden" } | { kind: "unauthorized" };

  getLatestSnapshot(matchId: string): SnapshotRow | null;
  getOpenResolution(matchId: string): OpenResolutionRow | null;
  getCommands(matchId: string): CommandLogRow[];
  /** Optional indexed lookup for validating a snapshot without reading the full log. */
  getCommandStateHash?(matchId: string, seq: number): string | null;
  getCommandResult(matchId: string, seat: Seat, commandId: string): CommandResultRow | null;
  saveCommandResult(row: CommandResultRow): void;

  persistPending(step: PersistPendingStep): PersistStepResult;
  persistCommit(step: PersistCommitStep): PersistStepResult;
  persistVoid(step: PersistVoidStep): PersistStepResult;

  getLatestStreamSeq(matchId: string, seat: Seat): number;
  getSeatEventsAfter(matchId: string, seat: Seat, afterStreamSeq: number): StoredSeatEvent[];
  hasResyncAfter(matchId: string, seat: Seat, afterStreamSeq: number): boolean;

  getIncidents(matchId: string): IncidentRow[];

  upsertPushSubscription(sub: PushSubscriptionRow): PushSubscriptionRow;
  deletePushSubscription(matchId: string, seat: Seat, endpoint: string): boolean;
  listPushSubscriptions(matchId: string, seat: Seat): PushSubscriptionRow[];

  close(): void;
}
