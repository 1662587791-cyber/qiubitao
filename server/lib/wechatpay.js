// 微信支付 APIv3 核心模块（零第三方依赖：Node 内置 https + crypto）
// 配置来源：环境变量 WXPAY_CONFIG_PATH 指向的 JSON（线上默认 /etc/flash-event-booking/wechatpay/config.json），
// 本地开发可放 server/wechatpay.local.json（已加入 .gitignore，禁止提交真实密钥）。
//
// 配置字段：
//   mchid            商户号
//   appid            小程序 AppID
//   serial_no        商户 API 证书序列号
//   api_v3_key       APIv3 密钥（32 位）
//   private_key_path 商户私钥 apiclient_key.pem 路径
//   cert_path        商户证书 apiclient_cert.pem 路径（预留，验签使用平台证书）
//   notify_url       支付回调地址（必须 HTTPS 公网可达）
//
// 未找到/未配齐配置时 enabled=false：所有支付函数直接返回 PAY_NOT_CONFIGURED，
// 业务层将拒绝新预约（所有产品统一付费，不再降级为免费）。
const crypto = require('crypto');
const https = require('https');
const fs = require('fs');
const path = require('path');

const DEFAULT_CONFIG_PATH = '/etc/flash-event-booking/wechatpay/config.json';
const LOCAL_CONFIG_PATH = path.join(__dirname, '..', 'wechatpay.local.json');
const API_HOST = 'api.mch.weixin.qq.com';

let config = null;
let privateKeyPem = '';
let platformCerts = new Map(); // serial_no -> pem（内存缓存；序列号未命中时自动刷新）

// ---------- 配置加载 ----------
// 测试模式（WXPAY_MOCK=1）：本地/回归测试使用内存 mock 配置与随机生成的商户私钥，
// 所有接口走 _setApiRequestImpl 注入的模拟实现，绝不访问真实微信支付。
// 生产环境严禁设置该环境变量（上线检查清单已包含此项）。
let mockKeypair = null;
function mockEnabled() {
  return process.env.WXPAY_MOCK === '1';
}
function mockConfig() {
  if (!mockKeypair) {
    mockKeypair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  }
  return {
    mchid: 'MOCK1900000000',
    appid: 'wx-mock-appid',
    serial_no: 'MOCK_SERIAL',
    api_v3_key: 'MockApiV3Key0123456789abcdef0123', // 32 字节，测试脚本可直接用于构造回调报文
    private_key_path: '',
    notify_url: 'https://mock.local/notify',
  };
}

function loadConfig() {
  if (mockEnabled()) {
    if (config === null || config === false) {
      config = mockConfig();
      privateKeyPem = mockKeypair.privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
      console.log('[wxpay] ⚠️ WXPAY_MOCK=1 测试模式：所有支付接口为本地 mock，不会访问真实微信支付');
    }
    return config;
  }
  const candidates = [process.env.WXPAY_CONFIG_PATH, DEFAULT_CONFIG_PATH, LOCAL_CONFIG_PATH].filter(Boolean);
  for (const file of candidates) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const need = ['mchid', 'appid', 'serial_no', 'api_v3_key', 'private_key_path', 'notify_url'];
      if (need.every((k) => raw[k])) {
        config = raw;
        privateKeyPem = fs.readFileSync(raw.private_key_path, 'utf8');
        console.log('[wxpay] 已加载支付配置：' + file + '（mchid=' + raw.mchid + '）');
        return config;
      }
      console.log('[wxpay] 配置文件缺少必要字段，跳过：' + file);
    } catch (e) {
      // 文件不存在或不可读：继续尝试下一个候选路径
    }
  }
  config = false; // 显式标记「未配置」，避免重复读盘
  console.log('[wxpay] 未找到微信支付配置，支付功能已禁用（新预约将被拒绝）');
  return false;
}

function enabled() {
  return !!loadConfig();
}

function getConfig() {
  return enabled() ? config : null;
}

// ---------- 基础工具 ----------
function nonceStr(len) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < (len || 32); i++) s += chars[crypto.randomInt(chars.length)];
  return s;
}

