import { createHash } from "node:crypto";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { toErrorInfo, type ErrorInfo, type Json } from "@innovation/engine";

export type ServerErrorCode =
  | "INVALID_REQUEST"
  | "PAYLOAD_TOO_LARGE"
  | "UNAUTHORIZED"
  | "FORBIDDEN"
  | "INVALID_JOIN_CODE"
  | "MATCH_NOT_FOUND"
  | "COMMAND_ID_REUSED"
  | "STALE_VERSION"
  | "MATCH_NOT_FINISHED"
  | "RULESET_MISMATCH"
  | "REPLAY_DRIFT"
  | "STATE_CORRUPTED"
  | "INTERNAL_ERROR";

export class ServerError extends Error {
  readonly code: ServerErrorCode;
  readonly status: ContentfulStatusCode;
  readonly params: Record<string, Json>;
  readonly extra?: Record<string, Json>;

  constructor(
    code: ServerErrorCode,
    status: ContentfulStatusCode,
    params: Record<string, Json> = {},
    extra?: Record<string, Json>,
  ) {
    super(code);
    this.name = "ServerError";
    this.code = code;
    this.status = status;
    this.params = params;
    this.extra = extra;
  }

  toBody(): Record<string, Json> {
    return {
      error: { code: this.code, params: this.params },
      ...(this.extra ?? {}),
    };
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function engineErrorBody(err: unknown): { error: ErrorInfo } {
  return { error: toErrorInfo(err) };
}
