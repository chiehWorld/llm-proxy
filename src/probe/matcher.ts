import type { AgentConfig, ProbeResult } from '../config/schema.js';

const SHORT_ASCII_CODES = new Set(['JP', 'US', 'USA', 'HK', 'MO', 'TW', 'SG', 'KR', 'UK', 'GB', 'DE', 'CN', 'RU']);

const REGION_LABELS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['JP', ['日本', 'JP', 'Japan', 'Tokyo', 'Osaka', '东京', '大阪', '🇯🇵']],
  ['US', ['美国', 'US', 'USA', 'America', 'Los Angeles', 'San Jose', 'Seattle', 'Silicon Valley', 'New York', 'Dallas', 'Chicago', '洛杉矶', '圣何塞', '西雅图', '纽约', '🇺🇸']],
  ['HK', ['香港', 'HK', 'Hong Kong', '🇭🇰']],
  ['MO', ['澳门', 'MO', 'Macau', 'Macao', '🇲🇴']],
  ['TW', ['台湾', 'TW', 'Taiwan', 'Taipei', '台北', '🇹🇼']],
  ['SG', ['新加坡', 'SG', 'Singapore', '狮城', '🇸🇬']],
  ['KR', ['韩国', 'KR', 'Korea', 'Seoul', '首尔', '🇰🇷']],
  ['GB', ['英国', 'UK', 'GB', 'Britain', 'London', '伦敦', '🇬🇧']],
  ['DE', ['德国', 'DE', 'Germany', 'Frankfurt', '法兰克福', '🇩🇪']],
  ['CN', ['中国', 'CN', 'China', '🇨🇳']],
  ['RU', ['俄罗斯', 'RU', 'Russia', '🇷🇺']],
];

function normalizeCountry(country: string | null): string | null {
  return country === null ? null : country.trim().toUpperCase();
}

export function extractClaimedRegionHint(nodeName: string): string | null {
  const cleanedName = nodeName.replace(/\[[^\]]*\bIN\b[^\]]*\]/gi, '').split('|')[0].trim();
  const targetName = cleanedName || nodeName;
  const normalizedName = targetName.toLowerCase();

  for (const [country, labels] of REGION_LABELS) {
    for (const label of labels) {
      const matches = SHORT_ASCII_CODES.has(label)
        ? new RegExp(`\\b${label}\\b`, 'i').test(targetName)
        : normalizedName.includes(label.toLowerCase());
      if (matches) return country;
    }
  }

  return null;
}

export function computeEffectiveCountry(
  cfLoc: string | null,
  openaiLoc: string | null,
  claudeLoc: string | null,
  denyCountries: string[],
): { effectiveCountry: string | null; regionMismatch: boolean } {
  const normalizedCfLoc = normalizeCountry(cfLoc);
  const normalizedOpenaiLoc = normalizeCountry(openaiLoc);
  const normalizedClaudeLoc = normalizeCountry(claudeLoc);
  const locations = [normalizedCfLoc, normalizedOpenaiLoc, normalizedClaudeLoc];
  const denySet = new Set(denyCountries.map((country) => country.trim().toUpperCase()));

  const deniedLocation = locations.find((location) => location !== null && denySet.has(location));
  if (deniedLocation !== undefined) {
    return { effectiveCountry: deniedLocation, regionMismatch: true };
  }

  const reportedLocations = locations.filter((location): location is string => location !== null);
  const regionMismatch = new Set(reportedLocations).size > 1;
  return {
    effectiveCountry: normalizedCfLoc ?? normalizedOpenaiLoc ?? normalizedClaudeLoc,
    regionMismatch,
  };
}

export function evaluateAgentEligibility(
  agentConfig: AgentConfig,
  probe: ProbeResult,
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  const denySet = new Set(agentConfig.denyCountries.map((country) => country.trim().toUpperCase()));
  const allowSet = new Set(agentConfig.allowCountries.map((country) => country.trim().toUpperCase()));

  if (probe.error) reasons.push(`probe error: ${probe.error}`);
  if (!probe.exitIp) reasons.push('missing exit IP');

  const reportedLocations: Array<readonly [string, string | null]> = [
    ['Cloudflare', probe.cfLoc],
    ['OpenAI', probe.openaiLoc],
    ['Claude', probe.claudeLoc],
  ];
  for (const [source, location] of reportedLocations) {
    if (location === null) continue;
    const normalizedLocation = normalizeCountry(location);
    if (normalizedLocation !== null && denySet.has(normalizedLocation)) {
      reasons.push(`${source} location ${normalizedLocation} is denied`);
    }
  }

  const effectiveCountry = normalizeCountry(probe.effectiveCountry);
  if (effectiveCountry === null) {
    reasons.push('effective country is unknown');
  } else {
    if (denySet.has(effectiveCountry)) reasons.push(`effective country ${effectiveCountry} is denied`);
    if (!allowSet.has(effectiveCountry)) reasons.push(`effective country ${effectiveCountry} is not allowed`);
  }

  if (agentConfig.requireUnlock !== 'none') {
    const unlockOk = agentConfig.requireUnlock === 'google'
      ? probe.googleOk
      : agentConfig.requireUnlock === 'openai'
        ? probe.openaiOk
        : probe.claudeOk;
    if (!unlockOk) reasons.push(`${agentConfig.requireUnlock} unlock check failed`);
  }

  return { eligible: reasons.length === 0, reasons };
}
