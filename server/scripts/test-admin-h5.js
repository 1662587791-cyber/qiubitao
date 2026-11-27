// 管理端 H5 逻辑回归：用轻量 DOM 桩执行页面内联脚本，配合真实后端验证
// 「登录门 → 登录 → 管理员 UID 搜索 → 账号设置 → 令牌失效回登录门」全链路。
// 用法：先启动 server.js，再执行 node scripts/test-admin-h5.js
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const BASE = (process.env.TEST_BASE || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const HTML = path.join(__dirname, '..', '..', 'admin-h5', 'index.html');
const ACCOUNT = process.env.TEST_ADMIN_ACCOUNT || 'admin';
const PASSWORD = process.env.TEST_ADMIN_PASSWORD || '888888';

let passed = 0;
function assert(cond, msg) {
  if (!cond) throw new Error(msg);
  passed += 1;
  console.log('[PASS] ' + msg);
}

function waitFor(label, fn, timeout) {
  const deadline = Date.now() + (timeout || 4000);
  return new Promise((resolve, reject) => {
    const check = () => {
      let ok = false;
      try { ok = !!fn(); } catch (e) {}
      if (ok) return resolve();
      if (Date.now() > deadline) return reject(new Error('等待超时：' + label));
      setTimeout(check, 30);
    };
    check();
  });
}

async function main() {
  const html = fs.readFileSync(HTML, 'utf8');
  const matched = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert(!!matched, '管理端页面存在内联脚本');
  const source = matched[1];

  const nodes = {};
  function makeNode(id) {
    const node = { id, textContent: '', value: '', style: {}, appendChild() {}, remove() {} };
    let html = '';
    // 模拟真实 DOM：父节点 innerHTML 被重写时，旧的子节点引用应失效，
    // 否则异步填充器会被误判为仍然有效，测试结果出现时序抖动。
    Object.defineProperty(node, 'innerHTML', {
      get() { return html; },
      set(v) {
        html = String(v);
        Object.keys(nodes).forEach((key) => {
          if (key !== id && key !== 'app') delete nodes[key];
        });
      },
    });
    return node;
  }
  const document = {
    title: '',
    body: { appendChild() {} },
    getElementById(id) {
      if (!nodes[id]) nodes[id] = makeNode(id);
      return nodes[id];
    },
    createElement() {
      return makeNode('dynamic');
    },
  };
  const storage = {};
  const localStorage = {
    getItem: (k) => (k in storage ? storage[k] : null),
    setItem: (k, v) => { storage[k] = String(v); },
    removeItem: (k) => { delete storage[k]; },
  };
  // 浏览器里相对路径按当前站点解析；Node fetch 需要补全后端地址。
  const testFetch = (url, opts) => fetch(String(url).startsWith('/') ? BASE + url : url, opts);
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    fetch: testFetch,
    URLSearchParams,
    document,
    localStorage,
    history: { replaceState() {}, pushState() {} },
    window: { scrollY: 0, scrollTo() {}, addEventListener() {}, wx: null },
  };
  const context = vm.createContext(sandbox);
  vm.runInContext(source, context, { filename: 'admin-h5/index.html' });

  await waitFor('初始登录门渲染', () => document.getElementById('app').innerHTML.indexOf('管理端登录') >= 0);
  assert(document.getElementById('app').innerHTML.indexOf('工作台') < 0, '未登录时看不到工作台数据');

  document.getElementById('gateAccount').value = ACCOUNT;
  document.getElementById('gatePassword').value = PASSWORD;
  vm.runInContext('adminLogin()', context);
  await waitFor('登录成功后进入工作台', () => document.getElementById('app').innerHTML.indexOf('工作台') >= 0);
  const token = localStorage.getItem('fe_admin_token_v1');
  assert(!!token, '登录令牌已保存到本地');

  vm.runInContext("go('admins')", context);
  // DOM 桩不会自动把子节点 innerHTML 序列化回父节点，因此检查 view-body 节点本身。
  await waitFor('管理员搜索模块渲染', () =>
    nodes['view-body'] && nodes['view-body'].innerHTML.indexOf('按 UID 或昵称搜索管理员') >= 0
  );

  // 默认列表只返回管理员（onlyAdmins=1）
  const respAll = await fetch(BASE + '/api/admin/users?onlyAdmins=1&limit=200', { headers: { 'X-Admin-Token': token } });
  const jsonAll = await respAll.json();
  assert(!jsonAll.error, '默认管理员列表请求成功');
  assert(jsonAll.data.every((u) => u.isAdmin), '默认列表只包含已赋权的管理员');

  // 按关键词搜索在全量用户中查找（保留给普通用户赋权的入口）
  const resp = await fetch(BASE + '/api/admin/users?keyword=' + encodeURIComponent(jsonAll.data.length ? String(jsonAll.data[0].uid) : '1'), { headers: { 'X-Admin-Token': token } });
  const json = await resp.json();
  assert(!json.error && json.data.length > 0, '按关键词搜索可找到用户');
  const uid = json.data[0].uid;
  document.getElementById('adminSearch').value = uid;
  vm.runInContext('searchAdmins()', context);
  await waitFor('按 UID 搜索出对应用户', () =>
    document.getElementById('admin-results') && document.getElementById('admin-results').innerHTML.indexOf(uid) >= 0
  );
  assert(document.getElementById('admin-results').innerHTML.indexOf('UID：' + uid) >= 0, '搜索结果在昵称下方展示 UID');

  vm.runInContext("go('account')", context);
  await waitFor('账号设置页渲染', () => {
    const h = nodes['view-body'] ? nodes['view-body'].innerHTML : '';
    return h.indexOf('账号设置') >= 0 && h.indexOf('当前账号') >= 0 && h.indexOf('保存账号密码') >= 0;
  });
  assert(true, '账号设置提供修改账号与密码表单');
  assert(nodes['view-body'].innerHTML.indexOf('当前密码') < 0, '账号设置不再要求输入当前密码');

  localStorage.setItem('fe_admin_token_v1', 'invalid-token');
  vm.runInContext("state.token = 'invalid-token'; apiRaw('GET', '/api/admin/session')", context);
  await waitFor('令牌失效自动回到登录门', () =>
    nodes.gateError && nodes.gateError.textContent.indexOf('登录已失效') >= 0
  );
  assert(!localStorage.getItem('fe_admin_token_v1'), '失效令牌已从本地清除');

  console.log('\n管理端 H5 全链路通过：' + passed + ' 项。');
}

main().catch((e) => {
  console.error('[FAIL] ' + e.message);
  process.exitCode = 1;
});
