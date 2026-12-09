// V1.0 全量自动化回归测试（只针对独立测试库，绝不触碰配置文件指向的正式库）
// 用法：cd server && node scripts/test-v10.js
//
// 覆盖：功能测试 / API 权限 / 并发预约（超卖）/ 重复提交 / 重复支付回调 /
//       用户数据隔离 / 管理员权限 / 数据库一致性 / 异常请求。
// 说明：使用 WXPAY_MOCK=1 本地模拟微信支付（不访问真实微信），测试库为
//       TEST_DB_NAME（默认 febooking_v10_test），每次运行先 DROP 重建。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const fileCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

const HOST = process.env.DB_HOST || fileCfg.mysql.host || '127.0.0.1';
const TEST_DB = process.env.TEST_DB_NAME || 'febooking_v10_test';
const PORT = process.env.TEST_PORT || 3100;
const BASE = 'http://127.0.0.1:' + PORT;
const ADMIN_PASSWORD = 'v10test-admin-pw';

// 安全护栏：仅允许本地地址 + 独立测试库名，防止误清其它数据库
if (!/^(127\.0\.0\.1|localhost)$/.test(HOST)) {
  console.error('[STOP] 测试仅允许连接本地 MySQL（当前 host=' + HOST + '）');
  process.exit(1);
}
if (TEST_DB === (fileCfg.mysql.database || '')) {
  console.error('[STOP] TEST_DB_NAME 不能与 config.json 中的正式库名相同');
  process.exit(1);
}

// ---------- 极简测试框架 ----------
let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('  ✓ ' + name);
  } else {
    failed += 1;
    failures.push({ name, detail });
    console.log('  ✗ ' + name + (detail ? ' — ' + detail : ''));
  }
}
function section(title) {
  console.log('\n== ' + title + ' ==');
}

// ---------- HTTP 辅助 ----------
function http(method, pathName, body, headers) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = require('http').request(
      BASE + pathName,
      {
        method,
        headers: Object.assign(
          { 'Content-Type': 'application/json' },
          data ? { 'Content-Length': Buffer.byteLength(data) } : {},
          headers || {}
        ),
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(raw); } catch (e) {}
          resolve({ status: res.statusCode, json, raw });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, json: null, raw: String(e) }));
    if (data) req.write(data);
    req.end();
  });
}
async function GET(p, headers) { return http('GET', p, undefined, headers); }
async function POST(p, body, headers) { return http('POST', p, body, headers); }
async function DEL(p, headers) { return http('DELETE', p, undefined, headers); }
function auth(token) { return { Authorization: 'Bearer ' + token }; }
function admin(token) { return { 'X-Admin-Token': token }; }

