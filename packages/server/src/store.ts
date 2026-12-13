import { Database } from "bun:sqlite";
import type { Action, Answer, ConfigLayer, ErrorInfo, Json, KernelState, Seat } from "@innovation/engine";
import type {
  CommandLogRow,
  CommandResultRow,
  CreateMatchRecord,
  IncidentRow,
  MatchRow,
  MatchStore,
  OpenResolutionRow,
  PersistCommitStep,
  PersistPendingStep,
  PersistStepResult,
  PersistVoidStep,
  PushSubscriptionRow,
  SeatEventDraft,
  SnapshotRow,
  StoredSeatEvent,
  StoredSeatFrameType,
} from "./ports.js";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  ruleset_hash TEXT NOT NULL,
  plugins_json TEXT NOT NULL,
  preset_json TEXT,
  match_config_json TEXT,
  seed TEXT NOT NULL,
  seats_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  finished INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seats (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seat TEXT NOT NULL,
  join_code_hash TEXT,
  token_hash TEXT UNIQUE,
  joined_at TEXT,
  PRIMARY KEY (match_id, seat)
);
CREATE INDEX IF NOT EXISTS idx_seats_token_hash ON seats(token_hash);
CREATE INDEX IF NOT EXISTS idx_seats_match_join_code ON seats(match_id, join_code_hash);

CREATE TABLE IF NOT EXISTS commands (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  seat TEXT NOT NULL,
  action_json TEXT NOT NULL,
  answers_json TEXT NOT NULL,
  state_hash_after TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seq)
);

CREATE TABLE IF NOT EXISTS open_resolutions (
  match_id TEXT PRIMARY KEY REFERENCES matches(id) ON DELETE CASCADE,
  resolution_id TEXT NOT NULL,
  action_command_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  choice_index INTEGER NOT NULL,
  action_json TEXT NOT NULL,
  answers_json TEXT NOT NULL,
  preview_hash TEXT NOT NULL,
  preview_count INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS command_results (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seat TEXT NOT NULL,
  command_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seat, command_id)
);

CREATE TABLE IF NOT EXISTS events (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seat TEXT NOT NULL,
  stream_seq INTEGER NOT NULL,
  version INTEGER NOT NULL,
  frame_type TEXT NOT NULL,
  provisional INTEGER NOT NULL DEFAULT 0,
  resolution_id TEXT,
  voided INTEGER NOT NULL DEFAULT 0,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, seat, stream_seq)
);
CREATE INDEX IF NOT EXISTS idx_events_resolution ON events(match_id, resolution_id);

CREATE TABLE IF NOT EXISTS snapshots (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (match_id, version)
);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seat TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  keys_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (match_id, seat, endpoint)
);

