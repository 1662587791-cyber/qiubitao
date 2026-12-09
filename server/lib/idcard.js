// 身份证号加密存储与脱敏（P1）：
//   - 数据库只存 AES-256-GCM 密文（base64），不存明文
//   - id_hash：HMAC-SHA256 确定性哈希，用于检索（管理端按身份证查单）与防重复预约
//   - maskId：对外接口只返回脱敏格式（保留前 3 位与最后 2 位）
// 密钥从 meta.server_secret 派生（启动时由 init 注入），不落盘到代码或配置文件。
const crypto = require('crypto');

let encKey = null;
let hmacKey = null;

// secretHex：meta.server_secret（64 位 hex）；派生出加密与 HMAC 两把独立子密钥
function init(secretHex) {
  const secret = String(secretHex || '').trim();
  if (!/^[0-9a-fA-F]{32,}$/.test(secret)) {
    throw new Error('身份证加密初始化失败：server_secret 无效（启动时会自动生成）');
  }
  const root = Buffer.from(secret, 'hex');
  encKey = crypto.createHash('sha256').update(Buffer.concat([root, Buffer.from('idcard-enc')])).digest();
  hmacKey = crypto.createHash('sha256').update(Buffer.concat([root, Buffer.from('idcard-hash')])).digest();
}

function ensureReady() {
  if (!encKey || !hmacKey) throw new Error('身份证加密模块未初始化');
}

// 身份证归一：大写去空格
function normalizeIdNumber(id) {
  return String(id || '').trim().toUpperCase();
}

// 加密：返回 base64(iv[12] + tag[16] + ciphertext)
function encryptId(idNumber) {
  ensureReady();
  const plain = Buffer.from(normalizeIdNumber(idNumber), 'utf8');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]).toString('base64');
}

// 解密：密文 base64（布局 iv[12] | tag[16] | ciphertext）→ 明文身份证号；失败返回 ''
function decryptId(encoded) {
  ensureReady();
  const raw = String(encoded || '');
  if (!raw || /^\d{17}[\dX]$/i.test(raw)) return raw; // 空值 / 历史明文（迁移前遗留）原样返回
  try {
    const buf = Buffer.from(raw, 'base64');
    if (buf.length < 29) return '';
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const ct = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) {
    console.error('[idcard] 解密失败（密文或密钥不匹配）');
    return '';
  }
}

// 确定性哈希（用于检索与防重；不可逆推原文）
function idHash(idNumber) {
  ensureReady();
  return crypto.createHmac('sha256', hmacKey).update(normalizeIdNumber(idNumber)).digest('hex');
}

// 脱敏：保留前 3 位与最后 2 位，中间用 * 替代（18 位 → 110***************X 共显示 5 位）
function maskId(idNumber) {
  const s = normalizeIdNumber(decryptId(idNumber));
  if (!s) return '';
  if (s.length <= 6) return s.replace(/.(?=.{2})/g, '*');
  return s.slice(0, 3) + '*'.repeat(s.length - 5) + s.slice(-2);
}

module.exports = { init, encryptId, decryptId, idHash, maskId, normalizeIdNumber };
