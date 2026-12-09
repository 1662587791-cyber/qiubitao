// 数据库清理（V1.0 SQL 版，有备份，可恢复）：执行前建议先运行 scripts/backup-mysql.js。
// 步骤：
// 1) 删除孤儿订单：activity_id 不在 banners 表、或 uid 不在 users 表（0 视为游客残留）；
// 2) 同一 dup_key（身份+地区+日期+时段）未取消重复订单只保留最早一笔；
// 3) 从剩余未取消订单重算各时段 booked / 各套餐 sold 计数，保证名额一致；
// 4) 删除已废弃的表：notice（全局须知）、checkin_seq、uid_seq（旧序列表）。
// 用法：cd server && node scripts/db-clean.js
const db = require('../lib/db');

async function main() {
  await db.init();

  // ---------- 1. 孤儿订单 ----------
  const orphan = await db.query(
    `SELECT bk.id FROM bookings bk
     LEFT JOIN banners b ON b.id = bk.activity_id
     LEFT JOIN users u ON u.uid = bk.uid
     WHERE b.id IS NULL OR (bk.uid > 0 AND u.uid IS NULL)`
  );
  for (const r of orphan) await db.exec('DELETE FROM bookings WHERE id = ?', [r.id]);
  console.log('[1] 删除孤儿订单 ' + orphan.length + ' 笔');

  // ---------- 2. 重复订单：同一 dup_key 未取消只留最早 ----------
  if (await tableExists('bookings', 'dup_key')) {
    const dups = await db.query(
      `SELECT bk.id FROM bookings bk
       JOIN (SELECT dup_key, MIN(created_at) AS first_at FROM bookings
             WHERE dup_key IS NOT NULL AND canceled = 0 GROUP BY dup_key HAVING COUNT(*) > 1) d
         ON bk.dup_key = d.dup_key
       WHERE bk.canceled = 0 AND (bk.created_at > d.first_at OR (bk.created_at = d.first_at AND bk.id > (
         SELECT MIN(id) FROM bookings WHERE dup_key = d.dup_key AND canceled = 0)))`
    );
    for (const r of dups) await db.exec('DELETE FROM bookings WHERE id = ?', [r.id]);
    console.log('[2] 删除重复未取消订单 ' + dups.length + ' 笔');
  } else {
    console.log('[2] bookings 无 dup_key 列，跳过（旧库请先执行 V1.0 迁移）');
  }

  // ---------- 3. 重算时段 booked / 套餐 sold ----------
  await db.exec(
    `UPDATE slots s SET booked = (
       SELECT COUNT(*) FROM bookings bk WHERE bk.slot_id = s.id AND bk.canceled = 0)`
  );
  await db.exec(
    `UPDATE packages p SET sold = (
       SELECT COUNT(*) FROM bookings bk WHERE bk.package_id = p.id AND bk.canceled = 0)`
  );
  console.log('[3] 已按未取消订单重算全部时段 booked 与套餐 sold');

  // ---------- 4. 删除废弃表 ----------
  for (const t of ['notice', 'checkin_seq', 'uid_seq']) {
    await db.exec('DROP TABLE IF EXISTS `' + t + '`');
  }
  console.log('[4] 已删除废弃表 notice / checkin_seq / uid_seq');

  await db.close();
}

async function tableExists(table, column) {
  const rows = await db.query(
    'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [table, column]
  );
  return Number(rows[0].n) > 0;
}

main().catch((e) => { console.error('[FAIL] ' + e.message); process.exit(1); });