CREATE TABLE IF NOT EXISTS incidents (
  id TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  resolution_id TEXT,
  base_version INTEGER NOT NULL,
  error_json TEXT NOT NULL,
  bundle_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export class SqliteMatchStore implements MatchStore {
  readonly db: Database;

  constructor(filename = ":memory:") {
    this.db = new Database(filename, { create: true, strict: false });
    if (filename !== ":memory:") {
      this.db.run("PRAGMA journal_mode = WAL");
    }
    this.db.run("PRAGMA foreign_keys = ON");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(SCHEMA_SQL);
  }

  private getCurrentSeatSeq(matchId: string, seat: Seat, cache: Map<Seat, number>): number {
    const cached = cache.get(seat);
    if (cached !== undefined) return cached;
    const row = this.db
      .query("SELECT COALESCE(MAX(stream_seq), 0) AS seq FROM events WHERE match_id = ? AND seat = ?")
      .get(matchId, seat) as { seq: number };
    const seq = Number(row.seq);
    cache.set(seat, seq);
    return seq;
  }

  private appendSeatEventsTx(
    matchId: string,
    drafts: readonly SeatEventDraft[],
    now: string,
    seqCache: Map<Seat, number>,
  ): StoredSeatEvent[] {
    const insertEvent = this.db.query(
      `INSERT INTO events (
         match_id, seat, stream_seq, version, frame_type, provisional, resolution_id, voided, payload_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    const appended: StoredSeatEvent[] = [];
    for (const draft of drafts) {
      const nextSeq = this.getCurrentSeatSeq(matchId, draft.seat, seqCache) + 1;
      seqCache.set(draft.seat, nextSeq);
      insertEvent.run(
        matchId,
        draft.seat,
        nextSeq,
        draft.version,
        draft.frameType,
        draft.provisional ? 1 : 0,
        draft.resolutionId,
        JSON.stringify(draft.payload),
        now,
      );
      appended.push({
        matchId,
        seat: draft.seat,
        streamSeq: nextSeq,
        version: draft.version,
        frameType: draft.frameType,
        provisional: draft.provisional,
        resolutionId: draft.resolutionId,
        voided: false,
        payload: draft.payload,
        createdAt: now,
      });
    }
    return appended;
  }

  private seatSeqMap(matchId: string, seats: Iterable<Seat>, seqCache: Map<Seat, number>): Record<Seat, number> {
    const out: Record<Seat, number> = {};
    for (const seat of seats) {
      out[seat] = this.getCurrentSeatSeq(matchId, seat, seqCache);
    }
    return out;
  }

  createMatch(input: CreateMatchRecord): PersistStepResult {
    const tx = this.db.transaction(() => {
      const { match, seatJoinCodeHashes, initialSnapshot, initialEvents } = input;
      this.db
        .query(
          `INSERT INTO matches (
             id, ruleset_hash, plugins_json, preset_json, match_config_json,
             seed, seats_json, version, finished, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          match.id,
          match.rulesetHash,
          JSON.stringify(match.plugins),
          match.preset === null ? null : JSON.stringify(match.preset),
          match.matchConfig === null ? null : JSON.stringify(match.matchConfig),
          match.seed,
          JSON.stringify(match.seats),
          match.version,
          match.finished ? 1 : 0,
          match.createdAt,
          match.updatedAt,
        );

      const insertSeat = this.db.query(
        `INSERT INTO seats (match_id, seat, join_code_hash, token_hash, joined_at)
         VALUES (?, ?, ?, NULL, NULL)`,
      );
      for (const seat of match.seats) {
        insertSeat.run(match.id, seat, seatJoinCodeHashes[seat]!);
      }

      this.db
        .query(
          `INSERT INTO snapshots (match_id, version, state_json, state_hash, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(
          initialSnapshot.matchId,
          initialSnapshot.version,
          JSON.stringify(initialSnapshot.state),
          initialSnapshot.stateHash,
          initialSnapshot.createdAt,
        );

      const seqCache = new Map<Seat, number>();
      for (const seat of match.seats) seqCache.set(seat, 0);
      const appendedEvents = this.appendSeatEventsTx(match.id, initialEvents, match.createdAt, seqCache);
      return {
        appendedEvents,
        seatStreamSeqs: this.seatSeqMap(match.id, match.seats, seqCache),
      };
    });
    return tx.immediate();
  }

  getMatch(matchId: string): MatchRow | null {
    const row = this.db.query("SELECT * FROM matches WHERE id = ?").get(matchId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      id: String(row.id),
      rulesetHash: String(row.ruleset_hash),
      plugins: JSON.parse(String(row.plugins_json)) as string[],
      preset: row.preset_json === null ? null : (JSON.parse(String(row.preset_json)) as ConfigLayer),
      matchConfig: row.match_config_json === null ? null : (JSON.parse(String(row.match_config_json)) as ConfigLayer),
      seed: String(row.seed),
      seats: JSON.parse(String(row.seats_json)) as Seat[],
      version: Number(row.version),
      finished: Number(row.finished) === 1,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listOpenMatchIds(): string[] {
    const rows = this.db.query("SELECT match_id FROM open_resolutions ORDER BY created_at ASC").all() as Array<{
      match_id: string;
    }>;
    return rows.map((r) => r.match_id);
  }

  claimJoinCode(matchId: string, joinCodeHash: string, tokenHash: string, joinedAt: string): Seat | null {
    const row = this.db
      .query(
        `UPDATE seats
         SET token_hash = ?, join_code_hash = NULL, joined_at = ?
         WHERE match_id = ? AND join_code_hash = ? AND token_hash IS NULL
         RETURNING seat`,
      )
      .get(tokenHash, joinedAt, matchId, joinCodeHash) as { seat: string } | null;
    return row ? row.seat : null;
  }

  authenticateSeat(
    matchId: string,
    tokenHash: string,
  ): { kind: "ok"; seat: Seat } | { kind: "forbidden" } | { kind: "unauthorized" } {
    const exact = this.db
      .query("SELECT seat FROM seats WHERE match_id = ? AND token_hash = ?")
      .get(matchId, tokenHash) as { seat: string } | null;
    if (exact) return { kind: "ok", seat: exact.seat };

    const other = this.db.query("SELECT 1 AS found FROM seats WHERE token_hash = ? LIMIT 1").get(tokenHash) as {
      found: number;
    } | null;
    if (other) return { kind: "forbidden" };
    return { kind: "unauthorized" };
  }

  getLatestSnapshot(matchId: string): SnapshotRow | null {
    const row = this.db
      .query("SELECT * FROM snapshots WHERE match_id = ? ORDER BY version DESC LIMIT 1")
      .get(matchId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      matchId: String(row.match_id),
      version: Number(row.version),
      state: JSON.parse(String(row.state_json)) as KernelState,
      stateHash: String(row.state_hash),
      createdAt: String(row.created_at),
    };
  }

  getOpenResolution(matchId: string): OpenResolutionRow | null {
    const row = this.db
      .query("SELECT * FROM open_resolutions WHERE match_id = ?")
      .get(matchId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      matchId: String(row.match_id),
      resolutionId: String(row.resolution_id),
      actionCommandId: String(row.action_command_id),
      baseVersion: Number(row.base_version),
      choiceIndex: Number(row.choice_index),
      action: JSON.parse(String(row.action_json)) as Action,
      answers: JSON.parse(String(row.answers_json)) as Answer[],
      previewHash: String(row.preview_hash),
      previewCount: Number(row.preview_count),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  getCommandStateHash(matchId: string, seq: number): string | null {
    const row = this.db
      .query("SELECT state_hash_after FROM commands WHERE match_id = ? AND seq = ?")
      .get(matchId, seq) as { state_hash_after: string } | null;
    return row?.state_hash_after ?? null;
  }

  getCommands(matchId: string): CommandLogRow[] {
    const rows = this.db
      .query("SELECT * FROM commands WHERE match_id = ? ORDER BY seq ASC")
      .all(matchId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      seq: Number(row.seq),
      commandId: String(row.command_id),
      seat: String(row.seat),
      action: JSON.parse(String(row.action_json)) as Action,
      answers: JSON.parse(String(row.answers_json)) as Answer[],
      stateHashAfter: String(row.state_hash_after),
      createdAt: String(row.created_at),
    }));
  }

  getCommandResult(matchId: string, seat: Seat, commandId: string): CommandResultRow | null {
    const row = this.db
      .query("SELECT * FROM command_results WHERE match_id = ? AND seat = ? AND command_id = ?")
      .get(matchId, seat, commandId) as Record<string, unknown> | null;
    if (!row) return null;
    return {
      matchId: String(row.match_id),
      seat: String(row.seat),
      commandId: String(row.command_id),
      requestHash: String(row.request_hash),
      statusCode: Number(row.status_code),
      response: JSON.parse(String(row.response_json)) as Record<string, Json>,
      createdAt: String(row.created_at),
    };
  }

  saveCommandResult(row: CommandResultRow): void {
    this.db
      .query(
        `INSERT INTO command_results (
           match_id, seat, command_id, request_hash, status_code, response_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.matchId,
        row.seat,
        row.commandId,
        row.requestHash,
        row.statusCode,
        JSON.stringify(row.response),
        row.createdAt,
      );
  }

  persistPending(step: PersistPendingStep): PersistStepResult {
    const tx = this.db.transaction(() => {
      const { matchId, open, seatEvents, commandResult, buildResponse, now } = step;
      this.db
        .query(
          `INSERT INTO open_resolutions (
             match_id, resolution_id, action_command_id, base_version, choice_index,
             action_json, answers_json, preview_hash, preview_count, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(match_id) DO UPDATE SET
             resolution_id = excluded.resolution_id,
             action_command_id = excluded.action_command_id,
             base_version = excluded.base_version,
             choice_index = excluded.choice_index,
             action_json = excluded.action_json,
             answers_json = excluded.answers_json,
             preview_hash = excluded.preview_hash,
             preview_count = excluded.preview_count,
             updated_at = excluded.updated_at`,
        )
        .run(
          matchId,
          open.resolutionId,
          open.actionCommandId,
          open.baseVersion,
          open.choiceIndex,
          JSON.stringify(open.action),
          JSON.stringify(open.answers),
          open.previewHash,
          open.previewCount,
          open.createdAt,
          open.updatedAt,
        );

      const seqCache = new Map<Seat, number>();
      const appendedEvents = this.appendSeatEventsTx(matchId, seatEvents, now, seqCache);
      const callerSeq = this.getCurrentSeatSeq(matchId, commandResult.seat, seqCache);
      const savedResponse = buildResponse(callerSeq);

      this.saveCommandResult({
        ...commandResult,
        response: savedResponse,
      });

      const seats = new Set<Seat>([commandResult.seat, ...seatEvents.map((e) => e.seat)]);
      return {
        appendedEvents,
        seatStreamSeqs: this.seatSeqMap(matchId, seats, seqCache),
        savedResponse,
      };
    });
    return tx.immediate();
  }

  persistCommit(step: PersistCommitStep): PersistStepResult {
    const tx = this.db.transaction(() => {
      const { matchId, command, snapshot, finished, seatEvents, commandResult, buildResponse, now } = step;
      this.db
        .query(
          `INSERT INTO commands (
             match_id, seq, command_id, seat, action_json, answers_json, state_hash_after, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          matchId,
          command.seq,
          command.commandId,
          command.seat,
          JSON.stringify(command.action),
          JSON.stringify(command.answers),
          command.stateHashAfter,
          command.createdAt,
        );

      this.db.query("DELETE FROM open_resolutions WHERE match_id = ?").run(matchId);

      this.db
        .query("UPDATE matches SET version = ?, finished = ?, updated_at = ? WHERE id = ?")
        .run(snapshot.version, finished ? 1 : 0, now, matchId);

      this.db
        .query(
          `INSERT INTO snapshots (match_id, version, state_json, state_hash, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(match_id, version) DO UPDATE SET
             state_json = excluded.state_json,
             state_hash = excluded.state_hash,
             created_at = excluded.created_at`,
        )
        .run(
          snapshot.matchId,
          snapshot.version,
          JSON.stringify(snapshot.state),
          snapshot.stateHash,
          snapshot.createdAt,
        );

      // Keep only the latest snapshot per match (only ORDER BY version DESC LIMIT 1 is read).
      this.db
        .query("DELETE FROM snapshots WHERE match_id = ? AND version < ?")
        .run(matchId, snapshot.version);

      const seqCache = new Map<Seat, number>();
      const appendedEvents = this.appendSeatEventsTx(matchId, seatEvents, now, seqCache);
      const callerSeq = this.getCurrentSeatSeq(matchId, commandResult.seat, seqCache);
      const savedResponse = buildResponse(callerSeq);

      this.saveCommandResult({
        ...commandResult,
        response: savedResponse,
      });

      const seats = new Set<Seat>([commandResult.seat, ...seatEvents.map((e) => e.seat)]);
      return {
        appendedEvents,
        seatStreamSeqs: this.seatSeqMap(matchId, seats, seqCache),
        savedResponse,
      };
    });
    return tx.immediate();
  }

  persistVoid(step: PersistVoidStep): PersistStepResult {
    const tx = this.db.transaction(() => {
      const { matchId, voidedResolutionId, incident, resyncSeats, version, error, commandResult, buildResponse, now } =
        step;

      this.db.query("DELETE FROM open_resolutions WHERE match_id = ?").run(matchId);

      if (voidedResolutionId !== null) {
        this.db
          .query("UPDATE events SET voided = 1 WHERE match_id = ? AND resolution_id = ?")
          .run(matchId, voidedResolutionId);
      }

      this.db
        .query(
          `INSERT INTO incidents (id, match_id, resolution_id, base_version, error_json, bundle_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          incident.id,
          incident.matchId,
          incident.resolutionId,
          incident.baseVersion,
          JSON.stringify(incident.error),
          JSON.stringify(incident.bundle),
          incident.createdAt,
        );

      const resyncDrafts: SeatEventDraft[] = resyncSeats.map((seat) => ({
        seat,
        version,
        frameType: "resync",
        provisional: false,
        resolutionId: voidedResolutionId,
        payload: {
          reason: "resolution_voided",
          error: error as unknown as Json,
        },
      }));

      const seqCache = new Map<Seat, number>();
      const appendedEvents = this.appendSeatEventsTx(matchId, resyncDrafts, now, seqCache);

      let savedResponse: Record<string, Json> | undefined;
      if (commandResult && buildResponse) {
        const callerSeq = this.getCurrentSeatSeq(matchId, commandResult.seat, seqCache);
        savedResponse = buildResponse(callerSeq);
        this.saveCommandResult({
          ...commandResult,
          response: savedResponse,
        });
      }

      return {
        appendedEvents,
        seatStreamSeqs: this.seatSeqMap(matchId, resyncSeats, seqCache),
        ...(savedResponse !== undefined ? { savedResponse } : {}),
      };
    });
    return tx.immediate();
  }

  getLatestStreamSeq(matchId: string, seat: Seat): number {
    const row = this.db
      .query("SELECT COALESCE(MAX(stream_seq), 0) AS seq FROM events WHERE match_id = ? AND seat = ?")
      .get(matchId, seat) as { seq: number };
    return Number(row.seq);
  }

  getSeatEventsAfter(matchId: string, seat: Seat, afterStreamSeq: number): StoredSeatEvent[] {
    const rows = this.db
      .query(
        `SELECT * FROM events
         WHERE match_id = ? AND seat = ? AND stream_seq > ?
         ORDER BY stream_seq ASC`,
      )
      .all(matchId, seat, afterStreamSeq) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      matchId: String(row.match_id),
      seat: String(row.seat),
      streamSeq: Number(row.stream_seq),
      version: Number(row.version),
      frameType: String(row.frame_type) as StoredSeatFrameType,
      provisional: Number(row.provisional) === 1,
      resolutionId: row.resolution_id === null ? null : String(row.resolution_id),
      voided: Number(row.voided) === 1,
      payload: JSON.parse(String(row.payload_json)) as Json,
      createdAt: String(row.created_at),
    }));
  }

  hasResyncAfter(matchId: string, seat: Seat, afterStreamSeq: number): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS found FROM events
         WHERE match_id = ? AND seat = ? AND stream_seq > ? AND (frame_type = 'resync' OR voided = 1)
         LIMIT 1`,
      )
      .get(matchId, seat, afterStreamSeq) as { found: number } | null;
    return row !== null;
  }

  getIncidents(matchId: string): IncidentRow[] {
    const rows = this.db
      .query("SELECT * FROM incidents WHERE match_id = ? ORDER BY created_at ASC")
      .all(matchId) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      matchId: String(row.match_id),
      resolutionId: row.resolution_id === null ? null : String(row.resolution_id),
      baseVersion: Number(row.base_version),
      error: JSON.parse(String(row.error_json)) as ErrorInfo,
      bundle: JSON.parse(String(row.bundle_json)) as Json,
      createdAt: String(row.created_at),
    }));
  }

  upsertPushSubscription(sub: PushSubscriptionRow): PushSubscriptionRow {
    this.db
      .query(
        `INSERT INTO push_subscriptions (id, match_id, seat, endpoint, keys_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(match_id, seat, endpoint) DO UPDATE SET
           keys_json = excluded.keys_json`,
      )
      .run(sub.id, sub.matchId, sub.seat, sub.endpoint, JSON.stringify(sub.keys), sub.createdAt);
    const row = this.db
      .query("SELECT * FROM push_subscriptions WHERE match_id = ? AND seat = ? AND endpoint = ?")
      .get(sub.matchId, sub.seat, sub.endpoint) as Record<string, unknown>;
    return {
      id: String(row.id),
      matchId: String(row.match_id),
      seat: String(row.seat),
      endpoint: String(row.endpoint),
      keys: JSON.parse(String(row.keys_json)) as Record<string, Json>,
      createdAt: String(row.created_at),
    };
  }

  deletePushSubscription(matchId: string, seat: Seat, endpoint: string): boolean {
    const res = this.db
      .query("DELETE FROM push_subscriptions WHERE match_id = ? AND seat = ? AND endpoint = ?")
      .run(matchId, seat, endpoint);
    return res.changes > 0;
  }

  listPushSubscriptions(matchId: string, seat: Seat): PushSubscriptionRow[] {
    const rows = this.db
      .query("SELECT * FROM push_subscriptions WHERE match_id = ? AND seat = ? ORDER BY created_at ASC")
      .all(matchId, seat) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: String(row.id),
      matchId: String(row.match_id),
      seat: String(row.seat),
      endpoint: String(row.endpoint),
      keys: JSON.parse(String(row.keys_json)) as Record<string, Json>,
      createdAt: String(row.created_at),
    }));
  }

  close(): void {
    this.db.close();
  }
}
