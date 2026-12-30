import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { isRcloneSourceId, type RcloneSourceId } from '@bitchord/shared/sources';
import type { LibraryDatabase } from '../library/db';

export interface RcloneDefaults {
  rclonePath: string;
  configPath: string;
}

export interface RcloneConfig {
  rclonePath: string;
  configPath: string;
  remote: string;
  port: number;
  enabled: boolean;
  syncOnLaunch: boolean;
}

export interface RcloneSourceConfig extends RcloneConfig {
  id: RcloneSourceId;
  name: string;
  lastScannedAt: number | null;
}

export const DEFAULT_RCLONE_REMOTE = 'myremote:Music';
export const DEFAULT_RCLONE_PORT = 8080;
export const DEFAULT_RCLONE_SOURCE_ID: RcloneSourceId = 'rcl_default';
const RCLONE_DEFAULTS_KEY = 'rclone_defaults';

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
    configPath: '',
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

export function generateRcloneSourceId(): RcloneSourceId {
  return `rcl_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
}

export function loadRcloneDefaults(db: LibraryDatabase): RcloneDefaults {
  const stored = db.getSetting<Partial<RcloneDefaults>>(RCLONE_DEFAULTS_KEY);
  if (stored) {
    return {
      rclonePath: typeof stored.rclonePath === 'string' ? stored.rclonePath.trim() : '',
      configPath:
        typeof stored.configPath === 'string' && stored.configPath.trim()
          ? stored.configPath.trim()
          : detectDefaultRcloneConf(),
    };
  }

  // Seed shared defaults from migrated rcl_default row if present.
  const migrated = db.getSourceConfig(DEFAULT_RCLONE_SOURCE_ID);
  if (migrated) {
    try {
      const parsed = JSON.parse(migrated.configJson) as Partial<RcloneConfig>;
      return {
        rclonePath: typeof parsed.rclonePath === 'string' ? parsed.rclonePath.trim() : '',
        configPath:
          typeof parsed.configPath === 'string' && parsed.configPath.trim()
            ? parsed.configPath.trim()
            : detectDefaultRcloneConf(),
      };
    } catch {
      // Ignore malformed JSON.
    }
  }

  return {
    rclonePath: '',
    configPath: detectDefaultRcloneConf(),
  };
}

export function saveRcloneDefaults(db: LibraryDatabase, patch: Partial<RcloneDefaults>): RcloneDefaults {
  const current = loadRcloneDefaults(db);
  const next: RcloneDefaults = {
    rclonePath: typeof patch.rclonePath === 'string' ? patch.rclonePath.trim() : current.rclonePath,
    configPath: typeof patch.configPath === 'string' ? patch.configPath.trim() : current.configPath,
  };
  db.setSetting(RCLONE_DEFAULTS_KEY, next);
  return next;
}

export function listRcloneSources(db: LibraryDatabase): RcloneSourceConfig[] {
  db.migrateLegacyRcloneSource();
  return db
    .listSources()
    .filter((record) => isRcloneSourceId(record.id))
    .map((record) => {
      let parsed: Partial<RcloneSourceConfig> = {};
      try {
        parsed = JSON.parse(record.configJson) as Partial<RcloneSourceConfig>;
      } catch {
        parsed = {};
      }
      const normalized = normalizeRcloneConfig({ ...parsed, enabled: record.enabled });
      const name =
        typeof parsed.name === 'string' && parsed.name.trim()
          ? parsed.name.trim()
          : record.name.trim() || normalized.remote;
      return {
        ...normalized,
        id: record.id as RcloneSourceId,
        name,
        lastScannedAt: record.lastScannedAt,
      };
    });
}

export function getRcloneSource(db: LibraryDatabase, id: string): RcloneSourceConfig | null {
  return listRcloneSources(db).find((s) => s.id === id) ?? null;
}

export function pickNextAvailableRclonePort(db: LibraryDatabase, preferred = DEFAULT_RCLONE_PORT): number {
  const used = new Set(listRcloneSources(db).map((s) => s.port));
  let port = Number.isInteger(preferred) && preferred > 0 && preferred <= 65535 ? preferred : DEFAULT_RCLONE_PORT;
  while (used.has(port) && port < 65535) {
    port += 1;
  }
  return port;
}

export function resolveEffectiveRcloneConfig(db: LibraryDatabase, source: RcloneConfig): RcloneConfig {
  const defaults = loadRcloneDefaults(db);
  return {
    ...source,
    rclonePath: source.rclonePath.trim() || defaults.rclonePath.trim(),
    configPath: source.configPath.trim() || defaults.configPath.trim() || detectDefaultRcloneConf(),
  };
}

export function createRcloneSource(
  db: LibraryDatabase,
  input: Partial<Omit<RcloneSourceConfig, 'id' | 'lastScannedAt'>> & { remote: string },
): RcloneSourceConfig {
  const id = generateRcloneSourceId();
  const remote = input.remote.trim() || DEFAULT_RCLONE_REMOTE;
  const port =
    typeof input.port === 'number' && Number.isInteger(input.port) && input.port > 0 && input.port <= 65535
      ? input.port
      : pickNextAvailableRclonePort(db);
  const normalized = normalizeRcloneConfig({
    ...input,
    remote,
    port,
    enabled: input.enabled ?? true,
  });
  const name = input.name?.trim() || remote;
  const recordConfig = { ...normalized, name };
  db.saveSourceConfig({
    id,
    name,
    enabled: normalized.enabled,
    configJson: JSON.stringify(recordConfig),
    lastScannedAt: null,
  });
  return { ...normalized, id, name, lastScannedAt: null };
}

export function updateRcloneSource(
  db: LibraryDatabase,
  id: string,
  patch: Partial<Omit<RcloneSourceConfig, 'id' | 'lastScannedAt'>>,
): RcloneSourceConfig | null {
  const current = getRcloneSource(db, id);
  if (!current) return null;
  const next = normalizeRcloneConfig({ ...current, ...patch });
  const name = typeof patch.name === 'string' ? (patch.name.trim() || next.remote) : current.name;
  const existingRecord = db.getSourceConfig(current.id);
  db.saveSourceConfig({
    id: current.id,
    name,
    enabled: next.enabled,
    configJson: JSON.stringify({ ...next, name }),
    lastScannedAt: existingRecord?.lastScannedAt ?? null,
  });
  return {
    ...next,
    id: current.id,
    name,
    lastScannedAt: existingRecord?.lastScannedAt ?? null,
  };
}

export function removeRcloneSource(db: LibraryDatabase, id: string): { removedTracks: number } {
  return db.deleteSource(id as RcloneSourceId);
}

/** Single-source convenience loader (returns first configured source or defaults). */
export function loadRcloneConfig(db: LibraryDatabase, id: string = DEFAULT_RCLONE_SOURCE_ID): RcloneConfig {
  const match = getRcloneSource(db, id) ?? listRcloneSources(db)[0];
  return match ? resolveEffectiveRcloneConfig(db, match) : resolveEffectiveRcloneConfig(db, defaultRcloneConfig());
}

/** Single-source convenience saver (creates `rcl_default` if absent). */
export function saveRcloneConfig(
  db: LibraryDatabase,
  config: Partial<RcloneConfig & { name?: string }>,
  id: RcloneSourceId = DEFAULT_RCLONE_SOURCE_ID,
): RcloneConfig {
  const existing = getRcloneSource(db, id);
  if (existing) {
    return updateRcloneSource(db, id, config) ?? existing;
  }
  const next = normalizeRcloneConfig(config);
  const name = config.name?.trim() || next.remote;
  db.saveSourceConfig({
    id,
    name,
    enabled: next.enabled,
    configJson: JSON.stringify({ ...next, name }),
    lastScannedAt: null,
  });
  return next;
}
