const store = require('../../utils/store');

Page({
  data: {
    addresses: [],
    showForm: false,
    editingId: '',
    formName: '',
    formPhone: '',
    formDetail: '',
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    store.getAddresses().then((res) => {
      this.setData({ addresses: res.error ? [] : res.data });
    });
  },

  openAdd() {
    this.setData({ showForm: true, editingId: '', formName: '', formPhone: '', formDetail: '' });
  },

  openEdit(e) {
    const id = e.currentTarget.dataset.id;
    const addr = this.data.addresses.find((a) => a.id === id);
    if (!addr) return;
    this.setData({
      showForm: true,
      editingId: addr.id,
      formName: addr.name,
      formPhone: addr.phone,
      formDetail: addr.detail,
    });
  },

  closeForm() {
    this.setData({ showForm: false });
  },

  onNameInput(e) { this.setData({ formName: e.detail.value }); },
  onPhoneInput(e) { this.setData({ formPhone: e.detail.value }); },
  onDetailInput(e) { this.setData({ formDetail: e.detail.value }); },

  onSave() {
    const name = this.data.formName.trim();
    const phone = this.data.formPhone.trim();
    const detail = this.data.formDetail.trim();
    if (!name) { wx.showToast({ title: '请填写收货人', icon: 'none' }); return; }
    if (!/^1\d{10}$/.test(phone)) { wx.showToast({ title: '手机号格式不正确', icon: 'none' }); return; }
    if (!detail) { wx.showToast({ title: '请填写详细地址', icon: 'none' }); return; }
    store
      .saveAddress({ id: this.data.editingId || undefined, name, phone, detail })
      .then((res) => {
        if (res.error) {
          wx.showToast({ title: res.error.message, icon: 'none' });
          return;
        }
        this.setData({ showForm: false });
        this.refresh();
        wx.showToast({ title: this.data.editingId ? '已保存' : '已添加', icon: 'success' });
      });
  },

  onDelete(e) {
    const id = e.currentTarget.dataset.id;
    wx.showModal({
      title: '删除地址',
      content: '确定删除该地址吗？',
      confirmColor: '#B44C7D',
      success: (res) => {
        if (!res.confirm) return;
        store.removeAddress(id).then(() => {
          this.refresh();
          wx.showToast({ title: '已删除', icon: 'success' });
        });
      },
    });
  },

  noop() {},
});
