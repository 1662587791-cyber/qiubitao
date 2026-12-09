// MySQL 持久化层 V1.0：业务表独立读写，禁止全量覆盖写入。
// 配置写在 ../config.json 的 "mysql" 节点；未配置或连接失败时直接报错，不降级为 JSON。
//
// V1.0 结构变化（详见 db/migrations/003_v1_0_refactor.sql）：
//   - slots/packages/regions 从 banners 的 JSON 列拆为独立行级表（可原子 UPDATE 扣减库存）
//   - bookings 增加 id_hash / dup_key（防重复预约唯一约束）、close_reason
//   - addresses 增加 uid（用户数据隔离）
//   - users.openid 唯一索引
//   - user_tokens 表：服务端用户令牌会话
//   - meta.server_secret：服务端密钥（令牌/身份证加密密钥派生）
//   - 移除 saveState 全量覆盖写入；保留只读 loadState 供检查脚本使用
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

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
const cfg = {
  host: process.env.DB_HOST || fileCfg.host,
  port: Number(process.env.DB_PORT || fileCfg.port || 3306),
  user: process.env.DB_USER || fileCfg.user,
  password:
    process.env.DB_PASSWORD !== undefined && process.env.DB_PASSWORD !== ''
      ? process.env.DB_PASSWORD
      : fileCfg.password,
  database: process.env.DB_NAME || fileCfg.database,
  // 连接池大小可配置；默认 10（原来固定 5，并发请求下排队明显）
  connectionLimit: Number(process.env.DB_POOL_LIMIT || fileCfg.connectionLimit || 10),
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
    connectionLimit: Math.max(2, cfg.connectionLimit),
    maxIdle: Math.max(2, cfg.connectionLimit),
    idleTimeout: 60000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    queueLimit: 0,
    namedPlaceholders: false,
  };
}

