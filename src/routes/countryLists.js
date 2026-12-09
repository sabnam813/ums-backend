const mongoose = require('mongoose');
const express = require('express');
const CountryList = require('../models/CountryList');
const Country = require('../models/Country');
const { verifyAccess, requirePermission } = require('../middleware/auth');
const { softDelete, softDeleteMany } = require('../utils/trashHelper');
const { logActivity } = require('../utils/auditLogger');

const router = express.Router();
router.use(verifyAccess);

const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };

function allowedCountryIds(user) {
  if (user.role === 'super_admin' || user.allCountries) return null;
  return (user.countries || []).map(c => String(c && c._id ? c._id : c)).filter(id => mongoose.Types.ObjectId.isValid(id));
}

function canCountry(user, id) {
  const ids = allowedCountryIds(user);
  return ids === null || ids.includes(String(id));
}

function parseBool(v) {
  if (typeof v === 'boolean') return v;
  const t = String(v === undefined || v === null ? '' : v).trim().toLowerCase();
  return ['1', 'true', 'yes', 'y', 'direct', 'x', 'on'].includes(t);
}

function isValidObjectId(id) {
  return mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === String(id);
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function clamp(v, max) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\s+/g, ' ').trim().slice(0, max);
}

function parseDate(v) {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    if (v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 86400 * 1000));
    return null;
  }
  const s = String(v).trim();
  if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  m = s.match(/^(\d{1,2})[\s\-./]+([A-Za-z]{3,9})\.?[\s\-./,]+(\d{2,4})$/);
  if (m) {
    const mon = MONTHS[m[2].toLowerCase().slice(0, 4)] ?? MONTHS[m[2].toLowerCase().slice(0, 3)];
    if (mon !== undefined) {
      const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
      return new Date(Date.UTC(y, mon, +m[1]));
    }
  }
  m = s.match(/^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})$/);
  if (m) {
    const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
    return new Date(Date.UTC(y, +m[2] - 1, +m[1]));
  }
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function cleanPeriods(list) {
  const out = [];
  const seen = new Set();
  (Array.isArray(list) ? list : []).forEach(p => {
    const startDate = parseDate(p && p.startDate);
    const endDate = parseDate(p && p.endDate);
    if (!startDate && !endDate) return;
    const k = `${startDate ? startDate.getTime() : ''}|${endDate ? endDate.getTime() : ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ startDate, endDate });
  });
  return out.slice(0, 200);
}

function sortPeriods(periods) {
  return [...periods].sort((a, b) => {
    const ak = a.startDate ? new Date(a.startDate).getTime() : 0;
    const bk = b.startDate ? new Date(b.startDate).getTime() : 0;
    return bk - ak;
  });
}

function buildClean(body, partial) {
  const errors = [];
  const out = {};
  if (!partial || body.universityName !== undefined) {
    const n = clamp(body.universityName, 300);
    if (!n) errors.push('University name is required');
    else out.universityName = n;
  }
  if (body.direct !== undefined) out.direct = parseBool(body.direct);
  else if (!partial) out.direct = false;
  if (!partial || body.remarks !== undefined) out.remarks = clamp(body.remarks, 1000);
  if (!partial || body.channelPartner !== undefined) out.channelPartner = clamp(body.channelPartner, 300);
  if (!partial || body.periods !== undefined) {
    let periods = body.periods;
    if (!Array.isArray(periods) && (body.startDate || body.endDate)) periods = [{ startDate: body.startDate, endDate: body.endDate }];
    out.periods = sortPeriods(cleanPeriods(periods));
  }
  return { errors, clean: out };
}

function shape(doc) {
  const o = doc.toObject ? doc.toObject() : doc;
  const l = CountryList.latestOf(o.periods);
  return { ...o, latestStart: l ? l.startDate || null : null, latestEnd: l ? l.endDate || null : null, periodCount: (o.periods || []).length };
}

router.get('/countries', requirePermission('countryList', 'view'), async (req, res) => {
  try {
    const allowed = allowedCountryIds(req.user);
    const filter = allowed === null ? {} : { _id: { $in: allowed } };
    const [countries, counts] = await Promise.all([
      Country.find(filter).select('name flag flagImage code status').sort({ name: 1 }).lean(),
      CountryList.aggregate([{ $group: { _id: '$country', total: { $sum: 1 }, direct: { $sum: { $cond: ['$direct', 1, 0] } }, expiring: { $sum: { $cond: [{ $and: [{ $gt: ['$latestEnd', null] }, { $lte: ['$latestEnd', expiryCutoff()] }] }, 1, 0] } } } }])
    ]);
    const by = new Map(counts.map(c => [String(c._id), c]));
    res.json({
      countries: countries.map(c => {
        const k = by.get(String(c._id));
        const total = k ? k.total : 0;
        const direct = k ? k.direct : 0;
        return { _id: c._id, name: c.name, flag: c.flag, flagImage: c.flagImage, code: c.code, count: total, direct, indirect: total - direct, expiring: k ? k.expiring : 0 };
      })
    });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load countries' });
  }
});

router.get('/options', requirePermission('countryList', 'view'), async (req, res) => {
  try {
    const cid = String(req.query.country || '');
    if (!isValidObjectId(cid) || !canCountry(req.user, cid)) return res.json({ channelPartners: [] });
    const partners = await CountryList.distinct('channelPartner', { country: cid });
    res.json({ channelPartners: partners.filter(Boolean).sort((a, b) => a.localeCompare(b)) });
  } catch (err) {
    res.status(500).json({ message: 'Failed to load options' });
  }
});

router.get('/', requirePermission('countryList', 'view'), async (req, res) => {
  try {
    const { q, channelPartner, dateFrom, dateTo, direct, limit = 10000 } = req.query;
    const cid = String(req.query.country || '');
    if (!isValidObjectId(cid)) return res.status(400).json({ message: 'Country is required' });
    if (!canCountry(req.user, cid)) return res.status(403).json({ message: 'No access to this country' });
    const clauses = [{ country: new mongoose.Types.ObjectId(cid) }];
    if (direct === 'direct') clauses.push({ direct: true });
    if (direct === 'indirect') clauses.push({ direct: { $ne: true } });
    if (channelPartner) clauses.push({ channelPartner: new RegExp(`^\\s*${escapeRegex(String(channelPartner).trim())}\\s*$`, 'i') });
    if (dateFrom || dateTo) {
      const range = {};
      if (dateFrom) { const f = new Date(dateFrom); f.setUTCHours(0, 0, 0, 0); range.$gte = f; }
      if (dateTo) { const t = new Date(dateTo); t.setUTCHours(23, 59, 59, 999); range.$lte = t; }
      clauses.push({ latestStart: range });
    }
    if (q && String(q).trim()) {
      const rx = new RegExp(escapeRegex(String(q).trim()), 'i');
      clauses.push({ $or: [{ universityName: rx }, { channelPartner: rx }, { remarks: rx }] });
    }
    const rows = await CountryList.find(clauses.length ? { $and: clauses } : {})
      .sort({ universityName: 1, createdAt: 1 })
      .limit(Math.min(Number(limit) || 10000, 20000))
      .lean();
    const out = rows.map(shape);
    const dcount = out.filter(r => r.direct).length;
    res.json({ rows: out, total: out.length, direct: dcount, indirect: out.length - dcount });
  } catch (err) {
    res.status(500).json({ message: 'Failed to fetch university list' });
  }
});

router.post('/', requirePermission('countryList', 'create'), async (req, res) => {
  try {
    const cid = String((req.body || {}).country || '');
    if (!isValidObjectId(cid)) return res.status(400).json({ message: 'Country is required' });
    if (!canCountry(req.user, cid)) return res.status(403).json({ message: 'No access to this country' });
    const { errors, clean } = buildClean(req.body || {}, false);
    if (errors.length) return res.status(400).json({ message: errors[0], errors });
    const doc = await CountryList.create({ ...clean, country: cid, createdBy: req.user._id, updatedBy: req.user._id });
    await logActivity(req, 'countrylist_create', {
      targetType: 'CountryList', targetId: doc._id, message: `Added university list entry "${doc.universityName}"`
    });
    res.status(201).json({ row: shape(doc) });
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to create entry' });
  }
});

router.post('/bulk-import', requirePermission('countryList', 'import'), async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
    const cid = String(req.body?.country || '');
    if (!isValidObjectId(cid)) return res.status(400).json({ message: 'Country is required' });
    if (!canCountry(req.user, cid)) return res.status(403).json({ message: 'No access to this country' });
    if (rows.length === 0) return res.status(400).json({ message: 'No rows to import' });
    if (rows.length > 5000) return res.status(400).json({ message: 'Too many rows in one import (max 5000)' });
    const existing = await CountryList.find({ country: cid }).select('universityName channelPartner').lean();
    const key = (u, c) => `${String(u || '').toLowerCase().trim()}|${String(c || '').toLowerCase().trim()}`;
    const byKey = new Map();
    existing.forEach(d => { if (!byKey.has(key(d.universityName, d.channelPartner))) byKey.set(key(d.universityName, d.channelPartner), d._id); });

    const failures = [];
    let added = 0;
    let updated = 0;
    for (let idx = 0; idx < rows.length; idx++) {
      const row = rows[idx] || {};
      const name = clamp(row.universityName, 300);
      const partner = clamp(row.channelPartner, 300);
      const startDate = parseDate(row.startDate);
      const endDate = parseDate(row.endDate);
      if (!name) {
        if (partner || startDate || endDate) failures.push({ row: idx + 1, name: '', reason: 'Missing university name' });
        continue;
      }
      try {
        const k = key(name, partner);
        const id = byKey.get(k);
        if (id) {
          const doc = await CountryList.findById(id);
          if (!doc) continue;
          if (startDate || endDate) {
            const merged = cleanPeriods([...(doc.periods || []).map(p => ({ startDate: p.startDate, endDate: p.endDate })), { startDate, endDate }]);
            doc.periods = sortPeriods(merged);
          }
          if (row.direct !== undefined && String(row.direct).trim() !== '') doc.direct = parseBool(row.direct);
          if (clamp(row.remarks, 1000)) doc.remarks = clamp(row.remarks, 1000);
          doc.updatedBy = req.user._id;
          await doc.save();
          updated += 1;
        } else {
          const doc = await CountryList.create({
            universityName: name,
            country: cid,
            direct: parseBool(row.direct),
            remarks: clamp(row.remarks, 1000),
            channelPartner: partner,
            periods: sortPeriods(cleanPeriods([{ startDate, endDate }])),
            createdBy: req.user._id,
            updatedBy: req.user._id
          });
          byKey.set(k, doc._id);
          added += 1;
        }
      } catch (e) {
        failures.push({ row: idx + 1, name, reason: e.message || 'Database error' });
      }
    }
    await logActivity(req, 'countrylist_bulk_import', { message: `Imported university list: ${added} added, ${updated} updated, ${failures.length} skipped` });
    res.json({ total: rows.length, created: added + updated, added, updated, failed: failures.length, failures });
  } catch (err) {
    res.status(500).json({ message: 'Failed to import university list' });
  }
});

router.post('/bulk-edit', requirePermission('countryList', 'bulkEdit'), async (req, res) => {
  try {
    const { ids, updates } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ message: 'No rows selected' });
    const validIds = ids.filter(isValidObjectId);
    if (validIds.length === 0) return res.status(400).json({ message: 'No valid ids provided' });
    const partner = updates && clamp(updates.channelPartner, 300);
    const startDate = updates && parseDate(updates.startDate);
    const endDate = updates && parseDate(updates.endDate);
    if (!partner && !startDate && !endDate && !(updates && updates.direct !== undefined && updates.direct !== '')) return res.status(400).json({ message: 'No valid fields to update' });
    const allowedB = allowedCountryIds(req.user);
    const scopeB = allowedB === null ? {} : { country: { $in: allowedB } };
    const docs = await CountryList.find({ _id: { $in: validIds }, ...scopeB });
    const directVal = updates && updates.direct !== undefined && updates.direct !== '' ? parseBool(updates.direct) : null;
    let count = 0;
    for (const doc of docs) {
      if (directVal !== null) doc.direct = directVal;
      if (partner) doc.channelPartner = partner;
      if (startDate || endDate) {
        const merged = cleanPeriods([...(doc.periods || []).map(p => ({ startDate: p.startDate, endDate: p.endDate })), { startDate, endDate }]);
        doc.periods = sortPeriods(merged);
      }
      doc.updatedBy = req.user._id;
      await doc.save();
      count += 1;
    }
    await logActivity(req, 'countrylist_bulk_edit', { message: `Bulk-updated ${count} university list row(s)` });
    res.json({ message: `Updated ${count} row(s)`, modifiedCount: count });
  } catch (err) {
    res.status(500).json({ message: 'Failed to bulk update' });
  }
});

router.delete('/bulk-delete', requirePermission('countryList', 'delete'), async (req, res) => {
  try {
    const { ids } = req.body || {};
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ message: 'No rows selected' });
    const validIds = ids.filter(isValidObjectId);
    if (validIds.length === 0) return res.status(400).json({ message: 'No valid ids provided' });
    const allowedD = allowedCountryIds(req.user);
    const docs = await CountryList.find({ _id: { $in: validIds }, ...(allowedD === null ? {} : { country: { $in: allowedD } }) });
    await softDeleteMany({
      modelName: 'CountryList', docs, userId: req.user._id, userName: req.user.name || req.user.username,
      metaFor: d => ({ universityName: d.universityName })
    });
    await logActivity(req, 'countrylist_bulk_delete', { message: `Bulk-moved ${docs.length} university list row(s) to trash` });
    res.json({ deleted: docs.length });
  } catch (err) {
    res.status(500).json({ message: 'Failed to bulk delete' });
  }
});

router.put('/:id', requirePermission('countryList', 'edit'), async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const doc = await CountryList.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: 'Row not found' });
    if (!canCountry(req.user, doc.country)) return res.status(403).json({ message: 'No access to this country' });
    const { errors, clean } = buildClean(req.body || {}, true);
    if (errors.length) return res.status(400).json({ message: errors[0], errors });
    Object.assign(doc, clean);
    doc.updatedBy = req.user._id;
    await doc.save();
    await logActivity(req, 'countrylist_update', {
      targetType: 'CountryList', targetId: doc._id, message: `Updated university list entry "${doc.universityName}"`
    });
    res.json({ row: shape(doc) });
  } catch (err) {
    res.status(400).json({ message: err.message || 'Failed to update entry' });
  }
});

router.delete('/:id', requirePermission('countryList', 'delete'), async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) return res.status(400).json({ message: 'Invalid id' });
    const doc = await CountryList.findById(req.params.id);
    if (!doc) return res.status(404).json({ message: 'Row not found' });
    if (!canCountry(req.user, doc.country)) return res.status(403).json({ message: 'No access to this country' });
    await softDelete({
      modelName: 'CountryList', doc, userId: req.user._id, userName: req.user.name || req.user.username,
      meta: { universityName: doc.universityName }
    });
    await logActivity(req, 'countrylist_delete', {
      targetType: 'CountryList', targetId: doc._id, message: `Moved university list entry "${doc.universityName}" to trash`
    });
    res.json({ message: 'Moved to trash' });
  } catch (err) {
    res.status(500).json({ message: 'Failed to delete entry' });
  }
});

const EXPIRY_DAYS = 30;

function expiryCutoff() {
  return new Date(Date.now() + EXPIRY_DAYS * 24 * 60 * 60 * 1000);
}

async function countExpiring(user) {
  const allowed = allowedCountryIds(user);
  const match = { latestEnd: { $ne: null, $lte: expiryCutoff() } };
  if (allowed !== null) match.country = { $in: allowed.map(id => new mongoose.Types.ObjectId(id)) };
  return CountryList.countDocuments(match);
}

router.countExpiring = countExpiring;
router.EXPIRY_DAYS = EXPIRY_DAYS;

module.exports = router;
