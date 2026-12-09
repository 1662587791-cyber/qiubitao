const store = require('../../utils/store');
const privacy = require('../../utils/privacy');
const qr = require('../../utils/qrcode');

const pad2 = (n) => (n < 10 ? '0' + n : '' + n);
// 预约时间文案：2026-11-27 08:00 至 12-10 22:00（结束时间同年只显示月日，均精确到分钟）
function windowTime(ms, withYear) {
  const d = new Date(Number(ms));
  const date = withYear
    ? d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
    : pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  return date + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function windowTip(banner) {
  if (!banner || banner.bookingWindowState === 'unlimited') return '';
  const start = Number(banner.startAt) || 0;
  const end = Number(banner.endAt) || 0;
  const sameYear = start && end && new Date(start).getFullYear() === new Date(end).getFullYear();
  let text = '预约时间：';
  if (start && end) text += windowTime(start, true) + ' 至 ' + windowTime(end, !sameYear);
  else if (start) text += windowTime(start, true) + ' 起';
  else if (end) text += '至 ' + windowTime(end, true);
  if (!banner.bookingOpen) text += banner.bookingWindowState === 'upcoming' ? '（尚未开放）' : '（已结束）';
  return text;
}

Page({
  data: {
    refreshing: false,
    showPrivacyConsent: false,
    bannerTitle: '',
    bookingWindowState: 'unlimited',
    bookingOpen: true,
    windowTip: '',
    regions: [],
    regionNames: [],
    regionIndex: 0,
    dates: [],
    dateFlags: [],
    dateIndex: 0,
    slots: [],
    selectedSlotId: '',
    selectedSlot: null,
    // 套餐（在时段上方选择）
    packages: [],
    selectedPackageId: '',
    selectedPackage: null,
    // 实名弹窗
    showRealname: false,
    realnameName: '',
    realnameId: '',
    realnameAgreed: false,
    // 支付弹窗
    showPay: false,
    paying: false,
    // 成功页
    showSuccess: false,
    successBooking: null,
  },

  onLoad(options) {
    this.bannerId = (options && options.bannerId) || '';
    // 用公开接口 /api/banners：/api/banners/all 是管理端鉴权专用，普通用户无令牌会返回 UNAUTHORIZED，
    // 导致地区/时段全部为空。公开接口已包含 active 活动及其 regions、slots。
    store.getBanners().then((bannerRes) => {
      let title = '快闪活动';
      let regions = [];
      let banner = null;
      if (!bannerRes.error) {
        banner = bannerRes.data.find((b) => b.id === this.bannerId && b.active);
        if (banner) {
          title = banner.title;
          regions = banner.regions || [];
          this.bannerNotice = banner.notice || { intro: '', questions: [] };
        }
      }
      this.setData({
        bannerTitle: title,
        regions,
        regionNames: regions.map((r) => r.name),
        bookingWindowState: banner ? banner.bookingWindowState : 'unlimited',
        bookingOpen: banner ? banner.bookingOpen : true,
        windowTip: windowTip(banner),
      });
      this.refreshDates();
      // 套餐按地区配置，且余量始终以服务端库存为准（选择时不本地扣减）
      this.refreshPackages({ keepSelection: false, autoSelect: true });
    });
  },

  currentRegion() {
    return this.data.regions[this.data.regionIndex] || null;
  },

  refreshDates() {
    const region = this.currentRegion();
    if (!region) {
      this.setData({ dates: [], dateFlags: [], dateIndex: 0, slots: [] });
      return Promise.resolve();
    }
    return store.getActivityDates(this.bannerId, region.id).then((dateRes) => {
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
      return Promise.resolve();
    }
    // 余量（capacity - booked）始终来自服务端数据库，每次调用都重新拉取
    return store.getSlotsByRegionDate(this.bannerId, region.id, date).then((slotRes) => {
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
    this.refreshPackages({ keepSelection: false, autoSelect: true });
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

  // 余量完全取服务端库存：选择套餐只改变选中态，不本地扣减；支付成功后再从数据库重新拉取。
  buildPackages(rawPackages, selectedId, autoSelect) {
    const packages = (rawPackages || []).map((p) => {
      const quantity = Number(p.quantity || 0);
      const sold = Number(p.sold || 0);
      const stock = Math.max(0, quantity - sold);
      return {
        id: p.id,
        name: p.name,
        price: p.price,
        quantity,
        sold,
        stock,
        soldOut: stock <= 0,
        selected: false,
        remaining: stock,
      };
    });
    // 传入的选中项已售罄 / 为空时，自动选中第一个有库存的套餐
    let chosenId = selectedId;
    if (autoSelect !== false && (!chosenId || !packages.some((p) => p.id === chosenId && !p.soldOut))) {
      const first = packages.find((p) => !p.soldOut);
      chosenId = first ? first.id : '';
    }
    const decorated = packages.map((p) => Object.assign({}, p, {
      selected: p.id === chosenId,
      remaining: p.stock, // 与数据库余量保持一致，不随选择变化
    }));
    const selectedPackage = decorated.find((p) => p.id === chosenId) || null;
    return {
      packages: decorated,
      selectedPackage,
      selectedPackageId: selectedPackage ? selectedPackage.id : '',
    };
  },

  // 按当前地区重新拉取套餐库存（切换地区 / 预约失败 / 支付成功后均从数据库同步）
  refreshPackages(opts) {
    const keepSelection = !opts || opts.keepSelection !== false;
    const autoSelect = !opts || opts.autoSelect !== false;
    const region = this.currentRegion();
    if (!region) {
      this.setData({ packages: [], selectedPackage: null, selectedPackageId: '' });
      return Promise.resolve();
    }
    // 库存余量（quantity - sold）始终来自服务端数据库
    return store.getPackages(this.bannerId, region.id).then((res) => {
      if (res.error) return;
      const built = this.buildPackages(res.data, keepSelection ? this.data.selectedPackageId : '', autoSelect);
      this.setData({
        packages: built.packages,
        selectedPackage: built.selectedPackage,
        selectedPackageId: built.selectedPackageId,
      });
    });
  },

  // 返回预约页时从数据库同步一次余量（首次进入由 onLoad 拉取，不重复请求）
  onShow() {
    if (this.bannerId && this._entered) {
      this.refreshSlots();
      this.refreshPackages();
    }
    this._entered = true;
  },

  // 内容区下拉刷新（与首页同款三点样式）：重新拉取时段余量与套餐库存，全部以数据库为准
  onPullDownRefresh() {
    if (this.data.refreshing) return;
    this.setData({ refreshing: true });
    if (!this.bannerId) {
      this.setData({ refreshing: false });
      return;
    }
    Promise.all([this.refreshSlots(), this.refreshPackages()])
      .catch(() => {})
      .then(() => this.setData({ refreshing: false }));
  },

  onPackageTap(e) {
    const id = e.currentTarget.dataset.id;
    const pkg = this.data.packages.find((p) => p.id === id);
    if (!pkg) return;
    if (pkg.soldOut) {
      wx.showToast({ title: '该套餐已售罄', icon: 'none' });
      return;
    }
    if (this.data.selectedPackageId === id) return;
    // 仅切换选中态，余量保持数据库数值不变
    const built = this.buildPackages(this.data.packages, id);
    this.setData({
      packages: built.packages,
      selectedPackage: built.selectedPackage,
      selectedPackageId: built.selectedPackageId,
    });
  },

  // 查看预约须知（按当前活动配置）
  goNotice() {
    wx.navigateTo({ url: '/pages/notice/notice?bannerId=' + encodeURIComponent(this.bannerId) });
  },

  // 点击立即预约：校验开放窗口 / 套餐 / 时段 / 登录 → 打开实名弹窗
  onBookTap() {
    if (!this.data.bookingOpen) {
      wx.showToast({
        title: this.data.bookingWindowState === 'upcoming' ? '预约尚未开放' : '预约已结束',
        icon: 'none',
      });
      return;
    }
    if (!this.data.selectedPackage) {
      wx.showToast({ title: this.data.packages.length ? '请选择套餐' : '当前活动暂未配置套餐', icon: 'none' });
      return;
    }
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
    // 身份证号属于敏感个人信息：必须先取得用户对协议与隐私政策的明示同意
    privacy.withConsent(this, () => this.setData({ showRealname: true, realnameAgreed: false }));
  },

  // 授权弹窗回调（同意后继续打开实名弹窗，拒绝则不收集任何实名信息）
  onPrivacyAgree() {
    privacy.onAgree(this);
  },

  onPrivacyDisagree() {
    privacy.onDisagree(this);
  },

  goAgreement() {
    wx.navigateTo({ url: '/pages/agreement/agreement' });
  },

  goPrivacy() {
    wx.navigateTo({ url: '/pages/privacy/privacy' });
  },

  // 实名弹窗底部的协议勾选框
  onRealnameAgreeToggle() {
    this.setData({ realnameAgreed: !this.data.realnameAgreed });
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
    if (!privacy.hasConsent()) {
      wx.showToast({ title: '请先同意用户协议与隐私政策', icon: 'none' });
      return;
    }
    if (!this.data.realnameAgreed) {
      wx.showToast({ title: '请先勾选同意用户协议与隐私政策', icon: 'none' });
      return;
    }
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

  // 支付确认：创建订单后统一调起 wx.requestPayment；历史已支付订单直接出票
  onPayConfirm() {
    if (this.data.paying) return;
    if (!privacy.hasConsent()) {
      this.setData({ showPay: false });
      wx.showToast({ title: '授权已撤回，请重新同意后再预约', icon: 'none' });
      return;
    }
    const user = store.getUser();
    const slot = this.data.selectedSlot;
    const region = this.currentRegion();
    const pkg = this.data.selectedPackage;
    if (!user || !slot || !region || !pkg) return;
    this.setData({ paying: true });
    store
      .createBooking({
        uid: user.uid,
        name: this.data.realnameName.trim(),
        idNumber: this.data.realnameId.trim().toUpperCase(),
        slotId: slot.id,
        packageId: pkg.id,
      })
      .then((payResult) => {
        this.setData({ paying: false });
        if (payResult.error) {
          wx.showModal({ title: '预约失败', content: payResult.error.message, showCancel: false });
          this.setData({ showPay: false });
          this.refreshSlots();
          this.refreshPackages();
          return;
        }
        const bk = payResult.data;
        this.setData({ showPay: false, successBooking: bk, selectedPackageId: '', selectedPackage: null });
        this.refreshPackages({ keepSelection: false, autoSelect: false });
        this.refreshSlots();
        if (bk.payStatus === 'unpaid') {
          // 需要支付的活动：调起微信支付，成功后展示核销二维码
          this.startWechatPay(bk);
          return;
        }
        // 历史已支付订单：直接展示预约成功与核销二维码
        this.setData({ showSuccess: true }, () => this.drawSuccessQr());
      });
  },

  // 发起微信支付（JSAPI）：支付参数全部来自服务端；取消/失败时订单保留，可到「我的预约」继续支付
  startWechatPay(bk) {
    const user = store.getUser();
    wx.showLoading({ title: '发起支付', mask: true });
    store.createPayment(bk.id).then((payRes) => {
      wx.hideLoading();
      if (payRes.error) {
        wx.showModal({
          title: '支付未完成',
          content: payRes.error.message + '。订单已保留，15 分钟内可在「我的预约」中继续支付',
          showCancel: false,
        });
        return;
      }
      const p = payRes.data.payment;
      wx.requestPayment({
        timeStamp: p.timeStamp,
        nonceStr: p.nonceStr,
        package: p.package,
        signType: p.signType,
        paySign: p.paySign,
        success: () => this.waitForPaid(bk.id),
        fail: (err) => {
          const canceled = /cancel/i.test(String((err && err.errMsg) || ''));
          // 保留微信返回的原始 errMsg（如 banned / 小程序违规），便于在真机调试面板定位账号侧限制
          console.warn('[pay] wx.requestPayment fail:', err);
          wx.showModal({
            title: canceled ? '已取消支付' : '支付未完成',
            content: '订单已保留，请于 15 分钟内在「我的预约」中继续支付，超时未支付订单将自动关闭',
            showCancel: false,
          });
        },
      });
    });
  },

  // 支付后轮询服务端确认（支付成功以服务端通知/查单结果为准，最多等待约 5 秒）
  waitForPaid(bookingId, attempt) {
    const n = attempt || 0;
    const user = store.getUser();
    store.getPayStatus(bookingId).then((res) => {
      if (!res.error && res.data.payStatus === 'paid') {
        if (this.data.successBooking && this.data.successBooking.id === bookingId) {
          this.setData({ showSuccess: true }, () => this.drawSuccessQr());
        }
        return;
      }
      if (n < 5) {
        setTimeout(() => this.waitForPaid(bookingId, n + 1), 1000);
      } else {
        wx.showModal({
          title: '支付处理中',
          content: '支付结果确认稍有延迟，稍后可在「我的预约」中查看订单状态',
          showCancel: false,
        });
      }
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
        const code = this.data.successBooking.qrPayload || this.data.successBooking.checkinCode;
        if (!code) return;
        qr.drawToCanvas(entry.node, code, sizePx);
      });
  },

  // 支付成功弹窗内核销码：点击即复制，与「我的预约」凭证弹窗保持一致
  copySuccessCode() {
    const bk = this.data.successBooking;
    const code = bk && (bk.checkinCode || bk.qrPayload);
    if (!code) {
      wx.showToast({ title: '暂无核销码', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: code,
      success: () => wx.showToast({ title: '核销码已复制', icon: 'success' }),
    });
  },

  // 关闭预约成功弹窗
  closeSuccess() {
    this.setData({ showSuccess: false, successBooking: null });
  },

  noop() {},
});
