// 用户端数据层（前后端分离版）：通过 HTTP 调用本地后端 server/ 的 REST API，
// 与管理端 H5 共用同一数据库（server/data/db.json）。
// 所有函数返回 Promise<{ data, error }>，不抛异常；页面须用 await / .then 消费。
//
// 手机真机调试：填电脑与手机同一网段的 IP（后端启动时会在控制台打印所有局域网地址）。
// 当前电脑有两块网卡：以太网 192.168.16.102 / WLAN 192.168.112.193；手机连 WiFi，故用 WLAN 地址。
// 末尾带不带 / 都能正常工作（request() 会自动去掉尾部斜杠，避免 //api 双斜杠 404）。
const BASE = 'http://192.168.112.193:3000';
const BASE_PATH = BASE.replace(/\/+$/, '');
const LOCAL_USER_KEY = 'fe_local_user_v1';

function request(method, path, body) {
  return new Promise((resolve) => {
    wx.request({
      url: BASE_PATH + path,
      method,
      data: body || {},
      header: { 'Content-Type': 'application/json' },
      timeout: 8000,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300 && res.data && typeof res.data === 'object') {
          resolve(res.data); // { data, error }
        } else {
          resolve({ data: null, error: { code: 'HTTP_' + res.statusCode, message: '服务异常（' + res.statusCode + '）' } });
        }
      },
      fail: (e) => {
        const detail = e && e.errMsg ? '（' + e.errMsg + '）' : '';
        resolve({
          data: null,
          error: {
            code: 'NETWORK',
            message: '无法连接后端 ' + BASE_PATH + detail + '：请确认手机与电脑在同一 WiFi、后端已启动、防火墙放行 3000 端口；真机预览还需开启调试模式或配置合法域名',
          },
        });
      },
    });
  });
}

// ---------- 北京时间判断（纯函数，客户端置灰用） ----------
// 把当前时刻换算为北京时间（UTC+8）的本地视图，之后 getHours/getDate 等读到的都是北京时间
function beijingNow() {
  return new Date(Date.now() + (8 * 60 + new Date().getTimezoneOffset()) * 60000);
}

function todayStr() {
  const bj = beijingNow();
  const pad = (n) => (n < 10 ? '0' + n : '' + n);
  return bj.getFullYear() + '-' + pad(bj.getMonth() + 1) + '-' + pad(bj.getDate());
}

// 预约时段开始时刻（北京时间 UTC+8 对应的 UTC 毫秒）
function slotStartMs(date, timeLabel) {
  const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  const t = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(timeLabel || '');
  if (!d || !t) return 0;
  return Date.UTC(Number(d[1]), Number(d[2]) - 1, Number(d[3]), Number(t[1]) - 8, Number(t[2]));
}

// 是否可在开始前 24 小时以上取消（置灰用；最终以服务端校验为准）
function canCancelBooking(booking) {
  if (!booking || booking.canceled || booking.status !== 'booked') return false;
  const start = slotStartMs(booking.date, booking.timeLabel);
  if (!start) return true; // 时间格式异常交给服务端判定
  return Date.now() <= start - 24 * 60 * 60 * 1000;
}

// 时段是否已结束：日期早于今天，或当天但结束时间（HH:MM-HH:MM）已过北京时间
function slotEnded(date, timeLabel) {
  const bj = beijingNow();
  const today = todayStr();
  if (date < today) return true;
  if (date > today) return false;
  const m = /^\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*$/.exec(timeLabel || '');
  if (!m) return false; // 非标准格式的时间段不自动判过期
  const endMin = Number(m[3]) * 60 + Number(m[4]);
  const nowMin = bj.getHours() * 60 + bj.getMinutes();
  return nowMin >= endMin;
}

// ---------- 身份证与年龄（纯函数，本地校验） ----------
function parseIdCard(id) {
  const idNum = (id || '').trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(idNum)) return null;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(idNum[i]) * weights[i];
  if (codes[sum % 11] !== idNum[17]) return null;
  const year = Number(idNum.slice(6, 10));
  const month = Number(idNum.slice(10, 12));
  const day = Number(idNum.slice(12, 14));
  const birth = new Date(year, month - 1, day);
  if (birth.getFullYear() !== year || birth.getMonth() !== month - 1 || birth.getDate() !== day) return null;
  return { idNum, year, month, day };
}

function calcAge(birth) {
  const now = new Date();
  let age = now.getFullYear() - birth.year;
  const m = now.getMonth() + 1;
  if (m < birth.month || (m === birth.month && now.getDate() < birth.day)) age -= 1;
  return age;
}

// 姓名必须为至少两位汉字，不接受空格、字母、数字或符号
function isValidChineseName(name) {
  return /^[\u4e00-\u9fa5]{2,}$/.test(String(name || '').trim());
}

// ---------- 本地用户身份 ----------
// userId 固定保存在本机（同一设备同一身份）；昵称/头像通过 /api/user 与服务端同步
function getLocalUser() {
  try {
    const u = wx.getStorageSync(LOCAL_USER_KEY);
    if (u && u.userId) return u;
  } catch (e) {}
  return null;
}

function setLocalUser(user) {
  try {
    wx.setStorageSync(LOCAL_USER_KEY, user);
  } catch (e) {}
  return user;
}

function getUser() {
  return getLocalUser();
}

