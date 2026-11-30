const store = require('../../utils/store');
const qr = require('../../utils/qrcode');

// 分栏：全部 / 待支付（15 分钟保留窗口内）/ 已预约；已核销与已取消（含超时未核销作废、超时关闭与管理员退款）的订单都归入「全部」
// 超时未核销的订单直接作废并归入「全部」，不显示在「已预约」；已支付作废订单不自动退款，由管理员后台手动退款兜底
const FILTERS = [
  { key: 'all', label: '全部' },
  { key: 'unpaid', label: '待支付' },
  { key: 'booked', label: '已预约' },
];

// 支付倒计时文案：x 分 y 秒（不足 1 分钟显示秒）
function payRemainingText(ms) {
  const total = Math.max(0, Math.ceil(Number(ms) / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? m + ' 分 ' + s + ' 秒' : s + ' 秒';
}

// 全部订单状态备注：区分待支付 / 待核销 / 已核销 / 已过期 / 已取消
// 超时未支付或主动取消、退款都归为「已取消」；已支付但预约时段结束仍未核销归为「已过期」
function orderStatus(b) {
  // 退款受理中但微信尚未确认：优先显示退款中，避免用户误以为预约仍有效
  if (b.refundPending && !b.refunded) return { text: '退款中', cls: 'refunding' };
  if (b.canceled || b.refunded) {
    if (b.payStatus === 'paid' && b.checkInPhase === 'expired' && !b.refunded) {
      return { text: '已过期', cls: 'expired' };
    }
    return { text: '已取消', cls: 'canceled' };
  }
  if (b.displayStatus === 'checked') return { text: '已核销', cls: 'checked' };
  if (b.displayStatus === 'booked' && b.payStatus === 'paid') {
    if (b.checkInPhase === 'expired') return { text: '已过期', cls: 'expired' };
    return { text: '待核销', cls: 'waitcheck' };
  }
  if (b.payStatus === 'unpaid') {
    return b.payExpired
      ? { text: '已取消', cls: 'canceled' }
      : { text: '待支付', cls: 'waitpay' };
  }
  return { text: '已取消', cls: 'canceled' };
}

Page({
  data: {
    user: null,
    filters: FILTERS,
    activeFilter: 'all',
    counts: { all: 0, unpaid: 0, booked: 0 },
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

  onHide() {
    this.stopTicker();
  },

  onUnload() {
    this.stopTicker();
  },

  refresh() {
    const user = store.getUser();
    if (!user) {
      this.stopTicker();
      this.setData({ user: null, loaded: true, counts: { all: 0, unpaid: 0, booked: 0 }, filteredBookings: [] });
      return;
    }
    store.getBookingsByUser(user.uid).then((bookingRes) => {
      const bookings = bookingRes.error ? [] : bookingRes.data;
      const counts = { all: 0, unpaid: 0, booked: 0 };
      // canCancel：未支付订单随时可取消；已支付订单开始前 24 小时以上才展示「取消预约」按钮（服务端再做最终校验）
      const decorated = bookings.map((b) => {
        const status = orderStatus(b);
        return Object.assign({}, b, {
          canCancel: store.canCancelBooking(b),
          payRemainingText: b.canPay ? payRemainingText(b.payRemainingMs) : '',
          statusText: status.text,
          statusClass: status.cls,
          // 分栏归组：未支付订单进入「待支付」；正常预约进入「已预约」；已核销/已取消/已作废都归入「全部」
          // 前端兜底：支付已超时（服务端即将关闭）或预约时段已结束的订单，不再显示在「已预约」
          bucket: b.payStatus === 'unpaid' && !b.canceled && !b.refunded && !b.payExpired
            ? 'unpaid'
            : b.displayStatus === 'booked' && !store.slotEnded(b.date, b.timeLabel) ? 'booked' : 'all',
        });
      });
      counts.all = decorated.length;
      for (const b of decorated) {
        if (b.bucket !== 'all') counts[b.bucket] += 1;
      }
      const filtered = this.data.activeFilter === 'all'
        ? decorated
        : decorated.filter((b) => b.bucket === this.data.activeFilter);
      this.setData({ user, loaded: true, counts, filteredBookings: filtered });
      this.startTicker();
    });
  },

  // ---------- 动态支付倒计时 ----------
  // 有待支付订单时每秒本地刷新剩余时间；倒计时归零后重新拉取订单（服务端会关闭超时订单并释放名额）
  startTicker() {
    this.stopTicker();
    const hasUnpaid = this.data.filteredBookings.some((b) => b.bucket === 'unpaid');
    if (!hasUnpaid) return;
    this._payTicker = setInterval(() => this.tickCountdown(), 1000);
  },

  stopTicker() {
    if (this._payTicker) {
      clearInterval(this._payTicker);
      this._payTicker = null;
    }
  },

  tickCountdown() {
    let expiredFound = false;
    const filteredBookings = this.data.filteredBookings.map((b) => {
      if (b.bucket !== 'unpaid' || !b.payExpireAt) return b;
      const remain = b.payExpireAt - Date.now();
      if (remain <= 0) {
        expiredFound = true;
        return b;
      }
      return Object.assign({}, b, { payRemainingText: payRemainingText(remain) });
    });
    if (expiredFound) {
      // 有订单倒计时归零：立即重新拉取，服务端会关闭超时订单并释放名额
      this.refresh();
      return;
    }
    this.setData({ filteredBookings });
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
        fail: (err) => {
          // 保留微信返回的原始 errMsg（如 banned / 小程序违规），便于在真机调试面板定位账号侧限制
          console.warn('[pay] wx.requestPayment fail:', err);
          this.refresh();
        },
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
    if (booking.refundPending) {
      wx.showToast({ title: '退款处理中，凭证已失效', icon: 'none' });
      return;
    }
    if (booking.refunded) {
      wx.showToast({ title: '该订单已退款，凭证已失效', icon: 'none' });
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
