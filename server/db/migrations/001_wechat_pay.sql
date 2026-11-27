-- 微信支付接入 · 增量迁移 SQL（幂等可重复执行；不删除、不修改任何现有业务数据）
-- 用法（二选一）：
--   1) 直接由后端启动时自动执行（server/lib/db.js ensureBusinessColumns 已内置同样逻辑，推荐）；
--   2) 人工执行：mysql -u flash_event -p flash_event_booking < server/db/migrations/001_wechat_pay.sql

-- 1) banners：活动级支付开关（0=免费活动，保持历史免费预约流程）
SET @col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'banners' AND COLUMN_NAME = 'pay_required');
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE banners ADD COLUMN pay_required TINYINT(1) NOT NULL DEFAULT 0 AFTER end_at',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 2) bookings：支付状态机字段（历史订单一次性回填 pay_status='paid'，保持取消/退款/核销行为不变）
SET @col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings' AND COLUMN_NAME = 'pay_status');
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE bookings ADD COLUMN pay_status VARCHAR(20) NOT NULL DEFAULT ''paid'' AFTER qr_voided_at',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SET @col_exists := (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'bookings' AND COLUMN_NAME = 'out_trade_no');
SET @sql := IF(@col_exists = 0,
  'ALTER TABLE bookings ADD COLUMN out_trade_no VARCHAR(32) NULL UNIQUE AFTER pay_status, ADD COLUMN transaction_id VARCHAR(64) NULL AFTER out_trade_no, ADD COLUMN pay_at BIGINT NULL AFTER transaction_id, ADD COLUMN pay_expire_at BIGINT NULL AFTER pay_at, ADD COLUMN refund_id VARCHAR(64) NULL AFTER pay_expire_at, ADD COLUMN out_refund_no VARCHAR(32) NULL AFTER refund_id, ADD COLUMN refund_pending TINYINT(1) NOT NULL DEFAULT 0 AFTER out_refund_no',
  'SELECT 1');
PREPARE stmt FROM @sql; EXECUTE stmt; DEALLOCATE PREPARE stmt;

-- 历史订单回填为已支付语义（仅首次新增 pay_status 列后执行一次；重复执行无副作用）
UPDATE bookings SET pay_status = 'paid' WHERE pay_status IS NULL OR pay_status = '';

-- 3) payment_events：支付/退款通知流水表（幂等约束：事件类型 + 交易号 + 退款单号）
CREATE TABLE IF NOT EXISTS payment_events (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  out_trade_no VARCHAR(32) NOT NULL DEFAULT '',
  transaction_id VARCHAR(64) NOT NULL DEFAULT '',
  out_refund_no VARCHAR(32) NOT NULL DEFAULT '',
  event_type VARCHAR(30) NOT NULL DEFAULT '',
  payload JSON NULL,
  created_at BIGINT NOT NULL,
  UNIQUE KEY uk_pay_event (event_type, transaction_id, out_refund_no)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
