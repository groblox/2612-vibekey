import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gzipSync } from 'node:zlib';
import { tmpDir } from './env.js';

// Writes a small map file with named points, in the layers of the real ones.

export interface Point {
  z: number;
  layer: string;
  at: readonly [lon: number, lat: number];
  tags: Record<string, string | number>;
}

const varint = (n: number): number[] => (n > 127 ? [(n % 128) | 128, ...varint(Math.floor(n / 128))] : [n]);
const part = (field: number, body: Uint8Array | number[]): Buffer => Buffer.from([...varint(field * 8 + 2), ...varint(body.length), ...body]);

function layer(name: string, points: { x: number; y: number; tags: Point['tags'] }[]): Buffer {
  const keys: string[] = [];
  const values: (string | number)[] = [];
  const index = <T>(list: T[], v: T): number => (list.includes(v) ? list.indexOf(v) : list.push(v) - 1);
  const features = points.map(({ x, y, tags }) =>
    part(2, Buffer.concat([part(2, Object.entries(tags).flatMap(([k, v]) => [...varint(index(keys, k)), ...varint(index(values, v))])), Buffer.from([3 * 8, 1]), part(4, [9, ...varint(x * 2), ...varint(y * 2)])])),
  );
  return part(3, Buffer.concat([part(1, Buffer.from(name)), ...features, ...keys.map((k) => part(3, Buffer.from(k))), ...values.map((v) => part(4, typeof v === 'string' ? part(1, Buffer.from(v)) : Buffer.from([5 * 8, ...varint(v)]))), Buffer.from([5 * 8, ...varint(4096), 15 * 8, 2])]));
}

export function makeMap(points: Point[], raw: { z: number; x: number; y: number; data: Buffer }[] = []): Buffer {
  const tiles = new Map<string, { z: number; x: number; y: number; layers: Map<string, { x: number; y: number; tags: Point['tags'] }[]> }>();
  for (const p of points) {
    const fx = ((p.at[0] + 180) / 360) * 2 ** p.z;
    const fy = ((1 - Math.asinh(Math.tan((p.at[1] * Math.PI) / 180)) / Math.PI) / 2) * 2 ** p.z;
    const [x, y] = [Math.floor(fx), Math.floor(fy)];
    const key = [p.z, x, y].join();
    const tile = tiles.get(key) ?? { z: p.z, x, y, layers: new Map() };
    tiles.set(key, tile);
    tile.layers.set(p.layer, [...(tile.layers.get(p.layer) ?? []), { x: Math.floor((fx - x) * 4096), y: Math.floor((fy - y) * 4096), tags: p.tags }]);
  }
  const file = path.join(tmpDir(), 'map.mbtiles');
  const db = new DatabaseSync(file);
  db.exec('create table tiles (zoom_level integer, tile_column integer, tile_row integer, tile_data blob); create table metadata (name text, value text)');
  db.exec("insert into metadata values ('bounds', '-88.48,29.95,-84.88,35.1')");
  const add = db.prepare('insert into tiles values (?, ?, ?, ?)');
  for (const t of tiles.values()) add.run(t.z, t.x, 2 ** t.z - 1 - t.y, gzipSync(Buffer.concat([...t.layers].map(([name, list]) => layer(name, list)))));
  for (const t of raw) add.run(t.z, t.x, 2 ** t.z - 1 - t.y, t.data);
  db.close();
  return fs.readFileSync(file);
}
