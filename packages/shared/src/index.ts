/**
 * @debugmcp/shared - Shared interfaces, types, and utilities for MCP Debugger
 * 
 * This package provides the core abstractions and contracts used across
 * the MCP Debugger ecosystem, enabling language-specific debug adapters
 * to integrate seamlessly with the main debugger.
 * 
 * @packageDocumentation
 */

// ===== Core Interfaces =====

// Debug Adapter interfaces - Types
export type {
  // Main interface
  IDebugAdapter,
  
  // Validation
  ValidationResult,
  ValidationError,
  ValidationWarning,
  DependencyInfo,
  
  // State and configuration
  AdapterConfig,
  AdapterCommand,
  AdapterCapabilities,
  
  // Launch configurations
  GenericLaunchConfig,
  LaunchTransformContext,
  LaunchConfigDiagnostic,
  AttachFootprint,
  LanguageSpecificLaunchConfig,

  // Features
  FeatureRequirement,
  ExceptionBreakpointFilter,
  
  // Events
  AdapterEvents,
  
  // Migration
  ConfigMigration
} from './interfaces/debug-adapter.js';

// Debug Adapter interfaces - Values (enums and classes)
export {
  // State enum
  AdapterState,
  
  // Feature enum
  DebugFeature,
  
  // Error class and enum
  AdapterError,
  AdapterErrorCode
} from './interfaces/debug-adapter.js';

// Adapter Registry interfaces - Types
export type {
  // Main interfaces
  IAdapterRegistry,
  IAdapterFactory,
  
  // Configuration and metadata
  AdapterDependencies,
  AdapterMetadata,
  AdapterModes,
  AttachMechanism,
  AttachAddressing,
  AdapterInfo,
  AdapterManifestEntry,
  FactoryLoadResult,
  AdapterRegistryConfig,
  
  // Validation
  FactoryValidationResult,

  // Doctor presentation (issue #435)
  ToolchainComponent,
  ToolchainDescription,
  ToolchainTargets,
  DescribeToolchainOptions,

  // Utility types
  AdapterFactoryMap,
  ActiveAdapterMap
} from './interfaces/adapter-registry.js';

// Adapter Registry interfaces - Values
export {
  // Implementation helpers
  BaseAdapterFactory,
  LAUNCH_TARGET_COMMAND_KEYS,
  
  // Errors
  AdapterNotFoundError,
  FactoryValidationError,
  DuplicateRegistrationError,
  
  // Type guards
  isAdapterFactory,
  isAdapterRegistry
} from './interfaces/adapter-registry.js';

// External Dependencies - Types
export type {
  // Core interfaces
  IFileSystem,
  IChildProcess,
  IProcessManager,
  INetworkManager,
  IServer,
  ILogger,
  IProxyManager,
  IProxyManagerFactory,
  IEnvironment,
  
  // Dependency injection
  IDependencies,
  PartialDependencies,
  
  // Factories
  ILoggerFactory,
  IChildProcessFactory
} from './interfaces/external-dependencies.js';

// Process interfaces - Types
export type {
  // Core process interfaces
  IProcess,
  IProcessOptions,

  // Proxy process interfaces
  IProxyProcessLauncher,
  IProxyProcess
} from './interfaces/process-interfaces.js';

// ===== Models =====

// Model types
export type {
  // Launch arguments
  CustomLaunchRequestArguments,

  // Attach configurations
  GenericAttachConfig,
  LanguageSpecificAttachConfig,

  // Session types
  SessionConfig,
  Breakpoint,
  FunctionBreakpoint,
  DebugSession,
  DebugSessionInfo,
  SessionStopInfo,
  SessionStopExceptionInfo,
  ExceptionBreakMode,
  SessionOutputEntry,
  SessionFailureDiagnostics,
  AttachLocality,

  // Debug info types
  Variable,
  StackFrame,
  DebugLocation
} from './models/index.js';

// Model values (enums and functions)
export {
  // Enums
  DebugLanguage,
  SessionLifecycleState,
  ExecutionState,
  SessionState,
  ProcessIdentifierType,

  // State mapping functions
  isSessionTerminated,
  isSettledSessionState,
  isTerminalSessionState,
  mapLegacyState,
  mapToLegacyState
} from './models/index.js';

// ===== Factories =====

