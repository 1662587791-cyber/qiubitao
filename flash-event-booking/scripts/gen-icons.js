// 生成 tabBar 图标：活动（日历）与个人中心（人像）
// 运行：node scripts/gen-icons.js
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const SIZE = 81;

// ---------- 最小 PNG 编码器 ----------
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- SDF 绘制 ----------
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

// 圆角矩形 SDF
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = clamp(px, x0 + r, x1 - r);
  const cy = clamp(py, y0 + r, y1 - r);
  const dx = px - cx, dy = py - cy;
  // 外部区域距离（对角处用角点）
  const ox = Math.max(x0 - px, px - x1);
  const oy = Math.max(y0 - py, py - y1);
  if (ox > 0 && oy > 0) return Math.hypot(ox, oy) - r > 0 ? Math.hypot(ox, oy) - r : Math.hypot(px - cx, py - cy) - r;
  return Math.hypot(dx, dy) - r;
}

// 点在三角形内（用于绘制心形下半尖角）
function inTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

// 圆角矩形填充（返回值 >0 表示在形状内）
function fillRoundRect(px, py, x0, y0, x1, y1, r) {
  return -sdRoundRect(px, py, x0, y0, x1, y1, r);
}

// 圆角矩形描边（返回值 >0 表示落在描边内）
function strokeRoundRect(px, py, x0, y0, x1, y1, r, w) {
  return -(Math.abs(sdRoundRect(px, py, x0, y0, x1, y1, r)) - w / 2);
}

function drawIcon(kind, color) {
  const data = Buffer.alloc(SIZE * SIZE * 4);
  const [R, G, B] = color;
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const px = x + 0.5, py = y + 0.5;
      // coverage = 各形状并集
      const shapes = [];
      if (kind === 'activity') {
        // 日历：外框 + 表头分隔线 + 顶部两枚装订环 + 日期点阵
        shapes.push(strokeRoundRect(px, py, 15, 19, 66, 68, 6, 4));
        shapes.push(fillRoundRect(px, py, 17, 30, 64, 34, 2));
        shapes.push(fillRoundRect(px, py, 26, 10, 31, 27, 2.5));
        shapes.push(fillRoundRect(px, py, 50, 10, 55, 27, 2.5));
        for (const cx of [28, 40.5, 53]) {
          for (const cy of [46, 58]) shapes.push(3.1 - Math.hypot(px - cx, py - cy));
        }
      } else {
        // 人像：头 + 肩部半圆
        shapes.push(13.5 + 0.5 - Math.hypot(px - 40.5, py - 21.5));
        if (py <= 60) shapes.push(26 + 0.5 - Math.hypot(px - 40.5, py - 60));
      }
      let cov = 0;
      for (const s of shapes) cov = Math.max(cov, clamp(s, 0, 1));
      const i = (y * SIZE + x) * 4;
      data[i] = R; data[i + 1] = G; data[i + 2] = B;
      data[i + 3] = Math.round(cov * 255);
    }
  }
  return data;
}

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

const outDir = path.join(__dirname, '..', 'assets', 'icons');
fs.mkdirSync(outDir, { recursive: true });
// 激活态统一为品牌主色粉（与后台管理端一致），未选中为柔和灰
const jobs = [
  ['activity.png', '#9aa0a6', 'activity'],
  ['activity-active.png', '#B44C7D', 'activity'],
  ['profile.png', '#9aa0a6', 'profile'],
  ['profile-active.png', '#B44C7D', 'profile'],
];
for (const [name, hex, kind] of jobs) {
  const png = encodePNG(SIZE, SIZE, drawIcon(kind, hexToRgb(hex)));
  fs.writeFileSync(path.join(outDir, name), png);
  console.log('written', name, png.length, 'bytes');
}
