#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { Command } from 'commander';
import pc from 'picocolors';
import {
  installToClashVerge,
  writeGeneratedScript,
} from './compiler/installer.js';
import { compileOverrideScript } from './compiler/override-script.js';
import { AGENT_IDS } from './config/presets.js';
import type {
  AgentId,
  LlmProxyConfig,
  ProbeResult,
  ProxyMode,
} from './config/schema.js';
import {
  appendEvent,
  getConfigPath,
  getGeneratedScriptPath,
  getRuntimeConfigPath,
  getRuntimeLogPath,
  getStatePath,
  loadConfig,
  loadState,
  saveConfig,
  saveState,
} from './config/store.js';
import {
  rejectAgentAndCloseConnections,
  runGuardCycle,
  startGuardianLoop,
} from './guard/guardian.js';
import { listSelectableNodes } from './mihomo/client.js';
import {
  connectMihomo,
  discoverMihomoEndpoints,
  findClashVergeDir,
  formatEndpointForDisplay,
} from './mihomo/discovery.js';
import { evaluateAgentEligibility } from './probe/matcher.js';
import { probeAllNodes, probeOneViaMihomo } from './probe/verifier.js';
import {
  buildAgentProxyEnv,
  formatShellEnv,
  runAgentCommand,
  type SupportedShell,
} from './runner/launcher.js';
import {
  resolveSubscriptionFile,
  writeSidecarConfig,
} from './sidecar/config-builder.js';
import {
  connectSidecar,
  findMihomoBinary,
  getSidecarStatus,
  startSidecar,
  stopSidecar,
} from './sidecar/manager.js';

function assertAgentId(raw: string): AgentId {
  const normalized = raw.trim().toLowerCase() as AgentId;
  if (!AGENT_IDS.includes(normalized)) {
    throw new Error(
      `Unknown agent "${raw}". Expected one of: ${AGENT_IDS.join(', ')}.`,
    );
  }
  return normalized;
}

function formatDuration(fromIso: string, nowMs = Date.now()): string {
  const startMs = Date.parse(fromIso);
  if (Number.isNaN(startMs)) return '-';
  const diffSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const days = Math.floor(diffSec / 86400);
  const hours = Math.floor((diffSec % 86400) / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

function printTable(headers: string[], rows: string[][]): void {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => stripAnsi(r[i] ?? '').length)),
  );
  const pad = (val: string, width: number) =>
    val + ' '.repeat(Math.max(0, width - stripAnsi(val).length));
  console.log(headers.map((h, i) => pc.bold(pad(h, widths[i]))).join('  '));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  for (const row of rows) {
    console.log(row.map((c, i) => pad(c, widths[i])).join('  '));
  }
}

function printProbeRowFlag(ok: boolean): string {
  return ok ? pc.green('OK') : pc.red('NO');
}

function printProbeTable(results: ProbeResult[]): void {
  const rows = results.map((r) => {
    const claimed = r.claimedRegionHint ?? '-';
    const realExit = r.error
      ? pc.red('ERR')
      : r.effectiveCountry
        ? r.regionMismatch
          ? pc.yellow(`${r.effectiveCountry} ⚠`)
          : pc.green(r.effectiveCountry)
        : pc.dim('?');
    const ip = r.exitIp ?? (r.error ? truncate(r.error, 22) : '-');
    const latency = r.latencyMs !== null ? `${r.latencyMs}ms` : '-';
    return [
      truncate(r.nodeName, 32),
      claimed,
      realExit,
      ip,
      printProbeRowFlag(r.googleOk),
      printProbeRowFlag(r.openaiOk),
      printProbeRowFlag(r.claudeOk),
      latency,
    ];
  });
  printTable(
    ['Node', 'Claimed', 'Real Exit', 'IP', 'Google', 'OpenAI', 'Claude', 'RTT'],
    rows,
  );
}

function detectDefaultShell(): SupportedShell {
  if (process.platform === 'win32') return 'powershell';
  const sh = process.env.SHELL ?? '';
  if (sh.includes('zsh')) return 'zsh';
  if (sh.includes('fish')) return 'fish';
  return 'bash';
}

