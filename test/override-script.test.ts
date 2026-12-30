import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/presets.js';
import { createEmptyState } from '../src/config/store.js';
import { compileOverrideScript, MANAGED_START } from '../src/compiler/override-script.js';
import { mergeIntoExistingScript } from '../src/compiler/installer.js';
import type { LlmProxyConfig, PinStatus } from '../src/config/schema.js';

const HK = '🇭🇰 香港 [01]';
const JP = '🇯🇵 日本 東京';
type MainFunction = (config: any, profileName?: string) => any;

function freshConfig(): LlmProxyConfig {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG)) as LlmProxyConfig;
}

function compileMain(script: string): MainFunction {
  return new Function(script + '\nreturn main;')() as MainFunction;
}

function runtimeConfig(): Record<string, any> {
  return {
    proxies: [
      { name: HK, type: 'Shadowsocks' },
      { name: JP, type: 'Trojan' },
      { name: 'DIRECT', type: 'Direct' },
      { name: 'REJECT', type: 'Reject' },
      { name: 'LLM-Manual', type: 'Shadowsocks' },
    ],
    'proxy-groups': [
      { name: 'YouTube', type: 'select', proxies: [HK] },
    ],
    rules: ['DOMAIN-SUFFIX,example.com,YouTube'],
  };
}

function addPin(state: ReturnType<typeof createEmptyState>, agentId: 'antigravity' | 'codex' | 'claude', nodeName: string, status: PinStatus): void {
  state.pins[agentId] = {
    agentId,
    nodeName,
    pinnedAt: '2026-01-01T00:00:00.000Z',
    baselineExitIp: '203.0.113.1',
    baselineCountry: 'JP',
    lastVerifiedAt: null,
    lastVerifiedIp: null,
    lastVerifiedCountry: null,
    status,
  };
}

function group(runtime: any, name: string): any {
  const result = runtime['proxy-groups'].find((candidate: any) => candidate.name === name);
  expect(result).toBeDefined();
  return result;
}

