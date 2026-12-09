// 服务端数据层 V1.0：MySQL 业务表独立读写，不使用全量覆盖写入。
// 所有函数返回 Promise<{ data, error }>，不抛异常；不提供 JSON 文件降级路径。
//
// V1.0 关键修复：
//   P0 并发超卖：名额/库存用事务内原子 UPDATE（booked < capacity / sold < quantity 守卫）
//   P0 重复预约：bookings.dup_key 唯一约束（取消后置 NULL，资格释放）
//   P0 身份认证：用户令牌（lib/tokens），uid 只能来自服务端校验后的令牌
//   P0 数据隔离：addresses 按 uid 隔离；用户接口 uid 一律取自令牌
//   P1 支付幂等：payment_events 唯一键 + INSERT IGNORE，状态变更用守卫式 UPDATE
//   P1 身份证：AES-256-GCM 加密存储（lib/idcard），接口输出脱敏
//   P1 全量读写：列表查询按条件走索引，不再整库加载
//   P1 扫描任务：sweepBookings 由 server.js 定时调用，移出请求路径
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const db = require('./db');
const wxpay = require('./wechatpay');
const idcard = require('./idcard');
const tokens = require('./tokens');
// 上传图片落盘目录（小程序 <image> 对超大 base64 data URL 渲染不可靠，统一存为文件、接口返回 URL）
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
const THUMB_DIR = path.join(UPLOAD_DIR, 'thumbs'); // 小尺寸缩略图：真机预览不走网络域名校验，base64 直接渲染

const IMG_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };

// ---------- 业务错误标记（在事务中抛出，外层转成 { error } 返回） ----------
class BizError extends Error {
  constructor(code, message) {
    super(message || code);
    this.biz = { code, message: message || code };
  }
}
function failOf(e) {
  if (e && e.biz) return { data: null, error: e.biz };
  throw e;
}

// ---------- 管理员账号安全 ----------
// V1.0：初始密码不再使用固定值 888888 —— 全新初始化时随机生成（或用环境变量
// ADMIN_INITIAL_PASSWORD 指定），只在首次启动时打印一次；数据库只存 scrypt 哈希。
const DEFAULT_ADMIN_ACCOUNT = 'admin';
const ADMIN_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 管理端登录有效期 12 小时

function safeEqual(a, b) {
  const left = Buffer.from(String(a == null ? '' : a));
  const right = Buffer.from(String(b == null ? '' : b));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 32);
  return 'scrypt$' + salt.toString('hex') + '$' + hash.toString('hex');
}

// 兼容历史明文密码：登录成功后由 ensureMetaRow 统一升级为 scrypt 哈希。
function verifyPassword(password, stored) {
  const value = String(stored || '');
  if (value.startsWith('scrypt$')) {
    const parts = value.split('$');
    if (parts.length !== 3) return false;
    try {
      const salt = Buffer.from(parts[1], 'hex');
      const expected = Buffer.from(parts[2], 'hex');
      if (!salt.length || !expected.length) return false;
      return crypto.timingSafeEqual(crypto.scryptSync(String(password), salt, expected.length), expected);
    } catch (e) {
      return false;
    }
  }
  return safeEqual(password, value);
}

function b64url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function unb64url(str) {
  return Buffer.from(String(str).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

// ---------- 管理端令牌（HMAC 无状态令牌，密钥绑定账号+密码哈希） ----------
function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (fallback || 0);
}

async function getMetaRow() {
  const rows = await db.query(
    'SELECT id, seeded_at, admin_password, admin_account, server_secret FROM meta WHERE id = 1'
  );
  return rows[0] || null;
}

function adminKeyFromMeta(meta) {
  return (
    String(meta.admin_account || '') +
    '|' +
    String(meta.admin_password || '') +
    '|' +
    String(num(meta.seeded_at))
  );
}

function credentialFingerprint(meta) {
  return crypto.createHash('sha256').update(adminKeyFromMeta(meta)).digest('hex').slice(0, 16);
}

function issueAdminToken(meta) {
  const now = Date.now();
  const payload = {
    a: String(meta.admin_account || ''),
    v: credentialFingerprint(meta),
    iat: now,
    exp: now + ADMIN_TOKEN_TTL_MS,
  };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', adminKeyFromMeta(meta)).update(body).digest());
  return body + '.' + sig;
}

async function verifyAdminToken(token) {
  const meta = await getMetaRow();
  if (!meta) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录管理账号' } };
  const value = String(token || '');
  const parts = value.split('.');
  if (parts.length !== 2) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录管理账号' } };
  const expected = b64url(crypto.createHmac('sha256', adminKeyFromMeta(meta)).update(parts[0]).digest());
  if (!safeEqual(parts[1], expected)) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已失效，请重新登录' } };
  }
  let payload = null;
  try {
    payload = JSON.parse(unb64url(parts[0]).toString('utf8'));
  } catch (e) {}
  if (!payload || payload.a !== meta.admin_account || !safeEqual(payload.v, credentialFingerprint(meta))) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已失效，请重新登录' } };
  }
  if (!Number.isFinite(payload.exp) || Date.now() > payload.exp) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } };
  }
  return { data: { account: meta.admin_account }, error: null };
}

// 空库 / 老库元数据归一：补默认账号；V1.0 新库生成随机初始密码；老库明文密码升级为哈希。
async function ensureMetaRow() {
  const meta = await getMetaRow();
  if (!meta) {
    const initial =
      String(process.env.ADMIN_INITIAL_PASSWORD || '').trim() ||
      crypto.randomBytes(9).toString('base64url'); // 12 位随机密码
    await db.exec(
      'INSERT INTO meta (id, seeded_at, admin_password, admin_account, server_secret) VALUES (1, ?, ?, ?, ?)',
      [Date.now(), hashPassword(initial), DEFAULT_ADMIN_ACCOUNT, crypto.randomBytes(32).toString('hex')]
    );
    console.log('==========================================================');
    console.log('  初始管理员账号：admin');
    console.log('  初始管理员密码：' + initial + '   （仅本次启动打印，请立即登录并修改）');
    console.log('==========================================================');
    return;
  }
  if (!String(meta.admin_password || '').startsWith('scrypt$')) {
    await db.exec('UPDATE meta SET admin_password = ? WHERE id = 1', [hashPassword(String(meta.admin_password || ''))]);
    console.log('[mysql] 管理员密码已升级为 scrypt 哈希存储');
  }
}

// ---------- 图片处理 ----------
// 用 ImageMagick 生成 600px 缩略图（仅用于真机预览的 base64 内联；失败不影响主流程）
function makeThumb(savedUrl) {
  try {
    if (!fs.existsSync(THUMB_DIR)) fs.mkdirSync(THUMB_DIR, { recursive: true });
    const src = path.join(UPLOAD_DIR, path.basename(savedUrl));
    const dest = path.join(THUMB_DIR, path.basename(savedUrl).replace(/\.[^.]+$/, '.jpg'));
    execFileSync('magick', [src, '-resize', '600x600>', '-quality', '70', dest], { stdio: 'ignore' });
  } catch (e) {
    // 未安装 ImageMagick 时降级：小程序使用 http 图片地址（需合法域名）
  }
}

// 返回带 base64 缩略图的记录：真机预览时网络图片受域名校验拦截，base64 不走网络可直接渲染
function withImageData(obj) {
  if (!obj || typeof obj.image !== 'string' || !obj.image.startsWith('/uploads/')) return obj;
  try {
    const thumb = path.join(THUMB_DIR, path.basename(obj.image).replace(/\.[^.]+$/, '.jpg'));
    if (fs.existsSync(thumb)) {
      const buf = fs.readFileSync(thumb);
      if (buf.length < 300 * 1024) {
        return Object.assign({}, obj, { imageData: 'data:image/jpeg;base64,' + buf.toString('base64') });
      }
    }
  } catch (e) {}
  return obj;
}

// 图片魔数校验（P2）：防止把可执行文件/HTML 伪装成图片上传
function sniffImage(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}

const MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8MB

// 把 data:image/...;base64,xxx 落盘为文件，返回可访问路径 /uploads/<name>；非法内容返回 null
function saveDataUrlImage(dataUrl, prefix) {
  const m = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return null;
  if (buf.length > MAX_IMAGE_BYTES) return null; // 尺寸上限
  const sniffed = sniffImage(buf);
  if (!sniffed || sniffed !== m[1].replace('jpg', 'jpeg')) return null; // 魔数与声明 MIME 不符
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) + (IMG_EXT[m[1]] || '.png');
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  const saved = '/uploads/' + name;
  makeThumb(saved);
  return saved;
}

// 图片字段入库前归一化：base64 → 文件路径，其余（http/已有路径）原样返回
function normalizeImageField(image, prefix) {
  if (typeof image === 'string' && image.startsWith('data:image/')) {
    const saved = saveDataUrlImage(image, prefix);
    if (saved) return saved;
  }
  return image;
}

// 头像只接受可长期访问的图片地址：站点 /uploads|/assets 路径或 http(s) 外链。
// 微信 chooseAvatar 返回的 http://tmp/...、wxfile://... 是本机临时文件地址，换设备/重启即失效，不能入库。
function isUsableImageUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  if (/^\/(uploads|assets)\//.test(value)) return true;
  if (/^data:image\//i.test(value)) return true; // 会在 normalizeAvatar 中落盘转换
  return /^https?:\/\//i.test(value) && !/^https?:\/\/(tmp|store)\//i.test(value);
}

// 头像入库前归一：base64 → /uploads/avatar_xxx；临时路径等无效文本直接丢弃
function normalizeAvatar(value) {
  if (typeof value !== 'string') return '';
  if (!value) return '';
  const saved = normalizeImageField(value, 'avatar');
  return isUsableImageUrl(saved) ? saved : '';
}

function genId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// ---------- 微信支付 ----------
// 未支付订单保留时长：超时自动关闭并释放名额/库存
const PAY_EXPIRE_MS = 15 * 60 * 1000;

// 商户订单号（≤32 位，全局唯一）：FEB + base36 时间戳 + 8 位随机
function genOutTradeNo() {
  return ('FEB' + Date.now().toString(36) + crypto.randomBytes(5).toString('hex')).slice(0, 32).toUpperCase();
}

// 商户退款单号（≤32 位）
function genOutRefundNo(bookingId) {
  return ('R' + bookingId.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12) + Date.now().toString(36) + crypto.randomBytes(3).toString('hex')).slice(0, 32).toUpperCase();
}

// 订单金额（元）→ 分（整数，回调与下单统一用分）
function priceToFen(price) {
  return Math.round(Number(price) * 100);
}

// 支付事件流水：payment_events 的 (event_type, transaction_id, out_refund_no) 唯一键
// 由数据库保证幂等；INSERT IGNORE 返回 affectedRows=0 即重复事件。
function isDupEvent(e) {
  return db.isDupEntryError(e) || (e && e.code === 'ER_DUP_ENTRY');
}