async function connectActiveMihomo(config: LlmProxyConfig, timeoutMs = 1500) {
  if (config.mode === 'sidecar') {
    return connectSidecar(config, timeoutMs);
  }
  return connectMihomo(config, timeoutMs);
}

async function syncOverride(
  config: LlmProxyConfig,
  install: boolean,
): Promise<void> {
  const state = await loadState();
  const generatedPath = await writeGeneratedScript(config, state);
  console.log(`${pc.green('Generated')} override script: ${generatedPath}`);

  if (install) {
    const scriptContent = compileOverrideScript(config, state);
    const result = await installToClashVerge(config, scriptContent);
    if (result.installed) {
      console.log(
        `${pc.green('Installed')} (${result.mode}): ${result.scriptPath}`,
      );
      if (result.backupPath) {
        console.log(`${pc.dim('Backup')}: ${result.backupPath}`);
      }
      console.log(
        pc.yellow(
          'Reload your active profile / Extend Script in Clash Verge Rev to apply.',
        ),
      );
    } else {
      console.log(
        pc.yellow(`Auto-install skipped: ${result.reason ?? 'unknown'}`),
      );
      for (const line of result.manualInstructions) {
        console.log(`  - ${line}`);
      }
    }
  } else {
    console.log(
      pc.dim(
        'Tip: pass --install to chain this into Clash Verge Rev automatically.',
      ),
    );
  }
}

async function syncActiveMode(
  config: LlmProxyConfig,
  install: boolean,
): Promise<void> {
  if (config.mode === 'sidecar') {
    const state = await loadState();
    const { configPath, nodeCount, subscriptionPath } =
      await writeSidecarConfig(config, state);
    console.log(
      `${pc.green('Generated')} sidecar config: ${configPath} (${nodeCount} real nodes from ${subscriptionPath})`,
    );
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
          // Node may have been removed from updated subscription.
        }
      }
      console.log(pc.green('Reloaded running sidecar Mihomo.'));
    } catch {
      console.log(pc.dim('Sidecar not running. Run `llmp daemon start` to launch it.'));
    }
    return;
  }

  await syncOverride(config, install);
}

const program = new Command();

program
  .name('llmp')
  .description(
    'Cross-platform CLI companion for Clash Verge Rev / Mihomo with verified, pinned, anti-ban routing for Antigravity, Codex, and Claude Code.',
  )
  .version('0.1.0');

program
  .command('init')
  .description('Initialize ~/.llm-proxy/config.yaml and prepare sidecar (default) or override mode')
  .option('--mode <mode>', 'Routing mode: sidecar (zero-touch Clash Verge) | override')
  .option('--install', 'In override mode, automatically chain script into Clash Verge Rev', false)
  .action(async (opts: { mode?: string; install: boolean }) => {
    const config = await loadConfig();
    if (opts.mode) {
      if (opts.mode !== 'sidecar' && opts.mode !== 'override') {
        throw new Error(`Invalid mode "${opts.mode}". Expected "sidecar" or "override".`);
      }
      config.mode = opts.mode as ProxyMode;
    }

    const vergeDir = await findClashVergeDir(config);
    if (vergeDir && !config.mihomo.clashVergeDir) {
      config.mihomo.clashVergeDir = vergeDir;
    }
    if (config.mode === 'sidecar' && !config.sidecar.secret) {
      config.sidecar.secret = randomBytes(24).toString('hex');
    }

    const configPath = await saveConfig(config);
    const state = await loadState();
    await saveState(state);

    console.log(`${pc.green('Config')} saved: ${configPath} (mode: ${pc.bold(config.mode)})`);
    console.log(`${pc.dim('State')} file: ${getStatePath()}`);
    if (vergeDir) {
      console.log(`${pc.green('Detected')} Clash Verge Rev dir (read-only source): ${vergeDir}`);
    } else {
      console.log(pc.yellow('Clash Verge Rev dir not detected automatically.'));
    }

    if (config.mode === 'sidecar') {
      const bin = await findMihomoBinary(config);
      console.log(
        `Mihomo binary: ${bin ? pc.green(bin) : pc.yellow('not found (set sidecar.mihomoBinary)')}`,
      );
      try {
        const res = await writeSidecarConfig(config, state);
        console.log(
          `${pc.green('Generated')} sidecar config: ${res.configPath} (${res.nodeCount} real nodes)`,
        );
      } catch (err) {
        console.log(
          pc.yellow(`Could not build sidecar config yet: ${(err as Error).message}`),
        );
      }
      console.log('\nNext steps (Clash Verge Rev stays 100% untouched):');
      console.log('  1. Run `llmp daemon start` to start the isolated sidecar.');
      console.log('  2. Run `llmp doctor` to verify listeners & nodes.');
      console.log('  3. Run `llmp probe` to verify real exit countries.');
      console.log('  4. Run `llmp pin codex "<JP node>"` (and claude / antigravity).');
      console.log('  5. Run `llmp run codex` or `llmp guard --interval 300`.');
    } else {
      const endpoints = await discoverMihomoEndpoints(config);
      console.log(`${pc.dim('Candidate Mihomo endpoints')}:`);
      for (const ep of endpoints) {
        console.log(`  - ${formatEndpointForDisplay(ep)}`);
      }
      await syncOverride(config, opts.install);
    }
  });

