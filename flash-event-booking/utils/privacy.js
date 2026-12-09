// 用户授权中心：在收集、使用、存储用户信息前必须先取得用户对
// 《用户服务协议》和《隐私政策》的明示同意。
// 同意状态按版本记录；协议版本升级后需用户重新确认，避免“一次同意永久有效”。
const CONSENT_KEY = 'fe_privacy_consent_v1';
const CONSENT_VERSION = '2026-12-09-01';

function hasConsent() {
  try {
    const c = wx.getStorageSync(CONSENT_KEY);
    return !!(c && c.agreed === true && c.version === CONSENT_VERSION);
  } catch (e) {
    return false;
  }
}

function getConsent() {
  try {
    return wx.getStorageSync(CONSENT_KEY) || null;
  } catch (e) {
    return null;
  }
}

function agree() {
  try {
    wx.setStorageSync(CONSENT_KEY, {
      agreed: true,
      version: CONSENT_VERSION,
      time: Date.now(),
    });
  } catch (e) {}
}

// 撤回同意：撤回后不得再基于原同意收集新的个人信息，用户可随时在个人中心操作
function revoke() {
  try {
    wx.removeStorageSync(CONSENT_KEY);
  } catch (e) {}
}

// 页面侧统一入口：已同意则直接执行 action；未同意则弹出授权弹窗，同意后继续执行。
function withConsent(page, action) {
  if (hasConsent()) {
    if (typeof action === 'function') action();
    return true;
  }
  page._privacyPendingAction = typeof action === 'function' ? action : null;
  if (page.setData) page.setData({ showPrivacyConsent: true });
  return false;
}

function onAgree(page) {
  agree();
  if (page.setData) page.setData({ showPrivacyConsent: false });
  const action = page._privacyPendingAction;
  page._privacyPendingAction = null;
  if (typeof action === 'function') action();
}

function onDisagree(page) {
  page._privacyPendingAction = null;
  if (page.setData) page.setData({ showPrivacyConsent: false });
  wx.showToast({ title: '未同意协议，暂无法使用该功能', icon: 'none' });
}

// 供首次进入首页 / 个人中心时主动提示授权（不绑定具体业务动作）
function showIfNeeded(page) {
  if (!hasConsent() && page.setData) page.setData({ showPrivacyConsent: true });
}

module.exports = {
  CONSENT_VERSION,
  hasConsent,
  getConsent,
  agree,
  revoke,
  withConsent,
  onAgree,
  onDisagree,
  showIfNeeded,
};
