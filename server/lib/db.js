// MySQL 持久化层：本项目唯一持久化方式，业务代码不直接访问 SQL。
// 配置写在 ../config.json 的 "mysql" 节点；未配置或连接失败时直接报错，不降级为 JSON。
const fs = require('fs');
const path = require('path');

let mysql = null;
try {
  mysql = require('mysql2/promise');
} catch (e) {
  // 缺少依赖时在 init() 中明确报错
}

const CONFIG_FILE = path.join(__dirname, '..', 'config.json');
let fileCfg = {};
try {
  fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).mysql || {};
} catch (e) {}
// 支持环境变量覆盖，便于用独立测试库验证、也便于服务器上不落盘密码。
// 未设置任何环境变量时，行为与原来完全一致。
const cfg = {
  host: process.env.DB_HOST || fileCfg.host,
  port: Number(process.env.DB_PORT || fileCfg.port || 3306),
  user: process.env.DB_USER || fileCfg.user,
  password:
    process.env.DB_PASSWORD !== undefined && process.env.DB_PASSWORD !== ''
      ? process.env.DB_PASSWORD
      : fileCfg.password,
  database: process.env.DB_NAME || fileCfg.database,
};

let enabled = false;
let pool = null;

function hasConfig() {
  return !!(
    mysql &&
    cfg.host &&
    cfg.user &&
    cfg.database &&
    cfg.password !== undefined &&
    cfg.password !== null
  );
}

