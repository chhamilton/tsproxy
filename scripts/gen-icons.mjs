import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type None
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// Signed distance functions in 0..32 logical space
function sdCircle(px, py, cx, cy, r) {
  return Math.hypot(px - cx, py - cy) - r;
}

function sdSegment(px, py, x1, y1, x2, y2, halfWidth) {
  const vx = x2 - x1;
  const vy = y2 - y1;
  const wx = px - x1;
  const wy = py - y1;
  const lenSq = vx * vx + vy * vy;
  const t = lenSq > 0 ? Math.max(0, Math.min(1, (wx * vx + wy * vy) / lenSq)) : 0;
  const cx = x1 + t * vx;
  const cy = y1 + t * vy;
  return Math.hypot(px - cx, py - cy) - halfWidth;
}

function sdRoundedBox(px, py, x, y, w, h, r) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hx = w / 2 - r;
  const hy = h / 2 - r;
  const dx = Math.abs(px - cx) - hx;
  const dy = Math.abs(py - cy) - hy;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
}

// Layer helpers: each shape maps (x, y) -> signed distance (<= 0 is inside)
function circle(cx, cy, r, rgb, alpha = 1) {
  return { rgb, alpha, dist: (x, y) => sdCircle(x, y, cx, cy, r) };
}

function polyline(points, strokeWidth, rgb, alpha = 1) {
  const hw = strokeWidth / 2;
  return {
    rgb,
    alpha,
    dist: (x, y) => {
      let d = Infinity;
      for (let i = 0; i < points.length - 1; i++) {
        const [x1, y1] = points[i];
        const [x2, y2] = points[i + 1];
        const sd = sdSegment(x, y, x1, y1, x2, y2, hw);
        if (sd < d) d = sd;
      }
      return d;
    },
  };
}

function roundedRectFill(x, y, w, h, r, rgb, alpha = 1) {
  return { rgb, alpha, dist: (px, py) => sdRoundedBox(px, py, x, y, w, h, r) };
}

function roundedRectStroke(x, y, w, h, r, strokeWidth, rgb, alpha = 1) {
  const hw = strokeWidth / 2;
  return { rgb, alpha, dist: (px, py) => Math.abs(sdRoundedBox(px, py, x, y, w, h, r)) - hw };
}

// 4x4 supersampled premultiplied RGBA rasterizer in 0..32 coordinate space
function renderLayers(size, layers, opts = {}) {
  const rgba = Buffer.alloc(size * size * 4);
  const ss = 4;
  const hasPad =
    typeof opts.artworkPx === "number" && typeof opts.logicalSpan === "number";
  const scale = hasPad ? opts.logicalSpan / opts.artworkPx : 32 / size;
  const halfCanvas = size / 2;
  const aaWidth = Math.max(scale * 0.28, 0.04);
  const invSamples = 1 / (ss * ss);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let accR = 0;
      let accG = 0;
      let accB = 0;
      let accA = 0;

      for (let sy = 0; sy < ss; sy++) {
        const y = hasPad
          ? 16 + (py + (sy + 0.5) / ss - halfCanvas) * scale
          : (py + (sy + 0.5) / ss) * scale;
        for (let sx = 0; sx < ss; sx++) {
          const x = hasPad
            ? 16 + (px + (sx + 0.5) / ss - halfCanvas) * scale
            : (px + (sx + 0.5) / ss) * scale;
          let sr = 0;
          let sg = 0;
          let sb = 0;
          let sa = 0;

          for (let i = 0; i < layers.length; i++) {
            const layer = layers[i];
            const d = layer.dist(x, y);
            const cov = Math.max(0, Math.min(1, 0.5 - d / aaWidth));
            if (cov <= 0) continue;
            const a = cov * layer.alpha;
            const inv = 1 - a;
            sr = (layer.rgb[0] / 255) * a + sr * inv;
            sg = (layer.rgb[1] / 255) * a + sg * inv;
            sb = (layer.rgb[2] / 255) * a + sb * inv;
            sa = a + sa * inv;
          }

          accR += sr;
          accG += sg;
          accB += sb;
          accA += sa;
        }
      }

      const avgA = accA * invSamples;
      if (avgA <= 0) continue;
      const idx = (py * size + px) * 4;
      rgba[idx] = Math.min(255, Math.round((accR * invSamples * 255) / avgA));
      rgba[idx + 1] = Math.min(255, Math.round((accG * invSamples * 255) / avgA));
      rgba[idx + 2] = Math.min(255, Math.round((accB * invSamples * 255) / avgA));
      rgba[idx + 3] = Math.min(255, Math.round(avgA * 255));
    }
  }

  return encodePng(size, size, rgba);
}

// Color palette
const DARK_BG = [15, 23, 42]; // #0f172a
const WHITE = [248, 250, 252]; // #f8fafc
const PURE_WHITE = [255, 255, 255]; // #ffffff
const SLATE = [100, 116, 139]; // #64748b
const SOFT_SLATE = [148, 163, 184]; // #94a3b8 (G1 alert @ 0.70, app icon secondary node)
const SKY = [14, 165, 233]; // #0ea5e9
const CYAN = [56, 189, 248]; // #38bdf8
const ROYAL_BLUE = [59, 130, 246]; // #3b82f6
const GREEN = [22, 163, 74]; // #16a34a
const INDIGO = [99, 102, 241]; // #6366f1
const MAGENTA = [192, 38, 211]; // #c026d3 (C2 Exit Node)
const AMBER = [217, 119, 6]; // #d97706 (conflict hub)

