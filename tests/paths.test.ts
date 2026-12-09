import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertRelativeSafe, detectRoot, ensureRoot, isInside, PathSecurityError, resolveInside, rootPaths } from '../src/core/paths.js';
import { cleanupTmp, tmpDir } from './helpers/env.js';

afterEach(cleanupTmp);

describe('assertRelativeSafe — portable relative-path enforcement', () => {
  it('normalizes safe relative paths', () => {
    expect(assertRelativeSafe('bin\\tool.exe')).toBe('bin/tool.exe');
    expect(assertRelativeSafe('./a//b/./c.txt')).toBe('a/b/c.txt');
    expect(assertRelativeSafe('**/rg.exe')).toBe('**/rg.exe');
  });

  it.each([
    ['../evil', 'traversal'],
    ['a/../../evil', 'traversal'],
    ['..\\evil', 'traversal'],
    ['/etc/passwd', 'absolute'],
    ['\\\\server\\share\\x', 'unc'],
    ['C:\\Windows\\x', 'drive'],
    ['c:foo', 'drive-relative'],
    ['file.txt:stream', 'ads'],
    ['nul', 'reserved'],
    ['dir/COM1.txt', 'reserved'],
    ['trailing.', 'trailing dot'],
    ['bad\0name', 'nul byte'],
    ['', 'empty'],
    ['.', 'nothing'],
  ])('rejects %j (%s)', (input) => {
    expect(() => assertRelativeSafe(input)).toThrow(PathSecurityError);
  });

  it('rejects non-strings', () => {
    expect(() => assertRelativeSafe(42)).toThrow(PathSecurityError);
  });
});

describe('resolveInside / isInside', () => {
  const base = path.resolve('/tmp/vk-base');
  it('resolves within the base', () => {
    expect(resolveInside(base, 'a/b.txt')).toBe(path.join(base, 'a', 'b.txt'));
  });
  it('refuses to escape', () => {
    expect(() => resolveInside(base, '../x')).toThrow(PathSecurityError);
    expect(() => resolveInside(base, 'a/../../x')).toThrow(PathSecurityError);
  });
  it('isInside handles siblings with shared prefixes', () => {
    expect(isInside(base, path.join(base, 'x'))).toBe(true);
    expect(isInside(base, `${base}-evil`)).toBe(false);
    expect(isInside(base, path.dirname(base))).toBe(false);
  });
});

describe('root detection and layout', () => {
  it('prefers --root, then VIBEKEY_ROOT, then the program folder', () => {
    expect(detectRoot({ root: '/a/b', env: { VIBEKEY_ROOT: '/c/d' } })).toBe(path.resolve('/a/b'));
    expect(detectRoot({ env: { VIBEKEY_ROOT: '/c/d' } })).toBe(path.resolve('/c/d'));
    const program = detectRoot({ env: {} });
    expect(fs.existsSync(path.join(program, 'package.json'))).toBe(true);
  });

  it('creates the portable skeleton and seeds bundled catalogs', () => {
    const root = tmpDir();
    const p = ensureRoot(root);
    for (const d of [p.apps, p.data, p.catalog, p.state]) expect(fs.statSync(d).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(p.catalog, 'starter.json'))).toBe(true);
    expect(fs.existsSync(path.join(p.catalog, 'examples-ben-vibe.json'))).toBe(true);
  });

  it('keeps every managed path under the root', () => {
    const root = path.resolve('/tmp/vk-root');
    const p = rootPaths(root);
    for (const v of Object.values(p)) expect(isInside(root, v)).toBe(true);
  });
});
