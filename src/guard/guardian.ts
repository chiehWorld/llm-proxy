import { AGENT_IDS } from '../config/presets.js';
import type {
  AgentId,
  AuditEvent,
  LlmProxyConfig,
  LlmProxyState,
  ProbeResult,
} from '../config/schema.js';
import { appendEvent } from '../config/store.js';
import type { IMihomoClient } from '../mihomo/types.js';
import { evaluateAgentEligibility } from '../probe/matcher.js';
import { probeOneViaMihomo } from '../probe/verifier.js';

export type GuardAgentAction =
  | 'ok'
  | 'ip-changed-same-country'
  | 'failover-switched'
  | 'rejected'
  | 'skipped';

export interface GuardAgentOutcome {
  agentId: AgentId;
  action: GuardAgentAction;
  nodeName?: string;
  newNodeName?: string;
  country?: string | null;
  ip?: string | null;
  closedConnections: number;
  reason?: string;
}

export interface GuardCycleReport {
  timestamp: string;
  outcomes: GuardAgentOutcome[];
}

export interface GuardCycleOptions {
  config: LlmProxyConfig;
  state: LlmProxyState;
  client: IMihomoClient;
  probeNode?: (nodeName: string, nodeType: string) => Promise<ProbeResult>;
  now?: () => Date;
  logger?: (event: AuditEvent) => void;
}

export async function rejectAgentAndCloseConnections(
  client: IMihomoClient,
  config: LlmProxyConfig,
  state: LlmProxyState,
  agentId: AgentId,
  reason: string,
  now: Date = new Date(),
): Promise<number> {
  const agentCfg = config.agents[agentId];
  const inboundName = `llm-${agentId}-in`;

  await client.selectProxy(agentCfg.groupName, 'REJECT');

  const connsResp = await client.getConnections();
  const conns = connsResp.connections ?? [];
  let closedCount = 0;

  for (const conn of conns) {
    const matchesGroup =
      Array.isArray(conn.chains) && conn.chains.includes(agentCfg.groupName);
    const matchesInbound = conn.metadata?.inboundName === inboundName;
    if (matchesGroup || matchesInbound) {
      try {
        await client.closeConnection(conn.id);
        closedCount += 1;
      } catch {
        // Connection may have already terminated.
      }
    }
  }

  const pin = state.pins[agentId];
  if (pin) {
    pin.status = 'rejected';
    pin.lastReason = reason;
  }

  appendEvent(state, {
    timestamp: now.toISOString(),
    level: 'error',
    agentId,
    action: 'reject',
    message: `Fail-closed REJECT for ${agentId}: ${reason} (closed ${closedCount} connection(s))`,
  });

  return closedCount;
}

