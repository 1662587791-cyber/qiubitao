// 补齐 meta 元数据（不修改任何业务数据）
// 适用场景：MySQL 里已有业务数据，但 meta 表缺少 id=1 记录，导致服务拒绝启动。
// 用法：cd server && node scripts/repair-meta.js
// 幂等：已有记录时不做任何写入。
const fs = require('fs');
const path = require('path');
const db = require('../lib/db');

const CONFIG_FILE = path.join(__dirname, '..', 'config.json');

async function main() {
  await db.init(); // 仅 CREATE TABLE IF NOT EXISTS + SELECT 1，不删除数据
  let adminPassword = '888888';
  let adminAccount = 'admin';
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (cfg.adminPassword) adminPassword = String(cfg.adminPassword);
    if (cfg.adminAccount) adminAccount = String(cfg.adminAccount);
  } catch (e) {}

  const mysql = require('mysql2/promise');
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).mysql;
  const conn = await mysql.createConnection({
    host: raw.host,
    port: Number(raw.port || 3306),
    user: raw.user,
    password: raw.password,
    database: raw.database,
  });
  try {
    const [rows] = await conn.execute('SELECT id, admin_password, admin_account FROM meta WHERE id = 1');
    if (rows.length) {
      console.log('meta 已存在（id=1），未做任何修改。');
      return;
    }
    const [before] = await conn.execute(
      'SELECT (SELECT COUNT(*) FROM users) u,(SELECT COUNT(*) FROM banners) b,(SELECT COUNT(*) FROM bookings) k,(SELECT COUNT(*) FROM past_events) p,(SELECT COUNT(*) FROM addresses) a,(SELECT COUNT(*) FROM notice) n'
    );
    await conn.execute(
      'INSERT INTO meta (id, seeded_at, admin_password, admin_account) VALUES (1, ?, ?, ?)',
      [Date.now(), adminPassword, adminAccount]
    );
    const [after] = await conn.execute(
      'SELECT (SELECT COUNT(*) FROM users) u,(SELECT COUNT(*) FROM banners) b,(SELECT COUNT(*) FROM bookings) k,(SELECT COUNT(*) FROM past_events) p,(SELECT COUNT(*) FROM addresses) a,(SELECT COUNT(*) FROM notice) n'
    );
    console.log('已补齐 meta（未触碰业务数据）。');
    console.log('补齐前业务行数:', JSON.stringify(before[0]));
    console.log('补齐后业务行数:', JSON.stringify(after[0]));
    const same = JSON.stringify(before[0]) === JSON.stringify(after[0]);
    console.log('业务数据保持不变:', same ? '是' : '否（请立即检查！）');
    if (!same) process.exitCode = 2;
  } finally {
    await conn.end();
    await db.close();
  }
}

main().catch(async (e) => {
  console.error('补齐失败: ' + (e && e.message ? e.message : e));
  try { await db.close(); } catch (_) {}
  process.exitCode = 1;
});
