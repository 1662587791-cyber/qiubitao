const store = require('../../utils/store');

Page({
  data: {
    intro: '',
    questions: [],
  },

  onLoad(options) {
    const bannerId = (options && options.bannerId) || '';
    this.bannerId = bannerId;
    store.getActivityNotice(bannerId).then((res) => {
      const notice = res.error || !res.data ? { intro: '', questions: [] } : res.data;
      this.setData({
        intro: notice.intro || '',
        questions: notice.questions || [],
      });
    });
  },
});
