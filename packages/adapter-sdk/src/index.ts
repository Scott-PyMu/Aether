/**
 * @aether/adapter-sdk —— Aether TS 适配器 SDK（设计 D6）。
 *
 * 适配器与核心只经 JSON-RPC 2.0 over stdio 通信；本包提供帧、握手、信封与 RPC 对等端。
 */

export {
  ARTIFACT_REF_LIMIT_BYTES,
  ARTIFACT_REF_METHOD,
  ARTIFACT_REF_TYPE,
  ERROR_CODES,
  HANDSHAKE_TIMEOUT_MS,
  INVALID_FRAME_UNHEALTHY_THRESHOLD,
  isRpcMethod,
  MAX_FRAME_BYTES,
  METHOD_TIMEOUTS_MS,
  NOTIFICATION_EVENT,
  NOTIFICATION_HELLO,
  NOTIFICATION_LOG,
  NOTIFICATION_PERMISSION_REQUEST,
  PROTOCOL_MAJOR,
  PROTOCOL_MINOR,
  PROTOCOL_VERSION,
  protocolMajor,
  RPC_METHODS,
  validateProtocol,
  type ArtifactRefEntry,
  type ArtifactRefParams,
  type ErrorCodeName,
  type ErrorCodeValue,
  type HelloPayload,
  type RpcErrorShape,
  type RpcMethod,
} from "./protocol";
export {
  FramingError,
  encodeLine,
  LineReader,
} from "./framing";
export {
  buildEnvelope,
  EVENT_ENVELOPE_VERSION,
  SessionSequencer,
  type EnvelopeContext,
  type EventEnvelope,
} from "./envelope";
export {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_PREVIEW_BYTES,
  ARTIFACT_STAGING_ENV,
  STAGING_REF_PREFIX,
  artifactStagingDir,
  stringifyToolOutput,
  writeStagedArtifact,
  type StagedArtifact,
} from "./artifacts";
export {
  isUlid,
  resetUlidState,
  ulid,
} from "./ulid";
export {
  JsonRpcPeer,
  RpcError,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type JsonRpcPeerOptions,
  type NotificationHandler,
  type RequestHandler,
} from "./rpc";
export {
  Adapter,
  type AdapterOptions,
  type AdapterRuntimeInfo,
  type MethodHandler,
} from "./adapter";
export { stdinLines, stdoutWriter, stderrLogger, type LineWriter } from "./stdio";
export {
  createMemoryToolBridge,
  MEMORY_MCP_CALL_TIMEOUT_MS,
  MEMORY_MCP_PROTOCOL_VERSION,
  MEMORY_MCP_SERVER_NAME,
  MEMORY_MCP_TOOLS,
  type MemoryMcpResolveOutcome,
  type MemoryMcpTool,
  type MemoryToolBridge,
  type MemoryToolBridgeOptions,
} from "./memory-bridge";
export {
  appendMemory,
  atomicWriteMemory,
  MEMORY_CONFLICT_CODE,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_PRIORITY,
  MEMORY_INJECTION_MAX_BYTES,
  MEMORY_READ_FAILED_CODE,
  MEMORY_WRITE_FAILED_CODE,
  MemoryToolError,
  memoryFileCandidates,
  readMemory,
  readMemoryFile,
  selectMemoryFile,
  writeMemory,
  type AtomicWriteOptions,
  type MemoryFileSnapshot,
} from "./memory";
export {
  composePromptWithReferences,
  MAX_SESSION_REFERENCES,
  parseReferences,
  REFERENCE_BLOCK_CLOSE,
  REFERENCE_BLOCK_INSTRUCTION,
  REFERENCE_BLOCK_OPEN,
  renderReferenceBlock,
  type SessionReference,
} from "./references";
export {
  CredentialClient,
  type BrokerCredential,
} from "./credential";
export {
  CatalogError,
  catalogProvider,
  fetchProviderCatalog,
  PROVIDER_CATALOG_METHOD,
  PROVIDER_CATALOG_TIMEOUT_MS,
  type ProviderCatalog,
  type ProviderCatalogClient,
  type ProviderCatalogEntry,
  type ProviderCatalogModel,
} from "./catalog";
export {
  BROKER_ENV_KEY,
  stripBrokerEnv,
  stripBrokerEnvInPlace,
} from "./child-env";
export {
  SUBAGENT_CANCEL_METHOD,
  SUBAGENT_METHOD_TIMEOUTS_MS,
  SUBAGENT_RESULT_GET_METHOD,
  SUBAGENT_SPAWN_METHOD,
  SUBAGENT_SPAWN_TOOL,
  SUBAGENT_STATUS_METHOD,
  SubagentClient,
  parseSubagentContext,
  type SubagentContextPayload,
  type SubagentDeliveryMode,
  type SubagentListResult,
  type SubagentResultChunk,
  type SubagentSpawnParams,
  type SubagentSpawnResult,
} from "./subagent";
