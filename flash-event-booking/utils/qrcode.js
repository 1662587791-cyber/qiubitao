// 二维码生成封装：底层使用经验证的 qrcode-generator（MIT，见 qrcode-lib.js）。
// 之前的手写实现格式信息位布局有误，标准扫码器（含微信）无法识别，已整体替换。
// 对外保持 create(text) / drawToCanvas(canvas, text, sizePx) 接口不变。

const qrcodeLib = require('./qrcode-lib.js');

// 纠错级别 M，自动选择最合适的版本；typeNumber=0 表示自动
function create(text) {
  const qr = qrcodeLib(0, 'M');
  qr.addData(String(text));
  qr.make();
  return {
    moduleCount: qr.getModuleCount(),
    isDark: (r, c) => qr.isDark(r, c),
  };
}

// 在 canvas(type=2d) 上绘制二维码（含 4 模块静区，提升识别率）
function drawToCanvas(canvas, text, sizePx) {
  const qr = create(text);
  const count = qr.moduleCount;
  const info = wx.getWindowInfo ? wx.getWindowInfo() : { pixelRatio: 2 };
  const dpr = Math.max(info.pixelRatio || 2, 1);
  canvas.width = sizePx * dpr;
  canvas.height = sizePx * dpr;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.scale(dpr, dpr);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sizePx, sizePx);
  const quiet = 4;
  const scale = sizePx / (count + quiet * 2);
  ctx.fillStyle = '#1f2329';
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, Math.ceil(scale), Math.ceil(scale));
      }
    }
  }
  return qr;
}

module.exports = { create, drawToCanvas };
