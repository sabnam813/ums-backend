const express = require('express');
const FollowUp = require('../models/FollowUp');
const AssociateDetail = require('../models/AssociateDetail');
const {
  verifyAccess,
  requireFollowUpAccess,
  requirePermission
} = require('../middleware/auth');
const {
  logActivity
} = require('../utils/auditLogger');
const router = express.Router();
router.use(verifyAccess, requireFollowUpAccess);
router.get('/', requirePermission('followUp', 'view'), async (req, res) => {
  try {
    const {
      dateFrom,
      dateTo,
      search,
      limit
    } = req.query;
    const query = {};
    if (dateFrom || dateTo) {
      query.date = {};
      if (dateFrom) query.date.$gte = new Date(dateFrom);
      if (dateTo) {
        const to = new Date(dateTo);
        to.setHours(23, 59, 59, 999);
        query.date.$lte = to;
      }
    }
    if (search) {
      query.$or = [{
        companyName: new RegExp(search, 'i')
      }, {
        talkedTo: new RegExp(search, 'i')
      }, {
        remarks: new RegExp(search, 'i')
      }];
    }
    let finder = FollowUp.find(query).sort({
      date: -1,
      createdAt: -1
    });
    const cap = Number(limit);
    if (cap > 0) finder = finder.limit(cap);
    const followUps = await finder.populate('createdBy', 'username name').lean();

    const allForCounts = await FollowUp.find({}, 'companyName date').sort({ date: 1, createdAt: 1 }).lean();
    const normName = s => String(s || '').trim().toLowerCase();
    const countsByCompany = {};
    allForCounts.forEach(fu => {
      const key = normName(fu.companyName);
      if (!key) return;
      countsByCompany[key] = (countsByCompany[key] || 0) + 1;
    });
    const seenSoFar = {};
    allForCounts.forEach(fu => {
      const key = normName(fu.companyName);
      if (!key) return;
      seenSoFar[key] = (seenSoFar[key] || 0) + 1;
      fu._ordinal = seenSoFar[key];
    });
    const ordinalById = {};
    allForCounts.forEach(fu => { ordinalById[String(fu._id)] = fu._ordinal; });

    const withCounts = followUps.map(fu => {
      const key = normName(fu.companyName);
      return {
        ...fu,
        followUpCount: key ? countsByCompany[key] || 1 : 1,
        followUpOrdinal: ordinalById[String(fu._id)] || 1
      };
    });

    res.json({
      followUps: withCounts,
      total: withCounts.length
    });
  } catch (err) {
    console.error('Failed to fetch follow-ups:', err);
    res.status(500).json({
      message: 'Failed to fetch follow-ups'
    });
  }
});
router.post('/', requirePermission('followUp', 'create'), async (req, res) => {
  try {
    const {
      date,
      companyName,
      talkedTo,
      remarks
    } = req.body;
    const followUp = await FollowUp.create({
      date: date ? new Date(date) : new Date(),
      companyName: companyName || '',
      talkedTo: talkedTo || '',
      remarks: remarks || '',
      createdBy: req.user._id
    });
    const populated = await FollowUp.findById(followUp._id).populate('createdBy', 'username name');
    res.status(201).json({
      followUp: populated
    });
  } catch (err) {
    console.error('Failed to create follow-up:', err);
    res.status(500).json({
      message: 'Failed to create follow-up'
    });
  }
});
const IMPORT_MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
function parseImportDate(v) {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400 * 1000));
    return null;
  }
  const t = String(v).trim();
  if (!t) return null;
  let m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = t.match(/^(\d{1,2})[\s\-./]+([A-Za-z]{3,9})\.?[\s\-./,]+(\d{2,4})$/);
  if (m) {
    const mon = IMPORT_MONTHS[m[2].toLowerCase().slice(0, 4)] ?? IMPORT_MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (mon !== undefined) {
      const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      return new Date(Date.UTC(y, mon, +m[1]));
    }
  }
  m = t.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (m) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return new Date(Date.UTC(y, +m[2] - 1, +m[1]));
  }
  const d = new Date(t);
  return isNaN(d.getTime()) ? null : d;
}
function matchKey(v) {
  const parts = String(v || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/).filter(w => w && !/^(pvt|ltd|private|limited|co|company|the)$/.test(w));
  return parts.join(' ') || String(v || '').toLowerCase().replace(/[\s,.]+/g, ' ').trim();
}
function cut(v, max) {
  return String(v === undefined || v === null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
}
router.post('/bulk-import', requirePermission('followUp', 'import'), async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    if (rows.length === 0) return res.status(400).json({ message: 'No rows to import' });
    if (rows.length > 5000) return res.status(400).json({ message: 'Too many rows in one import (max 5000)' });
    const assocs = await AssociateDetail.find({}).select('consultancyName aliases').lean();
    const byKey = new Map();
    assocs.forEach(a => {
      [a.consultancyName, ...(a.aliases || [])].forEach(n => {
        const k = matchKey(n);
        if (k && !byKey.has(k)) byKey.set(k, a.consultancyName);
      });
    });
    const existing = await FollowUp.find({}).select('date companyName talkedTo remarks').lean();
    const sig = f => `${f.date ? new Date(f.date).toISOString().slice(0, 10) : ''}|${matchKey(f.companyName)}|${String(f.talkedTo || '').toLowerCase().trim()}|${String(f.remarks || '').toLowerCase().trim()}`;
    const seen = new Set(existing.map(sig));
    const failures = [];
    const docs = [];
    const unmatched = new Set();
    let matched = 0;
    rows.forEach((row, idx) => {
      const r = row || {};
      const company = cut(r.companyName, 300);
      const talkedTo = cut(r.talkedTo, 300);
      const remarks = String(r.remarks === undefined || r.remarks === null ? '' : r.remarks).trim().slice(0, 5000);
      if (!company && !talkedTo && !remarks) return;
      const date = parseImportDate(r.date) || new Date();
      let name = company;
      if (company) {
        const hit = byKey.get(matchKey(company));
        if (hit) { name = hit; matched += 1; } else unmatched.add(company);
      }
      const doc = { date, companyName: name, talkedTo, remarks, createdBy: req.user._id };
      const k = sig(doc);
      if (seen.has(k)) {
        failures.push({ row: idx + 1, name: company, reason: 'Already exists (same date, company, person and remarks)' });
        return;
      }
      seen.add(k);
      docs.push(doc);
    });
    let inserted = 0;
    if (docs.length) {
      try {
        const out = await FollowUp.insertMany(docs, { ordered: false });
        inserted = out.length;
      } catch (bulkErr) {
        inserted = (bulkErr.insertedDocs || []).length;
        (bulkErr.writeErrors || []).forEach(we => failures.push({ row: '?', name: '', reason: we.errmsg || 'Database write error' }));
      }
    }
    await logActivity(req, 'followup_bulk_import', { message: `Imported ${inserted} associate follow-up(s), ${failures.length} skipped` });
    res.json({
      total: rows.length,
      created: inserted,
      matched,
      failed: failures.length,
      failures,
      warnings: unmatched.size ? [`Not in Associate Details: ${[...unmatched].slice(0, 20).join(', ')}${unmatched.size > 20 ? '…' : ''}`] : []
    });
  } catch (err) {
    console.error('Failed to import follow-ups:', err);
    res.status(500).json({ message: 'Failed to import follow-ups' });
  }
});
router.put('/:id', requirePermission('followUp', 'edit'), async (req, res) => {
  try {
    const followUp = await FollowUp.findById(req.params.id);
    if (!followUp) return res.status(404).json({
      message: 'Not found'
    });
    const {
      date,
      companyName,
      talkedTo,
      remarks
    } = req.body;
    const update = {};
    if (date !== undefined) update.date = new Date(date);
    if (companyName !== undefined) update.companyName = companyName;
    if (talkedTo !== undefined) update.talkedTo = talkedTo;
    if (remarks !== undefined) update.remarks = remarks;
    const updated = await FollowUp.findByIdAndUpdate(req.params.id, update, {
      new: true,
      runValidators: true
    }).populate('createdBy', 'username name');
    res.json({
      followUp: updated
    });
  } catch (err) {
    console.error('Failed to update follow-up:', err);
    res.status(500).json({
      message: 'Failed to update follow-up'
    });
  }
});
router.delete('/:id', requirePermission('followUp', 'delete'), async (req, res) => {
  try {
    const followUp = await FollowUp.findById(req.params.id);
    if (!followUp) return res.status(404).json({
      message: 'Not found'
    });
    await FollowUp.findByIdAndDelete(req.params.id);
    res.json({
      message: 'Deleted successfully'
    });
  } catch (err) {
    console.error('Failed to delete follow-up:', err);
    res.status(500).json({
      message: 'Failed to delete follow-up'
    });
  }
});
module.exports = router;
