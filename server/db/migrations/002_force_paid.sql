-- 所有产品统一付费 · 增量迁移 SQL（幂等可重复执行）
-- 背景：后台已移除「支付设置」开关，不再区分免费活动；所有订单必须走微信支付。
-- 用法：mysql -u <user> -p <database> < server/db/migrations/002_force_paid.sql

-- 存量活动全部标记为需要支付（历史 pay_required=0 的免费活动不再生效）
UPDATE banners SET pay_required = 1 WHERE pay_required <> 1;

-- 说明：
-- 1) 套餐价格由管理端「套餐」Tab 维护，新增/编辑价格必须大于 0；
-- 2) 历史零价套餐不会被自动改价，服务端创建预约时会拒绝零价订单，请管理员在后台补价；
-- 3) 未配置微信支付的服务端将拒绝新预约，不再自动降级为免费预约。
