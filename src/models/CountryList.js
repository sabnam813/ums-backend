const mongoose = require('mongoose');

const periodSchema = new mongoose.Schema({
  startDate: { type: Date, default: null },
  endDate: { type: Date, default: null }
}, { _id: false });

const countryListSchema = new mongoose.Schema({
  country: { type: mongoose.Schema.Types.ObjectId, ref: 'Country', required: true, index: true },
  direct: { type: Boolean, default: false },
  universityName: { type: String, required: [true, 'University name is required'], trim: true, maxlength: 300 },
  channelPartner: { type: String, trim: true, default: '', maxlength: 300 },
  remarks: { type: String, trim: true, default: '', maxlength: 1000 },
  periods: { type: [periodSchema], default: [] },
  latestStart: { type: Date, default: null },
  latestEnd: { type: Date, default: null },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' }
}, { timestamps: true });

function latestOf(periods) {
  let best = null;
  (periods || []).forEach(p => {
    const key = (p.startDate ? new Date(p.startDate).getTime() : 0) || (p.endDate ? new Date(p.endDate).getTime() : 0);
    const endKey = p.endDate ? new Date(p.endDate).getTime() : 0;
    if (!best || key > best.key || (key === best.key && endKey > best.endKey)) best = { key, endKey, p };
  });
  return best ? best.p : null;
}

countryListSchema.statics.latestOf = latestOf;

countryListSchema.pre('save', function (next) {
  const l = latestOf(this.periods);
  this.latestStart = l ? l.startDate || null : null;
  this.latestEnd = l ? l.endDate || null : null;
  next();
});

countryListSchema.index({ country: 1, universityName: 1 });
countryListSchema.index({ channelPartner: 1 });
countryListSchema.index({ latestStart: -1 });

module.exports = mongoose.model('CountryList', countryListSchema);
