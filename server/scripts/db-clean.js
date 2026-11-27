// 数据库清理（有备份，可恢复）：执行前必须先运行 scripts/backup-mysql.js。
// 步骤：
// 1) 删除孤儿订单：activity_id 不在 banners 表（活动已删除的测试残留）、
//    或 uid 不在 users 表（测试用户已被删除）；
// 2) 同用户同活动同地区同日期同时段的未取消重复订单只保留最早一笔（正常清理后应为 0）；
// 3) 从剩余有效订单重算各时段 booked / 各套餐 sold 计数，保证名额一致；
// 4) 删除已废弃的表：notice（全局须知）、checkin_seq（旧核销码序列表）。
// 用法：cd server && node scripts/db-clean.js
const fs = require('fs');
const path = require('path');

async function main() {
  const db = require('../lib/db');
  const store = require('../lib/store');
  const mysql = require('mysql2/promise');
  const fileCfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')).mysql || {};

  await db.init();
  const state = await db.loadState();

  const bannerIds = new Set(state.banners.map((b) => b.id));
  const userIds = new Set(state.users.map((u) => u.uid));

  const before = state.bookings.length;

  // ---------- 1. 孤儿订单 ----------
  const orphanAct = state.bookings.filter((bk) => !bannerIds.has(bk.activityId));
  const orphanUser = state.bookings.filter(
    (bk) => bannerIds.has(bk.activityId) && bk.uid && !userIds.has(bk.uid)
  );
  const orphanIds = new Set([...orphanAct, ...orphanUser].map((bk) => bk.id));
  state.bookings = state.bookings.filter((bk) => !orphanIds.has(bk.id));
  console.log('[1] 删除孤儿订单 ' + orphanIds.size + ' 笔（活动不存在 ' + orphanAct.length +
    '，用户不存在 ' + orphanUser.length + '）');

  // ---------- 2. 重复订单：同用户·同活动·同地区·同日期·同时段，未取消只留最早 ----------
  const seen = new Map(); // key -> 最早已存在的那笔
  const dupRemoved = [];
  const kept = [];
  state.bookings
    .slice()
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .forEach((bk) => {
      if (bk.canceled || bk.refunded) { kept.push(bk); return; } // 历史/退款单不参与判重
      const key = [bk.uid, bk.activityId, bk.regionId, bk.date, bk.slotId].join('|');
      if (seen.has(key)) {
        dupRemoved.push(bk);
      } else {
        seen.set(key, bk);
        kept.push(bk);
      }
    });
  state.bookings = kept;
  console.log('[2] 删除重复订单 ' + dupRemoved.length + ' 笔' +
    (dupRemoved.length ? '：' + dupRemoved.map((b) => b.id).join(', ') : ''));

  // ---------- 3. 重算名额计数：有效订单 = 未取消且未退款 ----------
  let fixedSlots = 0;
  let fixedPkgs = 0;
  for (const banner of state.banners) {
    for (const slot of banner.slots || []) {
      const real = state.bookings.filter(
        (bk) => bk.slotId === slot.id && !bk.canceled && !bk.refunded
      ).length;
      if ((slot.booked || 0) !== real) {
        console.log('    时段计数修正 ' + slot.id + ': ' + (slot.booked || 0) + ' -> ' + real);
        slot.booked = real;
        fixedSlots++;
      }
    }
    for (const pkg of banner.packages || []) {
      const real = state.bookings.filter(
        (bk) => bk.packageId === pkg.id && !bk.canceled && !bk.refunded
      ).length;
      if ((pkg.sold || 0) !== real) {
        console.log('    套餐销量修正 ' + pkg.id + '(' + pkg.name + '): ' + (pkg.sold || 0) + ' -> ' + real);
        pkg.sold = real;
        fixedPkgs++;
      }
    }
  }
  console.log('[3] 计数修正：时段 ' + fixedSlots + ' 个，套餐 ' + fixedPkgs + ' 个');

  // ---------- 4. 写回业务数据 ----------
  await db.saveState(state);
  console.log('[4] 业务数据已写回：订单 ' + before + ' -> ' + state.bookings.length +
    '，用户 ' + state.users.length + '，活动 ' + state.banners.length);

  // ---------- 5. 删除废弃表 ----------
  const conn = await mysql.createConnection({
    host: fileCfg.host, port: Number(fileCfg.port || 3306),
    user: fileCfg.user, password: fileCfg.password, database: fileCfg.database,
  });
  const [tables] = await conn.query('SHOW TABLES');
  const names = tables.map((r) => Object.values(r)[0]);
  for (const t of ['notice', 'checkin_seq', 'uid_seq']) {
    if (names.includes(t)) {
      await conn.query('DROP TABLE `' + t + '`');
      console.log('[5] 已删除废弃表 ' + t);
    } else {
      console.log('[5] 表 ' + t + ' 不存在，跳过');
    }
  }

  // ---------- 6. 删除无用测试用户：非管理员、名下已无任何订单、昵称含测试/验证标记 ----------
  const idleTestUsers = state.users.filter(
    (u) => !u.isAdmin &&
      !state.bookings.some((bk) => Number(bk.uid) === Number(u.uid)) &&
      /测试|验证|e2e/.test(u.nickname || '')
  );
  if (idleTestUsers.length) {
    const ids = idleTestUsers.map((u) => u.uid);
    await conn.query('DELETE FROM users WHERE uid IN (?)', [ids]);
    console.log('[6] 已删除无用测试用户 ' + idleTestUsers.length + ' 个：' +
      idleTestUsers.map((u) => u.nickname + '(uid=' + u.uid + ')').join('、'));
  } else {
    console.log('[6] 无待删除的测试用户');
  }

  await conn.end();
  await db.close();
  console.log('清理完成（备份文件见 server/backups/）');
}

main().catch((e) => {
  console.error('[db-clean] 失败：' + e.message);
  process.exit(1);
});
