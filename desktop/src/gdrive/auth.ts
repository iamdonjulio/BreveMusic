import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { safeStorage, shell } from 'electron';
import type { LibraryDatabase } from '../library/db';
import { logInfo, logWarn } from '../logging/logger';

const GDRIVE_AUTH_KEY = 'gdrive_auth_v1';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const DRIVE_READONLY_SCOPES = [
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/userinfo.email',
].join(' ');

interface StoredGdriveAuth {
  clientId: string;
  clientSecret?: string;
  encryptedRefreshToken?: string;
  plainRefreshToken?: string;
  email?: string;
}

export interface GdriveAuthStatus {
  connected: boolean;
  clientId: string;
  hasClientSecret: boolean;
  email: string | null;
  encryptionAvailable: boolean;
}

let cachedAccessToken: { token: string; expiresAt: number } | null = null;

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function isSafeStorageReady(): Promise<boolean> {
  try {
    if (typeof safeStorage?.isAsyncEncryptionAvailable === 'function') {
      return await safeStorage.isAsyncEncryptionAvailable();
    }
    if (typeof safeStorage?.isEncryptionAvailable === 'function') {
      return safeStorage.isEncryptionAvailable();
    }
    return false;
  } catch {
    return false;
  }
}

function loadStored(db: LibraryDatabase): StoredGdriveAuth {
  const raw = db.getSetting<StoredGdriveAuth>(GDRIVE_AUTH_KEY);
  return raw && typeof raw === 'object' ? raw : { clientId: '' };
}

function saveStored(db: LibraryDatabase, next: StoredGdriveAuth): void {
  db.setSetting(GDRIVE_AUTH_KEY, next);
}

async function readRefreshToken(stored: StoredGdriveAuth): Promise<string | null> {
  if (stored.encryptedRefreshToken && (await isSafeStorageReady())) {
    try {
      const buf = Buffer.from(stored.encryptedRefreshToken, 'base64');
      if (typeof safeStorage?.decryptStringAsync === 'function') {
        const res = await safeStorage.decryptStringAsync(buf);
        return res.result;
      }
      return safeStorage.decryptString(buf);
    } catch (err) {
      logWarn('gdrive-auth', `Failed to decrypt saved Google Drive token: ${String(err)}`);
    }
  }
  return stored.plainRefreshToken || null;
}

async function writeRefreshToken(stored: StoredGdriveAuth, refreshToken: string): Promise<StoredGdriveAuth> {
  if (await isSafeStorageReady()) {
    const encryptedBuf =
      typeof safeStorage?.encryptStringAsync === 'function'
        ? await safeStorage.encryptStringAsync(refreshToken)
        : safeStorage.encryptString(refreshToken);
    return { ...stored, encryptedRefreshToken: encryptedBuf.toString('base64'), plainRefreshToken: undefined };
  }
  return { ...stored, encryptedRefreshToken: undefined, plainRefreshToken: refreshToken };
}

export async function getGdriveAuthStatus(db: LibraryDatabase): Promise<GdriveAuthStatus> {
  const stored = loadStored(db);
  const refresh = await readRefreshToken(stored);
  return {
    connected: Boolean(stored.clientId && refresh),
    clientId: stored.clientId || '',
    hasClientSecret: Boolean(stored.clientSecret),
    email: stored.email ?? null,
    encryptionAvailable: await isSafeStorageReady(),
  };
}

export async function saveGdriveClientCredentials(
  db: LibraryDatabase,
  clientId: string,
  clientSecret?: string,
): Promise<GdriveAuthStatus> {
  const stored = loadStored(db);
  const next: StoredGdriveAuth = {
    ...stored,
    clientId: clientId.trim(),
    clientSecret: clientSecret !== undefined ? clientSecret.trim() || undefined : stored.clientSecret,
  };
  saveStored(db, next);
  return getGdriveAuthStatus(db);
}

export async function disconnectGoogleDrive(db: LibraryDatabase): Promise<GdriveAuthStatus> {
  const stored = loadStored(db);
  cachedAccessToken = null;
  saveStored(db, {
    clientId: stored.clientId,
    clientSecret: stored.clientSecret,
  });
  return getGdriveAuthStatus(db);
}

