import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { AgentId, LlmProxyConfig, LlmProxyState } from '../config/schema.js';
import type { IMihomoClient } from '../mihomo/types.js';

export type SupportedShell = 'bash' | 'zsh' | 'powershell' | 'fish' | 'cmd';

export interface ResolvedExecutable {
  cmd: string;
  isDirectBinary: boolean;
  isElectronGui: boolean;
}

function isFileSync(candidate: string): boolean {
  try {
    return existsSync(candidate) && statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findInPath(command: string): string | null {
  const pathDirs = (process.env.PATH ?? '')
    .split(path.delimiter)
    .filter(Boolean);
  const isWin = process.platform === 'win32';
  const extensions = isWin
    ? ['', '.exe', '.cmd', '.bat', '.com']
    : [''];

  for (const dir of pathDirs) {
    for (const ext of extensions) {
      const candidate = path.join(dir, `${command}${ext}`);
      if (isFileSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function getAntigravityCandidates(): string[] {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData =
      process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      path.join(
        localAppData,
        'Programs',
        'Antigravity IDE',
        'Antigravity IDE.exe',
      ),
      path.join(
        localAppData,
        'Programs',
        'Antigravity',
        'bin',
        'antigravity.cmd',
      ),
      'C:\\Program Files\\Antigravity\\Antigravity.exe',
      'C:\\Program Files\\Antigravity IDE\\Antigravity IDE.exe',
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Antigravity.app/Contents/MacOS/Antigravity',
      '/Applications/Antigravity IDE.app/Contents/MacOS/Antigravity IDE',
      path.join(
        home,
        'Applications',
        'Antigravity.app',
        'Contents',
        'MacOS',
        'Antigravity',
      ),
    ];
  }
  return [
    '/usr/bin/antigravity',
    '/usr/local/bin/antigravity',
    '/opt/Antigravity/antigravity',
    path.join(home, '.local', 'bin', 'antigravity'),
  ];
}

function classifyExecutable(
  resolvedPath: string,
  agentId: AgentId,
): ResolvedExecutable {
  const isScript = /\.(cmd|bat|sh)$/i.test(resolvedPath);
  const isDirectBinary =
    process.platform !== 'win32' || /\.exe$/i.test(resolvedPath);
  const isElectronGui =
    agentId === 'antigravity' &&
    !isScript &&
    /antigravity/i.test(path.basename(resolvedPath));
  return { cmd: resolvedPath, isDirectBinary, isElectronGui };
}

export function resolveAgentExecutable(
  agentId: AgentId,
  rawCmd: string,
): ResolvedExecutable {
  if (isFileSync(rawCmd)) {
    return classifyExecutable(rawCmd, agentId);
  }

  const fromPath = findInPath(rawCmd);
  if (fromPath) {
    return classifyExecutable(fromPath, agentId);
  }

  if (
    agentId === 'antigravity' &&
    rawCmd.trim().toLowerCase() === 'antigravity'
  ) {
    for (const candidate of getAntigravityCandidates()) {
      if (isFileSync(candidate)) {
        return classifyExecutable(candidate, agentId);
      }
    }
    throw new Error(
      'Could not find Antigravity executable on PATH or standard install locations. Set agents.antigravity.defaultCommand in ~/.llm-proxy/config.yaml or run `llmp run antigravity -- "<path-to-Antigravity.exe>"`.',
    );
  }

  return { cmd: rawCmd, isDirectBinary: false, isElectronGui: false };
}

export function buildAgentProxyEnv(
  config: LlmProxyConfig,
  agentId: AgentId,
): Record<string, string> {
  const url = `http://127.0.0.1:${config.agents[agentId].listenerPort}`;
  const noProxy = 'localhost,127.0.0.1,::1';
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    ALL_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    all_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}

export function formatShellEnv(
  env: Record<string, string>,
  shell: SupportedShell,
): string {
  const entries = Object.entries(env);
  switch (shell) {
    case 'bash':
    case 'zsh':
      return entries.map(([k, v]) => `export ${k}="${v}"`).join('\n');
    case 'powershell':
      return entries.map(([k, v]) => `$env:${k} = "${v}"`).join('\n');
    case 'fish':
      return entries.map(([k, v]) => `set -gx ${k} "${v}"`).join('\n');
    case 'cmd':
      return entries.map(([k, v]) => `set ${k}=${v}`).join('\n');
    default: {
      const exhaustive: never = shell;
      throw new Error(`Unsupported shell: ${String(exhaustive)}`);
    }
  }
}

export async function runAgentCommand(
  config: LlmProxyConfig,
  state: LlmProxyState,
  client: IMihomoClient | null,
  agentId: AgentId,
  commandArgs: string[],
  options?: { skipCheck?: boolean },
): Promise<number> {
  const agentCfg = config.agents[agentId];

  if (!options?.skipCheck) {
    const pin = state.pins[agentId];
    if (!pin) {
      throw new Error(
        `Agent "${agentId}" is not pinned. Run \`llmp pin ${agentId} "<node>"\` first (or pass --skip-check).`,
      );
    }
    if (pin.status !== 'ok') {
      throw new Error(
        `Agent "${agentId}" is currently in state "${pin.status}"${pin.lastReason ? ` (${pin.lastReason})` : ''}. Refusing to launch to prevent IP leak.`,
      );
    }
    if (client) {
      const proxies = await client.getProxies();
      const liveNow = proxies.proxies[agentCfg.groupName]?.now;
      if (!liveNow) {
        throw new Error(
          `Mihomo group "${agentCfg.groupName}" not found. Run \`llmp sync --install\` and reload Clash Verge Rev.`,
        );
      }
      if (liveNow === 'REJECT' || liveNow !== pin.nodeName) {
        throw new Error(
          `Live Mihomo selection mismatch for "${agentCfg.groupName}": live="${liveNow}", expected="${pin.nodeName}". Refusing to launch.`,
        );
      }
    }
  }

  const rawCmd =
    commandArgs.length > 0 ? commandArgs[0] : agentCfg.defaultCommand;
  const rawArgs = commandArgs.length > 0 ? commandArgs.slice(1) : [];
  const resolved = resolveAgentExecutable(agentId, rawCmd);

  const effectiveArgs = [...rawArgs];
  if (
    resolved.isElectronGui &&
    !effectiveArgs.some((a) => a.startsWith('--proxy-server'))
  ) {
    effectiveArgs.unshift(
      `--proxy-server=http://127.0.0.1:${agentCfg.listenerPort}`,
    );
  }

  const useShell = !resolved.isDirectBinary && process.platform === 'win32';
  const cmd = useShell ? quoteWindowsArg(resolved.cmd) : resolved.cmd;
  const args = useShell ? effectiveArgs.map(quoteWindowsArg) : effectiveArgs;
  const proxyEnv = buildAgentProxyEnv(config, agentId);
  const proxyUrl = `http://127.0.0.1:${agentCfg.listenerPort}`;

  if (resolved.isElectronGui) {
    return new Promise<number>((resolve, reject) => {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
        env: { ...process.env, ...proxyEnv },
        shell: useShell,
      });
      child.once('error', reject);
      child.once('spawn', () => {
        child.unref();
        console.log(
          `Launched ${agentId} detached via ${proxyUrl} (pid=${child.pid ?? '-'}). You can safely close this terminal.`,
        );
        resolve(0);
      });
    });
  }

  return new Promise<number>((resolve, reject) => {
    const child = spawn(cmd, args, {
      stdio: 'inherit',
      env: { ...process.env, ...proxyEnv },
      shell: useShell,
    });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

function quoteWindowsArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()]/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}
