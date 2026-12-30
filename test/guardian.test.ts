import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/presets.js';
import type { LlmProxyConfig, ProbeResult } from '../src/config/schema.js';
import { createEmptyState } from '../src/config/store.js';
import { runGuardCycle } from '../src/guard/guardian.js';
import type { IMihomoClient } from '../src/mihomo/types.js';

function freshConfig(): LlmProxyConfig {
  return structuredClone(DEFAULT_CONFIG);
}

function makeMockClient(overrides?: {
  liveGroupNow?: Record<string, string>;
  connections?: Array<{
    id: string;
    chains: string[];
    inboundName?: string;
  }>;
}): IMihomoClient {
  const liveNow = overrides?.liveGroupNow ?? {
    'LLM-Antigravity': 'US-Node-1',
    'LLM-Codex': 'JP-Node-1',
    'LLM-Claude': 'US-Node-1',
  };
  return {
    getVersion: vi.fn(async () => ({ version: '1.19.0' })),
    getConfigs: vi.fn(async () => ({})),
    reloadConfig: vi.fn(async () => undefined),
    getProxies: vi.fn(async () => ({
      proxies: {
        'LLM-Antigravity': {
          name: 'LLM-Antigravity',
          type: 'Selector',
          now: liveNow['LLM-Antigravity'],
        },
        'LLM-Codex': {
          name: 'LLM-Codex',
          type: 'Selector',
          now: liveNow['LLM-Codex'],
        },
        'LLM-Claude': {
          name: 'LLM-Claude',
          type: 'Selector',
          now: liveNow['LLM-Claude'],
        },
        'US-Node-1': { name: 'US-Node-1', type: 'Trojan' },
        'US-Node-2': { name: 'US-Node-2', type: 'Trojan' },
      },
    })),
    selectProxy: vi.fn(async () => undefined),
    getConnections: vi.fn(async () => ({
      downloadTotal: 0,
      uploadTotal: 0,
      connections: (overrides?.connections ?? []).map((c) => ({
        id: c.id,
        metadata: { inboundName: c.inboundName },
        upload: 0,
        download: 0,
        start: '2026-01-01T00:00:00.000Z',
        chains: c.chains,
      })),
    })),
    closeConnection: vi.fn(async () => undefined),
    getProxyDelay: vi.fn(async () => ({ delay: 80 })),
  };
}

