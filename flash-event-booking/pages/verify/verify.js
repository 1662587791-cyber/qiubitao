const store = require('../../utils/store');

Page({
  data: {
    results: [], // 本次使用内的核销记录（最新的在最上面）
  },

  // 调起微信扫码，扫描用户「预约订单」里出示的预约二维码
  onScanTap() {
    wx.scanCode({
      onlyFromCamera: false,
      scanType: ['qrCode'],
      success: (res) => {
        this.verify(String(res.result || '').trim());
      },
      fail: () => {}, // 用户取消扫码，无需提示
    });
  },

  // 支持手动粘贴二维码内容兜底（截图识别等场景）
  onManualInput() {
    wx.showModal({
      title: '手动核销',
      editable: true,
      placeholderText: '',
      success: (res) => {
        if (res.confirm && res.content) this.verify(res.content.trim());
      },
    });
  },

  verify(code) {
    if (!code) {
      wx.showToast({ title: '二维码内容为空', icon: 'none' });
      return;
    }
    wx.showLoading({ title: '核销中', mask: true });
    store.verifyByCode(code).then((res) => {
      wx.hideLoading();
      if (res.error) {
        wx.vibrateShort({ type: 'heavy' });
        wx.showToast({ title: res.error.message || '核销失败', icon: 'none', duration: 2500 });
        this.pushResult(code, false, res.error ? res.error.message : '核销失败', null);
        return;
      }
      const bk = res.data;
      wx.vibrateShort({ type: 'medium' });
      wx.showToast({ title: '核销成功', icon: 'success' });
      this.pushResult(code, true, '', bk);
    });
  },

  // 记录核销结果（成功与失败都记录，便于现场核对）
  pushResult(code, ok, msg, booking) {
    const now = new Date();
    const pad = (n) => (n < 10 ? '0' + n : '' + n);
    const item = {
      time: pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds()),
      code: code,
      ok: ok,
      msg: msg || '',
      title: booking ? booking.activityTitle + ' · ' + booking.regionName : '',
      info: booking ? booking.date + ' ' + booking.timeLabel + ' · ' + booking.name : '',
    };
    this.setData({ results: [item].concat(this.data.results).slice(0, 30) });
  },
});
