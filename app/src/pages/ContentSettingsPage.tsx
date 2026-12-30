import { Music } from 'lucide-react';
import { PageHeader } from '@/components/PageHeader';
import { settingsUi } from './settingsStyles';

/** Content preference: local audio playback mode. */
export default function ContentSettingsPage() {
  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Content Preference" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={`${settingsUi.row} gap-3`}>
            <span className={settingsUi.rowIcon} aria-hidden="true">
              <Music size={18} />
            </span>
            <div className={settingsUi.rowText}>
              <span>Local Lossless Audio</span>
              <span className={settingsUi.rowDetail}>
                Breve Music plays audio directly from your indexed local &amp; rclone library without video or cloud streams.
              </span>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
