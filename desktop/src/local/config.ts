import { basename, resolve } from 'node:path';
import type { LibraryDatabase } from '../library/db';

export interface LocalFolderEntry {
  path: string;
  name: string;
}

export interface LocalSourceConfig {
  folders: LocalFolderEntry[];
  syncOnLaunch: boolean;
}

export function normalizeLocalFolderPath(raw: string): string {
  const trimmed = raw.trim();
  return trimmed ? resolve(trimmed) : '';
}

function sameFolder(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function defaultLocalConfig(): LocalSourceConfig {
  return {
    folders: [],
    syncOnLaunch: false,
  };
}

export function normalizeLocalConfig(raw: Partial<LocalSourceConfig> | null | undefined): LocalSourceConfig {
  const folders: LocalFolderEntry[] = [];
  if (Array.isArray(raw?.folders)) {
    for (const item of raw.folders) {
      if (!item || typeof item.path !== 'string') continue;
      const normalized = normalizeLocalFolderPath(item.path);
      if (!normalized) continue;
      if (folders.some((f) => sameFolder(f.path, normalized))) continue;
      const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : basename(normalized) || normalized;
      folders.push({ path: normalized, name });
    }
  }
  return {
    folders,
    syncOnLaunch: typeof raw?.syncOnLaunch === 'boolean' ? raw.syncOnLaunch : false,
  };
}

export function loadLocalConfig(db: LibraryDatabase): LocalSourceConfig {
  const record = db.getSourceConfig('local');
  if (!record) return defaultLocalConfig();
  try {
    const parsed = JSON.parse(record.configJson) as Partial<LocalSourceConfig>;
    return normalizeLocalConfig(parsed);
  } catch {
    return defaultLocalConfig();
  }
}

export function saveLocalConfig(db: LibraryDatabase, config: Partial<LocalSourceConfig>): LocalSourceConfig {
  const current = loadLocalConfig(db);
  const next = normalizeLocalConfig({
    folders: config.folders ?? current.folders,
    syncOnLaunch: config.syncOnLaunch ?? current.syncOnLaunch,
  });
  const existing = db.getSourceConfig('local');
  db.saveSourceConfig({
    id: 'local',
    name: 'Local Folders',
    enabled: next.folders.length > 0,
    configJson: JSON.stringify(next),
    lastScannedAt: existing?.lastScannedAt ?? null,
  });
  return next;
}

export function addLocalFolder(db: LibraryDatabase, folderPath: string): LocalSourceConfig {
  const normalized = normalizeLocalFolderPath(folderPath);
  const current = loadLocalConfig(db);
  if (!normalized) return current;
  if (current.folders.some((f) => sameFolder(f.path, normalized))) return current;
  const name = basename(normalized) || normalized;
  return saveLocalConfig(db, {
    ...current,
    folders: [...current.folders, { path: normalized, name }],
  });
}

export function removeLocalFolder(db: LibraryDatabase, folderPath: string): LocalSourceConfig {
  const normalized = normalizeLocalFolderPath(folderPath);
  const current = loadLocalConfig(db);
  return saveLocalConfig(db, {
    ...current,
    folders: current.folders.filter((f) => !sameFolder(f.path, normalized)),
  });
}
