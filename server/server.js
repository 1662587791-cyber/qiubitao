// 快闪活动预约系统 · 后端服务（Node 原生 http + MySQL，零 Web 框架）
// 启动：node server/server.js  →  http://127.0.0.1:3000
//   REST API：/api/*        小程序用户端与管理端 H5 共用同一 MySQL 数据库（不使用 JSON 文件存储）
//   管理端 H5：GET / 或 /admin/（托管 ../admin-h5 静态页面）
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const url = require('url');
const store = require('./lib/store');
const db = require('./lib/db');
const tokens = require('./lib/tokens');
const ratelimit = require('./lib/ratelimit');

// 微信登录配置（AppID/AppSecret）、CORS 白名单，未配置密钥时 wx.login 降级为本地账号
let WX_CONFIG = {};
try {
  WX_CONFIG = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8'));
} catch (e) {}
// CORS 白名单（P2）：仅允许列表内来源跨域访问（管理端 H5 同源部署时无需配置）。
// 空列表 = 不返回跨域头（浏览器同源可用；小程序 wx.request 不受 CORS 约束）。
const CORS_ALLOWED_ORIGINS = Array.isArray(WX_CONFIG.cors && WX_CONFIG.cors.allowedOrigins)
  ? WX_CONFIG.cors.allowedOrigins
  : [];

// 用 code 换取 openid（微信 jscode2session 接口）
function code2Session(code) {
  return new Promise((resolve) => {
    const appid = WX_CONFIG.wxAppId || '';
    const secret = WX_CONFIG.wxAppSecret || '';
    if (!appid || !secret) return resolve({ error: { code: 'NO_SECRET', message: '未配置微信 AppSecret' } });
    const target =
      'https://api.weixin.qq.com/sns/jscode2session?appid=' +
      encodeURIComponent(appid) +
      '&secret=' +
      encodeURIComponent(secret) +
      '&js_code=' +
      encodeURIComponent(code) +
      '&grant_type=authorization_code';
    https
      .get(target, (resp) => {
        let raw = '';
        resp.on('data', (c) => (raw += c));
        resp.on('end', () => {
          try {
            const data = JSON.parse(raw);
            if (data.errcode) {
              return resolve({ error: { code: 'WX_' + data.errcode, message: data.errmsg || '微信登录失败' } });
            }
            if (!data.openid) return resolve({ error: { code: 'NO_OPENID', message: '未获取到微信身份标识' } });
            return resolve({ data: data, error: null });
          } catch (e) {
            return resolve({ error: { code: 'WX_PARSE', message: '微信登录响应解析失败' } });
          }
        });
      })
      .on('error', () => resolve({ error: { code: 'WX_NETWORK', message: '连接微信服务器失败' } }));
  });
}

const PORT = Number(process.env.PORT || 3000);
const ADMIN_DIR = path.join(__dirname, '..', 'admin-h5');
const UPLOAD_DIR = path.join(__dirname, 'uploads'); // 已落盘的活动/用户图片
const APP_DIR = path.join(__dirname, '..', 'flash-event-booking'); // 兼容种子数据里的 /assets/images/* 路径
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function send(res, status, body, contentType) {
  let data;
  if (Buffer.isBuffer(body)) data = body; // 二进制（图片等）直接发送，禁止字符串化
  else if (typeof body === 'string') data = body;
  else data = JSON.stringify(body);
  // CORS（P2）：仅白名单来源回显跨域头；其余来源不返回 Access-Control-Allow-Origin
  const headers = {
    'Content-Type': contentType || 'application/json; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
  };
  const reqOrigin = res && res._originHeader ? res._originHeader : '';
  if (CORS_ALLOWED_ORIGINS.indexOf(reqOrigin) >= 0) {
    headers['Access-Control-Allow-Origin'] = reqOrigin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Methods'] = 'GET,POST,PUT,DELETE,OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Admin-Token, Authorization';
  }
  res.writeHead(status, headers);
  res.end(data);
}

function ok(res, data) {
  send(res, 200, { data, error: null });
}

