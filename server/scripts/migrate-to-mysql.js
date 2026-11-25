// 把历史 server/data/db.json 的业务数据安全合并进 MySQL（幂等、非覆盖）
// 用法：cd server && node scripts/migrate-to-mysql.js [--dry-run] [--no-backup]
//
// 安全保证：
//   1. 导入前自动做一次 MySQL 逻辑备份（除非显式 --no-backup；失败即停止）；
//   2. 全部使用 INSERT IGNORE，按主键跳过已存在记录，不覆盖、不删除任何现有数据；
//   3. 可重复执行：第二次执行不会重复插入，各表行数保持不变；
//   4. db.json 原文件只读，不会被删除或修改。
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const db = require('../lib/db');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');
const BACKUP_SCRIPT = path.join(__dirname, 'backup-mysql.js');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const skipBackup = args.includes('--no-backup');

function readJsonState() {
  if (!fs.existsSync(DB_FILE)) return null;
  const state = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  if (!state || !state.meta) throw new Error('db.json 结构异常（缺少 meta）');
  return state;
}

function countOf(state) {
  return {
    users: (state.users || []).length,
    banners: (state.banners || []).length,
    bookings: (state.bookings || []).length,
    past_events: (state.pastEvents || []).length,
    addresses: (state.addresses || []).length,
    notice: state.notice ? 1 : 0,
  };
}

async function main() {
  const state = readJsonState();
  if (!state) {
    console.log('未找到 ' + DB_FILE + '：跳过迁移（没有需要导入的 JSON 数据）。');
    console.log('这通常意味着数据已经在 MySQL 中，或本来就使用 MySQL 存储。');
    return;
  }

  await db.init();
  const before = await db.businessRowCount();

  console.log('源 JSON 数据条数:', JSON.stringify(countOf(state)));
  console.log('目标 MySQL 现有行数:', JSON.stringify(before));

  if (dryRun) {
    console.log('[dry-run] 仅检查，未写入任何数据。');
    return;
  }

  if (!skipBackup) {
    console.log('\n[1/2] 导入前备份 MySQL ...');
    try {
      execFileSync(process.execPath, [BACKUP_SCRIPT], { stdio: 'inherit', cwd: path.join(__dirname, '..') });
    } catch (e) {
      throw new Error('备份失败，已停止迁移（不会在无备份情况下写库）');
    }
  } else {
    console.log('\n[1/2] 已指定 --no-backup，跳过备份。');
  }

  console.log('\n[2/2] 幂等导入（INSERT IGNORE，不覆盖已有数据）...');
  const result = await db.importStateIdempotent(state);
  console.log('导入前:', JSON.stringify(result.before));
  console.log('导入后:', JSON.stringify(result.after));
  console.log('本次新增:', JSON.stringify(result.added));

  const unchanged = Object.keys(result.added).every((k) => {
    // notice 是单条记录，数值可能无变化但内容已存在，视为正常
    return k === 'notice' || result.added[k] >= 0;
  });
  if (!unchanged) throw new Error('导入结果异常，请核对备份');
  console.log('\n迁移完成：已有数据全部保留，重复记录已跳过。');
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    console.error('迁移失败: ' + (e && e.message ? e.message : e));
    try { await db.close(); } catch (_) {}
    process.exitCode = 1;
  });
