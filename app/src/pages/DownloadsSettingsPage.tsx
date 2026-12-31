import { Download, Quote } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { Select } from '@/components/Select';
import { setDownloadSettings, useDownloadSettings, type DownloadQuality } from '@/playback/download';
import { Toggle } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

const QUALITIES: { value: DownloadQuality; label: string }[] = [
  { value: 'auto', label: 'Original (Source)' },
  { value: 'lossless', label: 'Lossless' },
  { value: 'high', label: 'High' },
  { value: 'standard', label: 'Standard' },
];

const QUALITY_DETAILS: Record<DownloadQuality, string> = {
  auto: 'Keeps the original file format and resolution from your configured music source.',
  lossless: 'Prefers lossless FLAC/ALAC/WAV copies when caching tracks locally.',
  high: 'Saves high-bitrate compressed audio when transcoding is supported.',
  standard: 'Saves space-saving compressed audio when transcoding is supported.',
};

/** Downloads: local offline caching preferences. */
export default function DownloadsSettingsPage() {
  const quality = useDownloadSettings((s) => s.quality);
  const downloadLyrics = useDownloadSettings((s) => s.downloadLyrics);

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Downloads" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <label className={settingsUi.controlRow}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Download size={18} />
            </span>
            <span className={settingsUi.rowText}>
              <span>Offline Cache Format</span>
              <span className={settingsUi.rowDetail}>{QUALITY_DETAILS[quality]}</span>
            </span>
            <Select
              label="Offline Cache Format"
              value={quality}
              options={QUALITIES}
              onChange={(value) => setDownloadSettings({ quality: value as DownloadQuality })}
            />
          </label>
          <Toggle
            label="Save Lyrics with Cached Songs"
            detail="Store synced lyrics alongside pinned local files in your downloads folder."
            icon={<Quote size={18} />}
            checked={downloadLyrics}
            onChange={(on) => setDownloadSettings({ downloadLyrics: on })}
          />
        </section>
        <p className={settingsUi.footer}>
          Offline track pinning from rclone &amp; Jellyfin sources is saved in your configured Downloads Folder. Existing local files remain playable offline.
        </p>
      </div>
    </div>
  );
}
