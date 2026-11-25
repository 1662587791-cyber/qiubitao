// 服务端数据层：仅使用 MySQL 持久化，小程序用户端与管理端 H5 共用同一数据库。
// 所有函数返回 Promise<{ data, error }>，不抛异常；不提供 JSON 文件降级路径。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const db = require('./db');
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
  (state.users || []).forEach((u) => fix(u, 'avatar', 'avatar'));
  if (changed) {
    console.log('[migrate] 已把 base64 图片迁移为文件，输出目录: server/uploads/');
    await saveDb(state);
  }
}

function genId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
}

// 核销码校验值（由预约 id 派生，4 位数字）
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

function dateStr(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function todayStr() {
  return dateStr(0);
}

function ensureBannerShape(banner) {
  if (!Array.isArray(banner.regions)) banner.regions = [];
  if (!Array.isArray(banner.slots)) banner.slots = [];
  return banner;
}

// ---------- 预约须知（后台可配置的问答展示） ----------
const DEFAULT_NOTICE = {
  intro:
    '欢迎预约本次快闪活动。入场请出示预约二维码，凭码核销入场。同一身份证在同一地点同一时段仅可预约一次，可继续预约其他时段。请在预约时段内到场核销，未在预约时间内核销的票款将自动原路退回。如需取消，请在预约时段开始前 24 小时以上自助取消。现场请听从工作人员安排，注意人身与财物安全。',
  questions: [
    { id: 'nq1', title: '入场时需要出示什么凭证？', answer: '凭预约成功的唯一二维码到场核销入场' },
    { id: 'nq2', title: '票款如何退回？', answer: '请在预约时段内到场核销；未在预约时间内核销的，票款由系统自动原路退回，无需手动申请' },
    { id: 'nq3', title: '迟到或未到场怎么办？', answer: '未在预约时段内核销入场的，视为未到场，票款将自动原路退回' },
    { id: 'nq4', title: '如何取消预约？', answer: '在预约时段开始前 24 小时以上，可在「预约订单」中自助取消；取消后票款原路退回、核销码作废，并释放预约资格，可重新预约。' },
  ],
};

function ensureNotice(state) {
  // 清空后的库保持空白，不再自动灌入默认须知
  if (!state.notice || typeof state.notice !== 'object') {
    state.notice = { intro: '', questions: [] };
  }
  if (typeof state.notice.intro !== 'string') state.notice.intro = '';
  if (!Array.isArray(state.notice.questions)) state.notice.questions = [];
  // 兼容旧问卷结构（options + answer 下标）：归一为 { id, title, answer } 问答样式
  state.notice.questions = state.notice.questions
    .map((q) => {
      if (!q || typeof q !== 'object') return null;
      const title = typeof q.title === 'string' ? q.title : '';
      let answer = typeof q.answer === 'string' ? q.answer : '';
      if (!answer && Array.isArray(q.options) && Number.isInteger(q.answer)) {
        answer = q.options[q.answer] || '';
      }
      if (!title || !answer) return null;
      return { id: q.id || genId('nq'), title, answer };
    })
    .filter(Boolean);
  return state;
}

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
    notice: JSON.parse(JSON.stringify(DEFAULT_NOTICE)),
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
    notice: { intro: '', questions: [] },
  };
}

let dbCache = null;

function normalize(state) {
  if (!state || typeof state !== 'object') return null;
  if (!state.meta || typeof state.meta !== 'object') return null;
  if (!Array.isArray(state.users)) state.users = [];
  if (!Array.isArray(state.banners)) state.banners = [];
  if (!Array.isArray(state.pastEvents)) state.pastEvents = [];
  if (!Array.isArray(state.bookings)) state.bookings = [];
  if (!Array.isArray(state.addresses)) state.addresses = [];
  state.banners.forEach(ensureBannerShape);
  ensureNotice(state);
  return state;
}

