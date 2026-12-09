const store = require('../../utils/store');

// 系统自带默认头像：仅当用户主动修改时头像才会变更
const DEFAULT_AVATAR = '/assets/icons/avatar-default.png';
const DEFAULT_NICKNAME = '微信用户';

// 头像显示地址：数据库里存的是 /uploads/xxx 相对路径，小程序 <image> 必须转成绝对 URL 才能加载。
// 本地默认头像保留本地路径，不做转换。
function resolveAvatar(avatar) {
  if (!avatar) return DEFAULT_AVATAR;
  if (avatar === DEFAULT_AVATAR || avatar.indexOf('/assets/') === 0) return avatar;
  return store.toAbsUrl(avatar);
}

// 分栏计数：全部 / 待支付 / 已预约（已核销与已取消的订单都计入「全部」）
const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'unpaid', label: '待支付' },
  { key: 'booked', label: '已预约' },
];

Page({
  data: {
    user: null,
    avatarSrc: DEFAULT_AVATAR,
    displayNickname: '未登录',
    // UID 固定在昵称正下方，与管理端搜索框使用的 uid 保持一致
    displayUid: '登录后显示 UID',

    // 三分栏计数（仅展示数量，预约详情在预约订单页查看）
    filters: FILTERS,
    counts: { all: 0, unpaid: 0, booked: 0 },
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
        counts: { all: 0, unpaid: 0, booked: 0 },
        avatarSrc: DEFAULT_AVATAR,
        displayNickname: '未登录',
        displayUid: '登录后显示 UID',
      });
      return;
    }
    store.getBookingsByUser().then((bookingRes) => {
      const bookings = bookingRes.error ? [] : bookingRes.data;
      const counts = { all: bookings.length, unpaid: 0, booked: 0 };
      for (const b of bookings) {
        // 未支付且未关闭的订单计入「待支付」；正常预约计入「已预约」；已核销/已取消/已作废仅计入「全部」
        // 前端兜底：支付已超时或预约时段已结束的订单不再计入「已预约」
        if (b.payStatus === 'unpaid' && !b.canceled && !b.refunded && !b.payExpired) counts.unpaid += 1;
        else if (b.displayStatus === 'booked' && !b.refundPending && !b.refunded && !store.slotEnded(b.date, b.timeLabel)) counts.booked += 1;
      }
      this.setData({
        user,
        counts,
        avatarSrc: resolveAvatar(user && user.avatar),
        displayNickname: user && user.nickname ? user.nickname : '未登录',
        displayUid: user && user.uid ? 'UID：' + user.uid : '登录后显示 UID',
      });
      // 查询服务端管理员标识：被管理端设为管理员的用户，展示「扫码核销」入口
      store.getRemoteUser().then((res) => {
        if (!res.error) {
          // 头像/昵称以服务端数据库为准：本地缓存可能是旧的临时路径或空值
          const remoteAvatar = resolveAvatar(res.data.avatar);
          const remoteUser = Object.assign({}, user, {
            nickname: res.data.nickname || user.nickname,
            avatar: res.data.avatar || '',
          });
          store.syncLocalUser(remoteUser); // 仅更新本地缓存，避免下次进入仍先显示旧头像
          this.setData({
            user: remoteUser,
            isAdmin: !!res.data.isAdmin,
            avatarSrc: remoteAvatar,
            displayNickname: res.data.nickname || this.data.displayNickname,
            displayUid: res.data.uid ? 'UID：' + res.data.uid : this.data.displayUid,
          });
          return;
        }
        // 本地已登录但后端还没有该账号：自动补建，否则管理端搜索不到这个 UID，无法赋权
        if (res.error.code === 'NOT_FOUND') {
          store.setUser({ nickname: user.nickname, avatar: user.avatar }).then((syncRes) => {
            if (!syncRes.error) this.setData({
              isAdmin: !!syncRes.data.isAdmin,
              displayUid: syncRes.data.uid ? 'UID：' + syncRes.data.uid : this.data.displayUid,
            });
          });
        }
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
      editAvatar: resolveAvatar(this.data.user.avatar),
    });
  },

  goAbout() {
    wx.navigateTo({ url: '/pages/about/about' });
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
    if (!url) return;
    // 微信返回的是本机临时文件；先转成 base64 交给后端落盘，保存后拿到的才是永久图片地址
    wx.showLoading({ title: '处理头像', mask: true });
    store.readImageAsDataUrl(url).then((dataUrl) => {
      wx.hideLoading();
      if (!dataUrl) {
        wx.showToast({ title: '头像读取失败，请重试', icon: 'none' });
        return;
      }
      this.setData({ editAvatar: dataUrl });
    });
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
