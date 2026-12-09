const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function normalizeIntake(v) {
  if (v === undefined || v === null) return v;
  const t = String(v).trim();
  const m = /^([A-Za-z]+)\.?,?\s+(\d{4})$/.exec(t);
  if (!m) return t;
  const idx = MONTHS.findIndex(x => x.toLowerCase() === m[1].slice(0, 3).toLowerCase());
  return idx < 0 ? t : `${MONTHS[idx]} ${m[2]}`;
}

module.exports = { normalizeIntake };