function poolOptions() {
  return {
    host: cfg.host || '127.0.0.1',
    port: Number(cfg.port || 3306),
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: 5,
  };
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    seeded_at BIGINT NOT NULL,
    admin_password VARCHAR(255) NOT NULL,
    admin_account VARCHAR(191) NOT NULL DEFAULT 'admin'
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS users (
    user_id VARCHAR(191) NOT NULL PRIMARY KEY,
    openid VARCHAR(191) NULL,
    nickname VARCHAR(255) NOT NULL DEFAULT '',
    avatar TEXT NULL,
    is_admin TINYINT(1) NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS banners (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    image TEXT NULL,
    title VARCHAR(255) NOT NULL DEFAULT '',
    active TINYINT(1) NOT NULL DEFAULT 1,
    regions JSON NULL,
    slots JSON NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    user_id VARCHAR(191) NOT NULL DEFAULT '',
    name VARCHAR(255) NOT NULL DEFAULT '',
    id_number VARCHAR(64) NOT NULL DEFAULT '',
    activity_id VARCHAR(191) NOT NULL DEFAULT '',
    activity_title VARCHAR(255) NOT NULL DEFAULT '',
    region_id VARCHAR(191) NOT NULL DEFAULT '',
    region_name VARCHAR(255) NOT NULL DEFAULT '',
    slot_id VARCHAR(191) NOT NULL DEFAULT '',
    date VARCHAR(20) NOT NULL DEFAULT '',
    time_label VARCHAR(50) NOT NULL DEFAULT '',
    price DECIMAL(10,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'booked',
    qr_payload VARCHAR(255) NOT NULL DEFAULT '',
    refunded TINYINT(1) NOT NULL DEFAULT 0,
    refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    checked_at BIGINT NULL,
    canceled TINYINT(1) NOT NULL DEFAULT 0,
    canceled_at BIGINT NULL,
    refunded_at BIGINT NULL,
    qr_voided_at BIGINT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS past_events (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    image TEXT NULL,
    name VARCHAR(255) NOT NULL DEFAULT '',
    start_date VARCHAR(20) NOT NULL DEFAULT '',
    end_date VARCHAR(20) NOT NULL DEFAULT ''
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS addresses (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL DEFAULT '',
    phone VARCHAR(50) NOT NULL DEFAULT '',
    detail TEXT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS notice (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    intro TEXT NULL,
    questions JSON NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

// 老库兼容：已存在的 meta 表通过 CREATE TABLE IF NOT EXISTS 不会补列，
// 这里按 information_schema 检查结果幂等追加管理员账号列，不触碰任何业务数据。
async function ensureMetaColumns() {
  const [rows] = await pool.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meta'"
  );
  const names = new Set((rows || []).map((r) => r.COLUMN_NAME));
  if (!names.has('admin_account')) {
    await pool.query(
      "ALTER TABLE meta ADD COLUMN admin_account VARCHAR(191) NOT NULL DEFAULT 'admin' AFTER admin_password"
    );
    console.log('[mysql] meta 表已补充 admin_account 列（默认账号 admin）');
  }
}

async function ensureSchema() {
  for (const sql of SCHEMA) await pool.query(sql);
  await ensureMetaColumns();
}

// 初始化：测试连接并确保表存在。任何配置/连接失败都直接抛出，禁止静默降级。
async function init() {
  if (!mysql) throw new Error('缺少 mysql2 依赖，请在 server/ 目录执行 npm install');
  if (!hasConfig()) throw new Error('config.json 未配置完整 mysql 节点');
  try {
    pool = mysql.createPool(poolOptions());
    await pool.query('SELECT 1');
    await ensureSchema();
    enabled = true;
    console.log(
      '[mysql] 已连接 ' +
        cfg.host + ':' + (cfg.port || 3306) + '/' + cfg.database +
        '（数据表已就绪）'
    );
    return true;
  } catch (e) {
    enabled = false;
    if (pool) {
      try { await pool.end(); } catch (_) {}
      pool = null;
    }
    throw new Error('MySQL 连接或建表失败：' + e.message);
  }
}

function parseJson(v, fallback) {
  if (v === null || v === undefined) return fallback;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch (e) {
    return fallback;
  }
}

function json(v) {
  return JSON.stringify(v === undefined || v === null ? [] : v);
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (fallback || 0);
}

// 从 MySQL 读取完整状态；返回 null 表示尚未迁移/初始化，交给 store.js 播种。
async function loadState() {
  const conn = await pool.getConnection();
  try {
    const [metaRows] = await conn.execute(
      'SELECT seeded_at, admin_password, admin_account FROM meta WHERE id = 1'
    );
    if (!metaRows.length) return null;
    const meta = metaRows[0];

    const [userRows] = await conn.execute(
      'SELECT user_id, openid, nickname, avatar, is_admin, created_at FROM users'
    );
    const [bannerRows] = await conn.execute(
      'SELECT id, image, title, active, regions, slots FROM banners'
    );
    const [bookingRows] = await conn.execute(
      `SELECT id, user_id, name, id_number, activity_id, activity_title,
              region_id, region_name, slot_id, date, time_label, price,
              status, qr_payload, refunded, refund_amount, created_at,
              checked_at, canceled, canceled_at, refunded_at, qr_voided_at
       FROM bookings`
    );
    const [pastRows] = await conn.execute(
      'SELECT id, image, name, start_date, end_date FROM past_events'
    );
    const [addrRows] = await conn.execute(
      'SELECT id, name, phone, detail FROM addresses'
    );
    const [noticeRows] = await conn.execute(
      'SELECT intro, questions FROM notice WHERE id = 1'
    );

    const state = {
      meta: {
        seededAt: num(meta.seeded_at),
        adminPassword: meta.admin_password,
        adminAccount: meta.admin_account || 'admin',
      },
      users: userRows.map((u) => ({
        userId: u.user_id,
        openid: u.openid || undefined,
        nickname: u.nickname,
        avatar: u.avatar || '',
        isAdmin: !!u.is_admin,
        createdAt: num(u.created_at),
      })),
      banners: bannerRows.map((b) => ({
        id: b.id,
        image: b.image || '',
        title: b.title,
        active: !!b.active,
        regions: parseJson(b.regions, []),
        slots: parseJson(b.slots, []),
      })),
      pastEvents: pastRows.map((p) => ({
        id: p.id,
        image: p.image || '',
        name: p.name,
        startDate: p.start_date,
        endDate: p.end_date,
      })),
      bookings: bookingRows.map((b) => ({
        id: b.id,
        userId: b.user_id,
        name: b.name,
        idNumber: b.id_number,
        activityId: b.activity_id,
        activityTitle: b.activity_title,
        regionId: b.region_id,
        regionName: b.region_name,
        slotId: b.slot_id,
        date: b.date,
        timeLabel: b.time_label,
        price: num(b.price),
        status: b.status,
        qrPayload: b.qr_payload || '',
        refunded: !!b.refunded,
        refundAmount: num(b.refund_amount),
        createdAt: num(b.created_at),
      })),
      addresses: addrRows.map((a) => ({
        id: a.id,
        name: a.name,
        phone: a.phone,
        detail: a.detail || '',
      })),
      notice: noticeRows.length
        ? {
            intro: noticeRows[0].intro || '',
            questions: parseJson(noticeRows[0].questions, []),
          }
        : undefined,
    };

    // 可空时间戳：只有存在时才挂上，保持与 JSON 文件结构一致
    bookingRows.forEach((row, i) => {
      const b = state.bookings[i];
      if (row.checked_at !== null) b.checkedAt = num(row.checked_at);
      if (row.canceled) b.canceled = true;
      if (row.canceled_at !== null) b.canceledAt = num(row.canceled_at);
      if (row.refunded_at !== null) b.refundedAt = num(row.refunded_at);
      if (row.qr_voided_at !== null) b.qrVoidedAt = num(row.qr_voided_at);
    });
    userRows.forEach((row, i) => {
      if (row.openid) state.users[i].openid = row.openid;
    });
    return state;
  } finally {
    conn.release();
  }
}

// 全量覆盖写入。数据量很小（几十 KB），用事务保证一致性。
async function saveState(state) {
  const conn = await pool.getConnection();
  try {
    // 安全护栏：禁止用「业务数据为空的状态」覆盖已有业务数据。
    // 场景：服务器上已有数据但 meta 缺失、或迁移读不到数据时，避免启动即清空生产库。
    const existing = await businessRowCount(conn);
    if (stateBusinessCount(state) === 0 && Object.keys(existing).some((k) => existing[k] > 0)) {
      if (process.env.ALLOW_EMPTY_MYSQL_OVERWRITE !== '1') {
        throw new Error(
          '安全护栏：拒绝用空状态覆盖已有业务数据 ' + JSON.stringify(existing) +
          '；如确需清空，请先备份并显式设置 ALLOW_EMPTY_MYSQL_OVERWRITE=1'
        );
      }
    }
    await conn.beginTransaction();
    await conn.execute('DELETE FROM bookings');
    await conn.execute('DELETE FROM banners');
    await conn.execute('DELETE FROM past_events');
    await conn.execute('DELETE FROM addresses');
    await conn.execute('DELETE FROM users');
    await conn.execute('DELETE FROM notice');
    await conn.execute('DELETE FROM meta');

    if (state.meta) {
      await conn.execute(
        'INSERT INTO meta (id, seeded_at, admin_password, admin_account) VALUES (1, ?, ?, ?)',
        [
          num(state.meta.seededAt),
          String(state.meta.adminPassword || ''),
          String(state.meta.adminAccount || 'admin'),
        ]
      );
    }
    for (const u of state.users || []) {
      await conn.execute(
        `INSERT INTO users (user_id, openid, nickname, avatar, is_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          u.userId,
          u.openid || null,
          u.nickname || '',
          u.avatar || '',
          u.isAdmin ? 1 : 0,
          num(u.createdAt),
        ]
      );
    }
    for (const b of state.banners || []) {
      await conn.execute(
        `INSERT INTO banners (id, image, title, active, regions, slots)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [b.id, b.image || '', b.title || '', b.active ? 1 : 0, json(b.regions), json(b.slots)]
      );
    }
    for (const b of state.bookings || []) {
      await conn.execute(
        `INSERT INTO bookings (
           id, user_id, name, id_number, activity_id, activity_title,
           region_id, region_name, slot_id, date, time_label, price,
           status, qr_payload, refunded, refund_amount, created_at,
           checked_at, canceled, canceled_at, refunded_at, qr_voided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.id,
          b.userId || '',
          b.name || '',
          b.idNumber || '',
          b.activityId || '',
          b.activityTitle || '',
          b.regionId || '',
          b.regionName || '',
          b.slotId || '',
          b.date || '',
          b.timeLabel || '',
          num(b.price),
          b.status || 'booked',
          b.qrPayload || '',
          b.refunded ? 1 : 0,
          num(b.refundAmount),
          num(b.createdAt),
          b.checkedAt === undefined ? null : num(b.checkedAt),
          b.canceled ? 1 : 0,
          b.canceledAt === undefined ? null : num(b.canceledAt),
          b.refundedAt === undefined ? null : num(b.refundedAt),
          b.qrVoidedAt === undefined ? null : num(b.qrVoidedAt),
        ]
      );
    }
    for (const p of state.pastEvents || []) {
      await conn.execute(
        'INSERT INTO past_events (id, image, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)',
        [p.id, p.image || '', p.name || '', p.startDate || '', p.endDate || '']
      );
    }
    for (const a of state.addresses || []) {
      await conn.execute(
        'INSERT INTO addresses (id, name, phone, detail) VALUES (?, ?, ?, ?)',
        [a.id, a.name || '', a.phone || '', a.detail || '']
      );
    }
    if (state.notice) {
      await conn.execute(
        'INSERT INTO notice (id, intro, questions) VALUES (1, ?, ?)',
        [state.notice.intro || '', json(state.notice.questions)]
      );
    }
    await conn.commit();
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

// ---------- 安全护栏 / 幂等导入 ----------
// 仅统计业务表，不含 meta；用于判断库里是否已有真实业务数据。
const BUSINESS_TABLES = ['users', 'banners', 'bookings', 'past_events', 'addresses', 'notice'];

async function businessRowCount(conn) {
  if (!conn) {
    if (!pool) throw new Error('MySQL 未初始化');
    conn = await pool.getConnection();
    try {
      return await businessRowCount(conn);
    } finally {
      conn.release();
    }
  }
  const counts = {};
  for (const t of BUSINESS_TABLES) {
    const [rows] = await conn.execute('SELECT COUNT(*) AS n FROM `' + t + '`');
    counts[t] = Number(rows[0].n);
  }
  return counts;
}

async function hasBusinessData() {
  if (!pool) return false;
  const conn = await pool.getConnection();
  try {
    const counts = await businessRowCount(conn);
    return Object.keys(counts).some((k) => counts[k] > 0);
  } finally {
    conn.release();
  }
}

function stateBusinessCount(state) {
  return (
    (state.users || []).length +
    (state.banners || []).length +
    (state.bookings || []).length +
    (state.pastEvents || []).length +
    (state.addresses || []).length +
    (state.notice ? 1 : 0)
  );
}

// 幂等导入：按主键跳过已存在记录，绝不 DELETE / UPDATE 现有数据。
// 用于把历史 db.json 合并进已有 MySQL 库：重复执行不会产生重复数据，也不会覆盖已有行。
async function importStateIdempotent(state) {
  if (!pool) throw new Error('MySQL 未初始化');
  const conn = await pool.getConnection();
  let before = {};
  let after = {};
  try {
    before = await businessRowCount(conn);
    await conn.beginTransaction();
    if (state.meta) {
      await conn.execute(
        'INSERT IGNORE INTO meta (id, seeded_at, admin_password, admin_account) VALUES (1, ?, ?, ?)',
        [
          num(state.meta.seededAt),
          String(state.meta.adminPassword || ''),
          String(state.meta.adminAccount || 'admin'),
        ]
      );
    }
    for (const u of state.users || []) {
      await conn.execute(
        `INSERT IGNORE INTO users (user_id, openid, nickname, avatar, is_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [u.userId, u.openid || null, u.nickname || '', u.avatar || '', u.isAdmin ? 1 : 0, num(u.createdAt)]
      );
    }
    for (const b of state.banners || []) {
      await conn.execute(
        `INSERT IGNORE INTO banners (id, image, title, active, regions, slots) VALUES (?, ?, ?, ?, ?, ?)`,
        [b.id, b.image || '', b.title || '', b.active ? 1 : 0, json(b.regions), json(b.slots)]
      );
    }
    for (const b of state.bookings || []) {
      await conn.execute(
        `INSERT IGNORE INTO bookings (
           id, user_id, name, id_number, activity_id, activity_title,
           region_id, region_name, slot_id, date, time_label, price,
           status, qr_payload, refunded, refund_amount, created_at,
           checked_at, canceled, canceled_at, refunded_at, qr_voided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.id, b.userId || '', b.name || '', b.idNumber || '',
          b.activityId || '', b.activityTitle || '', b.regionId || '', b.regionName || '',
          b.slotId || '', b.date || '', b.timeLabel || '', num(b.price),
          b.status || 'booked', b.qrPayload || '', b.refunded ? 1 : 0, num(b.refundAmount),
          num(b.createdAt), b.checkedAt === undefined ? null : num(b.checkedAt),
          b.canceled ? 1 : 0, b.canceledAt === undefined ? null : num(b.canceledAt),
          b.refundedAt === undefined ? null : num(b.refundedAt),
          b.qrVoidedAt === undefined ? null : num(b.qrVoidedAt),
        ]
      );
    }
    for (const p of state.pastEvents || []) {
      await conn.execute(
        'INSERT IGNORE INTO past_events (id, image, name, start_date, end_date) VALUES (?, ?, ?, ?, ?)',
        [p.id, p.image || '', p.name || '', p.startDate || '', p.endDate || '']
      );
    }
    for (const a of state.addresses || []) {
      await conn.execute(
        'INSERT IGNORE INTO addresses (id, name, phone, detail) VALUES (?, ?, ?, ?)',
        [a.id, a.name || '', a.phone || '', a.detail || '']
      );
    }
    if (state.notice) {
      await conn.execute(
        'INSERT IGNORE INTO notice (id, intro, questions) VALUES (1, ?, ?)',
        [state.notice.intro || '', json(state.notice.questions)]
      );
    }
    await conn.commit();
    after = await businessRowCount(conn);
    const added = {};
    BUSINESS_TABLES.forEach((t) => {
      added[t] = after[t] - before[t];
    });
    return { before, after, added };
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

async function close() {
  if (pool) await pool.end();
}

module.exports = {
  get enabled() {
    return enabled;
  },
  init,
  loadState,
  saveState,
  importStateIdempotent,
  hasBusinessData,
  businessRowCount,
  close,
};
