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
    // 先用当前候选地址渲染，再等待 /api/ping 探测结果切换到真正可用的地址
    this.setData({ url: store.getBasePath() + '/admin/' });
    store.ensureBase().then(() => {
      this.setData({ url: store.getBasePath() + '/admin/' });
    });
  },
});
