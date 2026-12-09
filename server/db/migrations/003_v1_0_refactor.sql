-- =====================================================================
-- V1.0 稳定版数据库迁移脚本（003）
-- 项目：快闪活动预约（Chowopid丘比桃）后端
-- 说明：
--   1. 本脚本用于把旧版（全量覆盖写入、JSON 内嵌时段/套餐）数据库升级为
--      V1.0 结构化表结构。正常情况下后端启动时会自动完成同样的迁移
--      （db.js ensureV10Migration），无需手动执行；此文件作为文档与
--      手动恢复路径保留。
--   2. 幂等：重复执行不会产生重复数据。
--   3. 本脚本只做结构与数据迁移，不删除任何业务数据（旧 JSON 列在数据
--      迁入新表后才删除；如需保守处理，可注释掉最后的 DROP COLUMN）。
-- 执行：mysql -h <host> -u <user> -p <database> < 003_v1_0_refactor.sql
-- =====================================================================

-- ---------- 1. meta：服务端密钥（用于用户令牌签名与身份证加密密钥派生） ----------
ALTER TABLE meta
  ADD COLUMN IF NOT EXISTS server_secret CHAR(64) NOT NULL DEFAULT '' AFTER admin_account;
-- server_secret 为空时由后端启动时自动生成随机值，无需在此填写。

-- ---------- 2. users：openid 唯一索引（P2） ----------
-- 若历史数据存在重复 openid，需先手工去重（保留最早一条，其余置 NULL）：
--   UPDATE users u LEFT JOIN (SELECT openid, MIN(uid) AS keep_uid FROM users WHERE openid IS NOT NULL GROUP BY openid) k
--     ON u.openid = k.openid AND u.uid <> k.keep_uid
--   SET u.openid = NULL WHERE k.keep_uid IS NOT NULL;
ALTER TABLE users ADD UNIQUE INDEX IF NOT EXISTS uk_users_openid (openid);

-- ---------- 3. addresses：增加 uid，实现用户数据隔离（P0） ----------
ALTER TABLE addresses ADD COLUMN IF NOT EXISTS uid INT UNSIGNED NOT NULL DEFAULT 0 AFTER id;
ALTER TABLE addresses ADD INDEX IF NOT EXISTS idx_addresses_uid (uid);

-- ---------- 4. bookings：身份证哈希 / 防重复预约唯一键 / 关闭原因 ----------
ALTER TABLE bookings
  ADD COLUMN IF NOT EXISTS id_hash CHAR(64) NULL AFTER id_number,
  ADD COLUMN IF NOT EXISTS dup_key VARCHAR(191) NULL AFTER id_hash,
  ADD COLUMN IF NOT EXISTS close_reason VARCHAR(40) NULL AFTER refund_pending;
ALTER TABLE bookings ADD UNIQUE INDEX IF NOT EXISTS uk_bookings_dup (dup_key);
ALTER TABLE bookings ADD INDEX IF NOT EXISTS idx_bookings_uid (uid);
ALTER TABLE bookings ADD INDEX IF NOT EXISTS idx_bookings_hash (id_hash);
ALTER TABLE bookings ADD INDEX IF NOT EXISTS idx_bookings_slot (slot_id);
ALTER TABLE bookings ADD INDEX IF NOT EXISTS idx_bookings_activity (activity_id);

