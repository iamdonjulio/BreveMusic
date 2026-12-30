const DIRECT_TIMEOUT_MS = 6000;
const PATIENT_TIMEOUT_MS = 15_000;

export const LYRIC_EXTENSION_ORIGINS: string[] = [];

export const ungrantedOrigins = new Set<string>();
export function onUngrantedChange(_listener: () => void): () => void {
  return () => {};
}

export function onGranted(_listener: () => void): () => void {
  return () => {};
}

export async function recheckGrants(): Promise<void> {}

export interface GetOptions {
  route?: 'direct' | 'extension';
  headers?: Record<string, string>;
  /** Longer deadline for slower upstream lookups. */
  patient?: boolean;
}

export async function lyricsGet(url: string, { headers, patient }: GetOptions = {}): Promise<string | null> {
  try {
    const response = await fetch(url, {
      headers: { Accept: 'application/json, text/plain, */*', ...headers },
      signal: AbortSignal.timeout(patient ? PATIENT_TIMEOUT_MS : DIRECT_TIMEOUT_MS),
      referrerPolicy: 'no-referrer',
    });
    return response.ok ? await response.text() : null;
  } catch {
    return null;
  }
}

/** A URL with query parameters, skipping empty ones. */
export function urlWith(base: string, params: Record<string, string | number | null | undefined>): string {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  return url.toString();
}
