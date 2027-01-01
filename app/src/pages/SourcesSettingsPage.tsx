import {
  ENABLE_CLOUD_WRITEBACK,
  ENABLE_RCLONE_UI,
  type ScanProgress,
  type ScanResult,
  type SourceId,
  type WritebackQueueSummary,
} from '@bitchord/shared/sources';
import {
  ChevronDown,
  ChevronRight,
  Cloud,
  Folder,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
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
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { PageHeader } from '@/components/PageHeader';
import { desktop } from '@/desktop';
import { queryClient } from '@/lib/queryClient';
import { toast } from '@/state/toast';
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
  trackCount?: number;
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
  if (progress.phase === 'listing') return 'Checking your music folder…';
  return `Scanning ${progress.scanned} of ${progress.total} songs...`;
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
  // ---- Google Drive (Read-Only) state ----------------------------------------
  const [gdriveClientId, setGdriveClientId] = useState('');
  const [gdriveClientSecret, setGdriveClientSecret] = useState('');
  const [gdriveHasSecret, setGdriveHasSecret] = useState(false);
  const [gdriveConnected, setGdriveConnected] = useState(false);
  const [gdriveEmail, setGdriveEmail] = useState<string | null>(null);
  const [gdriveEncryptionAvailable, setGdriveEncryptionAvailable] = useState(true);
  const [gdriveFolders, setGdriveFolders] = useState<Array<{ id: string; name: string }>>([]);
  const [gdriveTrackCount, setGdriveTrackCount] = useState(0);
  const [gdriveError, setGdriveError] = useState<string | null>(null);
  const [gdriveGuideOpen, setGdriveGuideOpen] = useState(false);
  const [gdriveEditingCredentials, setGdriveEditingCredentials] = useState(false);
  const [gdrivePickerOpen, setGdrivePickerOpen] = useState(false);
  const [gdriveBrowseStack, setGdriveBrowseStack] = useState<Array<{ id: string; name: string }>>([
    { id: 'root', name: 'My Drive' },
  ]);
  const [gdriveBrowseItems, setGdriveBrowseItems] = useState<Array<{ id: string; name: string }>>([]);
  const [gdriveBrowseLoading, setGdriveBrowseLoading] = useState(false);

  // ---- Local Folders state ------------------------------------------------------
  const [localFolders, setLocalFolders] = useState<LocalFolderEntry[]>([]);
  const [localSyncOnLaunch, setLocalSyncOnLaunch] = useState(false);
  const [localTrackCount, setLocalTrackCount] = useState(0);
  const [confirmClear, setConfirmClear] = useState<{ sourceId: SourceId; name: string; count: number } | null>(null);

  // ---- rclone Multi-Source state ------------------------------------------------
  const [rcloneSources, setRcloneSources] = useState<RcloneSourceEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, SourceDraft>>({});
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const [defaultsOpen, setDefaultsOpen] = useState(false);

  // ---- Developer / Experimental: Audiometa.io (BYOK) -------------------------
  const [audiometaOpen, setAudiometaOpen] = useState(false);
  const [audiometaConfigured, setAudiometaConfigured] = useState(false);
  const [audiometaKeyInput, setAudiometaKeyInput] = useState('');

  useEffect(() => {
    void desktop?.audiometa?.getConfig?.().then((cfg) => {
      if (cfg) setAudiometaConfigured(cfg.configured);
    });
  }, []);
  const [defaultRclonePath, setDefaultRclonePath] = useState('');
  const [defaultConfigPath, setDefaultConfigPath] = useState('');
  const [downloadsDir, setDownloadsDir] = useState('');

  const [addingRclone, setAddingRclone] = useState(false);
  const [newName, setNewName] = useState('');
  const [newRemote, setNewRemote] = useState('myremote:Music');
  const [newPortText, setNewPortText] = useState('');

  // ---- Shared scan/busy state ---------------------------------------------------
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [scanningBySource, setScanningBySource] = useState<Record<string, boolean>>({});
  const [progressBySource, setProgressBySource] = useState<Record<string, ScanProgress>>({});
  const [resultsBySource, setResultsBySource] = useState<Record<string, ScanResult>>({});
  const [writeback, setWriteback] = useState<WritebackQueueSummary | null>(null);

  const refreshRcloneList = async () => {
    const list = await desktop?.rclone?.listSources();
    if (!list) return;
    setRcloneSources(list);
    setDrafts(draftsFromSources(list));
  };

  const refreshGdriveStatus = async () => {
    const status = await desktop?.gdrive?.getStatus?.();
    if (!status) return;
    setGdriveClientId(status.clientId);
    setGdriveHasSecret(status.hasClientSecret);
    setGdriveConnected(status.connected);
    setGdriveEmail(status.email);
    setGdriveEncryptionAvailable(status.encryptionAvailable);
    setGdriveFolders(status.folders);
    setGdriveTrackCount(status.trackCount);
  };

  useEffect(() => {
    const localApi = desktop?.local;
    const rcloneApi = desktop?.rclone;
    const libApi = desktop?.library;

    void refreshGdriveStatus();

    if (localApi) {
      void localApi.getConfig().then((cfg) => {
        if (!cfg) return;
        setLocalFolders(cfg.folders);
        setLocalSyncOnLaunch(Boolean(cfg.syncOnLaunch));
        setLocalTrackCount(cfg.trackCount ?? 0);
      });
    }

    const metaApi = desktop?.metadata;
    if (metaApi?.writebackStatus) {
      void metaApi.writebackStatus().then((summary) => setWriteback(summary));
    }
    const unsubWriteback = metaApi?.onWritebackChange?.((summary) => setWriteback(summary));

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
      unsubWriteback?.();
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
      if (sourceId === 'local' && desktop?.local?.getConfig) {
        const cfg = await desktop.local.getConfig();
        if (cfg) setLocalTrackCount(cfg.trackCount ?? 0);
      }
      if (sourceId === 'gdrive') {
        await refreshGdriveStatus();
      }
      await queryClient.invalidateQueries({ queryKey: ['music'] });
    } finally {
      setScanningBySource((prev) => ({ ...prev, [sourceId]: false }));
    }
  };

  // ---- Google Drive handlers ----------------------------------------------------

  const handleGdriveConnect = async () => {
    if (!desktop?.gdrive || busyKey) return;
    if (!gdriveClientId.trim()) {
      const msg = 'Please enter your Google Client ID first';
      setGdriveError(msg);
      toast(msg);
      return;
    }
    setGdriveError(null);
    setBusyKey('gdrive-connect');
    try {
      const res = await desktop.gdrive.connect(gdriveClientId.trim(), gdriveClientSecret.trim() || undefined);
      if (!res.ok) {
        const msg = res.error || 'Could not sign in with Google';
        setGdriveError(msg);
        toast(msg);
        return;
      }
      setGdriveConnected(true);
      setGdriveEmail(res.email ?? null);
      setGdriveClientSecret('');
      await Promise.all([refreshGdriveStatus(), desktop.gdrive.listFolders('root')]);
      toast(res.email ? `Connected as ${res.email}` : 'Connected to Google Drive');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setGdriveError(msg);
      toast(msg);
    } finally {
      setBusyKey(null);
    }
  };

  const handleGdriveDisconnect = async () => {
    if (!desktop?.gdrive || busyKey) return;
    setBusyKey('gdrive-disconnect');
    try {
      await desktop.gdrive.disconnect();
      await refreshGdriveStatus();
      toast('Disconnected from Google Drive');
    } finally {
      setBusyKey(null);
    }
  };

  const openGdriveFolderPicker = async (parentId = 'root', resetStack = true) => {
    if (!desktop?.gdrive) return;
    setGdrivePickerOpen(true);
    setGdriveBrowseLoading(true);
    if (resetStack) {
      setGdriveBrowseStack([{ id: 'root', name: 'My Drive' }]);
    }
    try {
      const res = await desktop.gdrive.listFolders(parentId);
      if (res.error) {
        toast(res.error);
        setGdriveBrowseItems([]);
      } else {
        setGdriveBrowseItems(res.folders);
      }
    } finally {
      setGdriveBrowseLoading(false);
    }
  };

  const toggleGdriveFolder = async (folder: { id: string; name: string }) => {
    if (!desktop?.gdrive) return;
    const exists = gdriveFolders.some((f) => f.id === folder.id);
    const next = exists ? gdriveFolders.filter((f) => f.id !== folder.id) : [...gdriveFolders, folder];
    const saved = await desktop.gdrive.setFolders(next);
    setGdriveFolders(saved);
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
    const running = src.status.state === 'running' || src.status.state === 'starting';
    if (!desktop?.rclone) return;
    if (busyKey && !running) return;
    if (running && (busyKey === 'rebuild-cache' || scanningBySource[src.id])) {
      setCancelling(true);
      await desktop.library?.cancelScan?.();
    }
    setBusyKey(`rcl-power:${src.id}`);
    try {
      if (running) {
        const st = await desktop.rclone.stopSource(src.id);
        setRcloneSources((prev) =>
          prev.map((item) => (item.id === src.id ? { ...item, enabled: false, status: st ?? item.status } : item)),
        );
      } else {
        await persistRcloneSource(src, { enabled: true });
      }
    } finally {
      setCancelling(false);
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
  const gdriveScanning = Boolean(
    scanningBySource.gdrive ||
      progressBySource.gdrive?.phase === 'listing' ||
      progressBySource.gdrive?.phase === 'indexing',
  );
  const gdriveProgress = progressBySource.gdrive;
  const gdriveResult = resultsBySource.gdrive;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Sources" back fallback="/settings" />
      <div className={`${settingsUi.body} pb-32`}>
        {/* ---- Google Drive (Read-Only) Section ---- */}
        <h2 className={settingsUi.sectionHeaderFirst}>Google Drive (Read-Only)</h2>
        <p className="mx-4 mb-2 type-caption-1 text-secondary">
          Stream your music directly from Google Drive. Breve will never edit, move, or delete your files on Drive.
        </p>
        <section className={settingsUi.group}>
          <div className="flex flex-col gap-3 px-4 py-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Cloud size={18} className={gdriveConnected ? 'text-emerald-400' : 'text-secondary'} />
                <div>
                  <div className="type-body text-primary">Connect with your Google account</div>
                  <div className={settingsUi.rowDetail}>
                    {gdriveConnected
                      ? gdriveEmail
                        ? `Connected as ${gdriveEmail}`
                        : 'Connected to Google Drive'
                      : 'Sign in with your own Google Cloud Client ID to stream your Drive music folders.'}
                  </div>
                </div>
              </div>
              {gdriveConnected && (
                <button
                  type="button"
                  className={settingsUi.secondaryButton}
                  disabled={busyKey !== null}
                  onClick={() => void handleGdriveDisconnect()}
                >
                  Disconnect
                </button>
              )}
            </div>

            {!gdriveEncryptionAvailable && (
              <div className="rounded-lg border border-amber-400/25 bg-amber-400/10 px-3 py-2 type-caption-1 text-amber-200">
                Your computer&apos;s secure keychain is unavailable, so your Google login can&apos;t be encrypted on disk.
              </div>
            )}

            {gdriveConnected && !gdriveEditingCredentials ? (
              <div className="flex items-center justify-between gap-2 rounded-xl bg-white/[0.04] px-3 py-2">
                <span className="type-caption-1 text-secondary">Credentials saved</span>
                <button
                  type="button"
                  className={settingsUi.inlineButton}
                  onClick={() => setGdriveEditingCredentials(true)}
                >
                  Edit
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <label className="flex flex-col gap-1">
                  <span className="type-caption-1 text-secondary">Google Client ID</span>
                  <input
                    className={settingsUi.inputWide}
                    placeholder="1234567890-abc….apps.googleusercontent.com"
                    value={gdriveClientId}
                    onChange={(e) => setGdriveClientId(e.currentTarget.value)}
                    onBlur={() => {
                      if (gdriveClientId.trim()) {
                        void desktop?.gdrive?.saveCredentials?.(gdriveClientId.trim(), gdriveClientSecret.trim() || undefined);
                      }
                    }}
                  />
                  <span className="type-caption text-white/55">
                    Paste the Client ID from your personal Google Cloud project (Desktop app type).
                  </span>
                </label>

                <label className="flex flex-col gap-1">
                  <span className="type-caption-1 text-secondary">Client Secret *</span>
                  <input
                    type="password"
                    className={settingsUi.inputWide}
                    placeholder={gdriveHasSecret ? '•••••••••••••••• (saved)' : 'GOCSPX-…'}
                    value={gdriveClientSecret}
                    onChange={(e) => setGdriveClientSecret(e.currentTarget.value)}
                  />
                  <span className="type-caption text-white/55">
                    Required for Desktop app OAuth clients. Stored securely on your computer only.
                  </span>
                </label>
                {gdriveConnected && (
                  <div className="sm:col-span-2 flex justify-end">
                    <button
                      type="button"
                      className={settingsUi.secondaryButton}
                      onClick={() => {
                        if (gdriveClientId.trim()) {
                          void desktop?.gdrive?.saveCredentials?.(
                            gdriveClientId.trim(),
                            gdriveClientSecret.trim() || undefined,
                          );
                        }
                        setGdriveEditingCredentials(false);
                      }}
                    >
                      Done
                    </button>
                  </div>
                )}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <button
                type="button"
                className="inline-flex items-center gap-1.5 type-caption-1 text-secondary hover:text-primary"
                onClick={() => setGdriveGuideOpen((v) => !v)}
              >
                {gdriveGuideOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                <span>{gdriveGuideOpen ? 'Hide setup guide' : 'View setup guide'}</span>
              </button>

              {!gdriveConnected && (
                <div className="flex flex-wrap items-center gap-2">
                  {gdriveError && (
                    <span className="type-caption-1 text-red-400" role="alert">
                      {gdriveError}
                    </span>
                  )}
                  <button
                    type="button"
                    className={settingsUi.primaryButton}
                    disabled={busyKey !== null || !gdriveClientId.trim()}
                    onClick={() => void handleGdriveConnect()}
                  >
                    {busyKey === 'gdrive-connect' ? 'Signing in…' : 'Sign in with Google'}
                  </button>
                </div>
              )}
            </div>

            {gdriveGuideOpen && (
              <div className="space-y-3 rounded-xl bg-white/[0.04] px-4 py-3 type-caption-1 text-secondary">
                <ol className="list-decimal space-y-1.5 pl-4">
                  <li>
                    Go to Google Cloud Console and create a new project (e.g., <strong className="text-primary">BreveMusic</strong>).
                  </li>
                  <li>
                    Enable the <strong className="text-primary">Google Drive API</strong>.
                  </li>
                  <li>
                    Open <strong className="text-primary">OAuth consent screen</strong> (or{' '}
                    <strong className="text-primary">Google Auth Platform → Audience</strong>) → choose{' '}
                    <strong className="text-primary">External</strong> → add your email.
                  </li>
                  <li>
                    <strong className="text-primary">Stay signed in:</strong> Publish the app status to{' '}
                    <strong className="text-primary">&ldquo;In production&rdquo;</strong> (no verification needed). Leaving it
                    in &ldquo;Testing&rdquo; signs you out every 7 days.
                  </li>
                  <li>
                    Go to <strong className="text-primary">Credentials → Create Credentials → OAuth client ID → Desktop app</strong>{' '}
                    and copy both the <strong className="text-primary">Client ID</strong> and{' '}
                    <strong className="text-primary">Client Secret</strong>. On the one-time unverified app screen, click{' '}
                    <strong className="text-primary">Advanced → Continue</strong>.
                  </li>
                </ol>
                <ul className="list-disc space-y-1 border-t border-white/10 pt-2.5 pl-4 text-white/60">
                  <li>
                    <strong className="text-secondary">Error 403: access_denied</strong> — Publish to &ldquo;In production&rdquo;
                    or add your Gmail under Test users.
                  </li>
                  <li>
                    <strong className="text-secondary">client_secret is missing</strong> — Paste both Client ID and Client Secret.
                  </li>
                  <li>
                    <strong className="text-secondary">Signed out after 7 days</strong> — Switch publishing status from Testing to
                    &ldquo;In production&rdquo;.
                  </li>
                </ul>
                <div className="pt-0.5">
                  <a
                    href="https://github.com/iamdonjulio/BreveMusic/blob/main/docs/google-drive-setup.md"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-primary underline underline-offset-2 hover:opacity-80"
                    onClick={(e) => {
                      if (desktop?.openExternal) {
                        e.preventDefault();
                        desktop.openExternal('https://github.com/iamdonjulio/BreveMusic/blob/main/docs/google-drive-setup.md');
                      }
                    }}
                  >
                    Open full guide on GitHub ↗
                  </a>
                </div>
              </div>
            )}
          </div>

          {gdriveConnected && (
            <>
              <div className="border-t border-white/10 px-4 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="type-body text-primary">Music folders on Drive</div>
                    <div className={settingsUi.rowDetail}>
                      {gdriveFolders.length === 0
                        ? 'Choose one or more folders on Google Drive to scan for music.'
                        : `${gdriveFolders.length} folder${gdriveFolders.length === 1 ? '' : 's'} selected`}
                    </div>
                  </div>
                  <button
                    type="button"
                    className={settingsUi.secondaryButton}
                    onClick={() => void openGdriveFolderPicker('root', true)}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <FolderOpen size={14} />
                      Choose music folders
                    </span>
                  </button>
                </div>

                {gdriveFolders.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    {gdriveFolders.map((folder) => (
                      <span
                        key={folder.id}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.06] px-2.5 py-1 type-caption-1 text-primary"
                      >
                        <Folder size={13} className="text-secondary" />
                        <span>{folder.name}</span>
                        <button
                          type="button"
                          className="ml-0.5 text-secondary hover:text-primary"
                          title={`Remove ${folder.name}`}
                          onClick={() => void toggleGdriveFolder(folder)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {gdrivePickerOpen && (
                  <div className="mt-3 rounded-xl border border-white/10 bg-black/30 p-3">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1 type-caption-1 text-secondary">
                        {gdriveBrowseStack.map((crumb, idx) => (
                          <span key={crumb.id} className="inline-flex items-center gap-1">
                            {idx > 0 && <span>/</span>}
                            <button
                              type="button"
                              className="hover:text-primary"
                              onClick={() => {
                                const nextStack = gdriveBrowseStack.slice(0, idx + 1);
                                setGdriveBrowseStack(nextStack);
                                void openGdriveFolderPicker(crumb.id, false);
                              }}
                            >
                              {crumb.name}
                            </button>
                          </span>
                        ))}
                      </div>
                      <div className="flex items-center gap-2">
                        {gdriveBrowseStack.length > 1 && (() => {
                          const currentFolder = gdriveBrowseStack[gdriveBrowseStack.length - 1]!;
                          const currentSelected = gdriveFolders.some((f) => f.id === currentFolder.id);
                          return (
                            <button
                              type="button"
                              className={currentSelected ? settingsUi.primaryButton : settingsUi.secondaryButton}
                              onClick={() => void toggleGdriveFolder(currentFolder)}
                            >
                              {currentSelected ? 'Selected' : 'Select this folder'}
                            </button>
                          );
                        })()}
                        <button
                          type="button"
                          className={settingsUi.inlineButton}
                          onClick={() => setGdrivePickerOpen(false)}
                        >
                          Done
                        </button>
                      </div>
                    </div>

                    {gdriveBrowseLoading ? (
                      <div className="py-3 type-caption-1 text-secondary">Loading folders…</div>
                    ) : gdriveBrowseItems.length === 0 ? (
                      <div className="py-3 type-caption-1 text-secondary">No subfolders here.</div>
                    ) : (
                      <div className="max-h-52 space-y-1 overflow-y-auto pr-1 [scrollbar-width:thin]">
                        {gdriveBrowseItems.map((folder) => {
                          const selected = gdriveFolders.some((f) => f.id === folder.id);
                          return (
                            <div
                              key={folder.id}
                              className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 hover:bg-white/[0.06]"
                            >
                              <button
                                type="button"
                                className="flex min-w-0 flex-1 items-center gap-2 text-left"
                                onClick={() => {
                                  setGdriveBrowseStack((prev) => [...prev, folder]);
                                  void openGdriveFolderPicker(folder.id, false);
                                }}
                              >
                                <Folder size={15} className="shrink-0 text-secondary" />
                                <span className="truncate type-body text-primary">{folder.name}</span>
                              </button>
                              <button
                                type="button"
                                className={selected ? settingsUi.primaryButton : settingsUi.secondaryButton}
                                onClick={() => void toggleGdriveFolder(folder)}
                              >
                                {selected ? 'Selected' : 'Select'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/10 px-4 py-3">
                <span className="type-caption-1 text-secondary">
                  {gdriveScanning && gdriveProgress
                    ? formatProgressText(gdriveProgress)
                    : gdriveResult
                      ? formatScanSummary(gdriveResult)
                      : gdriveTrackCount > 0
                        ? `${gdriveTrackCount} scanned track${gdriveTrackCount === 1 ? '' : 's'} in library`
                        : 'Select at least one folder and click Scan now.'}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={settingsUi.secondaryButton}
                    disabled={busyKey !== null || gdriveScanning || gdriveTrackCount === 0}
                    title="Clear scanned Google Drive tracks from Breve without touching files on Drive"
                    onClick={() =>
                      setConfirmClear({ sourceId: 'gdrive', name: 'Google Drive', count: gdriveTrackCount })
                    }
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <Trash2 size={14} />
                      Clear scanned list
                    </span>
                  </button>
                  <button
                    type="button"
                    className={
                      gdriveFolders.length === 0 ? `${settingsUi.secondaryButton} opacity-45` : settingsUi.primaryButton
                    }
                    disabled={busyKey !== null || gdriveScanning || gdriveFolders.length === 0}
                    onClick={() => void runScan('gdrive', false)}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <RefreshCw size={14} className={gdriveScanning ? 'animate-spin' : ''} />
                      {gdriveScanning ? 'Scanning…' : gdriveTrackCount > 0 ? 'Refresh library' : 'Scan now'}
                    </span>
                  </button>
                </div>
              </div>
            </>
          )}
        </section>

        {/* ---- Local Folders Section ---- */}
        <h2 className={settingsUi.sectionHeader}>Local Folders</h2>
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
                className={settingsUi.secondaryButton}
                disabled={busyKey !== null || localScanning || localTrackCount === 0}
                title="Remove scanned tracks from Breve's library without deleting files on disk"
                onClick={() =>
                  setConfirmClear({ sourceId: 'local', name: 'Local Folders', count: localTrackCount })
                }
              >
                <span className="inline-flex items-center gap-1.5">
                  <Trash2 size={14} />
                  Clear list
                </span>
              </button>
              <button
                type="button"
                className={localFolders.length === 0 ? `${settingsUi.secondaryButton} opacity-45` : settingsUi.primaryButton}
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
        {ENABLE_RCLONE_UI && (
          <>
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
                        <span
                          className={`${settingsUi.rowDetail} truncate`}
                          title={
                            isScanning && progress
                              ? formatProgressText(progress)
                              : src.status.state === 'error' && src.status.error
                                ? `${src.remote} · ${src.status.error}`
                                : lastResult
                                  ? `${src.remote} · ${formatScanSummary(lastResult)}`
                                  : src.status.state === 'running'
                                    ? `${src.remote} · 127.0.0.1:${src.status.port ?? src.port}`
                                    : `${src.remote} · 127.0.0.1:${src.status.port ?? src.port} · ${STATUS_LABEL[src.status.state]}`
                          }
                        >
                          {isScanning && progress
                            ? formatProgressText(progress)
                            : src.status.state === 'error' && src.status.error
                              ? `${src.remote} · ${src.status.error}`
                              : lastResult
                                ? `${src.remote} · ${formatScanSummary(lastResult)}`
                                : src.status.state === 'running'
                                  ? `${src.remote} · 127.0.0.1:${src.status.port ?? src.port}`
                                  : `${src.remote} · 127.0.0.1:${src.status.port ?? src.port} · ${STATUS_LABEL[src.status.state]}`}
                        </span>
                      </div>
                    </button>

                    <div className="flex flex-none items-center gap-1.5">
                      <button
                        type="button"
                        className={settingsUi.inlineButton}
                        disabled={cancelling || (busyKey !== null && !isRunning)}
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

                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <span className="text-[12px] text-secondary">
                          Checks for new or changed songs. Skips files already in your library.
                        </span>
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className={settingsUi.secondaryButton}
                            disabled={busyKey !== null || isScanning || (src.trackCount ?? 0) === 0}
                            title="Remove scanned tracks for this source from Breve's library without deleting remote files"
                            onClick={() =>
                              setConfirmClear({
                                sourceId: src.id as SourceId,
                                name: src.name,
                                count: src.trackCount ?? 0,
                              })
                            }
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <Trash2 size={14} />
                              Clear list
                            </span>
                          </button>
                          <button
                            type="button"
                            className={settingsUi.secondaryButton}
                            disabled={busyKey !== null || isScanning}
                            title="Re-check all files from scratch"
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
                            title="Checks for new or changed songs. Skips files already in your library."
                            onClick={() => void handleScanRclone(src, false)}
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <RefreshCw size={14} className={isScanning ? 'animate-spin' : ''} />
                              {isScanning ? 'Scanning…' : 'Scan / Refresh Library'}
                            </span>
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
            </section>
          </>
        )}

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

        {/* ---- Cloud Tag Sync ---- */}
        {ENABLE_CLOUD_WRITEBACK && writeback && (writeback.pending + writeback.inProgress + writeback.failed + writeback.conflict > 0 || writeback.synced > 0) && (
          <>
            <h2 className={settingsUi.sectionHeader}>Cloud Tag Sync</h2>
            <section className={settingsUi.group}>
              <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="type-body text-primary">
                    {writeback.inProgress + writeback.pending > 0
                      ? `Saving tag edits to cloud files (${writeback.inProgress + writeback.pending} left)...`
                      : writeback.conflict > 0
                        ? 'A cloud file changed elsewhere. Review before retrying.'
                        : writeback.failed > 0
                          ? "Some edits couldn't upload yet. Click Retry to try again."
                          : 'All tag edits are saved to your cloud files.'}
                  </div>
                  <div className={settingsUi.rowDetail}>
                    {writeback.jobs.find((j) => j.status === 'failed' || j.status === 'conflict')?.lastError ||
                      'Your edits appear right away and upload to your cloud files in the background.'}
                  </div>
                </div>
                {(() => {
                  const conflictJob = writeback.jobs.find((j) => j.status === 'conflict');
                  if (conflictJob) {
                    return (
                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          className={settingsUi.secondaryButton}
                          onClick={async () => {
                            await desktop?.metadata?.resolveWritebackConflict?.(conflictJob.id, 'keep-mine');
                            toast('Uploading your version to cloud…');
                          }}
                        >
                          Keep Mine (Overwrite Remote)
                        </button>
                        <button
                          type="button"
                          className={settingsUi.secondaryButton}
                          onClick={async () => {
                            await desktop?.metadata?.resolveWritebackConflict?.(conflictJob.id, 'use-remote');
                            await queryClient.invalidateQueries({ queryKey: ['music'] });
                            toast('Re-reading cloud file…');
                          }}
                        >
                          Use Remote (Re-read File)
                        </button>
                      </div>
                    );
                  }
                  if (writeback.failed > 0) {
                    return (
                      <button
                        type="button"
                        className={settingsUi.secondaryButton}
                        onClick={async () => {
                          const n = await desktop?.metadata?.retryWritebacks?.();
                          if (n) toast(`Retrying ${n} upload${n === 1 ? '' : 's'}`);
                        }}
                      >
                        <span className="inline-flex items-center gap-1.5">
                          <RotateCcw size={14} />
                          Retry
                        </span>
                      </button>
                    );
                  }
                  return null;
                })()}
              </div>
            </section>
          </>
        )}

        {/* ---- Library Cache ---- */}
        <h2 className={settingsUi.sectionHeader}>Library Cache</h2>
        <section className={settingsUi.group}>
          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="type-body text-primary">Rebuild Library Cache</div>
              <div className={settingsUi.rowDetail}>
                Re-reads all unlocked songs to fix wrong lengths or old tags. Keeps your playlists, likes, history, locked edits, and pending uploads safe.
              </div>
            </div>
            <div className="flex items-center gap-2">
              {busyKey === 'rebuild-cache' && (
                <button
                  type="button"
                  className={settingsUi.secondaryButton}
                  disabled={cancelling}
                  onClick={async () => {
                    setCancelling(true);
                    await desktop?.library?.cancelScan?.();
                  }}
                >
                  <span className="inline-flex items-center gap-1.5">
                    <Square size={12} />
                    {cancelling ? 'Stopping…' : 'Stop'}
                  </span>
                </button>
              )}
              <button
                type="button"
                className={settingsUi.secondaryButton}
                disabled={busyKey !== null || !desktop?.library?.rebuildCache}
                onClick={async () => {
                  if (!desktop?.library?.rebuildCache) return;
                  setBusyKey('rebuild-cache');
                  setCancelling(false);
                  try {
                    const res = await desktop.library.rebuildCache();
                    await queryClient.invalidateQueries({ queryKey: ['music'] });
                    if (res) {
                      const indexed = res.results.reduce((acc, r) => acc + (r?.indexedCount ?? 0), 0);
                      toast(
                        res.cancelled
                          ? `Rebuild stopped (${indexed} tracks indexed)`
                          : `Rebuilt cache: ${indexed} tracks indexed (${res.preservedLocked} locked preserved)`,
                      );
                    }
                  } catch (err) {
                    toast(err instanceof Error ? err.message : 'Failed to rebuild cache');
                  } finally {
                    setCancelling(false);
                    setBusyKey(null);
                  }
                }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw size={14} className={busyKey === 'rebuild-cache' ? 'animate-spin' : ''} />
                  {busyKey === 'rebuild-cache' ? 'Rebuilding…' : 'Rebuild Library Cache'}
                </span>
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

        {/* ---- Developer / Experimental: Audiometa.io (BYOK) ---- */}
        <h2 className={settingsUi.sectionHeader}>Developer / Experimental</h2>
        <section className={settingsUi.group}>
          <button
            type="button"
            className={`${settingsUi.row} w-full cursor-pointer gap-3 text-left`}
            onClick={() => setAudiometaOpen((v) => !v)}
          >
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <KeyRound size={18} />
            </span>
            <div className={settingsUi.rowText}>
              <span>Audiometa.io</span>
              <span className={settingsUi.rowDetail}>
                {audiometaConfigured
                  ? 'Enabled — optional BPM, key & album lookup active'
                  : 'Disabled — using local essentia.js & default providers'}
              </span>
            </div>
            <span className={settingsUi.value}>
              <span className={audiometaConfigured ? 'text-emerald-400' : 'text-secondary'}>
                {audiometaConfigured ? 'Enabled' : 'Disabled'}
              </span>
              {audiometaOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
            </span>
          </button>
          {audiometaOpen && (
            <div className="border-t border-white/8 px-4 py-3.5 space-y-3">
              <div className="space-y-1.5">
                <label className="block type-callout text-secondary" htmlFor="audiometa-api-key">
                  Audiometa.io API Key (optional BYOK)
                </label>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    id="audiometa-api-key"
                    type="password"
                    value={audiometaKeyInput}
                    onChange={(e) => setAudiometaKeyInput(e.target.value)}
                    placeholder={audiometaConfigured ? '•••••••••••••••• (saved — enter new key to replace)' : 'amsk_…'}
                    autoComplete="off"
                    className="min-w-0 flex-1 rounded-lg bg-quinary px-3 py-1.5 type-body text-primary placeholder:text-white/40 outline-none ring-1 ring-white/10 focus:ring-white/30"
                  />
                  <button
                    type="button"
                    disabled={!audiometaKeyInput.trim()}
                    onClick={() => {
                      void desktop?.audiometa?.setKey?.(audiometaKeyInput.trim()).then((res) => {
                        setAudiometaConfigured(Boolean(res?.configured));
                        setAudiometaKeyInput('');
                        void queryClient.invalidateQueries({ queryKey: ['audiometa'] });
                        toast(res?.configured ? 'Audiometa API key saved' : 'Audiometa API key cleared');
                      });
                    }}
                    className="inline-flex h-8 items-center rounded-lg bg-white px-3 type-callout font-semibold text-black hover:bg-white/90 disabled:opacity-45"
                  >
                    Save Key
                  </button>
                  {audiometaConfigured && (
                    <button
                      type="button"
                      onClick={() => {
                        void desktop?.audiometa?.setKey?.('').then((res) => {
                          setAudiometaConfigured(Boolean(res?.configured));
                          setAudiometaKeyInput('');
                          void queryClient.invalidateQueries({ queryKey: ['audiometa'] });
                          toast('Audiometa disabled');
                        });
                      }}
                      className="inline-flex h-8 items-center rounded-lg bg-quinary px-3 type-callout text-secondary hover:bg-quaternary hover:text-primary"
                    >
                      Disable
                    </button>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="type-caption text-white/55">
                  Off by default. Zero network requests are sent to api.audiometa.io unless a key is saved.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    void desktop?.audiometa?.clearCache?.().then((res) => {
                      void queryClient.invalidateQueries({ queryKey: ['audio-features'] });
                      toast(
                        `Cleared ${res?.clearedMisses ?? 0} miss entries and ${res?.clearedFeatures ?? 0} Audiometa feature rows`,
                      );
                    });
                  }}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-quinary px-3 type-callout text-secondary hover:bg-quaternary hover:text-primary"
                >
                  <Trash2 size={13} />
                  <span>Clear Audiometa Cache</span>
                </button>
              </div>
            </div>
          )}
        </section>
      </div>
      {confirmClear && (
        <ConfirmDialog
          title="Clear scanned tracks?"
          confirmLabel="Clear list"
          onCancel={() => setConfirmClear(null)}
          onConfirm={() => {
            const target = confirmClear;
            setConfirmClear(null);
            void (async () => {
              setBusyKey(`clear:${target.sourceId}`);
              try {
                const res = await desktop?.library?.clearSource?.(target.sourceId);
                if (target.sourceId === 'local') {
                  const cfg = await desktop?.local?.getConfig?.();
                  if (cfg) setLocalTrackCount(cfg.trackCount ?? 0);
                } else if (target.sourceId === 'gdrive') {
                  await refreshGdriveStatus();
                } else {
                  await refreshRcloneList();
                }
                void queryClient.invalidateQueries({ queryKey: ['music'] });
                toast(
                  `Cleared ${res?.removedTracks ?? target.count} scanned track${(res?.removedTracks ?? target.count) === 1 ? '' : 's'} from ${target.name}`,
                );
              } catch (err) {
                toast(err instanceof Error ? err.message : 'Failed to clear scanned tracks');
              } finally {
                setBusyKey(null);
              }
            })();
          }}
        >
          {confirmClear.sourceId === 'gdrive' ? (
            <>
              Clear all scanned Google Drive tracks from Breve&apos;s library? Your files on Google Drive and your
              playlists will not be touched.
            </>
          ) : (
            <>
              Remove {confirmClear.count} scanned track{confirmClear.count === 1 ? '' : 's'} from &ldquo;
              {confirmClear.name}&rdquo; in your Breve library? Your actual files on disk and in cloud storage will not
              be deleted, and your playlists and play history will be kept.
            </>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
