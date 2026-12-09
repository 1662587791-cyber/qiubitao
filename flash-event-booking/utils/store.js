// 用户端数据层（前后端分离版）：通过 HTTP 调用本地后端 server/ 的 REST API，
// 与管理端 H5 共用同一 MySQL 数据库。
// 所有函数返回 Promise<{ data, error }>，不抛异常；页面须用 await / .then 消费。
//
// 后端地址自适应：
// - 微信开发者工具模拟器：默认用本地后端 127.0.0.1:3000（本地开发/联调，数据只来自本地 MySQL）。
//   本地服务未启动时会自动回退探测其他候选（如生产地址）。
// - 手机真机调试：与手机同网段的电脑局域网 IP（LAN_BASES）；想连本地需在控制台 setApiBase 手动指定。
// 首次请求会依次探测候选地址并缓存可用地址；网络变化后自动重新探测。
// 换 Wi-Fi / 换电脑后，只需更新 LAN_BASES（后端启动日志会打印当前局域网地址）。
const SIMULATOR_BASE = 'https://qbt.jimengdao.cn';
const LAN_BASES = [
  'https://qbt.jimengdao.cn',
];
const BASE_STORAGE_KEY = 'fe_api_base_v2';
const BASE_MANUAL_KEY = 'fe_api_base_manual_v1'; // 用户手动指定地址时，优先于模拟器默认值
const LOCAL_USER_KEY = 'fe_local_user_v1';
const AUTH_TOKEN_KEY = 'fe_auth_token_v1'; // 服务端用户令牌（V1.0：uid 由服务端令牌认证，不再信任客户端传参）

function normalizeBase(u) {
  return String(u || '').replace(/\/+$/, '');
}

function readSavedBase() {
  try {
    return normalizeBase(wx.getStorageSync(BASE_STORAGE_KEY));
  } catch (e) {
    return '';
  }
}

function saveBase(base) {
  try {
    wx.setStorageSync(BASE_STORAGE_KEY, base);
  } catch (e) {}
}

function isDevtools() {
  try {
    const info = wx.getSystemInfoSync ? wx.getSystemInfoSync() : {};
    return /devtools/i.test(info.platform || '');
  } catch (e) {
    return false;
  }
}

function isManualBase() {
  try {
    return !!wx.getStorageSync(BASE_MANUAL_KEY);
  } catch (e) {
    return false;
  }
}

function candidateBases() {
  const list = [];
  const saved = readSavedBase();
  const devtools = isDevtools();
  const manual = isManualBase();
  // 模拟器默认先用 127.0.0.1（系统代理免转发）；用户手动设置过地址时才尊重缓存的优先级
  if (devtools && !manual) list.push(SIMULATOR_BASE);
  if (saved) list.push(saved);
  LAN_BASES.forEach((b) => list.push(normalizeBase(b)));
  if (!devtools) list.push(SIMULATOR_BASE); // 真机上放到最后，仅用于给出明确失败提示
  if (!list.length) list.push(SIMULATOR_BASE);
  const seen = {};
  return list.filter((b) => {
    if (!b || seen[b]) return false;
    seen[b] = true;
    return true;
  });
}

let basePath = (isDevtools() && !isManualBase())
  ? SIMULATOR_BASE
  : (readSavedBase() || (isDevtools() ? SIMULATOR_BASE : normalizeBase(LAN_BASES[0])));
let basePromise = null;

function getBasePath() {
  return basePath;
}

// 手动覆盖后端地址（供真机调试面板或控制台调用）；返回是否接受该地址
function setApiBase(url) {
  const normalized = normalizeBase(url);
  if (!/^https?:\/\/[^\s]+$/i.test(normalized)) return false;
  basePath = normalized;
  saveBase(normalized);
  try { wx.setStorageSync(BASE_MANUAL_KEY, '1'); } catch (e) {}
  basePromise = Promise.resolve(normalized);
  return true;
}

function rawRequest(base, method, path, body, timeout) {
  // 用户令牌（V1.0）：所有请求自动携带 Authorization；服务端据此识别身份
  let authHeader = '';
  try {
    const token = wx.getStorageSync(AUTH_TOKEN_KEY);
    if (token) authHeader = 'Bearer ' + token;
  } catch (e) {}
  return new Promise((resolve) => {
    wx.request({
      url: base + path,
      method,
      data: body || {},
      header: Object.assign(
        { 'Content-Type': 'application/json' },
        authHeader ? { Authorization: authHeader } : {}
      ),
      timeout: timeout || 8000,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300 && res.data && typeof res.data === 'object') {
          resolve(res.data); // 服务端统一信封 { data, error }，与原有调用方保持一致
        } else {
          resolve({
            data: null,
            error: { code: 'HTTP_' + res.statusCode, message: '服务异常（' + res.statusCode + '）' },
          });
        }
      },
      fail: (e) => {
        const detail = e && e.errMsg ? '（' + e.errMsg + '）' : '';
        resolve({
          data: null,
          error: { code: 'NETWORK', message: '无法连接后端 ' + base + detail },
        });
      },
    });
  });
}