-- ---------- 5. 活动地区 / 时段 / 套餐：从 banners JSON 列拆为独立行级表 ----------
CREATE TABLE IF NOT EXISTS regions (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  banner_id VARCHAR(191) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  KEY idx_regions_banner (banner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS slots (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  banner_id VARCHAR(191) NOT NULL,
  region_id VARCHAR(191) NOT NULL,
  date VARCHAR(20) NOT NULL DEFAULT '',
  time_label VARCHAR(50) NOT NULL DEFAULT '',
  capacity INT NOT NULL DEFAULT 0,
  booked INT NOT NULL DEFAULT 0,
  price DECIMAL(10,2) NOT NULL DEFAULT 0,
  UNIQUE KEY uk_slots_def (banner_id, region_id, date, time_label),
  KEY idx_slots_banner (banner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS packages (
  id VARCHAR(191) NOT NULL PRIMARY KEY,
  banner_id VARCHAR(191) NOT NULL,
  region_id VARCHAR(191) NOT NULL DEFAULT '',
  name VARCHAR(255) NOT NULL DEFAULT '',
  price DECIMAL(10,2) NOT NULL DEFAULT 0,
  quantity INT NOT NULL DEFAULT 0,
  sold INT NOT NULL DEFAULT 0,
  KEY idx_packages_banner (banner_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- JSON → 行数据迁入（仅当目标表为空时执行，避免重复插入）。
-- 注意：MySQL 8 才支持函数 JSON_TABLE；MySQL 5.7 请直接依赖后端启动自动迁移
--（db.js 用 Node 代码逐行迁入，不依赖 JSON_TABLE）。
INSERT INTO regions (id, banner_id, name)
SELECT jt.rid, b.id, jt.rname
FROM banners b,
JSON_TABLE(b.regions, '$[*]' COLUMNS (
  rid VARCHAR(191) PATH '$.id',
  rname VARCHAR(255) PATH '$.name'
)) jt
WHERE b.regions IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM regions r WHERE r.id = jt.rid);

INSERT INTO slots (id, banner_id, region_id, date, time_label, capacity, booked, price)
SELECT jt.sid, b.id, jt.rid, jt.sdate, jt.tlabel, jt.cap, jt.booked, jt.price
FROM banners b,
JSON_TABLE(b.slots, '$[*]' COLUMNS (
  sid VARCHAR(191) PATH '$.id',
  rid VARCHAR(191) PATH '$.regionId',
  sdate VARCHAR(20) PATH '$.date',
  tlabel VARCHAR(50) PATH '$.timeLabel',
  cap INT PATH '$.capacity',
  booked INT PATH '$.booked',
  price DECIMAL(10,2) PATH '$.price'
)) jt
WHERE b.slots IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM slots s WHERE s.id = jt.sid);

INSERT INTO packages (id, banner_id, region_id, name, price, quantity, sold)
SELECT jt.pid, b.id, jt.rid, jt.pname, jt.price, jt.qty, jt.sold
FROM banners b,
JSON_TABLE(b.packages, '$[*]' COLUMNS (
  pid VARCHAR(191) PATH '$.id',
  rid VARCHAR(191) PATH '$.regionId',
  pname VARCHAR(255) PATH '$.name',
  price DECIMAL(10,2) PATH '$.price',
  qty INT PATH '$.quantity',
  sold INT PATH '$.sold'
)) jt
WHERE b.packages IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM packages p WHERE p.id = jt.pid);

-- 数据确认迁入后，删除遗留 JSON 列（保守起见可先注释这三行，观察一段时间再删）。
-- ALTER TABLE banners DROP COLUMN regions;
-- ALTER TABLE banners DROP COLUMN slots;
-- ALTER TABLE banners DROP COLUMN packages;

-- ---------- 6. 用户令牌表（服务端 Token 身份认证，P0） ----------
CREATE TABLE IF NOT EXISTS user_tokens (
  token_hash CHAR(64) NOT NULL PRIMARY KEY,   -- SHA-256(原始令牌)，不存明文
  uid INT UNSIGNED NOT NULL,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  KEY idx_user_tokens_uid (uid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- ---------- 7. 校验 ----------
-- 预期：SHOW TABLES 应包含 meta / users / user_tokens / banners / regions /
--       slots / packages / bookings / payment_events / past_events / addresses。
-- 一致性自检（迁移后建议执行）：
--   SELECT s.id, s.booked, (SELECT COUNT(*) FROM bookings bk
--     WHERE bk.slot_id = s.id AND bk.canceled = 0) AS real_booked FROM slots s
--   HAVING booked <> real_booked;
