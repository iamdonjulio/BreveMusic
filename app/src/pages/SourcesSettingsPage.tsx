import type { ScanProgress, ScanResult, SourceId } from '@bitchord/shared/sources';
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Square,
  Trash2,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { PageHeader } from '@/components/PageHeader';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

type RcloneStatus = {
  state: 'stopped' | 'starting' | 'running' | 'error';
  pid: number | null;
  port: number | null;
  baseUrl: string | null;
  error: string | null;
};

type RcloneSourceEntry = {
  id: string;
  name: string;
  rclonePath: string;
  configPath: string;
  remote: string;
  port: number;
  enabled: boolean;
  syncOnLaunch: boolean;
  lastScannedAt: number | null;
  status: RcloneStatus;
};

type LocalFolderEntry = {
  path: string;
  name: string;
};

type SourceDraft = {
  name: string;
  remote: string;
  portText: string;
  rclonePath: string;
  configPath: string;
};

const STATUS_LABEL: Record<RcloneStatus['state'], string> = {
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  error: 'Error',
};

function formatScanSummary(res: ScanResult): string {
  const parts = [`Indexed ${res.indexedCount}`];
  if (res.skippedCount) parts.push(`${res.skippedCount} unchanged`);
  if (res.removedCount) parts.push(`${res.removedCount} removed`);
  const base = `${parts.join(' · ')} in ${(res.durationMs / 1000).toFixed(1)}s`;
  return res.errors.length ? `${base} (${res.errors.length} warnings)` : base;
}

function formatProgressText(progress: ScanProgress): string {
  if (progress.phase === 'listing') return 'Listing files…';
  return `Indexing ${progress.scanned}/${progress.total}${progress.currentPath ? ` · ${progress.currentPath}` : ''}`;
}

function draftsFromSources(sources: RcloneSourceEntry[]): Record<string, SourceDraft> {
  const next: Record<string, SourceDraft> = {};
  for (const s of sources) {
    next[s.id] = {
      name: s.name,
      remote: s.remote,
      portText: String(s.port),
      rclonePath: s.rclonePath,
      configPath: s.configPath,
    };
  }
  return next;
}

