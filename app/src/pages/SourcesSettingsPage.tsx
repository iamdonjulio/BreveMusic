import type { ScanProgress, ScanResult } from '@bitchord/shared/sources';
import { Cloud, FolderOpen, HardDrive, Play, RefreshCw, RotateCcw, Server, Square } from 'lucide-react';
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

const STATUS_LABEL: Record<RcloneStatus['state'], string> = {
  stopped: 'Stopped',
  starting: 'Starting…',
  running: 'Running',
  error: 'Error',
};

export default function SourcesSettingsPage() {
  const [rclonePath, setRclonePath] = useState('');
  const [configPath, setConfigPath] = useState('');
  const [remote, setRemote] = useState('DonVault:Mujik');
  const [portText, setPortText] = useState('8080');
  const [enabled, setEnabled] = useState(false);
  const [syncOnLaunch, setSyncOnLaunch] = useState(false);
  const [status, setStatus] = useState<RcloneStatus>({
    state: 'stopped',
    pid: null,
    port: null,
    baseUrl: null,
    error: null,
  });
  const [saving, setSaving] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [progress, setProgress] = useState<ScanProgress | null>(null);
  const [lastResult, setLastResult] = useState<ScanResult | null>(null);

  useEffect(() => {
    const rcloneApi = desktop?.rclone;
    const libApi = desktop?.library;
    if (!rcloneApi) return;

    void rcloneApi.getConfig().then((cfg) => {
      if (!cfg) return;
      setRclonePath(cfg.rclonePath);
      setConfigPath(cfg.configPath);
      setRemote(cfg.remote || 'DonVault:Mujik');
      setPortText(String(cfg.port || 8080));
      setEnabled(cfg.enabled);
      setSyncOnLaunch(Boolean(cfg.syncOnLaunch));
    });
    void rcloneApi.status().then((st) => st && setStatus(st));

    const unsubStatus = rcloneApi.onStatusChange((st) => setStatus(st));
    const unsubScan = libApi?.onScanProgress((p) => setProgress(p));
    return () => {
      unsubStatus();
      unsubScan?.();
    };
  }, []);

  const parsedPort = () => {
    const n = Number.parseInt(portText.trim(), 10);
    return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 8080;
  };

  const saveConfig = async (nextEnabled = enabled, nextSyncOnLaunch = syncOnLaunch) => {
    if (!desktop?.rclone) return;
    setSaving(true);
    try {
      const updated = await desktop.rclone.setConfig({
        rclonePath: rclonePath.trim(),
        configPath: configPath.trim(),
        remote: remote.trim() || 'DonVault:Mujik',
        port: parsedPort(),
        enabled: nextEnabled,
        syncOnLaunch: nextSyncOnLaunch,
      });
      if (updated) {
        setRclonePath(updated.rclonePath);
        setConfigPath(updated.configPath);
        setRemote(updated.remote);
        setPortText(String(updated.port));
        setEnabled(updated.enabled);
        setSyncOnLaunch(Boolean(updated.syncOnLaunch));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (next: boolean) => {
    setEnabled(next);
    await saveConfig(next, syncOnLaunch);
  };

  const handleToggleSyncOnLaunch = async (next: boolean) => {
    setSyncOnLaunch(next);
    await saveConfig(enabled, next);
  };

  const handleStartStop = async () => {
    if (!desktop?.rclone) return;
    setSaving(true);
    try {
      if (status.state === 'running' || status.state === 'starting') {
        setEnabled(false);
        const st = await desktop.rclone.stop();
        if (st) setStatus(st);
      } else {
        await saveConfig(true);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleBrowse = async (kind: 'exe' | 'conf') => {
    const picked = await desktop?.rclone?.pickFile(kind);
    if (!picked) return;
    if (kind === 'exe') setRclonePath(picked);
    else setConfigPath(picked);
  };

  const handleScan = async (force = false) => {
    if (!desktop?.library || scanning) return;
    setScanning(true);
    setProgress(null);
    setLastResult(null);
    try {
      await saveConfig(true);
      const res = await desktop.library.scan('rclone', { force });
      if (res) setLastResult(res);
      await queryClient.invalidateQueries({ queryKey: ['music'] });
    } finally {
      setScanning(false);
    }
  };

  const isRunning = status.state === 'running' || status.state === 'starting';

  const isSyncing = scanning || progress?.phase === 'listing' || progress?.phase === 'indexing';

  const formatResultSummary = (res: ScanResult) => {
    const parts = [`Indexed ${res.indexedCount}`];
    if (res.skippedCount) parts.push(`${res.skippedCount} unchanged`);
    if (res.removedCount) parts.push(`${res.removedCount} removed`);
    const base = `${parts.join(' · ')} in ${(res.durationMs / 1000).toFixed(1)}s`;
    return res.errors.length ? `${base} (${res.errors.length} warnings)` : base;
  };

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Sources" back fallback="/settings" />
      <div className={settingsUi.body}>
        <h2 className={settingsUi.sectionHeaderFirst}>rclone Zero-Mount Source</h2>
        <section className={settingsUi.group}>
          <Toggle
            label="Enable rclone HTTP"
            detail="Silently run rclone serve http on launch with no WinFsp or drive letter."
            icon={<Cloud size={18} />}
            checked={enabled}
            disabled={saving}
            onChange={(next) => void handleToggleEnabled(next)}
          />

          <Toggle
            label="Sync on launch"
            detail="Quietly run an incremental sync in the background after rclone starts."
            icon={<RefreshCw size={18} />}
            checked={syncOnLaunch}
            disabled={saving}
            onChange={(next) => void handleToggleSyncOnLaunch(next)}
          />

          <div className={`${settingsUi.row} gap-3`}>
            <div className={settingsUi.rowText}>
              <span>Status</span>
              <span className={settingsUi.rowDetail}>
                {status.state === 'running' && status.baseUrl
                  ? `Serving on ${status.baseUrl} (PID ${status.pid ?? '—'})`
                  : status.state === 'error' && status.error
                    ? status.error
                    : 'Not running'}
              </span>
            </div>
            <span className={settingsUi.value}>
              {status.state === 'running' && <span className={settingsUi.dot} aria-hidden="true" />}
              <span>{STATUS_LABEL[status.state]}</span>
              <button
                type="button"
                className={settingsUi.inlineButton}
                disabled={saving}
                onClick={() => void handleStartStop()}
              >
                <span className="inline-flex items-center gap-1">
                  {isRunning ? <Square size={12} /> : <Play size={12} />}
                  {isRunning ? 'Stop' : 'Start'}
                </span>
              </button>
            </span>
          </div>

          <div className={`${settingsUi.row} flex-col items-stretch gap-2`}>
            <label htmlFor="rclone-exe" className={settingsUi.rowText}>
              <span>rclone.exe Path</span>
              <span className={settingsUi.rowDetail}>Leave blank to auto-detect from system PATH</span>
            </label>
            <div className="flex items-center gap-2">
              <input
                id="rclone-exe"
                className={settingsUi.inputWide}
                placeholder="Auto-detect from PATH"
                title={rclonePath || 'Auto-detect from PATH'}
                value={rclonePath}
                onChange={(e) => setRclonePath(e.currentTarget.value)}
              />
              <button
                type="button"
                className={settingsUi.secondaryButton}
                onClick={() => void handleBrowse('exe')}
              >
                <span className="inline-flex items-center gap-1.5">
                  <FolderOpen size={14} />
                  Browse
                </span>
              </button>
            </div>
          </div>

          <div className={`${settingsUi.row} flex-col items-stretch gap-2`}>
            <label htmlFor="rclone-conf" className={settingsUi.rowText}>
              <span>rclone.conf Path</span>
              <span className={settingsUi.rowDetail}>Defaults to %APPDATA%\rclone\rclone.conf</span>
            </label>
            <div className="flex items-center gap-2">
              <input
                id="rclone-conf"
                className={settingsUi.inputWide}
                placeholder="%APPDATA%\rclone\rclone.conf"
                title={configPath || '%APPDATA%\\rclone\\rclone.conf'}
                value={configPath}
                onChange={(e) => setConfigPath(e.currentTarget.value)}
              />
              <button
                type="button"
                className={settingsUi.secondaryButton}
                onClick={() => void handleBrowse('conf')}
              >
                <span className="inline-flex items-center gap-1.5">
                  <FolderOpen size={14} />
                  Browse
                </span>
              </button>
            </div>
          </div>

          <label className={settingsUi.controlRow}>
            <div className={settingsUi.rowText}>
              <span>Remote Path</span>
              <span className={settingsUi.rowDetail}>Configured rclone remote & folder (e.g. DonVault:Mujik)</span>
            </div>
            <input
              className={settingsUi.input}
              placeholder="DonVault:Mujik"
              title={remote}
              value={remote}
              onChange={(e) => setRemote(e.currentTarget.value)}
            />
          </label>

          <label className={settingsUi.controlRow}>
            <div className={settingsUi.rowText}>
              <span>Local HTTP Port</span>
              <span className={settingsUi.rowDetail}>Bound to 127.0.0.1 (falls back if occupied)</span>
            </div>
            <input
              className={settingsUi.input}
              inputMode="numeric"
              placeholder="8080"
              value={portText}
              onChange={(e) => setPortText(e.currentTarget.value)}
            />
          </label>

          <div className={`${settingsUi.row} flex-col items-stretch gap-3`}>
            <div className={settingsUi.rowText}>
              <span>Library Indexer</span>
              <span className={settingsUi.rowDetail}>
                {isSyncing && progress
                  ? progress.phase === 'listing'
                    ? 'Listing remote files via rclone…'
                    : `Indexing ${progress.scanned}/${progress.total}${progress.currentPath ? ` · ${progress.currentPath}` : ''}`
                  : lastResult
                    ? formatResultSummary(lastResult)
                    : 'Incremental sync via rclone lsjson & HTTP Range headers'}
              </span>
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                className={settingsUi.secondaryButton}
                disabled={isSyncing || saving}
                title="Restart rclone to flush directory cache and rescan all files"
                onClick={() => void handleScan(true)}
              >
                <span className="inline-flex items-center gap-1.5">
                  <RotateCcw size={14} />
                  Force Rescan
                </span>
              </button>
              <button
                type="button"
                className={settingsUi.primaryButton}
                disabled={isSyncing || saving}
                onClick={() => void handleScan(false)}
              >
                <span className="inline-flex items-center gap-1.5">
                  <RefreshCw size={14} className={isSyncing ? 'animate-spin' : ''} />
                  {isSyncing ? 'Scanning…' : 'Scan / Refresh Library'}
                </span>
              </button>
            </div>
          </div>
        </section>

        <h2 className={settingsUi.sectionHeader}>Additional Sources</h2>
        <section className={`${settingsUi.group} opacity-65`}>
          <div className={`${settingsUi.row} gap-3`}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Server size={18} />
            </span>
            <div className={settingsUi.rowText}>
              <span>Jellyfin</span>
              <span className={settingsUi.rowDetail}>Direct lossless streaming & library sync (Coming in Phase 2)</span>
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
