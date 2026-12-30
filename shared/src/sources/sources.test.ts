import { describe, expect, it } from 'vitest';
import { jellyfinSourceStub } from './jellyfinStub';

describe('SourceProvider contract', () => {
  it('provides a clean phase-2 Jellyfin stub', async () => {
    expect(jellyfinSourceStub.id).toBe('jellyfin');
    expect(jellyfinSourceStub.name).toBe('Jellyfin');

    const health = await jellyfinSourceStub.healthCheck();
    expect(health.ok).toBe(false);

    const { tracks, result } = await jellyfinSourceStub.scan();
    expect(tracks).toEqual([]);
    expect(result.source).toBe('jellyfin');
    expect(result.indexedCount).toBe(0);
  });
});
