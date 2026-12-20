import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTmp, tmpDir } from './helpers/env.js';

type ExecCb = (err: Error | null, stdout: string, stderr: string) => void;
const hdiutilMock = vi.fn<(args: string[], cb: ExecCb) => void>();

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (file: string, args: string[], _opts: unknown, cb: ExecCb) => {
      if (file === 'hdiutil') {
        queueMicrotask(() => hdiutilMock(args, cb));
        return { stdin: { end: vi.fn() } };
      }
      return actual.execFile(file, args, _opts as never, cb as never);
    },
  };
});

import { ArchiveError, extractDmg } from '../src/core/extract.js';

const leftoverMounts: string[] = [];

beforeEach(() => {
  hdiutilMock.mockReset();
});

afterEach(() => {
  for (const m of leftoverMounts.splice(0)) fs.rmSync(m, { recursive: true, force: true });
  cleanupTmp();
});

function mountpointOf(args: string[]): string {
  const idx = args.indexOf('-mountpoint');
  return idx >= 0 ? args[idx + 1]! : args[1]!;
}

describe('extractDmg (mocked hdiutil)', () => {
  it('mounts on the OS temp dir, copies .app bundles, detaches with -force, and removes the mount point', async () => {
    let mount = '';
    const calls: string[][] = [];
    hdiutilMock.mockImplementation((args, cb) => {
      calls.push(args);
      if (args[0] === 'attach') {
        mount = mountpointOf(args);
        fs.mkdirSync(path.join(mount, 'Demo.app', 'Contents', 'MacOS'), { recursive: true });
        fs.writeFileSync(path.join(mount, 'Demo.app', 'Contents', 'MacOS', 'demo'), '#!/bin/sh\n');
        fs.writeFileSync(path.join(mount, '._Demo.app'), 'appledouble');
        fs.writeFileSync(path.join(mount, '.DS_Store'), 'finder');
        cb(null, '', '');
      } else if (args[0] === 'detach') {
        // Simulate unmounting clearing the mounted volume's entries from the mount point.
        for (const e of fs.readdirSync(mount)) fs.rmSync(path.join(mount, e), { recursive: true, force: true });
        cb(null, '', '');
      }
    });

    const dest = path.join(tmpDir(), 'out');
    await extractDmg('/fake/demo.dmg', dest);

    expect(path.dirname(mount)).toBe(os.tmpdir());
    expect(calls.map((c) => c[0])).toEqual(['attach', 'detach']);
    expect(calls[1]).toEqual(['detach', mount, '-force']);
    expect(fs.existsSync(mount)).toBe(false);
    expect(fs.readdirSync(dest)).toEqual(['Demo.app']);
    expect(fs.readFileSync(path.join(dest, 'Demo.app', 'Contents', 'MacOS', 'demo'), 'utf8')).toBe('#!/bin/sh\n');
  });

  it('detaches with -force and cleans up the mount point when the DMG contains no .app', async () => {
    let mount = '';
    const calls: string[][] = [];
    hdiutilMock.mockImplementation((args, cb) => {
      calls.push(args);
      if (args[0] === 'attach') {
        mount = mountpointOf(args);
        fs.writeFileSync(path.join(mount, 'README.txt'), 'no app here');
        cb(null, '', '');
      } else if (args[0] === 'detach') {
        for (const e of fs.readdirSync(mount)) fs.rmSync(path.join(mount, e), { recursive: true, force: true });
        cb(null, '', '');
      }
    });

    const dest = path.join(tmpDir(), 'out');
    await expect(extractDmg('/fake/empty.dmg', dest)).rejects.toThrow(/contains no application/);
    expect(calls.map((c) => c[0])).toEqual(['attach', 'detach']);
    expect(calls[1]).toEqual(['detach', mount, '-force']);
    expect(fs.existsSync(mount)).toBe(false);
  });

  it('always runs hdiutil detach -force when copying the .app fails', async () => {
    let mount = '';
    const calls: string[][] = [];
    hdiutilMock.mockImplementation((args, cb) => {
      calls.push(args);
      if (args[0] === 'attach') {
        mount = mountpointOf(args);
        fs.mkdirSync(path.join(mount, 'Broken.app', 'Contents'), { recursive: true });
        cb(null, '', '');
      } else if (args[0] === 'detach') {
        for (const e of fs.readdirSync(mount)) fs.rmSync(path.join(mount, e), { recursive: true, force: true });
        cb(null, '', '');
      }
    });

    const cpSpy = vi.spyOn(fs, 'cpSync').mockImplementation(() => {
      throw new Error('simulated disk full during copy');
    });
    try {
      await expect(extractDmg('/fake/broken.dmg', path.join(tmpDir(), 'out'))).rejects.toThrow(/simulated disk full/);
    } finally {
      cpSpy.mockRestore();
    }

    expect(calls.map((c) => c[0])).toEqual(['attach', 'detach']);
    expect(calls[1]).toEqual(['detach', mount, '-force']);
    expect(fs.existsSync(mount)).toBe(false);
  });

  it('does not call detach when attach fails, and removes the empty mount point', async () => {
    let mount = '';
    const calls: string[][] = [];
    hdiutilMock.mockImplementation((args, cb) => {
      calls.push(args);
      mount = mountpointOf(args);
      cb(new Error('exit 1'), '', 'hdiutil: attach failed - image not recognized');
    });

    await expect(extractDmg('/fake/corrupt.dmg', path.join(tmpDir(), 'out'))).rejects.toBeInstanceOf(ArchiveError);
    expect(calls.map((c) => c[0])).toEqual(['attach']);
    expect(fs.existsSync(mount)).toBe(false);
  });

  it('never recursively deletes a still-mounted volume if detach fails', async () => {
    let mount = '';
    hdiutilMock.mockImplementation((args, cb) => {
      if (args[0] === 'attach') {
        mount = mountpointOf(args);
        leftoverMounts.push(mount);
        fs.mkdirSync(path.join(mount, 'App.app', 'Contents'), { recursive: true });
        fs.writeFileSync(path.join(mount, 'App.app', 'Contents', 'Info.plist'), 'volume-data');
        cb(null, '', '');
      } else if (args[0] === 'detach') {
        // Detach fails: volume files remain mounted under `mount`!
        cb(new Error('resource busy'), '', 'hdiutil: couldn\'t unmount - Resource busy');
      }
    });

    const dest = path.join(tmpDir(), 'out');
    await extractDmg('/fake/busy.dmg', dest);
    expect(fs.readFileSync(path.join(dest, 'App.app', 'Contents', 'Info.plist'), 'utf8')).toBe('volume-data');
    // Because cleanup uses non-recursive rmdirSync, the still-mounted volume contents are untouched.
    expect(fs.readFileSync(path.join(mount, 'App.app', 'Contents', 'Info.plist'), 'utf8')).toBe('volume-data');
  });
});
