import { PageHeader } from '@/components/PageHeader';
import { DiscordIntegration } from './IntegrationSettings';
import { settingsUi } from './settingsStyles';

/** Discord rich presence settings (stubbed optional). */
export default function DiscordSettingsPage() {
  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Discord" back fallback="/settings" />
      <div className={settingsUi.body}>
        <section className={settingsUi.group}>
          <div className={settingsUi.integrationPlain}>
            <span className={settingsUi.integrationName}>Account</span>
            <DiscordIntegration />
          </div>
        </section>
      </div>
    </div>
  );
}