// AES-256-GCM 解密（APIv3 回调 resource / 平台证书下载共用）
function decryptAesGcm(ciphertextB64, key, nonce, associatedData) {
  const buf = Buffer.from(ciphertextB64, 'base64');
  const authTag = buf.subarray(buf.length - 16);
  const data = buf.subarray(0, buf.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'utf8'), Buffer.from(nonce, 'utf8'));
  decipher.setAuthTag(authTag);
  if (associatedData) decipher.setAAD(Buffer.from(associatedData, 'utf8'));
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

// 商户私钥签名（请求头 Authorization / 小程序拉起支付参数共用）
function signWithPrivateKey(message) {
  return crypto.createSign('RSA-SHA256').update(message).sign(privateKeyPem, 'base64');
}

// ---------- APIv3 请求 ----------
function httpsRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c));
      res.on('end', () => {
        let data = null;
        try { data = raw ? JSON.parse(raw) : null; } catch (e) { data = null; }
        resolve({ status: res.statusCode, headers: res.headers, data, raw });
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => req.destroy(new Error('请求微信支付接口超时')));
    if (body) req.write(body);
    req.end();
  });
}

// 构造 Authorization 头并发起 APIv3 请求；path 为带查询串的完整路径（不含域名）
async function apiRequest(method, requestPath, bodyObj) {
  const cfg = loadConfig();
  if (!cfg) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，支付功能不可用' } };
  const body = bodyObj ? JSON.stringify(bodyObj) : '';
  const ts = Math.floor(Date.now() / 1000);
  const nonce = nonceStr();
  const message = method + '\n' + requestPath + '\n' + ts + '\n' + nonce + '\n' + body + '\n';
  const signature = signWithPrivateKey(message);
  const authorization =
    'WECHATPAY2-SHA256-RSA2048 mchid="' + cfg.mchid + '",nonce_str="' + nonce +
    '",signature="' + signature + '",timestamp="' + ts + '",serial_no="' + cfg.serial_no + '"';
  const result = await httpsRequest(
    {
      hostname: API_HOST,
      port: 443,
      path: requestPath,
      method,
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: authorization,
        'User-Agent': 'flash-event-booking/1.0',
      },
    },
    body || null
  );
  if (result.status >= 400 || (result.data && result.data.code)) {
    const err = (result.data && result.data.code)
      ? result.data
      : { code: 'HTTP_' + result.status, message: result.raw || ('HTTP ' + result.status) };
    return { error: { code: 'WXPAY_' + err.code, message: '微信支付接口错误：' + (err.message || err.code) } };
  }
  return { data: result.data || {}, error: null };
}

// ---------- 平台证书（回调验签用） ----------
async function refreshPlatformCerts() {
  const r = await callApi('GET', '/v3/certificates');
  if (r.error) return r;
  const cfg = loadConfig();
  for (const c of r.data.data || []) {
    const enc = c.encrypt_certificate || {};
    try {
      const pem = decryptAesGcm(enc.ciphertext, cfg.api_v3_key, enc.nonce, enc.associated_data);
      platformCerts.set(c.serial_no, pem);
    } catch (e) {
      return { error: { code: 'CERT_DECRYPT', message: '平台证书解密失败：' + e.message } };
    }
  }
  return { data: true, error: null };
}

