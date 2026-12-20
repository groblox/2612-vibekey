// `npm run package` — build the product for the system this runs on: release/VibeKey-Windows.zip (VibeKey.exe) or
// release/VibeKey-Mac.zip (VibeKey.app, for both Apple and Intel processors). Nothing to install: Node.js, the
// page and the catalogs are inside the program.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const NODE = 'v26.15.0';
/** SHA-256 from https://nodejs.org/dist/<version>/SHASUMS256.txt; update them together with the version. */
const ARCHIVES = {
  'win-x64.zip': '879421a4c4fc4c77a55c8e12ac1e1dadb3c4d4a52292d89d86a853468ba97f53',
  'darwin-arm64.tar.gz': '6de622de10ad1bd66a25d6d5d9cef09aafc9b9985a79e83dfa0d52f0c93be406',
  'darwin-x64.tar.gz': '4cb7bb2d4757f21159359588d340a77df31c6055af4948e0891de910474f7f06',
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.chdir(path.join(import.meta.dirname, '..'));
const { version } = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'));
const windows = process.platform === 'win32';
const work = path.resolve(import.meta.dirname, '..', 'release', 'work');
const run = (file, args) => execFileSync(file, args, { stdio: ['ignore', 'ignore', 'inherit'] });

/** Windows' own tar also opens and makes zips; the one that comes with Git does not. */
const tar = windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

async function nodeFor(build) {
  const name = `node-${NODE}-${build}`;
  const archive = path.resolve('release', name);
  if (!fs.existsSync(archive)) {
    console.log(`Downloading ${name}`);
    const res = await fetch(`https://nodejs.org/dist/${NODE}/${name}`);
    if (!res.ok) throw new Error(`${name}: ${res.status}`);
    fs.writeFileSync(archive, Buffer.from(await res.arrayBuffer()));
  }
  const got = createHash('sha256').update(fs.readFileSync(archive)).digest('hex');
  if (got !== ARCHIVES[build]) {
    fs.rmSync(archive);
    throw new Error(`${name} is not the file nodejs.org published (SHA-256 ${got})`);
  }
  const dir = path.join(work, build);
  fs.mkdirSync(dir);
  run(tar, ['-xf', archive, '-C', dir]);
  return path.join(dir, name.replace(/\.(zip|tar\.gz)$/, ''));
}

/** Collect files from `dirs` under `baseDir`, skipping user catalogs and macOS Finder/AppleDouble clutter. */
export function collectAssetFiles(dirs = ['ui', 'Catalog'], baseDir = '.') {
  const out = {};
  for (const dir of dirs) {
    const root = path.join(baseDir, dir);
    for (const e of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
      const file = path.join(e.parentPath, e.name);
      const key = path.relative(baseDir, file).replaceAll('\\', '/');
      if (e.isFile() && !key.startsWith('Catalog/user/') && e.name !== '.DS_Store' && !e.name.startsWith('._')) out[key] = path.resolve(file);
    }
  }
  return out;
}

/** Everything the program needs besides its code, by the path it is unpacked to. */
function assets(nodeDir) {
  const licenses = [['Node.js', path.join(nodeDir, 'LICENSE')], ...['yauzl', 'pend'].map((n) => [n, `node_modules/${n}/LICENSE`])];
  const text = path.join(work, 'licenses.txt');
  fs.writeFileSync(text, licenses.map(([n, f]) => `${n}\n${'='.repeat(n.length)}\n\n${fs.readFileSync(f, 'utf8').trim()}\n`).join('\n\n'));
  fs.appendFileSync(text, `\n\n${fs.readFileSync('ui/vendor/LICENSES.txt', 'utf8')}`);
  return { 'ui/licenses.txt': text, ...collectAssetFiles() };
}

/** Put the code and files into a copy of Node. `host` is the Node that does it, which must be the same version. */
function makeProgram(host, executable, files, output) {
  const config = path.join(work, `${path.basename(output)}.json`);
  fs.writeFileSync(config, JSON.stringify({ main: path.join(work, 'vibekey.cjs'), mainFormat: 'commonjs', executable, output, disableExperimentalSEAWarning: true, assets: files }));
  run(host, ['--build-sea', config]);
}

async function makeWindows() {
  const { NtExecutable, NtExecutableResource, Data, Resource } = await import('resedit');
  const dir = await nodeFor('win-x64.zip');
  const node = path.join(dir, 'node.exe');
  // Node's signature ends with the first change to the file, so it is dropped rather than left broken.
  const exe = NtExecutable.from(fs.readFileSync(node), { ignoreCert: true });
  exe.newHeader.optionalHeader.subsystem = 2; // a window program: no black console behind it
  const res = NtExecutableResource.from(exe);
  Resource.IconGroupEntry.replaceIconsForResource(res.entries, 1, 1033, Data.IconFile.from(fs.readFileSync('assets/icon.ico')).icons.map((i) => i.data));
  for (const old of Resource.VersionInfo.fromEntries(res.entries)) res.removeResourceEntry(16, old.lang);
  const info = Resource.VersionInfo.createEmpty();
  info.lang = 1033;
  const parts = version.split('.').map(Number);
  info.setFileVersion(...parts, 0);
  info.setProductVersion(...parts, 0);
  info.setStringValues({ lang: 1033, codepage: 1200 }, { FileDescription: 'VibeKey', ProductName: 'VibeKey', OriginalFilename: 'VibeKey.exe', FileVersion: version, ProductVersion: version });
  info.outputToResourceEntries(res.entries);
  res.outputResource(exe);
  const shell = path.join(work, 'shell.exe');
  fs.writeFileSync(shell, Buffer.from(exe.generate()));
  const out = path.join(work, 'VibeKey.exe');
  makeProgram(node, shell, assets(dir), out);
  const zip = path.resolve('release', 'VibeKey-Windows.zip');
  fs.rmSync(zip, { force: true });
  run(tar, ['-a', '-cf', zip, '-C', work, 'VibeKey.exe']);
  return [out, zip];
}

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>VibeKey</string>
  <key>CFBundleIdentifier</key><string>io.github.groblox.vibekey</string>
  <key>CFBundleName</key><string>VibeKey</string>
  <key>CFBundleIconFile</key><string>icon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>13.5</string>
  <key>LSUIElement</key><true/>
</dict></plist>
`;

async function makeMac() {
  const dirs = { arm64: await nodeFor('darwin-arm64.tar.gz'), x64: await nodeFor('darwin-x64.tar.gz') };
  const files = assets(dirs.arm64);
  const halves = Object.entries(dirs).map(([arch, dir]) => {
    const slim = path.join(work, `node-${arch}`);
    run('strip', ['-x', '-S', path.join(dir, 'bin', 'node'), '-o', slim]);
    run('codesign', ['--force', '--sign', '-', slim]);
    const out = path.join(work, `vibekey-${arch}`);
    makeProgram(path.join(dirs[process.arch], 'bin', 'node'), slim, files, out);
    return out;
  });
  const app = path.join(work, 'VibeKey.app');
  for (const d of ['MacOS', 'Resources']) fs.mkdirSync(path.join(app, 'Contents', d), { recursive: true });
  fs.writeFileSync(path.join(app, 'Contents', 'Info.plist'), PLIST);
  fs.copyFileSync('assets/icon.icns', path.join(app, 'Contents', 'Resources', 'icon.icns'));
  const program = path.join(app, 'Contents', 'MacOS', 'VibeKey');
  run('lipo', ['-create', ...halves, '-output', program]);
  fs.chmodSync(program, 0o755);
  // Apple processors only run signed programs; "-" signs without an Apple developer account.
  run('codesign', ['--force', '--sign', '-', app]);
  const zip = path.resolve('release', 'VibeKey-Mac.zip');
  fs.rmSync(zip, { force: true });
  run('ditto', ['-c', '-k', '--keepParent', app, zip]);
  return [program, zip];
}

if (isMain) {
  if (!windows && process.platform !== 'darwin') throw new Error('The product is built for Windows or macOS, on that system.');
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  await build({
    entryPoints: ['src/standalone.ts'],
    outfile: path.join(work, 'vibekey.cjs'),
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'cjs',
    target: 'node26',
    // There is no module address inside the program. This only has to be a valid one that matches nothing.
    define: { 'import.meta.url': '"file:///C:/vibekey/program/core/bundle.js"' },
    logLevel: 'warning',
  });
  for (const f of windows ? await makeWindows() : await makeMac()) console.log(`${path.relative('.', f)}  ${(fs.statSync(f).size / 1e6).toFixed(1)} MB`);
}
