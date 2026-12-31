// Adapted from AutoMix's src/lib/library/db.ts (https://github.com/heydavidf/automix),
// Copyright (C) 2026 David Finnegan. AGPL-3.0-only: see ./LICENSE and ./NOTICE.md.
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { queryClient } from '@/lib/queryClient';
import { desktop } from '@/desktop';
import type { TrackAnalysis } from './analysis/types';

interface AutomixDB extends DBSchema {
  /** Keyed by YouTube video id (TrackAnalysis.fileKey). */
  tracks: { key: string; value: TrackAnalysis };
}

let dbPromise: Promise<IDBPDatabase<AutomixDB>> | null = null;

function getDb(): Promise<IDBPDatabase<AutomixDB>> {
  dbPromise ??= openDB<AutomixDB>('bitchord-automix', 1, {
    upgrade(db) {
      db.createObjectStore('tracks');
    },
  });
  return dbPromise;
}

export async function getAnalysis(videoId: string): Promise<TrackAnalysis | undefined> {
  const existing = await (await getDb()).get('tracks', videoId);
  if (existing?.bpm) {
    void desktop?.library?.saveAudioFeatures?.(existing.fileKey, existing.bpm, existing.gridConfidence ?? null);
  }
  return existing;
}

export async function putAnalysis(analysis: TrackAnalysis): Promise<void> {
  await (await getDb()).put('tracks', analysis, analysis.fileKey);
  void desktop?.library?.saveAudioFeatures?.(analysis.fileKey, analysis.bpm ?? null, analysis.gridConfidence ?? null);
  void queryClient.invalidateQueries({ queryKey: ['audio-features', analysis.fileKey] });
  if (analysis.bpm && analysis.bpm > 0) {
    const roundedBpm = Math.round(analysis.bpm * 10) / 10;
    console.info(`[bpm] track=${analysis.fileKey} bpm=${roundedBpm} source=essentia`);
    void desktop?.logs?.write?.('INFO', 'bpm', `[bpm] track=${analysis.fileKey} bpm=${roundedBpm} source=essentia`);
  }
}
