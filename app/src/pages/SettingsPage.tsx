import { useState, type ComponentType, type ReactNode } from 'react';
import { ChevronRight, Cloud, Download, Monitor, Palette, PlayCircle, Search, X } from 'lucide-react';
import { config } from '@/config';
import { desktop } from '@/desktop';
import { PageHeader } from '@/components/PageHeader';
import { PrefetchLink } from '@/components/PrefetchLink';
import { useSoftwareUpdate } from '@/shell/softwareUpdate';
import { VersionNotesDialog } from '@/shell/VersionNotesDialog';
import { settingsUi } from './settingsStyles';

export function Glyph({ Icon, color, ink }: { Icon: ComponentType<{ size?: number }>; color: string; ink?: string }) {
  return (
    <span className={settingsUi.integrationIcon} style={{ backgroundColor: color, ...(ink && { color: ink }) }}>
      <Icon size={15} />
    </span>
  );
}

export function LinkRow({ to, icon, title, value }: { to: string; icon?: ReactNode; title: string; value?: string | null }) {
  return (
    <PrefetchLink to={to} className={`${icon ? settingsUi.integration : settingsUi.integrationPlain} ${settingsUi.linkRow}`}>
      {icon}
      <span className={settingsUi.integrationName}>{title}</span>
      <span className={settingsUi.value}>
        {value}
        <ChevronRight size={16} />
      </span>
    </PrefetchLink>
  );
}

/** A grouped card of navigation rows. */
function Card({ children, className = 'mb-4' }: { children: ReactNode; className?: string }) {
  return <section className={`${settingsUi.group} ${className}`.trim()}>{children}</section>;
}

const DESKTOP_DETAIL = desktop?.platform === 'darwin' ? 'Menu bar' : 'System tray';
const COLOPHON_LINKS = [
  { label: 'GitHub', href: 'https://github.com/iamdonjulio/BreveMusic' },
  { label: 'Releases', href: 'https://github.com/iamdonjulio/BreveMusic/releases' },
] as const;

/** Main settings page, mirroring the Android SettingsSheet layout. */
export default function SettingsPage() {
  // The desktop app's own version (from the main process); null on the web.
  const appVersion = useSoftwareUpdate()?.currentVersion ?? null;
  const [notesOpen, setNotesOpen] = useState(false);
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const match = (title: string) => !q || title.toLowerCase().includes(q);
  const sourcesMatch = config.desktop && (match('Sources') || match('rclone') || match('Jellyfin'));
  const desktopMatch = config.desktop && (match('Desktop') || match('Tray') || match('Menu Bar'));
  const playbackMatch =
    match('Playback') || (config.desktop && (match('Bit-Perfect') || match('Bit Perfect') || match('DAC') || match('WASAPI')));
  const generalMatch =
    sourcesMatch ||
    desktopMatch ||
    playbackMatch ||
    ['Downloads', 'Appearance'].some((title) => match(title));
  const anyMatch = generalMatch;

  return (
    <div className={settingsUi.centered}>
      <PageHeader title="Settings" />
      <div className={settingsUi.body}>
        <div className="relative mb-3">
          <form className="relative flex items-center" role="search" onSubmit={(e) => e.preventDefault()}>
            <Search size={15} strokeWidth={2.4} className="pointer-events-none absolute left-2.5 text-secondary" aria-hidden="true" />
            <input
              className="h-[38px] w-full rounded-pill border border-search-border bg-page pt-1.5 pr-[30px] pb-[5px] pl-7 type-body text-primary placeholder:text-tertiary [&::-webkit-search-cancel-button]:hidden"
              type="search"
              value={query}
              placeholder="Search settings"
              aria-label="Search settings"
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
            {query && (
              <button
                type="button"
                className="absolute right-[9px] grid size-4 place-items-center rounded-full bg-tertiary text-page"
                aria-label="Clear"
                onClick={() => setQuery('')}
              >
                <X size={12} strokeWidth={3} />
              </button>
            )}
          </form>
        </div>

        {/* General settings */}
        {generalMatch && (
          <Card>
            {sourcesMatch && (
              <LinkRow to="/settings/sources" icon={<Cloud size={20} />} title="Sources" value="rclone HTTP, Jellyfin" />
            )}
            {match('Downloads') && (
              <LinkRow to="/settings/downloads" icon={<Download size={20} />} title="Downloads" value="Offline playback" />
            )}
            {playbackMatch && (
              <LinkRow to="/settings/playback" icon={<PlayCircle size={20} />} title="Playback" value="AutoPlay, crossfade, Automix" />
            )}
            {match('Appearance') && (
              <LinkRow to="/settings/appearance" icon={<Palette size={20} />} title="Appearance" value="Theme and artwork" />
            )}
            {desktopMatch && (
              <LinkRow to="/settings/desktop" icon={<Monitor size={20} />} title="Desktop" value={DESKTOP_DETAIL} />
            )}
          </Card>
        )}

        {q && !anyMatch && (
          <p className="py-10 text-center type-body text-secondary">No settings match “{query.trim()}”</p>
        )}

        {!q && desktop?.logs && (
          <div className="mt-4 flex items-center justify-center gap-3">
            <button
              type="button"
              className="rounded-full border border-white/15 bg-white/[0.06] px-3.5 py-1.5 type-caption-1 font-medium text-primary hover:bg-white/12"
              onClick={() => void desktop?.logs?.open()}
            >
              Open Log
            </button>
            <button
              type="button"
              className="rounded-full border border-white/12 bg-white/[0.04] px-3.5 py-1.5 type-caption-1 font-medium text-secondary hover:bg-white/10 hover:text-primary"
              onClick={() => void desktop?.logs?.clear()}
            >
              Clear Log
            </button>
          </div>
        )}

        {!q && (
          <footer className="mt-6 mb-2 text-center type-caption-1 leading-[18px] text-secondary">
            <p className="flex flex-wrap items-center justify-center gap-x-2">
              {appVersion ? (
                <button
                  type="button"
                  onClick={() => setNotesOpen(true)}
                  className="cursor-pointer rounded-xs transition-colors hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-white/40"
                  title="What’s new in this version"
                >
                  Breve Music v{appVersion}
                </button>
              ) : (
                <span>Breve Music</span>
              )}
              {COLOPHON_LINKS.map((link) => (
                <a
                  key={link.label}
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-key underline"
                  onClick={(e) => {
                    if (desktop?.openExternal) {
                      e.preventDefault();
                      desktop.openExternal(link.href);
                    }
                  }}
                >
                  {link.label}
                </a>
              ))}
            </p>
            <p>Local-first lossless player · rclone HTTP &amp; SQLite</p>
          </footer>
        )}
      </div>
      {notesOpen && appVersion && <VersionNotesDialog version={appVersion} onClose={() => setNotesOpen(false)} />}
    </div>
  );
}
