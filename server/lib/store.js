// 服务端数据层：仅使用 MySQL 持久化，小程序用户端与管理端 H5 共用同一数据库。
// 所有函数返回 Promise<{ data, error }>，不抛异常；不提供 JSON 文件降级路径。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const db = require('./db');
const wxpay = require('./wechatpay');
// 上传图片落盘目录（小程序 <image> 对超大 base64 data URL 渲染不可靠，统一存为文件、接口返回 URL）
const UPLOAD_DIR = path.join(__dirname, '..', 'uploads');
const THUMB_DIR = path.join(UPLOAD_DIR, 'thumbs'); // 小尺寸缩略图：真机预览不走网络域名校验，base64 直接渲染

const IMG_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' };

// ---------- 管理员账号安全 ----------
// 初次部署沿用原有密码 888888，新增默认账号 admin；首次登录后可自行修改账号与密码。
const DEFAULT_ADMIN_ACCOUNT = 'admin';
const DEFAULT_ADMIN_PASSWORD = '888888';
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

// 兼容历史明文密码：登录成功后由 ensureAdminMeta 统一升级为 scrypt 哈希。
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

// 令牌密钥绑定当前账号 + 密码哈希（改密后旧令牌立即失效），不再额外落盘密钥。
function adminKey(state) {
  return String(state.meta.adminAccount || '') + '|' + String(state.meta.adminPassword || '') + '|' + numSeed(state.meta);
}

function numSeed(meta) {
  const n = Number(meta && meta.seededAt);
  return Number.isFinite(n) ? n : 0;
}

function credentialFingerprint(state) {
  return crypto.createHash('sha256').update(adminKey(state)).digest('hex').slice(0, 16);
}

function issueAdminToken(state) {
  const now = Date.now();
  const payload = {
    a: String(state.meta.adminAccount || ''),
    v: credentialFingerprint(state),
    iat: now,
    exp: now + ADMIN_TOKEN_TTL_MS,
  };
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', adminKey(state)).update(body).digest());
  return body + '.' + sig;
}

async function verifyAdminToken(token) {
  const state = await loadDb();
  const value = String(token || '');
  const parts = value.split('.');
  if (parts.length !== 2) return { data: null, error: { code: 'UNAUTHORIZED', message: '请先登录管理账号' } };
  const expected = b64url(crypto.createHmac('sha256', adminKey(state)).update(parts[0]).digest());
  if (!safeEqual(parts[1], expected)) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已失效，请重新登录' } };
  }
  let payload = null;
  try {
    payload = JSON.parse(unb64url(parts[0]).toString('utf8'));
  } catch (e) {}
  if (!payload || payload.a !== state.meta.adminAccount || !safeEqual(payload.v, credentialFingerprint(state))) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已失效，请重新登录' } };
  }
  if (!Number.isFinite(payload.exp) || Date.now() > payload.exp) {
    return { data: null, error: { code: 'UNAUTHORIZED', message: '登录已过期，请重新登录' } };
  }
  return { data: { account: state.meta.adminAccount }, error: null };
}

// 空库 / 老库元数据归一：补默认账号，并把历史明文密码升级为哈希。
function ensureAdminMeta(state) {
  let changed = false;
  if (!state.meta || typeof state.meta !== 'object') {
    state.meta = { seededAt: Date.now(), adminAccount: DEFAULT_ADMIN_ACCOUNT, adminPassword: '' };
    changed = true;
  }
  if (typeof state.meta.adminAccount !== 'string' || !state.meta.adminAccount.trim()) {
    state.meta.adminAccount = DEFAULT_ADMIN_ACCOUNT;
    changed = true;
  }
  if (!state.meta.adminPassword) {
    state.meta.adminPassword = hashPassword(DEFAULT_ADMIN_PASSWORD);
    changed = true;
  } else if (!String(state.meta.adminPassword).startsWith('scrypt$')) {
    state.meta.adminPassword = hashPassword(String(state.meta.adminPassword));
    changed = true;
  }
  return changed;
}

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

// 把 data:image/...;base64,xxx 落盘为文件，返回可访问路径 /uploads/<name>；非 base64 原样返回 null
function saveDataUrlImage(dataUrl, prefix) {
  const m = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(String(dataUrl || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2].replace(/\s+/g, ''), 'base64');
  if (!buf.length) return null;
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  const name = prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8) + (IMG_EXT[m[1]] || '.png');
  fs.writeFileSync(path.join(UPLOAD_DIR, name), buf);
  const saved = '/uploads/' + name;
  makeThumb(saved); // 新上传图片自动生成缩略图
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

