// MySQL 持久化层：本项目唯一持久化方式，业务代码不直接访问 SQL。
// 配置写在 ../config.json 的 "mysql" 节点；未配置或连接失败时直接报错，不降级为 JSON。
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
    uid INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    openid VARCHAR(191) NULL,
    nickname VARCHAR(255) NOT NULL DEFAULT '',
    avatar VARCHAR(500) NULL DEFAULT '',
    is_admin TINYINT(1) NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL
  ) ENGINE=InnoDB AUTO_INCREMENT=10000000 DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS banners (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    image TEXT NULL,
    title VARCHAR(255) NOT NULL DEFAULT '',
    active TINYINT(1) NOT NULL DEFAULT 1,
    start_at BIGINT NOT NULL DEFAULT 0,
    end_at BIGINT NOT NULL DEFAULT 0,
    -- 是否需要微信支付：0=免费活动（订单直接视为已支付，保持历史流程）
    pay_required TINYINT(1) NOT NULL DEFAULT 0,
    regions JSON NULL,
    slots JSON NULL,
    packages JSON NULL,
    notice JSON NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id VARCHAR(191) NOT NULL PRIMARY KEY,
    uid INT UNSIGNED NOT NULL DEFAULT 0,
    name VARCHAR(255) NOT NULL DEFAULT '',
    id_number VARCHAR(64) NOT NULL DEFAULT '',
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
    -- 微信支付（APIv3）：pay_status unpaid=待支付 paid=已支付；历史数据迁移时回填为 paid
    pay_status VARCHAR(20) NOT NULL DEFAULT 'paid',
    out_trade_no VARCHAR(32) NULL UNIQUE,
    transaction_id VARCHAR(64) NULL,
    pay_at BIGINT NULL,
    pay_expire_at BIGINT NULL,
    refund_id VARCHAR(64) NULL,
    out_refund_no VARCHAR(32) NULL,
    refund_pending TINYINT(1) NOT NULL DEFAULT 0
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  `CREATE TABLE IF NOT EXISTS payment_events (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    out_trade_no VARCHAR(32) NOT NULL DEFAULT '',
    transaction_id VARCHAR(64) NOT NULL DEFAULT '',
    out_refund_no VARCHAR(32) NOT NULL DEFAULT '',
    event_type VARCHAR(30) NOT NULL DEFAULT '',
    payload JSON NULL,
    created_at BIGINT NOT NULL,
    -- 幂等约束：同一交易号 + 事件类型只处理一次（退款事件再加退款单号维度）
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
    name VARCHAR(255) NOT NULL DEFAULT '',
    phone VARCHAR(50) NOT NULL DEFAULT '',
    detail TEXT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
];

// 老库兼容：packages/notice 随套餐与按活动须知新增；bookings 补套餐快照字段。
// notice 表（全局须知）已废弃，不再创建、不再读写；历史数据保留在库中不删除。
async function ensureBusinessColumns() {
  const additions = [
    {
      table: 'banners',
      cols: [
        ['packages', 'JSON NULL AFTER slots'],
        ['notice', 'JSON NULL AFTER packages'],
        ['start_at', 'BIGINT NOT NULL DEFAULT 0 AFTER active'],
        ['end_at', 'BIGINT NOT NULL DEFAULT 0 AFTER start_at'],
        ['pay_required', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER end_at'],
      ],
    },
    {
      table: 'bookings',
      cols: [
        ['package_id', "VARCHAR(191) NOT NULL DEFAULT '' AFTER slot_id"],
        ['package_name', "VARCHAR(255) NOT NULL DEFAULT '' AFTER package_id"],
        ['checkin_code', 'VARCHAR(20) NULL UNIQUE AFTER package_name'],
        ['refund_by', 'VARCHAR(20) NULL AFTER refunded_at'],
        // 微信支付字段；历史订单回填 paid（免费/演示语义），保持取消/退款/核销行为不变
        ['pay_status', "VARCHAR(20) NOT NULL DEFAULT 'paid' AFTER qr_voided_at"],
        ['out_trade_no', 'VARCHAR(32) NULL UNIQUE AFTER pay_status'],
        ['transaction_id', 'VARCHAR(64) NULL AFTER out_trade_no'],
        ['pay_at', 'BIGINT NULL AFTER transaction_id'],
        ['pay_expire_at', 'BIGINT NULL AFTER pay_at'],
        ['refund_id', 'VARCHAR(64) NULL AFTER pay_expire_at'],
        ['out_refund_no', 'VARCHAR(32) NULL AFTER refund_id'],
        ['refund_pending', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER out_refund_no'],
      ],
    },
  ];
  for (const { table, cols } of additions) {
    const [rows] = await pool.query(
      'SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
      [table]
    );
    const names = new Set((rows || []).map((r) => r.COLUMN_NAME));
    for (const [name, def] of cols) {
      if (!names.has(name)) {
        await pool.query('ALTER TABLE `' + table + '` ADD COLUMN `' + name + '` ' + def);
        console.log('[mysql] ' + table + ' 表已补充 ' + name + ' 列');
        // 历史订单一次性回填为已支付语义（免费/演示流程产生的订单）
        if (table === 'bookings' && name === 'pay_status') {
          await pool.query("UPDATE bookings SET pay_status = 'paid'");
          console.log('[mysql] bookings 历史订单 pay_status 已回填为 paid');
        }
      }
    }
  }
}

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

// 8 位数字 UID：users.uid 自身即 AUTO_INCREMENT 主键，从 10000000 起号，
// 不再需要独立的 uid_seq 序列表。新号按当前最大值 +1 预分配，写入时由主键唯一性兜底。
async function allocateUid() {
  const [rows] = await pool.query('SELECT COALESCE(MAX(uid), 9999999) + 1 AS next_uid FROM users');
  const uid = Number(rows[0].next_uid);
  if (!Number.isSafeInteger(uid) || uid > 99999999) throw new Error('8 位数字 UID 已耗尽');
  return uid;
}

// 9 位数字核销码：密码学随机数生成（100000000~999999999 共 9 亿组合），
// 与库中已有码查重后返回；随机不可预测，杜绝按号段递增猜码。
// 全局唯一由 bookings.checkin_code 的 UNIQUE 索引兜底，碰撞时自动重试。
async function allocateCheckinCode() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const code = String(100000000 + crypto.randomInt(0, 900000000));
    const [rows] = await pool.query('SELECT COUNT(*) AS n FROM bookings WHERE checkin_code = ?', [code]);
    if (Number(rows[0].n) === 0) return code;
  }
  throw new Error('分配唯一核销码失败，请重试');
}

// 老库兼容：为历史预约幂等补齐数字核销码，并把已有凭证内容替换为新码。
// 取消的预约原本 qr_payload 为空，只补 checkin_code 供追溯，不恢复凭证。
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

// 老库迁移：删除 user_id 主键，改用 uid 作为唯一主键（AUTO_INCREMENT，10000000 起）。
// 同时把 bookings.user_id（字符串）按映射换成 bookings.uid（数字），最后删除不再需要的 uid_seq 表。
// 所有 DDL 均幂等：重复启动不会重复执行；已有 uid 保持不变。
async function migrateUsersToUidPk() {
  const [cols] = await pool.query(
    "SELECT COLUMN_NAME, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'"
  );
  const names = new Set((cols || []).map((r) => r.COLUMN_NAME));
  const uidCol = (cols || []).find((r) => r.COLUMN_NAME === 'uid');

  // 极老库：还没有 uid 列，先补一个可空列，后面统一改成自增主键（NULL 自动补号）
  if (!names.has('uid')) {
    await pool.query('ALTER TABLE users ADD COLUMN uid INT UNSIGNED NULL');
    console.log('[mysql] users 表已补充 uid 列');
  }

  if (names.has('user_id')) {
    // 备份映射：老 user_id → 已分配的 uid，用于把历史订单挂到新主键上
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

    // users 主键切换：先解除老主键与 uid 唯一索引，再删 user_id，最后 uid 转正为自增主键
    await pool.query('ALTER TABLE users DROP PRIMARY KEY');
    const [uidIdx] = await pool.query('SHOW INDEX FROM users WHERE Key_name = "uid"');
    if (uidIdx.length) await pool.query('ALTER TABLE users DROP INDEX uid'); // 老库 uid 列自带的唯一索引
    await pool.query('ALTER TABLE users DROP COLUMN user_id');
    await pool.query('ALTER TABLE bookings DROP COLUMN user_id');
    console.log('[mysql] 用户表主键已由 user_id 迁移为 uid，历史订单已按 UID 重新关联');
  }

  const isPk = uidCol && uidCol.COLUMN_KEY === 'PRI';
  const isAuto = uidCol && /auto_increment/i.test(uidCol.EXTRA || '');
  if (!isPk || !isAuto) {
    // 针对「uid 已存在但尚未成为自增主键」的半迁移状态，幂等修正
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

  // uid_seq 已无用途：编号直接由 users.uid 自增产生，连同其中的注册时间一并移除
  await pool.query('DROP TABLE IF EXISTS uid_seq');
}

async function ensureSchema() {
  for (const sql of SCHEMA) await pool.query(sql);
  await ensureMetaColumns();
  await migrateUsersToUidPk();
  await ensureBusinessColumns();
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
      'SELECT uid, openid, nickname, avatar, is_admin, created_at FROM users'
    );
    const [bannerRows] = await conn.execute(
      'SELECT id, image, title, active, start_at, end_at, pay_required, regions, slots, packages, notice FROM banners'
    );
    const [bookingRows] = await conn.execute(
      `SELECT id, uid, name, id_number, activity_id, activity_title,
              region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
              status, qr_payload, refunded, refund_amount, created_at,
              checked_at, canceled, canceled_at, refunded_at, refund_by, qr_voided_at,
              pay_status, out_trade_no, transaction_id, pay_at, pay_expire_at, refund_id, out_refund_no, refund_pending
       FROM bookings`
    );
    const [payEventRows] = await conn.execute(
      'SELECT out_trade_no, transaction_id, out_refund_no, event_type, payload, created_at FROM payment_events ORDER BY id ASC'
    );
    const [pastRows] = await conn.execute(
      'SELECT id, image, name, start_date, end_date FROM past_events'
    );
    const [addrRows] = await conn.execute(
      'SELECT id, name, phone, detail FROM addresses'
    );

    const state = {
      meta: {
        seededAt: num(meta.seeded_at),
        adminPassword: meta.admin_password,
        adminAccount: meta.admin_account || 'admin',
      },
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
        regions: parseJson(b.regions, []),
        slots: parseJson(b.slots, []),
        packages: parseJson(b.packages, []),
        notice: parseJson(b.notice, null),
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
        uid: num(b.uid) || 0,
        name: b.name,
        idNumber: b.id_number,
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
        qrPayload: b.qr_payload || '',
        refunded: !!b.refunded,
        refundAmount: num(b.refund_amount),
        refundBy: b.refund_by || '',
        createdAt: num(b.created_at),
        payStatus: b.pay_status === 'unpaid' ? 'unpaid' : 'paid',
        outTradeNo: b.out_trade_no || '',
        transactionId: b.transaction_id || '',
        refundId: b.refund_id || '',
        outRefundNo: b.out_refund_no || '',
        refundPending: !!b.refund_pending,
      })),
      addresses: addrRows.map((a) => ({
        id: a.id,
        name: a.name,
        phone: a.phone,
        detail: a.detail || '',
      })),
      paymentEvents: payEventRows.map((e) => ({
        outTradeNo: e.out_trade_no || '',
        transactionId: e.transaction_id || '',
        outRefundNo: e.out_refund_no || '',
        eventType: e.event_type || '',
        payload: parseJson(e.payload, null),
        createdAt: num(e.created_at),
      })),
    };

    // 可空时间戳：只有存在时才挂上，保持与 JSON 文件结构一致
    bookingRows.forEach((row, i) => {
      const b = state.bookings[i];
      if (row.checked_at !== null) b.checkedAt = num(row.checked_at);
      if (row.canceled) b.canceled = true;
      if (row.canceled_at !== null) b.canceledAt = num(row.canceled_at);
      if (row.refunded_at !== null) b.refundedAt = num(row.refunded_at);
      if (row.qr_voided_at !== null) b.qrVoidedAt = num(row.qr_voided_at);
      if (row.pay_at !== null) b.payAt = num(row.pay_at);
      if (row.pay_expire_at !== null) b.payExpireAt = num(row.pay_expire_at);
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
    await conn.execute('DELETE FROM meta');
    await conn.execute('DELETE FROM payment_events');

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
        `INSERT INTO users (uid, openid, nickname, avatar, is_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          u.uid ? Number(u.uid) : null, // NULL 交给自增主键分配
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
        `INSERT INTO banners (id, image, title, active, start_at, end_at, pay_required, regions, slots, packages, notice)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [b.id, b.image || '', b.title || '', b.active ? 1 : 0, num(b.startAt), num(b.endAt), b.payRequired ? 1 : 0, json(b.regions), json(b.slots), json(b.packages), b.notice ? JSON.stringify(b.notice) : null]
      );
    }
    for (const b of state.bookings || []) {
      await conn.execute(
        `INSERT INTO bookings (
           id, uid, name, id_number, activity_id, activity_title,
           region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
           status, qr_payload, refunded, refund_amount, refund_by, created_at,
           checked_at, canceled, canceled_at, refunded_at, qr_voided_at,
           pay_status, out_trade_no, transaction_id, pay_at, pay_expire_at, refund_id, out_refund_no, refund_pending
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.id,
          b.uid ? Number(b.uid) : 0,
          b.name || '',
          b.idNumber || '',
          b.activityId || '',
          b.activityTitle || '',
          b.regionId || '',
          b.regionName || '',
          b.slotId || '',
          b.packageId || '',
          b.packageName || '',
          b.checkinCode || null,
          b.date || '',
          b.timeLabel || '',
          num(b.price),
          b.status || 'booked',
          b.qrPayload || '',
          b.refunded ? 1 : 0,
          num(b.refundAmount),
          b.refundBy || null,
          num(b.createdAt),
          b.checkedAt === undefined ? null : num(b.checkedAt),
          b.canceled ? 1 : 0,
          b.canceledAt === undefined ? null : num(b.canceledAt),
          b.refundedAt === undefined ? null : num(b.refundedAt),
          b.qrVoidedAt === undefined ? null : num(b.qrVoidedAt),
          b.payStatus === 'unpaid' ? 'unpaid' : 'paid',
          b.outTradeNo || null,
          b.transactionId || null,
          b.payAt === undefined ? null : num(b.payAt),
          b.payExpireAt === undefined ? null : num(b.payExpireAt),
          b.refundId || null,
          b.outRefundNo || null,
          b.refundPending ? 1 : 0,
        ]
      );
    }
    // 支付事件流水：只保留最近 1000 条，避免无限增长；幂等同时由订单 pay_status 兜底
    const payEvents = (state.paymentEvents || []).slice(-1000);
    for (const e of payEvents) {
      await conn.execute(
        `INSERT INTO payment_events (out_trade_no, transaction_id, out_refund_no, event_type, payload, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [e.outTradeNo || '', e.transactionId || '', e.outRefundNo || '', e.eventType || '', e.payload ? JSON.stringify(e.payload) : null, num(e.createdAt)]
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

function stateBusinessCount(state) {
  return (
    (state.users || []).length +
    (state.banners || []).length +
    (state.bookings || []).length +
    (state.pastEvents || []).length +
    (state.addresses || []).length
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
        `INSERT IGNORE INTO users (uid, openid, nickname, avatar, is_admin, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [u.uid ? Number(u.uid) : null, u.openid || null, u.nickname || '', u.avatar || '', u.isAdmin ? 1 : 0, num(u.createdAt)]
      );
    }
    for (const b of state.banners || []) {
      await conn.execute(
        `INSERT IGNORE INTO banners (id, image, title, active, start_at, end_at, regions, slots, packages, notice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [b.id, b.image || '', b.title || '', b.active ? 1 : 0, num(b.startAt), num(b.endAt), json(b.regions), json(b.slots), json(b.packages), b.notice ? JSON.stringify(b.notice) : null]
      );
    }
    for (const b of state.bookings || []) {
      await conn.execute(
        `INSERT IGNORE INTO bookings (
           id, uid, name, id_number, activity_id, activity_title,
           region_id, region_name, slot_id, package_id, package_name, checkin_code, date, time_label, price,
           status, qr_payload, refunded, refund_amount, refund_by, created_at,
           checked_at, canceled, canceled_at, refunded_at, qr_voided_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          b.id, Number(b.uid) || 0, b.name || '', b.idNumber || '',
          b.activityId || '', b.activityTitle || '', b.regionId || '', b.regionName || '',
          b.slotId || '', b.packageId || '', b.packageName || '', b.checkinCode || null, b.date || '', b.timeLabel || '', num(b.price),
          b.status || 'booked', b.qrPayload || '', b.refunded ? 1 : 0, num(b.refundAmount), b.refundBy || null,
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
  allocateUid,
  allocateCheckinCode,
  loadState,
  saveState,
  importStateIdempotent,
  hasBusinessData,
  businessRowCount,
  close,
};
