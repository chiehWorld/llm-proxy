import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/presets.js';
import type { LlmProxyConfig } from '../src/config/schema.js';
import { createEmptyState } from '../src/config/store.js';
import { buildSidecarMihomoConfig } from '../src/sidecar/config-builder.js';

function freshConfig(): LlmProxyConfig {
  const cfg = structuredClone(DEFAULT_CONFIG);
  cfg.sidecar.secret = 'test-secret';
  return cfg;
}

describe('buildSidecarMihomoConfig', () => {
  it('builds isolated loopback listeners with no TUN, disabled DNS, and no DIRECT in LLM groups', () => {
    const config = freshConfig();
    const state = createEmptyState();
    const extracted = {
      proxies: [
        { name: '🇯🇵 日本 01', type: 'trojan', server: 'jp.example', port: 443 },
        { name: '🇺🇸 美国 01', type: 'trojan', server: 'us.example', port: 443 },
      ],
    };

    const mihomoCfg = buildSidecarMihomoConfig(config, state, extracted);

    expect(mihomoCfg['external-controller']).toBe('127.0.0.1:19097');
    expect(mihomoCfg.secret).toBe('test-secret');
    expect(mihomoCfg.tun).toBeUndefined();
    expect(mihomoCfg.dns).toEqual({ enable: false });
    expect(mihomoCfg['find-process-mode']).toBe('off');
    expect(mihomoCfg.ipv6).toBe(false);
    expect(mihomoCfg.rules).toEqual(['MATCH,REJECT']);

    const groups = mihomoCfg['proxy-groups'] as Array<{
      name: string;
      proxies: string[];
    }>;
    expect(groups.length).toBe(3 + config.probe.concurrency);
    for (const g of groups) {
      expect(g.proxies).not.toContain('DIRECT');
      expect(g.proxies).toContain('REJECT');
    }

    const listeners = mihomoCfg.listeners as Array<{
      name: string;
      port: number;
      listen: string;
    }>;
    expect(listeners.map((l) => l.port)).toEqual([
      17891, 17892, 17893, 17896, 17897, 17898, 17899,
    ]);
    for (const l of listeners) {
      expect(l.listen).toBe('127.0.0.1');
    }
  });

  it('orders pinned node first when ok and REJECT first when rejected', () => {
    const config = freshConfig();
    const state = createEmptyState();
    state.pins.codex = {
      agentId: 'codex',
      nodeName: '🇯🇵 日本 01',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '203.0.113.1',
      baselineCountry: 'JP',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'ok',
    };
    state.pins.claude = {
      agentId: 'claude',
      nodeName: '🇺🇸 美国 01',
      pinnedAt: '2026-01-01T00:00:00.000Z',
      baselineExitIp: '198.51.100.1',
      baselineCountry: 'US',
      lastVerifiedAt: null,
      lastVerifiedIp: null,
      lastVerifiedCountry: null,
      status: 'rejected',
    };

    const mihomoCfg = buildSidecarMihomoConfig(config, state, {
      proxies: [
        { name: '🇺🇸 美国 01', type: 'trojan' },
        { name: '🇯🇵 日本 01', type: 'trojan' },
      ],
    });
    const groups = mihomoCfg['proxy-groups'] as Array<{
      name: string;
      proxies: string[];
    }>;
    const codex = groups.find((g) => g.name === 'LLM-Codex');
    const claude = groups.find((g) => g.name === 'LLM-Claude');
    const ag = groups.find((g) => g.name === 'LLM-Antigravity');

    expect(codex?.proxies[0]).toBe('🇯🇵 日本 01');
    expect(claude?.proxies[0]).toBe('REJECT');
    expect(ag?.proxies[0]).not.toBe('REJECT');
    expect(ag?.proxies[ag.proxies.length - 1]).toBe('REJECT');
  });
});