// 历史数据迁移：库里已存的 base64 图片一次性转成文件（启动时执行，有变更才落盘）
async function migrateDataUrlImages(state) {
  let changed = false;
  const fix = (obj, key, prefix) => {
    if (obj && typeof obj[key] === 'string' && obj[key].startsWith('data:image/')) {
      const saved = saveDataUrlImage(obj[key], prefix);
      if (saved) {
        obj[key] = saved;
        changed = true;
      }
    }
  };
  (state.banners || []).forEach((b) => fix(b, 'image', 'banner'));
  (state.pastEvents || []).forEach((p) => fix(p, 'image', 'past'));
  (state.users || []).forEach((u) => {
    fix(u, 'avatar', 'avatar');
    if (u.avatar && !isUsableImageUrl(u.avatar)) {
      u.avatar = ''; // 清理历史遗留的微信临时路径
      changed = true;
    }
  });
  if (changed) {
    console.log('[migrate] 已迁移 base64 图片并清理失效的临时图片地址，输出目录: server/uploads/');
    await saveDb(state);
  }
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

// 记录支付事件流水（幂等由 payment_events 唯一键 + 事件查重兜底）
function recordPayEvent(state, ev) {
  if (!Array.isArray(state.paymentEvents)) state.paymentEvents = [];
  const key = (e) => [e.eventType, e.transactionId || '', e.outRefundNo || ''].join('|');
  if (state.paymentEvents.some((e) => key(e) === key(ev))) return false;
  state.paymentEvents.push(Object.assign({ createdAt: Date.now() }, ev));
  return true;
}

// 退款状态主动同步：微信退款回调可能延迟或丢失，读取订单列表时按退款单号限频查单收敛状态
const REFUND_SYNC_INTERVAL_MS = 30 * 1000;
const lastRefundSyncAt = new Map(); // outRefundNo -> 上次查询时间（仅内存，重启后重新查）
async function syncPendingRefunds(state) {
  if (!wxpay.enabled()) return;
  const pending = state.bookings.filter((b) => b.refundPending && !b.refunded && b.outRefundNo);
  if (!pending.length) return;
  const now = Date.now();
  let changed = false;
  for (const bk of pending) {
    const last = lastRefundSyncAt.get(bk.outRefundNo) || 0;
    if (now - last < REFUND_SYNC_INTERVAL_MS) continue;
    lastRefundSyncAt.set(bk.outRefundNo, now);
    const q = await wxpay.queryRefund(bk.outRefundNo);
    if (q.error) continue;
    const status = String(q.data.refundStatus || '').toUpperCase();
    if (status === 'SUCCESS') {
      bk.refunded = true;
      bk.refundAmount = bk.price;
      bk.refundedAt = now;
      bk.refundPending = false;
      recordPayEvent(state, { outTradeNo: bk.outTradeNo, transactionId: bk.transactionId, outRefundNo: bk.outRefundNo, eventType: 'REFUND_QUERY_SUCCESS', payload: q.data });
      changed = true;
    } else if (status === 'ABNORMAL' || status === 'CLOSED') {
      bk.refundPending = false;
      recordPayEvent(state, { outTradeNo: bk.outTradeNo, transactionId: bk.transactionId, outRefundNo: bk.outRefundNo, eventType: 'REFUND_QUERY_' + status, payload: q.data });
      changed = true;
    }
  }
  if (changed) await saveDb(state);
}

// 释放订单占用的时段名额与套餐库存（超时关闭 / 取消 / 超时未核销作废共用）
// 注意：套餐按订单快照 packageId 匹配；若管理端删除并重建过套餐，旧订单取消时将找不到原套餐，
// 此时时段名额正常回退、套餐库存跳过并输出警告（需人工核对，避免库存虚耗）。
function releaseBookingQuota(state, booking) {
  const banner = state.banners.find((b) => Array.isArray(b.slots) && b.slots.some((s) => s.id === booking.slotId));
  const slot = banner && banner.slots.find((s) => s.id === booking.slotId);
  if (slot && slot.booked > 0) slot.booked -= 1;
  if (banner && booking.packageId) {
    const pkg = (banner.packages || []).find((p) => p.id === booking.packageId);
    if (pkg) {
      if (pkg.sold > 0) pkg.sold -= 1;
    } else {
      console.warn('[store] 释放名额：订单套餐已不存在（可能被删除重建），套餐库存未回退 booking=' + booking.id + ' packageId=' + booking.packageId);
    }
  }
}

// 关闭未支付订单：核销码作废 + 释放名额 + canceled 标记（不产生退款记录，因为未收款）
function closeUnpaidBooking(state, booking, reason) {
  const now = Date.now();
  booking.canceled = true;
  booking.canceledAt = now;
  booking.payStatus = 'unpaid';
  booking.qrPayload = '';
  booking.qrVoidedAt = now;
  booking.closeReason = reason || 'PAY_TIMEOUT';
  releaseBookingQuota(state, booking);
}

// 未支付超时扫描：pay_expire_at 已过且未支付 → 主动查微信（防止"已支付但通知延迟"误关单）→ 未支付则关闭
async function sweepPayTimeout(state) {
  const now = Date.now();
  const expired = state.bookings.filter(
    (b) => b.payStatus === 'unpaid' && !b.canceled && !b.refunded && b.payExpireAt && now >= b.payExpireAt
  );
  if (!expired.length) return;
  for (const bk of expired) {
    let paidOnWechat = false;
    if (wxpay.enabled() && bk.outTradeNo) {
      const q = await wxpay.queryOrder(bk.outTradeNo);
      if (!q.error && q.data.tradeState === 'SUCCESS' && Number(q.data.amountTotal) === priceToFen(bk.price)) {
        bk.payStatus = 'paid';
        bk.payAt = now;
        bk.transactionId = q.data.transactionId || bk.transactionId || '';
        recordPayEvent(state, { outTradeNo: bk.outTradeNo, transactionId: bk.transactionId, outRefundNo: '', eventType: 'QUERY_SUCCESS', payload: q.data });
        paidOnWechat = true;
      }
    }
    if (!paidOnWechat) closeUnpaidBooking(state, bk, 'PAY_TIMEOUT');
  }
  await saveDb(state);
}

// 超时未核销作废扫描：预约时段已结束仍未核销的订单直接作废（canceled），归入「已取消」分栏；
// 已支付订单不自动退款（钱已收，由管理员后台手动退款兜底，防止意外）；
// 作废同时释放时段名额与套餐占用（未核销不继续占位）。
async function sweepExpiredBookings(state) {
  const toVoid = state.bookings.filter(
    (b) => b.status === 'booked' && !b.canceled && !b.refunded && slotEnded(b.date, b.timeLabel)
  );
  if (!toVoid.length) return;
  const now = Date.now();
  for (const bk of toVoid) {
    bk.canceled = true;
    bk.canceledAt = now;
    bk.closeReason = 'CHECKIN_EXPIRED_VOID';
    if (bk.qrPayload) {
      bk.qrPayload = '';
      bk.qrVoidedAt = now;
    }
    releaseBookingQuota(state, bk); // unpaid 与 paid 都占用过名额，作废统一释放
  }
  await saveDb(state);
}

// 统一扫描入口：先同步退款状态（回调兜底），再关超时未支付订单，最后作废超时未核销订单
async function sweepBookings(state) {
  await syncPendingRefunds(state);
  await sweepPayTimeout(state);
  await sweepExpiredBookings(state);
}


// 8 位数字 UID：由数据库独立序列表原子分配（10000000 起），不扫描用户表、不需要遍历取最大值。
async function nextUid() {
  if (db.enabled) return db.allocateUid();
  // 仅兼容历史 JSON 存储；正式环境为 MySQL，不会走这里
  return 10000000 + Math.floor(Math.random() * 90000000);
}

// 9 位数字核销码：由数据库独立序列表原子分配，所有活动共用一套序列，天然全局唯一。
async function nextCheckinCode() {
  if (db.enabled) return String(await db.allocateCheckinCode());
  // 仅兼容历史 JSON 存储；正式环境为 MySQL，不会走这里
  return String(100000000 + Math.floor(Math.random() * 900000000));
}

// 核销码校验值（由预约 id 派生，4 位数字）——仅兼容历史 FEB|... 格式
function qrChecksum(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return (h % 9000) + 1000;
}

function buildQrPayload(bookingId) {
  return 'FEB|' + bookingId + '|' + qrChecksum(bookingId);
}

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
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function todayStr() {
  return dateStr(0);
}

function ensureBannerShape(banner) {
  // 预约开放窗口：毫秒时间戳，0 表示不限制（历史活动默认不限制）
  banner.startAt = Number(banner.startAt) || 0;
  banner.endAt = Number(banner.endAt) || 0;
  // 所有活动统一付费：历史 pay_required 字段仅作兼容，读取时一律强制为 true
  banner.payRequired = true;
  if (!Array.isArray(banner.regions)) banner.regions = [];
  if (!Array.isArray(banner.slots)) banner.slots = [];
  if (!Array.isArray(banner.packages)) banner.packages = [];
  // 须知按活动配置：每个活动独立一份；老活动从空的默认须知开始
  if (!banner.notice || typeof banner.notice !== 'object') {
    banner.notice = { intro: '', questions: [] };
  }
  if (typeof banner.notice.intro !== 'string') banner.notice.intro = '';
  if (!Array.isArray(banner.notice.questions)) banner.notice.questions = [];
  banner.notice.questions = banner.notice.questions
    .map((q) => {
      if (!q || typeof q !== 'object') return null;
      const title = typeof q.title === 'string' ? q.title : '';
      let answer = typeof q.answer === 'string' ? q.answer : '';
      if (!answer && Array.isArray(q.options) && Number.isInteger(q.answer)) answer = q.options[q.answer] || '';
      if (!title || !answer) return null;
      return { id: q.id || genId('nq'), title, answer };
    })
    .filter(Boolean);
  return banner;
}

// 后台填写的开放时间：datetime-local（YYYY-MM-DDTHH:mm）或毫秒时间戳；空值表示不限制。
// 解析失败返回 NaN，由调用方给出明确报错，不静默写入错误时间。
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

// 把开放窗口写入活动对象；返回错误（不修改对象）或 null
function applyWindowPatch(banner, patch) {
  const hasStart = Object.prototype.hasOwnProperty.call(patch, 'startAt');
  const hasEnd = Object.prototype.hasOwnProperty.call(patch, 'endAt');
  if (!hasStart && !hasEnd) return null;
  const start = hasStart ? parseWindowInput(patch.startAt) : Number(banner.startAt) || 0;
  const end = hasEnd ? parseWindowInput(patch.endAt) : Number(banner.endAt) || 0;
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return { error: { code: 'INVALID_BOOKING_WINDOW', message: '开放时间格式不正确，请按 YYYY-MM-DD HH:mm 填写' } };
  }
  if (start && end && end <= start) {
    return { error: { code: 'INVALID_BOOKING_WINDOW', message: '结束时间必须晚于开启时间' } };
  }
  banner.startAt = start;
  banner.endAt = end;
  return null;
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

// 对外输出的活动：补充可读时间与预约窗口状态，供小程序与管理端展示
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

// 预约须知已改为按活动配置（存于每个 banner.notice），全局须知已移除。

// ---------- 初始化与演示数据 ----------
function buildSeedDb() {
  function buildSlots(bannerId, regionDefs, dates, times) {
    const slots = [];
    let sn = 0;
    for (const region of regionDefs) {
      for (const date of dates) {
        for (const t of times) {
          sn += 1;
          const booked = (sn * 7) % 13; // 演示：预置不同剩余位数
          slots.push({
            id: bannerId + 's' + sn,
            regionId: region.id,
            date: date,
            timeLabel: t.timeLabel,
            capacity: 20,
            booked: Math.min(booked, 20),
            price: t.price,
          });
        }
      }
    }
    return slots;
  }

  const b1Regions = [{ id: 'b1r1', name: '静安嘉里中心' }, { id: 'b1r2', name: '前滩太古里' }];
  const b2Regions = [{ id: 'b2r1', name: '新天地' }];
  const b3Regions = [{ id: 'b3r1', name: '西岸美术馆' }];

  return {
    meta: {
      seededAt: Date.now(),
      adminAccount: DEFAULT_ADMIN_ACCOUNT,
      adminPassword: hashPassword(DEFAULT_ADMIN_PASSWORD),
    },
    users: [],
    banners: [
      {
        id: 'b1',
        image: '/assets/images/banner-1.jpg',
        title: '霓虹潮流快闪开业季',
        active: true,
        regions: b1Regions,
        slots: buildSlots('b1', b1Regions, [dateStr(1), dateStr(2), dateStr(3)], [
          { timeLabel: '10:00-11:00', price: 68 },
          { timeLabel: '11:00-12:00', price: 68 },
          { timeLabel: '14:00-15:00', price: 88 },
          { timeLabel: '19:00-20:00', price: 98 },
          { timeLabel: '20:00-21:00', price: 98 },
        ]),
      },
      {
        id: 'b2',
        image: '/assets/images/banner-2.jpg',
        title: '街头快闪市集·夜场',
        active: true,
        regions: b2Regions,
        slots: buildSlots('b2', b2Regions, [dateStr(1), dateStr(2)], [
          { timeLabel: '18:00-19:00', price: 58 },
          { timeLabel: '19:00-20:00', price: 78 },
          { timeLabel: '20:00-21:00', price: 78 },
        ]),
      },
      {
        id: 'b3',
        image: '/assets/images/banner-3.jpg',
        title: '几何艺术快闪展',
        active: true,
        regions: b3Regions,
        slots: buildSlots('b3', b3Regions, [dateStr(2), dateStr(4)], [
          { timeLabel: '09:00-10:00', price: 45 },
          { timeLabel: '10:00-11:00', price: 45 },
          { timeLabel: '14:00-15:00', price: 45 },
        ]),
      },
    ],
    pastEvents: [
      { id: 'p1', image: '/assets/images/banner-4.jpg', name: '暖光咖啡快闪店', startDate: '2026-09-20', endDate: '2026-09-25' },
      { id: 'p2', image: '/assets/images/banner-5.jpg', name: '潮玩手办收藏展', startDate: '2026-08-10', endDate: '2026-08-15' },
      { id: 'p3', image: '/assets/images/banner-6.jpg', name: '音乐快闪现场', startDate: '2026-06-28', endDate: '2026-07-02' },
    ],
    bookings: [],
    addresses: [],
  };
}

// MySQL 空库初始化：只写入管理员元数据，业务数据保持空白。
// 历史 buildSeedDb() 不再被调用，演示数据不会在清空后自动回填。
function buildEmptyDb() {
  return {
    meta: {
      seededAt: Date.now(),
      adminAccount: DEFAULT_ADMIN_ACCOUNT,
      adminPassword: hashPassword(DEFAULT_ADMIN_PASSWORD),
    },
    users: [],
    banners: [],
    pastEvents: [],
    bookings: [],
    addresses: [],
  };
}

// 数据一致性：不再使用进程内永久缓存（dbCache）。
// 历史缺陷：loadDb() 首次读取后把整个状态放进 dbCache，后续所有读写都命中这份内存快照，
// 永不失效。当后台管理端与小程序分属不同 Node 进程（或数据库被脚本/外部工具改动）时，
// 读取方一直返回旧快照 —— 表现为“后台配置了活动，前端却拉不到”；更严重的是，
// 持有旧快照的进程下一次写入会用旧数据全量覆盖 MySQL，导致新配置被静默冲掉。
// 修复：每次 loadDb() 都实时从 MySQL 读取最新状态，写入基于最新状态，保证多进程可见。
// 本项目数据量很小（几十条），全表读取开销可忽略。

function normalize(state) {
  if (!state || typeof state !== 'object') return null;
  if (!state.meta || typeof state.meta !== 'object') return null;
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.banners)) state.banners = [];
  if (!Array.isArray(state.pastEvents)) state.pastEvents = [];
  if (!Array.isArray(state.bookings)) state.bookings = [];
  if (!Array.isArray(state.addresses)) state.addresses = [];
  state.banners.forEach(ensureBannerShape);
  return state;
}

