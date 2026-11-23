const store = require('../../utils/store');

Page({
  data: {
    questions: [],
  },

  onLoad() {
    store.getNotice().then((res) => {
      const notice = res.error ? { questions: [] } : res.data;
      this.setData({
        questions: notice.questions || [],
      });
    });
  },
});