// 退款状态主动同步节流（回调可能延迟或丢失，按退款单号限频查单收敛状态）
const REFUND_SYNC_INTERVAL_MS = 30 * 1000;
const lastRefundSyncAt = new Map(); // outRefundNo -> 上次查询时间（仅内存，重启后重新查）

// ---------- 名额/库存原子操作（P0 核心） ----------
// 占用：事务内守卫式 UPDATE，affectedRows=1 表示占用成功，0 表示名额不足/已售罄
async function takeSlotQuota(tx, slotId) {
  const r = await tx.exec(
    'UPDATE slots SET booked = booked + 1 WHERE id = ? AND booked < capacity',
    [slotId]
  );
  return r.affectedRows === 1;
}
async function takePackageQuota(tx, packageId) {
  const r = await tx.exec(
    'UPDATE packages SET sold = sold + 1 WHERE id = ? AND sold < quantity',
    [packageId]
  );
  return r.affectedRows === 1;
}

// 释放订单占用的时段名额与套餐库存（取消 / 超时关闭 / 超时未核销作废 / 退款共用）。
// 注意：套餐按订单快照 packageId 匹配；若管理端删除过套餐，库存无法回退时仅告警（与历史行为一致）。
async function releaseBookingQuota(tx, booking) {
  if (booking.slot_id) {
    await tx.exec('UPDATE slots SET booked = booked - 1 WHERE id = ? AND booked > 0', [booking.slot_id]);
  }
  if (booking.package_id) {
    const r = await tx.exec('UPDATE packages SET sold = sold - 1 WHERE id = ? AND sold > 0', [booking.package_id]);
    if (r.affectedRows === 0) {
      const exists = await tx.query('SELECT id FROM packages WHERE id = ?', [booking.package_id]);
      if (!exists.length) {
        console.warn('[store] 释放名额：订单套餐已不存在（可能被删除重建），套餐库存未回退 booking=' + booking.id + ' packageId=' + booking.package_id);
      }
    }
  }
}

// 防重复预约唯一键：地区|日期|时段|身份证哈希（取消后置 NULL，资格即释放）
function buildDupKey(regionId, date, timeLabel, normalizedId) {
  return [regionId, date, timeLabel, idcard.idHash(normalizedId)].join('|');
}

// ---------- 订单状态迁移（守卫式 UPDATE） ----------
async function markBookingPaid(tx, booking, transactionId, payAt) {
  const r = await tx.exec(
    "UPDATE bookings SET pay_status = 'paid', pay_at = ?, transaction_id = ? WHERE id = ? AND pay_status = 'unpaid'",
    [payAt, transactionId || '', booking.id]
  );
  return r.affectedRows === 1;
}

// 关闭未支付订单：核销码作废 + 释放名额 + canceled 标记（不产生退款记录，因为未收款）
async function closeUnpaidBookingTx(tx, booking, reason) {
  const now = Date.now();
  const r = await tx.exec(
    "UPDATE bookings SET canceled = 1, canceled_at = ?, qr_payload = '', qr_voided_at = ?, close_reason = ? WHERE id = ? AND canceled = 0",
    [now, now, reason || 'PAY_TIMEOUT', booking.id]
  );
  if (r.affectedRows === 1) {
    await releaseBookingQuota(tx, booking);
    return true;
  }
  return false;
}