async function loadDb() {
  if (!db.enabled) throw new Error('MySQL 未连接，禁止读写本地 JSON 文件');

  try {
    const state = await db.loadState();
    if (state) {
      const normalized = normalize(state);
      if (normalized) {
        const metaChanged = ensureAdminMeta(normalized); // 老库：补默认账号、明文密码升级为哈希
        if (metaChanged) await persist(normalized);
        await migrateDataUrlImages(normalized);
        return normalized;
      }
    }
  } catch (e) {
    console.error('[mysql] 读取数据失败：' + e.message);
    throw e; // 不静默回退到另一份存储，避免两端数据分叉
  }

  // 安全护栏：库里已有业务数据但缺少 meta 时，拒绝「空库初始化」，避免覆盖既有数据
  if (await db.hasBusinessData()) {
    throw new Error(
      'MySQL 中已有业务数据但缺少 meta 元数据；为避免覆盖现有数据已停止启动。' +
      '请先执行 node scripts/repair-meta.js 补齐元数据（该脚本不修改业务数据）。'
    );
  }
  // 完全空库：只初始化管理员元数据，业务数据保持空白
  const empty = buildEmptyDb();
  await persist(empty);
  return empty;
}

// 落盘：仅 MySQL 全量事务写入
async function persist(state) {
  if (!db.enabled) throw new Error('MySQL 未连接，禁止写入本地 JSON 文件');
  await db.saveState(state);
}

async function saveDb(state) {
  try {
    await persist(state);
    return { data: true, error: null };
  } catch (e) {
    console.error('[storage] 写入失败：' + e.message);
    return { data: null, error: { code: 'SERVER_STORAGE', message: '数据库写入失败' } };
  }
}

// 启动时调用：必须连接 MySQL；空库只初始化管理员元数据
async function init() {
  const ok = await db.init();
  if (!ok || !db.enabled) throw new Error('MySQL 初始化失败：本项目仅支持 MySQL 持久化');
  await loadDb();
}

// ---------- 用户 ----------
// 用户唯一标识只有 uid（8 位数字，users 表自增主键）；不再有 user_id。
async function upsertUser(payload) {
  const state = await loadDb();
  const askedUid = Number(payload && payload.uid);
  let user = Number.isFinite(askedUid) && askedUid > 0
    ? state.users.find((u) => Number(u.uid) === askedUid) || null
    : null;
  if (!user) {
    user = {
      uid: await nextUid(),
      openid: typeof payload.openid === 'string' ? payload.openid : undefined,
      nickname: '微信用户',
      avatar: '',
      isAdmin: false, // 管理员标识：仅可通过管理端「管理员」页设置，用户端无法自行提升
      createdAt: Date.now(),
    };
    state.users.push(user);
  }
  if (typeof payload.nickname === 'string' && payload.nickname) user.nickname = payload.nickname;
  if (typeof payload.avatar === 'string') user.avatar = normalizeAvatar(payload.avatar);
  const res = await saveDb(state);
  return res.error ? res : { data: user, error: null };
}

async function getUser(uid) {
  const state = await loadDb();
  const key = Number(uid);
  return Number.isFinite(key) && key > 0 ? state.users.find((u) => Number(u.uid) === key) || null : null;
}

// 微信登录：以 openid 绑定 UID（同一微信号跨设备数据互通）。
// 首次用 openid 登录时，若客户端带来本机旧账号的 uid（migrateUid），
// 则把该旧账号的管理员标识、头像昵称与全部预约记录迁移到微信账号，避免历史数据丢失。
async function loginByWeChat(payload) {
  const openid = String((payload && payload.openid) || '').trim();
  if (!openid) return { data: null, error: { code: 'INVALID_OPENID', message: '微信身份标识无效' } };
  const state = await loadDb();
  let user = state.users.find((u) => u.openid === openid) || null;
  if (!user) {
    user = {
      uid: await nextUid(),
      openid,
      nickname: '微信用户',
      avatar: '',
      isAdmin: false,
      createdAt: Date.now(),
    };
    state.users.push(user);

    const migrateUid = Number((payload && payload.migrateUid) || 0);
    if (Number.isFinite(migrateUid) && migrateUid > 0 && migrateUid !== user.uid) {
      const old = state.users.find((u) => Number(u.uid) === migrateUid);
      if (old && old !== user) {
        user.isAdmin = !!old.isAdmin;
        if (old.nickname && old.nickname !== '微信用户') user.nickname = old.nickname;
        if (old.avatar) user.avatar = old.avatar;
        state.bookings.forEach((bk) => {
          if (Number(bk.uid) === migrateUid) bk.uid = user.uid; // 历史预约改挂微信账号
        });
        state.users = state.users.filter((u) => u !== old); // 移除旧账号，避免重复
      }
    }
  }
  if (typeof payload.nickname === 'string' && payload.nickname) user.nickname = payload.nickname;
  if (typeof payload.avatar === 'string' && payload.avatar) user.avatar = normalizeAvatar(payload.avatar);
  const res = await saveDb(state);
  return res.error ? res : { data: user, error: null };
}

// ---------- 管理员用户管理（管理端 H5 维护） ----------
// 用户列表（含管理员标识）：支持按 UID / 昵称搜索，UID 精确与前缀匹配优先。
// 用户量大时无需遍历全部列表，默认只返回最近 20 位。
function userMatchRank(user, keyword) {
  const uid = String(user.uid || '');
  const nickname = String(user.nickname || '').toLowerCase();
  if (uid && uid === keyword) return 6;
  if (uid && uid.startsWith(keyword)) return 5;
  if (nickname.startsWith(keyword)) return 2;
  if (nickname.indexOf(keyword) >= 0) return 1;
  return 0;
}