export { AdapterFactory } from './factories/adapter-factory.js';

// Adapter Policy interfaces and implementations
export type {
  AdapterPolicy,
  ProgramOutputContract,
  HotReloadArgs,
  LiveUpdatePolicy,
  LiveUpdateRequest,
  ProgramEndContext,
  ProgramEndExplanation,
  LogMessageVerdict,
  LogMessageChecker,
  LogMessageCheckerSpec,
  LogMessageCheckerReply,
  LogpointPolicy,
  LogpointGateContext,
  EngineExpressionRequest,
  EngineWireUnchecked,
  ChildSessionStrategy,
  AdapterSpecificState,
  CommandHandling,
  AdapterSpawnPayload,
  AdapterSpawnConfig,
  LocalVariableExtraction,
  HandshakeProxy,
  HandshakeContext,
  QueuedDapCommand,
  PendingStopContext,
  StepInFilterContext,
  UnboundBreakpointContext,
  StopTopFrameLine,
  GeneratedFileContext,
  GeneratedFileCandidate
} from './interfaces/adapter-policy.js';
export { BREAKPOINT_STOP_REASONS, USER_BREAK_REASONS } from './interfaces/adapter-policy.js';
export {
  DefaultAdapterPolicy,
  resolveExceptionFilters,
  launchTargetKeysOf,
  namesLaunchTarget,
  emptyLocalVariableExtraction,
  extractionFromScope,
  isAttachInitialStop
} from './interfaces/adapter-policy.js';
export { JsDebugAdapterPolicy, JS_SCOPE_KINDS } from './interfaces/adapter-policy-js.js';
export {
  JS_NODE_INTERNALS_SKIP,
  JS_NODE_MODULES_SKIP,
  resolveJsLaunchSkipFiles,
  jsLaunchBlackboxesNodeModules,
  jsLaunchSkipsNodeInternals,
  resolveJsLaunchSmartStep,
  resolveJsLaunchWorkspaceFolder,
  resolveJsPauseForSourceMap,
  isJsTranspiledProgram,
  jsRunnerProjectRoot
} from './interfaces/js-launch-defaults.js';
export type { JsLaunchSkipInputs, JsLaunchSourceMapInputs, JsLaunchWorkspaceOptions } from './interfaces/js-launch-defaults.js';
export { PythonAdapterPolicy } from './interfaces/adapter-policy-python.js';
export {
  PYTHON_LOGPOINT_CHECKER,
  PYTHON_LOGPOINT_CHECKER_SOURCE,
  checkPythonLogMessage,
  verdictFromCheckerAnswer
} from './interfaces/python-logpoint-check.js';
export { RubyAdapterPolicy } from './interfaces/adapter-policy-ruby.js';
export { RustAdapterPolicy } from './interfaces/adapter-policy-rust.js';
export { CppAdapterPolicy } from './interfaces/adapter-policy-cpp.js';
export {
  getLldbAttachBehavior,
  WITHHELD_BREAKPOINT_PREFIX,
  isWithheldBreakpointMessage,
  normalizeLldbBreakpoint,
  formatLldbWithheldReason,
  formatCppPrelaunchDeferredNote,
  codelldbVersionUncheckedNote,
  validateLldbCondition,
  validateLldbLogpoint,
  withholdLldbBreakpointFromWire,
  withholdLldbExpressionFromWire,
  withholdCobolBreakpointFromWire,
  validateCobolBreakpoint,
  REFUSED_EXPRESSION_PREFIX,
  formatLldbRefusedExpressionReason,
  LLDB_THREAD_PLACEHOLDERS,
  type LldbPolicyGuardOptions
} from './interfaces/lldb-policy-shared.js';
export * from './utils/cobol-expression.js';
export { parseCobolBreakpointCondition, type CobolComparison } from './interfaces/cobol-breakpoint-condition.js';
export { CobolAdapterPolicy, COBOL_SCOPE_NAMES, COBOL_RUNTIME_ERROR_FILTER } from './interfaces/adapter-policy-cobol.js';
export { DartAdapterPolicy, DART_LOCAL_SCOPE_NAMES, DART_BRIDGE_BASENAME, explainFlutterProgramEnd, parseFlutterDeviceMiss, splitFlutterBulletRow } from './interfaces/adapter-policy-dart.js';
export { DapFrameDecoder, encodeDapMessage } from './dap/dap-framing.js';
export type { DapFrameDecoderErrorContext, DapFrameDecoderOptions } from './dap/dap-framing.js';
export { GoAdapterPolicy } from './interfaces/adapter-policy-go.js';
export { JavaAdapterPolicy } from './interfaces/adapter-policy-java.js';
export { DotnetAdapterPolicy } from './interfaces/adapter-policy-dotnet.js';
export { MockAdapterPolicy } from './interfaces/adapter-policy-mock.js';
export { getPolicyForLanguage } from './interfaces/adapter-policy-map.js';

