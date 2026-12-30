import type { AgentId, LlmProxyConfig, LlmProxyState, PinRecord } from '../config/schema.js';
import { AGENT_IDS } from '../config/presets.js';

export const MANAGED_START = '// >>> llm-proxy managed block start';
export const MANAGED_END = '// <<< llm-proxy managed block end';

export function compileOverrideScript(config: LlmProxyConfig, state: LlmProxyState): string {
  const pins: Partial<Record<AgentId, PinRecord>> = {};
  for (const agentId of AGENT_IDS) {
    const pin = state.pins[agentId];
    if (pin) {
      pins[agentId] = pin;
    }
  }

  const spec = {
    agentIds: [...AGENT_IDS],
    agents: Object.fromEntries(AGENT_IDS.map((agentId) => [agentId, config.agents[agentId]])),
    probe: {
      basePort: config.probe.basePort,
      concurrency: config.probe.concurrency,
    },
    routing: {
      disableIpv6: config.routing.disableIpv6,
      findProcessMode: config.routing.findProcessMode,
      strictListenerSubRules: config.routing.strictListenerSubRules,
    },
    pins,
  };

  return `${MANAGED_START}
const __llmProxySpec = ${JSON.stringify(spec, null, 2)};
function main(config) {
  if (!config || typeof config !== 'object') config = {};
  if (!Array.isArray(config.proxies)) config.proxies = [];
  if (!Array.isArray(config['proxy-groups'])) config['proxy-groups'] = [];
  if (!Array.isArray(config.listeners)) config.listeners = [];
  if (!config['sub-rules'] || typeof config['sub-rules'] !== 'object' || Array.isArray(config['sub-rules'])) config['sub-rules'] = {};
  if (!Array.isArray(config.rules)) config.rules = [];

  const spec = __llmProxySpec;
  const infoNodePattern = /(?:剩余流量|套餐到期|到期时间|距离下次|官网|最新地址|更新订阅|重置|traffic|expire|website)|^\s*[→↓↑←]/i;
  const inlineRealNodes = [];
  const seenInlineNodes = new Set();
  for (const proxy of config.proxies) {
    if (!proxy || typeof proxy.name !== 'string') continue;
    const name = proxy.name;
    if (/^(DIRECT|REJECT|REJECT-DROP|PASS)$/i.test(name) || name.startsWith('LLM-') || infoNodePattern.test(name) || seenInlineNodes.has(name)) continue;
    seenInlineNodes.add(name);
    inlineRealNodes.push(name);
  }

  const providerNames = config['proxy-providers'] && typeof config['proxy-providers'] === 'object' && !Array.isArray(config['proxy-providers'])
    ? Object.keys(config['proxy-providers'])
    : [];

  const upsert = (items, matches, value) => {
    const index = items.findIndex(matches);
    if (index < 0) {
      items.push(value);
      return;
    }
    items[index] = value;
    for (let i = items.length - 1; i > index; i -= 1) {
      if (matches(items[i])) items.splice(i, 1);
    }
  };
  const upsertGroup = (group) => upsert(
    config['proxy-groups'],
    (existing) => existing && existing.name === group.name,
    group,
  );
  const upsertListener = (listener) => upsert(
    config.listeners,
    (existing) => existing && typeof existing === 'object' && (
      existing.name === listener.name
      || (existing.port === listener.port && typeof existing.name === 'string' && existing.name.startsWith('llm-'))
    ),
    listener,
  );

  for (const agentId of spec.agentIds) {
    const agent = spec.agents[agentId];
    const pin = spec.pins[agentId];
    const proxies = [];
    const addProxy = (name) => {
      if (name !== 'DIRECT' && !proxies.includes(name)) proxies.push(name);
    };

    if (pin && pin.status === 'rejected') {
      addProxy('REJECT');
      for (const nodeName of inlineRealNodes) addProxy(nodeName);
    } else if (pin) {
      if (inlineRealNodes.includes(pin.nodeName) || providerNames.length > 0) {
        addProxy(pin.nodeName);
      }
      addProxy('REJECT');
      for (const nodeName of inlineRealNodes) addProxy(nodeName);
    } else {
      for (const nodeName of inlineRealNodes) addProxy(nodeName);
      addProxy('REJECT');
    }

    const group = { name: agent.groupName, type: 'select', proxies };
    if (providerNames.length > 0) group.use = [...providerNames];
    upsertGroup(group);

    const subRules = [
      'IP-CIDR,127.0.0.0/8,DIRECT,no-resolve',
      'IP-CIDR6,::1/128,DIRECT,no-resolve',
      'DOMAIN,localhost,DIRECT',
    ];
    for (const domain of agent.domains) subRules.push('DOMAIN-SUFFIX,' + domain + ',' + agent.groupName);
    subRules.push(spec.routing.strictListenerSubRules ? 'MATCH,' + agent.groupName : 'PASS');
    config['sub-rules']['sub-llm-' + agentId] = subRules;

    upsertListener({
      name: 'llm-' + agentId + '-in',
      type: 'mixed',
      port: agent.listenerPort,
      listen: '127.0.0.1',
      rule: 'sub-llm-' + agentId,
    });
  }

  for (let i = 1; i <= spec.probe.concurrency; i += 1) {
    const group = { name: 'LLM-Probe-' + i, type: 'select', proxies: [...inlineRealNodes, 'REJECT'] };
    if (providerNames.length > 0) group.use = [...providerNames];
    upsertGroup(group);
    upsertListener({
      name: 'llm-probe-' + i,
      type: 'mixed',
      port: spec.probe.basePort + (i - 1),
      listen: '127.0.0.1',
      proxy: 'LLM-Probe-' + i,
    });
  }

  const processRules = [];
  const domainRules = [];
  const genericProcessName = /^(node|python|python3|bash|sh|zsh|pwsh|powershell|cmd)(\.exe)?$/i;
  for (const agentId of spec.agentIds) {
    if (!spec.pins[agentId]) continue;
    const agent = spec.agents[agentId];
    for (const processName of agent.processNames) {
      if (!genericProcessName.test(processName)) processRules.push('PROCESS-NAME,' + processName + ',' + agent.groupName);
    }
    for (const domain of agent.domains) domainRules.push('DOMAIN-SUFFIX,' + domain + ',' + agent.groupName);
  }

  const prependRules = [...new Set([...processRules, ...domainRules])];
  const prependSet = new Set(prependRules);
  config.rules = prependRules.concat(config.rules.filter((rule) => !prependSet.has(rule)));
  config['find-process-mode'] = spec.routing.findProcessMode;
  if (spec.routing.disableIpv6) config.ipv6 = false;
  return config;
}
${MANAGED_END}`;
}
