export type AgentId = 'antigravity' | 'codex' | 'claude';

export type ProxyMode = 'sidecar' | 'override';

export type FailoverMode = 'reject' | 'same-country';

export type UnlockService = 'google' | 'openai' | 'claude' | 'none';

export type PinStatus = 'ok' | 'drifted' | 'dead' | 'rejected';

export interface AgentConfig {
  groupName: string;
  listenerPort: number;
  allowCountries: string[];
  denyCountries: string[];
  requireUnlock: UnlockService;
  failover: FailoverMode;
  cooldownMinutes: number;
  domains: string[];
  processNames: string[];
  defaultCommand: string;
}

export interface MihomoSettings {
  /** 'auto' or explicit 'ipc://...' / 'http(s)://...' */
  endpoint: string;
  secret?: string;
  clashVergeDir?: string;
}

export interface ProbeSettings {
  basePort: number;
  concurrency: number;
  timeoutMs: number;
  intervalSeconds: number;
}

export interface RoutingSettings {
  disableIpv6: boolean;
  findProcessMode: 'always' | 'strict' | 'off';
  strictListenerSubRules: boolean;
}

export interface SidecarSettings {
  controllerHost: string;
  controllerPort: number;
  secret: string;
  mihomoBinary: string;
  subscriptionFile: string;
  allowLan: boolean;
}

export interface LlmProxyConfig {
  version: number;
  mode: ProxyMode;
  sidecar: SidecarSettings;
  mihomo: MihomoSettings;
  probe: ProbeSettings;
  routing: RoutingSettings;
  agents: Record<AgentId, AgentConfig>;
}

export interface ProbeResult {
  nodeName: string;
  nodeType: string;
  exitIp: string | null;
  cfLoc: string | null;
  openaiLoc: string | null;
  claudeLoc: string | null;
  googleOk: boolean;
  openaiOk: boolean;
  claudeOk: boolean;
  effectiveCountry: string | null;
  regionMismatch: boolean;
  claimedRegionHint: string | null;
  latencyMs: number | null;
  checkedAt: string;
  error?: string;
}

export interface PinRecord {
  agentId: AgentId;
  nodeName: string;
  pinnedAt: string;
  baselineExitIp: string | null;
  baselineCountry: string | null;
  lastVerifiedAt: string | null;
  lastVerifiedIp: string | null;
  lastVerifiedCountry: string | null;
  status: PinStatus;
  lastSwitchAt?: string;
  lastReason?: string;
}

export interface AuditEvent {
  timestamp: string;
  level: 'info' | 'warn' | 'error';
  agentId?: AgentId;
  action: string;
  message: string;
}

export interface LlmProxyState {
  version: number;
  pins: Partial<Record<AgentId, PinRecord>>;
  probeCache: Record<string, ProbeResult>;
  lastProbeAt?: string;
  events: AuditEvent[];
}
