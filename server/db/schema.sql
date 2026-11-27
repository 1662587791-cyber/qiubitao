-- 快闪活动预约系统 · MySQL 表结构
-- 由 server/lib/db.js 的 init() 自动执行；此文件供人工查看/备份使用。

CREATE TABLE IF NOT EXISTS meta (
  id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
  seeded_at BIGINT NOT NULL,
  admin_password VARCHAR(255) NOT NULL,
  admin_account VARCHAR(191) NOT NULL DEFAULT 'admin'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- users 表以 uid 为唯一主键（8 位数字，AUTO_INCREMENT 从 10000000 起）；user_id 已废弃删除。
-- uid_seq 序列表已删除，不再单独记录分配时间；注册时间保存在 users.created_at（毫秒时间戳，接口返回可读格式）。
CREATE TABLE IF NOT EXISTS users (
  uid INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  openid VARCHAR(191) NULL,
  nickname VARCHAR(255) NOT NULL DEFAULT '',
  avatar VARCHAR(500) NULL DEFAULT '',
  is_admin TINYINT(1) NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL
) ENGINE=InnoDB AUTO_INCREMENT=10000000 DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS banners (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  image TEXT NULL,
  title VARCHAR(255) NOT NULL DEFAULT '',
  active TINYINT(1) NOT NULL DEFAULT 1,
  -- 预约开放窗口（毫秒时间戳，0 表示不限制）；由 db.js 自动兼容老库补列
  start_at BIGINT NOT NULL DEFAULT 0,
  end_at BIGINT NOT NULL DEFAULT 0,
  -- 是否需要微信支付：0=免费活动（订单直接视为已支付，保持历史流程）
  pay_required TINYINT(1) NOT NULL DEFAULT 0,
  regions JSON NULL,
  slots JSON NULL,
  packages JSON NULL,
  notice JSON NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 支付事件流水（幂等 + 对账）：同一 transaction_id + 事件类型只处理一次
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

CREATE TABLE IF NOT EXISTS bookings (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  uid INT UNSIGNED NOT NULL DEFAULT 0,
  name VARCHAR(255) NOT NULL DEFAULT '',
  id_number VARCHAR(64) NOT NULL DEFAULT '',
  activity_id VARCHAR(191) NOT NULL DEFAULT '',
  activity_title VARCHAR(255) NOT NULL DEFAULT '',
  region_id VARCHAR(191) NOT NULL DEFAULT '',
  region_name VARCHAR(255) NOT NULL DEFAULT '',
  slot_id VARCHAR(191) NOT NULL DEFAULT '',
  package_id VARCHAR(191) NOT NULL DEFAULT '',
  package_name VARCHAR(255) NOT NULL DEFAULT '',
  checkin_code VARCHAR(20) NULL UNIQUE,
  date VARCHAR(20) NOT NULL DEFAULT '',
  time_label VARCHAR(50) NOT NULL DEFAULT '',
  price DECIMAL(10,2) NOT NULL DEFAULT 0,
  status VARCHAR(20) NOT NULL DEFAULT 'booked',
  qr_payload VARCHAR(255) NOT NULL DEFAULT '',
  refunded TINYINT(1) NOT NULL DEFAULT 0,
  refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0,
  refund_by VARCHAR(20) NULL,
  created_at BIGINT NOT NULL,
  checked_at BIGINT NULL,
  canceled TINYINT(1) NOT NULL DEFAULT 0,
  canceled_at BIGINT NULL,
  refunded_at BIGINT NULL,
  qr_voided_at BIGINT NULL,
  -- 微信支付（APIv3）：pay_status unpaid=待支付 paid=已支付；历史数据迁移时回填为 paid
  pay_status VARCHAR(20) NOT NULL DEFAULT 'paid',
  out_trade_no VARCHAR(32) NULL UNIQUE,
  transaction_id VARCHAR(64) NULL,
  pay_at BIGINT NULL,
  pay_expire_at BIGINT NULL,
  refund_id VARCHAR(64) NULL,
  out_refund_no VARCHAR(32) NULL,
  refund_pending TINYINT(1) NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS past_events (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  image TEXT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  start_date VARCHAR(20) NOT NULL DEFAULT '',
  end_date VARCHAR(20) NOT NULL DEFAULT ''
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS addresses (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  name VARCHAR(255) NOT NULL DEFAULT '',
  phone VARCHAR(50) NOT NULL DEFAULT '',
  detail TEXT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- notice（全局须知）与 checkin_seq（旧核销码序列表）均已废弃并已从库中删除：
-- 须知改为按活动存于 banners.notice；核销码改为 bookings.checkin_code 唯一索引 + 随机分配。
-- 废弃表数据可在删除前的备份文件（server/backups/mysql_*.sql）中找回。
