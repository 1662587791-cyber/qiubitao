// 全接口增删改查回归测试（Node 原生 fetch，无需额外依赖）
// 用法：cd server && node scripts/test-api.js
// 可用 TEST_BASE=http://47.96.123.151:3000 测试远端。
// 任一步失败立即停止并以退出码 1 结束，便于部署脚本据此回滚。
const BASE = (process.env.TEST_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');

let passed = 0;
const summary = [];
// 默认使用部署初始账号；如已自行改过密码，可用环境变量覆盖。
const ADMIN_INITIAL = {
  account: process.env.TEST_ADMIN_ACCOUNT || 'admin',
  password: process.env.TEST_ADMIN_PASSWORD || '888888',
};
let ADMIN = Object.assign({}, ADMIN_INITIAL);
let ADMIN_TOKEN = '';

async function api(method, path, body, token) {
  const authToken = token === undefined ? ADMIN_TOKEN : token;
  const opt = { method, headers: { 'Content-Type': 'application/json' } };
  if (authToken) opt.headers['X-Admin-Token'] = authToken;
  if (body !== undefined) opt.body = JSON.stringify(body);
  const resp = await fetch(BASE + path, opt);
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ' ' + path);
  const json = await resp.json();
  if (json.error) {
    const e = new Error(json.error.code + ': ' + json.error.message);
    e.code = json.error.code;
    throw e;
  }
  return json.data;
}

