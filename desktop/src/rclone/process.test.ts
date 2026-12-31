import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { buildRcloneServeArgs, RcloneProcessManager } from './process';
import type { RcloneConfig } from './config';

function makeConfig(overrides: Partial<RcloneConfig> = {}): RcloneConfig {
  return {
    rclonePath: 'C:\\tools\\rclone.exe',
    configPath: 'C:\\Users\\test\\AppData\\Roaming\\rclone\\rclone.conf',
    remote: 'myremote:Music',
    port: 8080,
    enabled: true,
    syncOnLaunch: false,
    ...overrides,
  };
}

describe('RcloneProcessManager', () => {
  it('builds exact zero-mount serve http CLI args', () => {
    const args = buildRcloneServeArgs(makeConfig(), 8080);
    expect(args).toEqual([
      'serve',
      'http',
      'myremote:Music',
      '--config',
      'C:\\Users\\test\\AppData\\Roaming\\rclone\\rclone.conf',
      '--addr',
      '127.0.0.1:8080',
      '--dir-cache-time',
      '72h',
    ]);
  });

  it('spawns hidden child process, polls readiness, and kills by PID on stop', async () => {
    const fakeChild = Object.assign(new EventEmitter(), {
      pid: 4242,
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });

    const spawnMock = vi.fn(() => fakeChild as unknown as ChildProcess);
    const killPidMock = vi.fn();
    let pingCount = 0;
    const fetchMock = vi.fn(async () => {
      pingCount += 1;
      if (pingCount === 1) throw new Error('ECONNREFUSED');
      return new Response('<html></html>', { status: 200 });
    });

    const manager = new RcloneProcessManager({
      spawn: spawnMock as unknown as typeof import('node:child_process').spawn,
      killPid: killPidMock,
      fetch: fetchMock as unknown as typeof fetch,
      findPort: async () => 18080,
      fileExists: () => true,
    });

    const status = await manager.start(makeConfig());
    expect(status.state).toBe('running');
    expect(status.pid).toBe(4242);
    expect(status.baseUrl).toBe('http://127.0.0.1:18080');
    expect(spawnMock).toHaveBeenCalledWith(
      'C:\\tools\\rclone.exe',
      expect.arrayContaining(['serve', 'http', 'myremote:Music', '--addr', '127.0.0.1:18080', '--dir-cache-time', '72h']),
      expect.objectContaining({ windowsHide: true }),
    );

    const health = await manager.healthCheck();
    expect(health.ok).toBe(true);

    await manager.stop();
    expect(fakeChild.kill).toHaveBeenCalledWith('SIGTERM');
    expect(killPidMock).toHaveBeenCalledWith(4242);
    expect(manager.getStatus().state).toBe('stopped');
  });

  it('rejects 401 Unauthorized responses during startup and healthCheck and strips auth env vars', async () => {
    const prevUser = process.env.RCLONE_USER;
    const prevPass = process.env.RCLONE_PASS;
    process.env.RCLONE_USER = 'stale';
    process.env.RCLONE_PASS = 'secret';
    try {
      const fakeChild = Object.assign(new EventEmitter(), {
        pid: 5151,
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      const spawnMock = vi.fn(() => fakeChild as unknown as ChildProcess);
      const fetchMock = vi.fn(async () => new Response('401 Unauthorized\n', { status: 401 }));

      const manager = new RcloneProcessManager({
        spawn: spawnMock as unknown as typeof import('node:child_process').spawn,
        killPid: vi.fn(),
        fetch: fetchMock as unknown as typeof fetch,
        findPort: async () => 18081,
        fileExists: () => true,
      });

      const status = await manager.start(makeConfig());
      expect(status.state).toBe('error');
      expect(status.error).toContain('401 Unauthorized');

      const spawnOpts = (spawnMock.mock.calls[0] as unknown[])[2] as { env?: Record<string, string | undefined> };
      expect(spawnOpts.env?.RCLONE_USER).toBeUndefined();
      expect(spawnOpts.env?.RCLONE_PASS).toBeUndefined();

      const health = await manager.healthCheck();
      expect(health.ok).toBe(false);
    } finally {
      if (prevUser === undefined) delete process.env.RCLONE_USER;
      else process.env.RCLONE_USER = prevUser;
      if (prevPass === undefined) delete process.env.RCLONE_PASS;
      else process.env.RCLONE_PASS = prevPass;
    }
  });
});
