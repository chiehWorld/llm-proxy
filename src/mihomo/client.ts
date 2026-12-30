import * as http from 'node:http';
import * as https from 'node:https';
import type {
  IMihomoClient,
  MihomoConfigResponse,
  MihomoConnectionsResponse,
  MihomoEndpoint,
  MihomoProxiesResponse,
  MihomoProxyNode,
  MihomoVersionResponse,
} from './types.js';

export class MihomoClient implements IMihomoClient {
  constructor(
    private readonly endpoint: MihomoEndpoint,
    private readonly timeoutMs = 5000,
  ) {}

  getVersion(): Promise<MihomoVersionResponse> {
    return this.request('GET', '/version');
  }

  getConfigs(): Promise<MihomoConfigResponse> {
    return this.request('GET', '/configs');
  }

  reloadConfig(configPath: string): Promise<void> {
    return this.request('PUT', '/configs?force=true', { path: configPath });
  }

  getProxies(): Promise<MihomoProxiesResponse> {
    return this.request('GET', '/proxies');
  }

  selectProxy(groupName: string, targetName: string): Promise<void> {
    return this.request('PUT', `/proxies/${encodeURIComponent(groupName)}`, { name: targetName });
  }

  getConnections(): Promise<MihomoConnectionsResponse> {
    return this.request('GET', '/connections');
  }

  closeConnection(id: string): Promise<void> {
    return this.request('DELETE', `/connections/${encodeURIComponent(id)}`);
  }

  getProxyDelay(
    name: string,
    url = 'https://www.gstatic.com/generate_204',
    timeoutMs = 5000,
  ): Promise<{ delay: number }> {
    const query = new URLSearchParams({ timeout: String(timeoutMs), url });
    return this.request(
      'GET',
      `/proxies/${encodeURIComponent(name)}/delay?${query.toString()}`,
      undefined,
      Math.max(this.timeoutMs, timeoutMs + 1000),
    );
  }

  private request<T>(method: string, requestPath: string, body?: unknown, timeoutMs = this.timeoutMs): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const headers: Record<string, string> = { Accept: 'application/json' };
      let payload: string | undefined;

      if (body !== undefined) {
        payload = JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = String(Buffer.byteLength(payload));
      }

      let request: http.ClientRequest;
      const onResponse = (response: http.IncomingMessage): void => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer | string) => chunks.push(Buffer.from(chunk)));
        response.on('error', reject);
        response.on('end', () => {
          const statusCode = response.statusCode ?? 0;
          const text = Buffer.concat(chunks).toString('utf8');

          if (statusCode === 204) {
            resolve(undefined as T);
            return;
          }

          if (statusCode < 200 || statusCode >= 300) {
            const detail = text.trim().slice(0, 300);
            reject(new Error(`Mihomo ${method} ${requestPath} returned HTTP ${statusCode}${detail ? `: ${detail}` : ''}`));
            return;
          }

          if (!text.trim()) {
            resolve(undefined as T);
            return;
          }

          try {
            resolve(JSON.parse(text) as T);
          } catch {
            reject(new Error(`Mihomo ${method} ${requestPath} returned invalid JSON`));
          }
        });
      };

      const onError = (error: Error): void => reject(error);

      if (this.endpoint.kind === 'ipc') {
        request = http.request(
          {
            socketPath: this.endpoint.socketPath,
            path: requestPath,
            method,
            headers,
            timeout: timeoutMs,
          },
          onResponse,
        );
      } else {
        let target: URL;
        try {
          target = new URL(requestPath, this.endpoint.url);
        } catch {
          reject(new Error('Invalid Mihomo HTTP endpoint URL'));
          return;
        }

        if (target.protocol !== 'http:' && target.protocol !== 'https:') {
          reject(new Error(`Unsupported Mihomo endpoint protocol: ${target.protocol}`));
          return;
        }

        if (this.endpoint.secret) {
          headers.Authorization = `Bearer ${this.endpoint.secret}`;
        }

        const transport = target.protocol === 'https:' ? https : http;
        request = transport.request(target, { method, headers, timeout: timeoutMs }, onResponse);
      }

      request.on('timeout', () => {
        request.destroy(new Error(`Mihomo request timed out after ${timeoutMs}ms`));
      });
      request.on('error', onError);
      if (payload !== undefined) {
        request.write(payload);
      }
      request.end();
    });
  }
}

export const NON_NODE_TYPES = new Set([
  'Selector',
  'URLTest',
  'Fallback',
  'LoadBalance',
  'Relay',
  'Direct',
  'Reject',
  'RejectDrop',
  'Pass',
  'Compatible',
]);

const NON_SELECTABLE_NAMES = new Set(['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS']);

export const INFO_NODE_PATTERN = /(?:剩余流量|套餐到期|到期时间|距离下次|官网|最新地址|更新订阅|重置|traffic|expire|website)|^\s*[→↓↑←]/i;

export function listSelectableNodes(proxiesResp: MihomoProxiesResponse): MihomoProxyNode[] {
  return Object.values(proxiesResp.proxies).filter((proxy) => {
    const name = proxy.name.toUpperCase();
    return !NON_NODE_TYPES.has(proxy.type)
      && !NON_SELECTABLE_NAMES.has(name)
      && !proxy.name.startsWith('LLM-')
      && !INFO_NODE_PATTERN.test(proxy.name);
  });
}
