const AssociateDetail = require('../models/AssociateDetail');

async function renumberAssociates() {
  const stat = await AssociateDetail.aggregate([
    { $group: { _id: null, n: { $sum: 1 }, max: { $max: '$sno' }, min: { $min: '$sno' }, distinct: { $addToSet: '$sno' } } },
    { $project: { n: 1, max: 1, min: 1, d: { $size: '$distinct' } } }
  ]);
  if (!stat.length) return 0;
  const { n, max, min, d } = stat[0];
  if (min === 1 && max === n && d === n) return 0;
  const docs = await AssociateDetail.find({}).select('_id sno createdAt').lean();
  docs.sort((a, b) => {
    const sa = a.sno == null ? Infinity : a.sno;
    const sb = b.sno == null ? Infinity : b.sno;
    if (sa !== sb) return sa - sb;
    const ta = new Date(a.createdAt || 0).getTime();
    const tb = new Date(b.createdAt || 0).getTime();
    if (ta !== tb) return ta - tb;
    return String(a._id).localeCompare(String(b._id));
  });
  const ops = [];
  docs.forEach((doc, i) => {
    if (doc.sno !== i + 1) ops.push({ updateOne: { filter: { _id: doc._id }, update: { $set: { sno: i + 1 } } } });
  });
  if (ops.length) await AssociateDetail.bulkWrite(ops);
  return ops.length;
}

module.exports = { renumberAssociates };
