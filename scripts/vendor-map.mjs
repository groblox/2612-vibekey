// `node scripts/vendor-map.mjs` — renew ui/vendor/: MapLibre, the map styles, icons and letters that ui/map.html
// shows state maps with. The result is committed, so nothing is fetched when VibeKey is built or used.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const MAPLIBRE = '6.22.0';
const STYLE = '9.1.3';
const FONTS = 'v3.2.0';
/** Latin letters with every accent, and punctuation. Other scripts are left out: these maps are of the United States. */
const RANGES = ['0-255', '256-511', '512-767', '768-1023', '7680-7935', '8192-8447', '8448-8703'];

process.chdir(path.join(import.meta.dirname, '..'));
const work = path.resolve('release', 'vendor');
const out = path.resolve('ui', 'vendor');
for (const d of [work, out]) fs.rmSync(d, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
fs.writeFileSync(path.join(work, 'package.json'), '{"private":true}');
execFileSync('npm', ['install', `maplibre-gl@${MAPLIBRE}`, `@versatiles/style@${STYLE}`], { cwd: work, stdio: 'inherit', shell: true });
const modules = path.join(work, 'node_modules');

async function unpack(url, name) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  const dir = path.join(work, name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(work, `${name}.tar.gz`), Buffer.from(await res.arrayBuffer()));
  execFileSync(process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar', ['-xzf', `${name}.tar.gz`, '-C', name], { cwd: work });
  return dir;
}
const copy = (from, to) => (fs.mkdirSync(path.dirname(path.join(out, to)), { recursive: true }), fs.copyFileSync(from, path.join(out, to)));

for (const f of ['maplibre-gl.mjs', 'maplibre-gl-worker.mjs', 'maplibre-gl.css']) {
  const text = fs.readFileSync(path.join(modules, 'maplibre-gl', 'dist', f), 'utf8');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, f), text.replace(/\n?(\/\/|\/\*)# sourceMappingURL=.*$/s, '\n'));
}
const fonts = await unpack(`https://github.com/versatiles-org/versatiles-fonts/releases/download/${FONTS}/noto_sans.tar.gz`, 'fonts');
for (const face of ['noto_sans_regular', 'noto_sans_bold']) for (const r of RANGES) copy(path.join(fonts, face, `${r}.pbf`), `fonts/${face}/${r}.pbf`);
const sprites = await unpack(`https://github.com/versatiles-org/versatiles-style/releases/download/v${STYLE}/sprites.tar.gz`, 'sprites');
for (const f of ['base.json', 'base.png', 'base@2x.json', 'base@2x.png']) copy(path.join(sprites, f), f);

const { osm } = await import(pathToFileURL(path.join(modules, '@versatiles', 'style', 'dist', 'index.js')).href);
for (const [file, theme] of [['light', 'colorful'], ['dark', 'colorful-dark']]) {
  const { version, layers } = osm({ theme, text: { language: 'en' } });
  // State lines from far out: these maps are of states.
  for (const l of layers.filter((x) => /^boundary-state(:outline)?$/.test(x.id))) {
    l.minzoom = 3;
    l.paint['line-opacity'] = 0.9;
  }
  const source = layers.find((l) => l.source).source;
  fs.writeFileSync(path.join(out, `${file}.json`), JSON.stringify({ version, sources: {}, layers }).replaceAll(`"source":"${source}"`, '"source":"maps"'));
}
const texts = [
  [`MapLibre GL JS ${MAPLIBRE}`, path.join(modules, 'maplibre-gl', 'LICENSE.txt')],
  [`VersaTiles Style ${STYLE} (map styles and icons)`, path.join(modules, '@versatiles', 'style', 'LICENSE.md')],
].map(([name, file]) => `${name}\n${'='.repeat(name.length)}\n\n${fs.readFileSync(file, 'utf8').trim()}\n`);
texts.push('Noto Sans\n=========\n\nCopyright The Noto Project Authors (https://github.com/notofonts). SIL Open Font License 1.1: https://openfontlicense.org\n');
fs.writeFileSync(path.join(out, 'LICENSES.txt'), texts.join('\n\n'));
fs.rmSync(work, { recursive: true, force: true });
