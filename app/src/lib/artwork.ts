/**
 * The square sizes YouTube Music's own pages request. googleusercontent
 * resizes on demand, and answers bursts of uncached sizes with 429 (measured:
 * 68 of 73 artwork requests on Home refused when each asked for its exact
 * displayed size). Snapping to these keeps requests on cached variants.
 */
const SQUARE_SIZES = [60, 120, 226, 544, 1200];
const LOCAL_THUMB_SIZES = [120, 240, 400, 800];
export const HIGHEST_SQUARE_SIZE = SQUARE_SIZES[SQUARE_SIZES.length - 1]!;

const RESIZABLE = /googleusercontent\.com|ggpht\.com/;
const LOCAL_ARTWORK = /^bitchord-artwork:\/\//i;

/**
 * Asks YouTube's image CDN or the local `bitchord-artwork://` protocol for a
 * size close to what's displayed so full 2000×2000 covers aren't decoded for
 * small grid tiles and track rows.
 */
export function sizedArtwork(url: string, cssPx: number, aspect = 1): string {
  if (LOCAL_ARTWORK.test(url)) {
    const dpr = Math.min(typeof window === 'undefined' ? 2 : window.devicePixelRatio || 1, 2);
    const needed = cssPx * dpr;
    const size = LOCAL_THUMB_SIZES.find((s) => s >= needed);
    if (!size) return url;
    const sep = url.includes('?') ? '&' : '?';
    return `${url.split('?')[0]}${sep}w=${size}`;
  }
  if (!RESIZABLE.test(url) || Math.abs(aspect - 1) > 0.01) return url;
  const dpr = Math.min(typeof window === 'undefined' ? 2 : window.devicePixelRatio || 1, 3);
  const needed = cssPx * dpr;
  const size = SQUARE_SIZES.find((s) => s >= needed) ?? HIGHEST_SQUARE_SIZE;
  return artworkAtPixels(url, size);
}

/** Always requests the highest cached variant for primary album/player artwork. */
export function highestArtwork(url: string): string {
  return artworkAtPixels(url, HIGHEST_SQUARE_SIZE);
}

/** A square artwork at an exact pixel size (Media Session, canvases). */
export function artworkAtPixels(url: string, px: number): string {
  if (!RESIZABLE.test(url)) return url;
  return `${url.replace(/=[^/=]*$/, '')}=w${px}-h${px}-l90-rj`;
}
