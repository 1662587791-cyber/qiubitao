// 微信订单中心跳转入口：URL 形如 pages/order-detail/order-detail?out_trade_no=商户订单号
// 订单详情由服务端按商户订单号查询并返回脱敏字段，前端不传金额、不展示身份证/核销码。
const store = require('../../utils/store');

Page({
  data: {
    loading: true,
    error: '',
    order: null,
  },

  onLoad(options) {
    const no = options && (options.out_trade_no || options.outTradeNo || options.id);
    if (!no) {
      this.setData({ loading: false, error: '未获取到订单号，请从微信订单中心进入' });
      return;
    }
    store.getBookingByOutTradeNo(no).then((res) => {
      if (res.error) {
        this.setData({ loading: false, error: res.error.message || '订单详情加载失败' });
        return;
      }
      this.setData({ loading: false, order: res.data });
    });
  },

  copyNo() {
    const no = this.data.order && this.data.order.outTradeNo;
    if (!no) return;
    wx.setClipboardData({
      data: no,
      success: () => wx.showToast({ title: '订单号已复制', icon: 'success' }),
    });
  },

  goOrders() {
    wx.navigateTo({
      url: '/pages/orders/orders',
      fail: () => wx.switchTab({ url: '/pages/profile/profile' }),
    });
  },
});