async function listUsers(keyword, limit, onlyAdmins) {
  const state = await loadDb();
  const kw = String(keyword || '').trim().toLowerCase();
  let list = state.users.map((u) => ({
    uid: Number(u.uid) || 0,
    nickname: u.nickname,
    avatar: u.avatar || '',
    isAdmin: !!u.isAdmin,
    createdAt: u.createdAt,
    createdAtText: formatTime(u.createdAt), // 后台直接展示可读注册时间
  }));
  // 管理员模块默认只展示已被赋权的用户；按关键词搜索时在全量用户中查找，
  // 否则将无法找到普通用户并为其赋权。
  if (onlyAdmins && !kw) list = list.filter((u) => u.isAdmin);
  if (kw) {
    list = list
      .map((u) => ({ u, rank: userMatchRank(u, kw) }))
      .filter((item) => item.rank > 0)
      .sort((a, b) => b.rank - a.rank || b.u.createdAt - a.u.createdAt)
      .map((item) => item.u);
  } else {
    list.sort((a, b) => b.createdAt - a.createdAt);
  }
  const max = Number(limit);
  const size = Number.isFinite(max) && max > 0 ? Math.min(Math.floor(max), 200) : (kw ? 50 : 20);
  return { data: list.slice(0, size), error: null };
}

// 设置 / 取消管理员（只按 UID 定位）
async function setUserAdmin(uid, isAdmin) {
  const state = await loadDb();
  const key = Number(uid);
  const user = Number.isFinite(key) && key > 0
    ? state.users.find((u) => Number(u.uid) === key) || null
    : null;
  if (!user) return { data: null, error: { code: 'NOT_FOUND', message: '用户不存在' } };
  user.isAdmin = !!isAdmin;
  const res = await saveDb(state);
  return res.error ? res : { data: { uid: user.uid, isAdmin: user.isAdmin }, error: null };
}

// ---------- 活动（Banner） ----------
async function getBanners() {
  const state = await loadDb();
  return { data: state.banners.filter((b) => b.active).map(ensureBannerShape).map(decorateBanner), error: null };
}

async function getAllBanners() {
  const state = await loadDb();
  return { data: state.banners.map(ensureBannerShape).map(decorateBanner), error: null };
}

function findBanner(state, id) {
  return state.banners.map(ensureBannerShape).find((b) => b.id === id) || null;
}

async function addBanner(payload) {
  const state = await loadDb();
  const banner = {
    id: genId('b'),
    image: normalizeImageField(payload.image, 'banner') || '',
    title: (payload.title || '').trim(),
    active: true,
    startAt: 0,
    endAt: 0,
    payRequired: true, // 所有活动统一付费，后台已无免费开关
    regions: [],
    slots: [],
    packages: [],
    notice: { intro: '', questions: [] },
  };
  state.banners.push(banner);
  const res = await saveDb(state);
  return res.error ? res : { data: banner, error: null };
}

async function updateBanner(id, patch) {
  const state = await loadDb();
  const banner = findBanner(state, id);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (typeof patch.title === 'string') banner.title = patch.title.trim();
  if (typeof patch.image === 'string' && patch.image) banner.image = normalizeImageField(patch.image, 'banner');
  if (typeof patch.active === 'boolean') banner.active = patch.active;
  // 支付设置已从后台移除：忽略旧客户端可能传来的 payRequired，所有活动恒为付费
  banner.payRequired = true;
  const windowError = applyWindowPatch(banner, patch);
  if (windowError) return windowError;
  const res = await saveDb(state);
  return res.error ? res : { data: banner, error: null };
}

async function removeBanner(id) {
  const state = await loadDb();
  const idx = state.banners.findIndex((b) => b.id === id);
  if (idx < 0) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  state.banners.splice(idx, 1);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 活动地区 ----------
async function getActivityRegions(bannerId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  return { data: banner.regions, error: null };
}

async function addActivityRegion(bannerId, name) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const region = { id: bannerId + '_' + genId('r'), name: (name || '').trim() };
  banner.regions.push(region);
  const res = await saveDb(state);
  return res.error ? res : { data: region, error: null };
}

async function removeActivityRegion(bannerId, regionId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const idx = banner.regions.findIndex((r) => r.id === regionId);
  if (idx < 0) return { data: null, error: { code: 'NOT_FOUND', message: '地区不存在' } };
  banner.regions.splice(idx, 1);
  banner.slots = banner.slots.filter((s) => s.regionId !== regionId);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 活动时段 ----------
async function getActivitySlots(bannerId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const list = banner.slots
    .slice()
    .sort((a, b) => (a.date + a.timeLabel > b.date + b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

async function getActivityDates(bannerId, regionId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: [], error: null };
  // 已结束活动也返回全部日期（用户端展示地址/日期/时段，过期项由客户端置灰不可选）
  const set = {};
  for (const s of banner.slots) {
    if (s.regionId === regionId) set[s.date] = true;
  }
  return { data: Object.keys(set).sort(), error: null };
}

async function getSlotsByRegionDate(bannerId, regionId, date) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: [], error: null };
  const list = banner.slots
    .filter((s) => s.regionId === regionId && s.date === date)
    .sort((a, b) => (a.timeLabel > b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

async function addSlotBatch(bannerId, payload) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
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
  // 时间段统一归一为 HH:MM-HH:MM 并去重；格式非法直接拒绝，避免产生无法核销的时段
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
    banner.slots.push({
      id: genId('s'),
      regionId: payload.regionId,
      date: payload.date,
      timeLabel: timeLabel,
      capacity: Math.floor(capacity),
      booked: 0,
      price: Math.round(price * 100) / 100,
    });
    created += 1;
  }
  const res = await saveDb(state);
  return res.error ? res : { data: { created, requested: timeLabels.length }, error: null };
}

async function removeSlot(bannerId, slotId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  const idx = banner.slots.findIndex((s) => s.id === slotId);
  if (idx < 0) return { data: null, error: { code: 'NOT_FOUND', message: '时段不存在' } };
  banner.slots.splice(idx, 1);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// 清空活动的全部已设时段（预约记录保留）
async function clearActivitySlots(bannerId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  banner.slots = [];
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 活动套餐 ----------
// 套餐按「活动 + 地区」配置：每个套餐有自己的总数 quantity 与已售 sold，同一地区所有时段共用库存。
// 时段的 capacity/booked 是「每个时间段的人数名额」，被该地区所有套餐共用。
// 历史套餐没有 regionId 时视为通用套餐，仍可展示；新建套餐必须指定地区。
function normalizePackage(p) {
  return {
    id: p.id || genId('pkg'),
    regionId: p.regionId ? String(p.regionId) : '',
    name: String(p.name || '').trim(),
    price: Math.round(Number(p.price || 0) * 100) / 100,
    quantity: Math.max(0, Math.floor(Number(p.quantity || 0))),
    sold: Math.max(0, Math.floor(Number(p.sold || 0))),
  };
}

function validRegion(banner, regionId) {
  return Array.isArray(banner.regions) && banner.regions.some((r) => r.id === regionId);
}

async function getPackages(bannerId, regionId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (!Array.isArray(banner.packages)) banner.packages = [];
  const list = regionId
    ? banner.packages.filter((p) => !p.regionId || p.regionId === regionId)
    : banner.packages;
  return { data: list, error: null };
}

async function addPackage(bannerId, payload) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (!Array.isArray(banner.packages)) banner.packages = [];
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
  const pkg = normalizePackage({ ...payload, regionId, name, price, quantity, sold: 0 });
  banner.packages.push(pkg);
  const res = await saveDb(state);
  return res.error ? res : { data: pkg, error: null };
}

async function updatePackage(bannerId, pkgId, patch) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (!Array.isArray(banner.packages)) banner.packages = [];
  const pkg = banner.packages.find((p) => p.id === pkgId);
  if (!pkg) return { data: null, error: { code: 'NOT_FOUND', message: '套餐不存在' } };
  if (patch.regionId !== undefined) {
    const regionId = String(patch.regionId || '').trim();
    if (!regionId || !validRegion(banner, regionId)) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请选择有效的适用地区' } };
    }
    pkg.regionId = regionId;
  }
  if (typeof patch.name === 'string') {
    const name = patch.name.trim();
    if (!name) return { data: null, error: { code: 'INVALID_PAYLOAD', message: '套餐名称不能为空' } };
    pkg.name = name;
  }
  if (patch.price !== undefined) {
    const price = Number(patch.price);
    if (!isFinite(price) || price <= 0) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '价格须大于 0 元（所有套餐均需付费）' } };
    }
    pkg.price = Math.round(price * 100) / 100;
  }
  if (patch.quantity !== undefined) {
    const quantity = Number(patch.quantity);
    if (!isFinite(quantity) || quantity < 0 || Math.floor(quantity) !== quantity) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '数量必须为非负整数' } };
    }
    // 数量不得低于已售，避免出现 sold > quantity 的负值库存
    if (quantity < (pkg.sold || 0)) {
      return { data: null, error: { code: 'INVALID_PAYLOAD', message: '数量不能小于已售数量 ' + pkg.sold } };
    }
    pkg.quantity = quantity;
  }
  const res = await saveDb(state);
  return res.error ? res : { data: pkg, error: null };
}

