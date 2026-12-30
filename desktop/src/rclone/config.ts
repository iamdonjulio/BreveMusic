import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { LibraryDatabase } from '../library/db';

export interface RcloneConfig {
  rclonePath: string;
  configPath: string;
  remote: string;
  port: number;
  enabled: boolean;
  syncOnLaunch: boolean;
}

export const DEFAULT_RCLONE_REMOTE = 'myremote:Music';
export const DEFAULT_RCLONE_PORT = 8080;

export function detectDefaultRclonePath(envPath = process.env.PATH ?? '', platform = process.platform): string {
  const binary = platform === 'win32' ? 'rclone.exe' : 'rclone';
  for (const dir of envPath.split(delimiter)) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = join(trimmed, binary);
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

export function detectDefaultRcloneConf(platform = process.platform): string {
  const candidates: string[] = [];
  if (platform === 'win32' && process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'rclone', 'rclone.conf'));
  }
  candidates.push(join(homedir(), '.config', 'rclone', 'rclone.conf'));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0] ?? '';
}

export function defaultRcloneConfig(): RcloneConfig {
  return {
    rclonePath: '',
    configPath: detectDefaultRcloneConf(),
    remote: DEFAULT_RCLONE_REMOTE,
    port: DEFAULT_RCLONE_PORT,
    enabled: false,
    syncOnLaunch: false,
  };
}

export function normalizeRcloneConfig(raw: Partial<RcloneConfig> | null | undefined): RcloneConfig {
  const defaults = defaultRcloneConfig();
  const port =
    typeof raw?.port === 'number' && Number.isInteger(raw.port) && raw.port > 0 && raw.port <= 65535
      ? raw.port
      : defaults.port;
  return {
    rclonePath: typeof raw?.rclonePath === 'string' ? raw.rclonePath.trim() : defaults.rclonePath,
    configPath: typeof raw?.configPath === 'string' ? raw.configPath.trim() : defaults.configPath,
    remote: typeof raw?.remote === 'string' && raw.remote.trim() ? raw.remote.trim() : defaults.remote,
    port,
    enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    syncOnLaunch: typeof raw?.syncOnLaunch === 'boolean' ? raw.syncOnLaunch : defaults.syncOnLaunch,
  };
}

export function loadRcloneConfig(db: LibraryDatabase): RcloneConfig {
  const record = db.getSourceConfig('rclone');
  if (!record) return defaultRcloneConfig();
  try {
    const parsed = JSON.parse(record.configJson) as Partial<RcloneConfig>;
    return normalizeRcloneConfig({ ...parsed, enabled: record.enabled });
  } catch {
    return normalizeRcloneConfig({ enabled: record.enabled });
  }
}

export function saveRcloneConfig(db: LibraryDatabase, config: Partial<RcloneConfig>): RcloneConfig {
  const current = loadRcloneConfig(db);
  const next = normalizeRcloneConfig({ ...current, ...config });
  const existing = db.getSourceConfig('rclone');
  db.saveSourceConfig({
    id: 'rclone',
    name: 'rclone HTTP',
    enabled: next.enabled,
    configJson: JSON.stringify(next),
    lastScannedAt: existing?.lastScannedAt ?? null,
  });
  return next;
}