// DAP Client Behavior interfaces for adapter policies
export type {
  DapClientBehavior,
  DapClientContext,
  ReverseRequestResult,
  ChildSessionConfig,
  ParentStart
} from './interfaces/dap-client-behavior.js';
export {
  NO_DEBUG_TARGET_MARKER,
  buildNoDebugTargetError
} from './interfaces/dap-client-behavior.js';
export type { ChildReport, ChildAdoptionContract } from './interfaces/child-adoption.js';

// Adapter launch coordination helpers
export type { AdapterLaunchBarrier } from './interfaces/adapter-launch-barrier.js';

// FileSystem abstraction for dependency injection
export type { FileSystem } from './interfaces/filesystem.js';
export { NodeFileSystem, setDefaultFileSystem, getDefaultFileSystem } from './interfaces/filesystem.js';

// ===== Re-export VSCode Debug Protocol types for convenience =====
export type { DebugProtocol } from '@vscode/debugprotocol';

// ===== Logging-safety utilities =====
// Sanitization helpers shared by the server and adapter packages so that
// child-process output never reaches logs or tool errors unsanitized.
export {
  sanitizeEnvForLogging,
  sanitizePayloadForLogging,
  describeDapEventBodyForLog,
  sanitizeStderr,
  sanitizeStderrTail
} from './utils/env-sanitizer.js';
// Per-token labeled secret redaction for tool results (issue #237). The
// stderr sanitizer above derives its value corpus from this rule table.
export {
  SECRET_VALUE_RULES,
  SECRET_VALUE_ALTERNATION,
  REDACTION_NOTICE,
  redactSecretsInString,
  isSensitiveName,
  isTrivialValue,
  redactVariableValue,
  redactSecretsDeep,
  redactStopInfo,
  buildRedactionNotice
} from './utils/secret-redaction.js';
export type { SecretRule, RedactionHit, RedactionResult } from './utils/secret-redaction.js';
export { LineBuffer } from './utils/line-buffer.js';
export { deadline, DeadlineExpired, invalidDeadlineBudget, PARENT_GRACE_MS, systemClock } from './utils/deadline.js';
export type { Deadline, DeadlineEnd, DeadlineOptions, DeadlineSend, MonotonicClock } from './utils/deadline.js';
export { isLoopbackHost } from './utils/loopback-host.js';
export {
  whyNotOwnDirectory,
  whyNotOwnFile,
  ensureOwnDirectoryChain,
  createPrivateState,
  privateStateNotice,
  privateStatePath,
  isWindowsDeviceName,
  stemForDerivedName
} from './utils/private-dir.js';
export type { OwnershipOptions, OwnDirectoryChain, PrivateState, PrivateStateDirOptions } from './utils/private-dir.js';