function fail(res, error) {
  send(res, 200, { data: null, error });
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 20 * 1024 * 1024) req.destroy(); // 20MB 上限（含 base64 图片）
    });
    req.on('end', () => {
      req.rawBody = raw; // 保留原始报文：微信支付回调验签必须使用未经改写的字节流
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        resolve(null);
      }
    });
    req.on('error', () => resolve({}));
  });
}

// ---------- 用户令牌认证（P0）：uid 只能来自服务端校验后的 Token ----------
function getUserToken(req) {
  const auth = req.headers.authorization || '';
  const matched = /^Bearer\s+(.+)$/i.exec(String(auth));
  return matched ? matched[1] : '';
}

// 校验请求携带的用户令牌；返回 { uid, isAdmin } 或 null（不通过）
async function resolveUser(req) {
  const token = getUserToken(req);
  if (!token) return null;
  const session = await tokens.verifyToken(token);
  if (!session || !session.uid) return null;
  const user = await store.getUser(session.uid);
  if (!user) return null;
  return { uid: session.uid, isAdmin: !!user.isAdmin, token };
}

// 限流（P0/P2）：key 用「接口|身份（令牌或 IP）」；超限返回 true
function rateLimited(req, name, limit, windowMs) {
  const ip =
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    (req.socket && req.socket.remoteAddress) ||
    'unknown';
  const token = getUserToken(req) || getAdminToken(req) || ip;
  return !ratelimit.hit(name + '|' + token, limit, windowMs).allowed;
}

// ---------- 管理端鉴权 ----------
function getAdminToken(req) {
  const direct = req.headers['x-admin-token'];
  if (direct) return String(direct);
  const auth = req.headers.authorization || '';
  const matched = /^Bearer\s+(.+)$/i.exec(String(auth));
  return matched ? matched[1] : '';
}

// 仅对管理端专用接口鉴权。
function isAdminApi(pathname, method, parts) {
  if (pathname.startsWith('/api/admin/') && pathname !== '/api/admin/login') return true;
  if (pathname === '/api/banners/all') return true;
  if (pathname === '/api/banners' && method !== 'GET') return true;
  if (parts[1] === 'banners' && parts.length >= 3 && method !== 'GET') return true;
  if (pathname === '/api/bookings' && method === 'GET') return true; // 全量订单列表仅管理端
  if (parts[1] === 'bookings' && parts[3] === 'checkin' && method === 'POST') return true;
  if (parts[1] === 'bookings' && parts[3] === 'refund' && method === 'POST') return true;
  if (pathname === '/api/past-events' && method !== 'GET') return true;
  // 套餐增删改、按活动须知保存均为管理端操作（parts[1]==='banners' 的非 GET 已覆盖，此处显式兜底）
  if (parts[1] === 'banners' && (parts[3] === 'packages' || parts[3] === 'notice') && method !== 'GET') return true;
  if (pathname === '/api/notice' && method === 'POST') return true; // 兼容旧路径：仍要求鉴权，但路由已废弃
  return false;
}

