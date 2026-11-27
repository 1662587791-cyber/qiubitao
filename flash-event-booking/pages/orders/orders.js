const store = require('../../utils/store');
const qr = require('../../utils/qrcode');

// 分栏：已预约 / 已核销 / 已取消（已取消含用户主动取消与管理员退款）
// 超时未核销订单不再自动退款：保留在未核销中并标记「已结束」，只能由管理员后台手动退款
const FILTERS = [
  { key: 'booked', label: '已预约' },
  { key: 'checked', label: '已核销' },
  { key: 'canceled', label: '已取消' },
];

Page({
  data: {
    user: null,
    filters: FILTERS,
    activeFilter: 'booked',
    counts: { booked: 0, checked: 0, canceled: 0 },
    filteredBookings: [],
    loaded: false,
    // 二维码凭证弹窗
    showQr: false,
    qrBooking: null,
  },

  onLoad(options) {
    const filter = options && options.filter;
    if (filter && FILTERS.some((f) => f.key === filter)) {
      this.setData({ activeFilter: filter });
    }
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const user = store.getUser();
    if (!user) {
      this.setData({ user: null, loaded: true, counts: { booked: 0, checked: 0, canceled: 0 }, filteredBookings: [] });
      return;
    }
    store.getBookingsByUser(user.uid).then((bookingRes) => {
      const bookings = bookingRes.error ? [] : bookingRes.data;
      const counts = { booked: 0, checked: 0, canceled: 0 };
      for (const b of bookings) {
        if (counts[b.displayStatus] !== undefined) counts[b.displayStatus] += 1;
      }
      // canCancel：开始前 24 小时以上才展示「取消预约」按钮（服务端再做最终校验）
      const decorated = bookings.map((b) => Object.assign({}, b, { canCancel: store.canCancelBooking(b) }));
      const filtered = decorated.filter((b) => b.displayStatus === this.data.activeFilter);
      this.setData({ user, loaded: true, counts, filteredBookings: filtered });
    });
  },

  onFilterTap(e) {
    const key = e.currentTarget.dataset.key;
    this.setData({ activeFilter: key });
    this.refresh();
  },

  goBooking() {
    wx.switchTab({ url: '/pages/index/index' });
  },

  goProfile() {
    wx.switchTab({ url: '/pages/profile/profile' });
  },

  // 取消预约：二次确认后调用后端（退款 + 核销码作废 + 释放预约资格）
  onCancelTap(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '取消预约',
      content: '距预约时段开始前 24 小时以上可取消，取消后票款原路退回、核销码作废，确定取消吗？',
      confirmText: '确定取消',
      confirmColor: '#B44C7D',
      success: (r) => {
        if (r.confirm) this.doCancel(id);
      },
    });
  },

  doCancel(id) {
    const user = this.data.user;
    if (!user || !id) return;
    wx.showLoading({ title: '处理中' });
    store.cancelBooking(id, user.uid).then((res) => {
      wx.hideLoading();
      if (res.error) {
        wx.showToast({ title: res.error.message, icon: 'none' });
        return;
      }
      wx.showToast({ title: '已取消，票款已原路退回', icon: 'success' });
      this.refresh();
    });
  },

  // 出示二维码凭证（核销后不可再出示）
  onShowQr(e) {
    const id = e.currentTarget.dataset.id;
    const booking = this.data.filteredBookings.find((b) => b.id === id);
    if (!booking) return;
    if (booking.displayStatus !== 'booked') {
      wx.showToast({ title: '该预约不在可核销状态', icon: 'none' });
      return;
    }
    this.setData({ showQr: true, qrBooking: booking }, () => {
      this.drawQr();
    });
  },

  drawQr() {
    const query = wx.createSelectorQuery().in(this);
    query
      .select('#qrCanvasOrders')
      .fields({ node: true, size: true })
      .exec((res) => {
        const entry = res && res[0];
        if (!entry || !entry.node || !this.data.qrBooking) return;
        const sizePx = entry.width || 180;
        qr.drawToCanvas(entry.node, this.data.qrBooking.qrPayload, sizePx);
      });
  },

  // 点击核销码一键复制
  copyCode() {
    const code = this.data.qrBooking && this.data.qrBooking.qrPayload;
    if (!code) return;
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '复制成功', icon: 'success' }),
    });
  },

  closeQr() {
    this.setData({ showQr: false, qrBooking: null });
  },

  noop() {},
});