async function removePackage(bannerId, pkgId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  if (!Array.isArray(banner.packages)) banner.packages = [];
  const pkg = banner.packages.find((p) => p.id === pkgId);
  if (!pkg) return { data: null, error: { code: 'NOT_FOUND', message: '套餐不存在' } };
  // 已被预约的套餐不允许删除，否则历史预约的套餐快照无处可查、库存无法回退
  const used = state.bookings.some((b) => b.packageId === pkgId && !b.canceled);
  if (used) {
    return { data: null, error: { code: 'PACKAGE_IN_USE', message: '该套餐已有预约记录，不能删除；可将数量改为 0 使其停售' } };
  }
  banner.packages = banner.packages.filter((p) => p.id !== pkgId);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 预约 ----------
async function createBooking(payload) {
  const state = await loadDb();
  const name = String(payload.name || '').trim();
  if (!isValidChineseName(name)) {
    return { data: null, error: { code: 'INVALID_NAME', message: '姓名必须为至少两位汉字' } };
  }
  let hit = null;
  for (const b of state.banners) {
    ensureBannerShape(b);
    const slot = b.slots.find((s) => s.id === payload.slotId);
    if (slot) {
      const region = b.regions.find((r) => r.id === slot.regionId);
      hit = { banner: b, slot, region };
      break;
    }
  }
  if (!hit) return { data: null, error: { code: 'NOT_FOUND', message: '该时段已下架' } };
  if (slotEnded(hit.slot.date, hit.slot.timeLabel)) {
    return { data: null, error: { code: 'SLOT_ENDED', message: '该时段已结束，无法预约' } };
  }
  // 预约开放窗口由后台按活动配置；窗口外一律不接受新预约
  const windowState = bookingWindowState(hit.banner);
  if (windowState === 'upcoming') {
    return {
      data: null,
      error: { code: 'BOOKING_NOT_STARTED', message: '预约尚未开放，开放时间：' + formatTime(hit.banner.startAt) },
    };
  }
  if (windowState === 'ended') {
    return {
      data: null,
      error: { code: 'BOOKING_CLOSED', message: '预约已结束，结束时间：' + formatTime(hit.banner.endAt) },
    };
  }
  if (hit.slot.booked >= hit.slot.capacity) {
    return { data: null, error: { code: 'SLOT_FULL', message: '该时段已约满' } };
  }
  // 套餐校验：必须选择当前活动、且适用于该时段的地区的套餐；无 regionId 的历史套餐视为通用。
  if (!Array.isArray(hit.banner.packages)) hit.banner.packages = [];
  const pkg = hit.banner.packages.find(
    (p) => p.id === payload.packageId && (!p.regionId || p.regionId === hit.slot.regionId)
  );
  if (!pkg) {
    const crossRegion = hit.banner.packages.some((p) => p.id === payload.packageId);
    return {
      data: null,
      error: crossRegion
        ? { code: 'PACKAGE_REGION_MISMATCH', message: '该套餐不适用于所选地区，请重新选择' }
        : { code: 'PACKAGE_NOT_FOUND', message: '请选择有效的套餐' },
    };
  }
  if ((pkg.sold || 0) >= pkg.quantity) {
    return { data: null, error: { code: 'PACKAGE_SOLD_OUT', message: '该套餐已售罄，请选择其他套餐' } };
  }
  // 新规则：同一身份信息（身份证号）+ 同一地点 + 同一日期时段只能预约一次；
  // 已取消（canceled=true）的记录资格已释放，不再计入；其他地点/时段仍可正常预约。
  const idNorm = normalizeIdNumber(payload.idNumber);
  const dup = state.bookings.find((bk) => {
    if (bk.canceled) return false;
    const sameIdentity = idNorm
      ? normalizeIdNumber(bk.idNumber) === idNorm
      : Number(bk.uid) === Number(payload.uid); // 历史数据无身份证时回退到 UID
    return (
      sameIdentity &&
      bk.regionId === hit.slot.regionId &&
      bk.date === hit.slot.date &&
      bk.timeLabel === hit.slot.timeLabel
    );
  });
  if (dup) {
    return { data: null, error: { code: 'DUPLICATED', message: '该身份信息已预约过此地点的此时段，可改约其他时段' } };
  }
  // 所有产品统一付费：服务端未配置微信支付或套餐未定价时直接拒绝，绝不降级为免费预约
  if (!wxpay.enabled()) {
    return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，暂无法预约，请联系管理员' } };
  }
  if (!(Number(pkg.price) > 0)) {
    return { data: null, error: { code: 'INVALID_PRICE', message: '该套餐未设置有效价格，暂无法预约' } };
  }
  hit.slot.booked += 1;
  pkg.sold = (pkg.sold || 0) + 1; // 套餐库存独立扣减（与时段人数名额分开）
  // 核销码在写入前由数据库序列分配，保证跨活动全局唯一；写入失败时号作废也不复用
  const checkinCode = await nextCheckinCode();
  const booking = {
    id: genId('bk'),
    checkinCode,
    uid: Number(payload.uid) || 0,
    name,
    idNumber: payload.idNumber,
    activityId: hit.banner.id,
    activityTitle: hit.banner.title,
    regionId: hit.slot.regionId,
    regionName: hit.region ? hit.region.name : '未知地区',
    slotId: hit.slot.id,
    packageId: pkg.id,
    packageName: pkg.name,
    date: hit.slot.date,
    timeLabel: hit.slot.timeLabel,
    price: pkg.price, // 价格取所选套餐，而非时段

    status: 'booked', // booked | checked
    // 二维码与明文凭证均为纯数字核销码
    qrPayload: checkinCode,
    refunded: false,
    refundAmount: 0,
    createdAt: Date.now(),
  };
  // 所有订单统一进入待支付：保留名额，15 分钟内完成微信支付，超时自动关闭并释放名额
  booking.payStatus = 'unpaid';
  booking.outTradeNo = genOutTradeNo();
  booking.payExpireAt = booking.createdAt + PAY_EXPIRE_MS;
  booking.transactionId = '';
  booking.refundId = '';
  booking.outRefundNo = '';
  booking.refundPending = false;
  state.bookings.push(booking);
  const res = await saveDb(state);
  if (res.error) {
    hit.slot.booked -= 1;
    pkg.sold = (pkg.sold || 0) - 1;
    return res;
  }
  return { data: booking, error: null };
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
// 返回 null 表示时段格式异常，依赖该时段的核销/取消操作应拒绝执行
function slotWindowMs(date, timeLabel) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const label = normalizeTimeLabel(timeLabel);
  if (!d || !label) return null;
  const t = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(label);
  const startMin = Number(t[1]) * 60 + Number(t[2]);
  const endMin = Number(t[3]) * 60 + Number(t[4]);
  if (startMin === endMin) return null;
  const dayMs = Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]));
  // 北京时间 = UTC+8，把本地钟面时间减 8 小时换成 UTC 得到绝对时刻
  const beijingOffset = 8 * 60 * 60 * 1000;
  const start = dayMs + startMin * 60 * 1000 - beijingOffset;
  let end = dayMs + endMin * 60 * 1000 - beijingOffset;
  if (end <= start) end += 24 * 60 * 60 * 1000; // 跨零点时段
  return { start, end };
}

// 预约时段开始时刻（UTC 毫秒），异常时段返回 0
function slotStartMs(date, timeLabel) {
  const w = slotWindowMs(date, timeLabel);
  return w ? w.start : 0;
}