async function expectError(code, method, path, body, token) {
  try {
    await api(method, path, body, token);
  } catch (e) {
    if (e.code === code) return;
    throw new Error('期望错误码 ' + code + '，实际为 ' + e.code);
  }
  throw new Error('期望接口失败但实际成功: ' + method + ' ' + path);
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function step(name, fn) {
  try {
    const detail = await fn();
    passed += 1;
    summary.push('  [PASS] ' + name + (detail ? ' → ' + detail : ''));
    console.log('[PASS] ' + name + (detail ? ' → ' + detail : ''));
  } catch (e) {
    summary.push('  [FAIL] ' + name + ' → ' + e.message);
    console.error('[FAIL] ' + name + ' → ' + e.message);
    throw e;
  }
}

function dateAfter(days) {
  const d = new Date(Date.now() + days * 86400000);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function qrChecksum(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return (h % 9000) + 1000;
}

async function main() {
  const tag = Date.now().toString(36);
  let userId, numericUid, bannerId, regionId, slotId, slotId2, date;
  let bookingId, bookingId2, addressId, packageId, packageId2;

  await step('健康检查 ping', async () => {
    const d = await api('GET', '/api/ping');
    assert(d.pong === true, 'pong 不是 true');
    return 'pong=true';
  });

  await step('管理员登录（账号 + 密码）', async () => {
    const d = await api('POST', '/api/admin/login', { account: ADMIN.account, password: ADMIN.password }, null);
    assert(d.unlocked === true && d.token, '未返回登录令牌');
    ADMIN_TOKEN = d.token;
    return 'account=' + d.account;
  });
  await step('管理员登录（错误密码被拒绝）', async () => {
    await expectError('WRONG_PASSWORD', 'POST', '/api/admin/login', { account: ADMIN.account, password: 'wrong-password' }, null);
  });
  await step('管理员登录（错误账号被拒绝）', async () => {
    await expectError('WRONG_PASSWORD', 'POST', '/api/admin/login', { account: 'no_such_admin', password: ADMIN.password }, null);
  });
  await step('管理端接口未登录被拦截', async () => {
    await expectError('UNAUTHORIZED', 'GET', '/api/admin/users', undefined, null);
  });

  await step('创建用户（8 位数字 UID）', async () => {
    const d = await api('POST', '/api/user', { nickname: '测试用户_' + tag });
    assert(/^\d{8}$/.test(String(d.uid)), 'UID 不是 8 位数字：' + d.uid);
    userId = d.uid;
    numericUid = d.uid;
    return numericUid;
  });
  await step('查询用户', async () => {
    const d = await api('GET', '/api/user?uid=' + encodeURIComponent(userId));
    assert(d.nickname === '测试用户_' + tag, '昵称不一致');
    assert(Number(d.uid) === Number(numericUid), '查询返回的 UID 不一致');
  });
  await step('更新用户', async () => {
    const d = await api('POST', '/api/user', { uid: userId, nickname: '测试用户已更新_' + tag });
    assert(d.nickname.indexOf('已更新') >= 0, '更新未生效');
  });
  await step('管理员用户列表', async () => {
    const d = await api('GET', '/api/admin/users');
    assert(Array.isArray(d) && d.some((u) => Number(u.uid) === Number(numericUid)), '列表中没有新用户');
  });
  await step('按 8 位数字 UID 搜索用户', async () => {
    const d = await api('GET', '/api/admin/users?keyword=' + encodeURIComponent(numericUid) + '&limit=10');
    assert(Array.isArray(d) && d.some((u) => Number(u.uid) === Number(numericUid)), '完整 UID 搜索未找到用户');
    const partial = await api('GET', '/api/admin/users?keyword=' + encodeURIComponent(String(numericUid).slice(0, 6)));
    assert(Array.isArray(partial) && partial.some((u) => String(u.uid).startsWith(String(numericUid).slice(0, 6))), 'UID 前缀搜索未找到用户');
    return '完整 UID 与前缀搜索均命中';
  });
  await step('设置管理员（按 UID 赋权）', async () => {
    const d = await api('POST', '/api/admin/users/set-admin', { uid: numericUid, isAdmin: true });
    assert(d.isAdmin === true, 'isAdmin 未置 true');
    const u = await api('GET', '/api/user?uid=' + encodeURIComponent(userId));
    assert(u.isAdmin === true, '用户查询未反映管理员标识');
  });
  await step('取消管理员（按 UID 取消）', async () => {
    const d = await api('POST', '/api/admin/users/set-admin', { uid: numericUid, isAdmin: false });
    assert(d.isAdmin === false, 'isAdmin 未置 false');
  });

  await step('创建活动', async () => {
    const d = await api('POST', '/api/banners', { title: '测试活动_' + tag, image: '' });
    assert(d.id, '未返回活动 id');
    bannerId = d.id;
    return bannerId;
  });
  await step('活动列表（含新建）', async () => {
    const d = await api('GET', '/api/banners/all');
    assert(Array.isArray(d) && d.some((b) => b.id === bannerId), '列表中未找到活动');
  });
  await step('更新活动', async () => {
    const d = await api('PUT', '/api/banners/' + bannerId, { title: '测试活动改_' + tag, active: true });
    assert(d.title.indexOf('改') >= 0, '标题未更新');
  });
  await step('新增地区', async () => {
    const d = await api('POST', '/api/banners/' + bannerId + '/regions', { name: '测试地区' });
    assert(d.id, '未返回地区 id');
    regionId = d.id;
    return regionId;
  });
  date = dateAfter(3);
  await step('新增套餐', async () => {
    const d = await api('POST', '/api/banners/' + bannerId + '/packages', {
      regionId, name: '测试标准套餐_' + tag, price: 68, quantity: 3,
    });
    assert(d.id && d.price === 68 && d.quantity === 3 && d.regionId === regionId, '套餐创建字段异常');
    packageId = d.id;
    const d2 = await api('POST', '/api/banners/' + bannerId + '/packages', {
      regionId, name: '测试高级套餐_' + tag, price: 128, quantity: 2,
    });
    packageId2 = d2.id;
    return packageId;
  });
  await step('查询套餐列表（全量 / 按地区）', async () => {
    const d = await api('GET', '/api/banners/' + bannerId + '/packages');
    assert(d.length === 2, '期望 2 个套餐，实际 ' + d.length);
    const byRegion = await api('GET', '/api/banners/' + bannerId + '/packages?regionId=' + encodeURIComponent(regionId));
    assert(byRegion.length === 2 && byRegion.every((p) => p.regionId === regionId), '按地区查询套餐结果异常');
    const other = await api('GET', '/api/banners/' + bannerId + '/packages?regionId=not_exist_region');
    assert(other.length === 0, '其他地区不应看到该套餐');
  });
  await step('批量新增时段', async () => {
    const d = await api('POST', '/api/banners/' + bannerId + '/slots', {
      regionId,
      date,
      timeLabels: ['10:00-11:00', '14:00-15:00', '19:00-20:00'],
      capacity: 5,
      price: 68,
    });
    assert(d.created === 3, '期望创建 3 个时段，实际 ' + d.created);
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    slotId = b.slots.find((s) => s.timeLabel === '10:00-11:00').id;
    slotId2 = b.slots.find((s) => s.timeLabel === '14:00-15:00').id;
  });
  await step('重复新增时段被去重', async () => {
    const d = await api('POST', '/api/banners/' + bannerId + '/slots', {
      regionId, date, timeLabels: ['10:00-11:00'], capacity: 5, price: 68,
    });
    assert(d.created === 0, '重复时段未去重');
  });
  await step('查询活动日期', async () => {
    const d = await api('GET', '/api/banners/' + bannerId + '/dates?regionId=' + encodeURIComponent(regionId));
    assert(d.includes(date), '日期未返回');
  });
  await step('按地区+日期查询时段', async () => {
    const d = await api('GET', '/api/banners/' + bannerId + '/slots-by-date?regionId=' + encodeURIComponent(regionId) + '&date=' + date);
    assert(d.length === 3, '期望 3 个时段，实际 ' + d.length);
  });

  await step('创建预约（价格取套餐）', async () => {
    const d = await api('POST', '/api/bookings', {
      uid: userId, name: '张三丰', idNumber: 'TESTID_' + tag, slotId, packageId,
    });
    assert(d.id && d.qrPayload, '预约或核销码缺失');
    assert(d.price === 68 && d.packageId === packageId, '价格/套餐快照不正确：' + d.price + '/' + d.packageId);
    bookingId = d.id;
    return bookingId;
  });
  await step('未选套餐的预约被拒绝', async () => {
    await expectError('PACKAGE_NOT_FOUND', 'POST', '/api/bookings', {
      uid: userId, name: '赵六', idNumber: 'TESTIDX_' + tag, slotId,
    });
  });
  await step('同身份同地点同重复预约被拒绝', async () => {
    await expectError('DUPLICATED', 'POST', '/api/bookings', {
      uid: userId, name: '张三丰', idNumber: 'TESTID_' + tag, slotId, packageId,
    });
  });
  await step('按用户查询预约', async () => {
    const d = await api('GET', '/api/bookings?uid=' + encodeURIComponent(userId));
    assert(d.some((b) => b.id === bookingId), '未查到预约');
  });
  await step('查询全部预约', async () => {
    const d = await api('GET', '/api/bookings');
    assert(Array.isArray(d) && d.some((b) => b.id === bookingId), '全部预约中未找到');
  });
  await step('核销预约', async () => {
    const d = await api('POST', '/api/bookings/' + bookingId + '/checkin', {});
    assert(d.status === 'checked', '状态未变为 checked');
  });
  await step('重复核销被拒绝', async () => {
    await expectError('ALREADY_CHECKED', 'POST', '/api/bookings/' + bookingId + '/checkin', {});
  });
  await step('二维码核销', async () => {
    const d = await api('POST', '/api/bookings', {
      uid: userId, name: '李四光', idNumber: 'TESTID2_' + tag, slotId: slotId2, packageId: packageId2,
    });
    bookingId2 = d.id;
    const code = 'FEB|' + bookingId2 + '|' + qrChecksum(bookingId2);
    const r = await api('POST', '/api/bookings/checkin-code', { code });
    assert(r.status === 'checked', '二维码核销失败');
  });
  await step('取消预约（未来时段）', async () => {
    // 第三个时段 19:00-20:00，距现在 3 天，满足提前 24 小时取消
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    const s3 = b.slots.find((s) => s.timeLabel === '19:00-20:00');
    const d = await api('POST', '/api/bookings', {
      uid: userId, name: '王五木', idNumber: 'TESTID3_' + tag, slotId: s3.id, packageId,
    });
    const r = await api('POST', '/api/bookings/' + d.id + '/cancel', { uid: userId });
    assert(r.canceled === true && r.displayStatus === 'canceled', '取消未生效');
  });
  await step('套餐库存按活动总量独立扣减', async () => {
    // 标准套餐 quantity=3：已约 1（张三丰）+ 取消后释放 1（王五木）= sold 1，剩 2
    const pkgs = await api('GET', '/api/banners/' + bannerId + '/packages');
    const std = pkgs.find((p) => p.id === packageId);
    const high = pkgs.find((p) => p.id === packageId2);
    assert(std.sold === 1, '标准套餐已售应为 1，实际 ' + std.sold);
    assert(high.sold === 1, '高级套餐已售应为 1（独立库存），实际 ' + high.sold);
  });
  await step('套餐售罄后拒绝预约', async () => {
    // 高级套餐 quantity=2，已售 1，再约满 1 后第三个应被拒绝
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    const s = b.slots.find((x) => x.timeLabel === '10:00-11:00');
    await api('POST', '/api/bookings', {
      uid: userId, name: '孙七', idNumber: 'TESTID4_' + tag, slotId: s.id, packageId: packageId2,
    });
    // 换一个身份与时段，避免 DUPLICATED 先命中
    const s2 = b.slots.find((x) => x.timeLabel === '14:00-15:00');
    await expectError('PACKAGE_SOLD_OUT', 'POST', '/api/bookings', {
      uid: userId, name: '周八', idNumber: 'TESTID5_' + tag, slotId: s2.id, packageId: packageId2,
    });
  });

  await step('新增往期活动', async () => {
    const d = await api('POST', '/api/past-events', { name: '测试往期_' + tag, startDate: '2026-01-01', endDate: '2026-01-02', image: '' });
    assert(d.id, '未返回 id');
    global.__pastId = d.id;
  });
  await step('查询往期活动并删除', async () => {
    const d = await api('GET', '/api/past-events');
    assert(d.some((p) => p.id === global.__pastId), '未查到往期活动');
    await api('DELETE', '/api/past-events/' + global.__pastId);
    const after = await api('GET', '/api/past-events');
    assert(!after.some((p) => p.id === global.__pastId), '删除未生效');
  });

  await step('新增地址', async () => {
    const d = await api('POST', '/api/addresses', { name: '收件人', phone: '13800000000', detail: '测试地址' });
    assert(d.id, '未返回 id');
    addressId = d.id;
  });
  await step('更新地址', async () => {
    const d = await api('POST', '/api/addresses', { id: addressId, name: '收件人改', phone: '13900000000', detail: '测试地址改' });
    assert(d.name === '收件人改', '地址未更新');
  });
  await step('删除地址', async () => {
    await api('DELETE', '/api/addresses/' + addressId);
    const d = await api('GET', '/api/addresses');
    assert(!d.some((a) => a.id === addressId), '删除未生效');
  });

  await step('保存并读取活动须知（按活动隔离）', async () => {
    const notice = { intro: '测试须知_' + tag, questions: [{ id: 'q1', title: '问题', answer: '答案' }] };
    const d = await api('POST', '/api/banners/' + bannerId + '/notice', notice);
    assert(d.intro === notice.intro, '须知未保存');
    const got = await api('GET', '/api/banners/' + bannerId + '/notice');
    assert(got.intro === notice.intro && got.questions.length === 1, '须知读取不一致');
    // 另一个活动的须知应为空，验证按活动隔离
    const all = await api('GET', '/api/banners/all');
    const other = all.find((x) => x.id !== bannerId && x.active);
    if (other) {
      const otherNotice = await api('GET', '/api/banners/' + other.id + '/notice');
      assert(otherNotice.intro !== notice.intro, '须知未按活动隔离');
    }
  });
  await step('更新套餐（名称/价格/数量）', async () => {
    const d = await api('PUT', '/api/banners/' + bannerId + '/packages/' + packageId, {
      name: '测试标准套餐改_' + tag, price: 72, quantity: 5,
    });
    assert(d.name.indexOf('改') >= 0 && d.price === 72 && d.quantity === 5, '套餐更新未生效');
  });
  await step('套餐数量不得小于已售', async () => {
    await expectError('INVALID_PAYLOAD', 'PUT', '/api/banners/' + bannerId + '/packages/' + packageId, {
      quantity: 0,
    });
  });

  await step('删除单个时段', async () => {
    await api('DELETE', '/api/banners/' + bannerId + '/slots/' + slotId);
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    assert(!b.slots.some((s) => s.id === slotId), '时段删除未生效');
  });
  await step('清空活动时段', async () => {
    await api('DELETE', '/api/banners/' + bannerId + '/slots');
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    assert(b.slots.length === 0, '清空未生效');
  });
  await step('删除地区', async () => {
    await api('DELETE', '/api/banners/' + bannerId + '/regions/' + regionId);
    const all = await api('GET', '/api/banners/all');
    const b = all.find((x) => x.id === bannerId);
    assert(!b.regions.some((r) => r.id === regionId), '地区删除未生效');
  });
  await step('删除活动', async () => {
    await api('DELETE', '/api/banners/' + bannerId);
    const all = await api('GET', '/api/banners/all');
    assert(!all.some((b) => b.id === bannerId), '活动删除未生效');
  });
  await step('修改管理员账号密码、旧令牌失效并还原', async () => {
    const oldToken = ADMIN_TOKEN;
    const tempAccount = 'tmp_' + tag;
    const tempPassword = 'Tmp_' + tag;
    let changed = false;
    try {
      const r = await api('POST', '/api/admin/credentials/change', {
        newAccount: tempAccount,
        newPassword: tempPassword,
        confirmPassword: tempPassword,
      });
      assert(r.token && r.account === tempAccount, '修改后未返回新令牌');
      ADMIN_TOKEN = r.token;
      ADMIN.account = tempAccount;
      ADMIN.password = tempPassword;
      changed = true;
      await expectError('UNAUTHORIZED', 'GET', '/api/admin/users', undefined, oldToken);
      return '新令牌可用，旧令牌已失效';
    } finally {
      // 无论断言是否通过，都把测试账号密码还原，避免影响后续使用。
      if (changed) {
        const r = await api('POST', '/api/admin/credentials/change', {
          newAccount: ADMIN_INITIAL.account,
          newPassword: ADMIN_INITIAL.password,
          confirmPassword: ADMIN_INITIAL.password,
        });
        ADMIN_TOKEN = r.token;
        ADMIN = Object.assign({}, ADMIN_INITIAL);
        const login = await api('POST', '/api/admin/login', { account: ADMIN.account, password: ADMIN.password }, null);
        ADMIN_TOKEN = login.token;
      }
    }
  });

  await step('最终健康检查', async () => {
    const d = await api('GET', '/api/ping');
    assert(d.pong === true, 'pong 不是 true');
  });
}

main()
  .then(() => {
    console.log('\n全部通过：' + passed + ' 项接口测试通过。');
  })
  .catch((e) => {
    console.error('\n测试中止：' + e.message);
    console.error('\n已执行结果:\n' + summary.join('\n'));
    process.exitCode = 1;
  });