export async function runGuardCycle(
  opts: GuardCycleOptions,
): Promise<GuardCycleReport> {
  const { config, state, client, logger } = opts;
  const nowDate = opts.now ? opts.now() : new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const probeFn =
    opts.probeNode ??
    ((nodeName: string, nodeType: string) =>
      probeOneViaMihomo(client, config, nodeName, nodeType));

  const proxiesResp = await client.getProxies();
  const outcomes: GuardAgentOutcome[] = [];

  for (const agentId of AGENT_IDS) {
    const agentCfg = config.agents[agentId];
    const pin = state.pins[agentId];

    if (!pin) {
      outcomes.push({
        agentId,
        action: 'skipped',
        closedConnections: 0,
        reason: 'unpinned',
      });
      continue;
    }

    if (pin.status === 'rejected') {
      outcomes.push({
        agentId,
        action: 'skipped',
        nodeName: pin.nodeName,
        closedConnections: 0,
        reason: 'already rejected',
      });
      continue;
    }

    const liveGroup = proxiesResp.proxies[agentCfg.groupName];
    const liveNow = liveGroup?.now;
    let violationReason: string | null = null;
    let probe: ProbeResult | null = null;

    if (liveNow && liveNow !== pin.nodeName) {
      violationReason = `external switch detected: live=${liveNow} expected=${pin.nodeName}`;
    } else {
      const nodeType = proxiesResp.proxies[pin.nodeName]?.type ?? 'Unknown';
      probe = await probeFn(pin.nodeName, nodeType);
      const check = evaluateAgentEligibility(agentCfg, probe);
      if (!check.eligible) {
        violationReason =
          probe.error ?? `eligibility failed: ${check.reasons.join('; ')}`;
      }
    }

    if (!violationReason && probe) {
      const prevBaselineIp = pin.baselineExitIp;
      pin.lastVerifiedAt = probe.checkedAt;
      pin.lastVerifiedIp = probe.exitIp;
      pin.lastVerifiedCountry = probe.effectiveCountry;
      pin.status = 'ok';

      if (prevBaselineIp && probe.exitIp && probe.exitIp !== prevBaselineIp) {
        const evt = appendEvent(state, {
          timestamp: nowIso,
          level: 'info',
          agentId,
          action: 'ip-changed-same-country',
          message: `Node "${pin.nodeName}" IP changed within ${probe.effectiveCountry ?? '?'}: ${prevBaselineIp} -> ${probe.exitIp}`,
        });
        logger?.(evt);
        outcomes.push({
          agentId,
          action: 'ip-changed-same-country',
          nodeName: pin.nodeName,
          country: probe.effectiveCountry,
          ip: probe.exitIp,
          closedConnections: 0,
          reason: `IP changed ${prevBaselineIp} -> ${probe.exitIp}`,
        });
      } else {
        outcomes.push({
          agentId,
          action: 'ok',
          nodeName: pin.nodeName,
          country: probe.effectiveCountry,
          ip: probe.exitIp,
          closedConnections: 0,
        });
      }
      continue;
    }

    const reason = violationReason ?? 'verification failed';
    const allowSet = new Set(agentCfg.allowCountries.map((c) => c.toUpperCase()));
    const targetCountry = pin.baselineCountry?.toUpperCase() ?? null;
    const cooldownMs = Math.max(0, agentCfg.cooldownMinutes) * 60_000;
    const cooldownElapsed =
      !pin.lastSwitchAt || nowMs - Date.parse(pin.lastSwitchAt) >= cooldownMs;
    const canFailover =
      agentCfg.failover === 'same-country' &&
      cooldownElapsed &&
      targetCountry !== null &&
      allowSet.has(targetCountry);

    if (canFailover && targetCountry) {
      const candidates = Object.values(state.probeCache)
        .filter((cached) => {
          if (cached.nodeName === pin.nodeName) return false;
          if (cached.effectiveCountry?.toUpperCase() !== targetCountry) {
            return false;
          }
          return evaluateAgentEligibility(agentCfg, cached).eligible;
        })
        .sort(
          (a, b) =>
            (a.latencyMs ?? Number.MAX_SAFE_INTEGER) -
            (b.latencyMs ?? Number.MAX_SAFE_INTEGER),
        );

      let switched = false;
      for (const candidate of candidates) {
        const liveCandidateType =
          proxiesResp.proxies[candidate.nodeName]?.type ?? candidate.nodeType;
        const verified = await probeFn(candidate.nodeName, liveCandidateType);
        state.probeCache[candidate.nodeName] = verified;
        if (
          evaluateAgentEligibility(agentCfg, verified).eligible &&
          verified.effectiveCountry?.toUpperCase() === targetCountry
        ) {
          const oldNode = pin.nodeName;
          await client.selectProxy(agentCfg.groupName, candidate.nodeName);
          pin.nodeName = candidate.nodeName;
          pin.baselineExitIp = verified.exitIp;
          pin.baselineCountry = verified.effectiveCountry;
          pin.lastVerifiedAt = verified.checkedAt;
          pin.lastVerifiedIp = verified.exitIp;
          pin.lastVerifiedCountry = verified.effectiveCountry;
          pin.lastSwitchAt = nowIso;
          pin.status = 'ok';
          pin.lastReason = `failover from "${oldNode}": ${reason}`;
          const evt = appendEvent(state, {
            timestamp: nowIso,
            level: 'warn',
            agentId,
            action: 'failover-switched',
            message: `Switched ${agentId} from "${oldNode}" to "${candidate.nodeName}" (${verified.effectiveCountry}/${verified.exitIp ?? '?'}) due to: ${reason}`,
          });
          logger?.(evt);
          outcomes.push({
            agentId,
            action: 'failover-switched',
            nodeName: oldNode,
            newNodeName: candidate.nodeName,
            country: verified.effectiveCountry,
            ip: verified.exitIp,
            closedConnections: 0,
            reason,
          });
          switched = true;
          break;
        }
      }

      if (switched) continue;
    }

    const rejectReason =
      agentCfg.failover === 'same-country' && !cooldownElapsed
        ? `${reason} (failover cooldown active)`
        : reason;
    const closedConnections = await rejectAgentAndCloseConnections(
      client,
      config,
      state,
      agentId,
      rejectReason,
      nowDate,
    );
    const lastEvent = state.events[state.events.length - 1];
    if (lastEvent) logger?.(lastEvent);

    outcomes.push({
      agentId,
      action: 'rejected',
      nodeName: pin.nodeName,
      country: probe?.effectiveCountry ?? null,
      ip: probe?.exitIp ?? null,
      closedConnections,
      reason: rejectReason,
    });
  }

  return { timestamp: nowIso, outcomes };
}

export async function startGuardianLoop(
  opts: Omit<GuardCycleOptions, 'now'> & {
    intervalSeconds: number;
    onReport?: (report: GuardCycleReport) => void | Promise<void>;
    signal?: AbortSignal;
  },
): Promise<void> {
  const intervalMs = Math.max(5, opts.intervalSeconds) * 1000;
  let stopped = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let resolveWait: (() => void) | null = null;

  const stop = () => {
    stopped = true;
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    resolveWait?.();
    resolveWait = null;
  };

  const onSigInt = () => stop();
  const onSigTerm = () => stop();
  const onAbort = () => stop();

  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (!stopped && !opts.signal?.aborted) {
      const report = await runGuardCycle(opts);
      await opts.onReport?.(report);
      if (stopped || opts.signal?.aborted) break;

      await new Promise<void>((resolve) => {
        resolveWait = resolve;
        wakeTimer = setTimeout(() => {
          wakeTimer = null;
          resolveWait = null;
          resolve();
        }, intervalMs);
      });
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}