// 记录支付/退款事件（幂等：唯一键冲突视为已记录）
async function recordPayEvent(tx, ev) {
  await tx.exec(
    `INSERT IGNORE INTO payment_events (out_trade_no, transaction_id, out_refund_no, event_type, payload, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [
      ev.outTradeNo || '',
      ev.transactionId || '',
      ev.outRefundNo || '',
      ev.eventType || '',
      ev.payload ? JSON.stringify(ev.payload) : null,
      Date.now(),
    ]
  );
}

// ---------- 定时扫描（P1：移出请求路径，由 server.js 定时调用） ----------
// 统一扫描：先同步退款状态（回调兜底），再关超时未支付订单，最后作废超时未核销订单
async function syncPendingRefunds() {
  if (!wxpay.enabled()) return;
  const pending = await db.query(
    'SELECT id, out_trade_no, transaction_id, out_refund_no, price FROM bookings WHERE refund_pending = 1 AND refunded = 0 AND out_refund_no IS NOT NULL'
  );
  const now = Date.now();
  for (const bk of pending) {
    const last = lastRefundSyncAt.get(bk.out_refund_no) || 0;
    if (now - last < REFUND_SYNC_INTERVAL_MS) continue;
    lastRefundSyncAt.set(bk.out_refund_no, now);
    const q = await wxpay.queryRefund(bk.out_refund_no);
    if (q.error) continue;
    const status = String(q.data.refundStatus || '').toUpperCase();
    if (status === 'SUCCESS') {
      await db.withTransaction(async (tx) => {
        const r = await tx.exec(
          'UPDATE bookings SET refunded = 1, refund_amount = price, refunded_at = ?, refund_pending = 0 WHERE id = ? AND refunded = 0',
          [Date.now(), bk.id]
        );
        if (r.affectedRows === 1) {
          await recordPayEvent(tx, { outTradeNo: bk.out_trade_no, transactionId: bk.transaction_id, outRefundNo: bk.out_refund_no, eventType: 'REFUND_QUERY_SUCCESS', payload: q.data });
        }
      }).catch((e) => console.error('[store] 退款同步失败：' + e.message));
    } else if (status === 'ABNORMAL' || status === 'CLOSED') {
      await db.withTransaction(async (tx) => {
        await tx.exec('UPDATE bookings SET refund_pending = 0 WHERE id = ?', [bk.id]);
        await recordPayEvent(tx, { outTradeNo: bk.out_trade_no, transactionId: bk.transaction_id, outRefundNo: bk.out_refund_no, eventType: 'REFUND_QUERY_' + status, payload: q.data });
      }).catch((e) => console.error('[store] 退款同步失败：' + e.message));
    }
  }
}

// 未支付超时扫描：pay_expire_at 已过且未支付 → 主动查微信（防止“已支付但通知延迟”误关单）→ 未支付则关闭
async function sweepPayTimeout() {
  const now = Date.now();
  const expired = await db.query(
    "SELECT id, uid, slot_id, package_id, out_trade_no, transaction_id, price, pay_expire_at FROM bookings WHERE pay_status = 'unpaid' AND canceled = 0 AND refunded = 0 AND pay_expire_at IS NOT NULL AND pay_expire_at <= ?",
    [now]
  );
  for (const bk of expired) {
    let paidOnWechat = false;
    if (wxpay.enabled() && bk.out_trade_no) {
      const q = await wxpay.queryOrder(bk.out_trade_no);
      if (!q.error && q.data.tradeState === 'SUCCESS' && Number(q.data.amountTotal) === priceToFen(bk.price)) {
        await db.withTransaction(async (tx) => {
          if (await markBookingPaid(tx, bk, q.data.transactionId || bk.transaction_id || '', now)) {
            await recordPayEvent(tx, { outTradeNo: bk.out_trade_no, transactionId: q.data.transactionId || '', outRefundNo: '', eventType: 'QUERY_SUCCESS', payload: q.data });
          }
        }).catch((e) => console.error('[store] 超时扫描支付同步失败：' + e.message));
        paidOnWechat = true;
      }
    }
    if (!paidOnWechat) {
      await db.withTransaction(async (tx) => {
        await closeUnpaidBookingTx(tx, bk, 'PAY_TIMEOUT');
      }).catch((e) => console.error('[store] 超时关单失败：' + e.message));
    }
  }
}

// 超时未核销作废扫描：预约时段已结束仍未核销的订单直接作废（canceled），归入「已取消」分栏；
// 已支付订单不自动退款（钱已收，由管理员后台手动退款兜底，防止意外）；
// 作废同时释放时段名额与套餐占用（未核销不继续占位）。
async function sweepExpiredBookings() {
  const rows = await db.query(
    "SELECT id, uid, slot_id, package_id, date, time_label, pay_status, qr_payload FROM bookings WHERE status = 'booked' AND canceled = 0 AND refunded = 0"
  );
  const now = Date.now();
  for (const bk of rows) {
    if (!slotEnded(bk.date, bk.time_label)) continue;
    await db.withTransaction(async (tx) => {
      const r = await tx.exec(
        "UPDATE bookings SET canceled = 1, canceled_at = ?, close_reason = 'CHECKIN_EXPIRED_VOID', qr_payload = CASE WHEN qr_payload <> '' THEN '' ELSE qr_payload END, qr_voided_at = CASE WHEN qr_payload <> '' THEN ? ELSE qr_voided_at END WHERE id = ? AND canceled = 0",
        [now, now, bk.id]
      );
      if (r.affectedRows === 1) await releaseBookingQuota(tx, bk);
    }).catch((e) => console.error('[store] 超时作废失败：' + e.message));
  }
}

let sweeping = false;
async function sweepBookings() {
  if (sweeping) return;
  sweeping = true;
  try {
    await syncPendingRefunds();
    await sweepPayTimeout();
    await sweepExpiredBookings();
    await tokens.cleanupExpired();
  } catch (e) {
    console.error('[store] 扫描任务异常：' + e.message);
  } finally {
    sweeping = false;
  }
}

// ---------- 时间与格式工具 ----------
function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

// 毫秒时间戳 → 本地可读时间；内部仍存 BIGINT，接口/后台展示统一用这个格式
function formatTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  return (
    d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
  );
}

function dateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) ;
}

function todayStr() {
  return dateStr(0);
}

// 核销码校验值（由预约 id 派生，4 位数字）——仅兼容历史 FEB|... 格式二维码
function qrChecksum(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return (h % 9000) + 1000;
}

// 时间段文案归一：兼容 - – — ~ ～ 等连接符与个位小时，统一为 HH:MM-HH:MM（半角连字符）
function normalizeTimeLabel(raw) {
  const m = /^\s*(\d{1,2}):(\d{2})\s*[-–—~～]\s*(\d{1,2}):(\d{2})\s*$/.exec(String(raw || ''));
  if (!m) return '';
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4]);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return '';
  const p = (n) => (n < 10 ? '0' + n : String(n));
  const start = p(sh) + ':' + m[2];
  const end = p(eh) + ':' + m[4];
  if (start === end) return '';
  return start + '-' + end;
}

// 预约时段的绝对时间窗口（北京时间 UTC+8）：date=YYYY-MM-DD，timeLabel=HH:MM-HH:MM
function slotWindowMs(date, timeLabel) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const label = normalizeTimeLabel(timeLabel);
  if (!d || !label) return null;
  const t = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(label);
  const startMin = Number(t[1]) * 60 + Number(t[2]);
  const endMin = Number(t[3]) * 60 + Number(t[4]);
  if (startMin === endMin) return null;
  const dayMs = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  const beijingOffset = 8 * 60 * 60 * 1000;
  const start = dayMs + startMin * 60 * 1000 - beijingOffset;
  let end = dayMs + endMin * 60 * 1000 - beijingOffset;
  if (end <= start) end += 24 * 60 * 60 * 1000; // 跨零点时段
  return { start, end };
}

function slotStartMs(date, timeLabel) {
  const w = slotWindowMs(date, timeLabel);
  return w ? w.start : 0;
}

// 时段是否已结束：以该时段结束时刻为准（系统自动识别过期，无需人工标记）
function slotEnded(date, timeLabel) {
  const w = slotWindowMs(date, timeLabel);
  if (!w) return false;
  return Date.now() >= w.end;
}

// 核销窗口：open=时段内可核销，upcoming=未到时段，expired=时段已结束，invalid=时段信息异常
function checkInPhase(date, timeLabel) {
  const w = slotWindowMs(date, timeLabel);
  if (!w) return 'invalid';
  const now = Date.now();
  if (now < w.start) return 'upcoming';
  if (now >= w.end) return 'expired';
  return 'open';
}

// 姓名必须为至少两位汉字（前后端统一约束，防止绕过前端提交）
function isValidChineseName(name) {
  return /^[\u4e00-\u9fa5]{2,}$/.test(String(name || '').trim());
}

// ---------- 活动窗口 ----------
// 后台填写的开放时间：datetime-local（YYYY-MM-DDTHH:mm）或毫秒时间戳；空值表示不限制。
function parseWindowInput(value) {
  if (value === '' || value === null || value === undefined) return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  const s = String(value).trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (!m) return NaN;
  const ms = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0)).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

// 预约开放窗口状态：unlimited（未设置）| upcoming（未开始）| open（进行中）| ended（已结束）
function bookingWindowState(banner) {
  const now = Date.now();
  const start = Number(banner && banner.startAt) || 0;
  const end = Number(banner && banner.endAt) || 0;
  if (!start && !end) return 'unlimited';
  if (start && now < start) return 'upcoming';
  if (end && now > end) return 'ended';
  return 'open';
}

function decorateBanner(banner) {
  const withImg = withImageData(banner);
  const state = bookingWindowState(withImg);
  return Object.assign({}, withImg, {
    startAtText: withImg.startAt ? formatTime(withImg.startAt) : '',
    endAtText: withImg.endAt ? formatTime(withImg.endAt) : '',
    bookingWindowState: state,
    bookingOpen: state === 'open' || state === 'unlimited',
  });
}

// 行 → 活动对象（regions/slots/packages 来自独立表）
async function loadBannerRow(row) {
  const banner = {
    id: row.id,
    image: row.image || '',
    title: row.title,
    active: !!row.active,
    startAt: Number(row.start_at) || 0,
    endAt: Number(row.end_at) || 0,
    payRequired: true, // 所有活动统一付费：历史字段仅作兼容，读取时一律强制为 true
    notice: typeof row.notice === 'string' ? safeParseJson(row.notice, null) : row.notice,
  };
  if (!banner.notice || typeof banner.notice !== 'object') banner.notice = { intro: '', questions: [] };
  if (typeof banner.notice.intro !== 'string') banner.notice.intro = '';
  if (!Array.isArray(banner.notice.questions)) banner.notice.questions = [];
  banner.regions = await db.query('SELECT id, banner_id, name FROM regions WHERE banner_id = ?', [row.id]);
  const slotRows = await db.query(
    'SELECT id, region_id, date, time_label, capacity, booked, price FROM slots WHERE banner_id = ? ORDER BY date, time_label',
    [row.id]
  );
  banner.slots = slotRows.map((s) => ({
    id: s.id,
    regionId: s.region_id,
    date: s.date,
    timeLabel: s.time_label,
    capacity: Number(s.capacity),
    booked: Number(s.booked),
    price: Number(s.price),
  }));
  const pkgRows = await db.query(
    'SELECT id, region_id, name, price, quantity, sold FROM packages WHERE banner_id = ?',
    [row.id]
  );
  banner.packages = pkgRows.map((p) => ({
    id: p.id,
    regionId: p.region_id || '',
    name: p.name,
    price: Number(p.price),
    quantity: Number(p.quantity),
    sold: Number(p.sold),
  }));
  return banner;
}

function safeParseJson(v, fallback) {
  if (v === null || v === undefined) return fallback;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch (e) {
    return fallback;
  }
}

async function findBanner(id) {
  const rows = await db.query('SELECT * FROM banners WHERE id = ?', [id]);
  return rows.length ? loadBannerRow(rows[0]) : null;
}

// ---------- 初始化 ----------
async function init() {
  const ok = await db.init();
  if (!ok || !db.enabled) throw new Error('MySQL 初始化失败：本项目仅支持 MySQL 持久化');
  await ensureMetaRow();
  const meta = await getMetaRow();
  idcard.init(meta.server_secret); // 身份证加密密钥（来自 server_secret 派生）
  await sweepBookings(); // 启动即收敛一次历史遗留状态
}

// ---------- 活动（Banner） ----------
async function getBanners() {
  const rows = await db.query('SELECT * FROM banners WHERE active = 1 ORDER BY id');
  const list = await Promise.all(rows.map(loadBannerRow));
  return { data: list.map(decorateBanner), error: null };
}

async function getAllBanners() {
  const rows = await db.query('SELECT * FROM banners ORDER BY id');
  const list = await Promise.all(rows.map(loadBannerRow));
  return { data: list.map(decorateBanner), error: null };
}

async function addBanner(payload) {
  const banner = {
    id: genId('b'),
    image: normalizeImageField(payload.image, 'banner') || '',
    title: (payload.title || '').trim(),
    active: true,
    startAt: 0,
    endAt: 0,
    payRequired: true, // 所有活动统一付费，后台已无免费开关
    notice: { intro: '', questions: [] },
  };
  if (!banner.title) return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请填写活动标题' } };
  await db.exec(
    'INSERT INTO banners (id, image, title, active, start_at, end_at, pay_required, notice) VALUES (?, ?, ?, 1, 0, 0, 1, ?)',
    [banner.id, banner.image, banner.title, JSON.stringify(banner.notice)]
  );
  return { data: banner, error: null };
}

async function updateBanner(id, patch) {
  const banner = await findBanner(id);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const sets = [];
  const params = [];
  if (typeof patch.title === 'string' && patch.title.trim()) {
    sets.push('title = ?');
    params.push(patch.title.trim());
  }
  if (typeof patch.image === 'string' && patch.image) {
    sets.push('image = ?');
    params.push(normalizeImageField(patch.image, 'banner'));
  }
  if (typeof patch.active === 'boolean') {
    sets.push('active = ?');
    params.push(patch.active ? 1 : 0);
  }
  // 开放窗口
  let startAt = banner.startAt;
  let endAt = banner.endAt;
  const hasStart = Object.prototype.hasOwnProperty.call(patch, 'startAt');
  const hasEnd = Object.prototype.hasOwnProperty.call(patch, 'endAt');
  if (hasStart || hasEnd) {
    if (hasStart) startAt = parseWindowInput(patch.startAt);
    if (hasEnd) endAt = parseWindowInput(patch.endAt);
    if (Number.isNaN(startAt) || Number.isNaN(endAt)) {
      return { data: null, error: { code: 'INVALID_BOOKING_WINDOW', message: '开放时间格式不正确，请按 YYYY-MM-DD HH:mm 填写' } };
    }
    if (startAt && endAt && endAt <= startAt) {
      return { data: null, error: { code: 'INVALID_BOOKING_WINDOW', message: '结束时间必须晚于开启时间' } };
    }
    sets.push('start_at = ?', 'end_at = ?');
    params.push(startAt, endAt);
  }
  if (sets.length) {
    params.push(id);
    await db.exec('UPDATE banners SET ' + sets.join(', ') + ' WHERE id = ?', params);
  }
  const updated = await findBanner(id);
  return { data: updated, error: null };
}

// 删除活动：级联删除其地区/时段/套餐配置（历史预约快照保留，行为与旧版一致）
async function removeBanner(id) {
  const banner = await findBanner(id);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  await db.withTransaction(async (tx) => {
    await tx.exec('DELETE FROM slots WHERE banner_id = ?', [id]);
    await tx.exec('DELETE FROM packages WHERE banner_id = ?', [id]);
    await tx.exec('DELETE FROM regions WHERE banner_id = ?', [id]);
    await tx.exec('DELETE FROM banners WHERE id = ?', [id]);
  });
  return { data: true, error: null };
}

// ---------- 活动地区 ----------
async function getActivityRegions(bannerId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  return { data: banner.regions, error: null };
}

async function addActivityRegion(bannerId, name) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const regionName = (name || '').trim();
  if (!regionName) return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请填写地区名称' } };
  const region = { id: bannerId + '_' + genId('r'), name: regionName };
  await db.exec('INSERT INTO regions (id, banner_id, name) VALUES (?, ?, ?)', [region.id, bannerId, region.name]);
  return { data: region, error: null };
}

async function removeActivityRegion(bannerId, regionId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const exists = banner.regions.some((r) => r.id === regionId);
  if (!exists) return { data: null, error: { code: 'NOT_FOUND', message: '地区不存在' } };
  await db.withTransaction(async (tx) => {
    await tx.exec('DELETE FROM slots WHERE banner_id = ? AND region_id = ?', [bannerId, regionId]);
    await tx.exec('DELETE FROM regions WHERE id = ?', [regionId]);
  });
  return { data: true, error: null };
}

// ---------- 活动时段 ----------
async function getActivitySlots(bannerId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const list = banner.slots
    .slice()
    .sort((a, b) => (a.date + a.timeLabel > b.date + b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

async function getActivityDates(bannerId, regionId) {
  const rows = await db.query(
    'SELECT DISTINCT date FROM slots WHERE banner_id = ? AND region_id = ? ORDER BY date',
    [bannerId, regionId]
  );
  return { data: rows.map((r) => r.date), error: null };
}

async function getSlotsByRegionDate(bannerId, regionId, date) {
  const rows = await db.query(
    'SELECT id, region_id, date, time_label, capacity, booked, price FROM slots WHERE banner_id = ? AND region_id = ? AND date = ? ORDER BY time_label',
    [bannerId, regionId, date]
  );
  return {
    data: rows.map((s) => ({
      id: s.id, regionId: s.region_id, date: s.date, timeLabel: s.time_label,
      capacity: Number(s.capacity), booked: Number(s.booked), price: Number(s.price),
    })),
    error: null,
  };
}

async function addSlotBatch(bannerId, payload) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (!payload.regionId || !payload.date) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请选择地区和日期' } };
  }
  if (!banner.regions.some((r) => r.id === payload.regionId)) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '该地区不属于当前活动' } };
  }
  const rawLabels = Array.isArray(payload.timeLabels) ? payload.timeLabels.filter(Boolean) : [];
  if (rawLabels.length === 0) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请至少选择一个时间段' } };
  }
  const timeLabels = [];
  for (const raw of rawLabels) {
    const label = normalizeTimeLabel(raw);
    if (!label) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '时间段格式不正确：' + raw + '（应为 HH:MM-HH:MM）' } };
    }
    if (timeLabels.indexOf(label) === -1) timeLabels.push(label);
  }
  const capacity = Number(payload.capacity);
  // 价格改由套餐承担：时段价格变为可选，未提供时按 0 存（仅供历史兼容展示）
  const price = payload.price === undefined || payload.price === null || payload.price === '' ? 0 : Number(payload.price);
  if (!isFinite(capacity) || capacity <= 0) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '预约位数必须为正整数' } };
  }
  if (!isFinite(price) || price < 0) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '价格格式不正确' } };
  }
  let created = 0;
  for (const timeLabel of timeLabels) {
    const dup = banner.slots.some(
      (s) => s.regionId === payload.regionId && s.date === payload.date && s.timeLabel === timeLabel
    );
    if (dup) continue;
    // 唯一键 uk_slots_def 兜底防并发重复插入
    const r = await db.exec(
      `INSERT IGNORE INTO slots (id, banner_id, region_id, date, time_label, capacity, booked, price)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
      [genId('s'), bannerId, payload.regionId, payload.date, timeLabel, Math.floor(capacity), Math.round(price * 100) / 100]
    );
    if (r.affectedRows === 1) created += 1;
  }
  return { data: { created, requested: timeLabels.length }, error: null };
}