// Places nobody named: PATH read without the working directory, fixed install locations, upward project discovery
export { findOnPath, findAllOnPath, findProgramOnPath, isBareCommandName, insidePackage, packageRootOf, pathDirectories, whichOnPath, whichOnPathSync, resolveCommand, knownDir, containerPath, unusedInstallHint } from './utils/tool-lookup.js';
export type { PathLookupOptions, KnownDirOptions, UnusedInstallHintOptions } from './utils/tool-lookup.js';
export { discoveryDirectories, isSharedDrop } from './utils/discovery-walk.js';
export type { DiscoveryOptions } from './utils/discovery-walk.js';
// Doctor-row helpers for IAdapterFactory.describeToolchain (issue #435).
export { toolchainComponent, normalizeToolchainDescription, probeWithinBudget } from './utils/toolchain-description.js';
// The shared toolchain version probe for validate() (issue #969).
export {
  runVersionProbe,
  VERSION_PROBE_TIMEOUT_MS,
  VERSION_PROBE_KILL_GRACE_MS,
  type VersionProbeOptions,
  type VersionProbeResult
} from './utils/version-probe.js';
export {
  isBreakpointId,
  askedLineOf,
  partitionUniqueLineBatch,
  type LineBatchConflict,
  type UniqueLineBatch,
  breakpointFileKeyOf,
  sameBreakpointFile,
  groupBreakpointsByFile,
  type BreakpointFileGroup,
  toSourceBreakpoint,
  toWireSourceBreakpoint,
  type BreakpointFields,
  toFunctionBreakpoint,
  type FunctionBreakpointFields,
  toInitialBreakpoint,
  type InitialBreakpoint
} from './utils/to-source-breakpoint.js';
export {
  JS_LOGPOINT_BINDING,
  JS_LOGPOINT_CLEAR,
  JS_LOGPOINT_DROPPED,
  JS_LOGPOINT_FLUSH,
  JS_LOGPOINT_QUEUE,
  JS_LOGPOINT_QUEUE_CHARS,
  JS_LOGPOINT_QUEUE_LIMIT,
  JS_LOGPOINT_UNBIND,
  parseJsLogMessage,
  validateJsLogpoint,
  compileJsLogpoint,
  type LogMessagePart,
  type CompiledJsLogpoint
} from './utils/js-logpoint.js';
export {
  CODELLDB_LOGPOINT_PORT_VERSION,
  CODELLDB_LOGPOINT_PORT_COMMIT,
  CODELLDB_VALID_FORMAT_SPECIFIERS,
  extractCodeLldbLogpointFields,
  resolveCodeLldbExpressionMode,
  evaluateCodeLldbLogpoint,
  checkCodeLldbLogpointMessage,
  validateCodeLldbLogpoint,
  evaluateCodeLldbCondition,
  validateCodeLldbCondition,
  resolveCodeLldbEvaluateDispatch,
  codelldbEvaluatePreparerInput,
  checkCodeLldbPreparedExpression,
  checkCodeLldbEvaluate,
  type CodeLldbConsoleMode,
  type CodeLldbEvaluateDispatch,
  type CodeLldbEvaluateFailure,
  type CodeLldbCheckOptions,
  type CodeLldbConditionDecision,
  type CodeLldbConditionFailure,
  type CodeLldbExpressionMode,
  type CodeLldbExpressionType,
  type CodeLldbLogpointDecision,
  type CodeLldbLogpointFailure
} from './utils/codelldb-logpoint.js';
export {
  clipUtf16,
  isRustAlphabetic,
  isRustWhitespace,
  isEcmaScriptTrimmed,
  trimRust,
  trimEcmaScript
} from './utils/engine-text.js';
export { normalizeProcessId } from './utils/process-id.js';
export { CODELLDB_UNICODE_VERSION } from './utils/codelldb-unicode-16.js';
export {
  ENGINE_EXPRESSION_COMMANDS,
  ENGINE_GUARD_REFUSED_FIELD,
  ENGINE_GUARD_UNCHECKED_ENTRIES_FIELD,
  ENGINE_GUARD_UNCHECKED_FIELD,
  UNCHECKED_NOTE_LIMIT,
  isEngineGuardRefusal,
  uncheckedNoteField,
  uncheckedNoteOf,
  guardFailureNote,
  runGuard,
  type GuardOutcome
} from './utils/guard-failure.js';
export {
  ENGINE_THREADS_UNLISTED_FIELD,
  readThreadList,
  threadsUnlistedOf,
  type ThreadListReading,
  type ThreadPlaceholder,
  type ThreadsUnlisted
} from './utils/thread-placeholders.js';
export { CODELLDB_DEEP_NESTING, codelldbDeepNestingNote, codelldbNestingDepth } from './utils/codelldb-nesting.js';
export {
  splitCobolLogMessage,
  cobolLogMessageFields,
  type CobolLogMessagePart
} from './utils/cobol-logpoint.js';
// Argv marker constants shared by spawn-time tagging and the startup orphan
// reapers (issues #343, #431).
export {
  PROXY_BOOTSTRAP_MARKER,
  JS_DEBUG_ADAPTER_MARKER,
  OWNER_PID_ARG_PREFIX,
  SESSION_ID_ARG_PREFIX
} from './utils/process-markers.js';
