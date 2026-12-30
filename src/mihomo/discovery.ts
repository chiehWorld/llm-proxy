import { readFile, stat } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as YAML from 'yaml';
import type { LlmProxyConfig } from '../config/schema.js';
import type { MihomoEndpoint, MihomoVersionResponse } from './types.js';
import { MihomoClient } from './client.js';

const VERGE_DIR_NAME = 'io.github.clash-verge-rev.clash-verge-rev';
const VERGE_CONFIG_FILES = ['clash-verge.yaml', 'verge.yaml', 'config.yaml'];

export function getDefaultClashVergeDirs(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return [path.join(appData, VERGE_DIR_NAME)];
  }

  if (platform === 'darwin') {
    return [path.join(os.homedir(), 'Library', 'Application Support', VERGE_DIR_NAME)];
  }

  if (platform === 'linux') {
    const bases = [
      process.env.XDG_CONFIG_HOME,
      path.join(os.homedir(), '.config'),
    ].filter((value): value is string => Boolean(value));
    return [...new Set(bases.map((base) => path.join(base, VERGE_DIR_NAME)))];
  }

  return [];
}

async function isDirectory(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isDirectory();
  } catch {
    return false;
  }
}

export async function findClashVergeDir(config: LlmProxyConfig): Promise<string | null> {
  const candidates = [
    config.mihomo.clashVergeDir,
    ...getDefaultClashVergeDirs(),
  ].filter((value): value is string => Boolean(value));

  for (const candidate of [...new Set(candidates)]) {
    if (await isDirectory(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function parseEndpointString(raw: string, secret?: string): MihomoEndpoint | null {
  const value = raw.trim();
  if (!value) {
    return null;
  }

  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
    } catch {
      return null;
    }
    return { kind: 'http', url: value, ...(secret !== undefined ? { secret } : {}) };
  }

  if (/^ipc:\/\//i.test(value)) {
    const socketPath = value.replace(/^ipc:\/\//i, '');
    return socketPath ? { kind: 'ipc', socketPath } : null;
  }

  if (/^unix:\/\//i.test(value)) {
    const socketPath = value.replace(/^unix:\/\//i, '');
    return socketPath ? { kind: 'ipc', socketPath } : null;
  }

  if (value.toLowerCase().startsWith('\\\\.\\pipe\\') || value.startsWith('/')) {
    return { kind: 'ipc', socketPath: value };
  }

  return null;
}

function parseHttpController(raw: string, secret?: string): MihomoEndpoint | null {
  let address = raw.trim();
  if (!address) {
    return null;
  }
  if (!/^https?:\/\//i.test(address)) {
    if (address.startsWith(':')) {
      address = `127.0.0.1${address}`;
    } else if (address.startsWith('0.0.0.0:')) {
      address = `127.0.0.1:${address.slice('0.0.0.0:'.length)}`;
    } else if (address.startsWith('[::]:')) {
      address = `127.0.0.1:${address.slice('[::]:'.length)}`;
    }
    address = `http://${address}`;
  }
  return parseEndpointString(address, secret);
}

function endpointKey(endpoint: MihomoEndpoint): string {
  if (endpoint.kind === 'ipc') {
    return `ipc:${endpoint.socketPath}`;
  }
  return `http:${endpoint.url.replace(/\/$/, '')}`;
}

export async function discoverMihomoEndpoints(config: LlmProxyConfig): Promise<MihomoEndpoint[]> {
  const endpoints: MihomoEndpoint[] = [];
  const seen = new Set<string>();
  const add = (endpoint: MihomoEndpoint | null): void => {
    if (!endpoint) {
      return;
    }
    const key = endpointKey(endpoint);
    if (!seen.has(key)) {
      seen.add(key);
      endpoints.push(endpoint);
    }
  };

  if (process.env.LLM_PROXY_MIHOMO_ENDPOINT) {
    add(parseEndpointString(process.env.LLM_PROXY_MIHOMO_ENDPOINT, config.mihomo.secret));
  }
  if (config.mihomo.endpoint && config.mihomo.endpoint !== 'auto') {
    add(parseEndpointString(config.mihomo.endpoint, config.mihomo.secret));
  }

  const clashVergeDir = await findClashVergeDir(config);
  let discoveredSecret: string | undefined;

  if (clashVergeDir) {
    for (const fileName of VERGE_CONFIG_FILES) {
      let document: Record<string, unknown>;
      try {
        const source = await readFile(path.join(clashVergeDir, fileName), 'utf8');
        const parsed: unknown = YAML.parse(source);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          continue;
        }
        document = parsed as Record<string, unknown>;
      } catch {
        continue;
      }

      const fileSecret = typeof document.secret === 'string' && document.secret
        ? document.secret
        : undefined;
      discoveredSecret ??= fileSecret;

      if (typeof document['external-controller'] === 'string') {
        add(parseHttpController(document['external-controller'], fileSecret ?? config.mihomo.secret));
      }
      if (typeof document['external-controller-unix'] === 'string') {
        add(parseEndpointString(document['external-controller-unix']));
      }
      if (typeof document['external-controller-pipe'] === 'string') {
        const pipe = document['external-controller-pipe'];
        add(parseEndpointString(pipe)
          ?? (pipe ? { kind: 'ipc', socketPath: `\\\\.\\pipe\\${pipe}` } : null));
      }
    }
  }

  if (process.platform === 'win32') {
    add({ kind: 'ipc', socketPath: '\\\\.\\pipe\\verge-mihomo' });
    add({ kind: 'ipc', socketPath: '\\\\.\\pipe\\verge-mihomo-service' });
  } else if (process.platform === 'darwin' || process.platform === 'linux') {
    add({ kind: 'ipc', socketPath: '/tmp/verge/verge-mihomo.sock' });
    if (clashVergeDir) {
      add({ kind: 'ipc', socketPath: path.join(clashVergeDir, 'verge-mihomo.sock') });
    }
  }

  const fallbackSecret = config.mihomo.secret ?? discoveredSecret;
  add(parseEndpointString('http://127.0.0.1:9097', fallbackSecret));
  add(parseEndpointString('http://127.0.0.1:9090', fallbackSecret));
  return endpoints;
}

export function formatEndpointForDisplay(endpoint: MihomoEndpoint): string {
  if (endpoint.kind === 'ipc') {
    return endpoint.socketPath;
  }

  try {
    const url = new URL(endpoint.url);
    for (const key of url.searchParams.keys()) {
      if (/secret|token|key/i.test(key)) {
        url.searchParams.set(key, '<redacted>');
      }
    }
    const pathname = url.pathname === '/' ? '' : url.pathname;
    return `${url.protocol}//${url.host}${pathname}${url.search}${url.hash}`;
  } catch {
    return '<invalid HTTP endpoint>';
  }
}

export async function connectMihomo(
  config: LlmProxyConfig,
  timeoutMs = 1500,
): Promise<{ client: MihomoClient; endpoint: MihomoEndpoint; version: MihomoVersionResponse }> {
  const candidates = await discoverMihomoEndpoints(config);
  const attempts: string[] = [];

  for (const endpoint of candidates) {
    const display = formatEndpointForDisplay(endpoint);
    try {
      const client = new MihomoClient(endpoint, timeoutMs);
      const version = await client.getVersion();
      return { client, endpoint, version };
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error);
      const secrets = [
        config.mihomo.secret,
        endpoint.kind === 'http' ? endpoint.secret : undefined,
      ].filter((value): value is string => Boolean(value));
      for (const secret of secrets) {
        message = message.split(secret).join('<redacted>');
      }
      attempts.push(`${display}: ${message}`);
    }
  }

  throw new Error(`Unable to connect to Mihomo. Tried endpoints:\n${attempts.map((attempt) => `- ${attempt}`).join('\n')}`);
}
