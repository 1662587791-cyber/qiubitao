const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const db = require('./db');

const PORT = Number(process.env.PORT) || 3000;
const publicDir = path.join(__dirname, 'public');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function json(res, status, data) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}
async function readBody(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (!raw) return {};
  try { return JSON.parse(raw); }
  catch { throw new HttpError(400, '请求格式错误'); }
}
function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, name: u.name, dept: u.dept, status: u.status };
}
function endLabel(start, duration) {
  const m = db.toMin(start) + Number(duration);
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}
function auth(req) {
  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const session = db.getSession(token);
  if (!session || session.status !== 'approved') throw new HttpError(401, '登录状态已失效');
  return { ...session, token };
}
function requireRole(req, role) {
  const user = auth(req);
  if (user.role !== role) throw new HttpError(403, '无权限执行此操作');
  return user;
}
function validateAppt(body) {
  const doctorId = String(body.doctorId || '').trim();
  const resident = String(body.resident || '').trim();
  const residentId = String(body.residentId || '').trim().toUpperCase();
  const type = String(body.type || '').trim();
  const date = String(body.date || '').trim();
  const startTime = String(body.startTime || '').trim();
  const duration = Number(body.duration);
  const notes = String(body.notes || '').trim();
  if (!doctorId || !resident || !residentId || !type || !date || !startTime || !Number.isFinite(duration) || duration < 5 || duration > 480) {
    throw new HttpError(400, '请完整填写预约信息（含老人身份证），治疗时长需在 5–480 分钟之间');
  }
  if (!/^(\d{15}|\d{17}[\dX])$/.test(residentId)) throw new HttpError(400, '身份证号码格式不正确');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new HttpError(400, '日期格式不正确');
  if (!Number.isFinite(db.toMin(startTime))) throw new HttpError(400, '时间格式不正确');
  if (db.toMin(startTime) + duration > 1440) throw new HttpError(400, '预约结束时间超出当天范围');
  if (!db.findOption('treatment', type)) throw new HttpError(400, '治疗项目未在系统配置中，请联系管理员');
  return { doctorId, resident, residentId, type, date, startTime, duration, notes };
}
function conflictPayload(c, data) {
  const sameDoctor = c.doctor_id === data.doctorId;
  const sameResident = data.residentId && c.resident_id
    ? c.resident_id.toUpperCase() === data.residentId.toUpperCase()
    : c.resident.toLowerCase() === data.resident.toLowerCase();
  return {
    id: c.id, date: c.date, startTime: c.start_time, duration: c.duration,
    resident: c.resident, residentId: c.resident_id, doctorName: c.doctor_name, type: c.type,
    reason: sameDoctor && sameResident ? '治疗师与老人同时冲突' : sameDoctor ? '治疗师时间冲突' : '老人时间冲突'
  };
}
function conflictOrThrow(data, excludeId) {
  const conflicts = db.findConflicts({ ...data, excludeId });
  if (conflicts.length) {
    throw new HttpError(409, '治疗师或老人该时段已有预约', { conflicts: conflicts.map((c) => conflictPayload(c, data)) });
  }
}
function ownAppointment(user, id) {
  const a = db.findAppointment(id);
  if (!a) throw new HttpError(404, '预约记录不存在');
  if (user.role === 'doctor' && a.doctor_id !== user.id) throw new HttpError(403, '只能操作自己的预约');
  return a;
}

const routes = [];
function route(method, pattern, fn) { routes.push({ method, pattern, fn }); }

route('POST', /^\/api\/login$/, async (req, res, ctx) => {
  const username = String(ctx.body.username || '').trim();
  const password = String(ctx.body.password || '');
  const entry = ctx.body.entry === 'admin' ? 'admin' : 'doctor';
  const user = db.findUserByName(username);
  if (!user || !db.verifyPassword(password, user.password)) {
    db.addLog({ id: 'guest', name: '访客', role: 'guest' }, 'login', `登录失败：账号 ${username} 密码错误或账号不存在`);
    throw new HttpError(401, '账号或密码不正确');
  }
  if (user.role !== entry) throw new HttpError(403, entry === 'admin' ? '该账号不是管理员账号' : '该账号请从医生端入口登录');
  if (user.status === 'pending') throw new HttpError(403, '账号待管理员审批，暂不能登录');
  if (user.status === 'rejected') throw new HttpError(403, '账号未通过审批，请联系管理员');
  const token = db.createSession(user.id);
  db.addLog(publicUser(user), 'login', `${entry === 'admin' ? '管理员' : '医生'} ${user.name} 从${entry === 'admin' ? '管理员端' : '医生端'}登录`);
  json(res, 200, { token, user: publicUser(user) });
});

