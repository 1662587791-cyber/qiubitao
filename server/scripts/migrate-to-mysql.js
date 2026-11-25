// 把 server/data/db.json（例如备份恢复出来的文件）全量导入 MySQL。
// 项目已改为仅 MySQL 持久化；此脚本仅用于从备份恢复数据。
// 用法：先填好 config.json 的 mysql 节点，再执行：node scripts/migrate-to-mysql.js
// 导入是「覆盖式」的：目标数据库中的业务表会被清空后重新写入。
const fs = require('fs');
const path = require('path');
const db = require('../lib/db');

const DB_FILE = path.join(__dirname, '..', 'data', 'db.json');

async function main() {
  if (!fs.existsSync(DB_FILE)) {
    throw new Error('找不到 ' + DB_FILE + '，没有可迁移的数据');
  }
  const raw = fs.readFileSync(DB_FILE, 'utf8');
  const state = JSON.parse(raw);
  if (!state || !state.meta) throw new Error('db.json 结构异常');

  const ok = await db.init();
  if (!ok) throw new Error('MySQL 未连接成功，请检查 config.json 的 mysql 配置');

  await db.saveState(state);
  console.log('迁移完成：');
  console.log('  users      :', (state.users || []).length);
  console.log('  banners    :', (state.banners || []).length);
  console.log('  bookings   :', (state.bookings || []).length);
  console.log('  pastEvents :', (state.pastEvents || []).length);
  console.log('  addresses  :', (state.addresses || []).length);
  console.log('  notice     :', state.notice ? 1 : 0);
}

main()
  .then(() => db.close())
  .catch(async (e) => {
    console.error('迁移失败：' + e.message);
    await db.close().catch(() => {});
    process.exitCode = 1;
  });