function makeProbe(overrides: Partial<ProbeResult>): ProbeResult {
  return {
    nodeName: 'US-Node-1',
    nodeType: 'Trojan',
    exitIp: '198.51.100.1',
    cfLoc: 'US',
    openaiLoc: 'US',
    claudeLoc: 'US',
    googleOk: true,
    openaiOk: true,
    claudeOk: true,
    effectiveCountry: 'US',
    regionMismatch: false,
    claimedRegionHint: 'US',
    latencyMs: 90,
    checkedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('runGuardCycle', () => {
  it('fails closed to REJECT on HK drift and closes only agent connections', async () => {
    const config = freshConfig();
    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
    };

    const client = makeMockClient({
      connections: [
        { id: 'conn-ai', chains: ['US-Node-1', 'LLM-Antigravity'] },
        { id: 'conn-yt', chains: ['HK-Fast', 'YouTube'] },
      ],
    });

    const report = await runGuardCycle({
      config,
      state,
      client,
      probeNode: async () =>
        makeProbe({
          cfLoc: 'HK',
          openaiLoc: 'HK',
          claudeLoc: 'HK',
          effectiveCountry: 'HK',
          regionMismatch: true,
          googleOk: false,
        }),
    });

    expect(client.selectProxy).toHaveBeenCalledWith('LLM-Antigravity', 'REJECT');
    expect(client.closeConnection).toHaveBeenCalledTimes(1);
    expect(client.closeConnection).toHaveBeenCalledWith('conn-ai');
    expect(state.pins.antigravity?.status).toBe('rejected');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('rejected');
  });

  it('triggers fail-closed REJECT on external switch mismatch', async () => {
    const config = freshConfig();
    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
    };
    const client = makeMockClient({
      liveGroupNow: { 'LLM-Antigravity': 'HK-Sneaky' },
    });

    const report = await runGuardCycle({
      config,
      state,
      client,
      probeNode: vi.fn(),
    });

    expect(client.selectProxy).toHaveBeenCalledWith('LLM-Antigravity', 'REJECT');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('rejected');
  });

  it('keeps session alive when IP changes within the same allowed country', async () => {
    const config = freshConfig();
    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
    };
    const client = makeMockClient();

    const report = await runGuardCycle({
      config,
      state,
      client,
      probeNode: async () => makeProbe({ exitIp: '198.51.100.99' }),
    });

    expect(client.selectProxy).not.toHaveBeenCalled();
    expect(client.closeConnection).not.toHaveBeenCalled();
    expect(state.pins.antigravity?.status).toBe('ok');
    expect(state.pins.antigravity?.lastVerifiedIp).toBe('198.51.100.99');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('ip-changed-same-country');
  });

  it('respects cooldown in same-country failover mode', async () => {
    const config = freshConfig();
    config.agents.antigravity.failover = 'same-country';
    config.agents.antigravity.cooldownMinutes = 720;

    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
      lastSwitchAt: '2026-01-02T00:00:00.000Z',
    };
    state.probeCache['US-Node-2'] = makeProbe({ nodeName: 'US-Node-2' });

    const client = makeMockClient();
    const report = await runGuardCycle({
      config,
      state,
      client,
      now: () => new Date('2026-01-02T01:00:00.000Z'),
      probeNode: async () => makeProbe({ error: 'timeout', exitIp: null }),
    });

    expect(client.selectProxy).toHaveBeenCalledWith('LLM-Antigravity', 'REJECT');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('rejected');
  });

  it('switches to live-verified same-country backup after cooldown', async () => {
    const config = freshConfig();
    config.agents.antigravity.failover = 'same-country';
    config.agents.antigravity.cooldownMinutes = 60;

    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
      lastSwitchAt: '2026-01-01T00:00:00.000Z',
    };
    state.probeCache['US-Node-2'] = makeProbe({
      nodeName: 'US-Node-2',
      latencyMs: 50,
    });

    const client = makeMockClient();
    const report = await runGuardCycle({
      config,
      state,
      client,
      now: () => new Date('2026-01-02T00:00:00.000Z'),
      probeNode: async (nodeName) => {
        if (nodeName === 'US-Node-1') {
          return makeProbe({
            nodeName,
            error: 'connection reset',
            exitIp: null,
          });
        }
        return makeProbe({ nodeName, exitIp: '198.51.100.22' });
      },
    });

    expect(client.selectProxy).toHaveBeenCalledWith(
      'LLM-Antigravity',
      'US-Node-2',
    );
    expect(state.pins.antigravity?.nodeName).toBe('US-Node-2');
    expect(state.pins.antigravity?.status).toBe('ok');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('failover-switched');
  });

  it('falls back to REJECT if backup fails live re-probe', async () => {
    const config = freshConfig();
    config.agents.antigravity.failover = 'same-country';
    config.agents.antigravity.cooldownMinutes = 60;

    const state = createEmptyState();
    state.pins.antigravity = {
      agentId: 'antigravity',
      nodeName: 'US-Node-1',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
    };
    state.probeCache['US-Node-2'] = makeProbe({ nodeName: 'US-Node-2' });

    const client = makeMockClient();
    const report = await runGuardCycle({
      config,
      state,
      client,
      probeNode: async (nodeName) =>
        makeProbe({
          nodeName,
          cfLoc: 'HK',
          effectiveCountry: 'HK',
          regionMismatch: true,
          googleOk: false,
        }),
    });

    expect(client.selectProxy).toHaveBeenCalledWith('LLM-Antigravity', 'REJECT');
    expect(
      report.outcomes.find((o) => o.agentId === 'antigravity')?.action,
    ).toBe('rejected');
  });
});
