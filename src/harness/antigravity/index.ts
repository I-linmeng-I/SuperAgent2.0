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
  isAntigravityCustomModel,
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
  ANTIGRAVITY_CLOUD_CODE_URL_ENV,
  ANTIGRAVITY_PROXY_CATALOG_TIMEOUT_MS,
  ANTIGRAVITY_PROXY_PROBE_TIMEOUT_MS,
  ANTIGRAVITY_PROXY_URL,
  detectAntigravityLocalProxy,
  parseAntigravityProxyCatalog,
  type AntigravityLocalProxy,
  type DetectAntigravityLocalProxyOptions,
} from './local-proxy.js'
export {
  ANTIGRAVITY_ACP_METHODS,
  type AntigravityAcpUpdate,
  type AntigravityForkResult,
  type AntigravityPromptResult,
  type AntigravitySessionNewResult,
} from './protocol.js'
export {
  AntigravityAcpTransport,
  buildAntigravityArgv,
  execAntigravityCommand,
  type AntigravityAcpTransportOptions,
  type AntigravityNotificationListener,
  type AntigravityServerRequestHandler,
} from './transport.js'
export {
  buildAntigravityTurnPoints,
  createAntigravityServerRequestHandler,
  wrapAntigravityAcpSession,
  type AntigravityServerRequestHandlerOptions,
  type AntigravityTurnPointRecord,
  type WrapAntigravityAcpSessionOptions,
} from './session.js'
export {
  AntigravityRpcError,
  classifyAntigravityError,
  toAntigravityHarnessError,
} from './errors.js'