// ---------- V1.0 表结构（全新安装即为此结构；老库由 ensureV10Migration 迁移） ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (
    id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    seeded_at BIGINT NOT NULL,
    admin_password VARCHAR(255) NOT NULL,
    admin_account VARCHAR(191) NOT NULL DEFAULT 'admin',
    server_secret CHAR(64) NOT NULL DEFAULT ''
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS users (
    uid INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    openid VARCHAR(191) NULL,
    nickname VARCHAR(255) NOT NULL DEFAULT '',
    avatar VARCHAR(500) NULL DEFAULT '',
    is_admin TINYINT(1) NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    UNIQUE KEY uk_users_openid (openid)
  ) ENGINE=InnoDB AUTO_INCREMENT=10000000 DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS user_tokens (
    token_hash CHAR(64) NOT NULL PRIMARY KEY,
    uid INT UNSIGNED NOT NULL,
    expires_at BIGINT NOT NULL,
    created_at BIGINT NOT NULL,
    KEY idx_user_tokens_uid (uid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS banners (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    image TEXT NULL,
    title VARCHAR(255) NOT NULL DEFAULT '',
    active TINYINT(1) NOT NULL DEFAULT 1,
    start_at BIGINT NOT NULL DEFAULT 0,
    end_at BIGINT NOT NULL DEFAULT 0,
    pay_required TINYINT(1) NOT NULL DEFAULT 1,
    notice JSON NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS regions (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    banner_id VARCHAR(191) NOT NULL,
    name VARCHAR(255) NOT NULL DEFAULT '',
    KEY idx_regions_banner (banner_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS slots (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    banner_id VARCHAR(191) NOT NULL,
    region_id VARCHAR(191) NOT NULL,
    date VARCHAR(20) NOT NULL DEFAULT '',
    time_label VARCHAR(50) NOT NULL DEFAULT '',
    capacity INT NOT NULL DEFAULT 0,
    booked INT NOT NULL DEFAULT 0,
    price DECIMAL(10,2) NOT NULL DEFAULT 0,
    UNIQUE KEY uk_slots_def (banner_id, region_id, date, time_label),
    KEY idx_slots_banner (banner_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS packages (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    banner_id VARCHAR(191) NOT NULL,
    region_id VARCHAR(191) NOT NULL DEFAULT '',
    name VARCHAR(255) NOT NULL DEFAULT '',
    price DECIMAL(10,2) NOT NULL DEFAULT 0,
    quantity INT NOT NULL DEFAULT 0,
    sold INT NOT NULL DEFAULT 0,
    KEY idx_packages_banner (banner_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    uid INT UNSIGNED NOT NULL DEFAULT 0,
    name VARCHAR(255) NOT NULL DEFAULT '',
    -- 身份证号：AES-256-GCM 密文（base64），接口层只输出脱敏格式
    id_number VARCHAR(255) NOT NULL DEFAULT '',
    id_hash CHAR(64) NULL,
    dup_key VARCHAR(191) NULL,
    activity_id VARCHAR(191) NOT NULL DEFAULT '',
    activity_title VARCHAR(255) NOT NULL DEFAULT '',
    region_id VARCHAR(191) NOT NULL DEFAULT '',
    region_name VARCHAR(255) NOT NULL DEFAULT '',
    slot_id VARCHAR(191) NOT NULL DEFAULT '',
    package_id VARCHAR(191) NOT NULL DEFAULT '',
    package_name VARCHAR(255) NOT NULL DEFAULT '',
    checkin_code VARCHAR(20) NULL UNIQUE,
    date VARCHAR(20) NOT NULL DEFAULT '',
    time_label VARCHAR(50) NOT NULL DEFAULT '',
    price DECIMAL(10,2) NOT NULL DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'booked',
    qr_payload VARCHAR(255) NOT NULL DEFAULT '',
    refunded TINYINT(1) NOT NULL DEFAULT 0,
    refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
    refund_by VARCHAR(20) NULL,
    created_at BIGINT NOT NULL,
    checked_at BIGINT NULL,
    canceled TINYINT(1) NOT NULL DEFAULT 0,
    canceled_at BIGINT NULL,
    refunded_at BIGINT NULL,
    qr_voided_at BIGINT NULL,
    pay_status VARCHAR(20) NOT NULL DEFAULT 'paid',
    out_trade_no VARCHAR(32) NULL UNIQUE,
    transaction_id VARCHAR(64) NULL,
    pay_at BIGINT NULL,
    pay_expire_at BIGINT NULL,
    refund_id VARCHAR(64) NULL,
    out_refund_no VARCHAR(32) NULL,
    refund_pending TINYINT(1) NOT NULL DEFAULT 0,
    close_reason VARCHAR(40) NULL,
    UNIQUE KEY uk_bookings_dup (dup_key),
    KEY idx_bookings_uid (uid),
    KEY idx_bookings_hash (id_hash),
    KEY idx_bookings_slot (slot_id),
    KEY idx_bookings_activity (activity_id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS payment_events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    out_trade_no VARCHAR(32) NOT NULL DEFAULT '',
    transaction_id VARCHAR(64) NOT NULL DEFAULT '',
    out_refund_no VARCHAR(32) NOT NULL DEFAULT '',
    event_type VARCHAR(30) NOT NULL DEFAULT '',
    payload JSON NULL,
    created_at BIGINT NOT NULL,
    UNIQUE KEY uk_pay_event (event_type, transaction_id, out_refund_no)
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
    uid INT UNSIGNED NOT NULL DEFAULT 0,
    name VARCHAR(255) NOT NULL DEFAULT '',
    phone VARCHAR(50) NOT NULL DEFAULT '',
    detail TEXT NULL,
    KEY idx_addresses_uid (uid)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

const INDEXES = [
  // 幂等补充索引：老库可能缺唯一键/二级索引（重复执行无副作用）
  { table: 'users', name: 'uk_users_openid', sql: 'ALTER TABLE users ADD UNIQUE INDEX uk_users_openid (openid)' },
  { table: 'bookings', name: 'uk_bookings_dup', sql: 'ALTER TABLE bookings ADD UNIQUE INDEX uk_bookings_dup (dup_key)' },
  { table: 'bookings', name: 'idx_bookings_uid', sql: 'ALTER TABLE bookings ADD INDEX idx_bookings_uid (uid)' },
  { table: 'bookings', name: 'idx_bookings_hash', sql: 'ALTER TABLE bookings ADD INDEX idx_bookings_hash (id_hash)' },
  { table: 'bookings', name: 'idx_bookings_slot', sql: 'ALTER TABLE bookings ADD INDEX idx_bookings_slot (slot_id)' },
  { table: 'bookings', name: 'idx_bookings_activity', sql: 'ALTER TABLE bookings ADD INDEX idx_bookings_activity (activity_id)' },
  { table: 'addresses', name: 'idx_addresses_uid', sql: 'ALTER TABLE addresses ADD INDEX idx_addresses_uid (uid)' },
];

async function ensureIndexes() {
  for (const idx of INDEXES) {
    const [rows] = await pool.query(
      'SELECT COUNT(*) AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?',
      [idx.table, idx.name]
    );
    if (Number(rows[0].n) === 0) {
      try {
        await pool.query(idx.sql);
        console.log('[mysql] 已补充索引 ' + idx.table + '.' + idx.name);
      } catch (e) {
        // 唯一索引可能因历史重复数据创建失败：明确报错，提示清理方式
        throw new Error('创建索引 ' + idx.table + '.' + idx.name + ' 失败：' + e.message);
      }
    }
  }
}

// 老库兼容：bookings 补充 V1.0 列（id_hash/dup_key/close_reason），addresses 补 uid
async function ensureV10Columns() {
  const checks = [
    [
      'bookings',
      ['id_hash', 'dup_key', 'close_reason', 'checkin_code', 'out_trade_no'],
      {
        id_hash: 'CHAR(64) NULL',
        dup_key: 'VARCHAR(191) NULL',
        close_reason: 'VARCHAR(40) NULL',
        // 更老的库可能连核销码/商户单号列都没有（V0.8 前），幂等补齐
        checkin_code: 'VARCHAR(20) NULL UNIQUE',
        out_trade_no: 'VARCHAR(32) NULL UNIQUE',
      },
    ],
    ['addresses', ['uid'], { uid: 'INT UNSIGNED NOT NULL DEFAULT 0' }],
    ['meta', ['server_secret'], { server_secret: "CHAR(64) NOT NULL DEFAULT ''" }],
  ];
  for (const [table, cols, defs] of checks) {
    const [rows] = await pool.query(
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [table]
    );
    const names = new Set((rows || []).map((r) => r.COLUMN_NAME));
    if (!names.size) continue; // 表不存在（全新库走 SCHEMA）
    for (const c of cols) {
      if (!names.has(c)) {
        try {
          await pool.query('ALTER TABLE `' + table + '` ADD COLUMN `' + c + '` ' + defs[c]);
          console.log('[mysql] ' + table + ' 表已补充 ' + c + ' 列');
        } catch (e) {
          // 重复值导致唯一列创建失败时明确报错（提示清理方式），不静默
          throw new Error(table + ' 补列 ' + c + ' 失败：' + e.message);
        }
      }
    }
  }
  // meta.server_secret 为空时生成随机密钥（用于令牌与身份证加密密钥派生）
  const [metaRows] = await pool.query('SELECT id, server_secret FROM meta WHERE id = 1');
  if (metaRows.length && !String(metaRows[0].server_secret || '').trim()) {
    await pool.query('UPDATE meta SET server_secret = ? WHERE id = 1', [
      crypto.randomBytes(32).toString('hex'),
    ]);
    console.log('[mysql] 已生成 meta.server_secret 服务端密钥');
  }
}

// 老库兼容：banners 的 regions/slots/packages JSON 列 → 独立表。
// 仅在「JSON 列存在且有内容、目标表对应活动无数据」时迁移；完成后删除 JSON 列。
async function migrateLegacyBannerJson() {
  const [cols] = await pool.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'banners'"
  );
  const names = new Set((cols || []).map((r) => r.COLUMN_NAME));
  const hasLegacy = ['regions', 'slots', 'packages'].filter((c) => names.has(c));
  if (!hasLegacy.length) return;

  const [banners] = await pool.query('SELECT id, regions, slots, packages FROM banners');
  let migrated = 0;
  for (const b of banners) {
    const parse = (v) => {
      if (v === null || v === undefined) return [];
      if (Array.isArray(v)) return v;
      try {
        const p = JSON.parse(v);
        return Array.isArray(p) ? p : [];
      } catch (e) {
        return [];
      }
    };
    const regions = parse(b.regions);
    const slots = parse(b.slots);
    const packages = parse(b.packages);
    const [regionCount] = await pool.query('SELECT COUNT(*) AS n FROM regions WHERE banner_id = ?', [b.id]);
    const [slotCount] = await pool.query('SELECT COUNT(*) AS n FROM slots WHERE banner_id = ?', [b.id]);
    const [pkgCount] = await pool.query('SELECT COUNT(*) AS n FROM packages WHERE banner_id = ?', [b.id]);
    if (!regions.length && !slots.length && !packages.length) continue;
    if (Number(regionCount[0].n) || Number(slotCount[0].n) || Number(pkgCount[0].n)) continue; // 已迁移
    for (const r of regions) {
      if (!r || !r.id) continue;
      await pool.execute(
        'INSERT IGNORE INTO regions (id, banner_id, name) VALUES (?, ?, ?)',
        [String(r.id), b.id, String(r.name || '')]
      );
    }
    for (const s of slots) {
      if (!s || !s.id) continue;
      await pool.execute(
        `INSERT IGNORE INTO slots (id, banner_id, region_id, date, time_label, capacity, booked, price)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [String(s.id), b.id, String(s.regionId || ''), String(s.date || ''), String(s.timeLabel || ''),
         Math.max(0, Math.floor(Number(s.capacity) || 0)), Math.max(0, Math.floor(Number(s.booked) || 0)),
         Math.round(Number(s.price) * 100) / 100 || 0]
      );
    }
    for (const p of packages) {
      if (!p || !p.id) continue;
      await pool.execute(
        `INSERT IGNORE INTO packages (id, banner_id, region_id, name, price, quantity, sold)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [String(p.id), b.id, String(p.regionId || ''), String(p.name || ''),
         Math.round(Number(p.price) * 100) / 100 || 0,
         Math.max(0, Math.floor(Number(p.quantity) || 0)), Math.max(0, Math.floor(Number(p.sold) || 0))]
      );
    }
    migrated += 1;
  }
  if (migrated) console.log('[mysql] 已将 ' + migrated + ' 个活动的 JSON 时段/套餐/地区迁移到独立表');
  // 迁移完成后删除遗留 JSON 列（结构收敛，防止误用）
  for (const c of ['regions', 'slots', 'packages']) {
    if (names.has(c)) {
      await pool.query('ALTER TABLE banners DROP COLUMN `' + c + '`');
      console.log('[mysql] banners 表已删除遗留 JSON 列 ' + c);
    }
  }
}

// 8 位数字 UID：users.uid 自身即 AUTO_INCREMENT 主键，从 10000000 起号。
// V1.0：INSERT 时 uid 传 NULL 由自增分配（修复历史 MAX+1 并发撞号问题），此函数仅保留给脚本工具。
async function allocateUid() {
  const [rows] = await pool.query('SELECT COALESCE(MAX(uid), 9999999) + 1 AS next_uid FROM users');
  const uid = Number(rows[0].next_uid);
  if (!Number.isSafeInteger(uid) || uid > 99999999) throw new Error('8 位数字 UID 已耗尽');
  return uid;
}

// 9 位数字核销码：密码学随机数生成，与库中已有码查重后返回；
// 全局唯一由 bookings.checkin_code 的 UNIQUE 索引兜底，碰撞时自动重试。
// 可传入事务连接（withTransaction 的包装对象，query 直接返回行数组）以便在事务内分配。
async function allocateCheckinCode(conn) {
  const run = conn
    ? (sql, params) => conn.query(sql, params) // 包装对象：直接返回行数组
    : async (sql, params) => {
        const [rows] = await pool.query(sql, params);
        return rows;
      };
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = String(100000000 + crypto.randomInt(0, 900000000));
    const rows = await run('SELECT COUNT(*) AS n FROM bookings WHERE checkin_code = ?', [code]);
    if (Number(rows[0].n) === 0) return code;
  }
  throw new Error('分配唯一核销码失败，请重试');
}

// 老库兼容：为历史预约幂等补齐数字核销码。
async function ensureCheckinCodes() {
  const [rows] = await pool.query(
    'SELECT id, qr_payload FROM bookings WHERE checkin_code IS NULL ORDER BY created_at ASC'
  );
  for (const row of rows) {
    const code = String(await allocateCheckinCode());
    if (row.qr_payload) {
      await pool.execute(
        'UPDATE bookings SET checkin_code = ?, qr_payload = ? WHERE id = ? AND checkin_code IS NULL',
        [code, code, row.id]
      );
    } else {
      await pool.execute(
        'UPDATE bookings SET checkin_code = ? WHERE id = ? AND checkin_code IS NULL',
        [code, row.id]
      );
    }
  }
  if (rows.length) console.log('[mysql] 已为 ' + rows.length + ' 笔历史预约补齐 9 位数字核销码');
}

// 老库迁移：users 主键切到 uid 自增（历史上曾用 user_id 字符串主键）。
async function migrateUsersToUidPk() {
  const [cols] = await pool.query(
    "SELECT COLUMN_NAME, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'"
  );
  if (!cols.length) return;
  const names = new Set((cols || []).map((r) => r.COLUMN_NAME));
  const uidCol = (cols || []).find((r) => r.COLUMN_NAME === 'uid');

  if (!names.has('uid')) {
    await pool.query('ALTER TABLE users ADD COLUMN uid INT UNSIGNED NULL');
    console.log('[mysql] users 表已补充 uid 列');
  }

  if (names.has('user_id')) {
    const [legacy] = await pool.query('SELECT user_id, uid FROM users');
    const map = new Map();
    for (const row of legacy) if (row.uid) map.set(String(row.user_id), Number(row.uid));
    const [bookingCols] = await pool.query(
      "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings'"
    );
    const bookingNames = new Set((bookingCols || []).map((r) => r.COLUMN_NAME));
    if (!bookingNames.has('uid')) await pool.query('ALTER TABLE bookings ADD COLUMN uid INT UNSIGNED NULL AFTER id');
    const [oldBookings] = await pool.query('SELECT id, user_id FROM bookings');
    for (const b of oldBookings) {
      const uid = map.get(String(b.user_id || '')) || 0;
      if (uid) await pool.execute('UPDATE bookings SET uid = ? WHERE id = ?', [uid, b.id]);
    }
    await pool.query('UPDATE bookings SET uid = 0 WHERE uid IS NULL');
    await pool.query('ALTER TABLE users DROP PRIMARY KEY');
    const [uidIdx] = await pool.query('SHOW INDEX FROM users WHERE Key_name = "uid"');
    if (uidIdx.length) await pool.query('ALTER TABLE users DROP INDEX uid');
    await pool.query('ALTER TABLE users DROP COLUMN user_id');
    await pool.query('ALTER TABLE bookings DROP COLUMN user_id');
    console.log('[mysql] 用户表主键已由 user_id 迁移为 uid');
  }

  const isPk = uidCol && uidCol.COLUMN_KEY === 'PRI';
  const isAuto = uidCol && /auto_increment/i.test(uidCol.EXTRA || '');
  if (!isPk || !isAuto) {
    if (isPk) await pool.query('ALTER TABLE users DROP PRIMARY KEY');
    else {
      const [idx] = await pool.query('SHOW INDEX FROM users WHERE Key_name = "uid"');
      if (idx.length) await pool.query('ALTER TABLE users DROP INDEX uid');
    }
    await pool.query(
      'ALTER TABLE users MODIFY COLUMN uid INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY, AUTO_INCREMENT=10000000'
    );
    console.log('[mysql] users.uid 已设置为自增主键（10000000 起）');
  }
  await pool.query('DROP TABLE IF EXISTS uid_seq');
}

// 老库 meta 表补 admin_account 列
async function ensureMetaColumns() {
  const [rows] = await pool.query(
    "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'meta'"
  );
  if (!rows.length) return;
  const names = new Set((rows || []).map((r) => r.COLUMN_NAME));
  if (!names.has('admin_account')) {
    await pool.query(
      "ALTER TABLE meta ADD COLUMN admin_account VARCHAR(191) NOT NULL DEFAULT 'admin' AFTER admin_password"
    );
    console.log('[mysql] meta 表已补充 admin_account 列');
  }
}

async function ensureSchema() {
  for (const sql of SCHEMA) await pool.query(sql);
  await ensureMetaColumns();
  await migrateUsersToUidPk();
  await ensureV10Columns();
  await migrateLegacyBannerJson();
  await ensureIndexes();
  await ensureCheckinCodes();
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
        '（连接池 ' + poolOptions().connectionLimit + '，数据表已就绪）'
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

// ---------- 查询辅助（业务层统一入口） ----------
// 返回行数组
async function query(sql, params) {
  if (!pool) throw new Error('MySQL 未初始化');
  const [rows] = await pool.query(sql, params || []);
  return rows;
}

// 返回 { affectedRows, insertId }（INSERT / UPDATE / DELETE）
async function exec(sql, params) {
  if (!pool) throw new Error('MySQL 未初始化');
  const [result] = await pool.query(sql, params || []);
  return result;
}

// 事务：fn 接收一个带 query/exec 的连接对象；异常自动回滚并重新抛出
async function withTransaction(fn) {
  if (!pool) throw new Error('MySQL 未初始化');
  const conn = await pool.getConnection();
  const wrap = {
    async query(sql, params) {
      const [rows] = await conn.query(sql, params || []);
      return rows;
    },
    async exec(sql, params) {
      const [result] = await conn.query(sql, params || []);
      return result;
    },
  };
  try {
    await conn.beginTransaction();
    const result = await fn(wrap);
    await conn.commit();
    return result;
  } catch (e) {
    try {
      await conn.rollback();
    } catch (_) {}
    throw e;
  } finally {
    conn.release();
  }
}

// 判断是否为「唯一键冲突」错误（依赖错误码，不依赖错误文案）
function isDupEntryError(e) {
  return e && (e.code === 'ER_DUP_ENTRY' || e.errno === 1062);
}

// ---------- 只读状态导出（仅供检查/审计脚本使用；业务代码禁止使用） ----------
function parseJson(v, fallback) {
  if (v === null || v === undefined) return fallback;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch (e) {
    return fallback;
  }
}

function num(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : (fallback || 0);
}

async function loadState() {
  const conn = await pool.getConnection();
  try {
    const [metaRows] = await conn.execute(
      'SELECT seeded_at, admin_password, admin_account, server_secret FROM meta WHERE id = 1'
    );
    if (!metaRows.length) return null;
    const meta = metaRows[0];

    const [userRows] = await conn.execute(
      'SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users'
    );
    const [bannerRows] = await conn.execute(
      'SELECT id, image, title, active, start_at, end_at, pay_required, notice FROM banners'
    );
    const [regionRows] = await conn.execute('SELECT id, banner_id, name FROM regions');
    const [slotRows] = await conn.execute(
      'SELECT id, banner_id, region_id, date, time_label, capacity, booked, price FROM slots'
    );
    const [pkgRows] = await conn.execute(
      'SELECT id, banner_id, region_id, name, price, quantity, sold FROM packages'
    );
    const [bookingRows] = await conn.execute(
      `SELECT id, uid, name, id_number, id_hash, dup_key, activity_id, activity_title,
              region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
              status, qr_payload, refunded, refund_amount, created_at,
              checked_at, canceled, canceled_at, refunded_at, refund_by, qr_voided_at,
              pay_status, out_trade_no, transaction_id, pay_at, pay_expire_at, refund_id, out_refund_no, refund_pending, close_reason
       FROM bookings`
    );
    const [payEventRows] = await conn.execute(
      'SELECT out_trade_no, transaction_id, out_refund_no, event_type, payload, created_at FROM payment_events ORDER BY id ASC'
    );
    const [pastRows] = await conn.execute('SELECT id, image, name, start_date, end_date FROM past_events');
    const [addrRows] = await conn.execute('SELECT id, uid, name, phone, detail FROM addresses');
    const [tokenRows] = await conn.execute(
      'SELECT COUNT(*) AS n FROM user_tokens WHERE expires_at > ?',
      [Date.now()]
    );

    return {
      meta: {
        seededAt: num(meta.seeded_at),
        adminPassword: meta.admin_password,
        adminAccount: meta.admin_account || 'admin',
        hasServerSecret: !!String(meta.server_secret || '').trim(),
      },
      activeUserTokens: Number(tokenRows[0].n),
      users: userRows.map((u) => ({
        uid: num(u.uid) || 0,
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
        startAt: num(b.start_at),
        endAt: num(b.end_at),
        payRequired: !!b.pay_required,
        notice: parseJson(b.notice, null),
        regions: regionRows.filter((r) => r.banner_id === b.id).map((r) => ({ id: r.id, name: r.name })),
        slots: slotRows
          .filter((s) => s.banner_id === b.id)
          .map((s) => ({
            id: s.id, regionId: s.region_id, date: s.date, timeLabel: s.time_label,
            capacity: num(s.capacity), booked: num(s.booked), price: num(s.price),
          })),
        packages: pkgRows
          .filter((p) => p.banner_id === b.id)
          .map((p) => ({
            id: p.id, regionId: p.region_id, name: p.name, price: num(p.price),
            quantity: num(p.quantity), sold: num(p.sold),
          })),
      })),
      pastEvents: pastRows.map((p) => ({
        id: p.id, image: p.image || '', name: p.name,
        startDate: p.start_date, endDate: p.end_date,
      })),
      bookings: bookingRows.map((b) => ({
        id: b.id,
        uid: num(b.uid) || 0,
        name: b.name,
        idNumberEncrypted: b.id_number && !/^\d{17}[\dX]$/i.test(b.id_number), // 密文标记（不输出明文）
        hasIdHash: !!b.id_hash,
        dupKey: b.dup_key || '',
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
        price: num(b.price),
        status: b.status,
        qrPayload: b.qr_payload ? '***' : '',
        refunded: !!b.refunded,
        refundAmount: num(b.refund_amount),
        refundBy: b.refund_by || '',
        createdAt: num(b.createdAt),
        payStatus: b.pay_status === 'unpaid' ? 'unpaid' : 'paid',
        outTradeNo: b.out_trade_no || '',
        transactionId: b.transaction_id || '',
        refundId: b.refund_id || '',
        outRefundNo: b.out_refund_no || '',
        refundPending: !!b.refund_pending,
        closeReason: b.close_reason || '',
      })),
      addresses: addrRows.map((a) => ({
        id: a.id, uid: num(a.uid), name: a.name, phone: a.phone, detail: a.detail || '',
      })),
      paymentEvents: payEventRows.map((e) => ({
        outTradeNo: e.out_trade_no || '',
        transactionId: e.transaction_id || '',
        outRefundNo: e.out_refund_no || '',
        eventType: e.event_type || '',
        createdAt: num(e.created_at),
      })),
      pastEventsCount: pastRows.length,
    };
  } finally {
    conn.release();
  }
}

// ---------- 安全护栏 / 统计 ----------
const BUSINESS_TABLES = ['users', 'banners', 'bookings', 'past_events', 'addresses'];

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

async function close() {
  if (pool) await pool.end();
}

module.exports = {
  get enabled() {
    return enabled;
  },
  get pool() {
    return pool;
  },
  init,
  query,
  exec,
  withTransaction,
  isDupEntryError,
  allocateUid,
  allocateCheckinCode,
  loadState,
  hasBusinessData,
  businessRowCount,
  close,
};