// 时段是否已结束：以该时段结束时刻为准（系统自动识别过期，无需人工标记）
function slotEnded(date, timeLabel) {
  const w = slotWindowMs(date, timeLabel);
  if (!w) return false; // 非标准格式的时间段不自动判过期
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

// 身份信息归一：身份证号统一大写去空格（历史数据可能为空）
function normalizeIdNumber(id) {
  return String(id || '').trim().toUpperCase();
}

// 姓名必须为至少两位汉字（前后端统一约束，防止绕过前端提交）
function isValidChineseName(name) {
  return /^[\u4e00-\u9fa5]{2,}$/.test(String(name || '').trim());
}

// 已支付订单：预约时段开始前 24 小时以上可自助取消；未支付订单不受此限制
const CANCEL_LEAD_MS = 24 * 60 * 60 * 1000;

// displayStatus：booked（正常）| checked（已核销）| canceled（已取消）
// 超时未核销的订单直接作废（sweepExpiredBookings 落库），展示层同时兜底：时段已结束未核销 → 归入「已取消」分栏。
// 已支付作废订单不自动退款，由管理员后台手动退款兜底；核销仅限对应时段内。
function decorateBooking(booking) {
  const phase = checkInPhase(booking.date, booking.timeLabel);
  let displayStatus = booking.status;
  if (booking.canceled) displayStatus = 'canceled';
  else if (booking.status === 'checked') displayStatus = 'checked';
  // 已退款订单（用户提前取消 / 管理员退款）归入「已取消」，不再展示取消按钮
  else if (booking.refunded) displayStatus = 'canceled';
  // 时段已结束仍未核销：直接作废，归入「已取消」，不再显示在「已预约」
  else if (booking.status === 'booked' && phase === 'expired') displayStatus = 'canceled';
  // 支付展示字段：canPay=未支付且未超时（前端显示「去支付」），payExpired=未支付且已超时（即将被关闭）
  const payStatus = booking.payStatus === 'unpaid' ? 'unpaid' : 'paid';
  const payExpired = payStatus === 'unpaid' && !booking.canceled && !!booking.payExpireAt && Date.now() >= booking.payExpireAt;
  const canPay = payStatus === 'unpaid' && !booking.canceled && !booking.refunded && !payExpired;
  const payRemainingMs = canPay && booking.payExpireAt ? Math.max(0, booking.payExpireAt - Date.now()) : 0;
  return Object.assign({}, booking, {
    displayStatus,
    checkInPhase: phase,
    payStatus,
    payExpired,
    canPay,
    payRemainingMs,
    payExpireAtText: booking.payExpireAt ? formatTime(booking.payExpireAt) : '',
    payAtText: booking.payAt ? formatTime(booking.payAt) : '',
  });
}

async function getBookingsByUser(uid) {
  const state = await loadDb();
  await sweepBookings(state);
  const key = Number(uid);
  const list = state.bookings
    .filter((b) => Number(b.uid) === key)
    .map(decorateBooking)
    .sort((a, b) => (a.date + a.timeLabel < b.date + b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

// 微信订单中心跳转用的订单详情：按商户订单号查询，只返回脱敏字段。
// 不返回身份证号、核销码、二维码内容，保证微信订单中心跳转时只展示必要信息。
async function getBookingByOutTradeNo(outTradeNo) {
  const no = String(outTradeNo || '').trim().toUpperCase();
  if (!no || no.length > 32) {
    return { data: null, error: { code: 'INVALID_ORDER_NO', message: '订单号无效' } };
  }
  const state = await loadDb();
  await sweepBookings(state);
  const booking = state.bookings.find((b) => String(b.outTradeNo || '').toUpperCase() === no);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '未找到对应订单' } };
  const d = decorateBooking(booking);
  const name = String(booking.name || '');
  let statusText;
  if (d.canceled) statusText = d.refunded ? '已取消 · 已退款' : '已取消';
  else if (d.refunded) statusText = '已退款';
  else if (d.displayStatus === 'checked') statusText = '已完成';
  else if (d.payStatus === 'unpaid') statusText = d.payExpired ? '已关闭' : '待支付';
  else statusText = '已支付';
  return {
    data: {
      outTradeNo: booking.outTradeNo,
      statusText,
      activityTitle: booking.activityTitle || '',
      regionName: booking.regionName || '',
      date: booking.date || '',
      timeLabel: booking.timeLabel || '',
      packageName: booking.packageName || '',
      price: d.price,
      nameMasked: name ? name[0] + '*'.repeat(Math.max(1, name.length - 1)) : '',
      payStatus: d.payStatus,
      transactionId: d.transactionId || '',
      refunded: !!d.refunded,
      refundAmount: d.refundAmount || 0,
      createdAtText: formatTime(booking.createdAt),
      payAtText: d.payAtText,
      canceledAtText: booking.canceledAt ? formatTime(booking.canceledAt) : '',
    },
    error: null,
  };
}

async function getAllBookings() {
  const state = await loadDb();
  await sweepBookings(state);
  const list = state.bookings
    .map(decorateBooking)
    .sort((a, b) => b.createdAt - a.createdAt);
  return { data: list, error: null };
}

// 管理端订单搜索：按姓名或身份证号（支持部分匹配）跨活动查找，最多返回 50 条
async function searchBookings(keyword) {
  const state = await loadDb();
  await sweepBookings(state);
  const kw = String(keyword || '').trim().toLowerCase();
  if (!kw) return { data: [], error: null };
  const list = state.bookings
    .filter((b) =>
      String(b.name || '').toLowerCase().indexOf(kw) >= 0 ||
      String(b.idNumber || '').toLowerCase().indexOf(kw) >= 0
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 50)
    .map(decorateBooking);
  return { data: list, error: null };
}

// 用户自助取消预约：未支付订单随时可取消（不产生退款）；已支付订单仅开始前 24 小时以上可取消，取消后原路退款
// 效果：核销码作废 + 释放预约名额与预约资格（同一身份可再次预约该时段）
async function cancelBooking(id, uid) {
  const state = await loadDb();
  const booking = state.bookings.find((b) => b.id === id);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (booking.canceled) {
    return { data: null, error: { code: 'ALREADY_CANCELED', message: '该预约已取消' } };
  }
  if (booking.status === 'checked') {
    return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销，无法取消' } };
  }
  // 票款已退回（用户取消 / 管理员退款）的订单禁止再次操作，避免重复退款
  if (booking.refunded) {
    return { data: null, error: { code: 'ALREADY_REFUNDED', message: '该订单票款已退回，无需重复操作' } };
  }
  if (uid && Number(booking.uid) !== Number(uid)) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能取消本人的预约' } };
  }
  // 未支付订单：随时可取消，仅释放名额与资格；已支付订单：必须在开始前 24 小时以上
  if (booking.payStatus !== 'unpaid') {
    const startMs = slotStartMs(booking.date, booking.timeLabel);
    if (!startMs) {
      return { data: null, error: { code: 'INVALID_TIME', message: '预约时段信息异常，无法取消' } };
    }
    if (Date.now() > startMs - CANCEL_LEAD_MS) {
      return { data: null, error: { code: 'TOO_LATE', message: '已支付订单需在预约时段开始前 24 小时以上取消' } };
    }
  }

  const now = Date.now();
  // 微信支付的已支付订单：发起原路退款；退款受理后视为已退款（受理中先标记 refundPending，通知/查询确认后置 refunded）
  if (booking.payStatus === 'paid' && booking.transactionId) {
    if (!wxpay.enabled()) {
      return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，无法原路退款，请联系管理员' } };
    }
    const outRefundNo = genOutRefundNo(booking.id);
    const r = await wxpay.refund({
      outTradeNo: booking.outTradeNo,
      outRefundNo,
      refundFen: priceToFen(booking.price),
      totalFen: priceToFen(booking.price),
      reason: '用户取消预约',
    });
    if (r.error) {
      return { data: null, error: { code: 'REFUND_FAIL', message: '微信退款发起失败：' + r.error.message } };
    }
    booking.outRefundNo = r.data.outRefundNo || outRefundNo;
    booking.refundId = r.data.refundId || '';
    if (r.data.refundStatus === 'SUCCESS') {
      booking.refunded = true;
      booking.refundAmount = booking.price;
      booking.refundedAt = now;
      booking.refundBy = 'user';
      booking.refundPending = false;
      recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId: booking.transactionId, outRefundNo: booking.outRefundNo, eventType: 'REFUND_SUCCESS', payload: r.data });
    } else {
      // PROCESSING：等待微信退款异步通知或查询确认
      booking.refundPending = true;
      recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId: booking.transactionId, outRefundNo: booking.outRefundNo, eventType: 'REFUND_ACCEPTED', payload: r.data });
    }
    booking.canceled = true;
    booking.canceledAt = now;
    booking.qrPayload = '';
    booking.qrVoidedAt = now;
    releaseBookingQuota(state, booking);
    const res = await saveDb(state);
    return res.error ? res : { data: decorateBooking(booking), error: null };
  }

  booking.canceled = true;
  booking.canceledAt = now;
  // 全额原路退回（免费/演示订单无真实资金流，直接作废并释放）
  if (booking.payStatus !== 'unpaid') {
    booking.refunded = true;
    booking.refundAmount = booking.price;
    booking.refundedAt = now;
    booking.refundBy = 'user';
  }
  // 核销码作废：清空 payload；历史流传的旧扫码也会被 canceled 拦截
  booking.qrPayload = '';
  booking.qrVoidedAt = now;
  // 释放名额：对应时段 booked 计数回退（人数名额，所有套餐共用）
  releaseBookingQuota(state, booking);

  const res = await saveDb(state);
  return res.error ? res : { data: decorateBooking(booking), error: null };
}

