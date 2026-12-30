import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/presets.js';
import type { ProbeResult } from '../src/config/schema.js';
import {
  computeEffectiveCountry,
  evaluateAgentEligibility,
  extractClaimedRegionHint,
} from '../src/probe/matcher.js';
import { parseCloudflareTrace } from '../src/probe/verifier.js';

function makeProbe(overrides: Partial<ProbeResult> = {}): ProbeResult {
  return {
    nodeName: 'US-01',
    nodeType: 'Trojan',
    exitIp: '198.51.100.10',
    cfLoc: 'US',
    openaiLoc: 'US',
    claudeLoc: 'US',
    googleOk: true,
    openaiOk: true,
    claudeOk: true,
    effectiveCountry: 'US',
    regionMismatch: false,
    claimedRegionHint: 'US',
    latencyMs: 120,
    checkedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('parseCloudflareTrace', () => {
  it('parses ip, loc, and colo fields', () => {
    const parsed = parseCloudflareTrace(
      'fl=123\nip=203.0.113.5\nloc=jp\ncolo=nrt\n',
    );
    expect(parsed).toEqual({
      ip: '203.0.113.5',
      loc: 'JP',
      colo: 'NRT',
    });
  });
});

describe('extractClaimedRegionHint', () => {
  it('detects common airport region labels and flags', () => {
    expect(extractClaimedRegionHint('🇯🇵 日本-01')).toBe('JP');
    expect(extractClaimedRegionHint('Osaka-IEPL')).toBe('JP');
    expect(extractClaimedRegionHint('🇺🇸 Los Angeles Pro')).toBe('US');
    expect(extractClaimedRegionHint('香港 HK 02')).toBe('HK');
    expect(extractClaimedRegionHint('新加坡 狮城 03')).toBe('SG');
    expect(extractClaimedRegionHint('台湾 台北')).toBe('TW');
    expect(extractClaimedRegionHint('London UK')).toBe('GB');
  });

  it('does not falsely match US inside PLUS or FOCUS', () => {
    expect(extractClaimedRegionHint('PLUS-01')).toBeNull();
    expect(extractClaimedRegionHint('FOCUS-02')).toBeNull();
  });

  it('strips [HK IN] / [US IN] ingress relay tags before detecting claimed region', () => {
    expect(extractClaimedRegionHint('🇨🇳 台湾 01 | [HK IN]')).toBe('TW');
    expect(extractClaimedRegionHint('🇸🇬 新加坡 01 | [HK IN]')).toBe('SG');
    expect(extractClaimedRegionHint('🇯🇵 日本 01 | [HK IN]')).toBe('JP');
    expect(extractClaimedRegionHint('🇺🇸 美国盐湖城 02 | [US IN]')).toBe('US');
  });
});

describe('computeEffectiveCountry & evaluateAgentEligibility', () => {
  it('rejects a fake JP node exiting via HK for both Antigravity and Codex', () => {
    const directHk = computeEffectiveCountry('HK', 'HK', 'HK', [
      'HK',
      'MO',
      'CN',
      'RU',
    ]);
    expect(directHk).toEqual({ effectiveCountry: 'HK', regionMismatch: true });

    const probeDirectHk = makeProbe({
      nodeName: '日本-01',
      cfLoc: 'HK',
      openaiLoc: 'HK',
      claudeLoc: 'HK',
      effectiveCountry: directHk.effectiveCountry,
      regionMismatch: directHk.regionMismatch,
      claimedRegionHint: 'JP',
      googleOk: false,
      openaiOk: false,
      claudeOk: false,
    });
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.antigravity, probeDirectHk)
        .eligible,
    ).toBe(false);
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.codex, probeDirectHk)
        .eligible,
    ).toBe(false);

    const splitHk = computeEffectiveCountry('JP', 'HK', 'JP', [
      'HK',
      'MO',
      'CN',
      'RU',
    ]);
    expect(splitHk).toEqual({ effectiveCountry: 'HK', regionMismatch: true });
    const probeSplitHk = makeProbe({
      nodeName: '日本-HK-IN',
      cfLoc: 'JP',
      openaiLoc: 'HK',
      claudeLoc: 'JP',
      effectiveCountry: splitHk.effectiveCountry,
      regionMismatch: splitHk.regionMismatch,
      claimedRegionHint: 'JP',
    });
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.codex, probeSplitHk)
        .eligible,
    ).toBe(false);
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.antigravity, probeSplitHk)
        .eligible,
    ).toBe(false);
  });

  it('matches US nodes to Antigravity and JP nodes to Codex', () => {
    const usProbe = makeProbe({
      nodeName: '🇺🇸 US-West',
      cfLoc: 'US',
      openaiLoc: 'US',
      claudeLoc: 'US',
      effectiveCountry: 'US',
      claimedRegionHint: 'US',
    });
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.antigravity, usProbe)
        .eligible,
    ).toBe(true);
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.codex, usProbe).eligible,
    ).toBe(false);

    const jpProbe = makeProbe({
      nodeName: '🇯🇵 Tokyo-01',
      cfLoc: 'JP',
      openaiLoc: 'JP',
      claudeLoc: 'JP',
      effectiveCountry: 'JP',
      claimedRegionHint: 'JP',
    });
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.codex, jpProbe).eligible,
    ).toBe(true);
    expect(
      evaluateAgentEligibility(DEFAULT_CONFIG.agents.antigravity, jpProbe)
        .eligible,
    ).toBe(false);
  });

  it('rejects node when Claude unlock fails', () => {
    const probe = makeProbe({ claudeOk: false });
    const res = evaluateAgentEligibility(DEFAULT_CONFIG.agents.claude, probe);
    expect(res.eligible).toBe(false);
    expect(res.reasons.join(' ')).toMatch(/claude/i);
  });
});
