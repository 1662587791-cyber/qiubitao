const store = require('./utils/store');

App({
  onLaunch() {
    // 账号升级：本地若已有旧随机账号，自动用 wx.login 换取 openid，把预约/管理员身份迁移到微信账号，
    // 实现同一微信号跨设备数据互通。未配置 AppSecret 时后端返回 NO_SECRET，保持本地账号不变。
    try {
      const local = store.getUser();
      if (local && local.userId && local.userId.indexOf('wx_') !== 0) {
        store.wxLogin();
      }
    } catch (e) {}
  },
  globalData: {
    appName: '快闪活动预约',
  },
});
