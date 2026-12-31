<div align="center">

<br/>

<img src="assets/breve-banner.png" alt="Breve Music" width="520" />

### Breve Music - Local-First Lossless Desktop Audio Player

<br/>

[![Latest release](https://img.shields.io/github/v/release/iamdonjulio/BreveMusic?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/releases)
[![License](https://img.shields.io/github/license/iamdonjulio/BreveMusic?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/blob/main/LICENSE)
[![Downloads](https://img.shields.io/github/downloads/iamdonjulio/BreveMusic/total?style=for-the-badge&labelColor=0d1117)](https://github.com/iamdonjulio/BreveMusic/releases)

<br/>

[**Features**](#features) · [**Architecture**](#architecture) · [**Development**](#development) · [**Roadmap**](#roadmap) · [**Inspiration & Credits**](#inspiration)

</div>

---

**Breve Music** is a local-first lossless desktop audio player built with Electron, React, SQLite, `rclone serve http`, and `music-metadata`. It keeps the frosted Apple Music-inspired desktop interface while streaming your personal lossless collection directly without mounts, cloud accounts, or background API polling.

## <a id="features"></a>Features

### Source & Library Indexing
- **Zero-mount `rclone` streaming** — spawns `rclone serve http` silently on launch with no WinFsp driver or mapped drive letter, full HTTP `Range` seeking on large `.flac`/`.wav`/`.aiff` files, and clean PID termination on exit.
- **Incremental `rclone lsjson` sync** — lists `Path`, `Size`, and `ModTime` in a single `rclone lsjson -R --files-only` pass (with HTTP directory crawl fallback), skipping unchanged tracks, indexing only new or modified files, and removing deleted entries from SQLite.
- **Header-only metadata extraction** — fetches initial byte ranges over HTTP and parses embedded tags and cover art via `music-metadata`, caching artwork locally under the app's user data directory.
- **Optional Sync on launch & Force Rescan** — keep **Sync on launch** off for zero background API calls, or enable it in **Settings › Sources** to quietly sync changes once `rclone` is healthy.

### Playback & Audio Engine
- **Windows Bit-Perfect output (WASAPI Exclusive)** — bypasses the OS mixer so lossless tracks reach your DAC at their native sample rate and bit depth.
- **Equal-power crossfade & Automix** — adjustable crossfade or on-device beat/key-aligned transitions.
- **Karaoke vocal reduction**, **Sleep timer**, **Stats for nerds**, and **Quality badges**.
- **Auto-resume** — restores your last track, queue, and playback position from local SQLite.

### Experience & Desktop Integration
- **Apple Music-inspired desktop UI** — frosted sidebar, artist/album/track views, artist-tinted headers, and light/dark themes.
- **Full-screen Now Playing & synced lyrics** — mesh/glassy backdrop with word-synced lyrics and per-song lyric timing offset.
- **Song Info modal** — displays real local file/source telemetry (`Source`, `Path`, `Size`, `Format`, `Sample Rate / Bit Depth`, `Bitrate`, `Duration`, `Album`, `Artist`, `Release date`, `Track ID`) plus optional cached MusicBrainz lookup when tags are missing.
- **System tray, Windows taskbar thumbnail controls, media keys, and keyboard shortcuts**.

## <a id="architecture"></a>Architecture

- `shared/` (`@bitchord/shared`) — source-agnostic track, album, artist, playback state, and `SourceProvider` interfaces.
- `desktop/` (`@bitchord/desktop`) — Electron main process, `node:sqlite` library cache (`library.sqlite`), artwork cache, `rclone` zero-mount process manager and header indexer, native WASAPI exclusive engine, and system tray.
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

- **Phase 2: Jellyfin `SourceProvider`** — direct lossless streaming and library sync alongside `rclone` using the same unified SQLite catalog and UI.

## <a id="inspiration"></a>Inspiration & Credits

- Started as a fork of [**BitChord**](https://github.com/TeamBitChord/BitChord-PC), keeping its Apple Music-inspired desktop interface, Windows bit-perfect WASAPI audio pipeline, and lyrics experience while stripping away cloud-streaming dependencies.
- Inspired by [**Symfonium**](https://symfonium.app/) for seamless cloud-to-local lossless playback — adapted into a clean, local-first desktop player powered by `rclone` and SQLite.

---

Licensed under the GPLv3. See [LICENSE](LICENSE) for details.