async function removeSlot(bannerId, slotId) {
  const r = await db.exec('DELETE FROM slots WHERE banner_id = ? AND id = ?', [bannerId, slotId]);
  if (r.affectedRows === 0) return { data: null, error: { code: 'NOT_FOUND', message: '时段不存在' } };
  return { data: true, error: null };
}

// 清空活动的全部已设时段（预约记录保留）
async function clearActivitySlots(bannerId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  await db.exec('DELETE FROM slots WHERE banner_id = ?', [bannerId]);
  return { data: true, error: null };
}

// ---------- 活动套餐 ----------
// 套餐按「活动 + 地区」配置：每个套餐有自己的总数 quantity 与已售 sold，同一地区所有时段共用库存。
function validRegion(banner, regionId) {
  return Array.isArray(banner.regions) && banner.regions.some((r) => r.id === regionId);
}

async function getPackages(bannerId, regionId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const list = regionId
    ? banner.packages.filter((p) => !p.regionId || p.regionId === regionId)
    : banner.packages;
  return { data: list, error: null };
}

async function addPackage(bannerId, payload) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const regionId = String((payload && payload.regionId) || '').trim();
  if (!regionId || !validRegion(banner, regionId)) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请选择该套餐适用的地区' } };
  }
  const name = String((payload && payload.name) || '').trim();
  if (!name) return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请填写套餐名称' } };
  const price = Number(payload.price);
  if (!isFinite(price) || price <= 0) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '价格须大于 0 元（所有套餐均需付费）' } };
  }
  const quantity = Number(payload.quantity);
  if (!isFinite(quantity) || quantity < 0 || Math.floor(quantity) !== quantity) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '数量必须为非负整数' } };
  }
  const pkg = {
    id: genId('pkg'),
    regionId,
    name,
    price: Math.round(price * 100) / 100,
    quantity: Math.floor(quantity),
    sold: 0,
  };
  await db.exec(
    'INSERT INTO packages (id, banner_id, region_id, name, price, quantity, sold) VALUES (?, ?, ?, ?, ?, ?, 0)',
    [pkg.id, bannerId, pkg.regionId, pkg.name, pkg.price, pkg.quantity]
  );
  return { data: pkg, error: null };
}

async function updatePackage(bannerId, pkgId, patch) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const rows = await db.query('SELECT * FROM packages WHERE banner_id = ? AND id = ?', [bannerId, pkgId]);
  const pkg = rows[0];
  if (!pkg) return { data: null, error: { code: 'NOT_FOUND', message: '套餐不存在' } };
  const sets = [];
  const params = [];
  if (patch.regionId !== undefined) {
    const regionId = String(patch.regionId || '').trim();
    if (!regionId || !validRegion(banner, regionId)) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请选择有效的适用地区' } };
    }
    sets.push('region_id = ?');
    params.push(regionId);
  }
  if (typeof patch.name === 'string') {
    const name = patch.name.trim();
    if (!name) return { data: null, error: { code: 'INVALID_PAYLOAD', message: '套餐名称不能为空' } };
    sets.push('name = ?');
    params.push(name);
  }
  if (patch.price !== undefined) {
    const price = Number(patch.price);
    if (!isFinite(price) || price <= 0) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '价格须大于 0 元（所有套餐均需付费）' } };
    }
    sets.push('price = ?');
    params.push(Math.round(price * 100) / 100);
  }
  if (patch.quantity !== undefined) {
    const quantity = Number(patch.quantity);
    if (!isFinite(quantity) || quantity < 0 || Math.floor(quantity) !== quantity) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '数量必须为非负整数' } };
    }
    // 数量不得低于已售，避免出现 sold > quantity 的负值库存
    if (quantity < Number(pkg.sold)) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '数量不能小于已售数量 ' + pkg.sold } };
    }
    sets.push('quantity = ?');
    params.push(Math.floor(quantity));
  }
  if (sets.length) {
    params.push(pkgId);
    await db.exec('UPDATE packages SET ' + sets.join(', ') + ' WHERE id = ?', params);
  }
  const updated = await db.query('SELECT * FROM packages WHERE id = ?', [pkgId]);
  const p = updated[0];
  return {
    data: { id: p.id, regionId: p.region_id || '', name: p.name, price: Number(p.price), quantity: Number(p.quantity), sold: Number(p.sold) },
    error: null,
  };
}

async function removePackage(bannerId, pkgId) {
  // 已被预约的套餐不允许删除，否则历史预约的套餐快照无处可查、库存无法回退
  const used = await db.query('SELECT COUNT(*) AS n FROM bookings WHERE package_id = ? AND canceled = 0', [pkgId]);
  if (Number(used[0].n) > 0) {
    return { data: null, error: { code: 'PACKAGE_IN_USE', message: '该套餐已有预约记录，不能删除；可将数量改为 0 使其停售' } };
  }
  const r = await db.exec('DELETE FROM packages WHERE banner_id = ? AND id = ?', [bannerId, pkgId]);
  if (r.affectedRows === 0) return { data: null, error: { code: 'NOT_FOUND', message: '套餐不存在' } };
  return { data: true, error: null };
}

// ---------- 预约 ----------
// 创建预约（事务 + 原子扣减，P0 核心修复）：
//   1. SELECT ... FOR UPDATE 锁定时段行，校验活动窗口/时段有效期/套餐归属（业务规则不变）
//   2. 原子 UPDATE slots SET booked=booked+1 WHERE booked<capacity —— 并发下最多扣到 capacity
//   3. 原子 UPDATE packages SET sold=sold+1 WHERE sold<quantity
//   4. dup_key 唯一约束防同一身份重复预约同一时段（DB 级兜底）
//   5. 插入订单（待支付，15 分钟支付窗口；金额取套餐快照）
async function createBooking(payload) {
  const name = String(payload.name || '').trim();
  if (!isValidChineseName(name)) {
    return { data: null, error: { code: 'INVALID_NAME', message: '姓名必须为至少两位汉字' } };
  }
  const idNorm = idcard.normalizeIdNumber(payload.idNumber);
  const uid = Number(payload.uid) || 0;
  const slotId = String(payload.slotId || '');
  if (!slotId) return { data: null, error: { code: 'NOT_FOUND', message: '该时段已下架' } };
  if (!idNorm) return { data: null, error: { code: 'INVALID_ID', message: '请填写身份证号' } };

  // 所有产品统一付费：服务端未配置微信支付或套餐未定价时直接拒绝，绝不降级为免费预约
  if (!wxpay.enabled()) {
    return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，暂无法预约，请联系管理员' } };
  }

  const idHash = idcard.idHash(idNorm);
  const idEnc = idcard.encryptId(idNorm); // AES-256-GCM 密文入库

  try {
    const booking = await db.withTransaction(async (tx) => {
      const slotRows = await tx.query(
        `SELECT s.*, b.id AS banner_id, b.title AS activity_title, b.active AS banner_active,
                b.start_at, b.end_at
         FROM slots s JOIN banners b ON b.id = s.banner_id
         WHERE s.id = ? FOR UPDATE`,
        [slotId]
      );
      const slot = slotRows[0];
      if (!slot || !Number(slot.banner_active)) throw new BizError('NOT_FOUND', '该时段已下架');
      if (slotEnded(slot.date, slot.time_label)) throw new BizError('SLOT_ENDED', '该时段已结束，无法预约');

      // 预约开放窗口由后台按活动配置；窗口外一律不接受新预约
      const winState = bookingWindowState({ startAt: Number(slot.start_at), endAt: Number(slot.end_at) });
      if (winState === 'upcoming') {
        throw new BizError('BOOKING_NOT_STARTED', '预约尚未开放，开放时间：' + formatTime(slot.start_at));
      }
      if (winState === 'ended') {
        throw new BizError('BOOKING_CLOSED', '预约已结束，结束时间：' + formatTime(slot.end_at));
      }

      // 套餐校验：必须选择当前活动、且适用于该时段的地区的套餐
      const pkgRows = await tx.query(
        'SELECT * FROM packages WHERE banner_id = ? AND id = ? FOR UPDATE',
        [slot.banner_id, String(payload.packageId || '')]
      );
      const pkg = pkgRows[0];
      if (!pkg || (pkg.region_id && pkg.region_id !== slot.region_id)) {
        throw new BizError(
          pkg ? 'PACKAGE_REGION_MISMATCH' : 'PACKAGE_NOT_FOUND',
          pkg ? '该套餐不适用于所选地区，请重新选择' : '请选择有效的套餐'
        );
      }

      // 原子扣减：先套餐（库存更紧张的一方先判），失败时时段名额在事务回滚中自动还原
      if (!(await takePackageQuota(tx, pkg.id))) {
        throw new BizError('PACKAGE_SOLD_OUT', '该套餐已售罄，请选择其他套餐');
      }
      if (!(await takeSlotQuota(tx, slot.id))) {
        throw new BizError('SLOT_FULL', '该时段已约满');
      }

      // 防重复预约（业务规则不变：同一身份 + 同一地区 + 同一日期时段一次；已取消资格释放）
      const dupKey = buildDupKey(slot.region_id, slot.date, slot.time_label, idNorm);
      const dup = await tx.query('SELECT id FROM bookings WHERE dup_key = ?', [dupKey]);
      if (dup.length) {
        throw new BizError('DUPLICATED', '该身份信息已预约过此地点的此时段，可改约其他时段');
      }

      if (!(Number(pkg.price) > 0)) {
        throw new BizError('INVALID_PRICE', '该套餐未设置有效价格，暂无法预约');
      }

      // 核销码在写入前分配，保证跨活动全局唯一；写入失败时号作废也不复用
      const checkinCode = String(await db.allocateCheckinCode(tx));
      const regionRows = await tx.query('SELECT name FROM regions WHERE id = ?', [slot.region_id]);
      const regionName = regionRows.length ? regionRows[0].name : '未知地区';
      const id = genId('bk');
      const now = Date.now();
      const outTradeNo = genOutTradeNo();
      await tx.exec(
        `INSERT INTO bookings (
           id, uid, name, id_number, id_hash, dup_key, activity_id, activity_title,
           region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
           status, qr_payload, refunded, refund_amount, created_at,
           pay_status, out_trade_no, pay_expire_at, transaction_id, refund_id, out_refund_no, refund_pending
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', ?, 0, 0, ?, 'unpaid', ?, ?, '', '', '', 0)`,
        [
          id, uid, name, idEnc, idHash, dupKey, slot.banner_id, slot.activity_title,
          slot.region_id, regionName, slot.id, pkg.id, pkg.name, checkinCode, slot.date, slot.time_label, Number(pkg.price),
          checkinCode, now, outTradeNo, now + PAY_EXPIRE_MS,
        ]
      );
      return {
        id,
        checkinCode,
        uid,
        name,
        idNumber: idcard.maskId(idEnc), // 接口输出脱敏
        activityId: slot.banner_id,
        activityTitle: slot.activity_title,
        regionId: slot.region_id,
        regionName,
        slotId: slot.id,
        packageId: pkg.id,
        packageName: pkg.name,
        date: slot.date,
        timeLabel: slot.time_label,
        price: Number(pkg.price),
        status: 'booked',
        qrPayload: checkinCode,
        refunded: false,
        refundAmount: 0,
        createdAt: now,
        payStatus: 'unpaid',
        outTradeNo,
        payExpireAt: now + PAY_EXPIRE_MS,
        transactionId: '',
        refundId: '',
        outRefundNo: '',
        refundPending: false,
      };
    });
    return { data: booking, error: null };
  } catch (e) {
    if (e && e.biz) return { data: null, error: e.biz };
    if (db.isDupEntryError(e)) {
      // 并发下两个相同身份同时插入：唯一约束兜底
      return { data: null, error: { code: 'DUPLICATED', message: '该身份信息已预约过此地点的此时段，可改约其他时段' } };
    }
    throw e;
  }
}

