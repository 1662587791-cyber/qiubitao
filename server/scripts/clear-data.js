// 清空业务数据（一次性维护脚本，V1.0 SQL 版）：保留 meta 管理员账号与 is_admin=1 的管理员用户
// 运行前自动备份全量数据到 server/backup/data-backup-<时间戳>.json
// 用法：cd server && node scripts/clear-data.js
const fs = require('fs');
const path = require('path');
const db = require('../lib/db');

async function run() {
  await db.init();
  if (!db.enabled) {
    throw new Error('MySQL 未启用，拒绝在未知存储上执行清空');
  }
  const state = await db.loadState();
  if (!state) throw new Error('读取数据库失败，未执行清空');

  // 1) 全量备份（JSON，供人工留档；身份证为密文，不含明文）
  const dir = path.join(__dirname, '..', 'backup');
  fs.mkdirSync(dir, { recursive: true });
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  const d = new Date();
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  const backupPath = path.join(dir, 'data-backup-' + stamp + '.json');
  fs.writeFileSync(backupPath, JSON.stringify(state, null, 2), 'utf8');
  console.log('备份完成：' + backupPath);
  console.log('清空前数据量：', JSON.stringify({
    users: (state.users || []).length,
    admins: (state.users || []).filter((u) => u.isAdmin).length,
    banners: (state.banners || []).length,
    bookings: (state.bookings || []).length,
    pastEvents: (state.pastEvents || []).length,
    addresses: (state.addresses || []).length,
  }));

  // 2) SQL 清空：保留 meta 与管理员用户；时段/套餐计数归零
  await db.exec('DELETE FROM bookings');
  await db.exec('DELETE FROM payment_events');
  await db.exec('DELETE FROM user_tokens');
  await db.exec('DELETE FROM addresses');
  await db.exec('DELETE FROM slots');
  await db.exec('DELETE FROM packages');
  await db.exec('DELETE FROM regions');
  await db.exec('DELETE FROM banners');
  await db.exec('DELETE FROM past_events');
  await db.exec('DELETE FROM users WHERE is_admin = 0');
  console.log('已清空业务数据：活动/时段/套餐/预约/普通用户/地址/往期活动 全部删除，管理员账号与管理员用户已保留');
  await db.close();
}

run().catch((e) => { console.error('[FAIL] ' + e.message); process.exit(1); });