function tomorrowStr() {
  const d = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

// ---------- 主流程 ----------
async function main() {
  // 0) 重建独立测试库
  section('准备独立测试库 ' + TEST_DB);
  const mysql = require('mysql2/promise');
  const adminConn = await mysql.createConnection({ host: HOST, port: Number(fileCfg.mysql.port || 3306), user: fileCfg.mysql.user, password: fileCfg.mysql.password });
  await adminConn.query('DROP DATABASE IF EXISTS `' + TEST_DB + '`');
  await adminConn.query('CREATE DATABASE `' + TEST_DB + '` DEFAULT CHARSET utf8mb4');
  await adminConn.end();
  console.log('  已重建测试库（独立于正式库 ' + (fileCfg.mysql.database || '未配置') + '）');

  // 1) 启动服务（WXPAY_MOCK=1：全部支付接口为本地模拟，不访问真实微信）
  section('启动后端（端口 ' + PORT + '，WXPAY_MOCK=1）');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: Object.assign({}, process.env, {
      PORT: String(PORT),
      DB_HOST: HOST,
      DB_PORT: String(fileCfg.mysql.port || 3306),
      DB_USER: fileCfg.mysql.user,
      DB_PASSWORD: fileCfg.mysql.password,
      DB_NAME: TEST_DB,
      WXPAY_MOCK: '1',
      ADMIN_INITIAL_PASSWORD: ADMIN_PASSWORD,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', (d) => process.stdout.write('  [server] ' + d));
  server.stderr.on('data', (d) => process.stdout.write('  [server!] ' + d));

  let ping = null;
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    ping = await GET('/api/ping');
    if (ping.json && ping.json.data && ping.json.data.pong) break;
  }
  check('健康检查 /api/ping', !!(ping.json && ping.json.data && ping.json.data.pong));
  if (!(ping.json && ping.json.data && ping.json.data.pong)) {
    server.kill();
    process.exit(1);
  }

  const db = await mysql.createConnection({ host: HOST, port: Number(fileCfg.mysql.port || 3306), user: fileCfg.mysql.user, password: fileCfg.mysql.password, database: TEST_DB });
  const q = async (sql, params) => (await db.query(sql, params || []))[0]; // 直接返回行数组
  const tomorrow = tomorrowStr();

  try {
    // ---------- 1. API 权限测试 ----------
    section('1. API 权限测试');
    let r = await GET('/api/banners/all');
    check('未携带管理令牌访问管理接口 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    r = await POST('/api/admin/login', { account: 'admin', password: 'wrong-pw' });
    check('管理员错误密码登录 → WRONG_PASSWORD', r.json && r.json.error && r.json.error.code === 'WRONG_PASSWORD');

    r = await POST('/api/admin/login', { account: 'admin', password: ADMIN_PASSWORD });
    const adminToken = r.json && r.json.data && r.json.data.token;
    check('管理员正确密码登录 → token', !!adminToken);
    r = await GET('/api/admin/session', admin(adminToken));
    check('管理令牌校验会话', r.json && r.json.data && r.json.data.account === 'admin');

    r = await POST('/api/user', { nickname: 'x' });
    check('未登录编辑资料 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');
    r = await GET('/api/bookings/mine');
    check('未登录查询本人订单 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');
    r = await GET('/api/addresses');
    check('未登录查询地址 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    // ---------- 2. 用户登录 ----------
    section('2. 用户登录（游客模式 + 令牌）');
    r = await POST('/api/auth/guest', {});
    const userA = r.json && r.json.data;
    check('游客登录返回 token + uid', !!(userA && userA.token && userA.uid));
    r = await POST('/api/auth/guest', {});
    const userB = r.json && r.json.data;
    check('第二位游客登录 uid 不同', !!(userB && userB.uid && userB.uid !== userA.uid));

    r = await GET('/api/user', auth(userA.token));
    check('令牌查询本人资料 uid 正确', r.json && r.json.data && r.json.data.uid === userA.uid);
    r = await POST('/api/user', { nickname: '测试用户A' }, auth(userA.token));
    check('令牌编辑本人昵称', r.json && r.json.data && r.json.data.nickname === '测试用户A');
    r = await GET('/api/user', auth('deadbeef'.repeat(8)));
    check('伪造令牌 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    // ---------- 3. 活动配置（管理端） ----------
    section('3. 活动配置');
    r = await POST('/api/banners', { title: 'V1.0 测试活动', image: '/assets/images/banner-1.jpg' }, admin(adminToken));
    const bannerId = r.json && r.json.data && r.json.data.id;
    check('创建活动', !!bannerId);
    r = await POST('/api/banners/' + bannerId + '/regions', { name: '测试场地' }, admin(adminToken));
    const regionId = r.json && r.json.data && r.json.data.id;
    check('创建地区', !!regionId);
    r = await POST('/api/banners/' + bannerId + '/slots', {
      regionId, date: tomorrow, timeLabels: ['10:00-11:00', '11:00-12:00', '14:00-15:00', '15:00-16:00', '16:00-17:00'],
      capacity: 10,
    }, admin(adminToken));
    check('批量创建时段 created=5', r.json && r.json.data && r.json.data.created === 5);
    r = await GET('/api/banners/' + bannerId + '/slots-by-date?regionId=' + regionId + '&date=' + tomorrow);
    const slots = (r.json && r.json.data) || [];
    check('公开读取时段列表（无需管理权限）', slots.length === 5);
    const [slotFull, slotDup, slotConc, slotPkg, slotPay] = slots;

    r = await POST('/api/banners/' + bannerId + '/packages', { regionId, name: '单人票', price: 10, quantity: 5 }, admin(adminToken));
    const pkgNormal = r.json && r.json.data && r.json.data.id;
    r = await POST('/api/banners/' + bannerId + '/packages', { regionId, name: '限量票', price: 20, quantity: 1 }, admin(adminToken));
    const pkgLimited = r.json && r.json.data && r.json.data.id;
    check('创建普通/限量套餐', !!(pkgNormal && pkgLimited));

    r = await GET('/api/banners');
    check('公开活动列表包含新活动', !!(r.json && r.json.data && r.json.data.some((b) => b.id === bannerId)));

    // 时段容量控制：把 slotFull/slotConc 容量调小（管理接口）
    r = await GET('/api/banners/all', admin(adminToken));
    check('管理端全量活动列表', !!(r.json && r.json.data && r.json.data.length >= 1));

    // ---------- 4. 预约功能与重复提交 ----------
    section('4. 预约功能与重复提交');
    r = await POST('/api/bookings', { name: '张三', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth(userA.token));
    if (!(r.json && r.json.data)) console.log('  [DEBUG booking error]', JSON.stringify(r.json && r.json.error), r.raw && r.raw.slice(0, 300));
    const bkA = r.json && r.json.data;
    check('用户 A 预约成功（待支付）', !!(bkA && bkA.payStatus === 'unpaid' && bkA.outTradeNo));
    check('预约返回脱敏身份证', !!(bkA && bkA.idNumber.indexOf('***') >= 0 && bkA.idNumber !== '110101199003077758'));

    r = await POST('/api/bookings', { name: '张三', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth(userA.token));
    check('同一身份重复预约同一时段 → DUPLICATED', r.json && r.json.error && r.json.error.code === 'DUPLICATED');

    r = await POST('/api/bookings', { name: '李四', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth(userB.token));
    check('他人用同一身份证预约同时段 → DUPLICATED', r.json && r.json.error && r.json.error.code === 'DUPLICATED');

    r = await POST('/api/bookings', { name: 'ab', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth(userB.token));
    check('非法姓名 → INVALID_NAME', r.json && r.json.error && r.json.error.code === 'INVALID_NAME');

    r = await POST('/api/bookings', { name: '李四', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth('bad-token'));
    check('无效令牌预约 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    // 数据库层验证：密文存储 + 哈希 + dup_key
    const bkRows = await q('SELECT id_number, id_hash, dup_key FROM bookings WHERE id = ?', [bkA.id]);
    check('身份证密文入库（非明文）', bkRows.length === 1 && bkRows[0].id_number !== '110101199003077758' && bkRows[0].id_number.length > 40);
    check('id_hash / dup_key 已生成', !!(bkRows[0].id_hash && bkRows[0].dup_key && bkRows[0].dup_key.indexOf('110101199003077758') < 0));

    // 取消后资格释放 → 可再次预约
    r = await POST('/api/bookings/' + bkA.id + '/cancel', {}, auth(userA.token));
    check('用户 A 取消未支付订单', r.json && r.json.data && r.json.data.displayStatus === 'canceled');
    r = await POST('/api/bookings', { name: '张三', idNumber: '110101199003077758', slotId: slotDup.id, packageId: pkgNormal }, auth(userA.token));
    const bkA2 = r.json && r.json.data;
    check('取消后同一身份可再次预约', !!bkA2);

    // ---------- 5. 并发预约（超卖测试） ----------
    section('5. 并发预约（超卖测试）');
    // 限量票：quantity=1；slotPkg 容量 10；6 个并发用户抢同一限量套餐
    const racers = [];
    for (let i = 0; i < 6; i++) {
      const g = (await POST('/api/auth/guest', {})).json.data;
      racers.push(g);
    }
    const results = await Promise.all(racers.map((u) =>
      POST('/api/bookings', { name: '并发用户', idNumber: '44030119900101' + String(1000000 + Math.floor(Math.random() * 9000000)) , slotId: slotPkg.id, packageId: pkgLimited }, auth(u.token))
    ));
    const win = results.filter((x) => x.json && x.json.data && !x.json.error);
    const soldOut = results.filter((x) => x.json && x.json.error && x.json.error.code === 'PACKAGE_SOLD_OUT');
    check('限量套餐并发抢购：恰好 1 单成功', win.length === 1, '实际成功 ' + win.length);
    check('其余 5 单全部 PACKAGE_SOLD_OUT', soldOut.length === 5, '实际 ' + soldOut.length);
    const pkgRow = (await q('SELECT sold, quantity FROM packages WHERE id = ?', [pkgLimited]))[0];
    check('限量套餐 sold=1 无超卖', Number(pkgRow.sold) === 1, 'sold=' + pkgRow.sold);

    // 时段容量并发：新建 capacity=1 的时段（同地区同日期不同时间），10 并发
    r = await POST('/api/banners/' + bannerId + '/slots', { regionId, date: tomorrow, timeLabels: ['21:00-22:00'], capacity: 1 }, admin(adminToken));
    const slotCap1 = (await GET('/api/banners/' + bannerId + '/slots-by-date?regionId=' + regionId + '&date=' + tomorrow)).json.data.find((s) => s.timeLabel === '21:00-22:00');
    const racers2 = [];
    for (let i = 0; i < 10; i++) {
      const g = (await POST('/api/auth/guest', {})).json.data;
      racers2.push(g);
    }
    const results2 = await Promise.all(racers2.map((u) =>
      POST('/api/bookings', { name: '并发用户二', idNumber: '33010619900202' + String(1000000 + Math.floor(Math.random() * 9000000)), slotId: slotCap1.id, packageId: pkgNormal }, auth(u.token))
    ));
    const win2 = results2.filter((x) => x.json && x.json.data && !x.json.error);
    const full2 = results2.filter((x) => x.json && x.json.error && x.json.error.code === 'SLOT_FULL');
    check('容量 1 时段 10 并发：恰好 1 单成功', win2.length === 1, '实际成功 ' + win2.length);
    check('其余 9 单全部 SLOT_FULL', full2.length === 9, '实际 ' + full2.length);
    const slotRow = (await q('SELECT booked, capacity FROM slots WHERE id = ?', [slotCap1.id]))[0];
    check('时段 booked=1 无超卖', Number(slotRow.booked) === 1, 'booked=' + slotRow.booked);

    // ---------- 6. 用户数据隔离 ----------
    section('6. 用户数据隔离');
    r = await POST('/api/addresses', { name: '张三', phone: '13800000000', detail: '上海市静安区测试路 1 号' }, auth(userA.token));
    const addrA = r.json && r.json.data;
    check('用户 A 保存地址', !!addrA);
    r = await GET('/api/addresses', auth(userA.token));
    check('用户 A 可见自己的地址', !!(r.json && r.json.data && r.json.data.length === 1));
    r = await GET('/api/addresses', auth(userB.token));
    check('用户 B 看不到 A 的地址（隔离）', !!(r.json && r.json.data && r.json.data.length === 0));
    r = await DEL('/api/addresses/' + addrA.id, auth(userB.token));
    check('用户 B 无法删除 A 的地址', r.json && r.json.error && r.json.error.code === 'NOT_FOUND');
    r = await POST('/api/bookings/' + bkA2.id + '/cancel', {}, auth(userB.token));
    check('用户 B 无法取消 A 的订单 → NO_PERMISSION', r.json && r.json.error && r.json.error.code === 'NO_PERMISSION');
    r = await GET('/api/bookings/mine', auth(userB.token));
    check('用户 B 订单列表仅含自己的订单', !!(r.json && r.json.data && r.json.data.every((b) => b.uid === userB.uid)));
    r = await GET('/api/bookings?uid=' + userA.uid);
    check('通过 uid 参数拉取他人订单已被封禁（需管理权限）', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    // ---------- 7. 管理员权限与核销 ----------
    section('7. 管理员权限与核销');
    r = await POST('/api/bookings/checkin-code', { code: bkA2.checkinCode }, auth(userB.token));
    check('普通用户核销 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');
    r = await POST('/api/bookings/checkin-code', { code: bkA2.checkinCode });
    check('无任何令牌核销 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');
    r = await POST('/api/bookings/checkin-code', { code: bkA2.checkinCode }, admin(adminToken));
    check('管理员核销：未支付订单 → CHECKIN_UNPAID（鉴权通过）', r.json && r.json.error && r.json.error.code === 'CHECKIN_UNPAID');
    r = await POST('/api/bookings/' + bkA2.id + '/checkin', {}, admin(adminToken));
    check('管理员按订单号核销：未支付订单同样拒绝', r.json && r.json.error && r.json.error.code === 'CHECKIN_UNPAID');
    r = await POST('/api/bookings/' + bkA2.id + '/refund', {}, auth(userB.token));
    check('普通用户管理退款接口 → UNAUTHORIZED', r.json && r.json.error && r.json.error.code === 'UNAUTHORIZED');

    // 核销限频：连续 10 次错误码后触发 RATE_LIMITED
    let gotLimited = false;
    for (let i = 0; i < 12; i++) {
      const lr = await POST('/api/bookings/checkin-code', { code: '99999999' + i }, admin(adminToken));
      if (lr.json && lr.json.error && lr.json.error.code === 'RATE_LIMITED') { gotLimited = true; break; }
    }
    check('核销接口 9 位码爆破触发限频', gotLimited);

    // ---------- 8. 支付与回调幂等 ----------
    section('8. 支付与回调幂等（WXPAY_MOCK）');
    // 3 天后的时段：满足「已支付订单需在开始前 24 小时以上取消」的业务规则
    const day3 = (() => { const d = new Date(Date.now() + 3 * 86400000); const p = (n) => (n < 10 ? '0' + n : '' + n); return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()); })();
    await POST('/api/banners/' + bannerId + '/slots', { regionId, date: day3, timeLabels: ['09:00-10:00'], capacity: 5 }, admin(adminToken));
    const slotDay3 = (await GET('/api/banners/' + bannerId + '/slots-by-date?regionId=' + regionId + '&date=' + day3)).json.data[0];
    r = await POST('/api/bookings', { name: '张三', idNumber: '310101199505051234', slotId: slotDay3.id, packageId: pkgNormal }, auth(userA.token));
    const bkPay = r.json && r.json.data;
    check('预约 3 天后时段（用于支付/退款链路）', !!bkPay);
    // 给用户 A 绑定 mock openid（游客账号默认无 openid，无法真实支付）
    await q("UPDATE users SET openid = 'mock-openid-userA' WHERE uid = ?", [userA.uid]);
    r = await POST('/api/bookings/' + bkPay.id + '/pay', {}, auth(userA.token));
    const payData = r.json && r.json.data;
    check('JSAPI 下单返回支付参数（mock）', !!(payData && payData.payment && payData.payment.package));
    r = await POST('/api/bookings/' + bkPay.id + '/pay', {}, auth(userB.token));
    check('用户 B 不能支付 A 的订单 → NO_PERMISSION', r.json && r.json.error && r.json.error.code === 'NO_PERMISSION');

    // 构造微信回调报文（AES-256-GCM 加密，密钥与 mock 配置一致）
    const apiV3Key = 'MockApiV3Key0123456789abcdef0123';
    const notifyPayload = {
      out_trade_no: bkPay.outTradeNo,
      transaction_id: 'mock_tx_notify_1',
      trade_state: 'SUCCESS',
      amount: { total: Math.round(bkPay.price * 100) },
    };
    // 微信回调 resource 格式：nonce 字符串即加密 IV；密文 = AES-GCM(密文 + tag 末尾追加)
    const NOTIFY_NONCE = 'testnonce123'; // 12 字节 IV
    function encryptResource(obj) {
      const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(apiV3Key, 'utf8'), Buffer.from(NOTIFY_NONCE, 'utf8'));
      cipher.setAAD(Buffer.from('transaction', 'utf8')); // 与微信回调 associated_data 一致
      const ct = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return Buffer.concat([ct, tag]).toString('base64');
    }
    const wxHeaders = {
      'Wechatpay-Timestamp': String(Math.floor(Date.now() / 1000)),
      'Wechatpay-Nonce': 'testnonce',
      'Wechatpay-Signature': 'MOCK',
      'Wechatpay-Serial': 'MOCK_SERIAL',
    };
    const notifyBody = JSON.stringify({
      event_type: 'TRANSACTION.SUCCESS',
      resource: { ciphertext: encryptResource(notifyPayload), nonce: NOTIFY_NONCE, associated_data: 'transaction' },
    });
    r = await new Promise((resolve) => {
      const req = require('http').request(BASE + '/api/pay/notify', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(notifyBody) }, wxHeaders) }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      });
      req.on('error', (e) => resolve({ status: 0, raw: String(e) }));
      req.write(notifyBody);
      req.end();
    });
    check('支付回调验签通过并受理（200 SUCCESS）', r.status === 200 && r.raw.indexOf('SUCCESS') >= 0);
    let paidRow = (await q('SELECT pay_status, transaction_id FROM bookings WHERE id = ?', [bkPay.id]))[0];
    check('回调后订单状态 paid', paidRow && paidRow.pay_status === 'paid');
    const eventCount1 = (await q("SELECT COUNT(*) AS n FROM payment_events WHERE event_type = 'NOTIFY_SUCCESS' AND transaction_id = 'mock_tx_notify_1'"))[0].n;
    check('支付流水记录 1 条', Number(eventCount1) === 1);

    // 重放同一回调 → 幂等
    r = await new Promise((resolve) => {
      const req = require('http').request(BASE + '/api/pay/notify', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(notifyBody) }, wxHeaders) }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      });
      req.write(notifyBody);
      req.end();
    });
    check('重放同一支付回调 → 仍返回 200 SUCCESS（幂等）', r.status === 200);
    const eventCount2 = (await q("SELECT COUNT(*) AS n FROM payment_events WHERE event_type = 'NOTIFY_SUCCESS' AND transaction_id = 'mock_tx_notify_1'"))[0].n;
    check('重放后流水仍为 1 条（唯一键生效）', Number(eventCount2) === 1, '实际 ' + eventCount2);

    // 金额篡改回调
    const badBody = JSON.stringify({
      event_type: 'TRANSACTION.SUCCESS',
      resource: { ciphertext: encryptResource(Object.assign({}, notifyPayload, { transaction_id: 'mock_tx_bad', amount: { total: 1 } })), nonce: NOTIFY_NONCE, associated_data: 'transaction' },
    });
    r = await new Promise((resolve) => {
      const req = require('http').request(BASE + '/api/pay/notify', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(badBody) }, wxHeaders) }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      });
      req.write(badBody);
      req.end();
    });
    check('金额篡改回调 → 5xx 拒绝', r.status >= 500);

    // 已支付订单取消 → mock 退款成功 → 状态一致
    r = await POST('/api/bookings/' + bkPay.id + '/cancel', {}, auth(userA.token));
    if (!(r.json && r.json.data && r.json.data.refunded === true)) console.log('  [DEBUG cancel paid]', JSON.stringify(r.json && r.json.error));
    check('已支付订单取消 → 原路退款成功', r.json && r.json.data && r.json.data.refunded === true);
    const afterCancel = (await q('SELECT canceled, refunded, dup_key FROM bookings WHERE id = ?', [bkPay.id]))[0];
    check('取消后 canceled/refunded 标记正确、dup_key 释放', afterCancel && Number(afterCancel.canceled) === 1 && Number(afterCancel.refunded) === 1 && afterCancel.dup_key === null);

    // ---------- 9. 数据库一致性 ----------
    section('9. 数据库一致性');
    const mismatch = await q(
      `SELECT s.id, s.booked, (SELECT COUNT(*) FROM bookings bk WHERE bk.slot_id = s.id AND bk.canceled = 0) AS real_booked
       FROM slots s HAVING booked <> real_booked`
    );
    check('所有时段 booked = 未取消订单数', mismatch.length === 0, JSON.stringify(mismatch));
    const pkgMismatch = await q(
      `SELECT p.id, p.sold, (SELECT COUNT(*) FROM bookings bk WHERE bk.package_id = p.id AND bk.canceled = 0) AS real_sold
       FROM packages p HAVING sold <> real_sold`
    );
    check('所有套餐 sold = 未取消订单数', pkgMismatch.length === 0, JSON.stringify(pkgMismatch));
    const dupNull = await q('SELECT COUNT(*) AS n FROM bookings WHERE canceled = 1 AND dup_key IS NOT NULL');
    check('已取消订单 dup_key 全部释放', Number(dupNull[0].n) === 0);
    const plainId = await q("SELECT COUNT(*) AS n FROM bookings WHERE id_number REGEXP '^[0-9]{17}[0-9X]$'");
    check('库中不存在明文身份证', Number(plainId[0].n) === 0);
    const orphan = await q(
      `SELECT bk.id FROM bookings bk LEFT JOIN slots s ON s.id = bk.slot_id
       WHERE bk.canceled = 0 AND s.id IS NULL`
    );
    check('无指向已删除时段的有效订单', orphan.length === 0);

    // ---------- 10. 异常请求 ----------
    section('10. 异常请求');
    r = await new Promise((resolve) => {
      const req = require('http').request(BASE + '/api/bookings', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(raw); } catch (e) { return null; } })() }));
      });
      req.write('{"name": broken json');
      req.end();
    });
    check('非法 JSON → INVALID_JSON', r.json && r.json.error && r.json.error.code === 'INVALID_JSON');
    r = await GET('/api/not-exist');
    check('未知路由 → NOT_FOUND', r.json && r.json.error && r.json.error.code === 'NOT_FOUND');
    r = await POST('/api/bookings', { name: '王五', idNumber: '110101199003077758', slotId: 'no_such_slot', packageId: pkgNormal }, auth(userA.token));
    check('不存在的时段 → NOT_FOUND', r.json && r.json.error && r.json.error.code === 'NOT_FOUND');
    r = await POST('/api/bookings', { name: "'; DROP TABLE bookings;--", idNumber: "1' OR '1'='1", slotId: slotFull.id, packageId: pkgNormal }, auth(userA.token));
    check('注入式姓名被校验拒绝 → INVALID_NAME', r.json && r.json.error && r.json.error.code === 'INVALID_NAME');
    const tables = (await q("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'bookings'", [TEST_DB]))[0].n;
    check('注入未影响数据库（bookings 表仍在）', Number(tables) === 1);
    r = await GET('/api/banners/%2e%2e/%2e%2e/server/config.json');
    check('目录穿越 → 404/403', r.status === 404 || r.status === 403);

    // ---------- 11. 管理端搜索与订单列表 ----------
    section('11. 管理端搜索与脱敏');
    r = await GET('/api/admin/bookings/search?keyword=' + encodeURIComponent('110101199003077758'), admin(adminToken));
    check('管理端按身份证精确查单（哈希匹配）', !!(r.json && r.json.data && r.json.data.length >= 1));
    r = await GET('/api/admin/bookings/search?keyword=110101', admin(adminToken));
    check('身份证部分前缀不再支持（加密检索语义）', !!(r.json && r.json.data && r.json.data.length === 0));
    r = await GET('/api/admin/bookings/search?keyword=' + encodeURIComponent('张三'), admin(adminToken));
    check('管理端按姓名模糊查单', !!(r.json && r.json.data && r.json.data.length >= 1));
    const allBookings = (await GET('/api/bookings', admin(adminToken))).json.data;
    const leaked = allBookings.filter((b) => /110101199003077758|^\d{17}[\dX]$/i.test(b.idNumber || ''));
    check('订单接口输出全部为脱敏身份证', leaked.length === 0);
  } finally {
    server.kill();
    await db.end().catch(() => {});
  }

  // ---------- 结果汇总 ----------
  console.log('\n==========================================');
  console.log('测试结果：通过 ' + passed + ' / 失败 ' + failed);
  if (failures.length) {
    console.log('\n失败用例：');
    failures.forEach((f) => console.log('  ✗ ' + f.name + (f.detail ? ' — ' + f.detail : '')));
    process.exitCode = 1;
  } else {
    console.log('全部通过 ✓');
  }
}

main().catch((e) => {
  console.error('[FATAL] ' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
