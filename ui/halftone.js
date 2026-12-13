// The stippled pictures at the top of each page, from Launchpad's Paper skin: emoji are painted small,
// then every pixel's tone is compared with an ordered-dither threshold and inked as a square dot.
// Drawn once, not animated: this has to be kind to a laptop on battery.

const BAYER = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22,
  3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
const FONT = '"Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
const CELL = 2.5;
const DOT = 1.7;

const grain = (x, y) => {
  const s = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return s - Math.floor(s);
};

function drawEmoji(g, emoji, cx, cy, size) {
  g.font = `${size}px ${FONT}`;
  const m = g.measureText(emoji);
  const w = m.actualBoundingBoxLeft + m.actualBoundingBoxRight;
  const h = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
  const s = size / (Math.max(w, h) || size);
  g.save();
  g.translate(cx, cy);
  g.scale(s, s);
  g.fillText(emoji, -w / 2 + m.actualBoundingBoxLeft, -h / 2 + m.actualBoundingBoxAscent);
  g.restore();
}

/** Up to five things on a table: the first in the middle, the rest smaller towards the edges. */
function arrange(emoji, cols, rows) {
  const spots = [[0, 0.47, 0.72], [-0.32, 0.57, 0.48], [0.32, 0.57, 0.48], [-0.62, 0.67, 0.32], [0.62, 0.67, 0.32]];
  const span = Math.min(cols * 0.6, rows * 1.9);
  return emoji
    .slice(0, 5)
    .map((e, i) => ({ e, x: cols / 2 + spots[i][0] * span, y: rows * spots[i][1], size: rows * spots[i][2] }))
    .sort((a, b) => a.size - b.size); // far things first, so nearer ones cover them
}

export function halftone(canvas, emoji) {
  const box = canvas.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(box.width * dpr);
  canvas.height = Math.round(box.height * dpr);
  const cols = Math.floor(box.width / CELL);
  const rows = Math.floor(box.height / CELL);
  const plate = Object.assign(document.createElement('canvas'), { width: cols, height: rows });
  const g = plate.getContext('2d', { willReadFrequently: true });
  const things = arrange([...new Set(emoji)], cols, rows);
  for (const t of things) drawEmoji(g, t.e, t.x, t.y, t.size);
  const { data } = g.getImageData(0, 0, cols, rows);

  const dark = document.documentElement.dataset.theme === 'dark';
  const out = canvas.getContext('2d');
  out.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
  for (let y = 0; y < rows; y++) {
    const fade = y / rows > 0.7 ? (1 - y / rows) / 0.3 : 1; // lit from above
    for (let x = 0; x < cols; x++) {
      const i = (y * cols + x) * 4;
      const alpha = data[i + 3] / 255;
      let tone = 0;
      if (alpha) {
        const light = (0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]) / 255;
        // Stretch the mid-tones so colour emoji read as light and shade, not flat grey.
        tone = alpha * (0.1 + 0.9 * Math.min(1, Math.max(0, ((dark ? light : 1 - light) - 0.16) * 1.45)));
      }
      for (const t of things) {
        const d = ((x - t.x) / (t.size * 0.62)) ** 2 + ((y - t.y - t.size * 0.52) / (t.size * 0.12)) ** 2;
        if (d < 1) tone = Math.max(tone, 0.45 * (1 - d) * (0.55 + 0.45 * grain(x, y)));
      }
      const threshold = ((BAYER[(y & 7) * 8 + (x & 7)] + 0.5) / 64) * 0.86 + grain(y, x) * 0.14;
      if (tone * fade > threshold) out.fillRect(x * CELL * dpr, y * CELL * dpr, DOT * dpr, DOT * dpr);
    }
  }
}