// 验证微信回调签名：headers 取 Wechatpay-* 四个头，rawBody 为原始请求报文
// mock 模式：wechatpay-signature 头为 "MOCK" 即视为通过（配合测试构造回调报文）
async function verifyNotifySignature(rawBody, headers) {
  if (!enabled()) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置' } };
  if (mockEnabled() && String(headers['wechatpay-signature'] || '') === 'MOCK') {
    if (!headers['wechatpay-timestamp'] || !headers['wechatpay-nonce']) {
      return { error: { code: 'BAD_SIGNATURE', message: '缺少微信支付签名头' } };
    }
    return { data: true, error: null };
  }
  const timestamp = headers['wechatpay-timestamp'];
  const nonce = headers['wechatpay-nonce'];
  const signature = headers['wechatpay-signature'];
  const serial = headers['wechatpay-serial'];
  if (!timestamp || !nonce || !signature || !serial) {
    return { error: { code: 'BAD_SIGNATURE', message: '缺少微信支付签名头' } };
  }
  const ts = Number(timestamp);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) > 300) {
    return { error: { code: 'STALE_SIGNATURE', message: '签名时间戳超出允许范围' } };
  }
  if (!platformCerts.has(serial)) {
    const r = await refreshPlatformCerts();
    if (r.error) return r;
  }
  const pem = platformCerts.get(serial);
  if (!pem) return { error: { code: 'UNKNOWN_SERIAL', message: '无法获取签名所用平台证书：' + serial } };
  const message = timestamp + '\n' + nonce + '\n' + String(rawBody) + '\n';
  const ok = crypto.createVerify('RSA-SHA256').update(message).verify(pem, signature, 'base64');
  if (!ok) return { error: { code: 'BAD_SIGNATURE', message: '微信支付回调验签失败' } };
  return { data: true, error: null };
}

// 解密回调 resource（AES-256-GCM）
function decryptNotifyResource(resource) {
  const cfg = loadConfig();
  if (!cfg) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置' } };
  try {
    const plain = decryptAesGcm(resource.ciphertext, cfg.api_v3_key, resource.nonce, resource.associated_data);
    return { data: JSON.parse(plain), error: null };
  } catch (e) {
    return { error: { code: 'DECRYPT_FAIL', message: '回调资源解密失败：' + e.message } };
  }
}

// ---------- 业务接口 ----------
// JSAPI 下单：amountTotal 为分（服务端由订单金额换算，绝不信任前端）
async function prepayJsapi({ description, outTradeNo, totalFen, openid }) {
  const cfg = loadConfig();
  if (!cfg) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，无法发起支付' } };
  const r = await callApi('POST', '/v3/pay/transactions/jsapi', {
    appid: cfg.appid,
    mchid: cfg.mchid,
    description: String(description || '快闪活动预约').slice(0, 120),
    out_trade_no: outTradeNo,
    notify_url: cfg.notify_url,
    amount: { total: totalFen, currency: 'CNY' },
    payer: { openid },
  });
  if (r.error) return r;
  const prepayId = r.data && r.data.prepay_id;
  if (!prepayId) return { error: { code: 'NO_PREPAY_ID', message: '微信下单未返回 prepay_id' } };
  // 生成 wx.requestPayment 所需参数（paySign 用商户私钥按约定串签名）
  const timeStamp = String(Math.floor(Date.now() / 1000));
  const nonce = nonceStr(32);
  const pkg = 'prepay_id=' + prepayId;
  const paySign = signWithPrivateKey(cfg.appid + '\n' + timeStamp + '\n' + nonce + '\n' + pkg + '\n');
  return { data: { timeStamp, nonceStr: nonce, package: pkg, signType: 'RSA', paySign }, error: null };
}

// 查询订单：返回 { tradeState, transactionId, amountTotal }
async function queryOrder(outTradeNo) {
  const cfg = loadConfig();
  if (!cfg) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置' } };
  const r = await callApi(
    'GET',
    '/v3/pay/transactions/out-trade-no/' + encodeURIComponent(outTradeNo) + '?mchid=' + cfg.mchid
  );
  if (r.error) return r;
  return {
    data: {
      tradeState: (r.data.trade_state || '').toUpperCase(),
      transactionId: r.data.transaction_id || '',
      amountTotal: r.data.amount && r.data.amount.total,
    },
    error: null,
  };
}

