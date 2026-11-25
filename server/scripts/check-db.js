// 只读检查数据库状态，供部署脚本判断是否需要补 meta / 迁移。
// 输出 JSON：{ hasMeta, totalBusiness, counts }
const db = require('../lib/db');

(async () => {
  await db.init(); // 仅 CREATE TABLE IF NOT EXISTS + SELECT 1，不修改业务数据
  const state = await db.loadState();
  const counts = await db.businessRowCount();
  const totalBusiness = Object.keys(counts).reduce((s, k) => s + counts[k], 0);
  console.log(JSON.stringify({ hasMeta: !!state, totalBusiness, counts }));
  await db.close();
})().catch(async (e) => {
  console.error('检查失败: ' + (e && e.message ? e.message : e));
  try { await db.close(); } catch (_) {}
  process.exitCode = 1;
});
