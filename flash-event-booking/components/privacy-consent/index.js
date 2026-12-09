Component({
  data: {
    checked: false,
  },
  methods: {
    toggleCheck() {
      this.setData({ checked: !this.data.checked });
    },
    onAgree() {
      if (!this.data.checked) {
        wx.showToast({ title: '请先勾选同意协议', icon: 'none' });
        return;
      }
      this.setData({ checked: false });
      this.triggerEvent('agree');
    },
    onDisagree() {
      this.setData({ checked: false });
      this.triggerEvent('disagree');
    },
    goAgreement() {
      wx.navigateTo({ url: '/pages/agreement/agreement' });
    },
    goPrivacy() {
      wx.navigateTo({ url: '/pages/privacy/privacy' });
    },
    noop() {},
  },
});
