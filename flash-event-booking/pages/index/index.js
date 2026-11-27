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
        // 品牌 logo 放大为胶囊高度的 1.5 倍，垂直中心与胶囊对齐；
        // 顶部若进入状态栏则下压，避免被状态栏遮挡
        const h = Math.round(capsule.height * 1.5);
        const top = Math.max(4, Math.round(capsule.top - (h - capsule.height) / 2));
        this.setData({
          logoTop: top,
          logoHeight: h,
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
      const pastEvents = pastRes.error ? [] : pastRes.data;
      const loadError = !!(bannerRes.error && bannerRes.error.code === 'NETWORK');
      // 数据没变化时不要重复 setData：否则每次 onShow 都会重建 swiper、重载图片，造成 banner 闪烁
      const patch = { loadError };
      if (JSON.stringify(banners) !== JSON.stringify(this.data.banners)) {
        patch.banners = banners;
        patch.bannerCurrent = Math.min(this.data.bannerCurrent, Math.max(banners.length - 1, 0));
      }
      if (JSON.stringify(pastEvents) !== JSON.stringify(this.data.pastEvents)) patch.pastEvents = pastEvents;
      this.setData(patch);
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
    const banner = this.data.banners.find((b) => b.id === id);
    if (banner && !banner.bookingOpen) {
      wx.showToast({
        title: banner.bookingWindowState === 'upcoming' ? '预约尚未开放' : '预约已结束',
        icon: 'none',
      });
      return;
    }
    wx.navigateTo({
      url: '/pages/booking/booking?bannerId=' + id,
      fail: () => {
        wx.showToast({ title: '预约页暂未开放', icon: 'none' });
      },
    });
  },
});
