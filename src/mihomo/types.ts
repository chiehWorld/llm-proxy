export type MihomoEndpoint =
  | { kind: 'ipc'; socketPath: string }
  | { kind: 'http'; url: string; secret?: string };

export interface MihomoDelayHistoryEntry {
  time: string;
  delay: number;
}

export interface MihomoProxyNode {
  name: string;
  type: string;
  now?: string;
  all?: string[];
  udp?: boolean;
  alive?: boolean;
  history?: MihomoDelayHistoryEntry[];
}

export interface MihomoProxiesResponse {
  proxies: Record<string, MihomoProxyNode>;
}

export interface MihomoConnectionMetadata {
  network?: string;
  type?: string;
  sourceIP?: string;
  destinationIP?: string;
  sourcePort?: string;
  destinationPort?: string;
  host?: string;
  dnsMode?: string;
  process?: string;
  processPath?: string;
  sniffHost?: string;
  inboundIP?: string;
  inboundPort?: string;
  inboundName?: string;
  inboundUser?: string;
}

export interface MihomoConnection {
  id: string;
  metadata: MihomoConnectionMetadata;
  upload: number;
  download: number;
  start: string;
  chains: string[];
  rule?: string;
  rulePayload?: string;
}

export interface MihomoConnectionsResponse {
  downloadTotal: number;
  uploadTotal: number;
  connections: MihomoConnection[] | null;
}

export interface MihomoConfigResponse {
  port?: number;
  'socks-port'?: number;
  'mixed-port'?: number;
  'allow-lan'?: boolean;
  mode?: string;
  'log-level'?: string;
  ipv6?: boolean;
  'find-process-mode'?: string;
  tun?: {
    enable?: boolean;
    stack?: string;
    'auto-route'?: boolean;
    'strict-route'?: boolean;
  };
  [key: string]: unknown;
}

export interface MihomoVersionResponse {
  version: string;
  meta?: boolean;
  premium?: boolean;
}

export interface IMihomoClient {
  getVersion(): Promise<MihomoVersionResponse>;
  getConfigs(): Promise<MihomoConfigResponse>;
  reloadConfig(configPath: string): Promise<void>;
  getProxies(): Promise<MihomoProxiesResponse>;
  selectProxy(groupName: string, targetName: string): Promise<void>;
  getConnections(): Promise<MihomoConnectionsResponse>;
  closeConnection(id: string): Promise<void>;
  getProxyDelay(
    name: string,
    url?: string,
    timeoutMs?: number,
  ): Promise<{ delay: number }>;
}