async function loadDb() {
  if (dbCache) return dbCache;
  if (!db.enabled) throw new Error('MySQL 未连接，禁止读写本地 JSON 文件');

  try {
    const state = await db.loadState();
    if (state) {
      const normalized = normalize(state);
      if (normalized) {
        const metaChanged = ensureAdminMeta(normalized); // 老库：补默认账号、明文密码升级为哈希
        dbCache = normalized;
        if (metaChanged) await persist(normalized);
        await migrateDataUrlImages(dbCache);
        return dbCache;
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
  dbCache = state;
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
async function upsertUser(payload) {
  const state = await loadDb();
  let user = null;
  if (payload.userId) {
    user = state.users.find((u) => u.userId === payload.userId) || null;
  }
  if (!user) {
    user = {
      userId: payload.userId || genId('u'),
      nickname: '微信用户',
      avatar: '',
      isAdmin: false, // 管理员标识：仅可通过管理端「管理员」页设置，用户端无法自行提升
      createdAt: Date.now(),
    };
    state.users.push(user);
  }
  if (typeof payload.nickname === 'string' && payload.nickname) user.nickname = payload.nickname;
  if (typeof payload.avatar === 'string') user.avatar = normalizeImageField(payload.avatar, 'avatar');
  const res = await saveDb(state);
  return res.error ? res : { data: user, error: null };
}

async function getUser(userId) {
  const state = await loadDb();
  return state.users.find((u) => u.userId === userId) || null;
}

// 微信登录：以 openid 作为稳定 userId，实现同一微信号跨设备数据互通。
// 首次用 openid 登录时，若客户端带来旧的本地随机 userId（migrateUserId），
// 则把该旧账号的管理员标识、头像昵称与全部预约记录迁移到 openid 账号，避免历史数据丢失。
async function loginByWeChat(payload) {
  const openid = String((payload && payload.openid) || '').trim();
  if (!openid) return { data: null, error: { code: 'INVALID_OPENID', message: '微信身份标识无效' } };
  const userId = 'wx_' + openid; // 加前缀与本地随机账号区分
  const state = await loadDb();
  let user = state.users.find((u) => u.userId === userId) || null;
  if (!user) {
    user = {
      userId,
      openid,
      nickname: '微信用户',
      avatar: '',
      isAdmin: false,
      createdAt: Date.now(),
    };
    state.users.push(user);

    // 迁移旧本地账号：管理员标识 / 头像昵称 / 预约记录
    const migrateId = String((payload && payload.migrateUserId) || '').trim();
    if (migrateId && migrateId !== userId) {
      const old = state.users.find((u) => u.userId === migrateId);
      if (old) {
        user.isAdmin = !!old.isAdmin;
        if (old.nickname && old.nickname !== '微信用户') user.nickname = old.nickname;
        if (old.avatar) user.avatar = old.avatar;
        state.users = state.users.filter((u) => u.userId !== migrateId); // 移除旧账号，避免重复
      }
      state.bookings.forEach((bk) => {
        if (bk.userId === migrateId) bk.userId = userId;
      });
    }
  }
  if (typeof payload.nickname === 'string' && payload.nickname) user.nickname = payload.nickname;
  if (typeof payload.avatar === 'string' && payload.avatar) user.avatar = normalizeImageField(payload.avatar, 'avatar');
  const res = await saveDb(state);
  return res.error ? res : { data: user, error: null };
}

// ---------- 管理员用户管理（管理端 H5 维护） ----------
// 用户列表（含管理员标识）：支持按 UID / 昵称搜索，UID 精确与前缀匹配优先。
// 用户量大时无需遍历全部列表，默认只返回最近 20 位。
function userMatchRank(user, keyword) {
  const id = String(user.userId || '').toLowerCase();
  const nickname = String(user.nickname || '').toLowerCase();
  if (id === keyword) return 4;
  if (id.startsWith(keyword)) return 3;
  if (nickname.startsWith(keyword)) return 2;
  if (id.indexOf(keyword) >= 0 || nickname.indexOf(keyword) >= 0) return 1;
  return 0;
}

async function listUsers(keyword, limit) {
  const state = await loadDb();
  const kw = String(keyword || '').trim().toLowerCase();
  let list = state.users.map((u) => ({
    userId: u.userId,
    nickname: u.nickname,
    avatar: u.avatar || '',
    isAdmin: !!u.isAdmin,
    createdAt: u.createdAt,
  }));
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

// 设置 / 取消管理员
async function setUserAdmin(userId, isAdmin) {
  const state = await loadDb();
  const user = state.users.find((u) => u.userId === userId);
  if (!user) return { data: null, error: { code: 'NOT_FOUND', message: '用户不存在' } };
  user.isAdmin = !!isAdmin;
  const res = await saveDb(state);
  return res.error ? res : { data: { userId: user.userId, isAdmin: user.isAdmin }, error: null };
}

// ---------- 活动（Banner） ----------
async function getBanners() {
  const state = await loadDb();
  return { data: state.banners.filter((b) => b.active).map(withImageData), error: null };
}

async function getAllBanners() {
  const state = await loadDb();
  return { data: state.banners.map(ensureBannerShape).map(withImageData), error: null };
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
    regions: [],
    slots: [],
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
  const timeLabels = Array.isArray(payload.timeLabels) ? payload.timeLabels.filter(Boolean) : [];
  if (timeLabels.length === 0) {
    return { data: null, error: { code: 'INVALID_PAYLOAD', message: '请至少选择一个时间段' } };
  }
  const capacity = Number(payload.capacity);
  const price = Number(payload.price);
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
  if (hit.slot.booked >= hit.slot.capacity) {
    return { data: null, error: { code: 'SLOT_FULL', message: '该时段已约满' } };
  }
  // 新规则：同一身份信息（身份证号）+ 同一地点 + 同一日期时段只能预约一次；
  // 已取消（canceled=true）的记录资格已释放，不再计入；其他地点/时段仍可正常预约。
  const idNorm = normalizeIdNumber(payload.idNumber);
  const dup = state.bookings.find((bk) => {
    if (bk.canceled) return false;
    const sameIdentity = idNorm
      ? normalizeIdNumber(bk.idNumber) === idNorm
      : bk.userId === payload.userId; // 历史数据无身份证时回退到 userId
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
  hit.slot.booked += 1;
  const booking = {
    id: genId('bk'),
    userId: payload.userId,
    name,
    idNumber: payload.idNumber,
    activityId: hit.banner.id,
    activityTitle: hit.banner.title,
    regionId: hit.slot.regionId,
    regionName: hit.region ? hit.region.name : '未知地区',
    slotId: hit.slot.id,
    date: hit.slot.date,
    timeLabel: hit.slot.timeLabel,
    price: hit.slot.price,
    status: 'booked', // booked | checked
    qrPayload: buildQrPayload('bk_pending'), // 占位，保存后回填
    refunded: false,
    refundAmount: 0,
    createdAt: Date.now(),
  };
  booking.qrPayload = buildQrPayload(booking.id);
  state.bookings.push(booking);
  const res = await saveDb(state);
  if (res.error) {
    hit.slot.booked -= 1;
    return res;
  }
  return { data: booking, error: null };
}

// 时段是否已结束：日期早于今天，或当天但结束时间已过（系统自动识别过期，无需人工标记）
function slotEnded(date, timeLabel) {
  const today = todayStr();
  if (date < today) return true;
  if (date > today) return false;
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(timeLabel || '');
  if (!m) return false; // 非标准格式的时间段不自动判过期
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  return nowMin >= endMin;
}

// 预约时段开始时刻（北京时间 UTC+8 对应的 UTC 毫秒）：date=YYYY-MM-DD，timeLabel=HH:MM-HH:MM
function slotStartMs(date, timeLabel) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const t = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(timeLabel || '');
  if (!d || !t) return 0;
  // 北京时间 = UTC+8，把本地钟面时间减 8 小时换成 UTC 得到绝对时刻
  return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]) - 8, Number(t[2]));
}

// 身份信息归一：身份证号统一大写去空格（历史数据可能为空）
function normalizeIdNumber(id) {
  return String(id || '').trim().toUpperCase();
}

// 姓名必须为至少两位汉字（前后端统一约束，防止绕过前端提交）
function isValidChineseName(name) {
  return /^[\u4e00-\u9fa5]{2,}$/.test(String(name || '').trim());
}

// 预约时段开始前 24 小时以上可自助取消
const CANCEL_LEAD_MS = 24 * 60 * 60 * 1000;

// displayStatus：booked（正常）| checked（已核销）| canceled（已取消，含用户主动取消与超时过期）
function decorateBooking(booking) {
  let displayStatus = booking.status;
  if (booking.canceled) displayStatus = 'canceled';
  else if (booking.status === 'booked' && slotEnded(booking.date, booking.timeLabel)) displayStatus = 'canceled';
  return Object.assign({}, booking, { displayStatus });
}

// 未核销自动退款扫描：预约时段已结束仍未核销 → 票款自动原路退回（演示环境模拟到账）
async function sweepAutoRefund(state) {
  let changed = 0;
  const now = Date.now();
  for (const bk of state.bookings) {
    if (bk.status === 'booked' && !bk.refunded && slotEnded(bk.date, bk.timeLabel)) {
      bk.refunded = true;
      bk.refundAmount = bk.price;
      bk.refundedAt = now;
      changed += 1;
    }
  }
  if (changed > 0) await saveDb(state);
  return changed;
}

async function getBookingsByUser(userId) {
  const state = await loadDb();
  await sweepAutoRefund(state);
  const list = state.bookings
    .filter((b) => b.userId === userId)
    .map(decorateBooking)
    .sort((a, b) => (a.date + a.timeLabel < b.date + b.timeLabel ? 1 : -1));
  return { data: list, error: null };
}

async function getAllBookings() {
  const state = await loadDb();
  await sweepAutoRefund(state);
  const list = state.bookings
    .map(decorateBooking)
    .sort((a, b) => b.createdAt - a.createdAt);
  return { data: list, error: null };
}

// 取消预约：开始前 24 小时以上可自助取消
// 效果：全额退款 + 核销码作废 + 释放预约名额与预约资格（同一身份可再次预约该时段）
async function cancelBooking(id, userId) {
  const state = await loadDb();
  const booking = state.bookings.find((b) => b.id === id);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (booking.canceled) {
    return { data: null, error: { code: 'ALREADY_CANCELED', message: '该预约已取消' } };
  }
  if (booking.status === 'checked') {
    return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销，无法取消' } };
  }
  if (userId && booking.userId !== userId) {
    return { data: null, error: { code: 'NO_PERMISSION', message: '只能取消本人的预约' } };
  }
  const startMs = slotStartMs(booking.date, booking.timeLabel);
  if (!startMs) {
    return { data: null, error: { code: 'INVALID_TIME', message: '预约时段信息异常，请联系客服处理' } };
  }
  if (Date.now() > startMs - CANCEL_LEAD_MS) {
    return { data: null, error: { code: 'TOO_LATE', message: '需在预约时段开始前 24 小时以上取消，请联系客服处理' } };
  }

  const now = Date.now();
  booking.canceled = true;
  booking.canceledAt = now;
  // 全额原路退回（演示环境模拟到账）
  booking.refunded = true;
  booking.refundAmount = booking.price;
  booking.refundedAt = now;
  // 核销码作废：清空 payload；历史流传的旧扫码也会被 canceled 拦截
  booking.qrPayload = '';
  booking.qrVoidedAt = now;
  // 释放名额：对应时段 booked 计数回退
  const banner = state.banners.find((b) => Array.isArray(b.slots) && b.slots.some((s) => s.id === booking.slotId));
  const slot = banner && banner.slots.find((s) => s.id === booking.slotId);
  if (slot && slot.booked > 0) slot.booked -= 1;

  const res = await saveDb(state);
  return res.error ? res : { data: decorateBooking(booking), error: null };
}

// 核销：仅标记入场，不再触发退款（未在预约时间内核销的票款由系统自动退回）
async function checkInBooking(id) {
  const state = await loadDb();
  await sweepAutoRefund(state);
  const booking = state.bookings.find((b) => b.id === id);
  if (!booking) return { data: null, error: { code: 'NOT_FOUND', message: '预约不存在' } };
  if (booking.canceled) {
    return { data: null, error: { code: 'CANCELED', message: '该预约已取消，核销码已作废' } };
  }
  if (booking.status === 'checked') {
    return { data: null, error: { code: 'ALREADY_CHECKED', message: '该预约已核销过，请勿重复扫码' } };
  }
  if (booking.refunded && booking.status === 'booked') {
    return { data: null, error: { code: 'REFUNDED', message: '该预约已超过预约时间未核销，票款已自动退款，无法核销' } };
  }
  booking.status = 'checked';
  booking.checkedAt = Date.now();
  const res = await saveDb(state);
  return res.error ? res : { data: decorateBooking(booking), error: null };
}

// 解析二维码内容并核销：格式 FEB|<bookingId>|<checksum>
async function checkInByCode(code) {
  const raw = String(code || '').trim();
  const parts = raw.split('|');
  if (parts.length !== 3 || parts[0] !== 'FEB') {
    return { data: null, error: { code: 'INVALID_CODE', message: '二维码无效，请扫描用户预约凭证码' } };
  }
  const [, bookingId, checksum] = parts;
  if (qrChecksum(bookingId) !== Number(checksum)) {
    return { data: null, error: { code: 'INVALID_CODE', message: '二维码校验失败，凭证可能被篡改' } };
  }
  return checkInBooking(bookingId);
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

// ---------- 预约须知 ----------
async function getNotice() {
  const state = await loadDb();
  ensureNotice(state);
  return { data: state.notice, error: null };
}

async function saveNotice(notice) {
  const state = await loadDb();
  ensureNotice(state);
  if (notice && typeof notice.intro === 'string') state.notice.intro = notice.intro;
  if (notice && Array.isArray(notice.questions)) state.notice.questions = notice.questions;
  const res = await saveDb(state);
  return res.error ? res : { data: state.notice, error: null };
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

// 修改账号 / 密码：必须携带有效令牌并验证当前密码；新密码至少 6 位。
async function changeAdminCredentials(payload, token) {
  const state = await loadDb();
  const session = await verifyAdminToken(token);
  if (session.error) {
    return { data: null, error: session.error };
  }
  const oldPassword = String((payload && payload.oldPassword) || '');
  const newAccount = String((payload && (payload.newAccount || payload.account)) || '').trim();
  const newPassword = String((payload && (payload.newPassword || payload.password)) || '');
  const confirmPassword = payload && payload.confirmPassword !== undefined ? String(payload.confirmPassword) : '';
  if (!verifyPassword(oldPassword, state.meta.adminPassword)) {
    return { data: null, error: { code: 'WRONG_PASSWORD', message: '当前密码不正确' } };
  }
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
  getBookingsByUser,
  getAllBookings,
  checkInBooking,
  checkInByCode,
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
  loginAdmin,
  verifyAdminToken,
  changeAdminCredentials,
  checkAdminPassword,
  getNotice,
  saveNotice,
};
