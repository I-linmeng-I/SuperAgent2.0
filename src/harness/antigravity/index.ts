/**
 * Antigravity 执行层公开入口。
 */

export {
  createAntigravityClient as createHarnessClient,
  createAntigravityClient,
  type AntigravityClientOptions,
} from './client.js'
export {
  ANTIGRAVITY_INSTALL_HINT,
  resolveAntigravityLaunch,
  type AntigravityLaunchSpec,
  type ResolveAntigravityLaunchOptions,
} from './locate.js'
export {
  antigravityToolCallDetail,
  antigravityToolCommand,
  buildAntigravityAcpAgent,
  buildAntigravityAcpSystemPromptMeta,
  buildAntigravityHeadlessAgent,
  isAntigravityShellTool,
  isProviderSupportedByAntigravity,
  mapAntigravityEventToolName,
  mapAntigravityReasoningEffort,
  mapAntigravityToolList,
  mapAntigravityToolName,
  parseAntigravityModels,
  resolveAntigravityModel,
  splitAntigravityModel,
  type AntigravityAgentDefinition,
  type AntigravityModelSelection,
} from './options.js'
export {
  ANTIGRAVITY_ACP_METHODS,
  type AntigravityAcpUpdate,
  type AntigravityForkResult,
  type AntigravityHeadlessEvent,
  type AntigravityHeadlessResult,
  type AntigravityPromptResult,
  type AntigravitySessionNewResult,
} from './protocol.js'
export {
  AntigravityAcpTransport,
  AntigravityHeadlessProcess,
  buildAntigravityArgv,
  execAntigravityCommand,
  type AntigravityAcpTransportOptions,
  type AntigravityHeadlessExitInfo,
  type AntigravityHeadlessProcessOptions,
  type AntigravityNotificationListener,
  type AntigravityServerRequestHandler,
} from './transport.js'
export {
  buildAntigravityTurnPoints,
  createAntigravityHeadlessSession,
  createAntigravityServerRequestHandler,
  wrapAntigravityAcpSession,
  type AntigravityHeadlessSessionOptions,
  type AntigravityServerRequestHandlerOptions,
  type AntigravityTurnPointRecord,
  type WrapAntigravityAcpSessionOptions,
} from './session.js'
export {
  AntigravityRpcError,
  antigravityHeadlessError,
  classifyAntigravityError,
  toAntigravityHarnessError,
} from './errors.js'