const daemonCmd = program
  .command('daemon')
  .description('Manage the isolated sidecar Mihomo process (zero-touch Clash Verge mode)');

daemonCmd
  .command('start')
  .description('Generate runtime config from subscription (read-only) and start/reload sidecar')
  .action(async () => {
    const config = await loadConfig();
    const state = await loadState();
    const res = await startSidecar(config, state);
    if (res.reloaded) {
      console.log(
        `${pc.green('Reloaded')} sidecar Mihomo (${res.version}, ${res.nodeCount} nodes, pid=${res.pid ?? '-'}).`,
      );
    } else {
      console.log(
        `${pc.green('Started')} sidecar Mihomo (${res.version}, ${res.nodeCount} nodes, pid=${res.pid ?? '-'}).`,
      );
    }
    console.log(
      `${pc.dim('Controller')}: http://${config.sidecar.controllerHost}:${config.sidecar.controllerPort}`,
    );
    console.log(`${pc.dim('Runtime config')}: ${res.configPath}`);
    console.log(`${pc.dim('Log file')}: ${getRuntimeLogPath()}`);
  });

daemonCmd
  .command('stop')
  .description('Stop the isolated sidecar Mihomo process')
  .action(async () => {
    const config = await loadConfig();
    const res = await stopSidecar(config);
    if (res.stopped) {
      console.log(`${pc.green('Stopped')} sidecar Mihomo (pid=${res.pid ?? '-'}).`);
    } else {
      console.log(pc.dim('Sidecar Mihomo was not running.'));
    }
  });

daemonCmd
  .command('restart')
  .description('Restart the isolated sidecar Mihomo process')
  .action(async () => {
    const config = await loadConfig();
    const state = await loadState();
    await stopSidecar(config);
    const res = await startSidecar(config, state);
    console.log(
      `${pc.green('Restarted')} sidecar Mihomo (${res.version}, ${res.nodeCount} nodes, pid=${res.pid ?? '-'}).`,
    );
  });

daemonCmd
  .command('status')
  .description('Show sidecar Mihomo daemon status')
  .action(async () => {
    const config = await loadConfig();
    const st = await getSidecarStatus(config);
    console.log(
      `Sidecar status: ${st.running ? pc.green('RUNNING') : pc.yellow('STOPPED')}`,
    );
    if (st.version) console.log(`Version: ${st.version}`);
    if (st.pid) console.log(`PID: ${st.pid}`);
    console.log(`Controller: ${formatEndpointForDisplay(st.endpoint)}`);
    console.log(`Binary: ${st.binaryPath ?? pc.red('not found')}`);
    console.log(`Subscription (read-only): ${st.subscriptionPath ?? pc.red('not found')}`);
    console.log(`Runtime config: ${getRuntimeConfigPath()}`);
    console.log(`Log file: ${getRuntimeLogPath()}`);
  });

program
  .command('sync')
  .description('Regenerate sidecar runtime config (or Clash Verge override script in override mode)')
  .option('--install', 'In override mode, automatically chain override script into Clash Verge Rev', false)
  .action(async (opts: { install: boolean }) => {
    const config = await loadConfig();
    await syncActiveMode(config, opts.install);
  });