function probeBase(base) {
  return rawRequest(base, 'GET', '/api/ping', null, 2500).then((res) => {
    return !!(!res.error && res.data && res.data.pong === true);
  });
}

// 依次探测候选地址（用 Promise 链，避免依赖 async/await 编译选项）
function probeList(list, index) {
  if (index >= list.length) {
    // 全部失败：保留首选地址，让错误信息指向最可能的候选。
    basePath = list[0] || SIMULATOR_BASE;
    return Promise.resolve(basePath);
  }
  return probeBase(list[index]).then((ok) => {
    if (ok) {
      basePath = list[index];
      saveBase(basePath);
      return basePath;
    }
    return probeList(list, index + 1);
  });
}

function ensureBase(force) {
  if (basePromise && !force) return basePromise;
  basePromise = probeList(candidateBases(), 0);
  return basePromise;
}

function decorateNetworkError(res) {
  if (!res.error || res.error.code !== 'NETWORK') return res;
  return {
    data: null,
    error: {
      code: 'NETWORK',
      message:
        '无法连接后端 ' + getBasePath() + '：已尝试 ' + candidateBases().join('、') +
        '。请确认后端已启动、手机与电脑在同一网络、防火墙放行 3000 端口；真机预览需开启调试模式（本地 HTTP 地址不能作为线上合法域名）。',
    },
  };
}

function request(method, path, body) {
  return ensureBase()
    .then((base) => rawRequest(base, method, path, body, 8000).then((res) => ({ res, base })))
    .then(({ res, base }) => {
      // GET 在无网络 / 地址失效时再探测一次其他候选；POST 不重试，避免重复预约。
      if (res.error && res.error.code === 'NETWORK' && method === 'GET') {
        return ensureBase(true).then((nextBase) => {
          if (nextBase !== base) {
            return rawRequest(nextBase, method, path, body, 8000).then((retried) => ({ res: retried, base: nextBase }));
          }
          return { res, base };
        });
      }
      return { res, base };
    })
    .then(({ res }) => decorateNetworkError(res));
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

// 是否可取消（置灰用；最终以服务端校验为准）：未支付订单随时可取消；已支付订单需开始前 24 小时以上
function canCancelBooking(booking) {
  if (!booking || booking.canceled || booking.refunded || booking.status !== 'booked') return false;
  if (booking.payStatus === 'unpaid') return true;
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
// UID 是唯一用户主键（8 位数字）；令牌由服务端签发并校验，uid 只能来自令牌（V1.0）
function getLocalUser() {
  try {
    const u = wx.getStorageSync(LOCAL_USER_KEY);
    if (u && (u.uid || u.userId)) return u;
  } catch (e) {}
  return null;
}

function setLocalUser(user) {
  try {
    wx.setStorageSync(LOCAL_USER_KEY, user);
  } catch (e) {}
  return user;
}

// 服务端令牌存取
function getAuthToken() {
  try {
    return wx.getStorageSync(AUTH_TOKEN_KEY) || '';
  } catch (e) {
    return '';
  }
}

function setAuthToken(token) {
  try {
    if (token) wx.setStorageSync(AUTH_TOKEN_KEY, token);
    else wx.removeStorageSync(AUTH_TOKEN_KEY);
  } catch (e) {}
  return token;
}

function getUser() {
  return getLocalUser();
}

// 游客登录（未配置 AppSecret 时的服务端账号模式）：独立账号 + 令牌
function guestLogin() {
  return request('POST', '/api/auth/guest', {}).then((res) => {
    if (res.error) return res;
    const saved = res.data && res.data.avatar ? Object.assign({}, res.data, { avatar: toAbsUrl(res.data.avatar) }) : res.data;
    setAuthToken(saved.token || '');
    setLocalUser(saved);
    return { data: saved, error: null };
  });
}

// 微信登录：wx.login 拿 code → 后端换 openid → 绑定 UID → 签发令牌
// 后端未配置 AppSecret 时（NO_SECRET），降级为服务端游客账号，保证可用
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
          migrateUid: local && local.uid ? local.uid : undefined,
        }).then((res) => {
          if (res.error) {
            // AppSecret 未配置等场景：降级为服务端游客账号
            return guestLogin().then((g) => resolve(g.error ? res : g));
          }
          const saved = res.data && res.data.avatar ? Object.assign({}, res.data, { avatar: toAbsUrl(res.data.avatar) }) : res.data;
          setAuthToken(saved.token || '');
          setLocalUser(saved);
          return resolve({ data: saved, error: null });
        });
      },
      fail: () => resolve({ data: null, error: { code: 'WX_LOGIN_FAIL', message: '微信登录失败' } }),
    });
  });
}

// 编辑资料 / 一键登录：确保已有令牌（无令牌先登录），uid 由服务端从令牌解析
function setUser(user) {
  const proceed = () =>
    request('POST', '/api/user', {
      nickname: user && typeof user.nickname === 'string' ? user.nickname : undefined,
      avatar: user && typeof user.avatar === 'string' ? user.avatar : undefined,
    }).then((res) => {
      if (res.error) return res;
      const saved = res.data && res.data.avatar ? Object.assign({}, res.data, { avatar: toAbsUrl(res.data.avatar) }) : res.data;
      setLocalUser(saved);
      return { data: saved, error: null };
    });
  if (!getAuthToken()) {
    return wxLogin().then((res) => (res.error ? res : proceed()));
  }
  return proceed();
}

