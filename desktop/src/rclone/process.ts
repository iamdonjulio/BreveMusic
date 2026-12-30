import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import type { SourceHealth } from '@bitchord/shared/sources';
import { detectDefaultRclonePath, type RcloneConfig } from './config';

export interface RcloneStatus {
  state: 'stopped' | 'starting' | 'running' | 'error';
  pid: number | null;
  port: number | null;
  baseUrl: string | null;
  error: string | null;
}

export interface RcloneProcessDeps {
  spawn?: typeof spawn;
  killPid?: (pid: number) => void;
  fetch?: typeof fetch;
  findPort?: (preferred: number) => Promise<number>;
  detectBinary?: () => string;
  fileExists?: (path: string) => boolean;
}

export async function isPortFree(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.once('listening', () => {
      server.close(() => resolve(true));
    });
    server.listen(port, host);
  });
}

export async function findAvailableLocalPort(preferred = 8080): Promise<number> {
  if (preferred > 0 && preferred <= 65535 && (await isPortFree(preferred))) {
    return preferred;
  }
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.once('listening', () => {
      const addr = server.address();
      const chosen = addr && typeof addr === 'object' ? addr.port : preferred;
      server.close(() => resolve(chosen));
    });
    server.listen(0, '127.0.0.1');
  });
}

function defaultKillPid(pid: number): void {
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
      return;
    } catch {
      // Fall through to process.kill.
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Already exited.
  }
}

export function buildRcloneServeArgs(config: RcloneConfig, port: number): string[] {
  const args = ['serve', 'http', config.remote];
  if (config.configPath) {
    args.push('--config', config.configPath);
  }
  args.push('--addr', `127.0.0.1:${port}`, '--dir-cache-time', '72h');
  return args;
}

const POLL_INTERVAL_MS = 150;
const STARTUP_TIMEOUT_MS = 10_000;

export class RcloneProcessManager {
  private child: ChildProcess | null = null;
  private status: RcloneStatus = {
    state: 'stopped',
    pid: null,
    port: null,
    baseUrl: null,
    error: null,
  };
  private readonly listeners = new Set<(status: RcloneStatus) => void>();
  private readonly deps: Required<RcloneProcessDeps>;
  private stopping = false;

  constructor(deps: RcloneProcessDeps = {}) {
    this.deps = {
      spawn: deps.spawn ?? spawn,
      killPid: deps.killPid ?? defaultKillPid,
      fetch: deps.fetch ?? fetch,
      findPort: deps.findPort ?? findAvailableLocalPort,
      detectBinary: deps.detectBinary ?? detectDefaultRclonePath,
      fileExists: deps.fileExists ?? existsSync,
    };
  }

  getStatus(): RcloneStatus {
    return { ...this.status };
  }

  onStatusChange(listener: (status: RcloneStatus) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(next: RcloneStatus): void {
    this.status = next;
    for (const listener of this.listeners) {
      listener(this.getStatus());
    }
  }

  async start(config: RcloneConfig): Promise<RcloneStatus> {
    await this.stop();

    const binary = config.rclonePath || this.deps.detectBinary() || (process.platform === 'win32' ? 'rclone.exe' : 'rclone');
    if (config.rclonePath && !this.deps.fileExists(config.rclonePath)) {
      const errStatus: RcloneStatus = {
        state: 'error',
        pid: null,
        port: null,
        baseUrl: null,
        error: `rclone binary not found at ${config.rclonePath}`,
      };
      this.emit(errStatus);
      return errStatus;
    }

    if (!config.remote.trim()) {
      const errStatus: RcloneStatus = {
        state: 'error',
        pid: null,
        port: null,
        baseUrl: null,
        error: 'Remote path is required (for example, myremote:Music).',
      };
      this.emit(errStatus);
      return errStatus;
    }

    const port = await this.deps.findPort(config.port);
    const baseUrl = `http://127.0.0.1:${port}`;
    const args = buildRcloneServeArgs(config, port);

    this.stopping = false;
    this.emit({
      state: 'starting',
      pid: null,
      port,
      baseUrl,
      error: null,
    });

    let stderrTail = '';
    const child = this.deps.spawn(binary, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderrTail = `${stderrTail}${chunk.toString()}`.slice(-1000);
    });

    let earlyExit: string | null = null;
    child.once('error', (err: Error) => {
      earlyExit = err.message;
      if (this.child === child) this.child = null;
      if (!this.stopping) {
        this.emit({
          state: 'error',
          pid: null,
          port: null,
          baseUrl: null,
          error: `Failed to start rclone: ${err.message}`,
        });
      }
    });

    child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.child === child) this.child = null;
      if (this.stopping) return;
      const detail = stderrTail.trim() || `exited with code ${code ?? signal ?? 'unknown'}`;
      earlyExit = detail;
      this.emit({
        state: 'error',
        pid: null,
        port: null,
        baseUrl: null,
        error: detail,
      });
    });

    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (this.stopping) return this.getStatus();
      if (earlyExit !== null) return this.getStatus();
      try {
        const response = await this.deps.fetch(`${baseUrl}/`, {
          method: 'GET',
          signal: AbortSignal.timeout(800),
        });
        if (response.status < 500) {
          const running: RcloneStatus = {
            state: 'running',
            pid: child.pid ?? null,
            port,
            baseUrl,
            error: null,
          };
          this.emit(running);
          return running;
        }
      } catch {
        // Still starting up; retry until deadline.
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    await this.stop();
    const timeoutStatus: RcloneStatus = {
      state: 'error',
      pid: null,
      port: null,
      baseUrl: null,
      error: stderrTail.trim() || `Timed out waiting for rclone HTTP server on ${baseUrl}`,
    };
    this.emit(timeoutStatus);
    return timeoutStatus;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    if (child) {
      const pid = child.pid;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore if already dead.
      }
      if (typeof pid === 'number' && pid > 0) {
        this.deps.killPid(pid);
      }
    }
    this.emit({
      state: 'stopped',
      pid: null,
      port: null,
      baseUrl: null,
      error: null,
    });
  }

  async healthCheck(): Promise<SourceHealth> {
    if (this.status.state !== 'running' || !this.status.baseUrl) {
      return {
        ok: false,
        message: this.status.error || `rclone is ${this.status.state}`,
      };
    }
    try {
      const response = await this.deps.fetch(`${this.status.baseUrl}/`, {
        method: 'HEAD',
        signal: AbortSignal.timeout(1500),
      });
      if (response.status < 500) return { ok: true };
      return { ok: false, message: `rclone HTTP responded with status ${response.status}` };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
}
