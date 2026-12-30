import { spawn } from 'node:child_process';
import { openSync, closeSync } from 'node:fs';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { AGENT_IDS } from '../config/presets.js';
import type { LlmProxyConfig, LlmProxyState } from '../config/schema.js';
import {
  getRuntimeDir,
  getRuntimeLogPath,
  getRuntimePidPath,
} from '../config/store.js';
import { MihomoClient } from '../mihomo/client.js';
import { findClashVergeDir } from '../mihomo/discovery.js';
import type { MihomoEndpoint, MihomoVersionResponse } from '../mihomo/types.js';
import {
  resolveSubscriptionFile,
  writeSidecarConfig,
} from './config-builder.js';

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function getPlatformBinaryCandidates(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return [
      'C:\\Program Files\\Clash Verge\\verge-mihomo.exe',
      'C:\\Program Files\\Clash Verge\\verge-mihomo-alpha.exe',
      'C:\\Program Files (x86)\\Clash Verge\\verge-mihomo.exe',
      path.join(localAppData, 'Programs', 'Clash Verge', 'verge-mihomo.exe'),
      path.join(localAppData, 'Clash Verge', 'verge-mihomo.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo',
      path.join(
        home,
        'Applications',
        'Clash Verge.app',
        'Contents',
        'MacOS',
        'verge-mihomo',
      ),
      '/opt/homebrew/bin/mihomo',
      '/usr/local/bin/mihomo',
    ];
  }
  return [
    '/usr/bin/verge-mihomo',
    '/usr/lib/clash-verge/verge-mihomo',
    '/opt/clash-verge/verge-mihomo',
    '/usr/local/bin/mihomo',
    '/usr/bin/mihomo',
    path.join(home, '.local', 'bin', 'mihomo'),
  ];
}

export async function findMihomoBinary(
  config: LlmProxyConfig,
): Promise<string | null> {
  const explicit: string[] = [];
  if (process.env.LLM_PROXY_MIHOMO_BIN?.trim()) {
    explicit.push(path.resolve(process.env.LLM_PROXY_MIHOMO_BIN.trim()));
  }
  if (config.sidecar.mihomoBinary && config.sidecar.mihomoBinary !== 'auto') {
    explicit.push(path.resolve(config.sidecar.mihomoBinary));
  }

  for (const candidate of explicit) {
    if (await isFile(candidate)) return candidate;
  }

  for (const candidate of getPlatformBinaryCandidates()) {
    if (await isFile(candidate)) return candidate;
  }

  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean);
  const binNames =
    process.platform === 'win32'
      ? ['verge-mihomo.exe', 'mihomo.exe']
      : ['verge-mihomo', 'mihomo'];
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const candidate = path.join(dir, binName);
      if (await isFile(candidate)) return candidate;
    }
  }

  return null;
}

export function getSidecarEndpoint(config: LlmProxyConfig): MihomoEndpoint {
  return {
    kind: 'http',
    url: `http://${config.sidecar.controllerHost}:${config.sidecar.controllerPort}`,
    ...(config.sidecar.secret ? { secret: config.sidecar.secret } : {}),
  };
}

export async function connectSidecar(
  config: LlmProxyConfig,
  timeoutMs = 1500,
): Promise<{
  client: MihomoClient;
  endpoint: MihomoEndpoint;
  version: MihomoVersionResponse;
}> {
  const endpoint = getSidecarEndpoint(config);
  const client = new MihomoClient(endpoint, timeoutMs);
  try {
    const version = await client.getVersion();
    return { client, endpoint, version };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Sidecar Mihomo not reachable at http://${config.sidecar.controllerHost}:${config.sidecar.controllerPort} (${msg}). Run \`llmp daemon start\` first.`,
    );
  }
}

export async function syncSidecarDataFiles(
  config: LlmProxyConfig,
): Promise<void> {
  const runtimeDir = getRuntimeDir();
  await mkdir(runtimeDir, { recursive: true });
  const targetMmdb = path.join(runtimeDir, 'Country.mmdb');
  if (await isFile(targetMmdb)) return;

  const clashVergeDir = await findClashVergeDir(config);
  if (!clashVergeDir) return;
  const sourceMmdb = path.join(clashVergeDir, 'Country.mmdb');
  if (await isFile(sourceMmdb)) {
    await copyFile(sourceMmdb, targetMmdb);
  }
}

