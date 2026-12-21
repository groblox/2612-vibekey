// One plain line drawing per app (24×24, stroked in ink), and the emoji its page shows as a halftone.
// Apps without their own use their category's.

const c = (x, y, r) => `M${x - r} ${y}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
const MAP = 'M3.5 6.5 9 4l6 2.5L20.5 4v13.5L15 20l-6-2.5L3.5 20zM9 4v13.5M15 6.5V20';
const PAGE = 'M6 3.5h8l4 4v13H6zM14 3.5v4h4M9 12h6M9 15.5h4';

const APPS = {
  ripgrep: ['🔎', `${c(10.5, 10.5, 6)}M15 15l5 5M8 10.5h5`],
  jq: ['🧩', 'M8 4c-3 0-1 7-4 8 3 1 1 8 4 8M16 4c3 0 1 7 4 8-3 1-1 8-4 8'],
  'yt-dlp': ['📼', 'M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14'],
  ffmpeg: ['🎞️', 'M4 5h16v14H4zM8 5v14M16 5v14M4 9.5h4M4 14.5h4M16 9.5h4M16 14.5h4'],
  mpv: ['🎬', `${c(12, 12, 8.5)}M10 8.5v7l5.5-3.5z`],
  gpstitch: ['🛰️', `M12 21s6.5-6 6.5-11a6.5 6.5 0 0 0-13 0C5.5 15 12 21 12 21z${c(12, 10, 2.3)}`],
  localsend: ['📨', 'M20 4 3.5 10.5l6.5 3 3 6.5zM10 13.5 20 4'],
  'flow-launcher': ['🚀', 'M4 6.5h16v11H4zM7.5 10l2.5 2-2.5 2M12 14.5h4'],
  fd: ['🗂️', 'M3.5 6.5h6l2 2.5h9v10h-17zM9 14h6'],
  bottom: ['📈', 'M3.5 13h4l2.5-7 4 12 2.5-5h4'],
  'dosbox-staging': ['🕹️', 'M4 5h16v11H4zM9 20h6M12 16v4M7.5 8.5 10 10.5l-2.5 2'],
  pixelorama: ['👾', 'M5 5h4v4H5zM9 9h4v4H9zM13 13h4v4h-4zM15 5h4v4h-4zM5 15h4v4H5z'],
  dngrep: ['📑', PAGE],
  'ripgrep-all': ['📑', PAGE],
  'llama-cpp': ['🦙', 'M8 20v-7l-2-1V7l2-2V3M8 5h3v6h6.5a2.5 2.5 0 0 1 2.5 2.5V20M12 20v-4M16 20v-4'],
  trippy: ['🧭', `${c(5, 18, 2)}${c(19, 6, 2)}M7 18h6a3 3 0 0 0 0-6h-2a3 3 0 0 1 0-6h6`],
  gping: ['📶', 'M5 19.5v-3M10 19.5v-7M15 19.5v-11M20 19.5v-15'],
  'angry-ip-scanner': ['📡', `${c(12, 12, 1.5)}M8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.7 18.3a9 9 0 0 1 0-12.6M18.3 5.7a9 9 0 0 1 0 12.6`],
  'arduino-ide': ['🤖', `${c(7.5, 12, 4)}${c(16.5, 12, 4)}M6 12h3M15 12h3M16.5 10.5v3`],
  esptool: ['⚡', 'M13 3 6 13.5h5L10 21l8-11h-5.5z'],
  'meshcore-open': ['📻', `${c(5, 6, 2)}${c(19, 6, 2)}${c(12, 18, 2)}M7 6h10M6.2 7.8l4.7 8.4M17.8 7.8l-4.7 8.4`],
  'meshcore-cli': ['📟', 'M3.5 5h17v14h-17zM7 9.5l3 2.5-3 2.5M12 15h5'],
  'meshtastic-web': ['🗼', 'M12 9v11M8.5 20h7M9 12a4 4 0 1 1 6 0M6.5 14.5a7.5 7.5 0 1 1 11 0'],
  kiwix: ['🗺️', MAP],
  calibre: ['📚', 'M5 4h4v16H5zM9 4h4v16H9zM14 5l4-1 3.5 15-4 1z'],
  photorec: ['📷', `M3.5 7h4L9 4.5h6L16.5 7h4v12h-17z${c(12, 13, 3.5)}`],
  testdisk: ['💽', `M4 4h16v16H4z${c(12, 11, 4)}${c(12, 11, 0.8)}M7 17.5h4`],
  jardin: ['🌱', 'M12 20v-8M12 12C12 8.5 9.5 6 5 6c0 3.5 2.5 6 7 6zM12 10c0-3 2-5 6-5 0 3-2 5-6 5zM7 20h10'],
  'picture-id': ['🖼️', 'M3.5 5h17v14h-17zM3.5 16.5l5-5 4 4 3-3 5 5M15.5 9h.01'],
  'voice-to-text': ['🎙️', 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7'],
  imagemagick: ['🖼️', `M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4${c(15.5, 9, 1.4)}`],
  pandoc: ['📄', 'M5 3.5h7v9H5zM12 11.5h7v9h-7zM15 4.5h2.5V8M16 6.7 17.5 8.2 19 6.7'],
  libreoffice: ['🗃️', 'M6 3.5h8l4 4v13H6zM14 3.5v4h4M9 12h6v5H9zM9 14.5h6M12 12v5'],
  java: ['☕', 'M5 9h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4zM16 10.5h1.5a2.5 2.5 0 0 1 0 5H16M8.5 6V4M12.5 6V4'],
  nodejs: ['🟩', 'M12 3.5 19.5 8v8L12 20.5 4.5 16V8zM9.5 15V9.5l5 5.5V9.5'],
  uv: ['🐍', 'M7 5h7a3 3 0 0 1 3 3v1a3 3 0 0 1-3 3h-4a3 3 0 0 0-3 3v1a3 3 0 0 0 3 3h7M9.5 8h.01'],
  xpdf: ['📄', PAGE],
  'thermal-printer-mcp': ['🧾', 'M6 3h12v18l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5L6 21zM9 8h6M9 12h6M9 16h3'],
};

const CATEGORIES = {
  'AI & Dev': ['💡', 'M8 8l-4 4 4 4M16 8l4 4-4 4M13.5 5l-3 14'],
  'Audio & Media': ['🎧', 'M4 15v-3a8 8 0 0 1 16 0v3M4 14h3v6H4zM17 14h3v6h-3z'],
  'Maps & 3D': ['🗺️', MAP],
  Productivity: ['📝', PAGE],
  'System & Files': ['🧰', 'M3.5 8h17v11h-17zM9 8V5h6v3M3.5 13h17'],
  'Creative & Retro': ['🎨', 'M15 4l5 5L9 20H4v-5zM12.5 6.5l5 5'],
  Network: ['🌐', `${c(12, 12, 8.5)}M3.5 12h17M12 3.5c-5 5-5 12 0 17M12 3.5c5 5 5 12 0 17`],
  'Radio & Hardware': ['📻', `M4 9h16v11H4zM4 9l12-5${c(15.5, 14.5, 2.5)}M7 13h4M7 16.5h4`],
};

const ICONS = {
  favorites: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9 6.8 19.7l1-5.9L3.5 9.7l5.9-.8z',
  installed: 'M4 4h6.5v6.5H4zM13.5 4H20v6.5h-6.5zM4 13.5h6.5V20H4zM13.5 13.5H20V20h-6.5z',
  discover: `${c(12, 12, 8.5)}M15.5 8.5 13.5 13.5 8.5 15.5 10.5 10.5z`,
  kit: 'M8.5 3h7v4l-2 3v11h-3V10l-2-3zM8.5 7h7M12 12.5v2',
  updates: 'M19.5 12a7.5 7.5 0 1 1-2.3-5.4M19.5 3.5v4.2h-4.2',
  search: `${c(10.5, 10.5, 6)}M15 15l5 5`,
  arrow: 'M4 12h16M13.5 5.5 20 12l-6.5 6.5',
  out: 'M8 5h11v11M18.7 5.3 5 19',
  play: 'M7.5 5v14l11-7z',
  download: 'M12 4v11M7.5 10.5 12 15l4.5-4.5M5 20h14',
  folder: 'M3.5 6.5h6l2 2.5h9v10h-17z',
  repair: 'M14.5 6.5a4 4 0 0 1 5-1.5l-2.7 2.7 1.5 1.5L21 6.5a4 4 0 0 1-5.5 5L8 19a2.1 2.1 0 0 1-3-3l7.5-7.5a4 4 0 0 1 2-2z',
  back: 'M9 6 4 11l5 5M4 11h10a6 6 0 0 1 6 6v2',
  bin: 'M4.5 7h15M9 7V4h6v3M6.5 7l1 13h9l1-13',
  plus: 'M12 5v14M5 12h14',
  maps: MAP,
  voice: 'M9 6a3 3 0 0 1 6 0v5a3 3 0 0 1-6 0zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7',
  picture: 'M3.5 5h17v14h-17zM3.5 16.5l5-5 4 4 3-3 5 5M15.5 9h.01',
  convert: 'M4 8.5h14M14.5 5 18 8.5 14.5 12M20 15.5H6M9.5 12 6 15.5 9.5 19',
  quit: 'M12 3.5v8M7 6.5a7.5 7.5 0 1 0 10 0',
  stop: 'M6.5 6.5h11v11h-11z',
  copy: 'M8.5 8.5H20V20H8.5zM15.5 8.5V4H4v11.5h4.5',
  file: 'M6 3.5h8l4 4v13H6zM14 3.5v4h4',
  sun: `${c(12, 12, 4)}M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6 7 7M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4`,
  moon: 'M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z',
};

export function icon(d) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'glyph');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS(ns, 'path');
  p.setAttribute('d', ICONS[d] ?? d);
  svg.append(p);
  return svg;
}

const look = (m) => APPS[m.id] ?? CATEGORIES[m.category] ?? CATEGORIES['AI & Dev'];
export const appIcon = (m) => icon(look(m)[1]);
export const appEmoji = (m) => look(m)[0];
export const categoryIcon = (name) => icon((CATEGORIES[name] ?? CATEGORIES['AI & Dev'])[1]);
export const categoryEmoji = (name) => (CATEGORIES[name] ?? CATEGORIES['AI & Dev'])[0];
