import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../src/config/presets.js';
import {
  buildAgentProxyEnv,
  formatShellEnv,
  resolveAgentExecutable,
} from '../src/runner/launcher.js';

describe('launcher helpers', () => {
  it('builds isolated loopback proxy env for each agent', () => {
    const env = buildAgentProxyEnv(DEFAULT_CONFIG, 'antigravity');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:17891');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:17891');
    expect(env.ALL_PROXY).toBe('http://127.0.0.1:17891');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
  });

  it('formats shell exports for supported shells', () => {
    const env = { HTTPS_PROXY: 'http://127.0.0.1:17892' };
    expect(formatShellEnv(env, 'powershell')).toBe(
      '$env:HTTPS_PROXY = "http://127.0.0.1:17892"',
    );
    expect(formatShellEnv(env, 'bash')).toBe(
      'export HTTPS_PROXY="http://127.0.0.1:17892"',
    );
    expect(formatShellEnv(env, 'fish')).toBe(
      'set -gx HTTPS_PROXY "http://127.0.0.1:17892"',
    );
    expect(formatShellEnv(env, 'cmd')).toBe(
      'set HTTPS_PROXY=http://127.0.0.1:17892',
    );
  });

  it('resolves an existing direct executable path without shell wrapping', () => {
    const resolved = resolveAgentExecutable('codex', process.execPath);
    expect(resolved.cmd).toBe(process.execPath);
    expect(resolved.isDirectBinary).toBe(true);
    expect(resolved.isElectronGui).toBe(false);
  });

  it('falls back cleanly for unknown non-antigravity commands', () => {
    const resolved = resolveAgentExecutable(
      'codex',
      '__nonexistent_codex_binary_xyz__',
    );
    expect(resolved).toEqual({
      cmd: '__nonexistent_codex_binary_xyz__',
      isDirectBinary: false,
      isElectronGui: false,
    });
  });
});