// 行 → 订单对象（身份证脱敏；状态展示字段与旧版一致）
function decorateBookingRow(b) {
  const booking = {
    id: b.id,
    uid: Number(b.uid) || 0,
    name: b.name,
    idNumber: idcard.maskId(b.id_number),
    activityId: b.activity_id,
    activityTitle: b.activity_title,
    regionId: b.region_id,
    regionName: b.region_name,
    slotId: b.slot_id,
    packageId: b.package_id || '',
    packageName: b.package_name || '',
    checkinCode: b.checkin_code ? String(b.checkin_code) : '',
    date: b.date,
    timeLabel: b.time_label,
    price: Number(b.price),
    status: b.status,
    qrPayload: b.qr_payload || '',
    refunded: !!b.refunded,
    refundAmount: Number(b.refund_amount) || 0,
    refundBy: b.refund_by || '',
    createdAt: Number(b.created_at) || 0,
    payStatus: b.pay_status === 'unpaid' ? 'unpaid' : 'paid',
    outTradeNo: b.out_trade_no || '',
    transactionId: b.transaction_id || '',
    refundId: b.refund_id || '',
    outRefundNo: b.out_refund_no || '',
    refundPending: !!b.refund_pending,
    closeReason: b.close_reason || '',
  };
  if (b.checked_at !== null && b.checked_at !== undefined) booking.checkedAt = Number(b.checked_at);
  if (b.canceled) booking.canceled = true;
  if (b.canceled_at !== null && b.canceled_at !== undefined) booking.canceledAt = Number(b.canceled_at);
  if (b.refunded_at !== null && b.refunded_at !== undefined) booking.refundedAt = Number(b.refunded_at);
  if (b.qr_voided_at !== null && b.qr_voided_at !== undefined) booking.qrVoidedAt = Number(b.qr_voided_at);
  if (b.pay_at !== null && b.pay_at !== undefined) booking.payAt = Number(b.pay_at);
  if (b.pay_expire_at !== null && b.pay_expire_at !== undefined) booking.payExpireAt = Number(b.pay_expire_at);

  // displayStatus：booked（正常）| checked（已核销）| canceled（已取消）
  const phase = checkInPhase(booking.date, booking.timeLabel);
  let displayStatus = booking.status;
  if (booking.canceled) displayStatus = 'canceled';
  else if (booking.status === 'checked') displayStatus = 'checked';
  else if (booking.refunded) displayStatus = 'canceled';
  else if (booking.status === 'booked' && phase === 'expired') displayStatus = 'canceled';
  const payExpired =
    booking.payStatus === 'unpaid' && !booking.canceled && !!booking.payExpireAt && Date.now() >= booking.payExpireAt;
  const canPay = booking.payStatus === 'unpaid' && !booking.canceled && !booking.refunded && !payExpired;
  const payRemainingMs = canPay && booking.payExpireAt ? Math.max(0, booking.payExpireAt - Date.now()) : 0;
  return Object.assign({}, booking, {
    displayStatus,
    checkInPhase: phase,
    payExpired,
    canPay,
    payRemainingMs,
    payExpireAtText: booking.payExpireAt ? formatTime(booking.payExpireAt) : '',
    payAtText: booking.payAt ? formatTime(booking.payAt) : '',
  });
}

const BOOKING_COLS = `id, uid, name, id_number, id_hash, dup_key, activity_id, activity_title,
  region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
  status, qr_payload, refunded, refund_amount, refund_by, created_at, checked_at, canceled, canceled_at,
  refunded_at, qr_voided_at, pay_status, out_trade_no, transaction_id, pay_at, pay_expire_at,
  refund_id, out_refund_no, refund_pending, close_reason`;

// 用户自己的订单列表（uid 必须来自令牌，P0 数据隔离）
async function getBookingsByUser(uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  const rows = await db.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE uid = ?', [key]);
  const list = rows
    .map(decorateBookingRow)
    .sort((a, b) => (a.date + a.timeLabel < b.date + b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

// 微信订单中心跳转用的订单详情：按商户订单号查询，只返回脱敏字段。
async function getBookingByOutTradeNo(outTradeNo) {
  const no = String(outTradeNo || '').trim().toUpperCase();
  if (!no || no.length > 32) {
    return { data: null, error: { code: 'INVALID_ORDER_NO', message: '订单号无效' } };
  }
  const rows = await db.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE out_trade_no = ?', [no]);
  const booking = rows[0];
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '未找到对应订单' } };
  const d = decorateBookingRow(booking);
  const name = String(booking.name || '');
  let statusText;
  if (d.canceled) statusText = d.refunded ? '已取消 · 已退款' : '已取消';
  else if (d.refunded) statusText = '已退款';
  else if (d.displayStatus === 'checked') statusText = '已完成';
  else if (d.payStatus === 'unpaid') statusText = d.payExpired ? '已关闭' : '待支付';
  else statusText = '已支付';
  return {
    data: {
      outTradeNo: d.outTradeNo,
      statusText,
      activityTitle: d.activityTitle || '',
      regionName: d.regionName || '',
      date: d.date || '',
      timeLabel: d.timeLabel || '',
      packageName: d.packageName || '',
      price: d.price,
      nameMasked: name ? name[0] + '*'.repeat(Math.max(1, name.length - 1)) : '',
      payStatus: d.payStatus,
      transactionId: d.transactionId || '',
      refunded: !!d.refunded,
      refundAmount: d.refundAmount || 0,
      createdAtText: formatTime(booking.created_at),
      payAtText: d.payAtText,
      canceledAtText: booking.canceledAt ? formatTime(booking.canceledAt) : '',
    },
    error: null,
  };
}

// 管理端订单列表
async function getAllBookings() {
  const rows = await db.query('SELECT ' + BOOKING_COLS + ' FROM bookings ORDER BY created_at DESC');
  return { data: rows.map(decorateBookingRow), error: null };
}

// 管理端订单搜索：按姓名（模糊）或身份证号（精确哈希匹配，P1 加密后不再支持部分匹配）
async function searchBookings(keyword) {
  const kw = String(keyword || '').trim();
  if (!kw) return { data: [], error: null };
  const idNorm = idcard.normalizeIdNumber(kw);
  const rows = await db.query(
    'SELECT ' + BOOKING_COLS + ' FROM bookings WHERE LOWER(name) LIKE ? OR (id_hash IS NOT NULL AND id_hash = ?) ORDER BY created_at DESC LIMIT 50',
    ['%' + kw.toLowerCase() + '%', idNorm ? idcard.idHash(idNorm) : '']
  );
  return { data: rows.map(decorateBookingRow), error: null };
}

// 已支付订单：预约时段开始前 24 小时以上可自助取消；未支付订单不受此限制
const CANCEL_LEAD_MS = 24 * 60 * 60 * 1000;

// 用户自助取消预约（业务规则不变；uid 必须来自令牌）：
// 未支付订单随时可取消（不产生退款）；已支付订单仅开始前 24 小时以上可取消，取消后原路退款
// 效果：核销码作废 + 释放预约名额与预约资格（dup_key 置 NULL）
async function cancelBooking(id, uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录后操作' } };
  }
  try {
    const booking = await db.withTransaction(async (tx) => {
      const rows = await tx.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE id = ? FOR UPDATE', [id]);
      const booking = rows[0];
      if (!booking) throw new BizError('NOT_FOUND', '预约不存在');
      if (Number(booking.uid) !== key) throw new BizError('NO_PERMISSION', '只能取消本人的预约');
      if (booking.canceled) throw new BizError('ALREADY_CANCELED', '该预约已取消');
      if (booking.status === 'checked') throw new BizError('ALREADY_CHECKED', '该预约已核销，无法取消');
      if (booking.refunded) throw new BizError('ALREADY_REFUNDED', '该订单票款已退回，无需重复操作');
      // 未支付订单：随时可取消，仅释放名额与资格；已支付订单：必须在开始前 24 小时以上
      if (booking.pay_status !== 'unpaid') {
        const startMs = slotStartMs(booking.date, booking.time_label);
        if (!startMs) throw new BizError('INVALID_TIME', '预约时段信息异常，无法取消');
        if (Date.now() > startMs - CANCEL_LEAD_MS) {
          throw new BizError('TOO_LATE', '已支付订单需在预约时段开始前 24 小时以上取消');
        }
      }

      const now = Date.now();
      // 微信支付的已支付订单：发起原路退款；退款受理后视为已退款
      if (booking.pay_status === 'paid' && booking.transaction_id) {
        if (!wxpay.enabled()) {
          throw new BizError('PAY_NOT_CONFIGURED', '微信支付未配置，无法原路退款，请联系管理员');
        }
        const outRefundNo = genOutRefundNo(booking.id);
        const r = await wxpay.refund({
          outTradeNo: booking.out_trade_no,
          outRefundNo,
          refundFen: priceToFen(booking.price),
          totalFen: priceToFen(booking.price),
          reason: '用户取消预约',
        });
        if (r.error) {
          throw new BizError('REFUND_FAIL', '微信退款发起失败：' + r.error.message);
        }
        const finalOutRefundNo = r.data.outRefundNo || outRefundNo;
        if (r.data.refundStatus === 'SUCCESS') {
          await tx.exec(
            "UPDATE bookings SET out_refund_no = ?, refund_id = ?, refunded = 1, refund_amount = price, refunded_at = ?, refund_by = 'user', refund_pending = 0, canceled = 1, canceled_at = ?, qr_payload = '', qr_voided_at = ?, dup_key = NULL WHERE id = ?",
            [finalOutRefundNo, r.data.refundId || '', now, now, now, booking.id]
          );
          await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId: booking.transaction_id, outRefundNo: finalOutRefundNo, eventType: 'REFUND_SUCCESS', payload: r.data });
        } else {
          // PROCESSING：等待微信退款异步通知或查询确认
          await tx.exec(
            "UPDATE bookings SET out_refund_no = ?, refund_id = ?, refund_pending = 1, canceled = 1, canceled_at = ?, qr_payload = '', qr_voided_at = ?, dup_key = NULL WHERE id = ?",
            [finalOutRefundNo, r.data.refundId || '', now, now, booking.id]
          );
          await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId: booking.transaction_id, outRefundNo: finalOutRefundNo, eventType: 'REFUND_ACCEPTED', payload: r.data });
        }
        await releaseBookingQuota(tx, booking);
        booking.canceled = 1;
        booking.refunded = r.data.refundStatus === 'SUCCESS' ? 1 : 0;
        booking.refundPending = r.data.refundStatus === 'SUCCESS' ? 0 : 1;
        booking.out_refund_no = finalOutRefundNo;
        booking.outRefundNo = finalOutRefundNo;
        return booking;
      }

      // 未支付订单（或无微信交易号的历史订单）：直接取消并释放
      if (booking.pay_status !== 'unpaid') {
        await tx.exec(
          "UPDATE bookings SET canceled = 1, canceled_at = ?, refunded = 1, refund_amount = price, refunded_at = ?, refund_by = 'user', qr_payload = '', qr_voided_at = ?, dup_key = NULL WHERE id = ?",
          [now, now, now, booking.id]
        );
      } else {
        await tx.exec(
          "UPDATE bookings SET canceled = 1, canceled_at = ?, qr_payload = '', qr_voided_at = ?, dup_key = NULL WHERE id = ?",
          [now, now, booking.id]
        );
      }
      await releaseBookingQuota(tx, booking);
      booking.canceled = 1;
      return booking;
    });
    return { data: decorateBookingRow(booking), error: null };
  } catch (e) {
    if (e && e.biz) return { data: null, error: e.biz };
    throw e;
  }
}

