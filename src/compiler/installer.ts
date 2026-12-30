import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import * as YAML from 'yaml';
import type { LlmProxyConfig, LlmProxyState } from '../config/schema.js';
import { getGeneratedScriptPath } from '../config/store.js';
import { findClashVergeDir } from '../mihomo/discovery.js';
import { compileOverrideScript, MANAGED_END, MANAGED_START } from './override-script.js';

export interface InstallResult {
  installed: boolean;
  scriptPath?: string;
  backupPath?: string;
  mode?: 'created' | 'updated-managed' | 'chained';
  reason?: string;
  manualInstructions: string[];
}

export async function writeGeneratedScript(config: LlmProxyConfig, state: LlmProxyState): Promise<string> {
  const scriptPath = getGeneratedScriptPath();
  await mkdir(path.dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, compileOverrideScript(config, state), 'utf8');
  return scriptPath;
}

function managedBody(managedScript: string): string {
  const start = managedScript.indexOf(MANAGED_START);
  const end = managedScript.indexOf(MANAGED_END, start + MANAGED_START.length);
  if (start >= 0 && end >= 0) {
    return managedScript.slice(start + MANAGED_START.length, end).trim();
  }
  return managedScript.trim();
}

function chainedBlock(managedScript: string): string {
  return `${MANAGED_START}
const __llmProxyPrevMain = typeof main === 'function' ? main : null;
const __llmProxyApply = (function () {
${managedBody(managedScript)}
return main;
})();
var main = function main(config, profileName) {
  const next = __llmProxyPrevMain ? __llmProxyPrevMain(config, profileName) : config;
  return __llmProxyApply(next);
};
${MANAGED_END}`;
}

export function mergeIntoExistingScript(
  existingContent: string,
  managedScript: string,
): { content: string; mode: 'created' | 'updated-managed' | 'chained' } {
  if (!existingContent.trim()) {
    return { content: managedScript, mode: 'created' };
  }

  const start = existingContent.indexOf(MANAGED_START);
  const end = existingContent.indexOf(MANAGED_END, start + MANAGED_START.length);
  if (start >= 0 && end >= 0) {
    const oldBlock = existingContent.slice(start, end + MANAGED_END.length);
    const wasChained = oldBlock.includes('__llmProxyPrevMain') && oldBlock.includes('__llmProxyApply');
    const replacement = wasChained ? chainedBlock(managedScript) : managedScript;
    return {
      content: existingContent.slice(0, start) + replacement + existingContent.slice(end + MANAGED_END.length),
      mode: wasChained ? 'chained' : 'updated-managed',
    };
  }

  return {
    content: `${existingContent.trimEnd()}\n${chainedBlock(managedScript)}\n`,
    mode: 'chained',
  };
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function findGlobalExtendScript(clashVergeDir: string): Promise<string> {
  const profilesDir = path.join(clashVergeDir, 'profiles');
  const uids: string[] = [];
  const addUid = (value: unknown): void => {
    if (typeof value === 'string' && value && !uids.includes(value)) {
      uids.push(value);
    }
  };

  try {
    const source = await readFile(path.join(clashVergeDir, 'profiles.yaml'), 'utf8');
    const parsed: unknown = YAML.parse(source);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const profiles = parsed as Record<string, unknown>;
      if (Array.isArray(profiles.chain)) {
        for (const entry of profiles.chain) {
          if (typeof entry === 'string') {
            addUid(entry);
          } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            addUid((entry as Record<string, unknown>).uid);
          }
        }
      }
      if (Array.isArray(profiles.items)) {
        for (const entry of profiles.items) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
          const item = entry as Record<string, unknown>;
          if (item.type !== 'script') continue;
          if (item.uid === 'Script' || (typeof item.name === 'string' && /script/i.test(item.name))) {
            addUid(item.uid);
          }
        }
      }
    }
  } catch {
    // The standard Script.js fallback also covers missing or invalid profiles.yaml.
  }

  addUid('Script');
  for (const uid of uids) {
    const candidate = path.join(profilesDir, `${path.basename(uid)}.js`);
    if (await isFile(candidate)) {
      return candidate;
    }
  }
  return path.join(profilesDir, 'Script.js');
}

export async function installToClashVerge(config: LlmProxyConfig, scriptContent: string): Promise<InstallResult> {
  const clashVergeDir = await findClashVergeDir(config);
  if (!clashVergeDir) {
    return {
      installed: false,
      reason: 'Clash Verge Rev configuration directory was not found.',
      manualInstructions: [
        'Open Clash Verge Rev, then open Profiles and edit the Global Extend Script.',
        'Paste the generated script into the Global Extend Script, save it, and re-apply the active profile.',
        'Windows config directory: %APPDATA%\\io.github.clash-verge-rev.clash-verge-rev',
        'macOS config directory: ~/Library/Application Support/io.github.clash-verge-rev.clash-verge-rev',
        'Linux config directory: ${XDG_CONFIG_HOME:-~/.config}/io.github.clash-verge-rev.clash-verge-rev',
      ],
    };
  }

  const scriptPath = await findGlobalExtendScript(clashVergeDir);
  let existingContent = '';
  try {
    existingContent = await readFile(scriptPath, 'utf8');
  } catch {
    existingContent = '';
  }

  const merged = mergeIntoExistingScript(existingContent, scriptContent);
  let backupPath: string | undefined;
  if (existingContent.trim() && !existingContent.includes(MANAGED_START)) {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${scriptPath}.${timestamp}.bak`;
    await copyFile(scriptPath, backupPath);
  }

  await mkdir(path.dirname(scriptPath), { recursive: true });
  await writeFile(scriptPath, merged.content, 'utf8');
  return {
    installed: true,
    scriptPath,
    ...(backupPath ? { backupPath } : {}),
    mode: merged.mode,
    manualInstructions: ['Re-apply the active Clash Verge Rev profile so the updated Global Extend Script takes effect.'],
  };
}
