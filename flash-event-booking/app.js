const store = require('./utils/store');
const privacy = require('./utils/privacy');

App({
  onLaunch() {
    // 合规要求：未取得用户对《用户服务协议》和《隐私政策》的明示同意前，
    // 不调用 wx.login 获取微信账号标识，也不做账号迁移。
    if (!privacy.hasConsent()) return;
    // 账号升级：本地若已有旧随机账号，自动用 wx.login 换取 openid，把预约/管理员身份迁移到微信账号，
    // 实现同一微信号跨设备数据互通。未配置 AppSecret 时后端返回 NO_SECRET，保持本地账号不变。
    try {
      const local = store.getUser();
      // 旧缓存账号（尚未绑定微信 openid / 没有 UID）自动补做 wx.login，迁移预约记录到 UID 账号
      if (local && (!local.uid || !local.openid)) {
        store.wxLogin();
      }
    } catch (e) {}
  },
  globalData: {
    appName: 'Chowopid丘比桃',
  },
});