program
  .command('doctor')
  .description('Diagnose Mihomo connection, groups, listeners, and pin health')
  .action(async () => {
    const config = await loadConfig();
    const state = await loadState();

    console.log(pc.bold(`llm-proxy doctor (mode: ${config.mode})`));
    console.log(`Config: ${getConfigPath()}`);

    const vergeDir = await findClashVergeDir(config);
    console.log(
      `Clash Verge Rev dir: ${vergeDir ? pc.green(vergeDir) : pc.yellow('not found')}`,
    );

    if (config.mode === 'sidecar') {
      const bin = await findMihomoBinary(config);
      console.log(
        `Mihomo binary: ${bin ? pc.green(bin) : pc.red('not found')}`,
      );
      try {
        const sub = await resolveSubscriptionFile(config);
        console.log(`Subscription (read-only): ${pc.green(sub)}`);
      } catch (err) {
        console.log(
          `Subscription (read-only): ${pc.red((err as Error).message)}`,
        );
      }
      console.log(pc.dim('Clash Verge Rev config: untouched (sidecar mode)'));
    } else {
      console.log(`Generated script: ${getGeneratedScriptPath()}`);
    }

    let conn: Awaited<ReturnType<typeof connectActiveMihomo>>;
    try {
      conn = await connectActiveMihomo(config);
    } catch (err) {
      console.log(pc.red(`Mihomo connection: FAILED - ${(err as Error).message}`));
      process.exitCode = 1;
      return;
    }

    console.log(
      `Mihomo connection: ${pc.green('OK')} (${formatEndpointForDisplay(conn.endpoint)}, version ${conn.version.version})`,
    );

    const [cfg, proxiesResp] = await Promise.all([
      conn.client.getConfigs(),
      conn.client.getProxies(),
    ]);

    if (config.mode === 'override') {
      const tunEnabled = cfg.tun?.enable === true;
      console.log(
        `TUN mode: ${tunEnabled ? pc.green('ON') : pc.yellow('OFF (recommended for desktop process rules)')}`,
      );
      console.log(
        `Find process mode: ${cfg['find-process-mode'] ?? pc.dim('default')}`,
      );
    }
    console.log(
      `IPv6: ${cfg.ipv6 === false ? pc.green('disabled (leak-safe)') : pc.yellow('enabled (consider disableIpv6: true)')}`,
    );

    const probeGroups = Object.keys(proxiesResp.proxies).filter((name) =>
      /^LLM-Probe-\d+$/.test(name),
    );
    console.log(
      `Probe groups: ${probeGroups.length > 0 ? pc.green(probeGroups.join(', ')) : pc.red('MISSING')}`,
    );

    console.log('\nAgent groups:');
    for (const id of AGENT_IDS) {
      const agent = config.agents[id];
      const live = proxiesResp.proxies[agent.groupName];
      const pin = state.pins[id];
      if (!live) {
        console.log(`  ${id}: ${pc.red(`group "${agent.groupName}" missing`)}`);
        continue;
      }
      const statusStr = pin
        ? pin.status === 'ok'
          ? pc.green('ok')
          : pc.red(pin.status)
        : pc.yellow('unpinned');
      const liveMatch =
        pin && live.now && live.now !== pin.nodeName
          ? pc.red(` (DRIFT: live=${live.now} vs pin=${pin.nodeName})`)
          : '';
      console.log(
        `  ${id}: group=${agent.groupName} port=127.0.0.1:${agent.listenerPort} live=${live.now ?? '-'} status=${statusStr}${liveMatch}`,
      );
    }

    const selectable = listSelectableNodes(proxiesResp);
    console.log(`\nSelectable airport nodes discovered: ${selectable.length}`);
  });

