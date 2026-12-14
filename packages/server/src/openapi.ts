export const OPENAPI_SPEC = {
  openapi: "3.1.0",
  info: {
    title: "Innovation Server API",
    version: "0.2.0",
    description:
      "Authoritative match server for the Innovation kernel (§A8–§A9): authenticated per-seat views, idempotent atomic command resolutions, per-seat redacted SSE streams, and finished-match replay verification.",
  },
  servers: [{ url: "/" }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "Opaque seat token returned by POST /matches/{id}/join, bound strictly to (match_id, token_hash).",
      },
    },
    parameters: {
      matchId: {
        name: "id",
        in: "path",
        required: true,
        schema: { type: "string", minLength: 1 },
      },
      lastEventId: {
        name: "Last-Event-ID",
        in: "header",
        required: false,
        description: "Seat-local monotonic streamSeq cursor for lossless SSE gap replay or resync.",
        schema: { type: "string", pattern: "^(0|[1-9][0-9]*)$" },
      },
    },
    schemas: {
      ErrorInfo: {
        type: "object",
        required: ["code", "params"],
        properties: {
          kind: { type: "string", enum: ["kernel", "rule", "server"] },
          code: { type: "string" },
          params: { type: "object", additionalProperties: true },
        },
      },
      ErrorResponse: {
        type: "object",
        required: ["error"],
        properties: {
          error: { $ref: "#/components/schemas/ErrorInfo" },
        },
        additionalProperties: true,
      },
      ResolutionCursor: {
        type: "object",
        required: ["resolutionId", "choiceIndex"],
        properties: {
          resolutionId: { type: "string" },
          choiceIndex: { type: "integer", minimum: 0 },
        },
      },
      MatchStatus: {
        type: "object",
        required: ["finished", "winners", "reason"],
        properties: {
          finished: { type: "boolean" },
          winners: { type: "array", items: { type: "string" } },
          reason: { type: ["string", "null"] },
        },
      },
      PileView: {
        type: "object",
        required: ["zone", "attrs"],
        properties: {
          zone: { type: "string" },
          seat: { type: "string" },
          key: { type: "string" },
          count: { type: "integer", minimum: 0 },
          cards: { type: "array", items: { type: "string" } },
          backs: { type: "array", items: { type: "object", additionalProperties: true } },
          attrs: { type: "object", additionalProperties: true },
        },
      },
      PendingChoiceView: {
        oneOf: [
          {
            type: "object",
            required: ["own", "index", "seat", "prompt", "params", "options", "min", "max", "ordered"],
            properties: {
              own: { const: true },
              index: { type: "integer", minimum: 0 },
              seat: { type: "string" },
              prompt: { type: "string" },
              params: { type: "object", additionalProperties: true },
              options: {
                type: "array",
                items: {
                  type: "object",
                  required: ["id", "enabled"],
                  properties: {
                    id: { type: "string" },
                    enabled: { type: "boolean" },
                  },
                },
              },
              min: { type: "integer", minimum: 0 },
              max: { type: "integer", minimum: 0 },
              ordered: { type: "boolean" },
            },
          },
          {
            type: "object",
            required: ["own", "seat", "prompt", "index"],
            properties: {
              own: { const: false },
              seat: { type: "string" },
              prompt: { type: "string" },
              index: { type: "integer", minimum: 0 },
            },
          },
        ],
      },
      MatchView: {
        type: "object",
        required: ["matchId", "version", "viewer", "seats", "status", "piles", "store", "provisional", "pending"],
        properties: {
          matchId: { type: "string" },
          version: { type: "integer", minimum: 0 },
          viewer: { type: ["string", "null"] },
          seats: { type: "array", items: { type: "string" } },
          status: { $ref: "#/components/schemas/MatchStatus" },
          piles: { type: "array", items: { $ref: "#/components/schemas/PileView" } },
          store: { type: "object", additionalProperties: true },
          provisional: { type: "boolean" },
          pending: {
            oneOf: [{ $ref: "#/components/schemas/PendingChoiceView" }, { type: "null" }],
          },
        },
      },
      MatchSnapshotResponse: {
        type: "object",
        required: ["version", "streamSeq", "view", "legalActions", "resolution"],
        properties: {
          version: { type: "integer", minimum: 0 },
          streamSeq: { type: "integer", minimum: 0 },
          view: { $ref: "#/components/schemas/MatchView" },
          legalActions: { type: "array", items: {} },
          resolution: {
            oneOf: [{ $ref: "#/components/schemas/ResolutionCursor" }, { type: "null" }],
          },
          replayed: { type: "boolean" },
        },
      },
      CreateMatchRequest: {
        type: "object",
        required: ["seats"],
        properties: {
          seats: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
          plugins: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
          preset: {
            oneOf: [{ type: "string" }, { type: "object", additionalProperties: true }],
          },
          config: { type: "object", additionalProperties: true },
        },
        additionalProperties: false,
      },
      CreateMatchResponse: {
        type: "object",
        required: ["matchId", "rulesetHash", "version", "seats", "joinCodes"],
        properties: {
          matchId: { type: "string" },
          rulesetHash: { type: "string" },
          version: { type: "integer", minimum: 0 },
          seats: { type: "array", items: { type: "string" } },
          joinCodes: { type: "object", additionalProperties: { type: "string" } },
        },
      },
      JoinMatchRequest: {
        type: "object",
        required: ["joinCode"],
        properties: {
          joinCode: { type: "string", minLength: 1 },
        },
        additionalProperties: false,
      },
      JoinMatchResponse: {
        type: "object",
        required: ["matchId", "seat", "token"],
        properties: {
          matchId: { type: "string" },
          seat: { type: "string" },
          token: { type: "string" },
        },
      },
      ValidateActionRequest: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "object",
            required: ["type"],
            properties: {
              type: { type: "string", minLength: 1 },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      },
      ValidateActionResponse: {
        oneOf: [
          {
            type: "object",
            required: ["ok"],
            properties: { ok: { const: true } },
          },
          {
            type: "object",
            required: ["ok", "error"],
            properties: {
              ok: { const: false },
              error: { $ref: "#/components/schemas/ErrorInfo" },
            },
          },
        ],
      },
      ActionCommandRequest: {
        type: "object",
        required: ["commandId", "expectedVersion", "action"],
        properties: {
          commandId: { type: "string", minLength: 1, maxLength: 128 },
          expectedVersion: { type: "integer", minimum: 0 },
          action: {
            type: "object",
            required: ["type"],
            properties: {
              type: { type: "string", minLength: 1 },
            },
            additionalProperties: true,
          },
        },
        additionalProperties: false,
      },
      AnswerCommandRequest: {
        type: "object",
        required: ["commandId", "resolutionId", "choiceIndex", "selected"],
        properties: {
          commandId: { type: "string", minLength: 1, maxLength: 128 },
          resolutionId: { type: "string", minLength: 1 },
          choiceIndex: { type: "integer", minimum: 0 },
          selected: { type: "array", items: { type: "string" } },
        },
        additionalProperties: false,
      },
      CommandRequest: {
        oneOf: [
          { $ref: "#/components/schemas/ActionCommandRequest" },
          { $ref: "#/components/schemas/AnswerCommandRequest" },
        ],
      },
      StaleVersionResponse: {
        type: "object",
        required: ["error", "version", "streamSeq", "resolution"],
        properties: {
          error: { $ref: "#/components/schemas/ErrorInfo" },
          version: { type: "integer", minimum: 0 },
          streamSeq: { type: "integer", minimum: 0 },
          resolution: {
            oneOf: [{ $ref: "#/components/schemas/ResolutionCursor" }, { type: "null" }],
          },
        },
      },
      VoidedCommandResponse: {
        type: "object",
        required: ["error", "resolutionVoided", "incidentId", "version", "streamSeq", "resolution"],
        properties: {
          error: { $ref: "#/components/schemas/ErrorInfo" },
          resolutionVoided: { const: true },
          incidentId: { type: "string" },
          version: { type: "integer", minimum: 0 },
          streamSeq: { type: "integer", minimum: 0 },
          view: { $ref: "#/components/schemas/MatchView" },
          legalActions: { type: "array", items: {} },
          resolution: { type: "null" },
          replayed: { type: "boolean" },
        },
      },
      ReplayFrames: {
        type: "object",
        required: ["matchId", "viewer", "status", "frames"],
        properties: {
          matchId: { type: "string" },
          viewer: { type: "string" },
          status: { $ref: "#/components/schemas/MatchStatus" },
          frames: {
            type: "array",
            description: "The opening (seq 0), then the position after each committed command, seen by viewer",
            items: {
              type: "object",
              required: ["seq", "seat", "action", "view"],
              properties: {
                seq: { type: "integer", minimum: 0 },
                seat: { type: ["string", "null"] },
                action: { type: ["object", "null"], additionalProperties: true },
                view: { $ref: "#/components/schemas/MatchView" },
              },
            },
          },
        },
      },
      ReplayBundle: {
        type: "object",
        required: [
          "matchId",
          "rulesetHash",
          "plugins",
          "preset",
          "config",
          "seats",
          "seed",
          "version",
          "status",
          "finalStateHash",
          "commands",
        ],
        properties: {
          matchId: { type: "string" },
          rulesetHash: { type: "string" },
          plugins: { type: "array", items: { type: "string" } },
          preset: { type: ["object", "null"], additionalProperties: true },
          config: { type: ["object", "null"], additionalProperties: true },
          seats: { type: "array", items: { type: "string" } },
          seed: { type: "string" },
          version: { type: "integer", minimum: 0 },
          status: { $ref: "#/components/schemas/MatchStatus" },
          finalStateHash: { type: "string" },
          commands: {
            type: "array",
            items: {
              type: "object",
              required: ["seq", "commandId", "seat", "action", "answers", "stateHashAfter"],
              properties: {
                seq: { type: "integer", minimum: 1 },
                commandId: { type: "string" },
                seat: { type: "string" },
                action: { type: "object", additionalProperties: true },
                answers: { type: "array", items: { type: "array", items: { type: "string" } } },
                stateHashAfter: { type: "string" },
              },
            },
          },
        },
      },
      PushSubscriptionRequest: {
        type: "object",
        required: ["endpoint", "keys"],
        properties: {
          endpoint: { type: "string", format: "uri", minLength: 1, maxLength: 2048 },
          keys: { type: "object", additionalProperties: true },
        },
        additionalProperties: false,
      },
      PushSubscriptionResponse: {
        type: "object",
        required: ["id", "matchId", "seat", "endpoint", "keys", "createdAt"],
        properties: {
          id: { type: "string" },
          matchId: { type: "string" },
          seat: { type: "string" },
          endpoint: { type: "string" },
          keys: { type: "object", additionalProperties: true },
          createdAt: { type: "string" },
        },
      },
    },
  },
  paths: {
    "/health": {
      get: {
        operationId: "health",
        summary: "Server liveness check",
        responses: {
          "200": {
            description: "Server is healthy",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["status"],
                  properties: { status: { const: "ok" } },
                },
              },
            },
          },
        },
      },
    },
    "/openapi.json": {
      get: {
        operationId: "getOpenApi",
        summary: "OpenAPI 3.1 specification document",
        responses: {
          "200": {
            description: "OpenAPI 3.1 JSON document",
            content: {
              "application/json": {
                schema: { type: "object", additionalProperties: true },
              },
            },
          },
        },
      },
    },
    "/matches": {
      post: {
        operationId: "createMatch",
        summary: "Create a match with server-generated secret seed and single-use hashed join codes",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CreateMatchRequest" },
            },
          },
        },
        responses: {
          "201": {
            description: "Match created",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/CreateMatchResponse" },
              },
            },
          },
          "400": {
            description: "Invalid request, plugin load error, rule conflict, or invalid config",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "413": {
            description: "Request body exceeds maxBodyBytes",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    },
    "/matches/{id}/join": {
      post: {
        operationId: "joinMatch",
        summary: "Atomically consume a single-use seat join code and mint an opaque Bearer token",
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/JoinMatchRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Seat joined",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/JoinMatchResponse" },
              },
            },
          },
          "400": {
            description: "Missing or malformed joinCode",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "401": {
            description: "Invalid or already-consumed join code",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "404": {
            description: "Match not found",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "413": {
            description: "Request body exceeds maxBodyBytes",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}": {
      get: {
        operationId: "getMatch",
        summary: "Atomically read seat view, legal actions, version, streamSeq, and resolution cursor",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        responses: {
          "200": {
            description: "Seat-redacted match snapshot",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MatchSnapshotResponse" },
              },
            },
          },
          "401": {
            description: "Missing or invalid Bearer token",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Token does not belong to this match",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or server failure",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/public": {
      get: {
        operationId: "getPublicMatch",
        summary: "Spectator view: only public information, no legal actions; any seat token of the match may read it",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        responses: {
          "200": {
            description: "Public match snapshot (view.viewer is null, legalActions is empty)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MatchSnapshotResponse" },
              },
            },
          },
          "401": {
            description: "Missing or invalid Bearer token",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Token does not belong to this match",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or server failure",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/validate": {
      post: {
        operationId: "validateAction",
        summary: "Read-only client confirmation check for an action without mutating state",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/ValidateActionRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Validation outcome",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ValidateActionResponse" },
              },
            },
          },
          "400": {
            description: "Malformed request body",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden (wrong match or mismatched action.seat)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "413": {
            description: "Request body exceeds maxBodyBytes",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or server failure",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/commands": {
      post: {
        operationId: "submitCommand",
        summary: "Submit an idempotent player action or pending-choice answer",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/CommandRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Command committed or suspended at a pending decision (includes replayed: true on idempotent retry)",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/MatchSnapshotResponse" },
              },
            },
          },
          "400": {
            description: "Malformed command payload",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden (wrong match, mismatched action.seat, or NOT_PENDING_CHOOSER)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "COMMAND_ID_REUSED or STALE_VERSION",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { $ref: "#/components/schemas/StaleVersionResponse" },
                    { $ref: "#/components/schemas/ErrorResponse" },
                  ],
                },
              },
            },
          },
          "413": {
            description: "Request body exceeds maxBodyBytes",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "422": {
            description: "Rule violation (stored for idempotent replay)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "Voided resolution fault (stored for idempotent replay + incident recorded) or RULESET_MISMATCH",
            content: {
              "application/json": {
                schema: {
                  oneOf: [
                    { $ref: "#/components/schemas/VoidedCommandResponse" },
                    { $ref: "#/components/schemas/ErrorResponse" },
                  ],
                },
              },
            },
          },
        },
      },
    },
    "/matches/{id}/stream": {
      get: {
        operationId: "streamMatch",
        summary: "Authenticated per-seat SSE stream with monotonic streamSeq, snapshot, Last-Event-ID replay, and void resync",
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/matchId" },
          { $ref: "#/components/parameters/lastEventId" },
        ],
        responses: {
          "200": {
            description: "Server-Sent Events stream (`snapshot`, `event`, `notice`, `resync` frames with `id: <streamSeq>`)",
            content: {
              "text/event-stream": {
                schema: { type: "string" },
              },
            },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or server failure",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/replay": {
      get: {
        operationId: "getReplay",
        summary: "Participant-gated finished-match replay bundle (verifies rulesetHash and every stateHashAfter)",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        responses: {
          "200": {
            description: "Verified finished-match replay bundle",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReplayBundle" },
              },
            },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden (non-participant token)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "MATCH_NOT_FINISHED (refused mid-game to protect secret seed)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or REPLAY_DRIFT",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/replay/frames": {
      get: {
        operationId: "getReplayFrames",
        summary: "Participant-gated positions of a finished match, seen by the caller's seat, for watching it back",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        responses: {
          "200": {
            description: "The opening and the position after each committed command",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ReplayFrames" },
              },
            },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden (non-participant token)",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "409": {
            description: "MATCH_NOT_FINISHED",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "500": {
            description: "RULESET_MISMATCH or REPLAY_DRIFT",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
    "/matches/{id}/push-subscriptions": {
      post: {
        operationId: "upsertPushSubscription",
        summary: "Register or update an offline push subscription for the authenticated seat",
        security: [{ bearerAuth: [] }],
        parameters: [{ $ref: "#/components/parameters/matchId" }],
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/PushSubscriptionRequest" },
            },
          },
        },
        responses: {
          "200": {
            description: "Subscription stored",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PushSubscriptionResponse" },
              },
            },
          },
          "400": {
            description: "Invalid subscription payload",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "413": {
            description: "Request body exceeds maxBodyBytes",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
      delete: {
        operationId: "deletePushSubscription",
        summary: "Remove an offline push subscription for the authenticated seat",
        security: [{ bearerAuth: [] }],
        parameters: [
          { $ref: "#/components/parameters/matchId" },
          {
            name: "endpoint",
            in: "query",
            required: true,
            description: "HTTPS push subscription endpoint URL to remove",
            schema: { type: "string", format: "uri", minLength: 1 },
          },
        ],
        responses: {
          "200": {
            description: "Removal result",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["removed"],
                  properties: { removed: { type: "boolean" } },
                },
              },
            },
          },
          "400": {
            description: "Missing endpoint",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "401": {
            description: "Unauthorized",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
          "403": {
            description: "Forbidden",
            content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } },
          },
        },
      },
    },
  },
} as const;
