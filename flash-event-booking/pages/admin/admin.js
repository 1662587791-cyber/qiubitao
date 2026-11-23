const store = require('../../utils/store');

// 后台管理：web-view 内嵌管理端 H5（与后端同源部署，需管理员密码进入）
// 注意：
// 1. 开发者工具需在「详情 → 本地设置」勾选"不校验合法域名…"才能加载本地地址；
// 2. 正式发布需在小程序后台把 H5 域名配置到 web-view「业务域名」白名单。
Page({
  data: {
    url: '',
  },

  onLoad() {
    // 真机调试时请把 utils/store.js 的 BASE 改为电脑的局域网地址（后端启动时会打印）
    this.setData({ url: store.BASE_PATH + '/admin/' });
  },
});