program
  .command('probe')
  .description('Probe airport nodes via isolated LLM-Probe listeners to verify real exit countries')
  .option('-f, --filter <regex>', 'Filter node names by regex (case-insensitive)')
  .option('-c, --concurrency <number>', 'Parallel probe workers', (v) =>
    Number.parseInt(v, 10),
  )
  .option('-t, --timeout <ms>', 'Per-node probe timeout in ms', (v) =>
    Number.parseInt(v, 10),
  )
  .action(
    async (opts: {
      filter?: string;
      concurrency?: number;
      timeout?: number;
    }) => {
      const config = await loadConfig();
      const state = await loadState();
      const { client } = await connectActiveMihomo(config);
      const proxiesResp = await client.getProxies();
      let nodes = listSelectableNodes(proxiesResp);

      if (opts.filter) {
        const re = new RegExp(opts.filter, 'i');
        nodes = nodes.filter((n) => re.test(n.name));
      }

      if (nodes.length === 0) {
        console.log(pc.yellow('No matching airport nodes found.'));
        return;
      }

      console.log(
        `Probing ${nodes.length} node(s) using isolated LLM-Probe listeners...`,
      );
      const results = await probeAllNodes(client, config, nodes, {
        concurrency: opts.concurrency,
        timeoutMs: opts.timeout,
        onProgress: (done, total, r) => {
          const tag = r.error
            ? pc.red('ERR')
            : r.regionMismatch
              ? pc.yellow(`${r.effectiveCountry ?? '?'}⚠`)
              : pc.green(r.effectiveCountry ?? '?');
          process.stderr.write(
            `\r[${done}/${total}] ${truncate(r.nodeName, 36)} -> ${tag}     `,
          );
        },
      });
      process.stderr.write('\n\n');

      for (const r of results) {
        state.probeCache[r.nodeName] = r;
      }
      state.lastProbeAt = new Date().toISOString();
      await saveState(state);

      printProbeTable(results);

      const mismatches = results.filter((r) => !r.error && r.regionMismatch);
      if (mismatches.length > 0) {
        console.log(
          pc.yellow(
            `\nDetected ${mismatches.length} node(s) with region mismatch (e.g. claimed name or service loc differs from real exit).`,
          ),
        );
      }
    },
  );

program
  .command('nodes')
  .description('List cached verified nodes filtered by agent eligibility or country')
  .option('-a, --agent <agent>', 'Filter eligible nodes for agent (antigravity|codex|claude)')
  .option('--country <code>', 'Filter by real effective country code (e.g. US, JP)')
  .action(async (opts: { agent?: string; country?: string }) => {
    const config = await loadConfig();
    const state = await loadState();
    let results = Object.values(state.probeCache);

    if (results.length === 0) {
      console.log(pc.yellow('Probe cache is empty. Run `llmp probe` first.'));
      return;
    }

    if (opts.country) {
      const cc = opts.country.trim().toUpperCase();
      results = results.filter((r) => r.effectiveCountry === cc);
    }

    if (opts.agent) {
      const agentId = assertAgentId(opts.agent);
      const agentCfg = config.agents[agentId];
      results = results.filter(
        (r) => evaluateAgentEligibility(agentCfg, r).eligible,
      );
      console.log(
        pc.bold(
          `Eligible nodes for ${agentId} (allow: ${agentCfg.allowCountries.join(',')}, unlock: ${agentCfg.requireUnlock}):`,
        ),
      );
    }

    results.sort(
      (a, b) =>
        (a.latencyMs ?? Number.MAX_SAFE_INTEGER) -
        (b.latencyMs ?? Number.MAX_SAFE_INTEGER),
    );

    if (results.length === 0) {
      console.log(pc.yellow('No nodes match the requested filter.'));
      return;
    }
    printProbeTable(results);
  });