// 核销：只能核销该订单预约时间段内的入场，提前或超时均拒绝；仅标记入场，不触发退款
async function checkInBooking(id) {
  try {
    const booking = await db.withTransaction(async (tx) => {
      const rows = await tx.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE id = ? FOR UPDATE', [id]);
      const booking = rows[0];
      if (!booking) throw new BizError('NOT_FOUND', '预约不存在');
      if (booking.canceled) throw new BizError('CANCELED', '该预约已取消，核销码已作废');
      if (booking.status === 'checked') throw new BizError('ALREADY_CHECKED', '该预约已核销过，请勿重复扫码');
      if (booking.refunded && booking.status === 'booked') throw new BizError('REFUNDED', '该预约已退款，无法核销');
      if (booking.pay_status === 'unpaid') throw new BizError('CHECKIN_UNPAID', '该预约尚未支付，无法核销');
      const phase = checkInPhase(booking.date, booking.time_label);
      if (phase === 'invalid') throw new BizError('INVALID_TIME', '预约时段信息异常，无法核销，请联系管理员');
      if (phase === 'upcoming') throw new BizError('CHECKIN_TOO_EARLY', '未到预约时间段，提前核销不予通过');
      if (phase === 'expired') throw new BizError('CHECKIN_EXPIRED', '预约时间段已结束，超时核销不予通过');
      await tx.exec("UPDATE bookings SET status = 'checked', checked_at = ? WHERE id = ? AND status = 'booked'", [Date.now(), booking.id]);
      booking.status = 'checked';
      booking.checked_at = Date.now();
      return booking;
    });
    return { data: decorateBookingRow(booking), error: null };
  } catch (e) {
    if (e && e.biz) return { data: null, error: e.biz };
    throw e;
  }
}

// 解析核销码并核销：新格式为 9 位纯数字（全局唯一）；兼容历史 FEB|<bookingId>|<checksum> 二维码
async function checkInByCode(code) {
  const raw = String(code || '').trim();
  if (!raw) {
    return { data: null, error: { code: 'INVALID_CODE', message: '核销码为空' } };
  }
  if (/^\d{9,12}$/.test(raw)) {
    const rows = await db.query(
      'SELECT ' + BOOKING_COLS + ' FROM bookings WHERE checkin_code = ? OR (checkin_code IS NULL AND qr_payload = ?) LIMIT 1',
      [raw, raw]
    );
    const booking = rows[0];
    if (!booking) {
      return { data: null, error: { code: 'INVALID_CODE', message: '核销码不存在，请核对后重试' } };
    }
    return checkInBooking(booking.id);
  }
  const parts = raw.split('|');
  if (parts.length !== 3 || parts[0] !== 'FEB') {
    return { data: null, error: { code: 'INVALID_CODE', message: '核销码无效，请扫描用户预约凭证' } };
  }
  const [, bookingId, checksum] = parts;
  if (qrChecksum(bookingId) !== Number(checksum)) {
    return { data: null, error: { code: 'INVALID_CODE', message: '二维码校验失败，凭证可能被篡改' } };
  }
  const rows = await db.query('SELECT id FROM bookings WHERE id = ?', [bookingId]);
  if (!rows.length) return { data: null, error: { code: 'INVALID_CODE', message: '预约不存在' } };
  return checkInBooking(bookingId);
}

// 管理员手工退款：全额原路退回并作废核销码（业务规则不变）
async function adminRefundBooking(id) {
  try {
    const booking = await db.withTransaction(async (tx) => {
      const rows = await tx.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE id = ? FOR UPDATE', [id]);
      const booking = rows[0];
      if (!booking) throw new BizError('NOT_FOUND', '预约不存在');
      if (booking.refunded) throw new BizError('ALREADY_REFUNDED', '该预约已退款，请勿重复操作');
      if (booking.status === 'checked' && !booking.canceled) {
        throw new BizError('ALREADY_CHECKED', '该预约已核销入场，无法退款');
      }
      const now = Date.now();
      if (booking.pay_status === 'paid' && booking.transaction_id) {
        if (!wxpay.enabled()) {
          throw new BizError('PAY_NOT_CONFIGURED', '微信支付未配置，无法原路退款');
        }
        const outRefundNo = genOutRefundNo(booking.id);
        const r = await wxpay.refund({
          outTradeNo: booking.out_trade_no,
          outRefundNo,
          refundFen: priceToFen(booking.price),
          totalFen: priceToFen(booking.price),
          reason: '管理员退款',
        });
        if (r.error) {
          throw new BizError('REFUND_FAIL', '微信退款发起失败：' + r.error.message);
        }
        const finalOutRefundNo = r.data.outRefundNo || outRefundNo;
        if (r.data.refundStatus === 'SUCCESS') {
          await tx.exec(
            "UPDATE bookings SET out_refund_no = ?, refund_id = ?, refund_by = 'admin', refunded = 1, refund_amount = price, refunded_at = ?, refund_pending = 0 WHERE id = ?",
            [finalOutRefundNo, r.data.refundId || '', now, booking.id]
          );
          await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId: booking.transaction_id, outRefundNo: finalOutRefundNo, eventType: 'REFUND_SUCCESS', payload: r.data });
        } else {
          await tx.exec(
            "UPDATE bookings SET out_refund_no = ?, refund_id = ?, refund_by = 'admin', refund_pending = 1 WHERE id = ?",
            [finalOutRefundNo, r.data.refundId || '', booking.id]
          );
          await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId: booking.transaction_id, outRefundNo: finalOutRefundNo, eventType: 'REFUND_ACCEPTED', payload: r.data });
        }
        // 已占用名额的支付订单退款后释放名额（已关闭订单在关闭时已释放，不重复回退）
        if (!booking.canceled) await releaseBookingQuota(tx, booking);
        // 核销码作废
        await tx.exec("UPDATE bookings SET qr_payload = '', qr_voided_at = ? WHERE id = ?", [now, booking.id]);
        booking.refunded = r.data.refundStatus === 'SUCCESS' ? 1 : 0;
        booking.outRefundNo = finalOutRefundNo;
        return booking;
      }
      // 未收款订单：无资金流，直接作废凭证（免费订单语义）
      await tx.exec(
        "UPDATE bookings SET refunded = 1, refund_amount = price, refunded_at = ?, refund_by = 'admin', refund_pending = 0, qr_payload = '', qr_voided_at = ? WHERE id = ?",
        [now, now, booking.id]
      );
      if (booking.pay_status === 'paid' && !booking.canceled) await releaseBookingQuota(tx, booking);
      booking.refunded = 1;
      return booking;
    });
    return { data: decorateBookingRow(booking), error: null };
  } catch (e) {
    if (e && e.biz) return { data: null, error: e.biz };
    throw e;
  }
}

// ---------- 微信支付：下单 / 状态查询 / 通知处理 ----------
// 发起支付：校验订单归属与状态后调 JSAPI 下单，返回 wx.requestPayment 参数
// 金额由服务端按订单 price 快照换算为分，绝不信任前端
async function createPayment(bookingId, uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录后支付' } };
  }
  const rows = await db.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE id = ?', [bookingId]);
  const booking = rows[0];
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (Number(booking.uid) !== key) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能支付本人的预约' } };
  }
  if (booking.canceled) return { data: null, error: { code: 'ORDER_CLOSED', message: '该预约已关闭，请重新预约' } };
  if (booking.refunded) return { data: null, error: { code: 'ALREADY_REFUNDED', message: '该预约已退款' } };
  if (booking.status === 'checked') return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销，无需支付' } };
  if (booking.pay_status === 'paid') {
    return { data: null, error: { code: 'ALREADY_PAID', message: '该预约已支付，无需重复支付' } };
  }
  if (!wxpay.enabled()) {
    return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，暂时无法支付' } };
  }
  const users = await db.query('SELECT uid, openid FROM users WHERE uid = ?', [Number(booking.uid)]);
  const user = users[0];
  if (!user || !user.openid) {
    return { data: null, error: { code: 'NO_OPENID', message: '未获取到微信身份，请重新登录后再支付' } };
  }
  const r = await wxpay.prepayJsapi({
    description: booking.activity_title || '快闪活动预约',
    outTradeNo: booking.out_trade_no,
    totalFen: priceToFen(booking.price),
    openid: user.openid,
  });
  if (r.error) return r;
  return {
    data: { payment: r.data, outTradeNo: booking.out_trade_no, totalFen: priceToFen(booking.price) },
    error: null,
  };
}