export default function SourcesSettingsPage() {
  // ---- Local Folders state ------------------------------------------------------
  const [localFolders, setLocalFolders] = useState<LocalFolderEntry[]>([]);
  const [localSyncOnLaunch, setLocalSyncOnLaunch] = useState(false);

  // ---- rclone Multi-Source state ------------------------------------------------
  const [rcloneSources, setRcloneSources] = useState<RcloneSourceEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, SourceDraft>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [defaultsOpen, setDefaultsOpen] = useState(false);
  const [defaultRclonePath, setDefaultRclonePath] = useState('');
  const [defaultConfigPath, setDefaultConfigPath] = useState('');
  const [downloadsDir, setDownloadsDir] = useState('');

  const [addingRclone, setAddingRclone] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRemote, setNewRemote] = useState('myremote:Music');
  const [newPortText, setNewPortText] = useState('');

  // ---- Shared scan/busy state ---------------------------------------------------
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [scanningBySource, setScanningBySource] = useState<Record<string, boolean>>({});
  const [progressBySource, setProgressBySource] = useState<Record<string, ScanProgress>>({});
  const [resultsBySource, setResultsBySource] = useState<Record<string, ScanResult>>({});

  const refreshRcloneList = async () => {
    const list = await desktop?.rclone?.listSources();
    if (!list) return;
    setRcloneSources(list);
    setDrafts(draftsFromSources(list));
  };

  useEffect(() => {
    const localApi = desktop?.local;
    const rcloneApi = desktop?.rclone;
    const libApi = desktop?.library;

    if (localApi) {
      void localApi.getConfig().then((cfg) => {
        if (!cfg) return;
        setLocalFolders(cfg.folders);
        setLocalSyncOnLaunch(Boolean(cfg.syncOnLaunch));
      });
    }

    if (desktop?.cloudDownloads) {
      void desktop.cloudDownloads.getDir().then((dir) => {
        if (dir) setDownloadsDir(dir);
      });
    }

    if (rcloneApi) {
      void rcloneApi.getDefaults().then((defs) => {
        if (!defs) return;
        setDefaultRclonePath(defs.rclonePath);
        setDefaultConfigPath(defs.configPath);
      });
      void rcloneApi.listSources().then((list) => {
        if (!list) return;
        setRcloneSources(list);
        setDrafts(draftsFromSources(list));
        if (list.length === 1 && !list[0]!.enabled) {
          setExpandedId(list[0]!.id);
        }
      });
    }

    const unsubStatuses = rcloneApi?.onStatusesChange((statuses) => {
      setRcloneSources((prev) =>
        prev.map((src) => (statuses[src.id] ? { ...src, status: statuses[src.id]! } : src)),
      );
    });

    const unsubScan = libApi?.onScanProgress((p) => {
      setProgressBySource((prev) => ({ ...prev, [p.source]: p }));
      if (p.phase === 'done' || p.phase === 'error') {
        setScanningBySource((prev) => ({ ...prev, [p.source]: false }));
      }
    });

    return () => {
      unsubStatuses?.();
      unsubScan?.();
    };
  }, []);

  const runScan = async (sourceId: SourceId, force = false) => {
    if (!desktop?.library) return;
    setScanningBySource((prev) => ({ ...prev, [sourceId]: true }));
    setProgressBySource((prev) => {
      const copy = { ...prev };
      delete copy[sourceId];
      return copy;
    });
    try {
      const res = await desktop.library.scan(sourceId, { force });
      if (res) {
        setResultsBySource((prev) => ({ ...prev, [sourceId]: res }));
      }
      await queryClient.invalidateQueries({ queryKey: ['music'] });
    } finally {
      setScanningBySource((prev) => ({ ...prev, [sourceId]: false }));
    }
  };

  // ---- Local Folders handlers ---------------------------------------------------

  const handleAddLocalFolder = async () => {
    if (!desktop?.local || busyKey) return;
    setBusyKey('local-add');
    try {
      const next = await desktop.local.addFolder();
      if (!next) return;
      setLocalFolders(next.folders);
      setLocalSyncOnLaunch(next.syncOnLaunch);
      await runScan('local', false);
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveLocalFolder = async (folderPath: string) => {
    if (!desktop?.local || busyKey) return;
    setBusyKey(`local-rm:${folderPath}`);
    try {
      const next = await desktop.local.removeFolder(folderPath);
      if (next) {
        setLocalFolders(next.folders);
        setLocalSyncOnLaunch(next.syncOnLaunch);
      }
      await runScan('local', false);
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleLocalSyncOnLaunch = async (next: boolean) => {
    if (!desktop?.local) return;
    setLocalSyncOnLaunch(next);
    const updated = await desktop.local.setConfig({ syncOnLaunch: next });
    if (updated) setLocalSyncOnLaunch(updated.syncOnLaunch);
  };

  // ---- rclone Defaults handlers -------------------------------------------------

  const saveDefaults = async (nextRclonePath = defaultRclonePath, nextConfigPath = defaultConfigPath) => {
    if (!desktop?.rclone) return;
    const updated = await desktop.rclone.setDefaults({
      rclonePath: nextRclonePath.trim(),
      configPath: nextConfigPath.trim(),
    });
    if (updated) {
      setDefaultRclonePath(updated.rclonePath);
      setDefaultConfigPath(updated.configPath);
    }
  };

  const handlePickDefaultFile = async (kind: 'exe' | 'conf') => {
    const picked = await desktop?.rclone?.pickFile(kind);
    if (!picked) return;
    if (kind === 'exe') {
      setDefaultRclonePath(picked);
      await saveDefaults(picked, defaultConfigPath);
    } else {
      setDefaultConfigPath(picked);
      await saveDefaults(defaultRclonePath, picked);
    }
  };

  // ---- rclone Multi-Source handlers ---------------------------------------------

  const parsePortOrDefault = (raw: string, fallback: number) => {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
  };

  const updateDraft = (id: string, patch: Partial<SourceDraft>) => {
    setDrafts((prev) => {
      const cur = prev[id];
      if (!cur) return prev;
      return { ...prev, [id]: { ...cur, ...patch } };
    });
  };

  const persistRcloneSource = async (
    src: RcloneSourceEntry,
    overrides: Partial<{ enabled: boolean; syncOnLaunch: boolean }> = {},
  ) => {
    if (!desktop?.rclone) return;
    await saveDefaults();
    const draft = drafts[src.id];
    const updated = await desktop.rclone.updateSource(src.id, {
      name: draft?.name.trim() || draft?.remote.trim() || src.name,
      remote: draft?.remote.trim() || src.remote,
      port: draft ? parsePortOrDefault(draft.portText, src.port) : src.port,
      rclonePath: draft?.rclonePath.trim() ?? src.rclonePath,
      configPath: draft?.configPath.trim() ?? src.configPath,
      enabled: overrides.enabled ?? src.enabled,
      syncOnLaunch: overrides.syncOnLaunch ?? src.syncOnLaunch,
    });
    if (updated) {
      setRcloneSources((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setDrafts((prev) => ({
        ...prev,
        [updated.id]: {
          name: updated.name,
          remote: updated.remote,
          portText: String(updated.port),
          rclonePath: updated.rclonePath,
          configPath: updated.configPath,
        },
      }));
    }
  };

  const handleScanRclone = async (src: RcloneSourceEntry, force = false) => {
    if (!desktop?.rclone || !desktop?.library || scanningBySource[src.id]) return;
    setBusyKey(`rcl-scan:${src.id}`);
    try {
      await persistRcloneSource(src, { enabled: true });
      await runScan(src.id as SourceId, force);
      await refreshRcloneList();
    } finally {
      setBusyKey(null);
    }
  };

  const handleToggleRcloneStartStop = async (src: RcloneSourceEntry) => {
    if (!desktop?.rclone || busyKey) return;
    setBusyKey(`rcl-power:${src.id}`);
    try {
      const running = src.status.state === 'running' || src.status.state === 'starting';
      if (running) {
        const st = await desktop.rclone.stopSource(src.id);
        setRcloneSources((prev) =>
          prev.map((item) => (item.id === src.id ? { ...item, enabled: false, status: st ?? item.status } : item)),
        );
      } else {
        await persistRcloneSource(src, { enabled: true });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleCreateRcloneSource = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!desktop?.rclone || busyKey) return;
    const remoteTrimmed = newRemote.trim() || 'myremote:Music';
    const parsedPort = Number.parseInt(newPortText.trim(), 10);
    setBusyKey('rcl-create');
    try {
      await saveDefaults();
      const created = await desktop.rclone.createSource({
        name: newName.trim() || remoteTrimmed,
        remote: remoteTrimmed,
        ...(Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? { port: parsedPort } : {}),
        enabled: true,
        syncOnLaunch: false,
      });
      if (created) {
        await refreshRcloneList();
        setExpandedId(created.id);
        setAddingRclone(false);
        setNewName('');
        setNewRemote('myremote:Music');
        setNewPortText('');
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handleRemoveRcloneSource = async (src: RcloneSourceEntry) => {
    if (!desktop?.rclone || busyKey) return;
    setBusyKey(`rcl-rm:${src.id}`);
    try {
      const ok = await desktop.rclone.removeSource(src.id);
      if (ok) {
        setRcloneSources((prev) => prev.filter((item) => item.id !== src.id));
        if (expandedId === src.id) setExpandedId(null);
        await queryClient.invalidateQueries({ queryKey: ['music'] });
      }
    } finally {
      setBusyKey(null);
    }
  };

  const handlePickSourceFile = async (srcId: string, kind: 'exe' | 'conf') => {
    const picked = await desktop?.rclone?.pickFile(kind);
    if (!picked) return;
    updateDraft(srcId, kind === 'exe' ? { rclonePath: picked } : { configPath: picked });
  };

  const localScanning = Boolean(
    scanningBySource.local ||
      progressBySource.local?.phase === 'listing' ||
      progressBySource.local?.phase === 'indexing',
  );
  const localProgress = progressBySource.local;
  const localResult = resultsBySource.local;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Sources" back fallback="/settings" />
      <div className={settingsUi.body}>
        {/* ---- Local Folders Section ---- */}
        <h2 className={settingsUi.sectionHeaderFirst}>Local Folders</h2>
        <section className={settingsUi.group}>
          <Toggle
            label="Sync on launch"
            detail="Scan configured local folders incrementally on startup using file size and timestamps."
            icon={<Folder size={18} />}
            checked={localSyncOnLaunch}
            disabled={busyKey !== null}
            onChange={(next) => void handleToggleLocalSyncOnLaunch(next)}
          />

          {localFolders.length === 0 ? (
            <div className={`${settingsUi.row} gap-3`}>
              <div className={settingsUi.rowText}>
                <span className="text-secondary">No local folders added yet</span>
                <span className={settingsUi.rowDetail}>
                  Add folders with FLAC, WAV, AIFF, MP3, M4A, AAC, OGG, or Opus files for instant local playback.
                </span>
              </div>
            </div>
          ) : (
            localFolders.map((folder) => (
              <div key={folder.path} className={`${settingsUi.row} gap-3`}>
                <span className={settingsUi.rowIcon} aria-hidden="true">
                  <FolderOpen size={18} />
                </span>
                <div className={settingsUi.rowText}>
                  <span className="truncate">{folder.name}</span>
                  <span className={`${settingsUi.rowDetail} truncate`} title={folder.path}>
                    {folder.path}
                  </span>
                </div>
                <button
                  type="button"
                  className={settingsUi.inlineButton}
                  disabled={busyKey !== null || localScanning}
                  title={`Remove ${folder.name}`}
                  onClick={() => void handleRemoveLocalFolder(folder.path)}
                >
                  <span className="inline-flex items-center gap-1">
                    <Trash2 size={12} />
                    Remove
                  </span>
                </button>
              </div>
            ))
          )}

          <div className={`${settingsUi.row} flex-col items-stretch gap-3`}>
            <div className={settingsUi.rowText}>
              <span>Local Indexer</span>
              <span className={settingsUi.rowDetail}>
                {localScanning && localProgress
                  ? formatProgressText(localProgress)
                  : localResult
                    ? formatScanSummary(localResult)
                    : `${localFolders.length} folder${localFolders.length === 1 ? '' : 's'} configured`}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                className={settingsUi.secondaryButton}
                disabled={busyKey !== null || localScanning}
                onClick={() => void handleAddLocalFolder()}
              >
                <span className="inline-flex items-center gap-1.5">
                  <FolderPlus size={14} />
                  Add Folder
                </span>
              </button>
              <button
                type="button"
                className={settingsUi.primaryButton}
                disabled={busyKey !== null || localScanning || localFolders.length === 0}
                onClick={() => void runScan('local', false)}
              >
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw size={14} className={localScanning ? 'animate-spin' : ''} />
                  {localScanning ? 'Scanning…' : 'Scan / Refresh'}
                </span>
              </button>
            </div>
          </div>
        </section>

        {/* ---- Multiple rclone Sources Section ---- */}
        <div className="mx-4 mt-8 mb-2 flex items-center justify-between gap-2">
          <h2 className="type-subhead-emphasized uppercase text-secondary tracking-[0.12em] opacity-80">
            rclone Zero-Mount Sources
          </h2>
          <button
            type="button"
            className={settingsUi.inlineButton}
            disabled={busyKey !== null}
            onClick={() => setAddingRclone((v) => !v)}
          >
            <span className="inline-flex items-center gap-1">
              <Plus size={13} />
              Add rclone Source
            </span>
          </button>
        </div>

        <section className={settingsUi.group}>
          {/* Shared binary & config defaults */}
          <button
            type="button"
            className={`${settingsUi.row} ${settingsUi.linkRow} gap-3`}
            onClick={() => setDefaultsOpen((v) => !v)}
          >
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <SlidersHorizontal size={18} />
            </span>
            <div className={settingsUi.rowText}>
              <span>Shared rclone Defaults</span>
              <span className={`${settingsUi.rowDetail} truncate`} title={defaultConfigPath || '%APPDATA%\\rclone\\rclone.conf'}>
                {defaultRclonePath ? `Binary: ${defaultRclonePath}` : 'Binary: auto-detect PATH'} ·{' '}
                {defaultConfigPath ? `Config: ${defaultConfigPath}` : '%APPDATA%\\rclone\\rclone.conf'}
              </span>
            </div>
            <span className={settingsUi.value}>
              {defaultsOpen ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            </span>
          </button>

          {defaultsOpen && (
            <div className="flex flex-col gap-3 border-t border-white/10 bg-white/[0.02] px-4 py-3">
              <div className="flex flex-col gap-1.5">
                <label htmlFor="default-rclone-exe" className={settingsUi.rowText}>
                  <span className="type-callout-emphasized">Default rclone.exe Path</span>
                  <span className={settingsUi.rowDetail}>Leave blank to auto-detect from system PATH</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="default-rclone-exe"
                    className={settingsUi.inputWide}
                    placeholder="Auto-detect from PATH"
                    title={defaultRclonePath || 'Auto-detect from PATH'}
                    value={defaultRclonePath}
                    onChange={(e) => setDefaultRclonePath(e.currentTarget.value)}
                    onBlur={() => void saveDefaults()}
                  />
                  <button
                    type="button"
                    className={settingsUi.secondaryButton}
                    onClick={() => void handlePickDefaultFile('exe')}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <FolderOpen size={14} />
                      Browse
                    </span>
                  </button>
                </div>
              </div>

              <div className="flex flex-col gap-1.5">
                <label htmlFor="default-rclone-conf" className={settingsUi.rowText}>
                  <span className="type-callout-emphasized">Default rclone.conf Path</span>
                  <span className={settingsUi.rowDetail}>Defaults to %APPDATA%\rclone\rclone.conf</span>
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id="default-rclone-conf"
                    className={settingsUi.inputWide}
                    placeholder="%APPDATA%\rclone\rclone.conf"
                    title={defaultConfigPath || '%APPDATA%\\rclone\\rclone.conf'}
                    value={defaultConfigPath}
                    onChange={(e) => setDefaultConfigPath(e.currentTarget.value)}
                    onBlur={() => void saveDefaults()}
                  />
                  <button
                    type="button"
                    className={settingsUi.secondaryButton}
                    onClick={() => void handlePickDefaultFile('conf')}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <FolderOpen size={14} />
                      Browse
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Add rclone source form */}
          {addingRclone && (
            <form
              className="flex flex-col gap-3 border-t border-white/10 bg-white/[0.03] px-4 py-3.5"
              onSubmit={(e) => void handleCreateRcloneSource(e)}
            >
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <label className="flex flex-col gap-1">
                  <span className="type-caption-1 text-secondary">Name</span>
                  <input
                    className={settingsUi.inputWide}
                    placeholder="My Music Remote"
                    value={newName}
                    onChange={(e) => setNewName(e.currentTarget.value)}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="type-caption-1 text-secondary">Remote Path</span>
                  <input
                    className={settingsUi.inputWide}
                    placeholder="myremote:Music"
                    value={newRemote}
                    onChange={(e) => setNewRemote(e.currentTarget.value)}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="type-caption-1 text-secondary">Local HTTP Port (optional)</span>
                  <input
                    className={settingsUi.inputWide}
                    inputMode="numeric"
                    placeholder="Auto-pick free port"
                    value={newPortText}
                    onChange={(e) => setNewPortText(e.currentTarget.value)}
                  />
                </label>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  className={settingsUi.secondaryButton}
                  onClick={() => setAddingRclone(false)}
                >
                  Cancel
                </button>
                <button type="submit" className={settingsUi.primaryButton} disabled={busyKey !== null}>
                  Create Source
                </button>
              </div>
            </form>
          )}

          {/* Configured rclone sources */}
          {rcloneSources.length === 0 ? (
            <div className={`${settingsUi.row} gap-3`}>
              <span className={settingsUi.rowIcon} aria-hidden="true">
                <Cloud size={18} />
              </span>
              <div className={settingsUi.rowText}>
                <span className="text-secondary">No rclone sources configured</span>
                <span className={settingsUi.rowDetail}>
                  Click “Add rclone Source” above to stream any remote in rclone.conf over local HTTP without mounting.
                </span>
              </div>
            </div>
          ) : (
            rcloneSources.map((src) => {
              const draft = drafts[src.id] ?? {
                name: src.name,
                remote: src.remote,
                portText: String(src.port),
                rclonePath: src.rclonePath,
                configPath: src.configPath,
              };
              const isExpanded = expandedId === src.id;
              const isRunning = src.status.state === 'running' || src.status.state === 'starting';
              const isScanning = Boolean(
                scanningBySource[src.id] ||
                  progressBySource[src.id]?.phase === 'listing' ||
                  progressBySource[src.id]?.phase === 'indexing',
              );
              const progress = progressBySource[src.id];
              const lastResult = resultsBySource[src.id];

              return (
                <div key={src.id} className="border-t border-white/10 first:border-t-0">
                  <div className={`${settingsUi.row} gap-3`}>
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                      onClick={() => setExpandedId(isExpanded ? null : src.id)}
                    >
                      <span className={settingsUi.rowIcon} aria-hidden="true">
                        <Cloud size={18} />
                      </span>
                      <div className={settingsUi.rowText}>
                        <span className="flex items-center gap-2 truncate">
                          <span className="truncate">{src.name}</span>
                          {src.status.state === 'running' && (
                            <span className={settingsUi.dot} title="Running" aria-hidden="true" />
                          )}
                        </span>
                        <span className={`${settingsUi.rowDetail} truncate`}>
                          {isScanning && progress
                            ? formatProgressText(progress)
                            : src.status.state === 'error' && src.status.error
                              ? `${src.remote} · ${src.status.error}`
                              : lastResult
                                ? `${src.remote} · ${formatScanSummary(lastResult)}`
                                : `${src.remote} · 127.0.0.1:${src.status.port ?? src.port} · ${STATUS_LABEL[src.status.state]}`}
                        </span>
                      </div>
                    </button>

                    <div className="flex flex-none items-center gap-1.5">
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        disabled={busyKey !== null}
                        title={isRunning ? 'Stop rclone server' : 'Start rclone server'}
                        onClick={() => void handleToggleRcloneStartStop(src)}
                      >
                        <span className="inline-flex items-center gap-1">
                          {isRunning ? <Square size={11} /> : <Play size={11} />}
                          {isRunning ? 'Stop' : 'Start'}
                        </span>
                      </button>
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        disabled={busyKey !== null || isScanning}
                        title="Scan / Refresh Library"
                        onClick={() => void handleScanRclone(src, false)}
                      >
                        <span className="inline-flex items-center gap-1">
                          <RefreshCw size={11} className={isScanning ? 'animate-spin' : ''} />
                          Scan
                        </span>
                      </button>
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        disabled={busyKey !== null || isScanning}
                        title={`Remove ${src.name}`}
                        onClick={() => void handleRemoveRcloneSource(src)}
                      >
                        <Trash2 size={12} />
                      </button>
                      <button
                        type="button"
                        className="grid size-7 place-items-center rounded-[8px] text-secondary hover:bg-white/10 hover:text-primary"
                        aria-label={isExpanded ? `Collapse ${src.name}` : `Edit ${src.name}`}
                        onClick={() => setExpandedId(isExpanded ? null : src.id)}
                      >
                        {isExpanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="flex flex-col gap-3 border-t border-white/10 bg-white/[0.02] px-4 py-3.5">
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                        <label className="flex flex-col gap-1">
                          <span className="type-caption-1 text-secondary">Name</span>
                          <input
                            className={settingsUi.inputWide}
                            value={draft.name}
                            onChange={(e) => updateDraft(src.id, { name: e.currentTarget.value })}
                          />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="type-caption-1 text-secondary">Remote Path</span>
                          <input
                            className={settingsUi.inputWide}
                            placeholder="myremote:Music"
                            value={draft.remote}
                            onChange={(e) => updateDraft(src.id, { remote: e.currentTarget.value })}
                          />
                        </label>
                        <label className="flex flex-col gap-1">
                          <span className="type-caption-1 text-secondary">Local HTTP Port</span>
                          <input
                            className={settingsUi.inputWide}
                            inputMode="numeric"
                            value={draft.portText}
                            onChange={(e) => updateDraft(src.id, { portText: e.currentTarget.value })}
                          />
                        </label>
                      </div>

                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                        <div className="flex flex-col gap-1">
                          <span className="type-caption-1 text-secondary">rclone.exe Override (optional)</span>
                          <div className="flex items-center gap-2">
                            <input
                              className={settingsUi.inputWide}
                              placeholder="Use shared default"
                              title={draft.rclonePath || 'Use shared default'}
                              value={draft.rclonePath}
                              onChange={(e) => updateDraft(src.id, { rclonePath: e.currentTarget.value })}
                            />
                            <button
                              type="button"
                              className={settingsUi.secondaryButton}
                              onClick={() => void handlePickSourceFile(src.id, 'exe')}
                            >
                              <FolderOpen size={14} />
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-col gap-1">
                          <span className="type-caption-1 text-secondary">rclone.conf Override (optional)</span>
                          <div className="flex items-center gap-2">
                            <input
                              className={settingsUi.inputWide}
                              placeholder="Use shared default"
                              title={draft.configPath || 'Use shared default'}
                              value={draft.configPath}
                              onChange={(e) => updateDraft(src.id, { configPath: e.currentTarget.value })}
                            />
                            <button
                              type="button"
                              className={settingsUi.secondaryButton}
                              onClick={() => void handlePickSourceFile(src.id, 'conf')}
                            >
                              <FolderOpen size={14} />
                            </button>
                          </div>
                        </div>
                      </div>

                      <div className="overflow-hidden rounded-[10px] border border-white/10">
                        <Toggle
                          label="Start on launch"
                          detail="Silently run rclone serve http for this remote when Breve starts."
                          checked={src.enabled}
                          disabled={busyKey !== null}
                          onChange={(next) => void persistRcloneSource(src, { enabled: next })}
                        />
                        <Toggle
                          label="Sync on launch"
                          detail="Run incremental lsjson sync in the background after this remote starts."
                          checked={src.syncOnLaunch}
                          disabled={busyKey !== null}
                          onChange={(next) => void persistRcloneSource(src, { syncOnLaunch: next })}
                        />
                      </div>

                      <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                        <button
                          type="button"
                          className={settingsUi.secondaryButton}
                          disabled={busyKey !== null || isScanning}
                          title="Restart this rclone server to flush directory cache and rescan all files"
                          onClick={() => void handleScanRclone(src, true)}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <RotateCcw size={14} />
                            Force Rescan
                          </span>
                        </button>
                        <button
                          type="button"
                          className={settingsUi.primaryButton}
                          disabled={busyKey !== null || isScanning}
                          onClick={() => void handleScanRclone(src, false)}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <RefreshCw size={14} className={isScanning ? 'animate-spin' : ''} />
                            {isScanning ? 'Scanning…' : 'Scan / Refresh Library'}
                          </span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </section>

        {/* ---- Downloads Folder ---- */}
        <h2 className={settingsUi.sectionHeader}>Offline Downloads</h2>
        <section className={settingsUi.group}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="type-body text-primary">Downloads Folder</div>
              <div className="truncate font-mono text-[12px] text-secondary" title={downloadsDir || undefined}>
                {downloadsDir || 'Music/Breve Music'}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                className={settingsUi.secondaryButton}
                onClick={async () => {
                  const picked = await desktop?.cloudDownloads?.pickDir();
                  if (picked) setDownloadsDir(picked);
                }}
              >
                Browse
              </button>
              <button
                type="button"
                className={settingsUi.secondaryButton}
                onClick={() => void desktop?.cloudDownloads?.openDir()}
              >
                Open Folder
              </button>
            </div>
          </div>
        </section>

        {/* ---- Additional Sources (Jellyfin Phase 2) ---- */}
        <h2 className={settingsUi.sectionHeader}>Additional Sources</h2>
        <section className={`${settingsUi.group} opacity-65`}>
          <div className={`${settingsUi.row} gap-3`}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Server size={18} />
            </span>
            <div className={settingsUi.rowText}>
              <span>Jellyfin</span>
              <span className={settingsUi.rowDetail}>Direct lossless streaming &amp; library sync (Coming in Phase 2)</span>
            </div>
            <span className={settingsUi.value}>
              <HardDrive size={14} />
              <span>Phase 2</span>
            </span>
          </div>
        </section>
      </div>
    </div>
  );
}
