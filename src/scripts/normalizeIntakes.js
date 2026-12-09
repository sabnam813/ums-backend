const Application = require('../models/Application');
const { normalizeIntake } = require('../utils/intake');

async function normalizeIntakes() {
  let changed = 0;
  for (const field of ['initialIntake', 'deferredIntake']) {
    const values = await Application.distinct(field);
    for (const v of values) {
      if (!v) continue;
      const n = normalizeIntake(v);
      if (n !== v) {
        const r = await Application.updateMany({ [field]: v }, { $set: { [field]: n } });
        changed += r.modifiedCount || 0;
      }
    }
  }
  return changed;
}

module.exports = { normalizeIntakes };