export async function getGoogleDriveAccessToken(
  db: LibraryDatabase,
  forceRefresh = false,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  if (!forceRefresh && cachedAccessToken && Date.now() < cachedAccessToken.expiresAt - 60_000) {
    return cachedAccessToken.token;
  }

  const stored = loadStored(db);
  const refreshToken = await readRefreshToken(stored);
  if (!stored.clientId || !refreshToken) {
    throw new Error('Google Drive is not connected');
  }

  const body = new URLSearchParams({
    client_id: stored.clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });
  const trimmedSecret = stored.clientSecret?.trim();
  if (trimmedSecret) {
    body.set('client_secret', trimmedSecret);
  }

  const res = await fetchFn(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Google sign-in expired (${res.status}). Please sign in again. ${errText}`.trim());
  }
  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google did not return an access token');
  }

  cachedAccessToken = {
    token: data.access_token,
    expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
  };
  return data.access_token;
}

export async function startGoogleDriveAuth(
  db: LibraryDatabase,
  clientId: string,
  clientSecret?: string,
): Promise<GdriveAuthStatus> {
  const cleanId = clientId.trim();
  if (!cleanId) {
    throw new Error('Please enter your Google Client ID first.');
  }
  await saveGdriveClientCredentials(db, cleanId, clientSecret);

  const codeVerifier = base64Url(randomBytes(32));
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest());
  const state = base64Url(randomBytes(16));

  let resolveCallback: (payload: { code: string; res: import('node:http').ServerResponse }) => void;
  let rejectCallback: (err: Error) => void;
  const callbackPromise = new Promise<{ code: string; res: import('node:http').ServerResponse }>((res, rej) => {
    resolveCallback = res;
    rejectCallback = rej;
  });

  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/callback') {
      res.writeHead(404).end('Not found');
      return;
    }
    const errParam = reqUrl.searchParams.get('error');
    const code = reqUrl.searchParams.get('code');
    const gotState = reqUrl.searchParams.get('state');
    if (errParam) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body style="font-family:sans-serif;padding:32px;background:#111;color:#fff"><h2>Sign-in cancelled</h2><p>You can close this tab and return to Breve Music.</p></body></html>');
      rejectCallback(new Error(`Google sign-in was cancelled (${errParam})`));
      return;
    }
    if (!code || gotState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><body style="font-family:sans-serif;padding:32px;background:#111;color:#fff"><h2>Sign-in failed</h2><p>Invalid response from Google. Please try again in Breve Music.</p></body></html>');
      rejectCallback(new Error('Invalid sign-in response from Google'));
      return;
    }
    resolveCallback({ code, res });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const redirectUri = `http://127.0.0.1:${port}/callback`;

  const timeout = setTimeout(() => {
    rejectCallback(new Error('Timed out waiting for Google sign-in'));
  }, 120_000);

  let callbackRes: import('node:http').ServerResponse | null = null;
  try {
    const authUrl = new URL(GOOGLE_AUTH_URL);
    authUrl.searchParams.set('client_id', cleanId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('scope', DRIVE_READONLY_SCOPES);
    authUrl.searchParams.set('access_type', 'offline');
    authUrl.searchParams.set('prompt', 'consent');
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', state);

    logInfo('gdrive-auth', `Opening Google sign-in in browser (redirect ${redirectUri})`);
    await shell.openExternal(authUrl.toString());
    const callback = await callbackPromise;
    callbackRes = callback.res;
    const code = callback.code;

    logInfo('gdrive-auth', 'Received authorization code; exchanging for tokens');
    const stored = loadStored(db);
    const tokenBody = new URLSearchParams({
      client_id: cleanId,
      code,
      code_verifier: codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    });
    const trimmedSecret = stored.clientSecret?.trim();
    if (trimmedSecret) {
      tokenBody.set('client_secret', trimmedSecret);
    }

    const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: tokenBody.toString(),
      signal: AbortSignal.timeout(12_000),
    });
    if (!tokenRes.ok) {
      const detail = await tokenRes.text().catch(() => '');
      logWarn('gdrive-auth', `Token exchange failed (${tokenRes.status}): ${detail}`);
      throw new Error(`Could not finish Google sign-in (${tokenRes.status}). ${detail}`.trim());
    }
    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!tokenData.access_token || !tokenData.refresh_token) {
      logWarn(
        'gdrive-auth',
        `Token response missing fields (access=${Boolean(tokenData.access_token)}, refresh=${Boolean(tokenData.refresh_token)})`,
      );
      throw new Error('Google did not grant offline access. Please try signing in again.');
    }

    cachedAccessToken = {
      token: tokenData.access_token,
      expiresAt: Date.now() + (tokenData.expires_in ?? 3600) * 1000,
    };

    let email: string | undefined;
    try {
      const userRes = await fetch(GOOGLE_USERINFO_URL, {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
        signal: AbortSignal.timeout(8_000),
      });
      if (userRes.ok) {
        const user = (await userRes.json()) as { email?: string };
        if (user.email) email = user.email;
      } else {
        logWarn('gdrive-auth', `Google userinfo returned HTTP ${userRes.status}`);
      }
    } catch (err) {
      logWarn('gdrive-auth', `Google userinfo lookup failed: ${String(err)}`);
    }

    let updated: StoredGdriveAuth;
    try {
      updated = await writeRefreshToken({ ...stored, clientId: cleanId, email }, tokenData.refresh_token);
      saveStored(db, updated);
    } catch (err) {
      logWarn('gdrive-auth', `Failed to encrypt/save refresh token: ${String(err)}`);
      throw new Error(`Failed to save Google sign-in securely: ${err instanceof Error ? err.message : String(err)}`);
    }

    const finalStatus = await getGdriveAuthStatus(db);
    if (!finalStatus.connected) {
      throw new Error('Google sign-in could not be verified after saving credentials.');
    }

    if (!callbackRes.writableEnded) {
      callbackRes.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      callbackRes.end(
        '<html><body style="font-family:sans-serif;padding:32px;background:#111;color:#fff"><h2>Connected to Breve Music</h2><p>You can close this browser tab and return to Breve Music.</p></body></html>',
      );
    }
    logInfo('gdrive-auth', `Connected Google Drive${email ? ` (${email})` : ''}`);
    return finalStatus;
  } catch (err) {
    if (callbackRes && !callbackRes.writableEnded) {
      const msg = err instanceof Error ? err.message : String(err);
      callbackRes.writeHead(500, { 'Content-Type': 'text/html; charset=utf-8' });
      callbackRes.end(
        `<html><body style="font-family:sans-serif;padding:32px;background:#111;color:#fff"><h2>Sign-in failed</h2><p>${msg.replace(/[<>&]/g, '')}</p><p>Return to Breve Music to see the error and try again.</p></body></html>`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timeout);
    server.close();
  }
}
