import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as YAML from 'yaml';
import { AGENT_IDS } from '../config/presets.js';
import type { LlmProxyConfig, LlmProxyState } from '../config/schema.js';
import { getRuntimeConfigPath } from '../config/store.js';
import { INFO_NODE_PATTERN } from '../mihomo/client.js';
import { findClashVergeDir } from '../mihomo/discovery.js';

export interface ExtractedSubscription {
  proxies: Record<string, unknown>[];
  proxyProviders?: Record<string, unknown>;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function resolveSubscriptionFile(
  config: LlmProxyConfig,
): Promise<string> {
  if (
    config.sidecar.subscriptionFile &&
    config.sidecar.subscriptionFile !== 'auto'
  ) {
    const resolved = path.resolve(config.sidecar.subscriptionFile);
    if (!(await isFile(resolved))) {
      throw new Error(`Configured subscription file not found: ${resolved}`);
    }
    return resolved;
  }

  const clashVergeDir = await findClashVergeDir(config);
  if (!clashVergeDir) {
    throw new Error(
      'Clash Verge Rev config directory not found. Set sidecar.subscriptionFile in config.yaml.',
    );
  }

  const profilesYamlPath = path.join(clashVergeDir, 'profiles.yaml');
  try {
    const raw = await readFile(profilesYamlPath, 'utf8');
    const parsed: unknown = YAML.parse(raw);
    if (isPlainObject(parsed)) {
      const currentUid =
        typeof parsed.current === 'string' ? parsed.current : null;
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      if (currentUid) {
        const entry = items.find(
          (item): item is Record<string, unknown> =>
            isPlainObject(item) && item.uid === currentUid,
        );
        const fileName =
          entry && typeof entry.file === 'string' ? entry.file : null;
        if (fileName) {
          const candidate = path.join(clashVergeDir, 'profiles', fileName);
          if (await isFile(candidate)) {
            return candidate;
          }
        }
      }
    }
  } catch {
    // Fall back to clash-verge.yaml below.
  }

  const fallback = path.join(clashVergeDir, 'clash-verge.yaml');
  if (await isFile(fallback)) {
    return fallback;
  }

  throw new Error(
    `Could not locate active subscription YAML in ${clashVergeDir}. Set sidecar.subscriptionFile in config.yaml.`,
  );
}

export async function extractSubscriptionNodes(
  subscriptionPath: string,
): Promise<ExtractedSubscription> {
  const raw = await readFile(subscriptionPath, 'utf8');
  const parsed: unknown = YAML.parse(raw);
  if (!isPlainObject(parsed)) {
    throw new Error(`Invalid YAML subscription file: ${subscriptionPath}`);
  }

  const rawProxies = Array.isArray(parsed.proxies) ? parsed.proxies : [];
  const proxies: Record<string, unknown>[] = [];
  const seenNames = new Set<string>();

  for (const item of rawProxies) {
    if (!isPlainObject(item) || typeof item.name !== 'string') continue;
    const name = item.name;
    if (
      /^(DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE)$/i.test(name) ||
      name.startsWith('LLM-') ||
      INFO_NODE_PATTERN.test(name) ||
      seenNames.has(name)
    ) {
      continue;
    }
    seenNames.add(name);
    proxies.push(item);
  }

  const rawProviders = parsed['proxy-providers'];
  const proxyProviders =
    isPlainObject(rawProviders) && Object.keys(rawProviders).length > 0
      ? rawProviders
      : undefined;

  return {
    proxies,
    ...(proxyProviders ? { proxyProviders } : {}),
  };
}

export function buildSidecarMihomoConfig(
  config: LlmProxyConfig,
  state: LlmProxyState,
  extracted: ExtractedSubscription,
): Record<string, unknown> {
  const realNodeNames = extracted.proxies.map((p) => String(p.name));
  const providerNames = extracted.proxyProviders
    ? Object.keys(extracted.proxyProviders)
    : [];

  const proxyGroups: Record<string, unknown>[] = [];
  const subRules: Record<string, string[]> = {};
  const listeners: Record<string, unknown>[] = [];

  for (const agentId of AGENT_IDS) {
    const agent = config.agents[agentId];
    const pin = state.pins[agentId];
    const groupProxies: string[] = [];
    const addProxy = (name: string) => {
      if (name !== 'DIRECT' && !groupProxies.includes(name)) {
        groupProxies.push(name);
      }
    };

    if (pin && pin.status === 'rejected') {
      addProxy('REJECT');
      for (const n of realNodeNames) addProxy(n);
    } else if (pin) {
      if (realNodeNames.includes(pin.nodeName) || providerNames.length > 0) {
        addProxy(pin.nodeName);
      }
      addProxy('REJECT');
      for (const n of realNodeNames) addProxy(n);
    } else {
      for (const n of realNodeNames) addProxy(n);
      addProxy('REJECT');
    }

    const group: Record<string, unknown> = {
      name: agent.groupName,
      type: 'select',
      proxies: groupProxies,
    };
    if (providerNames.length > 0) {
      group.use = [...providerNames];
    }
    proxyGroups.push(group);

    const subRuleName = `sub-llm-${agentId}`;
    const agentSubRules = [
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR6,::1/128,DIRECT,no-resolve',
      'DOMAIN,localhost,DIRECT',
      ...agent.domains.map((d) => `DOMAIN-SUFFIX,${d},${agent.groupName}`),
      config.routing.strictListenerSubRules
        ? `MATCH,${agent.groupName}`
        : 'PASS',
    ];
    subRules[subRuleName] = agentSubRules;

    listeners.push({
      name: `llm-${agentId}-in`,
      type: 'mixed',
      port: agent.listenerPort,
      listen: '127.0.0.1',
      rule: subRuleName,
    });
  }

  for (let i = 1; i <= config.probe.concurrency; i += 1) {
    const groupName = `LLM-Probe-${i}`;
    const probeGroup: Record<string, unknown> = {
      name: groupName,
      type: 'select',
      proxies: [...realNodeNames, 'REJECT'],
    };
    if (providerNames.length > 0) {
      probeGroup.use = [...providerNames];
    }
    proxyGroups.push(probeGroup);

    listeners.push({
      name: `llm-probe-${i}`,
      type: 'mixed',
      port: config.probe.basePort + (i - 1),
      listen: '127.0.0.1',
      proxy: groupName,
    });
  }

  const mihomoCfg: Record<string, unknown> = {
    mode: 'rule',
    'allow-lan': config.sidecar.allowLan,
    'bind-address': config.sidecar.controllerHost,
    'log-level': 'warning',
    ipv6: !config.routing.disableIpv6,
    'external-controller': `${config.sidecar.controllerHost}:${config.sidecar.controllerPort}`,
    ...(config.sidecar.secret ? { secret: config.sidecar.secret } : {}),
    'unified-delay': true,
    'tcp-concurrent': true,
    'find-process-mode': 'off',
    'geodata-mode': false,
    'geo-auto-update': false,
    dns: { enable: false },
    proxies: extracted.proxies,
    ...(extracted.proxyProviders
      ? { 'proxy-providers': extracted.proxyProviders }
      : {}),
    'proxy-groups': proxyGroups,
    'sub-rules': subRules,
    listeners,
    rules: ['MATCH,REJECT'],
  };

  return mihomoCfg;
}

export async function writeSidecarConfig(
  config: LlmProxyConfig,
  state: LlmProxyState,
): Promise<{
  configPath: string;
  subscriptionPath: string;
  nodeCount: number;
}> {
  const subscriptionPath = await resolveSubscriptionFile(config);
  const extracted = await extractSubscriptionNodes(subscriptionPath);
  const mihomoConfig = buildSidecarMihomoConfig(config, state, extracted);
  const configPath = getRuntimeConfigPath();
  await mkdir(path.dirname(configPath), { recursive: true });
  await writeFile(
    configPath,
    YAML.stringify(mihomoConfig, { indent: 2, lineWidth: 0 }),
    'utf8',
  );
  return {
    configPath,
    subscriptionPath,
    nodeCount: extracted.proxies.length,
  };
}
