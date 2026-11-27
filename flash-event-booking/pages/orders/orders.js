const store = require('../../utils/store');
const qr = require('../../utils/qrcode');

// 分栏：已预约 / 已核销 / 已取消（已取消含用户主动取消与管理员退款）
// 超时未核销订单不再自动退款：保留在未核销中并标记「已结束」，只能由管理员后台手动退款
const FILTERS = [
  { key: 'booked', label: '已预约' },
  { key: 'checked', label: '已核销' },
  { key: 'canceled', label: '已取消' },
];

// 支付倒计时文案：x 分 y 秒（不足 1 分钟显示秒）
function payRemainingText(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? m + ' 分 ' + s + ' 秒' : s + ' 秒';
}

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
      const decorated = bookings.map((b) => Object.assign({}, b, {
        canCancel: store.canCancelBooking(b),
        payRemainingText: b.canPay ? payRemainingText(b.payRemainingMs) : '',
      }));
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
    const booking = this.data.filteredBookings.find((b) => b.id === id) || {};
    const unpaid = booking.payStatus === 'unpaid';
    wx.showModal({
      title: '取消预约',
      content: unpaid
        ? '订单尚未支付，取消后将释放名额与资格，确定取消吗？'
        : '距预约时段开始前 24 小时以上可取消，取消后票款将原路退回、核销码作废，确定取消吗？',
      confirmText: '确定取消',
      confirmColor: '#B44C7D',
      success: (r) => {
        if (r.confirm) this.doCancel(id, unpaid);
      },
    });
  },

  doCancel(id, unpaid) {
    const user = this.data.user;
    if (!user || !id) return;
    wx.showLoading({ title: '处理中' });
    store.cancelBooking(id, user.uid).then((res) => {
      wx.hideLoading();
      if (res.error) {
        wx.showToast({ title: res.error.message, icon: 'none' });
        return;
      }
      wx.showToast({ title: unpaid ? '已取消，名额已释放' : '已取消，票款将原路退回', icon: 'success' });
      this.refresh();
    });
  },

  // 去支付：调起微信支付（支付参数来自服务端），完成后刷新订单状态
  onPayTap(e) {
    const id = e.currentTarget.dataset.id;
    const user = this.data.user;
    if (!user || !id) return;
    wx.showLoading({ title: '发起支付', mask: true });
    store.createPayment(id, user.uid).then((res) => {
      wx.hideLoading();
      if (res.error) {
        wx.showToast({ title: res.error.message, icon: 'none' });
        this.refresh();
        return;
      }
      const p = res.data.payment;
      wx.requestPayment({
        timeStamp: p.timeStamp,
        nonceStr: p.nonceStr,
        package: p.package,
        signType: p.signType,
        paySign: p.paySign,
        success: () => {
          wx.showToast({ title: '支付成功', icon: 'success' });
          this.refresh();
        },
        fail: () => this.refresh(),
      });
    });
  },

  // 出示二维码凭证（核销后不可再出示；未支付订单先完成支付）
  onShowQr(e) {
    const id = e.currentTarget.dataset.id;
    const booking = this.data.filteredBookings.find((b) => b.id === id);
    if (!booking) return;
    if (booking.displayStatus !== 'booked') {
      wx.showToast({ title: '该预约不在可核销状态', icon: 'none' });
      return;
    }
    if (booking.payStatus === 'unpaid') {
      wx.showToast({ title: '请先完成支付后再出示凭证', icon: 'none' });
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
