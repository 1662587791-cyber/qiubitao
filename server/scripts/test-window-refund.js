// ⚠️ 已废弃（V1.0）：本脚本依赖已移除的全量状态读写接口（db.loadState/saveState 语义），
// V1.0 改为业务表独立读写，不再兼容此路径。请使用：
//   - 数据库结构迁移：node scripts/migrate-v1.0.js（或后端启动自动迁移）
//   - 全量回归测试：node scripts/test-v10.js
// 本文件保留仅为历史参考，执行会直接退出。
console.error('[DEPRECATED] ' + process.argv[1] + ' 已在 V1.0 废弃，请使用 scripts/test-v10.js 或 migrate-v1.0.js');
process.exit(1);
