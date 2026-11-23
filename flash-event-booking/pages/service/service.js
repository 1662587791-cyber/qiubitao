Page({
  data: {
    servicePhone: '400-888-8888',
    serviceTime: '每日 10:00 - 21:00',
    faqs: [
      { q: '预约后可以取消吗？', a: '活动开始前可在「个人中心」查看预约详情并联系客服协助处理。' },
      { q: '到场需要带什么？', a: '请携带预约时登记的本人身份证原件，供现场核销核对。' },
      { q: '未满 18 周岁可以参加吗？', a: '本活动仅限年满 18 周岁人士预约参加，敬请理解。' },
    ],
  },

  callPhone() {
    wx.makePhoneCall({
      phoneNumber: this.data.servicePhone.replace(/-/g, ''),
      fail: () => {
        wx.showToast({ title: '拨号未完成', icon: 'none' });
      },
    });
  },
});
