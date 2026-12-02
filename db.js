const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const dataDir = path.join(__dirname, 'data');
fs.mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'app.db'));

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','doctor')),
  name TEXT NOT NULL,
  dept TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS options (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('dept','treatment')),
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (kind, name)
);
CREATE TABLE IF NOT EXISTS appointments (
  id TEXT PRIMARY KEY,
  doctor_id TEXT NOT NULL REFERENCES users(id),
  resident TEXT NOT NULL,
  resident_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  start_time TEXT NOT NULL,
  duration INTEGER NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('booked','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY,
  ts TEXT NOT NULL,
  user_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  user_role TEXT NOT NULL,
  action TEXT NOT NULL,
  details TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_appts_date ON appointments(date);
CREATE INDEX IF NOT EXISTS idx_appts_doctor ON appointments(doctor_id);
CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
`);

const apptColumns = db.prepare('PRAGMA table_info(appointments)').all().map((c) => c.name);
if (!apptColumns.includes('resident_id')) {
  db.exec("ALTER TABLE appointments ADD COLUMN resident_id TEXT NOT NULL DEFAULT ''");
}

const START = "(CAST(substr(a.start_time,1,2) AS INTEGER)*60 + CAST(substr(a.start_time,4,2) AS INTEGER))";
const DAY_START = 480;
const DAY_END = 1080;

const pad = (n) => String(n).padStart(2, '0');
const toMin = (t) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
};
const toTime = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const hasOverlap = (aStart, aDur, bStart, bDur) => {
  const a1 = toMin(aStart), b1 = toMin(bStart);
  if (!Number.isFinite(a1) || !Number.isFinite(b1)) return false;
  return a1 < b1 + Number(bDur) && b1 < a1 + Number(aDur);
};
const endOf = (start, duration) => toTime(toMin(start) + Number(duration));
const fullDateOffset = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}
function verifyPassword(pw, stored) {
  const parts = String(stored).split(':');
  if (parts.length !== 2) return false;
  const a = Buffer.from(parts[1], 'hex');
  const b = crypto.scryptSync(String(pw), parts[0], 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const DEFAULT_DEPTS = ['康复治疗科', '中医理疗科', '老年护理科', '心理咨询科'];
const DEFAULT_TREATMENTS = ['康复训练', '针灸理疗', '按摩推拿', '言语训练', '心理疏导', '日常护理', '康复评估', '其他'];
function seed() {
  const insertOption = db.prepare('INSERT OR IGNORE INTO options (id,kind,name,created_at) VALUES (?,?,?,?)');
  const now = new Date().toISOString();
  for (const name of DEFAULT_DEPTS) insertOption.run(crypto.randomUUID(), 'dept', name, now);
  for (const name of DEFAULT_TREATMENTS) insertOption.run(crypto.randomUUID(), 'treatment', name, now);
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) return;
  const insertUser = db.prepare('INSERT INTO users (id,username,password,role,name,dept,phone,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const insertAppt = db.prepare('INSERT INTO appointments (id,doctor_id,resident,resident_id,type,date,start_time,duration,notes,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const users = [
    ['u_admin', 'admin', 'admin123', 'admin', '系统管理员', '院务管理', '—', 'approved'],
    ['u_wang', 'wang', '123456', 'doctor', '王静怡', '康复治疗科', '138 0000 0001', 'approved'],
    ['u_chen', 'chen', '123456', 'doctor', '陈明远', '中医理疗科', '138 0000 0002', 'approved'],
    ['u_liu', 'liu', '123456', 'doctor', '刘思远', '老年护理科', '138 0000 0003', 'pending']
  ];
  for (const u of users) insertUser.run(u[0], u[1], hashPassword(u[2]), u[3], u[4], u[5], u[6], u[7], now);
  const appts = [
    ['u_wang', '李桂芳', '110101195003080011', '康复训练', fullDateOffset(0), '09:00', 60, '术后康复，注意膝关节活动度'],
    ['u_chen', '张建国', '110101194811120027', '针灸理疗', fullDateOffset(0), '10:30', 45, '肩颈酸痛，每周三次'],
    ['u_wang', '李桂芳', '110101195003080011', '按摩推拿', fullDateOffset(1), '14:00', 30, ''],
    ['u_chen', '周淑兰', '110101195207060034', '言语训练', fullDateOffset(1), '15:30', 60, '吞咽功能训练']
  ];
  for (const a of appts) insertAppt.run(crypto.randomUUID(), a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], 'booked', now, now);
  addLog({ id: 'system', name: '系统', role: 'system' }, 'init', '预约系统初始化完成，已载入演示数据');
}
seed();

function addLog(user, action, details) {
  db.prepare('INSERT INTO logs (id,ts,user_id,user_name,user_role,action,details) VALUES (?,?,?,?,?,?,?)')
    .run(crypto.randomUUID(), new Date().toISOString(), user.id, user.name, user.role, action, details);
}
function findUserByName(name) {
  return db.prepare('SELECT * FROM users WHERE username=?').get(String(name || ''));
}
function findUserById(id) {
  return db.prepare('SELECT * FROM users WHERE id=?').get(id);
}
function listUsers(role, status) {
  let sql = 'SELECT id,username,role,name,dept,phone,status,created_at FROM users';
  const where = [];
  const args = [];
  if (role) { where.push('role=?'); args.push(role); }
  if (status && status !== 'all') { where.push('status=?'); args.push(status); }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY created_at DESC';
  return db.prepare(sql).all(...args);
}
function createUser(data) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO users (id,username,password,role,name,dept,phone,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(id, data.username, hashPassword(data.password), 'doctor', data.name, data.dept, data.phone || '', 'pending', new Date().toISOString());
  return findUserById(id);
}
function setUserStatus(id, status) {
  db.prepare('UPDATE users SET status=? WHERE id=? AND role=?').run(status, id, 'doctor');
  return findUserById(id);
}
function deleteDoctor(id) {
  const user = findUserById(id);
  if (!user || user.role !== 'doctor') return null;
  const count = db.prepare('SELECT COUNT(*) AS n FROM appointments WHERE doctor_id=?').get(id).n;
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  db.prepare('DELETE FROM appointments WHERE doctor_id=?').run(id);
  db.prepare('DELETE FROM users WHERE id=?').run(id);
  return { name: user.name, username: user.username, appointments: count };
}
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions (token,user_id,created_at) VALUES (?,?,?)').run(token, userId, new Date().toISOString());
  return token;
}
function getSession(token) {
  if (!token) return null;
  return db.prepare('SELECT s.token,u.id,u.username,u.role,u.name,u.dept,u.status FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(token) || null;
}
function deleteSession(token) {
  db.prepare('DELETE FROM sessions WHERE token=?').run(token);
}

function listOptions(kind) {
  return db.prepare('SELECT id,kind,name,created_at FROM options WHERE kind=? ORDER BY created_at,name').all(kind);
}
function findOption(kind, name) {
  return db.prepare('SELECT * FROM options WHERE kind=? AND name=?').get(kind, String(name || '').trim());
}
function addOption(kind, name) {
  const id = crypto.randomUUID();
  db.prepare('INSERT INTO options (id,kind,name,created_at) VALUES (?,?,?,?)').run(id, kind, String(name).trim(), new Date().toISOString());
  return db.prepare('SELECT * FROM options WHERE id=?').get(id);
}
function deleteOption(kind, id) {
  const row = db.prepare('SELECT * FROM options WHERE kind=? AND id=?').get(kind, id);
  if (!row) return null;
  db.prepare('DELETE FROM options WHERE id=?').run(id);
  return row;
}
function optionInUse(kind, name) {
  if (kind === 'dept') return db.prepare('SELECT COUNT(*) AS n FROM users WHERE dept=?').get(name).n;
  return db.prepare("SELECT COUNT(*) AS n FROM appointments WHERE type=? AND status='booked'").get(name).n;
}

function listAppointments() {
  return db.prepare(`SELECT a.*,u.name AS doctor_name,u.dept AS doctor_dept
    FROM appointments a JOIN users u ON u.id=a.doctor_id
    ORDER BY a.date,a.start_time`).all();
}
function findAppointment(id) {
  return db.prepare(`SELECT a.*,u.name AS doctor_name FROM appointments a JOIN users u ON u.id=a.doctor_id WHERE a.id=?`).get(id);
}
function findConflicts({ doctorId, resident, residentId, date, startTime, duration, excludeId }) {
  const rid = String(residentId || '').trim().toUpperCase();
  const rname = String(resident || '').trim().toLowerCase();
  return db.prepare(`SELECT a.*,u.name AS doctor_name FROM appointments a JOIN users u ON u.id=a.doctor_id
    WHERE a.status='booked' AND a.date=? AND a.id<>?
    AND ${START} < ? AND (${START} + a.duration) > ?
    AND (a.doctor_id=? OR (CASE WHEN ? <> '' AND a.resident_id <> '' THEN upper(a.resident_id)=? ELSE lower(a.resident)=? END))
    ORDER BY a.start_time`)
    .all(date, excludeId || '', toMin(startTime) + Number(duration), toMin(startTime), doctorId, rid, rid, rname);
}
function createAppointment(data) {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO appointments (id,doctor_id,resident,resident_id,type,date,start_time,duration,notes,status,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'booked',?,?)`)
    .run(id, data.doctorId, data.resident, data.residentId, data.type, data.date, data.startTime, data.duration, data.notes || '', now, now);
  return findAppointment(id);
}
function updateAppointment(id, data) {
  db.prepare(`UPDATE appointments SET doctor_id=?,resident=?,resident_id=?,type=?,date=?,start_time=?,duration=?,notes=?,updated_at=? WHERE id=?`)
    .run(data.doctorId, data.resident, data.residentId, data.type, data.date, data.startTime, data.duration, data.notes || '', new Date().toISOString(), id);
  return findAppointment(id);
}
function setAppointmentStatus(id, status) {
  db.prepare('UPDATE appointments SET status=?,updated_at=? WHERE id=?').run(status, new Date().toISOString(), id);
  return findAppointment(id);
}
function deleteAppointment(id) {
  db.prepare('DELETE FROM appointments WHERE id=?').run(id);
}
function getAvailability({ date, doctor, resident, residentId, duration }) {
  const dur = Number(duration) || 30;
  const day = db.prepare(`SELECT a.*,u.name AS doctor_name FROM appointments a JOIN users u ON u.id=a.doctor_id WHERE a.status='booked' AND a.date=?`).all(date);
  const rid = String(residentId || '').trim().toUpperCase();
  const rname = String(resident || '').trim().toLowerCase();
  const matchResident = (a) => {
    if (rid && a.resident_id) return a.resident_id.toUpperCase() === rid;
    if (rid && !a.resident_id) return false;
    return rname ? a.resident.toLowerCase().includes(rname) : false;
  };
  const busyRows = day.filter((a) => {
    if (doctor && doctor !== 'all') return a.doctor_id === doctor || matchResident(a);
    if (rid || rname) return matchResident(a);
    return true;
  }).map((a) => {
    const rawStart = toMin(a.start_time);
    const rawEnd = rawStart + a.duration;
    const s = Math.max(DAY_START, rawStart);
    const e = Math.min(DAY_END, rawEnd);
    return { ...a, s, e, rawStart, rawEnd };
  }).filter((a) => a.e > a.s).sort((a, b) => a.s - b.s);

  const merged = [];
  for (const b of busyRows) {
    const last = merged[merged.length - 1];
    if (last && b.s <= last.e) {
      last.e = Math.max(last.e, b.e);
      last.items.push(b);
    } else {
      merged.push({ s: b.s, e: b.e, items: [b] });
    }
  }

  const slots = [];
  let cursor = DAY_START;
  const pushFree = (s, e) => {
    for (let m = s; m + dur <= e; m += dur) {
      slots.push({ start: toTime(m), end: toTime(m + dur), busy: false });
    }
  };
  for (const block of merged) {
    pushFree(cursor, block.s);
    cursor = Math.max(cursor, block.e);
  }
  pushFree(cursor, DAY_END);

  for (const b of busyRows) {
    slots.push({
      start: toTime(b.s),
      end: toTime(b.e),
      busy: true,
      reason: `${b.doctor_name} · ${b.resident}${b.resident_id ? '（' + b.resident_id.slice(-4) + '）' : ''} · ${b.start_time}–${endOf(b.start_time, b.duration)}`
    });
  }
  slots.sort((a, b) => toMin(a.start) - toMin(b.start) || Number(a.busy) - Number(b.busy));
  return slots;
}
function listLogs() {
  return db.prepare('SELECT * FROM logs ORDER BY ts DESC').all().slice(0, 600);
}

module.exports = {
  hashPassword, verifyPassword, addLog,
  findUserByName, findUserById, listUsers, createUser, setUserStatus, deleteDoctor,
  createSession, getSession, deleteSession,
  listOptions, findOption, addOption, deleteOption, optionInUse,
  listAppointments, findAppointment, findConflicts,
  createAppointment, updateAppointment, setAppointmentStatus, deleteAppointment,
  getAvailability, listLogs,
  toMin, hasOverlap
};