// 发起退款：refundFen 为退款金额（分），totalFen 为原订单金额（分）
async function refund({ outTradeNo, outRefundNo, refundFen, totalFen, reason }) {
  const cfg = loadConfig();
  if (!cfg) return { error: { code: 'PAY_NOT_CONFIGURED', message: '微信支付未配置，无法退款' } };
  const r = await callApi('POST', '/v3/refund/domestic/refunds', {
    out_trade_no: outTradeNo,
    out_refund_no: outRefundNo,
    reason: String(reason || '预约退款').slice(0, 80),
    notify_url: cfg.notify_url,
    amount: { refund: refundFen, total: totalFen, currency: 'CNY' },
  });
  if (r.error) return r;
  return {
    data: {
      refundStatus: (r.data.status || r.data.refund_status || '').toUpperCase(),
      refundId: r.data.refund_id || '',
      outRefundNo: r.data.out_refund_no || outRefundNo,
    },
    error: null,
  };
}

// 查询退款
async function queryRefund(outRefundNo) {
  const r = await callApi('GET', '/v3/refund/domestic/refunds/' + encodeURIComponent(outRefundNo));
  if (r.error) return r;
  return {
    data: {
      refundStatus: (r.data.status || '').toUpperCase(),
      refundId: r.data.refund_id || '',
      amountRefund: r.data.amount && r.data.amount.refund,
    },
    error: null,
  };
}

// ---------- 测试钩子（仅本地/回归测试使用）：可替换 API 请求实现以模拟微信侧 ----------
let apiRequestImpl = apiRequest;
function callApi(method, requestPath, bodyObj) {
  if (mockEnabled()) return mockApiRequest(method, requestPath, bodyObj);
  return apiRequestImpl(method, requestPath, bodyObj);
}

// mock 模式下的微信支付接口模拟：jsapi 下单/查单/退款全部本地返回，绝不访问真实网络。
// 退款固定返回 SUCCESS（本地测试语义）；查单返回 SUCCESS 但金额未知（Amount 校验自然跳过同步）。
async function mockApiRequest(method, requestPath, bodyObj) {
  if (requestPath.indexOf('/v3/pay/transactions/jsapi') >= 0) {
    return { status: 200, headers: {}, data: { prepay_id: 'mock_prepay_' + Date.now() }, raw: '{}' };
  }
  if (requestPath.indexOf('/v3/pay/transactions/out-trade-no/') >= 0) {
    return {
      status: 200,
      headers: {},
      data: { trade_state: 'SUCCESS', transaction_id: 'mock_tx_' + Date.now(), amount: { total: undefined } },
      raw: '{}',
    };
  }
  if (requestPath.indexOf('/v3/refund/domestic/refunds') >= 0 && method === 'POST') {
    return {
      status: 200,
      headers: {},
      data: { status: 'SUCCESS', refund_id: 'mock_refund_' + Date.now(), out_refund_no: bodyObj && bodyObj.out_refund_no },
      raw: '{}',
    };
  }
  if (requestPath.indexOf('/v3/refund/domestic/refunds/') >= 0) {
    return { status: 200, headers: {}, data: { status: 'SUCCESS', refund_id: 'mock_refund_query', amount: { refund: 0 } }, raw: '{}' };
  }
  return { status: 404, headers: {}, data: { code: 'MOCK_NOT_IMPLEMENTED', message: requestPath }, raw: '{}' };
}
function setApiRequestImpl(impl) { apiRequestImpl = impl; }
// 供测试直接注入平台证书与配置
function injectTestConfig(cfgObj, pem) {
  config = cfgObj;
  privateKeyPem = pem;
  platformCerts.set('TEST_SERIAL', pem);
}

module.exports = {
  enabled,
  getConfig,
  verifyNotifySignature,
  decryptNotifyResource,
  prepayJsapi,
  queryOrder,
  refund,
  queryRefund,
  refreshPlatformCerts,
  decryptAesGcm,
  nonceStr,
  // mock 模式常量（测试脚本构造回调报文用）
  isMock: mockEnabled,
  mockApiV3Key: () => (mockEnabled() ? mockConfig().api_v3_key : ''),
  // 测试钩子
  _apiRequest: () => apiRequestImpl,
  _setApiRequestImpl: (impl) => { apiRequestImpl = impl; },
  _injectTestConfig: injectTestConfig,
  _resetForTest: () => { config = null; privateKeyPem = ''; platformCerts = new Map(); apiRequestImpl = apiRequest; },
};
