import { ProxyAgent, fetch } from 'undici';
import { AGENT_IDS } from '../config/presets.js';
import type { LlmProxyConfig, ProbeResult } from '../config/schema.js';
import type { IMihomoClient, MihomoProxyNode } from '../mihomo/types.js';
import {
  computeEffectiveCountry,
  extractClaimedRegionHint,
} from './matcher.js';

export interface ParsedCloudflareTrace {
  ip?: string;
  loc?: string;
  colo?: string;
}

export function parseCloudflareTrace(body: string): ParsedCloudflareTrace {
  const result: ParsedCloudflareTrace = {};
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim().toLowerCase();
    const value = line.slice(eqIndex + 1).trim();
    if (key === 'ip' && value) result.ip = value;
    else if (key === 'loc' && value) result.loc = value.toUpperCase();
    else if (key === 'colo' && value) result.colo = value.toUpperCase();
  }
  return result;
}

function collectDenyCountries(config: LlmProxyConfig): string[] {
  const set = new Set<string>(['HK', 'MO', 'CN', 'RU']);
  for (const id of AGENT_IDS) {
    for (const c of config.agents[id].denyCountries) {
      set.add(c.toUpperCase());
    }
  }
  return [...set];
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export async function probeSingleNode(
  proxyPort: number,
  nodeName: string,
  nodeType: string,
  timeoutMs: number,
  denyCountries: string[],
): Promise<ProbeResult> {
  const checkedAt = new Date().toISOString();
  const denySet = new Set(denyCountries.map((c) => c.toUpperCase()));
  const claimedRegionHint = extractClaimedRegionHint(nodeName);
  const agent = new ProxyAgent({
    uri: `http://127.0.0.1:${proxyPort}`,
    maxHeaderSize: 65536,
  });

  try {
    const startMs = Date.now();
    let cfTrace: ParsedCloudflareTrace;
    try {
      const cfRes = await fetch('https://www.cloudflare.com/cdn-cgi/trace', {
        dispatcher: agent,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!cfRes.ok) {
        return {
          nodeName,
          nodeType,
          exitIp: null,
          cfLoc: null,
          openaiLoc: null,
          claudeLoc: null,
          googleOk: false,
          openaiOk: false,
          claudeOk: false,
          effectiveCountry: null,
          regionMismatch: false,
          claimedRegionHint,
          latencyMs: null,
          checkedAt,
          error: `Cloudflare trace HTTP ${cfRes.status}`,
        };
      }
      cfTrace = parseCloudflareTrace(await cfRes.text());
    } catch (err) {
      return {
        nodeName,
        nodeType,
        exitIp: null,
        cfLoc: null,
        openaiLoc: null,
        claudeLoc: null,
        googleOk: false,
        openaiOk: false,
        claudeOk: false,
        effectiveCountry: null,
        regionMismatch: false,
        claimedRegionHint,
        latencyMs: null,
        checkedAt,
        error: formatError(err),
      };
    }

    const latencyMs = Math.max(1, Date.now() - startMs);
    const exitIp = cfTrace.ip ?? null;
    const cfLoc = cfTrace.loc?.toUpperCase() ?? null;

    const [openaiSettled, claudeSettled, googleSettled] =
      await Promise.allSettled([
        fetch('https://chatgpt.com/cdn-cgi/trace', {
          dispatcher: agent,
          signal: AbortSignal.timeout(timeoutMs),
        }).then(async (res) => ({
          status: res.status,
          trace: res.status < 400 ? parseCloudflareTrace(await res.text()) : {},
        })),
        fetch('https://claude.ai/cdn-cgi/trace', {
          dispatcher: agent,
          signal: AbortSignal.timeout(timeoutMs),
        }).then(async (res) => ({
          status: res.status,
          trace: res.status < 400 ? parseCloudflareTrace(await res.text()) : {},
        })),
        fetch('https://gemini.google.com/', {
          dispatcher: agent,
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        }).then(async (res) => {
          const location = res.headers.get('location') ?? '';
          await res.body?.cancel();
          return { status: res.status, location };
        }),
      ]);

    let openaiLoc: string | null = null;
    let openaiOk = false;
    if (openaiSettled.status === 'fulfilled') {
      const loc = openaiSettled.value.trace.loc?.toUpperCase() ?? null;
      openaiLoc = loc;
      openaiOk =
        openaiSettled.value.status < 400 &&
        Boolean(loc) &&
        !denySet.has(loc as string);
    }

    let claudeLoc: string | null = null;
    let claudeOk = false;
    if (claudeSettled.status === 'fulfilled') {
      const loc = claudeSettled.value.trace.loc?.toUpperCase() ?? null;
      claudeLoc = loc;
      claudeOk =
        claudeSettled.value.status < 400 &&
        Boolean(loc) &&
        !denySet.has(loc as string);
    }

    let googleOk = false;
    if (googleSettled.status === 'fulfilled') {
      const { status, location } = googleSettled.value;
      const lowerLoc = location.toLowerCase();
      const badRedirect =
        lowerLoc.includes('/sorry') ||
        lowerLoc.includes('unsupported') ||
        lowerLoc.includes('not-available');
      googleOk =
        (status === 200 || status === 301 || status === 302) &&
        !badRedirect &&
        Boolean(cfLoc) &&
        !denySet.has(cfLoc as string);
    }

    const { effectiveCountry, regionMismatch: crossServiceMismatch } =
      computeEffectiveCountry(cfLoc, openaiLoc, claudeLoc, denyCountries);

    const regionMismatch =
      crossServiceMismatch ||
      (Boolean(claimedRegionHint) &&
        Boolean(effectiveCountry) &&
        claimedRegionHint !== effectiveCountry);

    return {
      nodeName,
      nodeType,
      exitIp,
      cfLoc,
      openaiLoc,
      claudeLoc,
      googleOk,
      openaiOk,
      claudeOk,
      effectiveCountry,
      regionMismatch,
      claimedRegionHint,
      latencyMs,
      checkedAt,
    };
  } finally {
    await agent.close();
  }
}

export async function probeOneViaMihomo(
  client: IMihomoClient,
  config: LlmProxyConfig,
  nodeName: string,
  nodeType: string,
  probeGroup = 'LLM-Probe-1',
  probePort = config.probe.basePort,
): Promise<ProbeResult> {
  await client.selectProxy(probeGroup, nodeName);
  return probeSingleNode(
    probePort,
    nodeName,
    nodeType,
    config.probe.timeoutMs,
    collectDenyCountries(config),
  );
}

export async function probeAllNodes(
  client: IMihomoClient,
  config: LlmProxyConfig,
  nodes: MihomoProxyNode[],
  options?: {
    onProgress?: (done: number, total: number, result: ProbeResult) => void;
    concurrency?: number;
    timeoutMs?: number;
  },
): Promise<ProbeResult[]> {
  if (nodes.length === 0) return [];

  const proxiesResp = await client.getProxies();
  const probeSlots = Object.keys(proxiesResp.proxies)
    .map((name) => {
      const match = /^LLM-Probe-(\d+)$/.exec(name);
      return match ? { name, index: Number.parseInt(match[1], 10) } : null;
    })
    .filter((item): item is { name: string; index: number } => item !== null)
    .sort((a, b) => a.index - b.index);

  if (probeSlots.length === 0) {
    throw new Error(
      'No LLM-Probe-* groups found in Mihomo. Run `llmp sync --install` and reload Clash Verge Rev.',
    );
  }

  const workerCount = Math.max(
    1,
    Math.min(options?.concurrency ?? config.probe.concurrency, probeSlots.length, nodes.length),
  );
  const timeoutMs = options?.timeoutMs ?? config.probe.timeoutMs;
  const denyCountries = collectDenyCountries(config);
  const results: ProbeResult[] = new Array(nodes.length);

  let nextIdx = 0;
  let done = 0;

  const worker = async (slot: { name: string; index: number }) => {
    const port = config.probe.basePort + (slot.index - 1);
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= nodes.length) break;

      const node = nodes[idx];
      let result: ProbeResult;
      try {
        await client.selectProxy(slot.name, node.name);
        result = await probeSingleNode(
          port,
          node.name,
          node.type,
          timeoutMs,
          denyCountries,
        );
      } catch (err) {
        result = {
          nodeName: node.name,
          nodeType: node.type,
          exitIp: null,
          cfLoc: null,
          openaiLoc: null,
          claudeLoc: null,
          googleOk: false,
          openaiOk: false,
          claudeOk: false,
          effectiveCountry: null,
          regionMismatch: false,
          claimedRegionHint: extractClaimedRegionHint(node.name),
          latencyMs: null,
          checkedAt: new Date().toISOString(),
          error: formatError(err),
        };
      }

      results[idx] = result;
      done += 1;
      options?.onProgress?.(done, nodes.length, result);
    }
  };

  await Promise.all(
    probeSlots.slice(0, workerCount).map((slot) => worker(slot)),
  );
  return results;
}