program
  .command('pin <agent> <node>')
  .description('Pin an agent to a single verified node (fail-closed against wrong regions)')
  .option('--force', 'Bypass eligibility check (NOT recommended)', false)
  .option('--install', 'In override mode, update Clash Verge Rev script after pinning', false)
  .action(
    async (
      rawAgent: string,
      nodeName: string,
      opts: { force: boolean; install: boolean },
    ) => {
      const agentId = assertAgentId(rawAgent);
      const config = await loadConfig();
      const state = await loadState();
      const agentCfg = config.agents[agentId];
      const { client } = await connectActiveMihomo(config);

      const proxiesResp = await client.getProxies();
      const nodeMeta = proxiesResp.proxies[nodeName];
      if (!nodeMeta) {
        throw new Error(`Node "${nodeName}" not found in Mihomo proxies.`);
      }
      if (!proxiesResp.proxies[agentCfg.groupName]) {
        throw new Error(
          `Group "${agentCfg.groupName}" not found in Mihomo.`,
        );
      }

      let probe = state.probeCache[nodeName];
      if (!probe) {
        console.log(`Node not in cache; live-probing "${nodeName}"...`);
        probe = await probeOneViaMihomo(client, config, nodeName, nodeMeta.type);
        state.probeCache[nodeName] = probe;
      }

      const check = evaluateAgentEligibility(agentCfg, probe);
      if (!check.eligible && !opts.force) {
        console.log(
          pc.red(
            `Refusing to pin "${nodeName}" to ${agentId}: ${check.reasons.join('; ')}`,
          ),
        );
        console.log(
          pc.dim(
            'Use `llmp nodes --agent ' +
              agentId +
              '` to see compliant nodes, or --force to override.',
          ),
        );
        process.exitCode = 1;
        return;
      }

      await client.selectProxy(agentCfg.groupName, nodeName);
      const nowIso = new Date().toISOString();
      state.pins[agentId] = {
        agentId,
        nodeName,
        pinnedAt: nowIso,
        baselineExitIp: probe.exitIp,
        baselineCountry: probe.effectiveCountry,
        lastVerifiedAt: probe.checkedAt,
        lastVerifiedIp: probe.exitIp,
        lastVerifiedCountry: probe.effectiveCountry,
        status: 'ok',
        lastReason:
          opts.force && !check.eligible
            ? `forced: ${check.reasons.join('; ')}`
            : 'pinned',
      };
      appendEvent(state, {
        level: 'info',
        agentId,
        action: 'pin',
        message: `Pinned ${agentId} to "${nodeName}" (${probe.effectiveCountry ?? '?'} / ${probe.exitIp ?? '?'})`,
      });
      await saveState(state);

      if (config.mode === 'sidecar') {
        await writeSidecarConfig(config, state);
      } else {
        await syncOverride(config, opts.install);
      }

      console.log(
        `${pc.green('Pinned')} ${pc.bold(agentId)} -> ${nodeName} (${probe.effectiveCountry ?? '?'} / ${probe.exitIp ?? '?'})`,
      );
    },
  );

program
  .command('reject <agent>')
  .description('Manually trigger Fail-Closed REJECT and close active connections for an agent')
  .action(async (rawAgent: string) => {
    const agentId = assertAgentId(rawAgent);
    const config = await loadConfig();
    const state = await loadState();
    const { client } = await connectActiveMihomo(config);
    const closed = await rejectAgentAndCloseConnections(
      client,
      config,
      state,
      agentId,
      'manual reject',
    );
    await saveState(state);
    if (config.mode === 'sidecar') {
      await writeSidecarConfig(config, state);
    }
    console.log(
      `${pc.red('REJECTED')} ${agentId}; closed ${closed} active connection(s).`,
    );
  });

program
  .command('unpin <agent>')
  .description('Remove pin record for an agent')
  .action(async (rawAgent: string) => {
    const agentId = assertAgentId(rawAgent);
    const state = await loadState();
    delete state.pins[agentId];
    appendEvent(state, {
      level: 'info',
      agentId,
      action: 'unpin',
      message: `Unpinned ${agentId}`,
    });
    await saveState(state);
    console.log(`${pc.green('Unpinned')} ${agentId}.`);
  });

program
  .command('status')
  .description('Show pinned node, live Mihomo state, exit IP, and stability duration for all agents')
  .action(async () => {
    const config = await loadConfig();
    const state = await loadState();
    let liveProxies: Record<string, { now?: string }> | null = null;
    try {
      const { client } = await connectActiveMihomo(config, 1000);
      liveProxies = (await client.getProxies()).proxies;
    } catch {
      console.log(
        pc.yellow(
          config.mode === 'sidecar'
            ? '(Sidecar not running; showing persisted state only. Run `llmp daemon start`.)\n'
            : '(Mihomo unreachable; showing persisted state only)\n',
        ),
      );
    }

    const rows = AGENT_IDS.map((id) => {
      const agent = config.agents[id];
      const pin = state.pins[id];
      const liveNow = liveProxies?.[agent.groupName]?.now ?? '-';
      if (!pin) {
        return [
          id,
          `:${agent.listenerPort}`,
          agent.allowCountries.join(','),
          '-',
          truncate(liveNow, 26),
          '-',
          '-',
          pc.yellow('unpinned'),
        ];
      }
      const statusText =
        pin.status === 'ok'
          ? liveNow !== '-' && liveNow !== pin.nodeName
            ? pc.red('mismatch')
            : pc.green('ok')
          : pc.red(pin.status);
      return [
        id,
        `:${agent.listenerPort}`,
        agent.allowCountries.join(','),
        truncate(pin.nodeName, 26),
        truncate(liveNow, 26),
        `${pin.lastVerifiedCountry ?? '?'} / ${pin.lastVerifiedIp ?? '?'}`,
        formatDuration(pin.pinnedAt),
        statusText,
      ];
    });

    printTable(
      ['Agent', 'Port', 'Allow', 'Pinned Node', 'Live', 'Verified Exit', 'Stable', 'Status'],
      rows,
    );
  });

