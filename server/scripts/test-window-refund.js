// 预约开放窗口 + 退款规则回归测试（内存桩 DB，不连接、不修改真实 MySQL）
// 用法：cd server && node scripts/test-window-refund.js
const path = require('path');

let state = null;
let codeSeq = 100000000;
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
const crypto = require('crypto');
const wxpay = require('../lib/wechatpay');
// 测试用支付配置：仅让 enabled() 通过，本测试不发起真实下单/退款请求
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
wxpay._injectTestConfig({
  mchid: '1900000001', appid: 'wxtestappid', serial_no: 'MCH_SERIAL',
  api_v3_key: '0123456789abcdef0123456789abcdef',
  private_key_path: 'test', notify_url: 'https://example.com/api/pay/notify',
}, privateKey);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
function localInput(offsetDays, hour, minute) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(hour) + ':' + p(minute);
}
function dateAfter(days) {
  const d = new Date(Date.now() + days * 86400000);
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// 当前时刻所在的 1 小时时段（用于核销窗口测试）
function nowSlot() {
  const now = new Date();
  const p = (n) => (n < 10 ? '0' + n : '' + n);
  const fmt = (min) => p(Math.floor(min / 60) % 24) + ':' + p(min % 60);
  const start = now.getHours() * 60 + now.getMinutes();
  return { date: dateAfter(0), timeLabel: fmt(start) + '-' + fmt(start + 60) };
}
function pushRawBooking(id, uid, name, idSuffix, code, date, timeLabel) {
  state.bookings.push({
    id, uid, name, idNumber: '31010119900101' + idSuffix,
    activityId: state.banners[0].id, activityTitle: '回归测试活动', regionId: state.banners[0].regions[0].id,
    regionName: '测试地点', slotId: state.banners[0].slots[0].id, packageId: state.banners[0].packages[0].id,
    packageName: '单人票', checkinCode: code, date, timeLabel, price: 68, status: 'booked',
    qrPayload: code, refunded: false, refundAmount: 0, createdAt: Date.now(),
  });
}

async function run() {
  state = {
    meta: { seededAt: Date.now(), adminAccount: 'admin', adminPassword: 'scrypt$test' },
    users: [], banners: [], bookings: [], pastEvents: [], addresses: [],
  };
  await store.init();

  let r = await store.addBanner({ title: '回归测试活动' });
  assert(!r.error && r.data.startAt === 0 && r.data.endAt === 0, '新活动应默认不限制预约窗口');
  const bannerId = r.data.id;

  r = await store.updateBanner(bannerId, { startAt: localInput(1, 8, 0), endAt: localInput(9, 22, 0) });
  assert(!r.error && r.data.startAt > 0 && r.data.endAt > r.data.startAt, '开放时间应保存为毫秒时间戳');
  const all = await store.getAllBanners();
  const decorated = all.data.find((b) => b.id === bannerId);
  assert(decorated.bookingWindowState === 'upcoming' && !decorated.bookingOpen, '未到开放时间应标记 upcoming');
  assert(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(decorated.startAtText) &&
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(decorated.endAtText), '应返回可读的时间文本');

  r = await store.updateBanner(bannerId, { startAt: localInput(9, 8, 0), endAt: localInput(8, 22, 0) });
  assert(r.error && r.error.code === 'INVALID_BOOKING_WINDOW', '结束时间早于开启时间应报错');

  await store.addActivityRegion(bannerId, '测试地点');
  const regions = (await store.getActivityRegions(bannerId)).data;
  const regionId = regions[0].id;
  const slotRes = await store.addSlotBatch(bannerId, {
    regionId, date: dateAfter(3), timeLabels: ['10:00-11:00'], capacity: 5, price: 68,
  });
  assert(!slotRes.error, '添加时段应成功');
  const slots = (await store.getActivitySlots(bannerId)).data;
  const slotId = slots[0].id;
  r = await store.addPackage(bannerId, { regionId, name: '单人票', price: 68, quantity: 10 });
  assert(!r.error, '添加套餐应成功');
  const pkgId = r.data.id;

  // 窗口外禁止预约
  r = await store.createBooking({ uid: 10000001, name: '张三', idNumber: '310101199001011234', slotId, packageId: pkgId });
  assert(r.error && r.error.code === 'BOOKING_NOT_STARTED', '未开放时应拒绝预约');
  await store.updateBanner(bannerId, { startAt: localInput(-2, 8, 0), endAt: localInput(-1, 22, 0) });
  r = await store.createBooking({ uid: 10000001, name: '张三', idNumber: '310101199001011234', slotId, packageId: pkgId });
  assert(r.error && r.error.code === 'BOOKING_CLOSED', '已结束时限应拒绝预约');

  // 窗口内可预约
  await store.updateBanner(bannerId, { startAt: localInput(-1, 8, 0), endAt: localInput(9, 22, 0) });
  r = await store.createBooking({ uid: 10000001, name: '张三', idNumber: '310101199001011234', slotId, packageId: pkgId });
  assert(!r.error && r.data.status === 'booked', '开放窗口内应可预约');
  const bookingId = r.data.id;

  // 新订单统一待支付：可随时取消，且不产生退款
  r = await store.cancelBooking(bookingId, 10000001);
  assert(!r.error && r.data.canceled && !r.data.refunded, '未支付订单可随时取消且不自动退款');

  // 已支付订单不足 24 小时：禁止取消
  const soonSlotId = 'soon-slot';
  state.banners[0].slots.push({ id: soonSlotId, regionId, date: dateAfter(1), timeLabel: '10:00-11:00', capacity: 5, booked: 1, price: 68 });
  state.bookings.push({
    id: 'bk-soon', uid: 10000001, name: '李四', idNumber: '310101199001011235',
    activityId: bannerId, activityTitle: '回归测试活动', regionId, regionName: '测试地点',
    slotId: soonSlotId, packageId: pkgId, packageName: '单人票', checkinCode: '100000099',
    date: dateAfter(1), timeLabel: '10:00-11:00', price: 68, status: 'booked', payStatus: 'paid',
    qrPayload: '100000099', refunded: false, refundAmount: 0, createdAt: Date.now(),
  });
  r = await store.cancelBooking('bk-soon', 10000001);
  assert(r.error && r.error.code === 'TOO_LATE', '已支付且不足 24 小时应禁止取消');

  // 超时未核销：直接作废（canceled）并归入「已取消」分栏，不显示在「已预约」，不自动退款
  state.bookings.push({
    id: 'bk-expired', uid: 10000002, name: '王五', idNumber: '310101199001011236',
    activityId: bannerId, activityTitle: '回归测试活动', regionId, regionName: '测试地点',
    slotId, packageId: pkgId, packageName: '单人票', checkinCode: '100000098',
    date: dateAfter(-2), timeLabel: '10:00-11:00', price: 68, status: 'booked',
    qrPayload: '100000098', refunded: false, refundAmount: 0, createdAt: Date.now(),
  });
  const userBookings = (await store.getBookingsByUser(10000002)).data;
  const voided = userBookings.find((b) => b.id === 'bk-expired');
  assert(voided && voided.canceled && voided.displayStatus === 'canceled' && !voided.refunded && voided.qrPayload === '',
    '超时未核销订单应直接作废并归入已取消分栏，且不自动退款');
  const adminBookings = (await store.getAllBookings()).data;
  assert(!adminBookings.some((b) => b.refundBy === 'auto'), '不应再产生自动退款订单');

  r = await store.adminRefundBooking('bk-expired');
  assert(!r.error && r.data.refunded && r.data.refundBy === 'admin' && r.data.qrPayload === '',
    '管理员应能手动退款并作废凭证');
  r = await store.checkInBooking('bk-expired');
  assert(r.error && r.error.code === 'CANCELED', '已作废订单不可核销');

  // 核销严格限定在订单自身的预约时间段内：提前、超时均拒绝
  r = await store.checkInBooking('bk-soon');
  assert(r.error && r.error.code === 'CHECKIN_TOO_EARLY', '提前核销应拒绝');
  pushRawBooking('bk-late', 10000003, '赵六', '1237', '100000097', dateAfter(-2), '10:00-11:00');
  r = await store.checkInBooking('bk-late');
  assert(r.error && r.error.code === 'CHECKIN_EXPIRED', '超时核销应拒绝');
  const current = nowSlot();
  pushRawBooking('bk-now', 10000004, '孙七', '1238', '100000096', current.date, current.timeLabel);
  r = await store.checkInBooking('bk-now');
  assert(!r.error && r.data.status === 'checked', '预约时段内核销应通过');
  // 全角连接符的历史时段（如 17:00–18:30）也应可解析、可核销
  pushRawBooking('bk-dash', 10000005, '周八', '1239', '100000095', dateAfter(-2), '10:00–11:00');
  r = await store.checkInBooking('bk-dash');
  assert(r.error && r.error.code === 'CHECKIN_EXPIRED', '全角连接符时段应可识别并按超时拒绝');
  r = await store.addSlotBatch(state.banners[0].id, {
    regionId: state.banners[0].regions[0].id, date: dateAfter(3), timeLabels: ['9:00～10:00'], capacity: 5, price: 68,
  });
  assert(!r.error, '全角连接符的新时段应归一保存');
  const savedSlot = (await store.getActivitySlots(state.banners[0].id)).data.find((s) => s.date === dateAfter(3) && s.timeLabel === '09:00-10:00');
  assert(savedSlot, '新时段应保存为标准 HH:MM-HH:MM 格式');
  const phases = (await store.getAllBookings()).data;
  assert(phases.find((b) => b.id === 'bk-now').checkInPhase === 'open' &&
    phases.find((b) => b.id === 'bk-soon').checkInPhase === 'upcoming' &&
    phases.find((b) => b.id === 'bk-late').checkInPhase === 'expired',
    '订单应返回核销窗口状态供管理端展示');

  // 订单中心详情：按商户订单号查询，返回脱敏字段（不含身份证 / 核销码 / 二维码）
  const tradeNo = state.bookings.find((b) => b.id === bookingId).outTradeNo;
  assert(tradeNo, '预约应生成商户订单号');
  const detail = await store.getBookingByOutTradeNo(tradeNo);
  assert(!detail.error && detail.data.outTradeNo === tradeNo && detail.data.nameMasked.indexOf('张') === 0,
    '应按商户订单号返回脱敏订单详情');
  assert(!('idNumber' in detail.data) && !('qrPayload' in detail.data) && !('checkinCode' in detail.data),
    '订单详情不应返回身份证 / 核销码 / 二维码');
  assert((await store.getBookingByOutTradeNo('NOT-EXIST')).error, '不存在的订单号应返回错误');

  console.log('[PASS] 开放窗口 / 未支付随时取消 / 已支付 24 小时限制 / 超时未核销作废 / 管理员手动退款 / 核销时段校验 / 订单中心脱敏详情 全部通过');
}

run().catch((e) => { console.error('[FAIL] ' + e.message); process.exit(1); });
