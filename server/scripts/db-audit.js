// 数据库体检（只读，不做任何修改）：
// 1) 列出所有表及行数，识别已废弃表（全局 notice、旧 checkin_seq 序列表）；
// 2) 甄别重复数据：同用户同活动同地区同日期同时段的未取消重复订单（业务规则只允许一笔）、
//    同证件号重复订单、openid 重复用户、核销码重复；
// 3) 甄别无用数据：指向不存在活动的孤儿订单、指向不存在用户的孤儿订单、
//    停用且无任何订单的活动、无订单且非管理员的用户。
// 用法：node scripts/db-audit.js
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')).mysql || {};

async function main() {
  const conn = await mysql.createConnection({
    host: fileCfg.host || '127.0.0.1',
    port: Number(fileCfg.port || 3306),
    user: fileCfg.user,
    password: fileCfg.password,
    database: fileCfg.database,
    charset: 'utf8mb4',
  });

  console.log('========== 数据库体检报告（只读） ==========');
  console.log('库：' + fileCfg.database + '@' + (fileCfg.host || '127.0.0.1'));

  // ---------- 1. 表清单 ----------
  const [tables] = await conn.query('SHOW TABLES');
  const tableNames = tables.map((r) => Object.values(r)[0]);
  const counts = {};
  for (const t of tableNames) {
    const [rows] = await conn.query('SELECT COUNT(*) AS n FROM `' + t + '`');
    counts[t] = Number(rows[0].n);
  }
  console.log('\n--- 表清单 ---');
  tableNames.forEach((t) => console.log('  ' + t.padEnd(16) + counts[t] + ' 行'));
  const legacy = tableNames.filter((t) => t === 'notice' || t === 'checkin_seq');
  if (legacy.length) {
    console.log('  [废弃表] ' + legacy.join(', ') + '（notice=已废弃的全局须知；checkin_seq=已废弃的核销码序列表）');
  }

  // ---------- 2. 重复数据 ----------
  // 2.1 同用户同活动同地区同日期同时段，存在多笔未取消订单（业务规则：只能预约一次）
  const [dupSlot] = await conn.query(
    `SELECT uid, activity_id, region_name, date, time_label, COUNT(*) AS n, GROUP_CONCAT(id) AS ids
     FROM bookings
     WHERE canceled = 0
     GROUP BY uid, activity_id, region_name, date, time_label
     HAVING COUNT(*) > 1`
  );
  console.log('\n--- 重复订单（同用户·同活动·同地区·同日期·同时段，未取消） ---');
  if (!dupSlot.length) console.log('  无');
  dupSlot.forEach((r) =>
    console.log('  [重复x' + r.n + '] user=' + r.uid + ' 活动=' + r.activity_id + ' ' + r.region_name +
      ' ' + r.date + ' ' + r.time_label + ' | 订单: ' + r.ids)
  );

  // 2.2 同证件号同活动同日期同时段，多笔未取消（换微信号绕过限制的痕迹）
  const [dupIdNum] = await conn.query(
    `SELECT id_number, activity_id, date, time_label, COUNT(*) AS n, GROUP_CONCAT(id) AS ids, GROUP_CONCAT(DISTINCT uid) AS users
     FROM bookings
     WHERE canceled = 0 AND id_number <> ''
     GROUP BY id_number, activity_id, date, time_label
     HAVING COUNT(*) > 1`
  );
  console.log('\n--- 重复订单（同证件号·同活动·同日期·同时段，未取消） ---');
  if (!dupIdNum.length) console.log('  无');
  dupIdNum.forEach((r) =>
    console.log('  [重复x' + r.n + '] 证件=' + r.id_number + ' 活动=' + r.activity_id + ' ' + r.date +
      ' ' + r.time_label + ' | 订单: ' + r.ids + ' | 用户: ' + r.users)
  );

  // 2.3 openid 重复的用户（不同 uid 同一微信号）
  const [dupOpenid] = await conn.query(
    `SELECT openid, COUNT(*) AS n, GROUP_CONCAT(uid) AS ids
     FROM users
     WHERE openid IS NOT NULL AND openid <> ''
     GROUP BY openid HAVING COUNT(*) > 1`
  );
  console.log('\n--- openid 重复用户 ---');
  if (!dupOpenid.length) console.log('  无');
  dupOpenid.forEach((r) => console.log('  [x' + r.n + '] openid=' + r.openid.slice(0, 8) + '… | uid: ' + r.ids));

  // 2.4 核销码重复（UNIQUE 索引兜底，正常应为 0）
  const [dupCode] = await conn.query(
    `SELECT checkin_code, COUNT(*) AS n, GROUP_CONCAT(id) AS ids
     FROM bookings WHERE checkin_code IS NOT NULL
     GROUP BY checkin_code HAVING COUNT(*) > 1`
  );
  console.log('\n--- 核销码重复 ---');
  if (!dupCode.length) console.log('  无');
  dupCode.forEach((r) => console.log('  [x' + r.n + '] code=' + r.checkin_code + ' | 订单: ' + r.ids));

  // ---------- 3. 无用 / 孤儿数据 ----------
  // 3.1 孤儿订单：activity_id 不在 banners 表
  const [orphanAct] = await conn.query(
    `SELECT b.id, b.uid, b.activity_id, b.activity_title, b.created_at
     FROM bookings b LEFT JOIN banners a ON b.activity_id = a.id
     WHERE a.id IS NULL`
  );
  console.log('\n--- 孤儿订单（活动已不存在） ---');
  if (!orphanAct.length) console.log('  无');
  orphanAct.forEach((r) => console.log('  ' + r.id + ' | user=' + r.uid + ' | 活动=' + r.activity_id + '(' + r.activity_title + ')'));

  // 3.2 孤儿订单：uid 不在 users 表
  const [orphanUser] = await conn.query(
    `SELECT b.id, b.uid, b.name FROM bookings b LEFT JOIN users u ON b.uid = u.uid
     WHERE u.uid IS NULL AND b.uid <> 0`
  );
  console.log('\n--- 孤儿订单（用户已不存在） ---');
  if (!orphanUser.length) console.log('  无');
  orphanUser.forEach((r) => console.log('  ' + r.id + ' | user=' + r.uid + ' | 姓名=' + r.name));

  // 3.3 停用且无任何订单的活动（候选删除）
  const [idleBanners] = await conn.query(
    `SELECT a.id, a.title, a.active,
       (SELECT COUNT(*) FROM bookings b WHERE b.activity_id = a.id) AS bookings
     FROM banners a
     WHERE a.active = 0 AND (SELECT COUNT(*) FROM bookings b WHERE b.activity_id = a.id) = 0`
  );
  console.log('\n--- 停用且无订单的活动（候选删除） ---');
  if (!idleBanners.length) console.log('  无');
  idleBanners.forEach((r) => console.log('  ' + r.id + ' | ' + r.title));

  // 3.4 无订单且非管理员的用户（候选清理，仅报告）
  const [idleUsers] = await conn.query(
    `SELECT u.uid, u.nickname, u.is_admin,
       (SELECT COUNT(*) FROM bookings b WHERE b.uid = u.uid) AS bookings
     FROM users u
     WHERE u.is_admin = 0 AND (SELECT COUNT(*) FROM bookings b WHERE b.uid = u.uid) = 0`
  );
  console.log('\n--- 无订单且非管理员的用户（候选清理，仅报告） ---');
  if (!idleUsers.length) console.log('  无');
  idleUsers.forEach((r) => console.log('  uid=' + r.uid + ' | ' + r.nickname + ' | ' + r.uid));

  console.log('\n========== 体检结束（未做任何修改） ==========');
  await conn.end();
}

main().catch((e) => {
  console.error('[db-audit] 失败：' + e.message);
  process.exit(1);
});