function logout() {
  try {
    wx.removeStorageSync(LOCAL_USER_KEY);
    wx.removeStorageSync(AUTH_TOKEN_KEY);
  } catch (e) {}
  return Promise.resolve({ data: true, error: null });
}

// ---------- 图片地址 ----------
// 服务端托管的图片路径（/uploads/*、/assets/*）→ 绝对 URL，小程序 <image> 才能加载
function toAbsUrl(u) {
  return u && typeof u === 'string' && (u.startsWith('/uploads/') || u.startsWith('/assets/')) ? getBasePath() + u : u;
}

// chooseAvatar 返回的是本机临时文件（http://tmp/...、wxfile://...），换个设备就打不开。
// 这里读成 base64（大图先压缩），后端落盘为 /uploads/avatar_xxx，数据库里只存图片地址。
function readImageAsDataUrl(filePath) {
  return new Promise((resolve) => {
    if (!filePath) return resolve('');
    if (/^data:image\//i.test(filePath)) return resolve(filePath);
    const read = (src) => {
      const matched = /\.(png|jpe?g|gif|webp)(?:$|\?)/i.exec(String(src));
      const ext = matched ? matched[1].toLowerCase() : 'png';
      const mime = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/' + ext;
      try {
        wx.getFileSystemManager().readFile({
          filePath: src,
          encoding: 'base64',
          success: (r) => resolve('data:' + mime + ';base64,' + r.data),
          fail: () => resolve(''),
        });
      } catch (e) {
        resolve('');
      }
    };
    if (wx.compressImage) {
      wx.compressImage({
        src: filePath,
        quality: 80,
        success: (r) => read(r.tempFilePath || filePath),
        fail: () => read(filePath),
      });
    } else {
      read(filePath);
    }
  });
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

// 本人订单列表：服务端从令牌解析 uid（P0 数据隔离）
function getBookingsByUser() {
  return request('GET', '/api/bookings/mine');
}

// 取消预约：未支付随时可取消；已支付需开始前 24 小时以上（退款 + 核销码作废 + 释放资格）
function cancelBooking(id) {
  return request('POST', '/api/bookings/' + encodeURIComponent(id) + '/cancel', {});
}

// 微信订单中心跳转：按商户订单号查询脱敏订单详情
function getBookingByOutTradeNo(outTradeNo) {
  return request('GET', '/api/bookings/by-trade-no?out_trade_no=' + encodeURIComponent(outTradeNo));
}

// ---------- 微信支付 ----------
// 发起支付：返回 wx.requestPayment 所需参数（金额由服务端按订单计算，前端不传金额）
function createPayment(bookingId) {
  return request('POST', '/api/bookings/' + encodeURIComponent(bookingId) + '/pay', {});
}

// 支付结果查询：服务端未收到通知时主动查微信订单并同步状态（支付成功以服务端为准）
function getPayStatus(bookingId) {
  return request('GET', '/api/bookings/' + encodeURIComponent(bookingId) + '/pay-status');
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

// ---------- 活动套餐 ----------
// 套餐随公开活动列表一并返回（含 name/price/quantity/sold），用户端据此展示与判断售罄。
function getPackages(bannerId, regionId) {
  const query = regionId ? '?regionId=' + encodeURIComponent(regionId) : '';
  return request('GET', '/api/banners/' + bannerId + '/packages' + query);
}

// ---------- 预约须知（按活动配置） ----------
function getActivityNotice(bannerId) {
  return request('GET', '/api/banners/' + bannerId + '/notice');
}

// ---------- 管理员相关 ----------
// 查询服务端用户资料（含 isAdmin 管理员标识，决定个人中心是否展示「扫码核销」入口）
function getRemoteUser() {
  return request('GET', '/api/user');
}

// 管理员扫码核销：code 为用户二维码内容（FEB|预约号|校验值）
function verifyByCode(code) {
  return request('POST', '/api/bookings/checkin-code', { code: code });
}

module.exports = {
  // 动态 getter：保持 store.BASE_PATH 旧用法可用，同时返回当前探测到的地址
  get BASE() {
    return getBasePath();
  },
  get BASE_PATH() {
    return getBasePath();
  },
  getBasePath,
  setApiBase,
  ensureBase,
  toAbsUrl,
  readImageAsDataUrl,
  getUser,
  setUser,
  syncLocalUser: setLocalUser,
  wxLogin,
  logout,
  getBookingByOutTradeNo,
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
  getPackages,
  createBooking,
  cancelBooking,
  getBookingsByUser,
  createPayment,
  getPayStatus,
  getPastEvents,
  getAddresses,
  saveAddress,
  removeAddress,
  getActivityNotice,
  getRemoteUser,
  verifyByCode,
};
