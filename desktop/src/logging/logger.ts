import { app, shell } from 'electron';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const MAX_LOG_BYTES = 2 * 1024 * 1024; // 2 MB cap
const KEEP_LOG_BYTES = 1024 * 1024; // Keep last ~1 MB on rotation

let cachedLogPath: string | null = null;
let initialized = false;
let lastErrorMessage: string | null = null;

export function getLogFilePath(): string {
  if (cachedLogPath) return cachedLogPath;
  let base: string;
  try {
    base = app.getPath('userData');
  } catch {
    base = process.cwd();
  }
  cachedLogPath = join(base, 'logs', 'breve-music.log');
  return cachedLogPath;
}

export function initDiagnosticLog(customPath?: string): string {
  if (customPath) cachedLogPath = customPath;
  const logPath = getLogFilePath();
  mkdirSync(dirname(logPath), { recursive: true });
  if (!initialized) {
    initialized = true;
    rotateIfNeeded(logPath);
  }
  return logPath;
}

function rotateIfNeeded(logPath: string): void {
  try {
    if (!existsSync(logPath)) return;
    const size = statSync(logPath).size;
    if (size <= MAX_LOG_BYTES) return;
    const buf = readFileSync(logPath);
    const slice = buf.subarray(Math.max(0, buf.byteLength - KEEP_LOG_BYTES));
    const firstNewline = slice.indexOf(0x0a);
    const trimmed = firstNewline >= 0 ? slice.subarray(firstNewline + 1) : slice;
    writeFileSync(logPath, Buffer.concat([Buffer.from('--- log rotated ---\n'), trimmed]));
  } catch {
    // Ignore rotation errors so logging never crashes the app.
  }
}

function writeLine(level: 'INFO' | 'WARN' | 'ERROR', scope: string, message: string): void {
  if (level === 'ERROR') {
    lastErrorMessage = `[${scope}] ${message}`;
  }
  try {
    const logPath = initDiagnosticLog();
    rotateIfNeeded(logPath);
    const line = `${new Date().toISOString()} [${level}] [${scope}] ${message}\n`;
    appendFileSync(logPath, line, 'utf8');
  } catch {
    // Never throw from logger.
  }
}

export function logInfo(scope: string, message: string): void {
  writeLine('INFO', scope, message);
}

export function logWarn(scope: string, message: string): void {
  writeLine('WARN', scope, message);
}

export function logError(scope: string, message: string): void {
  writeLine('ERROR', scope, message);
}

export function getLastDiagnosticError(): string | null {
  return lastErrorMessage;
}

export function clearDiagnosticLog(): boolean {
  try {
    const logPath = initDiagnosticLog();
    writeFileSync(logPath, '', 'utf8');
    lastErrorMessage = null;
    return true;
  } catch {
    return false;
  }
}

export async function openDiagnosticLog(): Promise<boolean> {
  const logPath = initDiagnosticLog();
  if (!existsSync(logPath)) {
    writeFileSync(logPath, '', 'utf8');
  }
  const err = await shell.openPath(logPath);
  return !err;
}
