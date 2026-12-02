(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));

  const LOG_META = {
    login: { label: '登录系统', category: 'auth', icon: 'log-in' },
    logout: { label: '退出登录', category: 'auth', icon: 'log-out' },
    register: { label: '提交注册', category: 'auth', icon: 'user-plus' },
    approve: { label: '通过审批', category: 'approval', icon: 'check' },
    reject: { label: '驳回审批', category: 'approval', icon: 'ban' },
    appt_create: { label: '新增预约', category: 'appointment', icon: 'plus' },
    appt_edit: { label: '修改 / 改期', category: 'appointment', icon: 'edit' },
    appt_cancel: { label: '取消预约', category: 'appointment', icon: 'ban' },
    appt_restore: { label: '恢复预约', category: 'appointment', icon: 'refresh' },
    appt_delete: { label: '删除预约', category: 'appointment', icon: 'trash' },
    doctor_delete: { label: '删除医生资格', category: 'approval', icon: 'trash' },
    option_add: { label: '新增配置项', category: 'system', icon: 'plus' },
    option_delete: { label: '删除配置项', category: 'system', icon: 'trash' },
    init: { label: '系统初始化', category: 'system', icon: 'settings' }
  };

  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = (offset = 0) => {
    const d = new Date();
    d.setDate(d.getDate() + offset);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const toMin = (t) => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t || '').trim());
    return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
  };
  const toTime = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
  const fmtRange = (start, duration) => `${start} – ${toTime(toMin(start) + Number(duration))}`;
  const fmtDate = (date) => {
    if (!date) return '—';
    const d = new Date(date + 'T00:00:00');
    if (Number.isNaN(d)) return date;
    return `${d.getMonth() + 1}月${d.getDate()}日 <span>${['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]}</span>`;
  };
  const fmtLogTime = (iso) => {
    const d = new Date(iso);
    if (Number.isNaN(d)) return { date: iso, time: '' };
    return {
      date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
    };
  };

  const PATHS = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5M21 12H9"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/>',
    edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
    trash: '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    check: '<path d="m20 6-11 11-5-5"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    alert: '<path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>',
    info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/>',
    eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
    refresh: '<path d="M21 2v6h-6M3 22v-6h6"/><path d="M3.5 9a9 9 0 0 1 15-3.5L21 8M3 16l2.5 2.5A9 9 0 0 0 20.5 15"/>',
    'user-plus': '<path d="M15 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="8" cy="7" r="4"/><path d="M19 8v6M22 11h-6"/>',
    ban: '<circle cx="12" cy="12" r="9"/><path d="m5.6 5.6 12.8 12.8"/>',
    'check-circle': '<path d="M22 11.1V12a10 10 0 1 1-5.9-9.1"/><path d="m9 11 3 3L22 4"/>',
    'log-in': '<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4M10 17l5-5-5-5M15 12H3"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.09A1.7 1.7 0 0 0 10 3.05V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/>'
  };
  function icon(name, size = 17, extra = '') {
    return `<svg ${extra} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] || PATHS.info}</svg>`;
  }
  const BRAND_SVG = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21c0-5 3-8 8-9-1 5-4 8-8 9z"/><path d="M12 21c0-5-3-8-8-9 1 5 4 8 8 9z"/><path d="M12 21V9"/><circle cx="12" cy="6" r="2.6"/></svg>';

  const state = {
    currentUser: null,
    token: sessionStorage.getItem('yn_token') || '',
    view: 'login',
    loginTab: 'doctor',
    modal: null,
    editingApptId: null,
    pendingAction: null,
    busy: false,
    data: { users: [], appointments: [], logs: [] },
    options: { dept: [], treatment: [] },
    optionInputs: { dept: '', treatment: '' },
    filters: { search: '', status: 'all', doctor: 'all', date: '' },
    logFilters: { search: '', category: 'all' },
    approvalFilter: 'pending',
    availability: { date: todayStr(1), doctor: 'all', resident: '', residentId: '', duration: 30, showBusy: false },
    availabilitySlots: [],
    availLoading: false
  };

  const VIEW_META = {
    'doctor-appts': { title: '我的预约', sub: '管理您的治疗安排' },
    'admin-dashboard': { title: '工作台', sub: '今日运营概览' },
    'admin-appts': { title: '预约管理', sub: '查看并协调全部预约' },
    'admin-approvals': { title: '医生审批', sub: '审核账号与执业资格' },
    'admin-settings': { title: '基础设置', sub: '维护科室与治疗项目选项' },
    'admin-logs': { title: '操作日志', sub: '追溯系统中的每一次变更' }
  };

  async function api(path, opts = {}) {
    const res = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(state.token ? { Authorization: 'Bearer ' + state.token } : {})
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || '请求失败');
      err.status = res.status;
      err.extra = data;
      throw err;
    }
    return data;
  }
  async function refresh() {
    const isAdmin = state.currentUser?.role === 'admin';
    const jobs = [api('/appointments')];
    if (isAdmin) jobs.push(api('/users'), api('/logs'));
    const results = await Promise.all(jobs);
    state.data = {
      appointments: results[0].appointments,
      users: isAdmin ? results[1].users : state.data.users,
      logs: isAdmin ? results[2].logs : state.data.logs
    };
  }
  async function loadOptions() {
    try {
      const r = await api('/options');
      state.options = { dept: r.dept || [], treatment: r.treatment || [] };
    } catch (e) {
      toast('配置加载失败', e.message, 'err');
    }
  }
  const optionNames = (kind) => (state.options[kind] || []).map((o) => o.name);
  const userName = (id) => state.data.users.find((u) => u.id === id)?.name || '未知治疗师';

  function render() {
    $('app').innerHTML = state.currentUser ? renderShell() : renderLogin();
    renderModal();
  }
  function rerender() {
    const active = document.activeElement;
    const id = active && active.id;
    let start = null;
    try { start = active && active.selectionStart; } catch (e) {}
    render();
    if (id) {
      const el = $(id);
      if (el && typeof el.focus === 'function') {
        el.focus();
        if (typeof start === 'number' && typeof el.setSelectionRange === 'function') {
          try { el.setSelectionRange(start, start); } catch (e) {}
        }
      }
    }
  }

  function toast(title, msg, kind = 'ok') {
    const root = $('toast-root');
    if (!root) return;
    const name = kind === 'err' ? 'alert' : kind === 'warn' ? 'info' : 'check-circle';
    const el = document.createElement('div');
    el.className = `toast toast-${kind}`;
    el.innerHTML = `${icon(name, 17)}<div><b>${esc(title)}</b>${msg ? `<span>${esc(msg)}</span>` : ''}</div>`;
    root.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(20px)'; el.style.transition = 'all .25s ease'; }, 3200);
    setTimeout(() => el.remove(), 3500);
  }
  function showError(e) {
    const conflicts = e.extra?.conflicts;
    if (conflicts && conflicts.length) {
      toast('时间冲突', conflicts.map((c) => `${c.date} ${fmtRange(c.startTime, c.duration)} · ${c.doctorName} · ${c.resident}${c.residentId ? '（' + c.residentId.slice(-4) + '）' : ''}`).join('；'), 'err');
    } else {
      toast('操作失败', e.message, 'err');
    }
  }

  function renderLogin() {
    const tab = state.loginTab;
    return `
    <div class="login-page">
      <aside class="login-brand">
        <div class="brand-top">
          <div class="brand-mark">${BRAND_SVG}</div>
          <div class="brand-name">颐年预约<small>YINIAN APPOINTMENT</small></div>
        </div>
        <div class="brand-center">
          <div class="brand-eyebrow">养老机构 · 治疗预约</div>
          <h1 class="brand-title">让每一次照护<br>都有<em>恰当的时间</em></h1>
          <p class="brand-desc">为治疗师与院方打造的轻量化预约系统。冲突自动拦截、时段一目了然、每一步操作都可追溯。</p>
        </div>
        <div class="brand-features">
          <div class="brand-feature"><i></i>双人时间冲突拦截</div>
          <div class="brand-feature"><i></i>治疗时长自由设定</div>
          <div class="brand-feature"><i></i>全流程操作日志</div>
        </div>
        <div class="brand-foot">本地服务 · SQLite 数据库 · 数据仅保存在本机</div>
      </aside>
      <main class="login-main">
        <div class="login-card">
          <div class="login-kicker">Welcome back</div>
          <h2 class="login-h1">登录工作台</h2>
          <p class="login-sub">请选择您的身份入口</p>
          <div class="login-tabs">
            <button class="login-tab ${tab === 'doctor' ? 'active' : ''}" data-action="login-tab" data-tab="doctor">医生端</button>
            <button class="login-tab ${tab === 'admin' ? 'active' : ''}" data-action="login-tab" data-tab="admin">管理员端</button>
          </div>
          <form class="login-form" data-form="login">
            <div class="field"><label for="login-username">登录账号</label><input class="input" id="login-username" name="username" autocomplete="username" placeholder="请输入账号" required /></div>
            <div class="field"><label for="login-password">密码</label><input class="input" id="login-password" name="password" type="password" autocomplete="current-password" placeholder="请输入密码" required /></div>
            <button class="btn btn-primary" type="submit">${icon('log-in', 16)} 进入${tab === 'doctor' ? '医生端' : '管理员端'}</button>
          </form>
          <div class="login-bottom">
            ${tab === 'doctor'
              ? '<span style="color:var(--ink-2);font-size:13px">尚未开通账号？</span><button class="link-btn" data-action="show-register">注册治疗师账号 →</button>'
              : '<span style="color:var(--ink-3);font-size:12px">管理员账号由院方统一分配</span>'}
          </div>
          <div class="demo-box">
            <b>演示账号</b>（本地环境，可直接体验）<br>
            管理员：<code>admin</code> / <code>admin123</code><br>
            医生：<code>wang</code> / <code>123456</code>、<code>chen</code> / <code>123456</code><br>
            待审批：<code>liu</code> / <code>123456</code>
          </div>
        </div>
      </main>
    </div>`;
  }

  function navItem(view, iconName, label, count) {
    return `<button class="nav-item ${state.view === view ? 'active' : ''}" data-action="nav" data-view="${view}">
      ${icon(iconName, 18)}<span>${label}</span>${count ? `<span class="nav-count">${count}</span>` : ''}
    </button>`;
  }
  function renderShell() {
    const u = state.currentUser;
    const meta = VIEW_META[state.view] || VIEW_META['doctor-appts'];
    const pendingCount = state.data.users.filter((x) => x.role === 'doctor' && x.status === 'pending').length;
    const nav = u.role === 'admin'
      ? `${navItem('admin-dashboard', 'grid', '工作台')}
         ${navItem('admin-appts', 'calendar', '预约管理')}
         ${navItem('admin-approvals', 'user-plus', '医生审批', pendingCount)}
         ${navItem('admin-settings', 'settings', '基础设置')}
         ${navItem('admin-logs', 'file', '操作日志')}`
      : `${navItem('doctor-appts', 'calendar', '我的预约')}`;
    const d = new Date();
    return `
    <div class="shell">
      <aside class="sidebar">
        <div class="sidebar-head">
          <div class="sidebar-logo">
            <div class="brand-mark">${BRAND_SVG}</div>
            <div><div class="t">颐年预约</div><div class="s">LOCAL BOOKING SYSTEM</div></div>
          </div>
        </div>
        <nav class="nav">
          <div class="nav-label">${u.role === 'admin' ? '管理中心' : '我的工作台'}</div>
          ${nav}
        </nav>
        <div class="sidebar-foot">
          <div class="sidebar-user">
            <div class="avatar ${u.role === 'admin' ? 'admin' : ''}">${esc(u.name.slice(0, 1))}</div>
            <div style="min-width:0"><div class="name">${esc(u.name)}</div><div class="role">${u.role === 'admin' ? '系统管理员' : esc(u.dept || '治疗师')}</div></div>
          </div>
        </div>
      </aside>
      <div class="main">
        <header class="topbar">
          <div><div class="topbar-title">${meta.title}</div><div class="topbar-sub">${meta.sub}</div></div>
          <div class="topbar-right">
            <span class="date-pill">${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日</span>
            <button class="logout-btn" data-action="logout">${icon('logout', 15)} 退出</button>
          </div>
        </header>
        <main class="content">${renderCurrentView()}</main>
      </div>
    </div>`;
  }
  function renderCurrentView() {
    switch (state.view) {
      case 'admin-dashboard': return renderAdminDashboard();
      case 'admin-appts': return renderAppointmentPage(false);
      case 'admin-approvals': return renderApprovals();
      case 'admin-settings': return renderSettings();
      case 'admin-logs': return renderLogs();
      default: return renderAppointmentPage(true);
    }
  }

  function renderAppointmentPage(isDoctor) {
    const all = state.data.appointments;
    let list = isDoctor ? all.filter((a) => a.doctor_id === state.currentUser.id) : all;
    const f = state.filters;
    if (f.status !== 'all') list = list.filter((a) => a.status === f.status);
    if (f.doctor !== 'all') list = list.filter((a) => a.doctor_id === f.doctor);
    if (f.date) list = list.filter((a) => a.date === f.date);
    if (f.search) {
      const q = f.search.toLowerCase();
      list = list.filter((a) => [a.resident, a.resident_id, a.type, a.notes, a.doctor_name].some((v) => String(v).toLowerCase().includes(q)));
    }
    list.sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time));

    const mine = isDoctor ? all.filter((a) => a.doctor_id === state.currentUser.id) : all;
    const upcoming = mine.filter((a) => a.status === 'booked' && a.date >= todayStr()).length;
    const cancelled = mine.filter((a) => a.status === 'cancelled').length;
    const thisMonth = mine.filter((a) => a.date.slice(0, 7) === todayStr().slice(0, 7)).length;
    const doctors = state.data.users.filter((u) => u.role === 'doctor' && u.status === 'approved');

    return `
      <div class="page-head">
        <div>
          <h1 class="page-title">${isDoctor ? '我的预约' : '预约管理'}</h1>
          <p class="page-desc">${isDoctor ? '查看并管理属于您的全部治疗预约' : '统筹全部治疗师的预约安排，协调时段与老人'}　·　共 ${mine.length} 条记录</p>
        </div>
        <div class="head-actions">
          <button class="btn btn-outline" data-action="show-availability">${icon('eye', 16)} 查看未预约</button>
          <button class="btn btn-primary" data-action="new-appt">${icon('plus', 16)} 新增预约</button>
        </div>
      </div>
      <div class="stats-grid">
        <div class="stat"><div class="stat-label">${isDoctor ? '我的预约总数' : '预约总数'}</div><div class="stat-value">${mine.length}<small>条</small></div><div class="stat-foot">全部历史记录</div></div>
        <div class="stat accent"><div class="stat-label">待进行</div><div class="stat-value">${upcoming}<small>场</small></div><div class="stat-foot">日期在今天及以后</div></div>
        <div class="stat"><div class="stat-label">已取消</div><div class="stat-value">${cancelled}<small>条</small></div><div class="stat-foot">不计入冲突校验</div></div>
        <div class="stat"><div class="stat-label">本月安排</div><div class="stat-value">${thisMonth}<small>场</small></div><div class="stat-foot">按预约日期统计</div></div>
      </div>
      <section class="card">
        <div class="toolbar">
          <div class="search-wrap">${icon('search', 16)}<input id="search-input" class="input" placeholder="搜索老人、项目或治疗师…" value="${esc(f.search)}" /></div>
          ${isDoctor ? '' : `<select id="filter-doctor" class="select"><option value="all">全部治疗师</option>${doctors.map((d) => `<option value="${d.id}" ${f.doctor === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select>`}
          <select id="filter-status" class="select">
            <option value="all" ${f.status === 'all' ? 'selected' : ''}>全部状态</option>
            <option value="booked" ${f.status === 'booked' ? 'selected' : ''}>已预约</option>
            <option value="cancelled" ${f.status === 'cancelled' ? 'selected' : ''}>已取消</option>
          </select>
          <input id="filter-date" class="input" type="date" style="width:auto;min-height:38px" value="${esc(f.date)}" />
        </div>
        ${list.length ? `
        <div class="table-wrap"><table>
          <thead><tr><th>预约日期</th><th>治疗时段</th><th>老人 / 项目</th>
          ${isDoctor ? '' : '<th>治疗师</th>'}
          <th>时长</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${list.map((a) => appointmentRow(a, isDoctor)).join('')}</tbody>
        </table></div>
        <div class="table-foot">显示 ${list.length} 条记录${f.search || f.status !== 'all' || f.date || f.doctor !== 'all' ? '（已应用筛选）' : ''}</div>`
        : emptyState('booking', '暂无符合条件的预约', isDoctor ? '点击「新增预约」安排第一场治疗。' : '调整筛选条件，或新增一条预约记录。',
            '<button class="btn btn-primary" data-action="new-appt">新增预约</button>')}
      </section>`;
  }

  function appointmentRow(a, isDoctor) {
    const cancelled = a.status === 'cancelled';
    return `<tr>
      <td class="td-date" data-label="预约日期"><b>${fmtDate(a.date)}</b><span>${a.date}</span></td>
      <td class="td-time" data-label="治疗时段">${fmtRange(a.start_time, a.duration)}</td>
      <td data-label="老人 / 项目"><div class="td-strong ${cancelled ? 'strike' : ''}">${esc(a.resident)}</div><div class="td-id">${a.resident_id ? `身份证 ${esc(a.resident_id)}` : '未登记身份证'}</div><div class="td-muted">${esc(a.type)}${a.notes ? ` · ${esc(a.notes.slice(0, 18))}${a.notes.length > 18 ? '…' : ''}` : ''}</div></td>
      ${isDoctor ? '' : `<td data-label="治疗师">${esc(a.doctor_name || userName(a.doctor_id))}</td>`}
      <td data-label="时长"><span class="badge badge-muted">${a.duration} 分钟</span></td>
      <td data-label="状态"><span class="badge ${cancelled ? 'badge-danger' : 'badge-ok'}">${cancelled ? '已取消' : '已预约'}</span></td>
      <td class="row-actions-cell" data-label="操作"><div class="row-actions">
        <button class="btn btn-xs btn-outline" data-action="edit-appt" data-id="${a.id}" title="编辑 / 改期">${icon('edit', 13)}</button>
        <button class="btn btn-xs ${cancelled ? 'btn-outline' : 'btn-danger'}" data-action="${cancelled ? 'restore-appt' : 'cancel-appt'}" data-id="${a.id}" title="${cancelled ? '恢复预约' : '取消预约'}">${icon(cancelled ? 'refresh' : 'ban', 13)}</button>
        <button class="btn btn-xs btn-outline" data-action="delete-appt" data-id="${a.id}" title="删除记录">${icon('trash', 13)}</button>
      </div></td>
    </tr>`;
  }
  function emptyState(iconName, title, desc, action) {
    return `<div class="empty"><div class="empty-icon">${icon(iconName, 28)}</div><div class="empty-title">${title}</div><p class="empty-desc">${desc}</p>${action || ''}</div>`;
  }

  function renderAdminDashboard() {
    const appts = state.data.appointments;
    const users = state.data.users;
    const booked = appts.filter((a) => a.status === 'booked');
    const today = booked.filter((a) => a.date === todayStr()).sort((a, b) => a.start_time.localeCompare(b.start_time));
    const upcoming = booked.filter((a) => a.date > todayStr()).sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time)).slice(0, 5);
    const depts = optionNames('dept');
    const treatments = optionNames('treatment');
    return `
      <div class="page-head">
        <div><h1 class="page-title">工作台</h1><p class="page-desc">${esc(state.currentUser.name)}，欢迎回来。以下是院内的预约概况。</p></div>
        <div class="head-actions"><button class="btn btn-primary" data-action="new-appt">${icon('plus', 16)} 新增预约</button></div>
      </div>
      <div class="stats-grid">
        <div class="stat"><div class="stat-label">今日预约</div><div class="stat-value">${today.length}<small>场</small></div><div class="stat-foot">${todayStr()}</div></div>
        <div class="stat accent"><div class="stat-label">有效预约</div><div class="stat-value">${booked.length}<small>条</small></div><div class="stat-foot">不含已取消记录</div></div>
        <div class="stat"><div class="stat-label">治疗项目</div><div class="stat-value">${treatments.length}<small>项</small></div><div class="stat-foot">管理员统一配置</div></div>
        <div class="stat"><div class="stat-label">在册治疗师</div><div class="stat-value">${users.filter((u) => u.role === 'doctor' && u.status === 'approved').length}<small>人</small></div><div class="stat-foot">已通过审批</div></div>
      </div>
      <div class="split-2">
        <section class="card">
          <div class="panel-head"><h2 class="panel-title">今日预约安排</h2><button class="link-btn" data-action="nav" data-view="admin-appts">查看全部 →</button></div>
          <div class="panel-body">
            ${today.length ? `<ul class="list">${today.map((a) => `
              <li class="list-item">
                <div class="avatar" style="width:34px;height:34px;font-size:12px">${icon('clock', 15)}</div>
                <div class="list-main"><div class="list-title">${esc(a.resident)} · ${esc(a.type)}</div><div class="list-meta">${esc(a.doctor_name)} · ${a.duration} 分钟${a.resident_id ? ' · ' + esc(a.resident_id) : ''}</div></div>
                <div class="list-side"><span class="badge badge-brand">${fmtRange(a.start_time, a.duration)}</span></div>
              </li>`).join('')}</ul>` : emptyState('calendar', '今日暂无预约', '可以使用「新增预约」安排今天的治疗。')}
          </div>
        </section>
        <section class="card">
          <div class="panel-head"><h2 class="panel-title">后续预约</h2><button class="link-btn" data-action="nav" data-view="admin-appts">查看全部 →</button></div>
          <div class="panel-body">
            ${upcoming.length ? `<ul class="list">${upcoming.map((a) => `
              <li class="list-item">
                <div class="avatar admin" style="width:34px;height:34px;font-size:12px">${icon('calendar', 15)}</div>
                <div class="list-main"><div class="list-title">${esc(a.resident)} · ${esc(a.type)}</div><div class="list-meta">${a.date} · ${esc(a.doctor_name)} · ${esc(a.resident_id || '未登记身份证')}</div></div>
                <div class="list-side"><span class="badge badge-brand">${fmtRange(a.start_time, a.duration)}</span></div>
              </li>`).join('')}</ul>` : emptyState('clock', '暂无后续预约', '新的安排会显示在预约管理与工作台中。')}
          </div>
        </section>
      </div>
      <section class="card">
        <div class="panel-head"><h2 class="panel-title">基础配置</h2><button class="link-btn" data-action="nav" data-view="admin-settings">前往设置 →</button></div>
        <div class="panel-body config-overview">
          <div><span class="config-label">已设科室（${depts.length}）</span><div class="chip-row">${depts.map((d) => `<span class="chip">${esc(d)}</span>`).join('') || '<span class="td-muted">暂无</span>'}</div></div>
          <div><span class="config-label">治疗项目（${treatments.length}）</span><div class="chip-row">${treatments.map((t) => `<span class="chip alt">${esc(t)}</span>`).join('') || '<span class="td-muted">暂无</span>'}</div></div>
        </div>
      </section>`;
  }

  function renderApprovals() {
    const users = state.data.users.filter((u) => u.role === 'doctor');
    const f = state.approvalFilter;
    const list = f === 'all' ? users : users.filter((u) => u.status === f);
    return `
      <div class="page-head"><div><h1 class="page-title">医生审批</h1><p class="page-desc">医生注册后需管理员通过，方可进入医生端。</p></div></div>
      <section class="card">
        <div class="toolbar"><div class="toolbar-spacer"></div>
          <select id="approval-filter" class="select">
            <option value="pending" ${f === 'pending' ? 'selected' : ''}>待审批</option>
            <option value="approved" ${f === 'approved' ? 'selected' : ''}>已通过</option>
            <option value="rejected" ${f === 'rejected' ? 'selected' : ''}>已驳回</option>
            <option value="all" ${f === 'all' ? 'selected' : ''}>全部医生</option>
          </select>
        </div>
        ${list.length ? `<div class="table-wrap"><table>
          <thead><tr><th>医生</th><th>科室</th><th>联系方式</th><th>申请时间</th><th>状态</th><th style="text-align:right">操作</th></tr></thead>
          <tbody>${list.map((u) => `<tr>
            <td data-label="医生"><div class="td-strong">${esc(u.name)}</div><div class="td-muted">账号：${esc(u.username)}</div></td>
            <td data-label="科室">${esc(u.dept || '—')}</td>
            <td data-label="联系方式" class="td-muted">${esc(u.phone || '—')}</td>
            <td data-label="申请时间" class="td-muted td-date">${fmtLogTime(u.created_at).date}</td>
            <td data-label="状态"><span class="badge ${u.status === 'approved' ? 'badge-ok' : u.status === 'pending' ? 'badge-warn' : 'badge-danger'}">${u.status === 'approved' ? '已通过' : u.status === 'pending' ? '待审批' : '已驳回'}</span></td>
            <td class="row-actions-cell" data-label="操作"><div class="row-actions">
              ${u.status === 'pending' ? `
                <button class="btn btn-xs btn-primary" data-action="approve-doctor" data-id="${u.id}">${icon('check', 13)} 通过</button>
                <button class="btn btn-xs btn-danger" data-action="reject-doctor" data-id="${u.id}">${icon('ban', 13)} 驳回</button>`
                : `<button class="btn btn-xs btn-outline" data-action="${u.status === 'approved' ? 'reject-doctor' : 'approve-doctor'}" data-id="${u.id}">${u.status === 'approved' ? '停用账号' : '重新通过'}</button>`}
              <button class="btn btn-xs btn-danger" data-action="delete-doctor" data-id="${u.id}" title="永久删除医生账号">删除资格</button>
            </div></td>
          </tr>`).join('')}</tbody>
        </table></div>` : emptyState('users', '这里还没有医生', '医生注册后会出现在待审批列表中。')}
      </section>`;
  }

  function renderSettings() {
    const panel = (kind, title, desc) => {
      const items = state.options[kind] || [];
      return `<section class="card">
        <div class="panel-head"><h2 class="panel-title">${title}</h2><span class="badge badge-muted">${items.length} 项</span></div>
        <div class="panel-body">
          <p class="page-desc" style="margin:14px 0 18px">${desc}</p>
          <div class="option-add">
            <input class="input" id="opt-${kind}" data-kind="${kind}" placeholder="输入新的${title}" value="${esc(state.optionInputs[kind] || '')}" maxlength="30" />
            <button class="btn btn-primary" data-action="add-option" data-kind="${kind}">${icon('plus', 15)} 添加</button>
          </div>
          <div class="option-list">
            ${items.length ? items.map((o) => `<div class="option-item">
              <span>${esc(o.name)}</span>
              <button class="btn btn-xs btn-danger" data-action="delete-option" data-kind="${kind}" data-id="${o.id}" title="删除该项">${icon('trash', 13)}</button>
            </div>`).join('') : '<div class="td-muted" style="padding:14px 0">暂无配置项</div>'}
          </div>
          <div class="hint" style="margin-top:14px">已被医生或预约使用的项目无法删除，需先移除相关记录。</div>
        </div>
      </section>`;
    };
    return `
      <div class="page-head"><div><h1 class="page-title">基础设置</h1><p class="page-desc">科室与治疗项目由管理员统一维护，医生注册与预约时只能选择已配置的选项。</p></div></div>
      <div class="split-2">
        ${panel('dept', '科室设置', '医生注册时只能从以下科室中选择。')}
        ${panel('treatment', '治疗项目设置', '新增预约时只能从以下治疗项目中选择。')}
      </div>`;
  }

  function renderLogs() {
    const f = state.logFilters;
    let logs = state.data.logs;
    if (f.category !== 'all') logs = logs.filter((l) => (LOG_META[l.action]?.category || 'system') === f.category);
    if (f.search) {
      const q = f.search.toLowerCase();
      logs = logs.filter((l) => [l.user_name, l.details, LOG_META[l.action]?.label, l.action].some((v) => String(v || '').toLowerCase().includes(q)));
    }
    return `
      <div class="page-head"><div><h1 class="page-title">操作日志</h1><p class="page-desc">记录登录、审批与预约的每一次新增、修改和删除。共 ${state.data.logs.length} 条。</p></div></div>
      <section class="card">
        <div class="toolbar">
          <div class="search-wrap">${icon('search', 16)}<input id="log-search" class="input" placeholder="搜索操作人或内容…" value="${esc(f.search)}" /></div>
          <select id="log-category" class="select">
            <option value="all">全部类型</option>
            <option value="auth" ${f.category === 'auth' ? 'selected' : ''}>账号与安全</option>
            <option value="approval" ${f.category === 'approval' ? 'selected' : ''}>医生审批</option>
            <option value="appointment" ${f.category === 'appointment' ? 'selected' : ''}>预约操作</option>
            <option value="system" ${f.category === 'system' ? 'selected' : ''}>系统</option>
          </select>
        </div>
        ${logs.length ? `<div class="table-wrap"><table>
          <thead><tr><th>时间</th><th>操作人</th><th>操作类型</th><th>详情</th></tr></thead>
          <tbody>${logs.map((l) => { const t = fmtLogTime(l.ts); return `<tr>
            <td class="log-time" data-label="时间">${t.date}<span>${t.time}</span></td>
            <td data-label="操作人"><div class="td-strong">${esc(l.user_name)}</div><div class="td-muted">${l.user_role === 'admin' ? '管理员' : l.user_role === 'doctor' ? '医生' : l.user_role === 'system' ? '系统' : '访客'}</div></td>
            <td data-label="操作类型"><span class="badge ${l.action.startsWith('appt') ? 'badge-brand' : l.action === 'login' ? 'badge-ok' : 'badge-muted'} log-action">${esc(LOG_META[l.action]?.label || l.action)}</span></td>
            <td class="log-detail" data-label="详情">${esc(l.details)}</td>
          </tr>`; }).join('')}</tbody>
        </table></div><div class="table-foot">显示 ${logs.length} 条日志（最新在前）</div>`
        : emptyState('file', '没有匹配的日志', '尝试更换筛选条件。')}
      </section>`;
  }

  function renderModal() {
    const root = $('modal-root');
    if (!state.modal) { root.innerHTML = ''; return; }
    let html = '';
    if (state.modal.type === 'register') html = renderRegisterModal();
    else if (state.modal.type === 'appt') html = renderApptModal();
    else if (state.modal.type === 'availability') html = renderAvailabilityModal();
    else if (state.modal.type === 'confirm') html = renderConfirmModal();
    root.innerHTML = `<div class="modal-overlay" data-action="overlay">${html}</div>`;
    if (state.modal.type === 'appt') scheduleConflictCheck();
  }
  function modalShell(title, desc, body, foot, wide) {
    return `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><div><h2 class="modal-title">${title}</h2>${desc ? `<p class="modal-desc">${desc}</p>` : ''}</div>
        <button class="modal-close" data-action="close-modal" aria-label="关闭">${icon('x', 16)}</button></div>
      <div class="modal-body">${body}</div>
      ${foot ? `<div class="modal-foot">${foot}</div>` : ''}
    </div>`;
  }
  function renderRegisterModal() {
    return modalShell('注册治疗师账号', '提交后需管理员审批通过，才能进入医生端。', `
      <form id="register-form" data-form="register">
        <div class="form-grid">
          <div class="field"><label>姓名<span class="req">*</span></label><input class="input" id="reg-name" required placeholder="请输入真实姓名" /></div>
          <div class="field"><label>登录账号<span class="req">*</span></label><input class="input" id="reg-username" required placeholder="用于登录的唯一账号" /></div>
          <div class="field"><label>密码<span class="req">*</span></label><input class="input" id="reg-password" type="password" required minlength="4" placeholder="至少 4 位" /></div>
          <div class="field"><label>确认密码<span class="req">*</span></label><input class="input" id="reg-password2" type="password" required minlength="4" placeholder="再次输入密码" /></div>
          <div class="field"><label>所属科室<span class="req">*</span></label><select class="select" id="reg-dept" required><option value="">请选择科室</option>${optionNames('dept').map((d) => `<option value="${esc(d)}">${esc(d)}</option>`).join('')}</select></div>
          <div class="field"><label>联系电话</label><input class="input" id="reg-phone" placeholder="选填" /></div>
        </div>
        <div class="warning-box" style="margin-top:20px">${icon('info', 16)}<span>注册申请提交后状态为「待审批」。管理员在 <b>医生审批</b> 页面通过后，您即可使用账号登录医生端。</span></div>
      </form>`,
      '<button class="btn btn-outline" data-action="close-modal">取消</button><button class="btn btn-primary" type="submit" form="register-form">提交注册申请</button>');
  }
  function renderApptModal() {
    const editing = state.editingApptId ? state.data.appointments.find((a) => a.id === state.editingApptId) : null;
    const pre = state.modal.prefill || {};
    const isAdmin = state.currentUser.role === 'admin';
    const doctors = state.data.users.filter((u) => u.role === 'doctor' && u.status === 'approved');
    const doctorId = isAdmin ? (editing?.doctor_id || pre.doctorId || '') : state.currentUser.id;
    const duration = editing?.duration || pre.duration || 30;
    const presets = [30, 45, 60];
    const isPreset = presets.includes(duration);
    const defDate = editing?.date || pre.date || todayStr(1);
    const defStart = editing?.start_time || pre.startTime || '09:00';
    return modalShell(editing ? '编辑预约' : '新增预约', editing ? '可修改时段、项目与备注；保存前会自动检查时间冲突。' : '需填写老人姓名与身份证以区分重名；系统将自动拦截时间冲突。', `
      <form id="appt-form" data-form="appt">
        <div class="form-grid">
          <div class="field ${isAdmin ? '' : 'form-col-full'}">
            <label>治疗师<span class="req">*</span></label>
            ${isAdmin
              ? `<select class="select" id="appt-doctor" required><option value="">请选择治疗师</option>${doctors.map((d) => `<option value="${d.id}" ${doctorId === d.id ? 'selected' : ''}>${esc(d.name)} · ${esc(d.dept)}</option>`).join('')}</select>`
              : `<input class="input" value="${esc(state.currentUser.name)}（${esc(state.currentUser.dept || '治疗师')}）" disabled /><input type="hidden" id="appt-doctor" value="${state.currentUser.id}" />`}
          </div>
          <div class="field"><label>老人姓名<span class="req">*</span></label><input class="input" id="appt-resident" required maxlength="30" placeholder="请输入入住老人姓名" value="${esc(editing?.resident || pre.resident || '')}" /></div>
          <div class="field"><label>老人身份证<span class="req">*</span></label><input class="input" id="appt-resident-id" required maxlength="18" placeholder="15 位或 18 位身份证号" value="${esc(editing?.resident_id || pre.residentId || '')}" /></div>
          <div class="field form-col-full"><label>治疗项目<span class="req">*</span></label><select class="select" id="appt-type" required><option value="">请选择治疗项目</option>${optionNames('treatment').map((t) => `<option value="${esc(t)}" ${(editing?.type || pre.type) === t ? 'selected' : ''}>${esc(t)}</option>`).join('')}</select></div>
          <div class="field"><label>预约日期<span class="req">*</span></label><input class="input" id="appt-date" type="date" required value="${defDate}" /></div>
          <div class="field"><label>开始时间<span class="req">*</span></label><input class="input" id="appt-start" type="time" required value="${defStart}" /></div>
          <div class="field form-col-full"><label>治疗时长<span class="req">*</span></label>
            <div class="duration-row">
              ${presets.map((p) => `<label class="duration-chip"><input type="radio" name="durationPreset" value="${p}" ${isPreset && duration === p ? 'checked' : ''} /><span>${p} 分钟</span></label>`).join('')}
              <div class="duration-custom"><input class="input" id="appt-custom" type="number" min="5" max="480" placeholder="自定义" value="${isPreset ? '' : duration}" /><span class="hint">分钟</span></div>
            </div>
            <div class="hint">内置 30 / 45 / 60 分钟，也可输入任意时长（5–480 分钟）。</div>
          </div>
          <div class="field form-col-full"><label>备注</label><textarea class="input" id="appt-notes" placeholder="治疗说明、注意事项等（选填）">${esc(editing?.notes || '')}</textarea></div>
        </div>
        <div id="conflict-hint" style="margin-top:18px"></div>
      </form>`,
      `<button class="btn btn-outline" data-action="close-modal">取消</button><button class="btn btn-primary" id="appt-submit-btn" type="submit" form="appt-form">${icon('check', 15)} ${editing ? '保存修改' : '确认新增'}</button>`);
  }
  function renderConfirmModal() {
    const p = state.pendingAction || {};
    return modalShell(p.title || '请确认', '', `
      <div class="warning-box ${p.danger ? 'danger' : ''}">${icon('alert', 17)}<span>${p.desc || ''}</span></div>`,
      `<button class="btn btn-outline" data-action="close-modal">取消</button><button class="btn ${p.danger ? 'btn-danger' : 'btn-primary'}" data-action="confirm-pending">${p.confirmLabel || '确认'}</button>`);
  }
  function renderAvailabilityModal() {
    const av = state.availability;
    const doctors = state.data.users.filter((u) => u.role === 'doctor' && u.status === 'approved');
    const slots = state.availabilitySlots;
    const availableCount = slots.filter((s) => !s.busy).length;
    const visible = slots.filter((s) => !s.busy || av.showBusy);
    return modalShell('查看未预约时段', '筛选日期与条件后，自动排除已被占用的时段；点击空档可直接新建预约。', `
      <div class="slot-toolbar">
        <div class="field"><label>日期</label><input class="input" id="avail-date" type="date" value="${av.date}" /></div>
        <div class="field"><label>治疗师</label><select class="select" id="avail-doctor"><option value="all">全部治疗师</option>${doctors.map((d) => `<option value="${d.id}" ${av.doctor === d.id ? 'selected' : ''}>${esc(d.name)}</option>`).join('')}</select></div>
        <div class="field"><label>老人姓名（可选）</label><input class="input" id="avail-resident" placeholder="按姓名筛选" value="${esc(av.resident)}" /></div>
        <div class="field"><label>老人身份证（可选）</label><input class="input" id="avail-resident-id" maxlength="18" placeholder="按证件号区分重名" value="${esc(av.residentId)}" /></div>
        <div class="field"><label>预计时长</label><select class="select" id="avail-duration">
          ${[30, 45, 60, 90].map((d) => `<option value="${d}" ${av.duration === d ? 'selected' : ''}>${d} 分钟</option>`).join('')}
        </select></div>
        <label style="display:flex;align-items:center;gap:7px;padding-bottom:11px;font-size:12.5px;color:var(--ink-2);cursor:pointer">
          <input type="checkbox" id="avail-show-busy" ${av.showBusy ? 'checked' : ''} /> 同时显示已占用
        </label>
      </div>
      <div class="slot-summary">
        <span>在 <b>${av.date}</b> 的 08:00–18:00 范围内，按 <b>${av.duration} 分钟</b>计算，符合条件的空档共 <b>${availableCount}</b> 个；已占用时段按实际起止时间显示。</span>
        <span class="legend"><i style="background:var(--ok-soft);border:1px solid #bcd8c7"></i>可预约</span>
        <span class="legend"><i style="background:var(--surface-3);border:1px solid var(--line-2)"></i>已占用</span>
      </div>
      <div class="slot-grid">${state.availLoading ? '<div style="grid-column:1/-1;text-align:center;padding:30px;color:var(--ink-3)">正在计算空档…</div>' : visible.map((s) => `
        <div class="slot ${s.busy ? 'busy' : 'available'}" ${s.busy ? '' : `data-action="apply-slot" data-start="${s.start}"`} title="${s.busy ? esc(s.reason) : '点击使用该时段新建预约'}">
          <div class="slot-time">${s.start}<small>–${s.end}</small></div>
          <div class="slot-reason">${s.busy ? esc(s.reason) : `时长 ${av.duration} 分钟`}</div>
          ${s.busy ? '' : '<span class="slot-tag">可预约</span>'}
        </div>`).join('') || `<div style="grid-column:1/-1">${emptyState('clock', '没有可预约时段', '该日期在所选条件下的时段均已排满，请尝试更换日期或治疗师。')}</div>`}</div>`,
      '<button class="btn btn-outline" data-action="close-modal">关闭</button>', true);
  }

  function readApptForm() {
    const custom = parseInt($('appt-custom')?.value, 10);
    const preset = document.querySelector('input[name="durationPreset"]:checked')?.value;
    return {
      doctorId: $('appt-doctor')?.value || '',
      resident: ($('appt-resident')?.value || '').trim(),
      residentId: ($('appt-resident-id')?.value || '').trim().toUpperCase(),
      type: ($('appt-type')?.value || '').trim(),
      date: $('appt-date')?.value || '',
      startTime: $('appt-start')?.value || '',
      duration: custom > 0 ? custom : parseInt(preset || '0', 10),
      notes: ($('appt-notes')?.value || '').trim()
    };
  }
  let conflictSeq = 0;
  let conflictTimer = null;
  function scheduleConflictCheck() {
    clearTimeout(conflictTimer);
    conflictTimer = setTimeout(runConflictCheck, 180);
  }
  async function runConflictCheck() {
    const seq = ++conflictSeq;
    const box = $('conflict-hint');
    const btn = $('appt-submit-btn');
    if (!box || !btn) return;
    const f = readApptForm();
    if (!f.doctorId || !f.resident || !f.residentId || !f.date || !f.startTime || !f.duration) {
      box.innerHTML = ''; btn.disabled = false; return;
    }
    try {
      const r = await api('/appointments/check', { method: 'POST', body: { ...f, excludeId: state.editingApptId || '' } });
      if (seq !== conflictSeq || !$('conflict-hint')) return;
      if (r.conflicts.length) {
        btn.disabled = true;
        box.innerHTML = `<div class="warning-box danger">${icon('alert', 16)}<span><b>检测到时间冲突，无法提交。</b><br>${r.conflicts.map((c) => `· ${esc(c.reason)}：${esc(c.date)} ${fmtRange(c.startTime, c.duration)} · ${esc(c.doctorName)} · ${esc(c.resident)}（${esc(c.residentId || '未登记证件')} · ${esc(c.type)}）`).join('<br>')}<br>请调整日期、时间或时长。</span></div>`;
      } else {
        btn.disabled = false;
        box.innerHTML = `<div class="warning-box ok">${icon('check-circle', 16)}<span>该时段无治疗师或老人时间冲突，可以提交。</span></div>`;
      }
    } catch (e) {}
  }
  async function loadAvailability() {
    state.availLoading = true;
    renderModal();
    const q = new URLSearchParams({
      date: state.availability.date,
      doctor: state.availability.doctor,
      resident: state.availability.resident,
      residentId: state.availability.residentId,
      duration: String(state.availability.duration)
    });
    try {
      const r = await api('/availability?' + q.toString());
      state.availabilitySlots = r.slots;
    } catch (e) {
      toast('加载失败', e.message, 'err');
      state.availabilitySlots = [];
    }
    state.availLoading = false;
    if (state.modal?.type === 'availability') renderModal();
  }

  async function doLogin(form) {
    if (state.busy) return;
    state.busy = true;
    try {
      const r = await api('/login', {
        method: 'POST',
        body: { username: form.username.value.trim(), password: form.password.value, entry: state.loginTab }
      });
      state.token = r.token;
      sessionStorage.setItem('yn_token', r.token);
      state.currentUser = r.user;
      state.view = r.user.role === 'admin' ? 'admin-dashboard' : 'doctor-appts';
      state.filters = { search: '', status: 'all', doctor: 'all', date: '' };
      await refresh();
      render();
      toast('登录成功', `欢迎回来，${r.user.name}`);
    } catch (e) { showError(e); }
    state.busy = false;
  }
  async function doLogout() {
    try { await api('/logout', { method: 'POST' }); } catch (e) {}
    state.token = '';
    sessionStorage.removeItem('yn_token');
    state.currentUser = null;
    state.view = 'login';
    state.data = { users: [], appointments: [], logs: [] };
    render();
  }
  async function submitRegister() {
    if (state.busy) return;
    state.busy = true;
    try {
      await api('/register', {
        method: 'POST',
        body: {
          name: $('reg-name').value.trim(),
          username: $('reg-username').value.trim(),
          password: $('reg-password').value,
          confirm: $('reg-password2').value,
          dept: $('reg-dept').value.trim(),
          phone: $('reg-phone').value.trim()
        }
      });
      state.modal = null;
      render();
      toast('提交成功', '账号已创建，请等待管理员审批后登录');
    } catch (e) { showError(e); }
    state.busy = false;
  }
  async function submitAppt() {
    if (state.busy) return;
    const data = readApptForm();
    if (!data.doctorId || !data.resident || !data.residentId || !data.type || !data.date || !data.startTime || !data.duration) {
      toast('信息不完整', '请完整填写必填项并设置治疗时长', 'err'); return;
    }
    state.busy = true;
    try {
      if (state.editingApptId) {
        await api('/appointments/' + state.editingApptId, { method: 'PUT', body: data });
        toast('保存成功', '预约已更新');
      } else {
        await api('/appointments', { method: 'POST', body: data });
        toast('新增成功', '预约已创建');
      }
      state.modal = null;
      state.editingApptId = null;
      await refresh();
      render();
    } catch (e) { showError(e); }
    state.busy = false;
  }
  async function setApptStatus(id, status) {
    try {
      await api('/appointments/' + id + '/status', { method: 'PATCH', body: { status } });
      await refresh(); render();
      toast(status === 'cancelled' ? '已取消' : '已恢复', '预约状态已更新', status === 'cancelled' ? 'warn' : 'ok');
    } catch (e) { showError(e); }
  }
  async function deleteAppt(id) {
    try {
      await api('/appointments/' + id, { method: 'DELETE' });
      state.modal = null; state.pendingAction = null;
      await refresh(); render();
      toast('已删除', '预约记录已移除', 'warn');
    } catch (e) { showError(e); }
  }
  async function setDoctorStatus(id, status) {
    try {
      await api('/users/' + id + '/status', { method: 'POST', body: { status } });
      state.modal = null; state.pendingAction = null;
      await refresh(); render();
      toast(status === 'approved' ? '审批通过' : '已驳回', status === 'approved' ? '医生账号已激活' : '账号已标记为未通过', status === 'approved' ? 'ok' : 'warn');
    } catch (e) { showError(e); }
  }
  async function deleteDoctor(id) {
    try {
      await api('/users/' + id, { method: 'DELETE' });
      state.modal = null; state.pendingAction = null;
      await refresh(); render();
      toast('已永久删除', '医生账号及其预约记录已移除', 'warn');
    } catch (e) { showError(e); }
  }
  async function addOptionItem(kind, name) {
    try {
      await api('/options/' + kind, { method: 'POST', body: { name } });
      state.optionInputs[kind] = '';
      await loadOptions(); render();
      toast('添加成功', `「${name}」已加入可选列表`);
    } catch (e) { showError(e); }
  }
  async function removeOptionItem(kind, id) {
    try {
      await api('/options/' + kind + '/' + id, { method: 'DELETE' });
      state.modal = null; state.pendingAction = null;
      await loadOptions(); render();
      toast('已删除', '配置项已移除', 'warn');
    } catch (e) { showError(e); }
  }

  document.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    const id = target.dataset.id;
    if (action === 'overlay') { if (e.target === target) { state.modal = null; renderModal(); } return; }
    if (action === 'close-modal') { state.modal = null; state.editingApptId = null; renderModal(); return; }
    if (action === 'login-tab') { state.loginTab = target.dataset.tab; render(); return; }
    if (action === 'show-register') { state.modal = { type: 'register' }; renderModal(); return; }
    if (action === 'logout') { doLogout(); return; }
    if (action === 'nav') { state.view = target.dataset.view; render(); return; }
    if (action === 'new-appt') {
      state.editingApptId = null; state.modal = { type: 'appt', prefill: {} }; renderModal(); return;
    }
    if (action === 'edit-appt') {
      state.editingApptId = id; state.modal = { type: 'appt' }; renderModal(); return;
    }
    if (action === 'cancel-appt') { setApptStatus(id, 'cancelled'); return; }
    if (action === 'restore-appt') { setApptStatus(id, 'booked'); return; }
    if (action === 'delete-appt') {
      const a = state.data.appointments.find((x) => x.id === id);
      if (!a) return;
      state.pendingAction = {
        title: '删除预约记录', danger: true, confirmLabel: '确认删除',
        desc: `将永久删除 <b>${esc(a.resident)}</b> 于 <b>${a.date} ${a.start_time}</b> 的预约记录，此操作不可撤销。`,
        run: () => deleteAppt(id)
      };
      state.modal = { type: 'confirm' }; renderModal(); return;
    }
    if (action === 'confirm-pending') {
      const run = state.pendingAction?.run;
      state.pendingAction = null; state.modal = null;
      if (run) run(); else render();
      return;
    }
    if (action === 'approve-doctor' || action === 'reject-doctor') {
      const u = state.data.users.find((x) => x.id === id);
      if (!u) return;
      const approve = action === 'approve-doctor';
      state.pendingAction = {
        title: approve ? '通过医生注册' : '驳回医生注册',
        danger: !approve, confirmLabel: approve ? '确认通过' : '确认驳回',
        desc: approve
          ? `通过后 <b>${esc(u.name)}</b> 将能够登录医生端并管理自己的预约。`
          : `驳回后 <b>${esc(u.name)}</b> 将无法登录医生端，可在列表中重新通过。`,
        run: () => setDoctorStatus(id, approve ? 'approved' : 'rejected')
      };
      state.modal = { type: 'confirm' }; renderModal(); return;
    }
    if (action === 'delete-doctor') {
      const u = state.data.users.find((x) => x.id === id);
      if (!u) return;
      state.pendingAction = {
        title: '永久删除医生资格', danger: true, confirmLabel: '永久删除',
        desc: `将永久删除 <b>${esc(u.name)}</b>（账号 ${esc(u.username)}）的账号，其登录会话与全部预约记录也会一并移除，账号将无法再登录且不可恢复。`,
        run: () => deleteDoctor(id)
      };
      state.modal = { type: 'confirm' }; renderModal(); return;
    }
    if (action === 'add-option') {
      const kind = target.dataset.kind;
      const input = $('opt-' + kind);
      const name = (input?.value || '').trim();
      if (!name) { toast('请输入名称', '配置项名称不能为空', 'err'); input?.focus(); return; }
      addOptionItem(kind, name); return;
    }
    if (action === 'delete-option') {
      const kind = target.dataset.kind;
      const item = (state.options[kind] || []).find((o) => o.id === id);
      if (!item) return;
      state.pendingAction = {
        title: '删除配置项', danger: true, confirmLabel: '确认删除',
        desc: `删除后注册或新增预约时将无法再选择 <b>${esc(item.name)}</b>。已被使用的配置项无法删除。`,
        run: () => removeOptionItem(kind, id)
      };
      state.modal = { type: 'confirm' }; renderModal(); return;
    }
    if (action === 'show-availability') {
      state.availability = { date: todayStr(1), doctor: 'all', resident: '', residentId: '', duration: 30, showBusy: false };
      state.modal = { type: 'availability' }; state.availabilitySlots = [];
      renderModal(); loadAvailability(); return;
    }
    if (action === 'apply-slot') {
      const pre = { date: state.availability.date, startTime: target.dataset.start, doctorId: state.availability.doctor === 'all' ? '' : state.availability.doctor, resident: state.availability.resident, residentId: state.availability.residentId, duration: state.availability.duration };
      state.editingApptId = null; state.modal = { type: 'appt', prefill: pre }; renderModal(); return;
    }
  });

  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!form.dataset || !form.dataset.form) return;
    e.preventDefault();
    if (form.dataset.form === 'login') doLogin(form);
    else if (form.dataset.form === 'register') submitRegister();
    else if (form.dataset.form === 'appt') submitAppt();
  });

  let searchTimer = null;
  let availTimer = null;
  document.addEventListener('input', (e) => {
    const t = e.target;
    if (t.id === 'appt-custom') {
      document.querySelectorAll('input[name="durationPreset"]').forEach((r) => { r.checked = false; });
      scheduleConflictCheck(); return;
    }
    if (t.id === 'log-search') { state.logFilters.search = t.value; clearTimeout(searchTimer); searchTimer = setTimeout(rerender, 160); return; }
    if (t.id === 'search-input') { state.filters.search = t.value; clearTimeout(searchTimer); searchTimer = setTimeout(rerender, 160); return; }
    if (t.id === 'avail-resident' || t.id === 'avail-resident-id') {
      const key = t.id === 'avail-resident' ? 'resident' : 'residentId';
      state.availability[key] = t.value.toUpperCase();
      clearTimeout(availTimer);
      availTimer = setTimeout(() => {
        loadAvailability().then(() => {
          const el = $(t.id);
          if (el) { el.focus(); try { el.setSelectionRange(el.value.length, el.value.length); } catch (e) {} }
        });
      }, 300);
      return;
    }
    if (t.id === 'opt-dept' || t.id === 'opt-treatment') {
      state.optionInputs[t.dataset.kind] = t.value;
      return;
    }
  });
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'durationPreset') { $('appt-custom').value = ''; scheduleConflictCheck(); return; }
    if (['appt-doctor', 'appt-resident', 'appt-resident-id', 'appt-date', 'appt-start', 'appt-type'].includes(t.id)) { scheduleConflictCheck(); return; }
    if (t.id === 'filter-status') { state.filters.status = t.value; rerender(); return; }
    if (t.id === 'filter-doctor') { state.filters.doctor = t.value; rerender(); return; }
    if (t.id === 'filter-date') { state.filters.date = t.value; rerender(); return; }
    if (t.id === 'log-category') { state.logFilters.category = t.value; rerender(); return; }
    if (t.id === 'approval-filter') { state.approvalFilter = t.value; rerender(); return; }
    if (t.id === 'avail-date') { state.availability.date = t.value; loadAvailability(); return; }
    if (t.id === 'avail-doctor') { state.availability.doctor = t.value; loadAvailability(); return; }
    if (t.id === 'avail-duration') { state.availability.duration = parseInt(t.value, 10); loadAvailability(); return; }
    if (t.id === 'avail-show-busy') { state.availability.showBusy = t.checked; renderModal(); return; }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !['opt-dept', 'opt-treatment'].includes(e.target.id)) return;
    e.preventDefault();
    addOptionItem(e.target.dataset.kind, e.target.value.trim());
  });

  async function boot() {
    await loadOptions();
    if (state.token) {
      try {
        const me = await api('/me');
        state.currentUser = me.user;
        state.view = me.user.role === 'admin' ? 'admin-dashboard' : 'doctor-appts';
        await refresh();
      } catch (e) {
        state.token = '';
        sessionStorage.removeItem('yn_token');
        state.currentUser = null;
      }
    }
    render();
  }
  boot();
})();