program
  .command('env <agent>')
  .description('Print proxy environment variables for an agent listener')
  .option('--shell <shell>', 'Shell format: bash|zsh|powershell|fish|cmd')
  .action(async (rawAgent: string, opts: { shell?: string }) => {
    const agentId = assertAgentId(rawAgent);
    const config = await loadConfig();
    const shell = (opts.shell ?? detectDefaultShell()) as SupportedShell;
    const env = buildAgentProxyEnv(config, agentId);
    console.log(formatShellEnv(env, shell));
  });

program
  .command('run <agent> [args...]')
  .description('Run an agent command with its dedicated listener proxy env after safety check')
  .option('--skip-check', 'Skip pre-flight pin/live verification check', false)
  .action(
    async (
      rawAgent: string,
      args: string[],
      opts: { skipCheck: boolean },
    ) => {
      const agentId = assertAgentId(rawAgent);
      const config = await loadConfig();
      const state = await loadState();
      let client = null;
      if (!opts.skipCheck) {
        client = (await connectActiveMihomo(config)).client;
      }
      const code = await runAgentCommand(
        config,
        state,
        client,
        agentId,
        args,
        { skipCheck: opts.skipCheck },
      );
      process.exitCode = code;
    },
  );

program
  .command('guard')
  .description('Monitor pinned agents and fail-closed REJECT if exit drifts or dies')
  .option('-i, --interval <seconds>', 'Check interval in seconds', (v) =>
    Number.parseInt(v, 10),
  )
  .option('--once', 'Run a single verification cycle and exit', false)
  .action(async (opts: { interval?: number; once: boolean }) => {
    const config = await loadConfig();
    const state = await loadState();
    const { client, endpoint } = await connectActiveMihomo(config);
    const intervalSeconds = opts.interval ?? config.probe.intervalSeconds;

    const printReport = (report: Awaited<ReturnType<typeof runGuardCycle>>) => {
      console.log(pc.dim(`[${report.timestamp}] guard cycle`));
      for (const o of report.outcomes) {
        const badge =
          o.action === 'ok'
            ? pc.green('OK')
            : o.action === 'ip-changed-same-country'
              ? pc.cyan('IP-CHG')
              : o.action === 'failover-switched'
                ? pc.yellow('SWITCH')
                : o.action === 'rejected'
                  ? pc.red('REJECT')
                  : pc.dim('SKIP');
        console.log(
          `  ${o.agentId}: ${badge} ${o.nodeName ?? ''} ${o.newNodeName ? `-> ${o.newNodeName}` : ''} ${o.country ? `(${o.country}/${o.ip ?? '?'})` : ''} ${o.closedConnections > 0 ? `[closed ${o.closedConnections}]` : ''} ${o.reason ?? ''}`,
        );
      }
    };

    if (opts.once) {
      const report = await runGuardCycle({ config, state, client });
      await saveState(state);
      printReport(report);
      return;
    }

    console.log(
      `Starting anti-ban guardian (mode: ${config.mode}, endpoint: ${formatEndpointForDisplay(endpoint)}, interval: ${intervalSeconds}s). Press Ctrl+C to stop.`,
    );
    await startGuardianLoop({
      config,
      state,
      client,
      intervalSeconds,
      onReport: async (report) => {
        await saveState(state);
        printReport(report);
      },
    });
  });

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(pc.red(`Error: ${(err as Error).message}`));
  process.exit(1);
});