function buildAppIconLayers(borderRgb, upperNodeRgb, lowerNodeRgb) {
  return [
    roundedRectFill(1.5, 1.5, 29, 29, 7, DARK_BG, 1),
    roundedRectStroke(1.5, 1.5, 29, 29, 7, 1.8, borderRgb, 1),
    polyline(
      [
        [6.5, 16],
        [13.5, 16],
        [19, 10.5],
        [22.5, 10.5],
      ],
      2.6,
      WHITE,
      1
    ),
    polyline(
      [
        [13.5, 16],
        [19, 21.5],
        [22.5, 21.5],
      ],
      2.6,
      WHITE,
      1
    ),
    circle(23.8, 10.5, 2.9, upperNodeRgb, 1),
    circle(23.8, 21.5, 2.9, lowerNodeRgb, 1),
  ];
}

function fullYBridgeLayers(rgb, alpha = 1, strokeW = 3.0, nodeR = 3.8) {
  return [
    polyline(
      [
        [3, 16],
        [11.5, 16],
        [18.5, 9],
        [23.5, 9],
      ],
      strokeW,
      rgb,
      alpha
    ),
    polyline(
      [
        [11.5, 16],
        [18.5, 23],
        [23.5, 23],
      ],
      strokeW,
      rgb,
      alpha
    ),
    circle(25, 9, nodeR, rgb, alpha),
    circle(25, 23, nodeR, rgb, alpha),
  ];
}

const MODE_ICON_LAYERS = {
  default: fullYBridgeLayers(SLATE, 1.0, 3.0, 3.8),
  direct: [
    polyline(
      [
        [11.5, 16],
        [18.5, 9],
        [23.5, 9],
      ],
      2.6,
      SLATE,
      0.34
    ),
    circle(25, 9, 3.4, SLATE, 0.34),
    polyline(
      [
        [3, 16],
        [11.5, 16],
        [18.5, 23],
        [23.5, 23],
      ],
      3.2,
      SKY,
      1
    ),
    circle(25, 23, 4.0, SKY, 1),
  ],
  tailnet: [
    polyline(
      [
        [11.5, 16],
        [18.5, 23],
        [23.5, 23],
      ],
      2.6,
      SLATE,
      0.34
    ),
    circle(25, 23, 3.4, SLATE, 0.34),
    polyline(
      [
        [3, 16],
        [11.5, 16],
        [18.5, 9],
        [23.5, 9],
      ],
      3.2,
      GREEN,
      1
    ),
    circle(25, 9, 4.0, GREEN, 1),
  ],
  combined: fullYBridgeLayers(INDIGO, 1.0, 3.2, 4.0),
  "combined-conflict": [
    ...fullYBridgeLayers(INDIGO, 1.0, 3.2, 4.0),
    circle(11.5, 16, 4.9, PURE_WHITE, 1),
    circle(11.5, 16, 3.7, AMBER, 1),
  ],
  exit_node: [
    polyline(
      [
        [11.5, 16],
        [18.5, 23],
        [23.5, 23],
      ],
      2.6,
      SLATE,
      0.34
    ),
    circle(25, 23, 3.4, SLATE, 0.34),
    polyline(
      [
        [3, 16],
        [11.5, 16],
        [26, 5.5],
      ],
      3.2,
      MAGENTA,
      1
    ),
    polyline(
      [
        [18.8, 5.5],
        [26, 5.5],
        [26, 12.7],
      ],
      3.1,
      MAGENTA,
      1
    ),
  ],
  // G1 Soft Slate @ 70% intact Y-Bridge for alert badges (!, LOCK, OVR)
  alert: fullYBridgeLayers(SOFT_SLATE, 0.7, 3.0, 3.8),
};

// 1. IWA App icons (dark slate squircle, cyan border & upper node, soft slate lower node)
const iwaDir = path.join(rootDir, "packages/iwa/public/icons");
fs.mkdirSync(iwaDir, { recursive: true });
const iwaLayers = buildAppIconLayers(CYAN, CYAN, SOFT_SLATE);
for (const size of [16, 48, 128, 192, 512]) {
  fs.writeFileSync(path.join(iwaDir, `icon-${size}.png`), renderLayers(size, iwaLayers));
}

// 2. Extension Store / Extensions page / Notifications icons
const extDir = path.join(rootDir, "packages/extension/public/icons");
fs.mkdirSync(extDir, { recursive: true });
const extLayers = buildAppIconLayers(ROYAL_BLUE, GREEN, SKY);
for (const size of [16, 48, 128]) {
  fs.writeFileSync(path.join(extDir, `icon-${size}.png`), renderLayers(size, extLayers));
}

// 3. Extension toolbar dynamic per-mode icons (transparent background, crisp 16x16 & 32x32)
const modesDir = path.join(extDir, "modes");
fs.mkdirSync(modesDir, { recursive: true });
for (const [key, layers] of Object.entries(MODE_ICON_LAYERS)) {
  for (const size of [16, 32]) {
    fs.writeFileSync(path.join(modesDir, `${key}-${size}.png`), renderLayers(size, layers));
  }
}

// 4. Chrome Web Store listing icon (128x128 canvas, 96x96 artwork + 16px transparent border)
const cwsDir = path.join(rootDir, "assets/cws");
fs.mkdirSync(cwsDir, { recursive: true });
fs.writeFileSync(
  path.join(cwsDir, "store-icon-128.png"),
  renderLayers(128, extLayers, { artworkPx: 96, logicalSpan: 30.8 })
);

console.log(
  `Generated Y-Bridge icons: IWA (5), Extension app (3), Extension mode icons (${Object.keys(MODE_ICON_LAYERS).length * 2}), and CWS store icon (1).`
);