describe('compileOverrideScript', () => {
  it('uses inline real proxies, excludes DIRECT, and binds generated listeners to loopback', () => {
    const config = freshConfig();
    const main = compileMain(compileOverrideScript(config, createEmptyState()));
    const result = main(runtimeConfig());
    const managedGroups = Object.values(config.agents).map((agent) => group(result, agent.groupName));

    expect(managedGroups[0].proxies).toContain(HK);
    expect(managedGroups[0].proxies).toContain(JP);
    for (const candidate of result['proxy-groups'].filter((item: any) => item.name.startsWith('LLM-'))) {
      expect(candidate.proxies).not.toContain('DIRECT');
      expect(candidate.proxies).not.toContain('LLM-Manual');
    }

    const listeners = result.listeners.filter((listener: any) => listener.name.startsWith('llm-'));
    expect(listeners).toHaveLength(3 + config.probe.concurrency);
    for (const listener of listeners) {
      expect(listener.listen).toBe('127.0.0.1');
      expect(listener.type).toBe('mixed');
    }
  });

  it('puts a valid pin first and forces rejected pins behind REJECT', () => {
    const config = freshConfig();
    const state = createEmptyState();
    addPin(state, 'antigravity', HK, 'ok');
    addPin(state, 'codex', JP, 'rejected');
    const result = compileMain(compileOverrideScript(config, state))(runtimeConfig());

    const pinned = group(result, config.agents.antigravity.groupName);
    expect(pinned.proxies[0]).toBe(HK);
    expect(pinned.proxies.filter((name: string) => name === HK)).toHaveLength(1);
    expect(pinned.proxies.filter((name: string) => name === 'REJECT')).toHaveLength(1);

    const rejected = group(result, config.agents.codex.groupName);
    expect(rejected.proxies[0]).toBe('REJECT');
    expect(rejected.proxies).not.toContain('DIRECT');
  });

  it('supports provider-only configs and retains a pinned provider node', () => {
    const config = freshConfig();
    const state = createEmptyState();
    addPin(state, 'antigravity', 'Airport 🇸🇬 [ Premium ]', 'ok');
    const result = compileMain(compileOverrideScript(config, state))({
      proxies: [],
      'proxy-providers': { airport: { type: 'http', url: 'https://example.invalid/subscription' } },
      'proxy-groups': [],
      rules: [],
    });

    const pinned = group(result, config.agents.antigravity.groupName);
    expect(pinned.use).toEqual(['airport']);
    expect(pinned.proxies[0]).toBe('Airport 🇸🇬 [ Premium ]');
    expect(pinned.proxies).toContain('REJECT');
    for (let i = 1; i <= config.probe.concurrency; i += 1) {
      expect(group(result, `LLM-Probe-${i}`).use).toEqual(['airport']);
      expect(group(result, `LLM-Probe-${i}`).proxies).toEqual(['REJECT']);
    }
  });

  it('places pinned agent rules before existing Clash Verge rules without injecting non-LLM rules', () => {
    const config = freshConfig();
    config.agents.antigravity.domains = ['google.com', 'antigravity.example'];
    config.agents.antigravity.processNames = ['Antigravity.exe', 'node.exe'];
    config.routing.disableIpv6 = true;
    const state = createEmptyState();
    addPin(state, 'antigravity', JP, 'ok');
    const originalRules = [
      'DOMAIN-SUFFIX,google.com,Proxy',
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'MATCH,Fantasy Cloud',
    ];
    const runtime = runtimeConfig();
    runtime.rules = [...originalRules];
    const script = compileOverrideScript(config, state);
    const result = compileMain(script)(runtime);
    const antigravityRule = `DOMAIN-SUFFIX,google.com,${config.agents.antigravity.groupName}`;

    expect(result.rules.indexOf(antigravityRule)).toBeGreaterThanOrEqual(0);
    expect(result.rules.indexOf(antigravityRule)).toBeLessThan(result.rules.indexOf('DOMAIN-SUFFIX,google.com,Proxy'));
    expect(result.rules.some((rule: string) => /youtube|googlevideo|ytimg|youtu\.be/i.test(rule))).toBe(false);
    expect(script).not.toMatch(/youtube/i);
    expect(result.rules.slice(-originalRules.length)).toEqual(originalRules);
    expect(result.rules).toContain(`PROCESS-NAME,Antigravity.exe,${config.agents.antigravity.groupName}`);
    expect(result.rules.some((rule: string) => rule.startsWith('PROCESS-NAME,node.exe,'))).toBe(false);
    expect(result.ipv6).toBe(false);
  });

  it('does not prepend global rules or put REJECT first for unpinned agents', () => {
    const config = freshConfig();
    const state = createEmptyState();
    addPin(state, 'codex', JP, 'ok');
    addPin(state, 'claude', HK, 'rejected');
    const result = compileMain(compileOverrideScript(config, state))(runtimeConfig());

    const agGroup = group(result, config.agents.antigravity.groupName);
    expect(agGroup.proxies[0]).not.toBe('REJECT');
    expect(agGroup.proxies[agGroup.proxies.length - 1]).toBe('REJECT');
    expect(result.rules.some((rule: string) => rule.endsWith(`,${config.agents.antigravity.groupName}`))).toBe(false);

    expect(result.rules.some((rule: string) => rule.endsWith(`,${config.agents.codex.groupName}`))).toBe(true);
    const claudeGroup = group(result, config.agents.claude.groupName);
    expect(claudeGroup.proxies[0]).toBe('REJECT');
    expect(result.rules.some((rule: string) => rule.endsWith(`,${config.agents.claude.groupName}`))).toBe(true);
  });

  it('leaves original rules unchanged when unpinned and filters airport info pseudo-nodes', () => {
    const config = freshConfig();
    const originalRules = [
      'DOMAIN-SUFFIX,example.com,DIRECT',
      'DOMAIN-SUFFIX,google.com,Fantasy Cloud',
      'MATCH,Fantasy Cloud',
    ];
    const runtime = {
      proxies: [
        { name: '剩余流量：70.81 GB', type: 'Shadowsocks' },
        { name: '→ example.invalid  ←', type: 'Shadowsocks' },
        { name: '↓↓↓ 官网最新地址 ↓↓↓', type: 'Shadowsocks' },
        { name: '套餐到期：2027-01-25', type: 'Shadowsocks' },
        { name: HK, type: 'Shadowsocks' },
        { name: JP, type: 'Trojan' },
      ],
      'proxy-groups': [
        { name: 'GLOBAL', type: 'select', proxies: ['DIRECT'] },
        { name: 'Fantasy Cloud', type: 'select', proxies: [HK, JP] },
        { name: '自动选择', type: 'url-test', proxies: [HK, JP] },
      ],
      rules: [...originalRules],
    };

    const result = compileMain(compileOverrideScript(config, createEmptyState()))(runtime);
    expect(result.rules).toEqual(originalRules);
    for (const candidate of result['proxy-groups'].filter((item: any) => item.name.startsWith('LLM-'))) {
      expect(candidate.proxies).not.toContain('剩余流量：70.81 GB');
      expect(candidate.proxies).not.toContain('→ example.invalid  ←');
      expect(candidate.proxies).not.toContain('↓↓↓ 官网最新地址 ↓↓↓');
      expect(candidate.proxies).not.toContain('套餐到期：2027-01-25');
      expect(candidate.proxies).toContain(HK);
      expect(candidate.proxies).toContain(JP);
    }
  });

  it('is idempotent and leaves no duplicate generated groups, listeners, or rules', () => {
    const config = freshConfig();
    const state = createEmptyState();
    addPin(state, 'claude', JP, 'ok');
    const runtime = runtimeConfig();
    const main = compileMain(compileOverrideScript(config, state));
    main(runtime);
    const lengths = {
      groups: runtime['proxy-groups'].length,
      listeners: runtime.listeners.length,
      rules: runtime.rules.length,
    };
    const snapshot = JSON.stringify(runtime);

    main(runtime);

    expect(runtime['proxy-groups']).toHaveLength(lengths.groups);
    expect(runtime.listeners).toHaveLength(lengths.listeners);
    expect(runtime.rules).toHaveLength(lengths.rules);
    expect(JSON.stringify(runtime)).toBe(snapshot);
    expect(new Set(runtime['proxy-groups'].map((item: any) => item.name)).size).toBe(runtime['proxy-groups'].length);
    expect(new Set(runtime.listeners.map((item: any) => item.name)).size).toBe(runtime.listeners.length);
    expect(new Set(runtime.rules).size).toBe(runtime.rules.length);
  });
});