// ---------- API 路由 ----------
async function handleApi(req, res, pathname, query) {
  const method = req.method;
  const parts = pathname.split('/').filter(Boolean); // ['api', ...]
  const body = method === 'POST' || method === 'PUT' ? await readBody(req) : {};
  if (body === null) {
    return fail(res, { code: 'INVALID_JSON', message: '请求体 JSON 解析失败' });
  }
  const adminToken = getAdminToken(req);
  // 用户令牌解析：携带有效令牌的请求自动获得身份（uid 只来自令牌，绝不信任 body/query）
  if (getUserToken(req)) {
    req.user = await resolveUser(req);
  }

  // 健康检查
  if (pathname === '/api/ping') return ok(res, { pong: true, now: Date.now() });

  // 管理端专用接口：校验账号密码登录令牌（不依赖前端隐藏页面）
  if (isAdminApi(pathname, method, parts)) {
    if (rateLimited(req, 'admin-api', 120, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' });
    }
    const session = await store.verifyAdminToken(adminToken);
    if (session.error) return fail(res, session.error);
    req.adminAccount = session.data.account;
  }

  // 管理员登录（账号 + 密码；限流防爆破）
  if (pathname === '/api/admin/login' && method === 'POST') {
    if (rateLimited(req, 'admin-login', 10, 5 * 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '尝试次数过多，请 5 分钟后再试' });
    }
    const result = await store.loginAdmin(body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 登录状态校验：管理端刷新页面后凭本地令牌恢复会话
  if (pathname === '/api/admin/session' && method === 'GET') {
    return ok(res, { account: req.adminAccount || '' });
  }

  // 修改管理员账号与密码
  if (pathname === '/api/admin/credentials/change' && method === 'POST') {
    const result = await store.changeAdminCredentials(body, adminToken);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 管理员用户管理：按 UID / 昵称搜索用户、设置/取消管理员
  if (pathname === '/api/admin/users' && method === 'GET') {
    const result = await store.listUsers(
      query.get('keyword') || '',
      query.get('limit'),
      query.get('onlyAdmins') === '1'
    );
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  // 工作台订单搜索：按姓名 / 身份证号查找（管理端专用，所有 /api/admin/ 路径已鉴权）
  if (pathname === '/api/admin/bookings/search' && method === 'GET') {
    const result = await store.searchBookings(query.get('keyword') || '');
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (pathname === '/api/admin/users/set-admin' && method === 'POST') {
    const result = await store.setUserAdmin(body.uid, body.isAdmin);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 微信登录：code → openid → 绑定 UID（同一微信号跨设备数据互通）→ 签发用户令牌
  if (pathname === '/api/auth/wxlogin' && method === 'POST') {
    if (rateLimited(req, 'wxlogin', 30, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '登录请求过于频繁，请稍后再试' });
    }
    const code = String((body && body.code) || '').trim();
    if (!code) return fail(res, { code: 'NO_CODE', message: '缺少微信登录 code' });
    const session = await code2Session(code);
    if (session.error) return fail(res, session.error);
    const result = await store.loginByWeChat({
      openid: session.data.openid,
      nickname: body.nickname,
      avatar: body.avatar,
      migrateUid: body.migrateUid,
    });
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 本地游客登录（未配置 AppSecret 的开发/演示模式）：独立账号 + 令牌；限流
  if (pathname === '/api/auth/guest' && method === 'POST') {
    if (rateLimited(req, 'guest-login', 20, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '登录请求过于频繁，请稍后再试' });
    }
    const result = await store.guestLogin();
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // ---------- 用户接口（uid 一律来自令牌） ----------
  const user = req.user;
  const needLogin = { code: 'UNAUTHORIZED', message: '请先登录' };

  // 编辑资料：只允许修改令牌对应的本人账号
  if (pathname === '/api/user' && method === 'POST') {
    if (!user) return fail(res, needLogin);
    const result = await store.upsertUser(user.uid, {
      nickname: body.nickname,
      avatar: body.avatar,
    });
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 本人资料查询
  if (pathname === '/api/user' && method === 'GET') {
    if (!user) return fail(res, needLogin);
    const profile = await store.getUser(user.uid);
    if (!profile) return fail(res, { code: 'NOT_FOUND', message: '用户不存在' });
    return ok(res, Object.assign({}, profile, {
      createdAtText: store.formatTime(profile.createdAt),
    }));
  }

  // 活动
  if (pathname === '/api/banners' && method === 'GET') return ok(res, (await store.getBanners()).data);
  if (pathname === '/api/banners/all' && method === 'GET') return ok(res, (await store.getAllBanners()).data);
  if (pathname === '/api/banners' && method === 'POST') {
    const result = await store.addBanner(body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts.length === 3) {
    const id = parts[2];
    if (method === 'PUT') {
      const result = await store.updateBanner(id, body);
      return result.error ? fail(res, result.error) : ok(res, result.data);
    }
    if (method === 'DELETE') {
      const result = await store.removeBanner(id);
      return result.error ? fail(res, result.error) : ok(res, result.data);
    }
  }

  // 活动地区
  if (parts[1] === 'banners' && parts[3] === 'regions' && parts.length === 4 && method === 'POST') {
    const result = await store.addActivityRegion(parts[2], body.name);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'regions' && parts.length === 5 && method === 'DELETE') {
    const result = await store.removeActivityRegion(parts[2], parts[4]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 活动时段
  if (parts[1] === 'banners' && parts[3] === 'slots' && parts.length === 4 && method === 'POST') {
    // 支持批量：{ regionId, date, timeLabels: [], capacity, price } 或单条 { ..., timeLabel }
    const payload = Object.assign({}, body);
    if (!Array.isArray(payload.timeLabels) && payload.timeLabel) {
      payload.timeLabels = [payload.timeLabel];
    }
    const result = await store.addSlotBatch(parts[2], payload);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'slots' && parts.length === 5 && method === 'DELETE') {
    const result = await store.removeSlot(parts[2], parts[4]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'slots' && parts.length === 4 && method === 'DELETE') {
    const result = await store.clearActivitySlots(parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'dates' && method === 'GET') {
    return ok(res, (await store.getActivityDates(parts[2], query.get('regionId') || '')).data);
  }
  if (parts[1] === 'banners' && parts[3] === 'slots-by-date' && method === 'GET') {
    return ok(res, (await store.getSlotsByRegionDate(parts[2], query.get('regionId') || '', query.get('date') || '')).data);
  }

  // 活动套餐：按「活动 + 地区」配置与查询，库存按地区内套餐独立扣减
  if (parts[1] === 'banners' && parts[3] === 'packages' && parts.length === 4 && method === 'GET') {
    const result = await store.getPackages(parts[2], query.get('regionId') || '');
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'packages' && parts.length === 4 && method === 'POST') {
    const result = await store.addPackage(parts[2], body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'packages' && parts.length === 5 && method === 'PUT') {
    const result = await store.updatePackage(parts[2], parts[4], body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'packages' && parts.length === 5 && method === 'DELETE') {
    const result = await store.removePackage(parts[2], parts[4]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 预约须知（按活动配置；全局 /api/notice 已废弃）
  if (parts[1] === 'banners' && parts[3] === 'notice' && parts.length === 4 && method === 'GET') {
    const result = await store.getActivityNotice(parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'banners' && parts[3] === 'notice' && parts.length === 4 && method === 'POST') {
    const result = await store.saveActivityNotice(parts[2], body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 微信订单中心跳转用的订单详情（按商户订单号查询，服务端只返回脱敏字段；限流）
  if (pathname === '/api/bookings/by-trade-no' && method === 'GET') {
    if (rateLimited(req, 'by-trade-no', 60, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '请求过于频繁，请稍后再试' });
    }
    const result = await store.getBookingByOutTradeNo(query.get('out_trade_no'));
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 预约
  if (pathname === '/api/bookings' && method === 'GET') {
    // 管理端全量列表（isAdminApi 已校验管理令牌）
    return ok(res, (await store.getAllBookings()).data);
  }
  // 本人订单列表：uid 从令牌获取（P0）
  if (pathname === '/api/bookings/mine' && method === 'GET') {
    if (!user) return fail(res, needLogin);
    const result = await store.getBookingsByUser(user.uid);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (pathname === '/api/bookings' && method === 'POST') {
    if (!user) return fail(res, needLogin);
    if (rateLimited(req, 'create-booking', 10, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '预约请求过于频繁，请稍后再试' });
    }
    const result = await store.createBooking({
      uid: user.uid, // uid 来自令牌，忽略客户端传值
      name: body.name,
      idNumber: body.idNumber,
      slotId: body.slotId,
      packageId: body.packageId,
    });
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'bookings' && parts[3] === 'cancel' && method === 'POST') {
    if (!user) return fail(res, needLogin);
    const result = await store.cancelBooking(parts[2], user.uid);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  // 管理员扫码核销（H5 管理端令牌已在 isAdminApi 校验）；小程序管理员核销见下方 checkin-code
  if (parts[1] === 'bookings' && parts[3] === 'checkin' && method === 'POST') {
    const result = await store.checkInBooking(parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'bookings' && parts[3] === 'refund' && method === 'POST') {
    const result = await store.adminRefundBooking(parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  // 核销码核销（P0）：服务端管理员权限认证（管理令牌 或 用户令牌 is_admin=1）+ 频率限制
  if (pathname === '/api/bookings/checkin-code' && method === 'POST') {
    let authorized = false;
    if (adminToken) {
      const session = await store.verifyAdminToken(adminToken);
      authorized = !session.error;
    }
    if (!authorized && (!user || !user.isAdmin)) {
      return fail(res, { code: 'UNAUTHORIZED', message: '需要管理员权限才能核销' });
    }
    if (rateLimited(req, 'checkin-code', 10, 60 * 1000)) {
      return fail(res, { code: 'RATE_LIMITED', message: '核销尝试过于频繁，请 1 分钟后再试' });
    }
    const result = await store.checkInByCode(body.code);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // ---------- 微信支付（APIv3 · JSAPI） ----------
  // 发起支付：校验订单归属与支付状态后调 JSAPI 下单，返回 wx.requestPayment 参数（金额由服务端按订单快照计算）
  if (parts[1] === 'bookings' && parts[3] === 'pay' && parts.length === 4 && method === 'POST') {
    if (!user) return fail(res, needLogin);
    const result = await store.createPayment(parts[2], user.uid);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  // 支付结果查询（通知兜底）：未支付时服务端主动查微信订单并同步状态
  if (parts[1] === 'bookings' && parts[3] === 'pay-status' && parts.length === 4 && method === 'GET') {
    if (!user) return fail(res, needLogin);
    const result = await store.getPayStatus(parts[2], user.uid);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  // 微信支付异步通知：必须先验签（用原始报文），再解密 resource，最后幂等落库
  // 应答格式为微信支付规范：成功 {"code":"SUCCESS"}；失败返回 5xx 让微信重试
  if (pathname === '/api/pay/notify' && method === 'POST') {
    const wxpay = require('./lib/wechatpay');
    const rawBody = req.rawBody || '';
    const verify = await wxpay.verifyNotifySignature(rawBody, req.headers);
    if (verify.error) {
      console.error('[wxpay] 回调验签失败：' + verify.error.message);
      return send(res, 401, { code: 'FAIL', message: '验签失败' });
    }
    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch (e) {
      return send(res, 400, { code: 'FAIL', message: '通知报文解析失败' });
    }
    const eventType = String(parsed.event_type || '');
    const decrypted = wxpay.decryptNotifyResource(parsed.resource || {});
    if (decrypted.error) {
      console.error('[wxpay] 回调解密失败：' + decrypted.error.message);
      return send(res, 400, { code: 'FAIL', message: '解密失败' });
    }
    let result;
    if (eventType === 'TRANSACTION.SUCCESS') {
      result = await store.processPayNotification(decrypted.data);
    } else if (eventType === 'REFUND.SUCCESS') {
      result = await store.processRefundNotification(decrypted.data);
    } else {
      return send(res, 200, { code: 'SUCCESS', message: '忽略事件 ' + eventType });
    }
    // 金额不一致等异常：回 5xx 触发微信重试，同时服务端日志可追溯
    if (!result.handled) {
      console.error('[wxpay] 通知处理未受理：' + (result.reason || 'unknown'));
      return send(res, 500, { code: 'FAIL', message: result.reason || '处理失败' });
    }
    return send(res, 200, { code: 'SUCCESS', message: '成功' });
  }

  // 往期活动
  if (pathname === '/api/past-events' && method === 'GET') return ok(res, (await store.getPastEvents()).data);
  if (pathname === '/api/past-events' && method === 'POST') {
    const result = await store.addPastEvent(body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'past-events' && parts.length === 3 && method === 'DELETE') {
    const result = await store.removePastEvent(parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 地址（P0 数据隔离：按令牌 uid 隔离）
  if (pathname === '/api/addresses' && method === 'GET') {
    if (!user) return fail(res, needLogin);
    const result = await store.getAddresses(user.uid);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (pathname === '/api/addresses' && method === 'POST') {
    if (!user) return fail(res, needLogin);
    const result = await store.saveAddress(user.uid, body);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }
  if (parts[1] === 'addresses' && parts.length === 3 && method === 'DELETE') {
    if (!user) return fail(res, needLogin);
    const result = await store.removeAddress(user.uid, parts[2]);
    return result.error ? fail(res, result.error) : ok(res, result.data);
  }

  // 预约须知已改为按活动配置：/api/banners/:id/notice。全局 /api/notice 已废弃。

  return fail(res, { code: 'NOT_FOUND', message: '接口不存在：' + method + ' ' + pathname });
}

// ---------- 静态文件（管理端 H5） ----------
function serveStatic(res, filePath) {
  fs.readFile(filePath, (err, buf) => {
    if (err) {
      send(res, 404, '<h1>404 Not Found</h1>', 'text/html; charset=utf-8');
      return;
    }
    // Buffer 直接发送：toString('utf8') 会破坏二进制文件（图片损坏、尺寸膨胀）
    send(res, 200, buf, MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream');
  });
}

const server = http.createServer((req, res) => {
  res._originHeader = String(req.headers.origin || ''); // CORS 白名单判断用
  const parsed = url.parse(req.url, true);
  // 连续斜杠归一（兼容 BASE 末尾带 / 导致的 //api/... 请求）
  const pathname = decodeURIComponent(parsed.pathname).replace(/\/{2,}/g, '/');
  const query = parsed.query instanceof URLSearchParams ? parsed.query : new URLSearchParams(parsed.query);

  if (req.method === 'OPTIONS') {
    send(res, 200, '');
    return;
  }

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname, query).catch((e) => {
      fail(res, { code: 'SERVER_ERROR', message: e && e.message ? e.message : '服务内部错误' });
    });
    return;
  }

  // 根路径 → 管理端 H5
  let staticPath;
  if (pathname === '/' || pathname === '/admin' || pathname === '/admin/') {
    staticPath = path.join(ADMIN_DIR, 'index.html');
  } else if (pathname.startsWith('/admin/')) {
    staticPath = path.join(ADMIN_DIR, pathname.slice('/admin/'.length));
  } else if (pathname.startsWith('/uploads/')) {
    staticPath = path.join(UPLOAD_DIR, pathname.slice('/uploads/'.length));
  } else if (pathname.startsWith('/assets/')) {
    staticPath = path.join(APP_DIR, pathname);
  } else {
    send(res, 404, '<h1>404 Not Found</h1><p>API 请访问 /api/*，管理端请访问 /</p>', 'text/html; charset=utf-8');
    return;
  }
  // 防目录穿越
  const allowedRoot = pathname.startsWith('/uploads/')
    ? path.resolve(UPLOAD_DIR)
    : pathname.startsWith('/assets/')
      ? path.resolve(APP_DIR)
      : path.resolve(ADMIN_DIR);
  if (!path.resolve(staticPath).startsWith(allowedRoot)) {
    send(res, 403, 'Forbidden', 'text/plain; charset=utf-8');
    return;
  }
  serveStatic(res, staticPath);
});

let sweepTimer = null;

async function main() {
  await store.init(); // 仅连接 MySQL；连接失败直接退出，不降级 JSON

  // 定时扫描（P1）：未支付超时关单、超时未核销作废、退款状态收敛，移出请求路径
  const SWEEP_INTERVAL_MS = 30 * 1000;
  sweepTimer = setInterval(() => {
    store.sweepBookings().catch((e) => console.error('[store] 扫描任务异常：' + e.message));
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref && sweepTimer.unref();

  server.listen(PORT, '0.0.0.0', () => {
  console.log('===========================================');
  console.log('  快闪活动预约系统 · 后端已启动（V1.0）');
  console.log('  REST API   : http://127.0.0.1:' + PORT + '/api/ping');
  console.log('  管理端 H5  : http://127.0.0.1:' + PORT + '/   （初始账号/密码见上方首次启动提示，登录后请立即修改）');
  console.log('  数据存储   : MySQL 已连接（业务表独立读写 + 事务 + 原子库存扣减）');
  console.log('  定时任务   : 订单状态扫描每 30 秒执行一次');
    // 列出局域网地址：手机真机调试时把它填入小程序 utils/store.js 的 LAN_BASES
    const os = require('os');
    const nets = os.networkInterfaces();
    Object.keys(nets).forEach((name) => {
      (nets[name] || []).forEach((net) => {
        if (net.family === 'IPv4' && !net.internal) {
          console.log('  局域网地址 : http://' + net.address + ':' + PORT + '/   （手机真机调试时填入小程序 LAN_BASES）');
        }
      });
    });
    console.log('===========================================');
  });
}

main().catch((e) => {
  console.error('启动失败：' + e.message);
  process.exit(1);
});

process.on('SIGINT', async () => {
  clearInterval(sweepTimer);
  await db.close().catch(() => {});
  process.exit(0);
});