// 核销：只能核销该订单预约时间段内的入场，提前或超时均拒绝；仅标记入场，不触发退款
async function checkInBooking(id) {
  const state = await loadDb();
  const booking = state.bookings.find((b) => b.id === id);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (booking.canceled) {
    return { data: null, error: { code: 'CANCELED', message: '该预约已取消，核销码已作废' } };
  }
  if (booking.status === 'checked') {
    return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销过，请勿重复扫码' } };
  }
  if (booking.refunded && booking.status === 'booked') {
    return { data: null, error: { code: 'REFUNDED', message: '该预约已退款，无法核销' } };
  }
  // 未支付订单不得核销（免费活动订单 payStatus 恒为 paid，不受影响）
  if (booking.payStatus === 'unpaid') {
    return { data: null, error: { code: 'CHECKIN_UNPAID', message: '该预约尚未支付，无法核销' } };
  }
  // 核销时间窗：以订单自身的预约日期与时间段为准，提前 / 超时均不予通过
  const phase = checkInPhase(booking.date, booking.timeLabel);
  if (phase === 'invalid') {
    return { data: null, error: { code: 'INVALID_TIME', message: '预约时段信息异常，无法核销，请联系管理员' } };
  }
  if (phase === 'upcoming') {
    return { data: null, error: { code: 'CHECKIN_TOO_EARLY', message: '未到预约时间段，提前核销不予通过' } };
  }
  if (phase === 'expired') {
    return { data: null, error: { code: 'CHECKIN_EXPIRED', message: '预约时间段已结束，超时核销不予通过' } };
  }
  booking.status = 'checked';
  booking.checkedAt = Date.now();
  const res = await saveDb(state);
  return res.error ? res : { data: decorateBooking(booking), error: null };
}

// 解析核销码并核销：新格式为 9 位纯数字（全局唯一）；兼容历史 FEB|<bookingId>|<checksum> 二维码
async function checkInByCode(code) {
  const raw = String(code || '').trim();
  if (!raw) {
    return { data: null, error: { code: 'INVALID_CODE', message: '核销码为空' } };
  }
  const state = await loadDb();
  let booking = null;
  if (/^\d{9,12}$/.test(raw)) {
    booking = state.bookings.find((b) => (b.checkinCode && b.checkinCode === raw) || (!b.checkinCode && b.qrPayload === raw));
    if (!booking) {
      return { data: null, error: { code: 'INVALID_CODE', message: '核销码不存在，请核对后重试' } };
    }
  } else {
    const parts = raw.split('|');
    if (parts.length !== 3 || parts[0] !== 'FEB') {
      return { data: null, error: { code: 'INVALID_CODE', message: '核销码无效，请扫描用户预约凭证' } };
    }
    const [, bookingId, checksum] = parts;
    if (qrChecksum(bookingId) !== Number(checksum)) {
      return { data: null, error: { code: 'INVALID_CODE', message: '二维码校验失败，凭证可能被篡改' } };
    }
    booking = state.bookings.find((b) => b.id === bookingId);
    if (!booking) {
      return { data: null, error: { code: 'INVALID_CODE', message: '预约不存在' } };
    }
  }
  return checkInBooking(booking.id);
}

// 管理员手工退款：全额原路退回并作废核销码
// 分支：微信支付订单（有 transactionId）→ 微信原路退款；免费/演示订单 → 直接置退款标记
// 已取消但已支付的订单（如超时关闭后微信通知才到）也可退款，避免用户付款却失去名额
async function adminRefundBooking(id) {
  const state = await loadDb();
  await sweepBookings(state);
  const booking = state.bookings.find((b) => b.id === id);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (booking.refunded) {
    return { data: null, error: { code: 'ALREADY_REFUNDED', message: '该预约已退款，请勿重复操作' } };
  }
  if (booking.status === 'checked' && !booking.canceled) {
    return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销入场，无法退款' } };
  }
  const now = Date.now();
  if (booking.payStatus === 'paid' && booking.transactionId) {
    if (!wxpay.enabled()) {
      return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，无法原路退款' } };
    }
    const outRefundNo = genOutRefundNo(booking.id);
    const r = await wxpay.refund({
      outTradeNo: booking.outTradeNo,
      outRefundNo,
      refundFen: priceToFen(booking.price),
      totalFen: priceToFen(booking.price),
      reason: '管理员退款',
    });
    if (r.error) {
      return { data: null, error: { code: 'REFUND_FAIL', message: '微信退款发起失败：' + r.error.message } };
    }
    booking.outRefundNo = r.data.outRefundNo || outRefundNo;
    booking.refundId = r.data.refundId || '';
    booking.refundBy = 'admin';
    if (r.data.refundStatus === 'SUCCESS') {
      booking.refunded = true;
      booking.refundAmount = booking.price;
      booking.refundedAt = now;
      booking.refundPending = false;
      recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId: booking.transactionId, outRefundNo: booking.outRefundNo, eventType: 'REFUND_SUCCESS', payload: r.data });
    } else {
      booking.refundPending = true;
      recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId: booking.transactionId, outRefundNo: booking.outRefundNo, eventType: 'REFUND_ACCEPTED', payload: r.data });
    }
  } else {
    // 未收款订单：无资金流，直接作废凭证（免费订单语义）
    booking.refunded = true;
    booking.refundAmount = booking.price;
    booking.refundedAt = now;
    booking.refundBy = 'admin';
    booking.refundPending = false;
  }
  // 核销码作废：退款后凭证立即失效
  booking.qrPayload = '';
  booking.qrVoidedAt = now;
  // 已占用名额的支付订单退款后释放名额（已关闭订单在关闭时已释放，不重复回退）
  if (booking.payStatus === 'paid' && !booking.canceled) releaseBookingQuota(state, booking);
  const res = await saveDb(state);
  return res.error ? res : { data: decorateBooking(booking), error: null };
}

// ---------- 微信支付：下单 / 状态查询 / 通知处理 ----------
// 发起支付：校验订单归属与状态后调 JSAPI 下单，返回 wx.requestPayment 参数
// 金额由服务端按订单 price 快照换算为分，绝不信任前端
async function createPayment(bookingId, uid) {
  const state = await loadDb();
  await sweepBookings(state);
  const booking = state.bookings.find((b) => b.id === bookingId);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (uid && Number(booking.uid) !== Number(uid)) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能支付本人的预约' } };
  }
  if (booking.canceled) return { data: null, error: { code: 'ORDER_CLOSED', message: '该预约已关闭，请重新预约' } };
  if (booking.refunded) return { data: null, error: { code: 'ALREADY_REFUNDED', message: '该预约已退款' } };
  if (booking.status === 'checked') return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销，无需支付' } };
  if (booking.payStatus === 'paid') {
    return { data: null, error: { code: 'ALREADY_PAID', message: '该预约已支付，无需重复支付' } };
  }
  if (!wxpay.enabled()) {
    return { data: null, error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，暂时无法支付' } };
  }
  const user = state.users.find((u) => Number(u.uid) === Number(booking.uid));
  if (!user || !user.openid) {
    return { data: null, error: { code: 'NO_OPENID', message: '未获取到微信身份，请重新登录后再支付' } };
  }
  const r = await wxpay.prepayJsapi({
    description: booking.activityTitle || '快闪活动预约',
    outTradeNo: booking.outTradeNo,
    totalFen: priceToFen(booking.price),
    openid: user.openid,
  });
  if (r.error) return r;
  // 同一次支付尝试的 prepay 结果无需落库（微信侧 2 小时有效），只确保商户单号已存在
  const res = await saveDb(state);
  if (res.error) return res;
  return { data: { payment: r.data, outTradeNo: booking.outTradeNo, totalFen: priceToFen(booking.price) }, error: null };
}

// 支付结果查询（小程序轮询兜底）：本地未支付时主动查微信并同步状态
async function getPayStatus(bookingId, uid) {
  const state = await loadDb();
  await sweepBookings(state);
  const booking = state.bookings.find((b) => b.id === bookingId);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (uid && Number(booking.uid) !== Number(uid)) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能查询本人的预约' } };
  }
  // 未支付且微信可用 → 主动查单同步（支付成功以服务端查单/通知结果为准）
  if (booking.payStatus === 'unpaid' && !booking.canceled && wxpay.enabled() && booking.outTradeNo) {
    const q = await wxpay.queryOrder(booking.outTradeNo);
    if (!q.error && q.data.tradeState === 'SUCCESS' && Number(q.data.amountTotal) === priceToFen(booking.price)) {
      if (booking.payStatus !== 'paid') {
        booking.payStatus = 'paid';
        booking.payAt = Date.now();
        booking.transactionId = q.data.transactionId || '';
        recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId: booking.transactionId, outRefundNo: '', eventType: 'QUERY_SUCCESS', payload: q.data });
        await saveDb(state);
      }
    } else if (!q.error && q.data.tradeState === 'CLOSED' && !booking.canceled) {
      closeUnpaidBooking(state, booking, 'WECHAT_CLOSED');
      await saveDb(state);
    }
  }
  const d = decorateBooking(booking);
  return { data: { id: d.id, payStatus: d.payStatus, payAt: d.payAt || 0, payAtText: d.payAtText, transactionId: d.transactionId || '', canPay: d.canPay, payExpired: d.payExpired, outTradeNo: d.outTradeNo || '' }, error: null };
}

