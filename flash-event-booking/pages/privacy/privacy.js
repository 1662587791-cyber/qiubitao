Page({
  data: {
    effectiveDate: '2026年12月9日',
  },

  goAgreement() {
    wx.navigateTo({ url: '/pages/agreement/agreement' });
  },
});
