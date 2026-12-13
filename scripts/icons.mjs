// `node scripts/icons.mjs` — redraw assets/icon.ico and assets/icon.icns after changing assets/icon.svg.
import fs from 'node:fs';
import { chromium } from 'playwright';

const svg = fs.readFileSync('assets/icon.svg', 'utf8');
const browser = await chromium.launch();
const page = await browser.newPage();

/** `margin`: macOS icons leave a tenth of the canvas free on each side; Windows ones fill it. */
async function png(size, margin = 0) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>body{margin:0}svg{position:absolute;inset:${size * margin}px;width:${size * (1 - 2 * margin)}px}</style>${svg}`);
  return page.screenshot({ omitBackground: true });
}

const sizes = [16, 24, 32, 48, 64, 256];
const images = [];
for (const s of sizes) images.push(await png(s));
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(sizes.length, 4);
let at = head.length;
sizes.forEach((s, i) => {
  const e = 6 + 16 * i;
  head.writeUInt8(s % 256, e);
  head.writeUInt8(s % 256, e + 1);
  head.writeUInt16LE(1, e + 4);
  head.writeUInt16LE(32, e + 6);
  head.writeUInt32LE(images[i].length, e + 8);
  head.writeUInt32LE(at, e + 12);
  at += images[i].length;
});
fs.writeFileSync('assets/icon.ico', Buffer.concat([head, ...images]));

const block = (type, data) => {
  const h = Buffer.alloc(8);
  h.write(type, 'latin1');
  h.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([h, data]);
};
const blocks = [];
for (const [type, size] of [['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024]]) blocks.push(block(type, await png(size, 0.1)));
fs.writeFileSync('assets/icon.icns', block('icns', Buffer.concat(blocks)));
await browser.close();
