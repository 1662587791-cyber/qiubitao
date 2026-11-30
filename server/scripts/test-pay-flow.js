// 微信支付流程回归测试（内存桩 DB + 模拟微信 API，不连 MySQL、不发起真实支付）
// 用法：cd server && node scripts/test-pay-flow.js
const path = require('path');
const crypto = require('crypto');

let state = null;
let codeSeq = 200000000;
const mockDb = {
  enabled: true,
  init: async () => true,
  close: async () => {},
  hasBusinessData: async () => false,
  allocateCheckinCode: async () => String(codeSeq++),
  loadState: async () => JSON.parse(JSON.stringify(state)),
  saveState: async (next) => { state = JSON.parse(JSON.stringify(next)); },
};
const dbPath = require.resolve('../lib/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
const store = require('../lib/store');
const wxpay = require('../lib/wechatpay');

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

// 测试用 RSA 密钥对 + 测试支付配置（不读取任何真实密钥）
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_CFG = {
  mchid: '1900000001',
  appid: 'wxtestappid',
  serial_no: 'MCH_SERIAL',
  api_v3_key: '0123456789abcdef0123456789abcdef',
  private_key_path: 'test',
  notify_url: 'https://example.com/api/pay/notify',
};

// 模拟微信侧：订单状态表 + 请求记录
let prepaySeq = 0;
const wxOrders = {}; // outTradeNo -> { state: 'NOTPAY'|'SUCCESS'|'CLOSED', total }
const wxRefunds = []; // 已受理退款
let wxRefundStatus = 'SUCCESS'; // 模拟微信退款受理状态，便于测试「退款中→已退款」收敛
let lastPrepayBody = null;
wxpay._setApiRequestImpl(async (method, requestPath, bodyObj) => {
  if (method === 'POST' && requestPath === '/v3/pay/transactions/jsapi') {
    lastPrepayBody = bodyObj;
    wxOrders[bodyObj.out_trade_no] = { state: 'NOTPAY', total: bodyObj.amount.total };
    prepaySeq += 1;
    return { data: { prepay_id: 'pp_test_' + prepaySeq }, error: null };
  }
  if (method === 'GET' && requestPath.startsWith('/v3/pay/transactions/out-trade-no/')) {
    const no = decodeURIComponent(requestPath.split('/')[5]);
    const o = wxOrders[no];
    if (!o) return { error: { code: 'WXPAY_ORDER_NOT_EXIST', message: 'ORDER_NOT_EXIST' } };
    return {
      data: {
        trade_state: o.state,
        transaction_id: o.state === 'SUCCESS' ? '4200001tx' + no.slice(-6) : '',
        amount: { total: o.total },
      },
      error: null,
    };
  }
  if (method === 'POST' && requestPath === '/v3/refund/domestic/refunds') {
    wxRefunds.push(bodyObj);
    return { data: { refund_id: 'rf_' + wxRefunds.length, out_refund_no: bodyObj.out_refund_no, status: wxRefundStatus }, error: null };
  }
  if (method === 'GET' && requestPath.startsWith('/v3/refund/domestic/refunds/')) {
    const no = decodeURIComponent(requestPath.split('/')[5]);
    const r = wxRefunds.find((x) => x.out_refund_no === no);
    return { data: { status: r ? wxRefundStatus : 'NOT_FOUND', refund_id: 'rf_q' }, error: null };
  }
  return { error: { code: 'UNMOCKED', message: method + ' ' + requestPath } };
});

function dateAfter(days) {
  const d = new Date(Date.now() + days * 86400000);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

async function run() {
  wxpay._injectTestConfig(TEST_CFG, privateKey);
  assert(wxpay.enabled(), '测试配置注入后支付功能应可用');

  // wechatpay 加解密自检：AES-256-GCM 往返 + 回调验签（用自签证书模拟平台证书）
  const enc = (plain) => {
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(TEST_CFG.api_v3_key), Buffer.from('nonce123', 'utf8'));
    cipher.setAAD(Buffer.from('trade', 'utf8'));
    const c = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return Buffer.concat([c, cipher.getAuthTag()]).toString('base64');
  };
  const round = wxpay.decryptAesGcm(enc('{"hello":"pay"}'), TEST_CFG.api_v3_key, 'nonce123', 'trade');
  assert(round === '{"hello":"pay"}', 'AES-256-GCM 解密往返应一致');
  const body = '{"id":"evt1"}';
  const ts = String(Math.floor(Date.now() / 1000));
  const nonce = 'n_' + Math.random().toString(36).slice(2, 10);
  const sig = crypto.createSign('RSA-SHA256').update(ts + '\n' + nonce + '\n' + body + '\n').sign(privateKey, 'base64');
  const v = await wxpay.verifyNotifySignature(body, {
    'wechatpay-timestamp': ts,
    'wechatpay-nonce': nonce,
    'wechatpay-signature': sig,
    'wechatpay-serial': 'TEST_SERIAL',
  });
  assert(!v.error, '回调验签应通过（测试平台证书）');
  const vBad = await wxpay.verifyNotifySignature(body + 'x', {
    'wechatpay-timestamp': ts, 'wechatpay-nonce': nonce, 'wechatpay-signature': sig, 'wechatpay-serial': 'TEST_SERIAL',
  });
  assert(vBad.error && vBad.error.code === 'BAD_SIGNATURE', '报文被篡改时验签应失败');

  state = {
    meta: { seededAt: Date.now(), adminAccount: 'admin', adminPassword: 'scrypt$test' },
    users: [{ uid: 10000001, openid: 'oTestOpenid', nickname: '测试用户', avatar: '', isAdmin: false, createdAt: Date.now() }],
    banners: [], bookings: [], pastEvents: [], addresses: [],
  };
  await store.init();

  // 所有活动统一付费：后台已移除免费开关，旧 payRequired=false 传参也被忽略
  let r = await store.addBanner({ title: '活动一' });
  const bannerAId = r.data.id;
  assert(r.data.payRequired === true, '所有活动应默认强制付费');
  r = await store.addBanner({ title: '活动二' });
  const payBannerId = r.data.id;
  r = await store.updateBanner(payBannerId, { payRequired: false });
  assert(!r.error && r.data.payRequired === true, '旧支付开关应被忽略，活动仍为付费');

  for (const [bid, name] of [[bannerAId, '地点一'], [payBannerId, '地点二']]) {
    await store.addActivityRegion(bid, name);
    const regions = (await store.getActivityRegions(bid)).data;
    await store.addSlotBatch(bid, { regionId: regions[0].id, date: dateAfter(5), timeLabels: ['10:00-11:00'], capacity: 5, price: 0 });
    await store.addPackage(bid, { regionId: regions[0].id, name: '单人票', price: 68, quantity: 10 });
  }
  const slots = (await store.getActivitySlots(payBannerId)).data;
  const slotId = slots[0].id;
  const pkgs = (await store.getPackages(payBannerId, slots[0].regionId)).data;
  const pkgId = pkgs[0].id;

  // 零价套餐应被拒绝（所有产品都要付费）
  r = await store.addPackage(payBannerId, { regionId: slots[0].regionId, name: '零价票', price: 0, quantity: 1 });
  assert(r.error && r.error.code === 'INVALID_PAYLOAD', '零价套餐应被拒绝');

  // 1) 所有订单统一 unpaid；未支付订单可随时取消，不受 24 小时窗口限制
  r = await store.createBooking({ uid: 10000001, name: '张三', idNumber: '310101199001011234', slotId: slots[0].id, packageId: pkgId });
  assert(!r.error && r.data.payStatus === 'unpaid' && !!r.data.outTradeNo, '所有订单应为待支付');
  const cancelId = r.data.id;
  state.bookings.find((b) => b.id === cancelId).date = dateAfter(0); // 移到当天，距开始不足 24 小时
  r = await store.cancelBooking(cancelId, 10000001);
  assert(!r.error && r.data.canceled && !r.data.refunded, '未支付订单可随时取消且不产生退款');
  assert(wxRefunds.length === 0, '未支付订单取消不应调用微信退款');

  // 2) 付费活动：订单 unpaid，含商户单号与 15 分钟支付截止
  r = await store.createBooking({ uid: 10000001, name: '李四', idNumber: '310101199001011235', slotId, packageId: pkgId });
  assert(!r.error && r.data.payStatus === 'unpaid' && r.data.outTradeNo && r.data.payExpireAt > Date.now(), '付费活动订单应为 unpaid 且带支付截止');
  const bkId = r.data.id;
  const outTradeNo = r.data.outTradeNo;

  // 3) 未支付不可核销
  r = await store.checkInBooking(bkId);
  assert(r.error && r.error.code === 'CHECKIN_UNPAID', '未支付订单应拒绝核销');

  // 4) 发起支付：金额由服务端计算（68 元 → 6800 分），不信任前端
  r = await store.createPayment(bkId, 10000001);
  assert(!r.error && r.data.payment.package === 'prepay_id=pp_test_1', 'JSAPI 下单应返回支付参数');
  assert(lastPrepayBody.amount.total === 6800 && lastPrepayBody.out_trade_no === outTradeNo && lastPrepayBody.payer.openid === 'oTestOpenid',
    '下单金额/商户单号/openid 应来自服务端订单数据');
  assert(r.data.totalFen === 6800, '支付金额应为分');

  // 5) 通知处理：金额篡改应拒绝；正常通知落 paid；重复通知幂等
  const notify = (total) => ({ out_trade_no: outTradeNo, transaction_id: '420000TX1', trade_state: 'SUCCESS', amount: { total, payer: { openid: 'oTestOpenid' } } });
  r = await store.processPayNotification(notify(9999));
  assert(r.handled === false && r.reason === 'AMOUNT_MISMATCH', '金额不一致的通知应拒绝');
  r = await store.processPayNotification(notify(9999));
  assert(r.handled === false && r.reason === 'AMOUNT_MISMATCH', '金额不一致的通知应拒绝');
  let b1 = state.bookings.find((b) => b.id === bkId);
  assert(b1.payStatus === 'unpaid', '金额不一致时订单不应变为已支付');
  r = await store.processPayNotification(notify(6800));
  assert(r.handled === true && !r.duplicate, '正常通知应受理');
  b1 = state.bookings.find((b) => b.id === bkId);
  assert(b1.payStatus === 'paid' && b1.transactionId === '420000TX1' && b1.payAt > 0, '通知成功后订单应为 paid');
  r = await store.processPayNotification(notify(6800));
  assert(r.handled === true && r.duplicate === true, '重复通知应幂等受理');

  // 6) 查单同步：作为通知兜底（重复查询不应改变已支付状态）
  r = await store.getPayStatus(bkId, 10000001);
  assert(!r.error && r.data.payStatus === 'paid', '查单应返回已支付');

  // 7) 用户 24h 前取消已支付订单 → 微信原路退款
  r = await store.cancelBooking(bkId, 10000001);
  assert(!r.error && r.data.refunded && r.data.refundBy === 'user' && wxRefunds.length === 1, '已支付订单取消应发起微信退款');
  assert(wxRefunds[0].amount.refund === 6800 && wxRefunds[0].amount.total === 6800, '退款金额应为全额 6800 分');
  const slotAfter = (await store.getActivitySlots(payBannerId)).data.find((s) => s.id === slotId);
  assert(slotAfter.booked === 0, '取消后应释放时段名额');
  const pkgAfterCancel = state.banners.find((b) => b.id === payBannerId).packages.find((p) => p.id === pkgId);
  assert(pkgAfterCancel.sold === 0, '取消后应同步释放套餐库存 sold');
  r = await store.cancelBooking(bkId, 10000001);
  assert(r.error && r.error.code === 'ALREADY_CANCELED', '已取消订单不可重复取消');

  // 8) 超时未支付：扫描后自动关闭并释放名额（模拟微信侧未支付）
  r = await store.createBooking({ uid: 10000001, name: '王五', idNumber: '310101199001011236', slotId, packageId: pkgId });
  const bk2 = r.data;
  assert(!r.error && r.data.payStatus === 'unpaid', '第二笔订单应为 unpaid');
  state.bookings.find((b) => b.id === bk2.id).payExpireAt = Date.now() - 1000;
  const all = (await store.getAllBookings()).data; // 读取触发超时扫描
  const closed = all.find((b) => b.id === bk2.id);
  assert(closed.canceled && closed.payStatus === 'unpaid' && !closed.refunded, '超时未支付订单应自动关闭且不产生退款');
  const slotAfterClose = (await store.getActivitySlots(payBannerId)).data.find((s) => s.id === slotId);
  assert(slotAfterClose.booked === 0, '关闭后应释放名额');
  const pkgAfterClose = state.banners.find((b) => b.id === payBannerId).packages.find((p) => p.id === pkgId);
  assert(pkgAfterClose.sold === 0, '关闭后应同步释放套餐库存 sold');

  // 9) 迟到通知：订单关闭后微信才通知支付成功 → 标记 paid（保留 canceled），管理员可原路退款
  r = await store.processPayNotification({ out_trade_no: closed.outTradeNo, transaction_id: '420000TX2', trade_state: 'SUCCESS', amount: { total: 6800 } });
  assert(r.handled === true, '关闭订单的迟到支付通知应记录处理');
  const latePaid = state.bookings.find((b) => b.id === bk2.id);
  assert(latePaid.payStatus === 'paid' && latePaid.canceled, '迟到支付应标记 paid（订单仍为已取消）');
  r = await store.adminRefundBooking(bk2.id);
  assert(!r.error && r.data.refunded && wxRefunds.length === 2, '已支付但被关闭的订单应可由管理员原路退款');

  // 10) 未支付订单管理员退款：无资金流，直接作废
  r = await store.createBooking({ uid: 10000001, name: '赵六', idNumber: '310101199001011237', slotId, packageId: pkgId });
  const bk3 = r.data;
  r = await store.adminRefundBooking(bk3.id);
  assert(!r.error && r.data.refunded && wxRefunds.length === 2, '未支付订单退款不应调用微信退款接口');

  // 11) 退款回调丢失兜底：微信受理时返回 PENDING，后续查单变 SUCCESS 后应自动收敛为已退款
  wxRefundStatus = 'PENDING';
  r = await store.createBooking({ uid: 10000001, name: '孙七', idNumber: '310101199001011238', slotId, packageId: pkgId });
  const bk4 = r.data;
  r = await store.processPayNotification({ out_trade_no: bk4.outTradeNo, transaction_id: '420000TX4', trade_state: 'SUCCESS', amount: { total: 6800 } });
  assert(r.handled, '退款兜底测试订单应先支付成功');
  r = await store.adminRefundBooking(bk4.id);
  assert(!r.error && r.data.refundPending && !r.data.refunded, '微信受理退款后应先显示退款中');
  wxRefundStatus = 'SUCCESS';
  const synced = (await store.getAllBookings()).data.find((b) => b.id === bk4.id);
  assert(synced.refunded && !synced.refundPending, '退款回调丢失时应由查单兜底同步为已退款');

  console.log('[PASS] 统一付费/零价拒绝/未支付随时取消/下单金额/通知幂等/金额校验/超时关闭/迟到支付/用户与管理员原路退款/退款状态查单兜底 全部通过');
}

run().catch((e) => { console.error('[FAIL] ' + e.message); process.exit(1); });
