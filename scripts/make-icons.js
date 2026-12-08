// 트레이/앱 아이콘 PNG 생성 (의존성 없음). node scripts/make-icons.js
// 모양: 서버 랙 두 칸 + 상태 색 점. 상태별 색은 jopo 디자인 토큰.
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const COLORS = {
  ok: [0x00, 0xc8, 0xaa],
  warn: [0xf5, 0xa6, 0x23],
  down: [0xef, 0x4f, 0x4a],
  off: [0x7a, 0x7a, 0x88],
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function encodePng(w, h, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 4 + 1)] = 0;
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// 단위 좌표(0~1)의 도형 → 픽셀 커버리지(슈퍼샘플링)
function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.max(x0 + r, Math.min(x1 - r, x));
  const cy = Math.max(y0 + r, Math.min(y1 - r, y));
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}
function inCircle(x, y, cx, cy, r) { return (x - cx) ** 2 + (y - cy) ** 2 <= r * r; }

function draw(size, color, { background = false } = {}) {
  const SS = 4;
  const out = Buffer.alloc(size * size * 4);
  const body = [0xf5, 0xf5, 0xf8];
  const bg = [0x12, 0x12, 0x1b];
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let acc = [0, 0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const x = (px + (sx + 0.5) / SS) / size;
          const y = (py + (sy + 0.5) / SS) / size;
          let c = null;
          // 상태 점 (오른쪽 아래, 크게) — 테두리는 투명으로 파서 랙과 분리
          const dot = inCircle(x, y, 0.74, 0.74, 0.24);
          const dotRing = inCircle(x, y, 0.74, 0.74, 0.32);
          if (dot) c = color;
          else if (!dotRing) {
            const top = inRoundRect(x, y, 0.06, 0.10, 0.84, 0.42, 0.08);
            const bot = inRoundRect(x, y, 0.06, 0.50, 0.84, 0.82, 0.08);
            const led = inCircle(x, y, 0.20, 0.26, 0.045) || inCircle(x, y, 0.20, 0.66, 0.045);
            const slot = (y > 0.235 && y < 0.285 && x > 0.34 && x < 0.70) || (y > 0.635 && y < 0.685 && x > 0.34 && x < 0.70);
            if ((top || bot) && !led && !slot) c = body;
          }
          if (!c && background && inRoundRect(x, y, 0, 0, 1, 1, 0.2)) c = bg;
          if (c) { acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255; }
        }
      }
      const n = SS * SS;
      const a = acc[3] / n;
      const i = (py * size + px) * 4;
      if (a > 0) {
        out[i] = Math.round(acc[0] / (acc[3] / 255));
        out[i + 1] = Math.round(acc[1] / (acc[3] / 255));
        out[i + 2] = Math.round(acc[2] / (acc[3] / 255));
        out[i + 3] = Math.round(a);
      }
    }
  }
  return encodePng(size, size, out);
}

// 앱 아이콘은 배경 판 위에 아이콘을 안쪽으로 그려야 해서 별도 합성
function drawAppIcon(size) {
  const pad = Math.round(size * 0.16);
  const inner = size - pad * 2;
  const SS = 4;
  const out = Buffer.alloc(size * size * 4);
  const body = [0xf5, 0xf5, 0xf8];
  const bg = [0x12, 0x12, 0x1b];
  const color = COLORS.ok;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const acc = [0, 0, 0, 0];
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const gx = (px + (sx + 0.5) / SS) / size;
          const gy = (py + (sy + 0.5) / SS) / size;
          let c = inRoundRect(gx, gy, 0, 0, 1, 1, 0.22) ? bg : null;
          const x = (gx * size - pad) / inner;
          const y = (gy * size - pad) / inner;
          if (x >= 0 && x <= 1 && y >= 0 && y <= 1) {
            const dot = inCircle(x, y, 0.74, 0.74, 0.24);
            const dotRing = inCircle(x, y, 0.74, 0.74, 0.32);
            if (dot) c = color;
            else if (!dotRing) {
              const top = inRoundRect(x, y, 0.06, 0.10, 0.84, 0.42, 0.08);
              const bot = inRoundRect(x, y, 0.06, 0.50, 0.84, 0.82, 0.08);
              const led = inCircle(x, y, 0.20, 0.26, 0.045) || inCircle(x, y, 0.20, 0.66, 0.045);
              const slot = (y > 0.235 && y < 0.285 && x > 0.34 && x < 0.70) || (y > 0.635 && y < 0.685 && x > 0.34 && x < 0.70);
              if ((top || bot) && !led && !slot) c = body;
            }
          }
          if (c) { acc[0] += c[0]; acc[1] += c[1]; acc[2] += c[2]; acc[3] += 255; }
        }
      }
      const a = acc[3] / (SS * SS);
      const i = (py * size + px) * 4;
      if (a > 0) {
        out[i] = Math.round(acc[0] / (acc[3] / 255));
        out[i + 1] = Math.round(acc[1] / (acc[3] / 255));
        out[i + 2] = Math.round(acc[2] / (acc[3] / 255));
        out[i + 3] = Math.round(a);
      }
    }
  }
  return encodePng(size, size, out);
}

const dir = path.join(__dirname, '..', 'assets');
fs.mkdirSync(dir, { recursive: true });
for (const [name, color] of Object.entries(COLORS)) {
  fs.writeFileSync(path.join(dir, `tray-${name}.png`), draw(16, color));
  fs.writeFileSync(path.join(dir, `tray-${name}@2x.png`), draw(32, color));
}
fs.writeFileSync(path.join(dir, 'icon.png'), drawAppIcon(256));
console.log('icons written to', dir);