// 支付结果查询（小程序轮询兜底）：本地未支付时主动查微信并同步状态
async function getPayStatus(bookingId, uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  }
  const rows = await db.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE id = ?', [bookingId]);
  const booking = rows[0];
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (Number(booking.uid) !== key) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能查询本人的预约' } };
  }
  // 未支付且微信可用 → 主动查单同步（支付成功以服务端查单/通知结果为准）
  if (booking.pay_status === 'unpaid' && !booking.canceled && wxpay.enabled() && booking.out_trade_no) {
    const q = await wxpay.queryOrder(booking.out_trade_no);
    if (!q.error && q.data.tradeState === 'SUCCESS' && Number(q.data.amountTotal) === priceToFen(booking.price)) {
      if (booking.pay_status !== 'paid') {
        await db.withTransaction(async (tx) => {
          if (await markBookingPaid(tx, booking, q.data.transactionId || '', Date.now())) {
            await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId: q.data.transactionId || '', outRefundNo: '', eventType: 'QUERY_SUCCESS', payload: q.data });
          }
        });
        booking.pay_status = 'paid';
      }
    } else if (!q.error && q.data.tradeState === 'CLOSED' && !booking.canceled) {
      await db.withTransaction(async (tx) => {
        await closeUnpaidBookingTx(tx, booking, 'WECHAT_CLOSED');
      });
      booking.canceled = 1;
    }
  }
  const d = decorateBookingRow(booking);
  return {
    data: {
      id: d.id, payStatus: d.payStatus, payAt: d.payAt || 0, payAtText: d.payAtText,
      transactionId: d.transactionId || '', canPay: d.canPay, payExpired: d.payExpired,
      outTradeNo: d.outTradeNo || '',
    },
    error: null,
  };
}

// 支付成功通知处理（server.js 已完成验签与解密）：真正幂等（P1）
//   1. payment_events 唯一键 (event_type, transaction_id, out_refund_no) INSERT IGNORE —— DB 级防重放
//   2. 守卫式 UPDATE ... WHERE pay_status='unpaid' —— 状态机单次迁移
//   3. 金额校验防篡改
async function processPayNotification(pay) {
  const outTradeNo = String(pay.out_trade_no || '');
  const transactionId = String(pay.transaction_id || '');
  const tradeState = String(pay.trade_state || '').toUpperCase();
  if (!outTradeNo) return { handled: false, reason: 'BAD_PAYLOAD' };
  try {
    return await db.withTransaction(async (tx) => {
      const rows = await tx.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE out_trade_no = ? FOR UPDATE', [outTradeNo]);
      const booking = rows[0];
      if (!booking) {
        await recordPayEvent(tx, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_UNKNOWN', payload: pay });
        return { handled: false, reason: 'ORDER_NOT_FOUND' };
      }
      // 幂等：同一交易号的 NOTIFY_SUCCESS 已处理过 → 直接成功
      if (booking.pay_status === 'paid' && (booking.transaction_id === transactionId || !transactionId)) {
        await recordPayEvent(tx, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_DUPLICATE', payload: pay });
        return { handled: true, duplicate: true };
      }
      // 金额校验：通知金额必须与订单金额一致，防止金额篡改
      const notifyTotal = pay.amount && Number(pay.amount.total);
      if (tradeState === 'SUCCESS' && Number.isFinite(notifyTotal) && notifyTotal !== priceToFen(booking.price)) {
        await recordPayEvent(tx, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_AMOUNT_MISMATCH', payload: pay });
        return { handled: false, reason: 'AMOUNT_MISMATCH' };
      }
      if (tradeState === 'SUCCESS') {
        // 事件流水幂等（唯一键冲突 → 已处理过）
        await recordPayEvent(tx, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_SUCCESS', payload: pay });
        await markBookingPaid(tx, booking, transactionId, Date.now());
        return { handled: true, duplicate: false };
      }
      // 非成功状态（如 CLOSED / PAYERROR）：仅记录流水，订单状态由查单与超时扫描收敛
      await recordPayEvent(tx, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_' + (tradeState || 'OTHER'), payload: pay });
      return { handled: true, tradeState };
    });
  } catch (e) {
    console.error('[store] 支付通知处理异常：' + e.message);
    return { handled: false, reason: 'INTERNAL_ERROR' };
  }
}

// 退款结果通知处理：退款成功后落退款标记（幂等，P1）
async function processRefundNotification(refund) {
  const outRefundNo = String(refund.out_refund_no || '');
  const transactionId = String(refund.transaction_id || '');
  const refundStatus = String(refund.refund_status || refund.status || '').toUpperCase();
  if (!outRefundNo) return { handled: false, reason: 'BAD_PAYLOAD' };
  try {
    return await db.withTransaction(async (tx) => {
      const rows = await tx.query('SELECT ' + BOOKING_COLS + ' FROM bookings WHERE out_refund_no = ? FOR UPDATE', [outRefundNo]);
      const booking = rows[0];
      if (!booking) {
        await recordPayEvent(tx, { outTradeNo: refund.out_trade_no || '', transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_UNKNOWN', payload: refund });
        return { handled: false, reason: 'ORDER_NOT_FOUND' };
      }
      if (refundStatus === 'SUCCESS') {
        if (booking.refunded) {
          await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_DUPLICATE', payload: refund });
          return { handled: true, duplicate: true };
        }
        await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId, outRefundNo, eventType: 'REFUND_SUCCESS', payload: refund });
        await tx.exec(
          "UPDATE bookings SET refunded = 1, refund_amount = price, refunded_at = ?, refund_id = ?, refund_pending = 0, refund_by = IFNULL(refund_by, 'wechat') WHERE id = ? AND refunded = 0",
          [Date.now(), String(refund.refund_id || booking.refund_id || ''), booking.id]
        );
        return { handled: true, duplicate: false };
      }
      if (refundStatus === 'ABNORMAL' || refundStatus === 'CLOSED') {
        await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId, outRefundNo, eventType: 'REFUND_' + refundStatus, payload: refund });
        await tx.exec('UPDATE bookings SET refund_pending = 0 WHERE id = ?', [booking.id]);
        return { handled: true, refundStatus };
      }
      await recordPayEvent(tx, { outTradeNo: booking.out_trade_no, transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_' + (refundStatus || 'OTHER'), payload: refund });
      return { handled: true, refundStatus };
    });
  } catch (e) {
    console.error('[store] 退款通知处理异常：' + e.message);
    return { handled: false, reason: 'INTERNAL_ERROR' };
  }
}

// ---------- 往期活动 ----------
async function getPastEvents() {
  const rows = await db.query('SELECT * FROM past_events ORDER BY start_date DESC');
  return { data: rows.map(withImageData).map((p) => ({
    id: p.id, image: p.image || '', name: p.name, startDate: p.start_date, endDate: p.end_date,
  })), error: null };
}

async function addPastEvent(payload) {
  const event = {
    id: genId('p'),
    image: normalizeImageField(payload.image, 'past') || '',
    name: (payload.name || '').trim(),
    startDate: payload.startDate,
    endDate: payload.endDate || payload.startDate,
  };
  await db.exec(
    'INSERT INTO past_events (id, image, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)',
    [event.id, event.image, event.name, event.startDate || '', event.endDate || '']
  );
  return { data: event, error: null };
}

async function removePastEvent(id) {
  const r = await db.exec('DELETE FROM past_events WHERE id = ?', [id]);
  if (r.affectedRows === 0) return { data: null, error: { code: 'NOT_FOUND', message: '往期活动不存在' } };
  return { data: true, error: null };
}

// ---------- 地址（P0 数据隔离：按 uid 隔离，uid 来自令牌） ----------
async function getAddresses(uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  const rows = await db.query('SELECT id, name, phone, detail FROM addresses WHERE uid = ? ORDER BY id', [key]);
  return { data: rows.map((a) => ({ id: a.id, name: a.name, phone: a.phone, detail: a.detail || '' })), error: null };
}

async function saveAddress(uid, payload) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  const name = String(payload.name || '').trim();
  const phone = String(payload.phone || '').trim();
  const detail = String(payload.detail || '').trim();
  if (!name || !phone || !detail) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请完整填写收件人、电话与地址' } };
  }
  if (payload.id) {
    const owned = await db.query('SELECT id FROM addresses WHERE id = ? AND uid = ?', [String(payload.id), key]);
    if (!owned.length) return { data: null, error: { code: 'NOT_FOUND', message: '地址不存在' } };
    await db.exec('UPDATE addresses SET name = ?, phone = ?, detail = ? WHERE id = ?', [name, phone, detail, String(payload.id)]);
    return { data: { id: String(payload.id), name, phone, detail }, error: null };
  }
  const addr = { id: genId('addr'), name, phone, detail };
  await db.exec(
    'INSERT INTO addresses (id, uid, name, phone, detail) VALUES (?, ?, ?, ?, ?)',
    [addr.id, key, name, phone, detail]
  );
  return { data: addr, error: null };
}

async function removeAddress(uid, id) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  const r = await db.exec('DELETE FROM addresses WHERE id = ? AND uid = ?', [String(id), key]);
  if (r.affectedRows === 0) return { data: null, error: { code: 'NOT_FOUND', message: '地址不存在' } };
  return { data: true, error: null };
}

// ---------- 预约须知（按活动配置） ----------
async function getActivityNotice(bannerId) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  return { data: banner.notice, error: null };
}

async function saveActivityNotice(bannerId, notice) {
  const banner = await findBanner(bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (notice && typeof notice.intro === 'string') banner.notice.intro = notice.intro;
  if (notice && Array.isArray(notice.questions)) {
    banner.notice.questions = notice.questions
      .filter((q) => q && typeof q.title === 'string' && q.title.trim() && typeof q.answer === 'string' && q.answer.trim())
      .map((q) => ({ id: q.id || genId('nq'), title: q.title.trim(), answer: q.answer.trim() }));
  }
  await db.exec('UPDATE banners SET notice = ? WHERE id = ?', [JSON.stringify(banner.notice), bannerId]);
  return { data: banner.notice, error: null };
}

// ---------- 用户 ----------
// 编辑资料：uid 必须来自令牌（P0）；只允许改自己的昵称与头像
async function upsertUser(uid, payload) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录' } };
  }
  const rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE uid = ?', [key]);
  const user = rows[0];
  if (!user) return { data: null, error: { code: 'NOT_FOUND', message: '用户不存在，请重新登录' } };
  const next = Object.assign({}, user);
  if (typeof payload.nickname === 'string' && payload.nickname) {
    next.nickname = payload.nickname;
    await db.exec('UPDATE users SET nickname = ? WHERE uid = ?', [payload.nickname, key]);
  }
  if (typeof payload.avatar === 'string') {
    next.avatar = normalizeAvatar(payload.avatar);
    await db.exec('UPDATE users SET avatar = ? WHERE uid = ?', [next.avatar, key]);
  }
  return { data: decorateUserRow(next), error: null };
}

