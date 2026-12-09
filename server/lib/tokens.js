// 用户令牌会话（P0）：服务端签发、服务端校验，uid 只能来自令牌。
//   - 签发：48 字节随机 hex（不可预测），数据库只存 SHA-256 哈希（防拖库撞库）
//   - 校验：按哈希查表 + 过期时间判断；单库查询，可随时吊销
//   - 有效期 30 天；同一用户登录不清除旧令牌（多设备并存），提供按 uid 吊销能力
const crypto = require('crypto');
const db = require('./db');

const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

// 签发新令牌：返回 { token, uid, expiresAt }
async function issueToken(uid) {
  const token = crypto.randomBytes(48).toString('hex');
  const now = Date.now();
  await db.exec(
    'INSERT INTO user_tokens (token_hash, uid, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [hashToken(token), Number(uid) || 0, now + TOKEN_TTL_MS, now]
  );
  return { token, uid: Number(uid), expiresAt: now + TOKEN_TTL_MS };
}

// 校验令牌：有效返回 { uid, expiresAt }，无效返回 null
async function verifyToken(token) {
  const value = String(token || '').trim();
  if (!value || value.length < 32 || value.length > 128) return null;
  const rows = await db.query(
    'SELECT uid, expires_at FROM user_tokens WHERE token_hash = ? LIMIT 1',
    [hashToken(value)]
  );
  const row = rows[0];
  if (!row) return null;
  if (Number(row.expires_at) <= Date.now()) {
    await db.exec('DELETE FROM user_tokens WHERE token_hash = ?', [hashToken(value)]);
    return null;
  }
  return { uid: Number(row.uid), expiresAt: Number(row.expires_at) };
}

// 吊销某用户全部令牌（用于账号合并迁移等场景）
async function revokeForUid(uid) {
  await db.exec('DELETE FROM user_tokens WHERE uid = ?', [Number(uid) || 0]);
}

// 吊销单个令牌（登出）
async function revoke(token) {
  await db.exec('DELETE FROM user_tokens WHERE token_hash = ?', [hashToken(token)]);
}

// 清理过期令牌（配合定时任务调用）
async function cleanupExpired() {
  await db.exec('DELETE FROM user_tokens WHERE expires_at <= ?', [Date.now()]);
}

module.exports = { issueToken, verifyToken, revoke, revokeForUid, cleanupExpired, TOKEN_TTL_MS };
