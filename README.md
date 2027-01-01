<div align="center">

<br/>

<img src="assets/breve-banner.png" alt="Breve Music" width="520" />

### Breve Music - Local-First Lossless Desktop Audio Player

<br/>

[![Latest release](https://img.shields.io/github/v/release/iamdonjulio/BreveMusic?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/releases)
[![License](https://img.shields.io/github/license/iamdonjulio/BreveMusic?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/blob/main/LICENSE)
[![Downloads](https://img.shields.io/github/downloads/iamdonjulio/BreveMusic/total?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/releases)

<br/>

[**Features**](#features) · [**Google Drive Setup**](#google-drive-setup) · [**Architecture**](#architecture) · [**Development**](#development) · [**Roadmap**](#roadmap) · [**Inspiration & Credits**](#inspiration)

</div>

---

> **Status / Architecture Notice:** Breve Music is actively transitioning from its earlier `rclone`-based architecture to a simpler, direct **read-only Google Drive** player. Existing GitHub releases (`v1.0.0`, `v1.1.0`) are marked as **Beta (Legacy rclone builds)** while upcoming releases roll out the new direct Drive engine.

**Breve Music** is a local-first lossless desktop audio player built with Electron, React, SQLite, and `music-metadata`. It keeps the frosted Apple Music-inspired desktop interface while streaming your personal lossless collection from **local folders** or directly from **Google Drive (read-only)** without mounts or third-party servers.

## <a id="features"></a>Features

### Source & Library Indexing
- **Local Folders & Direct Google Drive (Read-Only) streaming** — play local audio files (`bitchord-local-src://`) or stream directly from Google Drive (`bitchord-gdrive-src://`) with full HTTP `Range` seeking and accurate cached durations.
- **Fast incremental recursive scanning** — select any parent folder (such as `Mujik`) and Breve Music recursively scans all subfolders, skipping unchanged files using size, timestamp, and checksum metadata.
- **Lazy, disk-cached album artwork** — scans skip embedded art during indexing for speed, then lazily extract embedded covers, folder artwork (`cover.jpg` / `folder.jpg`), or online fallback art on demand and cache it locally on disk.
- **Local encrypted credentials** — Google sign-in credentials and refresh tokens are encrypted locally via Electron `safeStorage` and sent only to Google (never to any third party).
- **Legacy `rclone` & Cloud Tag Writeback (disabled by default)** — the earlier `rclone serve http` and cloud tag writeback pipeline remain gated behind feature flags and disabled by default.

### Playback & Audio Engine
- **Windows Bit-Perfect output (WASAPI Exclusive)** — bypasses the OS mixer so lossless local tracks reach your DAC at their native sample rate and bit depth.
- **Equal-power crossfade & Automix** — adjustable crossfade or on-device beat/key-aligned transitions.
- **Karaoke vocal reduction**, **Sleep timer**, **Stats for nerds**, and **Quality badges**.
- **Auto-resume** — restores your last track, queue, and playback position from local SQLite.

### Experience & Desktop Integration
- **Apple Music-inspired desktop UI** — frosted sidebar, artist/album/track views, artist-tinted headers, and light/dark themes.
- **Full-screen Now Playing & synced lyrics** — mesh/glassy backdrop with word-synced lyrics and per-song lyric timing offset.
- **Song Info modal** — displays real local file/source telemetry (`Source`, `Path`, `Size`, `Format`, `Sample Rate / Bit Depth`, `Bitrate`, `Duration`, `Album`, `Artist`, `Release date`, `Track ID`) plus optional cached MusicBrainz lookup when tags are missing.
- **System tray, Windows taskbar thumbnail controls, media keys, and keyboard shortcuts**.

## <a id="google-drive-setup"></a>Google Drive Setup

See the step-by-step walkthrough in [**docs/google-drive-setup.md**](docs/google-drive-setup.md): create a **Desktop app** OAuth Client ID + Client Secret in Google Cloud Console, publish the consent screen to **"In production"** so you stay signed in, and click **Advanced → Continue** on the one-time unverified app screen.

## <a id="architecture"></a>Architecture

- `shared/` (`@bitchord/shared`) — source-agnostic track, album, artist, playback state, feature flags, and `SourceProvider` interfaces.
- `desktop/` (`@bitchord/desktop`) — Electron main process, `node:sqlite` library cache (`library.sqlite`), artwork cache, direct Google Drive OAuth/indexer/protocol (`gdrive/`), local folder indexer/protocol (`local/`), native WASAPI exclusive engine, system tray, and legacy `rclone`/writeback modules (disabled by default).
- `app/` (`@bitchord/app`) — React + Vite renderer UI, playback engine, Automix DSP, lyrics panel, and Settings.

## <a id="development"></a>Development

```bash
git clone https://github.com/iamdonjulio/BreveMusic.git
cd BreveMusic
pnpm install
```

### Common Commands

```bash
pnpm -r typecheck
pnpm -r build
pnpm -r test
pnpm --filter @bitchord/desktop dev
```

To package installers locally via `electron-builder`:

```bash
pnpm --filter @bitchord/desktop dist
```

## <a id="roadmap"></a>Roadmap

- **Phase 2: Jellyfin `SourceProvider`** — direct lossless streaming and library sync alongside local folders and Google Drive using the same unified SQLite catalog and UI.

## <a id="inspiration"></a>Credits & Acknowledgements

### Inspiration & Referenced Projects
- [**BitChord**](https://github.com/TeamBitChord/BitChord-PC) — Breve Music started as a fork of BitChord, retaining its Apple Music-inspired desktop UI shell, Windows bit-perfect WASAPI audio pipeline, and lyrics experience while stripping away cloud-streaming dependencies.
- [**Symfonium**](https://symfonium.app/) — inspired the header-only byte-range probing and seamless cloud-to-local lossless playback workflow.
- [**Mornye**](https://github.com/mornyeapp/Mornye) — inspired metadata-enrichment and library-sync patterns.

### Key Open-Source Packages
- **Desktop & Storage:** [Electron](https://www.electronjs.org/), Node.js built-in `node:sqlite`, [electron-builder](https://www.electron.build/)
- **Metadata & Tagging:** [`music-metadata`](https://github.com/Borewit/music-metadata), [`node-taglib-sharp`](https://github.com/benrr101/node-taglib-sharp)
- **Playback, DSP & Lyrics:** [`@uimaxbai/am-lyrics`](https://www.npmjs.com/package/@uimaxbai/am-lyrics), [`essentia.js`](https://mtg.github.io/essentia.js/), [`signalsmith-stretch`](https://www.npmjs.com/package/signalsmith-stretch), [`onnxruntime-web`](https://onnxruntime.ai/)
- **UI & State:** [React](https://react.dev/), [React Router](https://reactrouter.com/), [Zustand](https://zustand-demo.pmnd.rs/), [TanStack Query](https://tanstack.com/query) & [TanStack Virtual](https://tanstack.com/virtual), [Tailwind CSS](https://tailwindcss.com/), [Lucide Icons](https://lucide.dev/)

---

Licensed under the GPLv3. See [LICENSE](LICENSE) for details.