function decorateUserRow(u) {
  return {
    uid: Number(u.uid) || 0,
    nickname: u.nickname,
    avatar: u.avatar || '',
    isAdmin: !!u.is_admin,
    createdAt: Number(u.created_at) || 0,
  };
}

async function getUser(uid) {
  const key = Number(uid);
  if (!Number.isFinite(key) || key <= 0) return null;
  const rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE uid = ?', [key]);
  return rows.length ? decorateUserRow(rows[0]) : null;
}

// 用户名合并迁移（微信登录首次绑定旧本地账号时）：同一事务内迁移预约与管理员标识
async function migrateLegacyAccount(tx, oldUid, newUid) {
  const oldRows = await tx.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE uid = ?', [oldUid]);
  const old = oldRows[0];
  if (!old) return;
  if (old.is_admin) await tx.exec('UPDATE users SET is_admin = 1 WHERE uid = ?', [newUid]);
  const newRows = await tx.query('SELECT nickname, avatar FROM users WHERE uid = ?', [newUid]);
  if (old.nickname && old.nickname !== '微信用户' && newRows.length && newRows[0].nickname === '微信用户') {
    await tx.exec('UPDATE users SET nickname = ? WHERE uid = ?', [old.nickname, newUid]);
  }
  if (old.avatar && newRows.length && !newRows[0].avatar) {
    await tx.exec('UPDATE users SET avatar = ? WHERE uid = ?', [old.avatar, newUid]);
  }
  await tx.exec('UPDATE bookings SET uid = ? WHERE uid = ?', [newUid, oldUid]);
  await tx.exec('UPDATE addresses SET uid = ? WHERE uid = ?', [newUid, oldUid]);
  await tokens.revokeForUid(oldUid);
  await tx.exec('DELETE FROM users WHERE uid = ?', [oldUid]);
}

// 微信登录：以 openid 绑定 UID（同一微信号跨设备数据互通）；返回用户与令牌（P0）
async function loginByWeChat(payload) {
  const openid = String((payload && payload.openid) || '').trim();
  if (!openid) return { data: null, error: { code: 'INVALID_OPENID', message: '微信身份标识无效' } };
  let rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE openid = ?', [openid]);
  let user = rows[0] || null;
  if (!user) {
    // 自增主键分配 UID（修复 MAX+1 并发撞号）；openid 唯一索引兜底并发注册
    try {
      const r = await db.exec(
        "INSERT INTO users (openid, nickname, avatar, is_admin, created_at) VALUES (?, '微信用户', '', 0, ?)",
        [openid, Date.now()]
      );
      user = { uid: r.insertId };
    } catch (e) {
      if (db.isDupEntryError(e)) {
        rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE openid = ?', [openid]);
        user = rows[0];
      } else {
        throw e;
      }
    }
    const migrateUid = Number((payload && payload.migrateUid) || 0);
    if (Number.isFinite(migrateUid) && migrateUid > 0 && migrateUid !== user.uid) {
      await db.withTransaction(async (tx) => {
        await migrateLegacyAccount(tx, migrateUid, user.uid);
      }).catch((e) => console.error('[store] 账号迁移失败：' + e.message));
    }
  }
  if (typeof payload.nickname === 'string' && payload.nickname) {
    await db.exec('UPDATE users SET nickname = ? WHERE uid = ?', [payload.nickname, user.uid]);
    user.nickname = payload.nickname;
  }
  if (typeof payload.avatar === 'string' && payload.avatar) {
    const avatar = normalizeAvatar(payload.avatar);
    if (avatar) {
      await db.exec('UPDATE users SET avatar = ? WHERE uid = ?', [avatar, user.uid]);
      user.avatar = avatar;
    }
  }
  const session = await tokens.issueToken(user.uid);
  const full = await getUser(user.uid);
  return { data: Object.assign({}, full, { token: session.token, tokenExpiresAt: session.expiresAt }), error: null };
}

// 本地游客登录（未配置 AppSecret 的开发/演示模式）：创建独立账号并签发令牌。
// 游客账号无 openid，无法发起微信支付；生产环境应配置 AppSecret 走真实微信登录。
async function guestLogin() {
  const r = await db.exec(
    "INSERT INTO users (openid, nickname, avatar, is_admin, created_at) VALUES (NULL, '微信用户', '', 0, ?)",
    [Date.now()]
  );
  const session = await tokens.issueToken(r.insertId);
  const user = await getUser(r.insertId);
  return { data: Object.assign({}, user, { token: session.token, tokenExpiresAt: session.expiresAt }), error: null };
}

// ---------- 管理员用户管理（管理端 H5 维护） ----------
async function listUsers(keyword, limit, onlyAdmins) {
  const kw = String(keyword || '').trim().toLowerCase();
  let rows;
  if (kw) {
    rows = await db.query(
      'SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE CAST(uid AS CHAR) LIKE ? OR LOWER(nickname) LIKE ? ORDER BY created_at DESC LIMIT 200',
      [kw + '%', '%' + kw + '%']
    );
    // UID 精确匹配优先
    rows.sort((a, b) => {
      const ra = String(a.uid) === kw ? 2 : String(a.uid).startsWith(kw) ? 1 : 0;
      const rb = String(b.uid) === kw ? 2 : String(b.uid).startsWith(kw) ? 1 : 0;
      return rb - ra || b.created_at - a.created_at;
    });
  } else if (onlyAdmins) {
    rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users WHERE is_admin = 1 ORDER BY created_at DESC LIMIT 200');
  } else {
    rows = await db.query('SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users ORDER BY created_at DESC LIMIT 200');
  }
  const max = Number(limit);
  const size = Number.isFinite(max) && max > 0 ? Math.min(Math.floor(max), 200) : (kw ? 50 : 20);
  return {
    data: rows.slice(0, size).map((u) => Object.assign(decorateUserRow(u), { createdAtText: formatTime(u.created_at) })),
    error: null,
  };
}

// 设置 / 取消管理员（只按 UID 定位）
async function setUserAdmin(uid, isAdmin) {
  const key = Number(uid);
  const r = await db.exec('UPDATE users SET is_admin = ? WHERE uid = ?', [isAdmin ? 1 : 0, key]);
  if (r.affectedRows === 0) return { data: null, error: { code: 'NOT_FOUND', message: '用户不存在' } };
  return { data: { uid: key, isAdmin: !!isAdmin }, error: null };
}

// ---------- 管理员账号密码 ----------
async function loginAdmin(payload) {
  const meta = await getMetaRow();
  if (!meta) return { data: null, error: { code: 'INVALID_CREDENTIALS', message: '管理员账号未初始化' } };
  const account = String((payload && (payload.account || payload.username)) || '').trim();
  const password = String((payload && payload.password) || '');
  if (!account || !password) {
    return { data: null, error: { code: 'INVALID_CREDENTIALS', message: '请输入管理员账号与密码' } };
  }
  if (!safeEqual(account, meta.admin_account) || !verifyPassword(password, meta.admin_password)) {
    return { data: null, error: { code: 'WRONG_PASSWORD', message: '管理员账号或密码错误' } };
  }
  return {
    data: { token: issueAdminToken(meta), account: meta.admin_account, unlocked: true },
    error: null,
  };
}

// 修改账号 / 密码：必须携带有效管理令牌（无需输入当前密码）；新密码至少 6 位。
async function changeAdminCredentials(payload, token) {
  const session = await verifyAdminToken(token);
  if (session.error) {
    return { data: null, error: session.error };
  }
  const newAccount = String((payload && (payload.newAccount || payload.account)) || '').trim();
  const newPassword = String((payload && (payload.newPassword || payload.password)) || '');
  const confirmPassword = payload && payload.confirmPassword !== undefined ? String(payload.confirmPassword) : '';
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(newAccount)) {
    return { data: null, error: { code: 'INVALID_ACCOUNT', message: '账号需为 3-32 位字母、数字、下划线、点或短横线' } };
  }
  if (newPassword.length < 6 || newPassword.length > 64) {
    return { data: null, error: { code: 'INVALID_PASSWORD', message: '新密码长度为 6-64 位' } };
  }
  if (confirmPassword && !safeEqual(confirmPassword, newPassword)) {
    return { data: null, error: { code: 'PASSWORD_MISMATCH', message: '两次输入的新密码不一致' } };
  }
  const hash = hashPassword(newPassword);
  await db.exec('UPDATE meta SET admin_account = ?, admin_password = ? WHERE id = 1', [newAccount, hash]);
  const meta = await getMetaRow();
  // 密钥随账号密码变化，旧令牌立即失效，返回新令牌给管理端。
  return { data: { token: issueAdminToken(meta), account: newAccount }, error: null };
}

async function checkAdminPassword(pw) {
  const meta = await getMetaRow();
  return meta ? verifyPassword(pw, meta.admin_password) : false;
}

module.exports = {
  init,
  todayStr,
  sweepBookings,
  getBanners,
  getAllBanners,
  addBanner,
  updateBanner,
  removeBanner,
  getActivityRegions,
  addActivityRegion,
  removeActivityRegion,
  getActivitySlots,
  getActivityDates,
  getSlotsByRegionDate,
  addSlotBatch,
  removeSlot,
  clearActivitySlots,
  createBooking,
  cancelBooking,
  getBookingByOutTradeNo,
  getBookingsByUser,
  getAllBookings,
  searchBookings,
  checkInBooking,
  checkInByCode,
  adminRefundBooking,
  createPayment,
  getPayStatus,
  processPayNotification,
  processRefundNotification,
  priceToFen,
  getPackages,
  addPackage,
  updatePackage,
  removePackage,
  getActivityNotice,
  saveActivityNotice,
  getPastEvents,
  addPastEvent,
  removePastEvent,
  getAddresses,
  saveAddress,
  removeAddress,
  upsertUser,
  getUser,
  loginByWeChat,
  guestLogin,
  listUsers,
  setUserAdmin,
  formatTime,
  loginAdmin,
  verifyAdminToken,
  changeAdminCredentials,
  checkAdminPassword,
};
