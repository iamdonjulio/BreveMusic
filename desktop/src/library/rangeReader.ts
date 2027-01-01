export function parseTotalSizeFromHeaders(headers: Headers): number | undefined {
  const contentRange = headers.get('content-range');
  if (contentRange) {
    const match = /\/(\d+)\s*$/i.exec(contentRange);
    if (match) {
      const total = Number.parseInt(match[1]!, 10);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const contentLength = headers.get('content-length');
  if (contentLength) {
    const len = Number.parseInt(contentLength, 10);
    if (Number.isFinite(len) && len > 0) return len;
  }
  return undefined;
}

export async function fetchRangeChunk(
  url: string,
  endByte: number,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
  startByte = 0,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 15_000,
): Promise<{ bytes: Uint8Array; totalSize?: number; lastModified: number }> {
  const retryDelays = [400, 1000, 2500];
  let attempt = 0;
  while (true) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchFn(url, {
      headers: {
        ...extraHeaders,
        Range: `bytes=${startByte}-${endByte}`,
      },
      signal: combinedSignal,
    });
    if ((response.status === 429 || response.status === 503) && attempt < retryDelays.length) {
      const delay = retryDelays[attempt]!;
      attempt += 1;
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    if (!response.ok && response.status !== 206) {
      throw new Error(`Range request failed (${response.status}) for ${url}`);
    }
    const buf = new Uint8Array(await response.arrayBuffer());
    const lastModHeader = response.headers.get('last-modified');
    const parsedMod = lastModHeader ? Date.parse(lastModHeader) : NaN;
    return {
      bytes: buf,
      totalSize: parseTotalSizeFromHeaders(response.headers),
      lastModified: Number.isFinite(parsedMod) && parsedMod > 0 ? parsedMod : Date.now(),
    };
  }
}