async function readPid(): Promise<number | undefined> {
  try {
    const raw = (await readFile(getRuntimePidPath(), 'utf8')).trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function tailLog(maxLines = 20): Promise<string> {
  try {
    const content = await readFile(getRuntimeLogPath(), 'utf8');
    return content.trim().split(/\r?\n/).slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

export async function startSidecar(
  config: LlmProxyConfig,
  state: LlmProxyState,
): Promise<{
  started: boolean;
  reloaded: boolean;
  pid?: number;
  version: string;
  nodeCount: number;
  configPath: string;
}> {
  const { configPath, nodeCount } = await writeSidecarConfig(config, state);
  await syncSidecarDataFiles(config);

  try {
    const existing = await connectSidecar(config, 1000);
    await existing.client.reloadConfig(configPath);
    for (const agentId of AGENT_IDS) {
      const pin = state.pins[agentId];
      if (!pin) continue;
      const target = pin.status === 'rejected' ? 'REJECT' : pin.nodeName;
      try {
        await existing.client.selectProxy(
          config.agents[agentId].groupName,
          target,
        );
      } catch {
        // Node may no longer exist in updated subscription.
      }
    }
    return {
      started: false,
      reloaded: true,
      pid: await readPid(),
      version: existing.version.version,
      nodeCount,
      configPath,
    };
  } catch {
    // Not running yet — spawn a fresh isolated sidecar.
  }

  const binary = await findMihomoBinary(config);
  if (!binary) {
    throw new Error(
      'Could not find mihomo / verge-mihomo binary. Set sidecar.mihomoBinary in config.yaml or LLM_PROXY_MIHOMO_BIN.',
    );
  }

  const runtimeDir = getRuntimeDir();
  const logPath = getRuntimeLogPath();
  await mkdir(runtimeDir, { recursive: true });
  const logFd = openSync(logPath, 'a');

  let childPid: number | undefined;
  try {
    const child = spawn(binary, ['-d', runtimeDir, '-f', configPath], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd],
    });
    childPid = child.pid;
    child.unref();
  } finally {
    closeSync(logFd);
  }

  if (childPid) {
    await writeFile(getRuntimePidPath(), `${childPid}\n`, 'utf8');
  }

  const deadline = Date.now() + 8000;
  let lastError = 'timed out waiting for controller';
  while (Date.now() < deadline) {
    try {
      const ready = await connectSidecar(config, 800);
      return {
        started: true,
        reloaded: false,
        pid: childPid,
        version: ready.version.version,
        nodeCount,
        configPath,
      };
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      if (childPid && !isPidAlive(childPid)) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  const logSnippet = await tailLog(20);
  throw new Error(
    `Failed to start sidecar Mihomo (${lastError}).${logSnippet ? `\nLast log lines:\n${logSnippet}` : ''}`,
  );
}

export async function stopSidecar(
  config: LlmProxyConfig,
): Promise<{ stopped: boolean; pid?: number }> {
  const pid = await readPid();
  let stopped = false;

  if (pid && isPidAlive(pid)) {
    try {
      process.kill(pid);
      stopped = true;
    } catch {
      // Ignore race if already exited.
    }

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (isPidAlive(pid)) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ignore if exited between checks.
      }
    }
  }

  await rm(getRuntimePidPath(), { force: true });

  try {
    await connectSidecar(config, 500);
    return { stopped: false, pid };
  } catch {
    return { stopped, pid };
  }
}

export async function getSidecarStatus(config: LlmProxyConfig): Promise<{
  running: boolean;
  pid?: number;
  version?: string;
  endpoint: MihomoEndpoint;
  binaryPath: string | null;
  subscriptionPath: string | null;
}> {
  const endpoint = getSidecarEndpoint(config);
  const pid = await readPid();
  const binaryPath = await findMihomoBinary(config);
  let subscriptionPath: string | null = null;
  try {
    subscriptionPath = await resolveSubscriptionFile(config);
  } catch {
    subscriptionPath = null;
  }

  try {
    const conn = await connectSidecar(config, 1000);
    return {
      running: true,
      pid: pid && isPidAlive(pid) ? pid : undefined,
      version: conn.version.version,
      endpoint,
      binaryPath,
      subscriptionPath,
    };
  } catch {
    return {
      running: false,
      pid: pid && isPidAlive(pid) ? pid : undefined,
      endpoint,
      binaryPath,
      subscriptionPath,
    };
  }
}
