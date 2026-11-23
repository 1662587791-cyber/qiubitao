const store = require('../../utils/store');

Page({
  data: {
    banners: [],
    bannerCurrent: 0,
    pastEvents: [],
    loadError: false,
    refreshing: false,
    // 自定义导航栏（胶囊同行放品牌图标）：胶囊坐标换算
    navPadTop: 64,
    logoTop: 28,
    logoLeft: 16,
    logoHeight: 32,
  },

  onLoad() {
    this.setNavLayout();
  },

  // 品牌图标与微信胶囊同行、固定在最左侧：垂直方向复用胶囊 top/height，水平方向贴屏幕左边缘
  setNavLayout() {
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const capsule = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      const statusBarHeight = (info && info.statusBarHeight) || 20;
      if (capsule && capsule.height && info) {
        this.setData({
          logoTop: Math.round(capsule.top),
          logoHeight: Math.round(capsule.height),
          // 胶囊同行最左侧：固定 16px 左边距（与胶囊垂直居中同一行）
          logoLeft: 16,
          navPadTop: Math.round(capsule.bottom + 12),
        });
      } else {
        this.setData({ navPadTop: statusBarHeight + 52 });
      }
    } catch (e) {}
  },

  onShow() {
    this.setNavLayout();
    this.loadData();
  },

  // 内容区下拉刷新（scroll-view 触发，仅胶囊行以下有效）
  onPullDownRefresh() {
    if (this.data.refreshing) return;
    this.setData({ refreshing: true });
    this.loadData(() => this.setData({ refreshing: false }));
  },

  retryLoad() {
    this.loadData();
  },

  loadData(done) {
    Promise.all([store.getBanners(), store.getPastEvents()]).then(([bannerRes, pastRes]) => {
      const banners = bannerRes.error ? [] : bannerRes.data;
      this.setData({
        banners,
        pastEvents: pastRes.error ? [] : pastRes.data,
        bannerCurrent: Math.min(this.data.bannerCurrent, Math.max(banners.length - 1, 0)),
        loadError: !!(bannerRes.error && bannerRes.error.code === 'NETWORK'),
      });
      if (done) done();
    });
  },

  onBannerChange(e) {
    if (typeof e.detail.current === 'number') {
      this.setData({ bannerCurrent: e.detail.current });
    }
  },

  onBannerTap(e) {
    const id = e.currentTarget.dataset.id;
    wx.navigateTo({
      url: '/pages/booking/booking?bannerId=' + id,
      fail: () => {
        wx.showToast({ title: '预约页暂未开放', icon: 'none' });
      },
    });
  },
});
