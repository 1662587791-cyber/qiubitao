const store = require('../../utils/store');
const qr = require('../../utils/qrcode');

Page({
  data: {
    bannerTitle: '',
    regions: [],
    regionNames: [],
    regionIndex: 0,
    dates: [],
    dateFlags: [],
    dateIndex: 0,
    slots: [],
    selectedSlotId: '',
    selectedSlot: null,
    // 实名弹窗
    showRealname: false,
    realnameName: '',
    realnameId: '',
    // 支付弹窗
    showPay: false,
    paying: false,
    // 成功页
    showSuccess: false,
    successBooking: null,
  },

  onLoad(options) {
    this.bannerId = (options && options.bannerId) || '';
    store.getAllBanners().then((bannerRes) => {
      let title = '快闪活动';
      let regions = [];
      if (!bannerRes.error) {
        const banner = bannerRes.data.find((b) => b.id === this.bannerId && b.active);
        if (banner) {
          title = banner.title;
          regions = banner.regions;
        }
      }
      this.setData({
        bannerTitle: title,
        regions,
        regionNames: regions.map((r) => r.name),
      });
      this.refreshDates();
    });
  },

  currentRegion() {
    return this.data.regions[this.data.regionIndex] || null;
  },

  refreshDates() {
    const region = this.currentRegion();
    if (!region) {
      this.setData({ dates: [], dateFlags: [], dateIndex: 0, slots: [] });
      return;
    }
    store.getActivityDates(this.bannerId, region.id).then((dateRes) => {
      const dates = dateRes.error ? [] : dateRes.data;
      // 过期日期（早于北京时间今天）：仍展示，但置灰不可选
      const dateFlags = dates.map((d) => d < store.todayStr());
      // 默认选中第一个未过期日期；全部过期则停在第一个
      let dateIndex = dates.findIndex((d) => !(d < store.todayStr()));
      if (dateIndex < 0) dateIndex = 0;
      this.setData({
        dates,
        dateFlags,
        dateIndex,
      });
      this.refreshSlots();
    });
  },

  refreshSlots() {
    const region = this.currentRegion();
    const date = this.data.dates[this.data.dateIndex];
    if (!region || !date) {
      this.setData({ slots: [], selectedSlotId: '', selectedSlot: null });
      return;
    }
    store.getSlotsByRegionDate(this.bannerId, region.id, date).then((slotRes) => {
      const slots = slotRes.error
        ? []
        : slotRes.data.map((s) => ({
            id: s.id,
            timeLabel: s.timeLabel,
            price: s.price,
            remaining: s.capacity - s.booked,
            capacity: s.capacity,
            full: s.capacity - s.booked <= 0,
            // 已超过北京时间结束时间的时段：置灰不可选
            ended: store.slotEnded(date, s.timeLabel),
          }));
      const selected = slots.find((s) => s.id === this.data.selectedSlotId && !s.full && !s.ended) || null;
      this.setData({
        slots,
        selectedSlot: selected,
        selectedSlotId: selected ? selected.id : '',
      });
    });
  },

  onRegionChipTap(e) {
    this.setData({ regionIndex: Number(e.currentTarget.dataset.index) });
    this.refreshDates();
  },

  onDateChipTap(e) {
    const index = Number(e.currentTarget.dataset.index);
    // 过期日期置灰展示，不可选中
    if (this.data.dateFlags[index]) {
      wx.showToast({ title: '该日期已过期，无法选择', icon: 'none' });
      return;
    }
    this.setData({ dateIndex: index });
    this.refreshSlots();
  },

  onSlotTap(e) {
    const id = e.currentTarget.dataset.id;
    const slot = this.data.slots.find((s) => s.id === id);
    if (!slot) return;
    // 已超过结束时间的时段置灰，不可选中
    if (slot.ended) {
      wx.showToast({ title: '该时段已结束，无法预约', icon: 'none' });
      return;
    }
    if (slot.full) {
      wx.showToast({ title: '该时段已约满', icon: 'none' });
      return;
    }
    this.setData({ selectedSlotId: id, selectedSlot: slot });
  },

  // 查看预约须知（问卷形式，后台可配置）
  goNotice() {
    wx.navigateTo({ url: '/pages/notice/notice' });
  },

  // 点击立即预约：校验登录 → 打开实名弹窗
  onBookTap() {
    if (!this.data.selectedSlot) {
      wx.showToast({ title: '请先选择时间段', icon: 'none' });
      return;
    }
    const user = store.getUser();
    if (!user || !user.nickname) {
      wx.showModal({
        title: '需要登录',
        content: '预约前请先在个人中心完成微信登录',
        confirmText: '去登录',
        success: (res) => {
          if (res.confirm) wx.switchTab({ url: '/pages/profile/profile' });
        },
      });
      return;
    }
    this.setData({ showRealname: true });
  },

  closeRealname() {
    this.setData({ showRealname: false });
  },

  onNameInput(e) {
    this.setData({ realnameName: e.detail.value });
  },

  onIdInput(e) {
    this.setData({ realnameId: e.detail.value });
  },

  // 实名提交：校验姓名与身份证，满 18 周岁才可预约
  onRealnameConfirm() {
    const name = this.data.realnameName.trim();
    const idRaw = this.data.realnameId.trim();
    if (!name) {
      wx.showToast({ title: '请填写姓名', icon: 'none' });
      return;
    }
    if (!store.isValidChineseName(name)) {
      wx.showToast({ title: '姓名须为至少两位汉字', icon: 'none' });
      return;
    }
    if (!idRaw) {
      wx.showToast({ title: '请填写身份证号', icon: 'none' });
      return;
    }
    const parsed = store.parseIdCard(idRaw);
    if (!parsed) {
      wx.showToast({ title: '身份证号校验失败，请核对', icon: 'none' });
      return;
    }
    const age = store.calcAge(parsed);
    if (age < 18) {
      wx.showToast({ title: '未满 18 周岁无法预约', icon: 'none' });
      return;
    }
    this.setData({ showRealname: false, showPay: true });
  },

  closePay() {
    if (!this.data.paying) this.setData({ showPay: false });
  },

  // 支付（演示）：真实环境需接入微信支付商户并替换此处逻辑
  onPayConfirm() {
    if (this.data.paying) return;
    const user = store.getUser();
    const slot = this.data.selectedSlot;
    const region = this.currentRegion();
    if (!user || !slot || !region) return;
    this.setData({ paying: true });
    store
      .createBooking({
        userId: user.userId,
        name: this.data.realnameName.trim(),
        idNumber: this.data.realnameId.trim().toUpperCase(),
        slotId: slot.id,
      })
      .then((payResult) => {
        this.setData({ paying: false });
        if (payResult.error) {
          wx.showModal({ title: '预约失败', content: payResult.error.message, showCancel: false });
          this.setData({ showPay: false });
          this.refreshSlots();
          return;
        }
        this.setData({ showPay: false, showSuccess: true, successBooking: payResult.data }, () => {
          // 弹窗渲染完成后在画布上绘制核销二维码
          this.drawSuccessQr();
        });
        this.refreshSlots();
      });
  },

  drawSuccessQr() {
    const query = wx.createSelectorQuery().in(this);
    query
      .select('#qrCanvas')
      .fields({ node: true, size: true })
      .exec((res) => {
        const entry = res && res[0];
        if (!entry || !entry.node || !this.data.successBooking) return;
        const sizePx = entry.width || 180;
        qr.drawToCanvas(entry.node, this.data.successBooking.qrPayload, sizePx);
      });
  },

  // 关闭预约成功弹窗
  closeSuccess() {
    this.setData({ showSuccess: false, successBooking: null });
  },

  noop() {},
});
