export {
  compileSchema,
  isSchemaProblem,
  mergeConfig,
  validate as validateConfig,
  type ConfigLayer,
  type ConfigLayerName,
  type ConfigProblem,
  type ConflictsConfig,
  type RulesetLayers,
  type SchemaNode,
  type SchemaProblem,
} from "./config.js";
export type { HookRef, InterceptorStages, SlotResolution } from "./conflicts.js";
export { canonicalJson, cloneData, dataEqual, hashData, type Json } from "./data.js";
export { KernelError, RuleViolation, toErrorInfo, type ErrorInfo, type KernelErrorCode } from "./errors.js";
export {
  answer,
  matchLegal,
  matchView,
  reopen,
  startMatch,
  submit,
  validateAction,
  type LegalAction,
  type MatchOptions,
  type MatchRecord,
  type MatchView,
  type Notice,
  type OpenResolution,
  type Outcome,
  type StepResult,
  type ValidationResult,
} from "./match.js";
export { chacha20Block, nextInt, nextUint32, seedToState, shuffleDeterministic } from "./rng.js";
export {
  extractPluginBundle,
  extractPluginPack,
  isPluginBundle,
  isPluginModule,
  isPluginPack,
  isPluginPackModule,
  type PluginModule,
  type PluginPack,
  type PluginPackModule,
} from "./discovery.js";
export { isApiCompatible, KERNEL_API_VERSION, loadRuleset, type HandlerRef, type LoadedPlugin, type Ruleset } from "./ruleset.js";
export {
  DEFAULT_BUDGETS,
  answerProblem,
  createMatch,
  legalActions,
  pileKey,
  resolve,
  type Ctx,
  type HostOptions,
  type MatchConfig,
  type OpCtx,
  type PileSnapshot,
  type PluginErrorReport,
  type ResolveOptions,
  type ResolveResult,
  type RunStats,
} from "./run.js";
export type * from "./types.js";
export { canSee, project, redactEvent, type KernelView, type PileView, type RedactedEvent } from "./view.js";
