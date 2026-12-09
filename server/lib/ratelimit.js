// 进程内滑动窗口限流（P0/P2）：保护核销码爆破、登录爆破、微信回调等高频接口。
// 单实例内存限流；若未来多实例部署，需替换为 Redis 实现（见上线检查清单）。
const buckets = new Map(); // key -> [timestamps]

// 命中一次并判断是否允许：key 建议用「接口名|令牌或IP」；返回 { allowed, remainingMs }
function hit(key, limit, windowMs) {
  const now = Date.now();
  let list = buckets.get(key);
  if (!Array.isArray(list)) {
    list = [];
    buckets.set(key, list);
  }
  // 淘汰窗口外记录
  while (list.length && now - list[0] >= windowMs) list.shift();
  if (list.length >= limit) {
    return { allowed: false, remainingMs: windowMs - (now - list[0]) };
  }
  list.push(now);
  // 防止 Map 无限增长：超过 5000 个桶时做一次全量清理
  if (buckets.size > 5000) {
    for (const [k, v] of buckets) {
      if (!v.length || now - v[v.length - 1] >= windowMs) buckets.delete(k);
    }
  }
  return { allowed: true, remainingMs: 0 };
}

module.exports = { hit };