route('POST', /^\/api\/logout$/, async (req, res) => {
  const user = auth(req);
  db.deleteSession(user.token);
  db.addLog(publicUser(user), 'logout', `${user.name} 退出登录`);
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/me$/, async (req, res) => {
  const user = auth(req);
  json(res, 200, { user: publicUser(user) });
});

route('POST', /^\/api\/register$/, async (req, res, ctx) => {
  const name = String(ctx.body.name || '').trim();
  const username = String(ctx.body.username || '').trim();
  const password = String(ctx.body.password || '');
  const confirm = String(ctx.body.confirm || '');
  const dept = String(ctx.body.dept || '').trim();
  const phone = String(ctx.body.phone || '').trim();
  if (!name || !username || password.length < 4) throw new HttpError(400, '请填写姓名、账号与至少 4 位密码');
  if (password !== confirm) throw new HttpError(400, '两次输入的密码不相同');
  if (!dept) throw new HttpError(400, '请选择所属科室');
  if (!db.findOption('dept', dept)) throw new HttpError(400, '所选科室不在系统配置中，请联系管理员');
  if (db.findUserByName(username)) throw new HttpError(409, '账号已存在，请更换');
  const user = db.createUser({ name, username, password, dept, phone });
  db.addLog({ id: user.id, name: user.name, role: 'doctor' }, 'register', `${name} 提交注册申请（账号 ${username}，科室 ${dept}），等待审批`);
  json(res, 201, { ok: true });
});

route('GET', /^\/api\/users$/, async (req, res, ctx) => {
  requireRole(req, 'admin');
  json(res, 200, { users: db.listUsers(ctx.query.get('role') || null, ctx.query.get('status') || 'all') });
});

route('POST', /^\/api\/users\/([^/]+)\/status$/, async (req, res, ctx) => {
  const admin = requireRole(req, 'admin');
  const status = ctx.body.status === 'approved' ? 'approved' : 'rejected';
  const target = db.findUserById(ctx.params[0]);
  if (!target || target.role !== 'doctor') throw new HttpError(404, '医生账号不存在');
  db.setUserStatus(target.id, status);
  db.addLog(publicUser(admin), status === 'approved' ? 'approve' : 'reject',
    `${status === 'approved' ? '通过' : '驳回'}医生 ${target.name}（账号 ${target.username}）的注册申请`);
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/users\/([^/]+)$/, async (req, res, ctx) => {
  const admin = requireRole(req, 'admin');
  const removed = db.deleteDoctor(ctx.params[0]);
  if (!removed) throw new HttpError(404, '医生账号不存在');
  db.addLog(publicUser(admin), 'doctor_delete',
    `永久删除医生 ${removed.name}（账号 ${removed.username}），同时移除其 ${removed.appointments} 条预约与全部登录会话`);
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/options$/, async (req, res) => {
  json(res, 200, { dept: db.listOptions('dept'), treatment: db.listOptions('treatment') });
});

route('POST', /^\/api\/options\/([^/]+)$/, async (req, res, ctx) => {
  const admin = requireRole(req, 'admin');
  const kind = ctx.params[0];
  if (kind !== 'dept' && kind !== 'treatment') throw new HttpError(400, '配置类别不正确');
  const name = String(ctx.body.name || '').trim();
  if (!name || name.length > 30) throw new HttpError(400, '名称不能为空且不超过 30 个字符');
  if (db.findOption(kind, name)) throw new HttpError(409, '该名称已存在');
  const option = db.addOption(kind, name);
  db.addLog(publicUser(admin), 'option_add', `新增${kind === 'dept' ? '科室' : '治疗项目'}配置：${name}`);
  json(res, 201, { option });
});

route('DELETE', /^\/api\/options\/([^/]+)\/([^/]+)$/, async (req, res, ctx) => {
  const admin = requireRole(req, 'admin');
  const kind = ctx.params[0];
  if (kind !== 'dept' && kind !== 'treatment') throw new HttpError(400, '配置类别不正确');
  const list = db.listOptions(kind);
  if (list.length <= 1) throw new HttpError(409, '至少需要保留一项配置');
  const option = list.find((o) => o.id === ctx.params[1]);
  if (!option) throw new HttpError(404, '配置项不存在');
  const used = db.optionInUse(kind, option.name);
  if (used > 0) throw new HttpError(409, `「${option.name}」已被 ${used} 条记录使用，不能删除`);
  db.deleteOption(kind, option.id);
  db.addLog(publicUser(admin), 'option_delete', `删除${kind === 'dept' ? '科室' : '治疗项目'}配置：${option.name}`);
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/appointments$/, async (req, res) => {
  const user = auth(req);
  const list = user.role === 'doctor'
    ? db.listAppointments().filter((a) => a.doctor_id === user.id)
    : db.listAppointments();
  json(res, 200, { appointments: list });
});

route('POST', /^\/api\/appointments\/check$/, async (req, res, ctx) => {
  auth(req);
  const data = validateAppt(ctx.body);
  const conflicts = db.findConflicts({ ...data, excludeId: ctx.body.excludeId || '' });
  json(res, 200, { conflicts: conflicts.map((c) => conflictPayload(c, data)) });
});

route('POST', /^\/api\/appointments$/, async (req, res, ctx) => {
  const user = auth(req);
  const data = validateAppt(ctx.body);
  if (user.role === 'doctor') data.doctorId = user.id;
  if (!db.findUserById(data.doctorId)) throw new HttpError(400, '治疗师不存在');
  conflictOrThrow(data, '');
  const created = db.createAppointment(data);
  db.addLog(publicUser(user), 'appt_create', `新增预约：${data.resident}（${data.residentId}） · ${data.type} · ${data.date} ${data.startTime}–${endLabel(data.startTime, data.duration)}`);
  json(res, 201, { appointment: created });
});

route('PUT', /^\/api\/appointments\/([^/]+)$/, async (req, res, ctx) => {
  const user = auth(req);
  const before = ownAppointment(user, ctx.params[0]);
  const data = validateAppt(ctx.body);
  if (user.role === 'doctor') data.doctorId = before.doctor_id;
  if (!db.findUserById(data.doctorId)) throw new HttpError(400, '治疗师不存在');
  conflictOrThrow(data, before.id);
  const updated = db.updateAppointment(before.id, data);
  db.addLog(publicUser(user), 'appt_edit',
    `修改预约：${before.resident}（${before.resident_id || '未登记证件'}） ${before.date} ${before.start_time} → ${data.resident}（${data.residentId}） ${data.date} ${data.startTime}（${data.duration} 分钟）`);
  json(res, 200, { appointment: updated });
});

route('PATCH', /^\/api\/appointments\/([^/]+)\/status$/, async (req, res, ctx) => {
  const user = auth(req);
  const a = ownAppointment(user, ctx.params[0]);
  const status = ctx.body.status === 'cancelled' ? 'cancelled' : 'booked';
  if (status === 'booked' && a.status === 'booked') {
    conflictOrThrow({ doctorId: a.doctor_id, resident: a.resident, residentId: a.resident_id, date: a.date, startTime: a.start_time, duration: a.duration }, a.id);
  }
  db.setAppointmentStatus(a.id, status);
  db.addLog(publicUser(user), status === 'cancelled' ? 'appt_cancel' : 'appt_restore',
    `${status === 'cancelled' ? '取消' : '恢复'}预约：${a.resident} ${a.date} ${a.start_time}`);
  json(res, 200, { ok: true });
});

route('DELETE', /^\/api\/appointments\/([^/]+)$/, async (req, res, ctx) => {
  const user = auth(req);
  const a = ownAppointment(user, ctx.params[0]);
  db.deleteAppointment(a.id);
  db.addLog(publicUser(user), 'appt_delete', `删除预约记录：${a.resident} · ${a.type} · ${a.date} ${a.start_time}`);
  json(res, 200, { ok: true });
});

route('GET', /^\/api\/availability$/, async (req, res, ctx) => {
  auth(req);
  const slots = db.getAvailability({
    date: ctx.query.get('date') || '',
    doctor: ctx.query.get('doctor') || 'all',
    resident: ctx.query.get('resident') || '',
    residentId: ctx.query.get('residentId') || '',
    duration: Number(ctx.query.get('duration')) || 30
  });
  json(res, 200, { slots });
});

route('GET', /^\/api\/logs$/, async (req, res) => {
  requireRole(req, 'admin');
  json(res, 200, { logs: db.listLogs() });
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};
function serveStatic(req, res, pathname) {
  let name = decodeURIComponent(pathname);
  if (name === '/' || name === '') name = '/index.html';
  const file = path.join(publicDir, name);
  if (!file.startsWith(publicDir + path.sep)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(file, (err, content) => {
    if (err) { res.writeHead(404); res.end('Not Found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(content);
  });
}

function openBrowser(url) {
  const { spawn } = require('node:child_process');
  const opts = { detached: true, stdio: 'ignore' };
  try {
    if (process.platform === 'win32') {
      const child = spawn('cmd.exe', ['/c', 'start', '', url], opts);
      child.on('error', () => { try { spawn('explorer.exe', [url], opts).unref(); } catch (e) {} });
      child.unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], opts).unref();
    } else {
      spawn('xdg-open', [url], opts).unref();
    }
  } catch (e) {}
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (!url.pathname.startsWith('/api/')) { serveStatic(req, res, url.pathname); return; }
  try {
    const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
    let matched = false;
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.pattern.exec(url.pathname);
      if (!m) continue;
      matched = true;
      await r.fn(req, res, { params: m.slice(1), query: url.searchParams, body });
      return;
    }
    if (!matched) throw new HttpError(404, '接口不存在');
  } catch (e) {
    if (res.headersSent) return;
    json(res, e.status || 500, { error: e.message || '服务器内部错误', ...(e.extra || {}) });
  }
});

server.listen(PORT, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`颐年预约服务已启动：${url}`);
  if (process.env.NO_BROWSER !== '1') openBrowser(url);
});
