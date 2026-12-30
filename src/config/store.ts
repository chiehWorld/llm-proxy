import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { AGENT_IDS, DEFAULT_CONFIG } from './presets.js';
import type {
  AgentId,
  AuditEvent,
  LlmProxyConfig,
  LlmProxyState,
} from './schema.js';

const MAX_EVENTS = 200;

export function getAppDataDir(): string {
  const override = process.env.LLM_PROXY_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), '.llm-proxy');
}

export function getConfigPath(): string {
  return path.join(getAppDataDir(), 'config.yaml');
}

export function getStatePath(): string {
  return path.join(getAppDataDir(), 'state.json');
}

export function getGeneratedScriptPath(): string {
  return path.join(getAppDataDir(), 'generated', 'clash-verge-override.js');
}

export function getRuntimeDir(): string {
  return path.join(getAppDataDir(), 'runtime');
}

export function getRuntimeConfigPath(): string {
  return path.join(getRuntimeDir(), 'mihomo.yaml');
}

export function getRuntimePidPath(): string {
  return path.join(getRuntimeDir(), 'mihomo.pid');
}

export function getRuntimeLogPath(): string {
  return path.join(getRuntimeDir(), 'mihomo.log');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMergeConfig(raw: unknown): LlmProxyConfig {
  const base: LlmProxyConfig = structuredClone(DEFAULT_CONFIG);
  if (!isPlainObject(raw)) {
    return base;
  }

  if (typeof raw.version === 'number') {
    base.version = raw.version;
  }

  if (raw.mode === 'sidecar' || raw.mode === 'override') {
    base.mode = raw.mode;
  }

  if (isPlainObject(raw.sidecar)) {
    base.sidecar = {
      ...base.sidecar,
      ...(typeof raw.sidecar.controllerHost === 'string'
        ? { controllerHost: raw.sidecar.controllerHost }
        : {}),
      ...(typeof raw.sidecar.controllerPort === 'number'
        ? { controllerPort: raw.sidecar.controllerPort }
        : {}),
      ...(typeof raw.sidecar.secret === 'string'
        ? { secret: raw.sidecar.secret }
        : {}),
      ...(typeof raw.sidecar.mihomoBinary === 'string'
        ? { mihomoBinary: raw.sidecar.mihomoBinary }
        : {}),
      ...(typeof raw.sidecar.subscriptionFile === 'string'
        ? { subscriptionFile: raw.sidecar.subscriptionFile }
        : {}),
      ...(typeof raw.sidecar.allowLan === 'boolean'
        ? { allowLan: raw.sidecar.allowLan }
        : {}),
    };
  }

  if (isPlainObject(raw.mihomo)) {
    base.mihomo = {
      ...base.mihomo,
      ...(typeof raw.mihomo.endpoint === 'string'
        ? { endpoint: raw.mihomo.endpoint }
        : {}),
      ...(typeof raw.mihomo.secret === 'string'
        ? { secret: raw.mihomo.secret }
        : {}),
      ...(typeof raw.mihomo.clashVergeDir === 'string'
        ? { clashVergeDir: raw.mihomo.clashVergeDir }
        : {}),
    };
  }

  if (isPlainObject(raw.probe)) {
    base.probe = {
      ...base.probe,
      ...(typeof raw.probe.basePort === 'number'
        ? { basePort: raw.probe.basePort }
        : {}),
      ...(typeof raw.probe.concurrency === 'number'
        ? { concurrency: raw.probe.concurrency }
        : {}),
      ...(typeof raw.probe.timeoutMs === 'number'
        ? { timeoutMs: raw.probe.timeoutMs }
        : {}),
      ...(typeof raw.probe.intervalSeconds === 'number'
        ? { intervalSeconds: raw.probe.intervalSeconds }
        : {}),
    };
  }

  if (isPlainObject(raw.routing)) {
    base.routing = {
      ...base.routing,
      ...(typeof raw.routing.disableIpv6 === 'boolean'
        ? { disableIpv6: raw.routing.disableIpv6 }
        : {}),
      ...(raw.routing.findProcessMode === 'always' ||
      raw.routing.findProcessMode === 'strict' ||
      raw.routing.findProcessMode === 'off'
        ? { findProcessMode: raw.routing.findProcessMode }
        : {}),
      ...(typeof raw.routing.strictListenerSubRules === 'boolean'
        ? { strictListenerSubRules: raw.routing.strictListenerSubRules }
        : {}),
    };
  }

  if (isPlainObject(raw.agents)) {
    for (const id of AGENT_IDS as AgentId[]) {
      const override = raw.agents[id];
      if (isPlainObject(override)) {
        base.agents[id] = {
          ...base.agents[id],
          ...(typeof override.groupName === 'string'
            ? { groupName: override.groupName }
            : {}),
          ...(typeof override.listenerPort === 'number'
            ? { listenerPort: override.listenerPort }
            : {}),
          ...(Array.isArray(override.allowCountries)
            ? {
                allowCountries: override.allowCountries
                  .map(String)
                  .map((c) => c.toUpperCase()),
              }
            : {}),
          ...(Array.isArray(override.denyCountries)
            ? {
                denyCountries: override.denyCountries
                  .map(String)
                  .map((c) => c.toUpperCase()),
              }
            : {}),
          ...(override.requireUnlock === 'google' ||
          override.requireUnlock === 'openai' ||
          override.requireUnlock === 'claude' ||
          override.requireUnlock === 'none'
            ? { requireUnlock: override.requireUnlock }
            : {}),
          ...(override.failover === 'reject' ||
          override.failover === 'same-country'
            ? { failover: override.failover }
            : {}),
          ...(typeof override.cooldownMinutes === 'number'
            ? { cooldownMinutes: override.cooldownMinutes }
            : {}),
          ...(Array.isArray(override.domains)
            ? { domains: override.domains.map(String) }
            : {}),
          ...(Array.isArray(override.processNames)
            ? { processNames: override.processNames.map(String) }
            : {}),
          ...(typeof override.defaultCommand === 'string'
            ? { defaultCommand: override.defaultCommand }
            : {}),
        };
      }
    }
  }

  return base;
}

export async function loadConfig(): Promise<LlmProxyConfig> {
  const configPath = getConfigPath();
  try {
    const content = await fs.readFile(configPath, 'utf8');
    const parsed = YAML.parse(content);
    return deepMergeConfig(parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return structuredClone(DEFAULT_CONFIG);
    }
    throw err;
  }
}

export async function saveConfig(config: LlmProxyConfig): Promise<string> {
  const configPath = getConfigPath();
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const content = YAML.stringify(config, { indent: 2, lineWidth: 100 });
  await fs.writeFile(configPath, content, 'utf8');
  return configPath;
}

export function createEmptyState(): LlmProxyState {
  return {
    version: 1,
    pins: {},
    probeCache: {},
    events: [],
  };
}

export async function loadState(): Promise<LlmProxyState> {
  const statePath = getStatePath();
  try {
    const content = await fs.readFile(statePath, 'utf8');
    const parsed = JSON.parse(content) as Partial<LlmProxyState>;
    return {
      version: typeof parsed.version === 'number' ? parsed.version : 1,
      pins: isPlainObject(parsed.pins)
        ? (parsed.pins as LlmProxyState['pins'])
        : {},
      probeCache: isPlainObject(parsed.probeCache)
        ? (parsed.probeCache as LlmProxyState['probeCache'])
        : {},
      lastProbeAt:
        typeof parsed.lastProbeAt === 'string' ? parsed.lastProbeAt : undefined,
      events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_EVENTS) : [],
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return createEmptyState();
    }
    throw err;
  }
}

export async function saveState(state: LlmProxyState): Promise<string> {
  const statePath = getStatePath();
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const trimmed: LlmProxyState = {
    ...state,
    events: state.events.slice(-MAX_EVENTS),
  };
  await fs.writeFile(statePath, JSON.stringify(trimmed, null, 2), 'utf8');
  return statePath;
}

export function appendEvent(
  state: LlmProxyState,
  event: Omit<AuditEvent, 'timestamp'> & { timestamp?: string },
): AuditEvent {
  const full: AuditEvent = {
    timestamp: event.timestamp ?? new Date().toISOString(),
    level: event.level,
    agentId: event.agentId,
    action: event.action,
    message: event.message,
  };
  state.events.push(full);
  if (state.events.length > MAX_EVENTS) {
    state.events = state.events.slice(-MAX_EVENTS);
  }
  return full;
}
