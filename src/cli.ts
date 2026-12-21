#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Engine, type OperationResult, type Progress } from './core/engine.js';
import { Converter, extensionOf } from './core/convert.js';
import { inspectGithub } from './core/inspect.js';
import { launchApp, openFolder, browserCommand } from './core/launch.js';
import { detectRoot } from './core/paths.js';
import { serveIsolated } from './core/staticserve.js';
import { defaultSpawner } from './core/proc.js';
import { Maps } from './core/maps.js';
import { Pictures } from './core/picture.js';
import { transcribe } from './core/voice.js';
import { startServer } from './server/server.js';

export interface CliIO {
  out(line: string): void;
  err(line: string): void;
}

const HELP = `VibeKey — portable launcher & GitHub auto-updating package hub

Usage: vibekey [--root <dir>] <command> [options]

  ui [--port N] [--no-open]       start the launcher UI (default http://127.0.0.1:4490)
  list [--installed] [--category <name>] [--json]
  info <id>                       show a package manifest and install state
  check-updates [ids…] [--catalog] [--json]
                                  read-only; --catalog verifies every catalog entry against GitHub
  install <id…>                   install (or update) packages
  update <id…> | update --all     update packages from GitHub
  rollback <id>                   swap back to the previous version
  repair <id…> | --all            download damaged apps again; data and settings stay (--all: every broken one)
  remove <id> [--purge]           uninstall (keeps Data/<id>/ unless --purge)
  launch <id>                     start an installed app
  open <id>                       open an app's folder
  transcribe <file> [--json]      turn a recording into text (--json adds times)
  identify <picture> [--ask <question> | --find <thing>] [--json]
                                  say what is in a picture, answer a question, or find something
  maps [<place>] [--json]         list the offline maps, or download one; \`maps open <place>\` shows it
  convert <file…> --to <format> [--out <folder>]
                                  the result goes beside the file unless --out is given
  add-github <owner/repo|url> [--save] [--install] [--json]
                                  inspect a repo and generate a manifest
  pin <id> | unpin <id>
  catalog list | enable <name> | disable <name>
  elsewhere [--install] [--json]  apps this drive has for its other systems but not here; --install gets them
  export [file] | import <file> [--install]
  clean [--json]                  delete the previous versions kept for rollback
  health [--json]                 portable-state and per-app report (read-only; exit 1 on problems)

Environment: VIBEKEY_ROOT, GITHUB_TOKEN / GH_TOKEN (or \`gh auth login\`) to avoid API rate limits.
`;

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
}

function table(rows: string[][], io: CliIO): void {
  if (rows.length === 0) return;
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? '').length)));
  for (const r of rows) io.out(r.map((cell, c) => (c === r.length - 1 ? cell : cell.padEnd(widths[c]!))).join('  ').trimEnd());
}

function progressPrinter(io: CliIO, prefix = ''): (p: Progress) => void {
  let lastPhase = '';
  let lastPct = -1;
  return (p) => {
    if (p.phase === 'download' && p.total && p.received !== undefined) {
      const pct = Math.floor((p.received / p.total) * 10) * 10;
      if (pct !== lastPct) {
        lastPct = pct;
        io.err(`${prefix}  downloading ${pct}% (${fmtBytes(p.received)} / ${fmtBytes(p.total)})`);
      }
      return;
    }
    if (p.phase !== lastPhase) {
      lastPhase = p.phase;
      if (p.phase !== 'done') io.err(`${prefix}  ${p.phase}${p.message ? `: ${p.message}` : ''}`);
    }
  };
}

/** One after the other: a failure is reported and the rest still go ahead. Returns the exit code. */
async function installEach(ids: string[], run: (id: string, progress: (p: Progress) => void) => Promise<OperationResult>, io: CliIO): Promise<number> {
  let code = 0;
  for (const id of ids) {
    try {
      const r = await run(id, progressPrinter(io, id));
      io.out(r.message);
      for (const w of r.warnings) io.err(`  note: ${w}`);
    } catch (e) {
      io.err(`${id}: ${(e as Error).message}`);
      code = 1;
    }
  }
  return code;
}

