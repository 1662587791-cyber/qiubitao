// MySQL 业务库逻辑备份（只读，绝不修改数据）
// 用法：cd server && node scripts/backup-mysql.js
// 输出：server/backups/mysql_<database>_<timestamp>.sql（含建表语句与全部数据 INSERT）
// config.json 已在 .gitignore 中，密码不会进入仓库。
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const CONFIG_FILE = path.join(__dirname, '..', 'config.json');
const BACKUP_DIR = path.join(__dirname, '..', 'backups');
const TABLES = ['meta', 'users', 'banners', 'bookings', 'past_events', 'addresses', 'notice', 'checkin_seq'];

function pad(n) {
  return String(n).padStart(2, '0');
}
function stamp() {
  const d = new Date();
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) + '_' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds()) + '_' +
    String(d.getMilliseconds()).padStart(3, '0')
  );
}

// 通过连接对象转义，避免手写转义出错（含中文、换行、引号、JSON 字段）
function sqlValue(conn, v) {
  if (v === null || v === undefined) return 'NULL';
  // JSON 列会被 mysql2 解析成对象/数组；直接 escape 数组会生成多列值，破坏 INSERT 列数。
  if (Array.isArray(v) || (typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Date))) {
    return conn.escape(JSON.stringify(v));
  }
  return conn.escape(v);
}

async function main() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')).mysql || {};
  if (!cfg.host || !cfg.user || !cfg.database || cfg.password == null) {
    throw new Error('config.json 的 mysql 节点不完整，无法备份');
  }
  const conn = await mysql.createConnection({
    host: cfg.host,
    port: Number(cfg.port || 3306),
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    charset: 'utf8mb4',
    connectTimeout: 8000,
  });
  try {
    if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const file = path.join(BACKUP_DIR, 'mysql_' + cfg.database + '_' + stamp() + '.sql');
    const out = [];
    out.push('-- 快闪活动预约 MySQL 逻辑备份');
    out.push('-- 生成时间: ' + new Date().toISOString());
    out.push('-- 数据库: ' + cfg.database);
    out.push('-- 说明: 本文件仅含 INSERT/建表语句，可直接用 mysql 客户端恢复');
    out.push('SET NAMES utf8mb4;');
    out.push('SET FOREIGN_KEY_CHECKS=0;');
    out.push('');

    const summary = {};
    const [allTables] = await conn.query('SHOW TABLES');
    const existing = new Set(allTables.map((r) => Object.values(r)[0]));
    for (const table of TABLES) {
      if (!existing.has(table)) continue; // 已废弃/未创建的表直接跳过，保证备份脚本可重复执行
      const [createRows] = await conn.query('SHOW CREATE TABLE `' + table + '`');
      if (!createRows.length) continue;
      out.push('-- ----------------------------');
      out.push('-- 表: ' + table);
      out.push('-- ----------------------------');
      out.push(createRows[0]['Create Table'] + ';');
      const [rows, fields] = await conn.query('SELECT * FROM `' + table + '`');
      summary[table] = rows.length;
      if (rows.length) {
        const cols = fields.map((f) => '`' + f.name + '`').join(',');
        const chunks = [];
        for (const row of rows) {
          const vals = fields.map((f) => sqlValue(conn, row[f.name])).join(',');
          chunks.push('(' + vals + ')');
        }
        // 分批写，避免单条 SQL 过大
        for (let i = 0; i < chunks.length; i += 50) {
          out.push('INSERT INTO `' + table + '` (' + cols + ') VALUES ' + chunks.slice(i, i + 50).join(',') + ';');
        }
      }
      out.push('');
    }
    out.push('SET FOREIGN_KEY_CHECKS=1;');
    fs.writeFileSync(file, out.join('\n'), 'utf8');
    const stat = fs.statSync(file);
    console.log('备份完成: ' + file);
    console.log('文件大小: ' + stat.size + ' 字节');
    console.log('各表行数: ' + JSON.stringify(summary));
    return file;
  } finally {
    await conn.end();
  }
}

main().catch((e) => {
  console.error('备份失败: ' + (e && e.message ? e.message : e));
  process.exitCode = 1;
});