describe('mergeIntoExistingScript', () => {
  it('chains the original main once and remains idempotent across repeated updates', () => {
    const config = freshConfig();
    const managedScript = compileOverrideScript(config, createEmptyState());
    const userScript = `function main(config, profileName) {
  config.userCalls = (config.userCalls || 0) + 1;
  config.userProfile = profileName;
  return config;
}`;

    const first = mergeIntoExistingScript(userScript, managedScript);
    expect(first.mode).toBe('chained');
    const firstResult = compileMain(first.content)(runtimeConfig(), 'profile-a');
    expect(firstResult.userCalls).toBe(1);
    expect(firstResult.userProfile).toBe('profile-a');
    expect(group(firstResult, config.agents.claude.groupName)).toBeDefined();

    const second = mergeIntoExistingScript(first.content, managedScript);
    const third = mergeIntoExistingScript(second.content, managedScript);
    expect(second.mode).toBe('chained');
    expect(second.content).toBe(first.content);
    expect(third.content).toBe(first.content);
    expect(third.content.split(MANAGED_START)).toHaveLength(2);
    expect(third.content.split('const __llmProxyPrevMain =')).toHaveLength(2);

    const updatedResult = compileMain(third.content)(runtimeConfig(), 'profile-b');
    expect(updatedResult.userCalls).toBe(1);
    expect(updatedResult.userProfile).toBe('profile-b');
  });

  it('replaces only the managed block in an existing managed script', () => {
    const config = freshConfig();
    const managedScript = compileOverrideScript(config, createEmptyState());
    const existing = `const before = 1;\n${managedScript}\nconst after = 2;\n`;
    const updated = mergeIntoExistingScript(existing, managedScript);

    expect(updated.mode).toBe('updated-managed');
    expect(updated.content.startsWith('const before = 1;')).toBe(true);
    expect(updated.content.endsWith('const after = 2;\n')).toBe(true);
    expect(updated.content.split(MANAGED_START)).toHaveLength(2);
  });
});
