const mongoose = require('mongoose');
const schema = new mongoose.Schema({
  report: { type: mongoose.Schema.Types.ObjectId, ref: 'DailyReport', required: true, index: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  date: { type: String, required: true, index: true },
  name: { type: String, trim: true, maxlength: 120, default: 'image.jpg' },
  mime: { type: String, default: 'image/jpeg' },
  size: { type: Number, required: true },
  data: { type: Buffer, required: true }
}, { timestamps: true });
schema.index({ createdAt: 1 }, { expireAfterSeconds: 32 * 24 * 60 * 60 });
module.exports = mongoose.model('DailyReportImage', schema);