function openUi(url: string, appMode: boolean): void {
  if (process.platform === 'darwin' && appMode) {
    const browser = ['/Applications/Google Chrome.app', '/Applications/Microsoft Edge.app'].find((c) => fs.existsSync(c));
    if (browser) {
      defaultSpawner('open', ['-na', browser, '--args', `--app=${url}`, '--window-size=1280,820'], {});
      return;
    }
  }
  if (process.platform === 'win32' && appMode) {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
    const candidates = pf.flatMap((b) => [
      path.join(b, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(b, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
    const exe = candidates.find((c) => fs.existsSync(c));
    if (exe) {
      defaultSpawner(exe, [`--app=${url}`, '--window-size=1280,820'], {});
      return;
    }
  }
  const c = browserCommand(url);
  defaultSpawner(c.file, c.args, {});
}

/** Answers on `port`: this same VibeKey, or something else (another VibeKey folder included). */
async function isThisOne(port: number, root: string): Promise<boolean> {
  const at = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2000) })
    .then((r) => r.json() as Promise<{ app?: string; root?: string }>)
    .catch(() => null);
  return at?.app === 'vibekey' && at.root === root;
}

/** `standalone`: started as the packaged program, without a terminal, so it ends when its window is closed. */
export async function runCli(argv: string[], io: CliIO, env: NodeJS.ProcessEnv = process.env, opts: { standalone?: boolean } = {}): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        root: { type: 'string' },
        json: { type: 'boolean' },
        installed: { type: 'boolean' },
        category: { type: 'string' },
        catalog: { type: 'boolean' },
        all: { type: 'boolean' },
        purge: { type: 'boolean' },
        save: { type: 'boolean' },
        install: { type: 'boolean' },
        port: { type: 'string' },
        'no-open': { type: 'boolean' },
        to: { type: 'string' },
        out: { type: 'string' },
        ask: { type: 'string' },
        find: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    io.err((e as Error).message);
    io.err('Run `vibekey --help` for usage.');
    return 2;
  }
  const { values: v, positionals } = parsed;
  const [cmd, ...rest] = positionals;
  if (v.help || !cmd || cmd === 'help') {
    io.out(HELP);
    return cmd || v.help ? 0 : 2;
  }

  const engine = new Engine({ root: detectRoot({ root: v.root, env }), env, readOnly: cmd === 'health' });
  const json = v.json === true;
  const need = (what: string): string[] => {
    if (rest.length === 0) throw new Error(`Usage: vibekey ${cmd} <${what}>`);
    return rest;
  };

  try {
    switch (cmd) {
      case 'ui': {
        const port = v.port !== undefined ? Number(v.port) : engine.config.port;
        if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port "${v.port}"`);
        // Without a terminal nobody could pick another port, so the next free one is taken.
        const last = opts.standalone && v.port === undefined ? port + 20 : port;
        for (let p = port; ; p++) {
          try {
            let ended = (): void => undefined;
            const end = new Promise<void>((resolve) => (ended = resolve));
            const srv = await startServer({ engine, port: p, ...(opts.standalone ? { onIdle: () => ended() } : {}) });
            io.out(`VibeKey is running at ${srv.url}  (root: ${engine.paths.root})`);
            if (!opts.standalone) io.out('Press Ctrl+C to stop.');
            if (!v['no-open']) openUi(srv.url, engine.config.appMode);
            process.once('SIGINT', ended);
            process.once('SIGTERM', ended);
            await end;
            await srv.close();
            return 0;
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
          }
          if (await isThisOne(p, engine.paths.root)) {
            const base = `http://127.0.0.1:${p}`;
            io.out(`VibeKey is already running at ${base}`);
            if (!v['no-open']) openUi(base, engine.config.appMode);
            return 0;
          }
          if (p >= last) throw new Error(`Port ${p} is in use by another program. Try \`vibekey ui --port ${p + 1}\`.`);
        }
      }
      case 'list': {
        let apps = engine.listApps();
        if (v.installed) apps = apps.filter((a) => a.installed);
        if (v.category) apps = apps.filter((a) => a.manifest.category.toLowerCase() === v.category!.toLowerCase());
        if (json) {
          io.out(JSON.stringify(apps.map((a) => ({ id: a.manifest.id, name: a.manifest.name, category: a.manifest.category, type: a.manifest.type, installed: a.installed?.version ?? null, latest: a.update?.latest ?? null, updateAvailable: a.update?.available ?? false })), null, 2));
          return 0;
        }
        table(
          [
            ['ID', 'NAME', 'CATEGORY', 'INSTALLED', 'LATEST'],
            ...apps.map((a) => [a.manifest.id, a.manifest.name, a.manifest.category, a.installed ? a.installed.version : '-', a.update?.available ? `${a.update.latest} (update)` : (a.update?.latest ?? '')]),
          ],
          io,
        );
        return 0;
      }
      case 'info': {
        const id = need('id')[0]!;
        const m = engine.requireManifest(id);
        io.out(JSON.stringify({ manifest: m, installed: engine.getInstalled(id) }, null, 2));
        return 0;
      }
      case 'check-updates': {
        const results = await engine.checkUpdates({ ...(rest.length ? { ids: rest } : {}), catalog: v.catalog === true });
        const failed = results.filter((r) => !r.resolved);
        if (json) io.out(JSON.stringify({ results, rate: engine.github.rate }, null, 2));
        else {
          table(
            [
              ['ID', 'INSTALLED', 'LATEST', 'STATUS', 'ASSET'],
              ...results.map((r) => [r.id, r.installed ?? '-', r.latest ?? '-', !r.resolved ? `ERROR: ${r.error}` : r.available ? 'update available' : r.installed ? 'up to date' : 'not installed', r.assetName ?? '']),
            ],
            io,
          );
          const rate = engine.github.rate;
          io.out(`\n${results.length} checked, ${results.filter((r) => r.available).length} update(s), ${failed.length} unresolved.${rate.remaining !== undefined ? ` GitHub API: ${rate.remaining}/${rate.limit} left${rate.authenticated ? ' (authenticated)' : ''}.` : ''}`);
        }
        return failed.length ? 1 : 0;
      }
      case 'install':
      case 'update': {
        if (cmd === 'update' && v.all) {
          const res = await engine.updateAll((id, p) => progressPrinter(io, id)(p));
          if (res.length === 0) io.out('Everything is up to date.');
          for (const r of res) (r.failed ? io.err : io.out)(r.message);
          return res.some((r) => r.failed) ? 1 : 0;
        }
        return installEach(need('id…'), (id, progress) => (cmd === 'install' ? engine.install(id, progress) : engine.update(id, progress)), io);
      }
      case 'repair': {
        const ids = v.all ? (await engine.health()).apps.filter((a) => a.repairable).map((a) => a.id) : need('id…');
        if (!ids.length) io.out('Nothing needs repair.');
        return installEach(ids, (id, progress) => engine.repair(id, progress), io);
      }
      case 'elsewhere': {
        const e = engine.elsewhere();
        if (v.install) return installEach(e.missing.map((a) => a.id), (id, progress) => engine.install(id, progress), io);
        if (json) io.out(JSON.stringify(e, null, 2));
        else if (!e.systems.length) io.out('This drive holds no apps for another system.');
        else {
          io.out(e.missing.length ? `Installed for ${e.systems.join(' and ')}, but not here:` : `Everything installed for ${e.systems.join(' and ')} that runs here is installed here too.`);
          table(e.missing.map((a) => [`  ${a.id}`, a.name]), io);
          if (e.unavailable.length) io.out(`Not available for this system: ${e.unavailable.join(', ')}`);
          if (e.missing.length) io.out('Install them with `vibekey elsewhere --install`.');
        }
        return 0;
      }
      case 'clean': {
        const r = await engine.clean();
        if (json) io.out(JSON.stringify(r, null, 2));
        else {
          io.out(r.removed.length ? `Freed ${fmtBytes(r.freed)}: the previous version of ${r.removed.join(', ')}` : 'There was nothing to delete.');
          for (const k of r.kept) io.err(`  kept ${k.id}: ${k.reason}`);
        }
        return 0;
      }
      case 'rollback': {
        const r = await engine.rollback(need('id')[0]!);
        io.out(r.message);
        return 0;
      }
      case 'remove': {
        const r = await engine.remove(need('id')[0]!, { purgeData: v.purge === true });
        io.out(r.message);
        return 0;
      }
      case 'launch': {
        let serving: string | undefined;
        const plan = await launchApp(engine, need('id')[0]!, {
          serveIsolated: async (id, appRoot) => (serving = (await serveIsolated(id, appRoot)).url),
        });
        io.out(`Launched: ${plan.description}`);
        if (serving) {
          io.out(`Serving at ${serving} — press Ctrl+C to stop.`);
          await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
        }
        return 0;
      }
      case 'open': {
        io.out(openFolder(engine, need('id')[0]!));
        return 0;
      }
      case 'transcribe': {
        const file = path.resolve(need('file')[0]!);
        if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
        const r = await transcribe(engine, file, json ? {} : { onSegment: (s) => io.out(s.text) });
        if (json) io.out(JSON.stringify(r, null, 2));
        else if (!r.segments.length) io.err('No speech was found.');
        return 0;
      }
      case 'identify': {
        const file = path.resolve(need('picture')[0]!);
        if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
        const pictures = new Pictures(engine);
        const ready = await pictures.prepare(file);
        try {
          const a = await pictures.ask(ready.file, v.find ? { kind: 'find', text: v.find } : v.ask ? { kind: 'ask', text: v.ask } : { kind: 'name' });
          if (json) io.out(JSON.stringify(a.boxes ? { boxes: a.boxes } : a, null, 2));
          else if (!a.boxes) io.out(a.text);
          else {
            io.out(`${a.boxes.length} found${a.boxes.length ? ' (left, top, right, bottom, in percent of the picture)' : ''}`);
            for (const b of a.boxes) io.out(`  ${b.map((n) => Math.round(n * 100)).join(', ')}`);
          }
        } finally {
          ready.clean();
          await pictures.close();
        }
        return 0;
      }
      case 'maps': {
        const maps = new Maps(engine);
        const open = rest[0] === 'open';
        const wanted = (open ? rest.slice(1) : rest).join(' ').toLowerCase();
        const s = await maps.status();
        if (open) {
          const m = s.maps.find((x) => [x.id, x.name.toLowerCase(), x.file].includes(wanted));
          if (!m) throw new Error(s.maps.length ? `Choose one of: ${s.maps.map((x) => x.id).join(', ')}` : 'No maps are downloaded yet. Get one with `vibekey maps <place>`.');
          const at = await maps.open(m.file);
          const srv = at.startsWith('/') ? await startServer({ engine, port: 0 }) : null;
          const url = (srv?.url ?? '') + at;
          openUi(url, false);
          io.out(`${m.name} is at ${url}\nPress Ctrl+C to stop.`);
          await new Promise<void>((resolve) => process.once('SIGINT', () => resolve()));
          await srv?.close();
          await maps.close();
          return 0;
        }
        if (!wanted) {
          if (s.error) io.err(s.error);
          if (json) io.out(JSON.stringify(s, null, 2));
          else table([['PLACE', 'NAME', 'SIZE', 'HERE'], ...s.places.map((p) => [p.id, p.name, fmtBytes(p.size), s.maps.some((m) => m.id === p.id) ? 'yes' : ''])], io);
          return s.error && !s.places.length ? 1 : 0;
        }
        const place = s.places.find((p) => p.id === wanted || p.name.toLowerCase() === wanted);
        if (!place) throw new Error(s.error ?? `No map called "${wanted}". \`vibekey maps\` lists them.`);
        const got = await maps.get(place.id, { onProgress: progressPrinter(io, place.id) });
        io.out(`${got.name} is ready: ${maps.pathOf(got.file)}`);
        return 0;
      }
      case 'convert': {
        const c = new Converter(engine);
        const to = String(v.to ?? '').toLowerCase().replace(/^\./, '');
        let failed = 0;
        for (const given of need('file')) {
          const file = path.resolve(given);
          if (!fs.existsSync(file)) throw new Error(`No such file: ${file}`);
          const targets = c.targets(extensionOf(file));
          const target = targets.find((t) => t.to === to);
          if (!target) throw new Error(targets.length ? `Choose a format with --to: ${targets.map((t) => t.to).join(', ')}` : `VibeKey cannot convert ${path.basename(file)}`);
          if (target.needs.length) throw new Error(`This needs a tool first: vibekey install ${target.needs.join(' ')}`);
          try {
            io.out(await c.convert(file, path.basename(file), to, { outDir: v.out ? path.resolve(v.out) : path.dirname(file) }));
          } catch (e) {
            failed++;
            io.err(`${path.basename(file)}: ${(e as Error).message}`);
          }
        }
        return failed ? 1 : 0;
      }
      case 'pin':
      case 'unpin':
        engine.setPinned(need('id')[0]!, cmd === 'pin');
        io.out(`${cmd === 'pin' ? 'Pinned' : 'Unpinned'} ${rest[0]}`);
        return 0;
      case 'add-github': {
        const r = await inspectGithub(engine.github, need('owner/repo')[0]!);
        if (json) io.out(JSON.stringify(r, null, 2));
        else {
          io.out(`${r.repo.fullName} — ${r.detection.reason}`);
          io.out(JSON.stringify(r.manifest, null, 2));
          for (const w of r.warnings) io.err(`  note: ${w}`);
        }
        if (v.save || v.install) {
          const m = engine.addManifest(r.manifest);
          io.out(`Saved Catalog/user/${m.id}.json`);
          if (v.install && r.detection.kind === 'phone-app') throw new Error(`${r.repo.fullName} is a phone app and cannot be installed on a computer.`);
          if (v.install) io.out((await engine.install(m.id, progressPrinter(io, m.id))).message);
        } else if (!json) io.out('\n(not saved — add --save to add it to your catalog, or --install to also install it)');
        return 0;
      }
      case 'catalog': {
        const [sub, name] = rest;
        if (sub === 'enable' || sub === 'disable') {
          if (!name) throw new Error(`Usage: vibekey catalog ${sub} <name>`);
          engine.setCatalogEnabled(name, sub === 'enable');
          io.out(`${sub === 'enable' ? 'Enabled' : 'Disabled'} catalog "${name}"`);
          return 0;
        }
        table([['CATALOG', 'ENABLED', 'ENTRIES'], ...engine.catalogSources.map((s) => [s.name, s.enabled ? 'yes' : 'no', String(s.count)])], io);
        for (const e of engine.catalogErrors) io.err(`catalog error: ${e}`);
        return engine.catalogErrors.length ? 1 : 0;
      }
      case 'export': {
        const profile = JSON.stringify(engine.exportProfile(), null, 2);
        if (rest[0]) {
          fs.writeFileSync(path.resolve(rest[0]), `${profile}\n`);
          io.out(`Wrote ${rest[0]}`);
        } else io.out(profile);
        return 0;
      }
      case 'import': {
        const file = need('file')[0]!;
        const r = await engine.importProfile(JSON.parse(fs.readFileSync(path.resolve(file), 'utf8')), { install: v.install === true, onProgress: (id, p) => progressPrinter(io, id)(p) });
        io.out(`Imported ${r.manifestsAdded.length} manifest(s). ${r.missing.length} app(s) not installed${r.missing.length ? `: ${r.missing.join(', ')}` : ''}.`);
        if (r.manifestsKept.length) io.out(`Kept your own version of: ${r.manifestsKept.join(', ')}`);
        if (r.unavailable.length) io.out(`Not available for this system: ${r.unavailable.join(', ')}`);
        for (const x of r.rejected) io.err(`rejected: ${x}`);
        for (const x of r.failed) io.err(`failed: ${x}`);
        return r.failed.length ? 1 : 0;
      }
      case 'health': {
        const h = await engine.health({ format: true });
        if (json) io.out(JSON.stringify(h, null, 2));
        else {
          io.out(`Root:      ${h.root}`);
          io.out(`Footprint: ${fmtBytes(h.bytes.total)} (apps ${fmtBytes(h.bytes.apps)}, data ${fmtBytes(h.bytes.data)}, rollback ${fmtBytes(h.bytes.rollback)}${h.otherSystems.map((o) => `, for ${o.system} ${fmtBytes(o.bytes)}`).join('')})`);
          for (const i of h.space.slice(0, 5)) io.out(`  ${fmtBytes(i.program + i.data + i.previous).padStart(8)}  ${i.name}`);
          if (h.drive) io.out(`Drive:     ${fmtBytes(h.drive.free)} free of ${fmtBytes(h.drive.total)}${h.drive.format ? `, ${h.drive.format}` : ''}`);
          if (h.drive?.advice) io.out(`  ${h.drive.advice}`);
          io.out(`Portable:  ${h.portable ? 'YES — self-contained' : 'NO — see warnings'}`);
          for (const c of h.checks) io.out(`  [${c.ok ? 'ok' : '!!'}] ${c.label} — ${c.detail}`);
          const broken = h.apps.filter((a) => !a.ok);
          io.out(`Apps:      ${h.apps.length} checked, ${broken.length} broken`);
          for (const a of broken) {
            for (const p of a.problems) io.out(`  [!!] ${a.id} — ${p.message}`);
          }
          if (broken.some((a) => a.repairable)) io.out('Put them back with `vibekey repair --all`.');
        }
        return h.portable && h.healthy ? 0 : 1;
      }
      default:
        io.err(`Unknown command "${cmd}".`);
        io.err('Run `vibekey --help` for usage.');
        return 2;
    }
  } catch (e) {
    io.err(`Error: ${(e as Error).message}`);
    return 1;
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) }).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