// 微信登录：wx.login 拿 code → 后端换 openid → 稳定 userId（同一微信号跨设备数据互通）
// 未配置 AppSecret 时后端返回 NO_SECRET，调用方降级为本地账号，保证可用
function wxLogin() {
  return new Promise((resolve) => {
    wx.login({
      success: (loginRes) => {
        const code = loginRes && loginRes.code;
        if (!code) return resolve({ data: null, error: { code: 'NO_CODE', message: '微信登录失败，未获取到 code' } });
        const local = getLocalUser();
        request('POST', '/api/auth/wxlogin', {
          code,
          nickname: local && local.nickname ? local.nickname : undefined,
          avatar: local && local.avatar ? local.avatar : undefined,
          migrateUserId: local && local.userId ? local.userId : undefined,
        }).then((res) => {
          if (res.error) return resolve(res);
          const saved = res.data && res.data.avatar ? Object.assign({}, res.data, { avatar: toAbsUrl(res.data.avatar) }) : res.data;
          setLocalUser(saved);
          return resolve({ data: saved, error: null });
        });
      },
      fail: () => resolve({ data: null, error: { code: 'WX_LOGIN_FAIL', message: '微信登录失败' } }),
    });
  });
}

// 一键登录 / 编辑资料：upsert 到服务端并回写本地
function setUser(user) {
  const local = getLocalUser();
  return request('POST', '/api/user', {
    userId: local ? local.userId : undefined,
    nickname: user && typeof user.nickname === 'string' ? user.nickname : undefined,
    avatar: user && typeof user.avatar === 'string' ? user.avatar : undefined,
  }).then((res) => {
    if (res.error) return res;
    const saved = res.data && res.data.avatar ? Object.assign({}, res.data, { avatar: toAbsUrl(res.data.avatar) }) : res.data;
    setLocalUser(saved);
    return { data: saved, error: null };
  });
}

function logout() {
  try {
    wx.removeStorageSync(LOCAL_USER_KEY);
  } catch (e) {}
  return Promise.resolve({ data: true, error: null });
}

// ---------- 图片地址 ----------
// 服务端托管的图片路径（/uploads/*、/assets/*）→ 绝对 URL，小程序 <image> 才能加载
function toAbsUrl(u) {
  return u && typeof u === 'string' && (u.startsWith('/uploads/') || u.startsWith('/assets/')) ? BASE_PATH + u : u;
}

function decorateBanner(b) {
  return Object.assign({}, b, { image: toAbsUrl(b.image) });
}

function decoratePastEvent(p) {
  return Object.assign({}, p, { image: toAbsUrl(p.image) });
}

// ---------- 活动（Banner） ----------
function getBanners() {
  return request('GET', '/api/banners').then((res) => ({
    data: res.error ? res.data : (res.data || []).map(decorateBanner),
    error: res.error,
  }));
}

function getAllBanners() {
  return request('GET', '/api/banners/all').then((res) => ({
    data: res.error ? res.data : (res.data || []).map(decorateBanner),
    error: res.error,
  }));
}

// ---------- 活动时段 ----------
function getActivityDates(bannerId, regionId) {
  return request('GET', '/api/banners/' + bannerId + '/dates?regionId=' + encodeURIComponent(regionId));
}

function getSlotsByRegionDate(bannerId, regionId, date) {
  return request(
    'GET',
    '/api/banners/' + bannerId + '/slots-by-date?regionId=' + encodeURIComponent(regionId) + '&date=' + encodeURIComponent(date)
  );
}

// ---------- 预约 ----------
function createBooking(payload) {
  return request('POST', '/api/bookings', payload);
}

function getBookingsByUser(userId) {
  return request('GET', '/api/bookings?userId=' + encodeURIComponent(userId));
}

// 取消预约：开始前 24 小时以上可自助取消（退款 + 核销码作废 + 释放资格）
function cancelBooking(id, userId) {
  return request('POST', '/api/bookings/' + encodeURIComponent(id) + '/cancel', { userId: userId });
}

// ---------- 往期活动 ----------
function getPastEvents() {
  return request('GET', '/api/past-events').then((res) => ({
    data: res.error ? res.data : (res.data || []).map(decoratePastEvent),
    error: res.error,
  }));
}

// ---------- 地址 ----------
function getAddresses() {
  return request('GET', '/api/addresses');
}

function saveAddress(payload) {
  return request('POST', '/api/addresses', payload);
}

function removeAddress(id) {
  return request('DELETE', '/api/addresses/' + encodeURIComponent(id));
}

// ---------- 预约须知 ----------
function getNotice() {
  return request('GET', '/api/notice');
}

// ---------- 管理员相关 ----------
// 查询服务端用户资料（含 isAdmin 管理员标识，决定个人中心是否展示「后台管理」入口）
function getRemoteUser(userId) {
  return request('GET', '/api/user?userId=' + encodeURIComponent(userId));
}

// 管理员扫码核销：code 为用户二维码内容（FEB|预约号|校验值）
function verifyByCode(code) {
  return request('POST', '/api/bookings/checkin-code', { code: code });
}

module.exports = {
  BASE,
  BASE_PATH,
  toAbsUrl,
  getUser,
  setUser,
  wxLogin,
  logout,
  beijingNow,
  todayStr,
  slotStartMs,
  slotEnded,
  canCancelBooking,
  parseIdCard,
  calcAge,
  isValidChineseName,
  getBanners,
  getAllBanners,
  getActivityDates,
  getSlotsByRegionDate,
  createBooking,
  cancelBooking,
  getBookingsByUser,
  getPastEvents,
  getAddresses,
  saveAddress,
  removeAddress,
  getNotice,
  getRemoteUser,
  verifyByCode,
};
