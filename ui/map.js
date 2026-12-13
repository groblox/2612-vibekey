// The page that shows the maps of US states, all that are on the drive as one.

import { $, api, el } from './dom.js';
import * as maplibre from './vendor/maplibre-gl.mjs';

// VibeKey's own program ends when no window needs it any more; this page does.
new EventSource('/api/window');

const here = location.origin;
const ZOOM = { city: 11, town: 13, village: 14, hamlet: 14, island: 12, suburb: 14, quarter: 14, neighbourhood: 15, locality: 14, street: 15 };

let map;
let pin;

function say(text) {
  $('#note').textContent = text;
  $('#note').hidden = !text;
}

async function start() {
  const states = await api('map-states');
  if (!states.length) return say('There is no map on this drive. Download one on the Maps page of VibeKey.');
  const wanted = states.find((s) => s.file === new URLSearchParams(location.search).get('map')) ?? states[0];
  document.title = `${states.length > 1 ? 'Map' : wanted.name} · VibeKey`;
  const style = await (await fetch(`vendor/${document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'}.json`)).json();
  const [west, south, east, north] = [0, 1, 2, 3].map((i) => Math[i < 2 ? 'min' : 'max'](...states.map((s) => s.bounds[i])));
  style.glyphs = `${here}/vendor/fonts/{fontstack}/{range}.pbf`;
  style.sprite = [{ id: 'base', url: `${here}/vendor/base` }];
  style.sources = {
    maps: { type: 'vector', tiles: [`${here}/api/map-tile/{z}/{x}/{y}`], minzoom: 0, maxzoom: 14, bounds: [west, south, east, north], attribution: '© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors, Geofabrik' },
  };
  maplibre.setWorkerUrl(`${here}/vendor/maplibre-gl-worker.mjs`);
  map = new maplibre.Map({ container: 'map', style, bounds: wanted.bounds, fitBoundsOptions: { padding: 20 }, hash: 'at', maxZoom: 19, attributionControl: { compact: false } });
  map.addControl(new maplibre.NavigationControl({ visualizePitch: false }), 'top-right');
  map.addControl(new maplibre.ScaleControl({ unit: 'metric' }), 'bottom-right');
  map.addControl(new maplibre.ScaleControl({ unit: 'imperial' }), 'bottom-right');
  map.on('load', () => (document.body.dataset.ready = '1'));
}

function show(place) {
  const at = [place.lon, place.lat];
  pin?.remove();
  pin = new maplibre.Marker({ color: '#c4302b' }).setLngLat(at).addTo(map);
  map.flyTo({ center: at, zoom: ZOOM[place.kind] ?? 17, maxDuration: 2500 });
  $('#query').value = place.name;
  $('#found').hidden = true;
  say('');
}

let asked = 0;
async function find() {
  const text = $('#query').value.trim();
  const mine = ++asked;
  if (!text) {
    $('#found').hidden = true;
    return say('');
  }
  let r;
  try {
    r = await api(`map-search?${new URLSearchParams({ q: text })}`);
  } catch {
    return say('VibeKey has closed. Open it, then open this map again.');
  }
  if (mine !== asked) return;
  $('#found').replaceChildren(
    ...r.found.map((p) => el('li', {}, el('button', { type: 'button', onclick: () => show(p) }, p.name, el('small', { text: `${p.kind[0].toUpperCase()}${p.kind.slice(1)}${p.near ? ` near ${p.near}` : ''}, ${p.state}` })))),
  );
  $('#found').hidden = !r.found.length;
  say(r.preparing ? 'The search is being made ready for this map. This takes up to a minute.' : r.found.length ? '' : 'Nothing with this name is on the map.');
  if (r.preparing) setTimeout(() => mine === asked && find(), 1500);
}

let typing;
$('#query').addEventListener('input', () => {
  clearTimeout(typing);
  typing = setTimeout(find, 150);
});
$('#find').addEventListener('submit', async (e) => {
  e.preventDefault();
  clearTimeout(typing);
  await find();
  $('#found button')?.click();
});
$('#find').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') $('#found').hidden = true;
  const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (!step || $('#found').hidden) return;
  e.preventDefault();
  const all = [$('#query'), ...document.querySelectorAll('#found button')];
  all[(all.indexOf(document.activeElement) + step + all.length) % all.length].focus();
});

start().catch((e) => say(e.message));
