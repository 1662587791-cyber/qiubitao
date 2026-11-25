const store = require('../../utils/store');

// 系统自带默认头像：仅当用户主动修改时头像才会变更
const DEFAULT_AVATAR = '/assets/icons/avatar-default.png';
const DEFAULT_NICKNAME = '微信用户';

// 分栏计数：已预约 / 已核销 / 已取消（含主动取消与超时过期）
const FILTERS = [
  { key: 'booked', label: '已预约' },
  { key: 'checked', label: '已核销' },
  { key: 'canceled', label: '已取消' },
];

Page({
  data: {
    user: null,
    avatarSrc: DEFAULT_AVATAR,
    displayNickname: '未登录',
    // UID 固定在昵称正下方，与管理端搜索框使用的 userId 保持一致
    displayUid: '登录后显示 UID',

    // 三分栏计数（仅展示数量，预约详情在预约订单页查看）
    filters: FILTERS,
    counts: { booked: 0, checked: 0, canceled: 0 },
    // 管理员标识：由管理端「管理员」页绑定微信号后生效
    isAdmin: false,
    // 编辑资料弹窗
    showEdit: false,
    editNickname: '',
    editAvatar: DEFAULT_AVATAR,
    // 自定义导航栏（背景铺到状态栏）：胶囊坐标换算
    navPadTop: 64,
    logoTop: 28,
    logoHeight: 32,
    // 悬浮客服位置：跟随微信胶囊按钮，悬浮在其正下方右侧
    fabTop: 88,
    fabRight: 12,
  },

  onLoad() {
    this.setNavLayout();
  },

  // 自定义导航栏后 position:fixed 原点即屏幕左上角，胶囊坐标可直接使用
  setNavLayout() {
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      const capsule = wx.getMenuButtonBoundingClientRect ? wx.getMenuButtonBoundingClientRect() : null;
      const statusBarHeight = (info && info.statusBarHeight) || 20;
      if (capsule && capsule.height && info) {
        this.setData({
          logoTop: Math.round(capsule.top),
          logoHeight: Math.round(capsule.height),
          navPadTop: Math.round(capsule.bottom + 12),
          // 客服紧贴微信胶囊正下方（无间距）
          fabTop: Math.round(capsule.bottom),
          fabRight: Math.max(8, Math.round(info.windowWidth - capsule.right)),
        });
      } else {
        this.setData({ navPadTop: statusBarHeight + 52, fabTop: statusBarHeight + 56 });
      }
    } catch (e) {}
  },

  onShow() {
    this.setNavLayout();
    this.refresh();
  },

  refresh() {
    const user = store.getUser();
    if (!user) {
      this.setData({
        user: null,
        isAdmin: false,
        counts: { booked: 0, checked: 0, canceled: 0 },
        avatarSrc: DEFAULT_AVATAR,
        displayNickname: '未登录',
        displayUid: '登录后显示 UID',
      });
      return;
    }
    store.getBookingsByUser(user.userId).then((bookingRes) => {
      const bookings = bookingRes.error ? [] : bookingRes.data;
      const counts = { booked: 0, checked: 0, canceled: 0 };
      for (const b of bookings) {
        if (counts[b.displayStatus] !== undefined) counts[b.displayStatus] += 1;
      }
      this.setData({
        user,
        counts,
        avatarSrc: user && user.avatar ? user.avatar : DEFAULT_AVATAR,
        displayNickname: user && user.nickname ? user.nickname : '未登录',
        displayUid: user && user.userId ? 'UID：' + user.userId : '登录后显示 UID',
      });
      // 查询服务端管理员标识：被管理端设为管理员的用户，展示「后台管理」与「扫码核销」入口
      store.getRemoteUser(user.userId).then((res) => {
        if (!res.error) this.setData({ isAdmin: !!res.data.isAdmin });
      });
    });
  },

  // 未登录 → 一键登录（自动复用微信默认昵称与系统默认头像）；已登录 → 打开编辑资料
  onUserCardTap() {
    if (!this.data.user) {
      this.oneTapLogin();
      return;
    }
    this.setData({
      showEdit: true,
      editNickname: this.data.user.nickname || '',
      editAvatar: this.data.user.avatar || DEFAULT_AVATAR,
    });
  },

  // 微信一键登录：wx.login → 后端 code2Session 换 openid 作为稳定账号（同一微信号跨设备数据互通）
  // 未配置 AppSecret 时后端返回 NO_SECRET，降级为本地账号，保证演示可用
  oneTapLogin() {
    wx.showLoading({ title: '登录中', mask: true });
    store.wxLogin().then((res) => {
      wx.hideLoading();
      if (res.error && res.error.code !== 'NO_SECRET') {
        wx.showToast({ title: res.error.message || '登录失败', icon: 'none' });
        return;
      }
      const fallback = () => {
        store.setUser({ nickname: DEFAULT_NICKNAME, avatar: '' }).then(() => {
          this.refresh();
          wx.showToast({ title: '登录成功', icon: 'success' });
        });
      };
      if (res.error) return fallback(); // NO_SECRET：未配置微信密钥
      this.refresh();
      wx.showToast({ title: '登录成功', icon: 'success' });
    });
  },

  closeEdit() {
    this.setData({ showEdit: false });
  },

  onChooseAvatar(e) {
    const url = e.detail && e.detail.avatarUrl ? e.detail.avatarUrl : '';
    if (url) this.setData({ editAvatar: url });
  },

  onNicknameInput(e) {
    this.setData({ editNickname: e.detail.value });
  },

  // 保存编辑：只有用户主动修改后才写入昵称与头像
  onEditConfirm() {
    const nickname = this.data.editNickname.trim();
    if (!nickname) {
      wx.showToast({ title: '昵称不能为空', icon: 'none' });
      return;
    }
    const avatar = this.data.editAvatar === DEFAULT_AVATAR ? '' : this.data.editAvatar;
    store.setUser({ nickname, avatar }).then((res) => {
      if (res.error) {
        wx.showToast({ title: res.error.message, icon: 'none' });
        return;
      }
      this.setData({ showEdit: false });
      this.refresh();
      wx.showToast({ title: '已保存', icon: 'success' });
    });
  },

  // 点击右上角悬浮客服：进入客服对话页
  // 点击分栏跳转预约订单页（带状态过滤）
  onFilterTap(e) {
    const key = e.currentTarget.dataset.key;
    wx.navigateTo({ url: '/pages/orders/orders?filter=' + key });
  },

  noop() {},
});