// 支付成功通知处理（server.js 已完成验签与解密）：校验金额/单号 → 幂等落库
async function processPayNotification(pay) {
  const state = await loadDb();
  const outTradeNo = String(pay.out_trade_no || '');
  const transactionId = String(pay.transaction_id || '');
  const tradeState = String(pay.trade_state || '').toUpperCase();
  const booking = state.bookings.find((b) => b.outTradeNo === outTradeNo);
  if (!booking) {
    // 找不到订单：记录流水后返回成功，避免微信无限重试
    recordPayEvent(state, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_UNKNOWN', payload: pay });
    await saveDb(state);
    return { handled: false, reason: 'ORDER_NOT_FOUND' };
  }
  // 幂等：同一交易号已处理过直接返回成功
  if (booking.payStatus === 'paid' && (booking.transactionId === transactionId || !transactionId)) {
    recordPayEvent(state, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_DUPLICATE', payload: pay });
    await saveDb(state);
    return { handled: true, duplicate: true };
  }
  // 金额校验：通知金额必须与订单金额一致，防止金额篡改
  const notifyTotal = pay.amount && Number(pay.amount.total);
  if (tradeState === 'SUCCESS' && Number.isFinite(notifyTotal) && notifyTotal !== priceToFen(booking.price)) {
    recordPayEvent(state, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_AMOUNT_MISMATCH', payload: pay });
    await saveDb(state);
    return { handled: false, reason: 'AMOUNT_MISMATCH' };
  }
  if (tradeState === 'SUCCESS') {
    booking.payStatus = 'paid';
    booking.payAt = Date.now();
    booking.transactionId = transactionId;
    recordPayEvent(state, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_SUCCESS', payload: pay });
    await saveDb(state);
    return { handled: true, duplicate: false };
  }
  // 非成功状态（如 CLOSED / PAYERROR）：仅记录流水，订单状态由查单与超时扫描收敛
  recordPayEvent(state, { outTradeNo, transactionId, outRefundNo: '', eventType: 'NOTIFY_' + (tradeState || 'OTHER'), payload: pay });
  await saveDb(state);
  return { handled: true, tradeState };
}

// 退款结果通知处理：退款成功后落退款标记（幂等）
async function processRefundNotification(refund) {
  const state = await loadDb();
  const outRefundNo = String(refund.out_refund_no || '');
  const transactionId = String(refund.transaction_id || '');
  const refundStatus = String(refund.refund_status || refund.status || '').toUpperCase();
  const booking = state.bookings.find((b) => b.outRefundNo === outRefundNo || (refund.out_trade_no && b.outTradeNo === refund.out_trade_no));
  if (!booking) {
    recordPayEvent(state, { outTradeNo: refund.out_trade_no || '', transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_UNKNOWN', payload: refund });
    await saveDb(state);
    return { handled: false, reason: 'ORDER_NOT_FOUND' };
  }
  if (refundStatus === 'SUCCESS') {
    if (booking.refunded) {
      recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_DUPLICATE', payload: refund });
      await saveDb(state);
      return { handled: true, duplicate: true };
    }
    booking.refunded = true;
    booking.refundAmount = booking.price;
    booking.refundedAt = Date.now();
    booking.refundId = String(refund.refund_id || booking.refundId || '');
    booking.refundPending = false;
    if (!booking.refundBy) booking.refundBy = 'wechat';
    recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId, outRefundNo, eventType: 'REFUND_SUCCESS', payload: refund });
    await saveDb(state);
    return { handled: true, duplicate: false };
  }
  if (refundStatus === 'ABNORMAL' || refundStatus === 'CLOSED') {
    // 退款异常/关闭：回退 pending 标记，等待管理员在商户平台处理
    booking.refundPending = false;
    recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId, outRefundNo, eventType: 'REFUND_' + refundStatus, payload: refund });
    await saveDb(state);
    return { handled: true, refundStatus };
  }
  recordPayEvent(state, { outTradeNo: booking.outTradeNo, transactionId, outRefundNo, eventType: 'REFUND_NOTIFY_' + (refundStatus || 'OTHER'), payload: refund });
  await saveDb(state);
  return { handled: true, refundStatus };
}

// ---------- 往期活动 ----------
async function getPastEvents() {
  const state = await loadDb();
  const list = state.pastEvents.slice().sort((a, b) => (a.startDate < b.startDate ? 1 : -1)).map(withImageData);
  return { data: list, error: null };
}

async function addPastEvent(payload) {
  const state = await loadDb();
  const event = {
    id: genId('p'),
    image: normalizeImageField(payload.image, 'past') || '',
    name: (payload.name || '').trim(),
    startDate: payload.startDate,
    endDate: payload.endDate || payload.startDate,
  };
  state.pastEvents.push(event);
  const res = await saveDb(state);
  return res.error ? res : { data: event, error: null };
}

async function removePastEvent(id) {
  const state = await loadDb();
  const idx = state.pastEvents.findIndex((p) => p.id === id);
  if (idx < 0) return { data: null, error: { code: 'NOT_FOUND', message: '往期活动不存在' } };
  state.pastEvents.splice(idx, 1);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 地址 ----------
async function getAddresses() {
  const state = await loadDb();
  return { data: state.addresses, error: null };
}

async function saveAddress(payload) {
  const state = await loadDb();
  if (payload.id) {
    const addr = state.addresses.find((a) => a.id === payload.id);
    if (!addr) return { data: null, error: { code: 'NOT_FOUND', message: '地址不存在' } };
    addr.name = payload.name;
    addr.phone = payload.phone;
    addr.detail = payload.detail;
    const res = await saveDb(state);
    return res.error ? res : { data: addr, error: null };
  }
  const addr = {
    id: genId('addr'),
    name: payload.name,
    phone: payload.phone,
    detail: payload.detail,
  };
  state.addresses.push(addr);
  const res = await saveDb(state);
  return res.error ? res : { data: addr, error: null };
}

async function removeAddress(id) {
  const state = await loadDb();
  const idx = state.addresses.findIndex((a) => a.id === id);
  if (idx < 0) return { data: null, error: { code: 'NOT_FOUND', message: '地址不存在' } };
  state.addresses.splice(idx, 1);
  const res = await saveDb(state);
  return res.error ? res : { data: true, error: null };
}

// ---------- 预约须知（按活动配置） ----------
async function getActivityNotice(bannerId) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  return { data: banner.notice, error: null };
}

async function saveActivityNotice(bannerId, notice) {
  const state = await loadDb();
  const banner = findBanner(state, bannerId);
  if (!banner) return { data: null, error: { code: 'NOT_FOUND', message: '活动不存在' } };
  ensureBannerShape(banner);
  if (notice && typeof notice.intro === 'string') banner.notice.intro = notice.intro;
  if (notice && Array.isArray(notice.questions)) {
    banner.notice.questions = notice.questions
      .filter((q) => q && typeof q.title === 'string' && q.title.trim() && typeof q.answer === 'string' && q.answer.trim())
      .map((q) => ({ id: q.id || genId('nq'), title: q.title.trim(), answer: q.answer.trim() }));
  }
  const res = await saveDb(state);
  return res.error ? res : { data: banner.notice, error: null };
}

// ---------- 管理员账号密码 ----------
async function loginAdmin(payload) {
  const state = await loadDb();
  const account = String((payload && (payload.account || payload.username)) || '').trim();
  const password = String((payload && payload.password) || '');
  if (!account || !password) {
    return { data: null, error: { code: 'INVALID_CREDENTIALS', message: '请输入管理员账号与密码' } };
  }
  if (!safeEqual(account, state.meta.adminAccount) || !verifyPassword(password, state.meta.adminPassword)) {
    return { data: null, error: { code: 'WRONG_PASSWORD', message: '管理员账号或密码错误' } };
  }
  return {
    data: { token: issueAdminToken(state), account: state.meta.adminAccount, unlocked: true },
    error: null,
  };
}

// 修改账号 / 密码：必须携带有效管理令牌（无需输入当前密码）；新密码至少 6 位。
async function changeAdminCredentials(payload, token) {
  const state = await loadDb();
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
  state.meta.adminAccount = newAccount;
  state.meta.adminPassword = hashPassword(newPassword);
  const res = await saveDb(state);
  if (res.error) return res;
  // 密钥随账号密码变化，旧令牌立即失效，返回新令牌给管理端。
  return { data: { token: issueAdminToken(state), account: newAccount }, error: null };
}

// 兼容旧调用方（内部已统一走 loginAdmin）
async function checkAdminPassword(pw) {
  const state = await loadDb();
  return verifyPassword(pw, state.meta.adminPassword);
}

module.exports = {
  init,
  todayStr,
  loadDb,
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
  listUsers,
  setUserAdmin,
  formatTime,
  loginAdmin,
  verifyAdminToken,
  changeAdminCredentials,
  checkAdminPassword,
};
