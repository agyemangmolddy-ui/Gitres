const express = require('express');
const { pool } = require('../lib/db');
const { requireAuth, requireRole } = require('../lib/auth');
const ghDataConnect = require('../lib/gh-data-connect');
const router = express.Router();

function normalizeSupplierCatalogue(payload) {
  if (!payload?.success || !Array.isArray(payload.data)) {
    throw new Error('GH Data Connect returned an invalid bundle catalogue.');
  }

  const bundles = [];
  for (const network of payload.data) {
    const networkName = String(network?.name || network?.key || '').trim();
    const networkKey = String(network?.key || networkName).toLowerCase().replace(/[ _-]+/g, '');
    const isIshare = networkKey === 'atishare' || /ishare/i.test(networkName);
    if (!networkName || !Array.isArray(network.bundles)) continue;

    for (const item of network.bundles) {
      const capacity = Number(item?.capacity);
      const price = Number(item?.price);
      if (!Number.isFinite(capacity) || capacity <= 0 || !Number.isFinite(price) || price < 0) continue;

      const dataMb = isIshare ? capacity : Math.round(capacity * 1024);
      const size = isIshare ? `${capacity.toLocaleString('en-GH')} MB` : `${capacity} GB`;
      bundles.push({
        id: `supplier-${networkKey}-${item.id}`,
        network: networkName,
        bundle_size: size,
        data_mb: dataMb,
        validity_label: 'Validity not specified by supplier',
        price,
        provider_product_code: String(item.id),
        is_active: true
      });
    }
  }
  return bundles;
}

router.get('/', async (_req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    if (process.env.GH_DATA_CONNECT_API_TOKEN) {
      const catalogue = await ghDataConnect.getAllNetworks();
      const bundles = normalizeSupplierCatalogue(catalogue);
      return res.json({ success: true, source: 'ghdataconnect', bundles });
    }

    // Keep the existing database catalogue available as a fallback until the supplier token is configured.
    const result = await pool.query("SELECT id,network,bundle_size,data_mb,validity_label,price FROM telecom_bundles WHERE is_active=true ORDER BY network,price");
    res.json({ success: true, source: 'database', bundles: result.rows });
  } catch (error) {
    next(error);
  }
});

router.get('/manage', requireAuth, requireRole('admin'), async (_req, res, next) => {
  try {
    const result = await pool.query('SELECT id,network,bundle_size,data_mb,validity_label,price,is_active FROM telecom_bundles ORDER BY network,price');
    res.json({ success: true, bundles: result.rows });
  } catch (error) { next(error); }
});

router.post('/', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    const { network, bundleSize, dataMb, validityLabel, price, providerProductCode } = req.body || {};
    const n = String(network || '').trim();
    const size = String(bundleSize || '').trim();
    const validity = String(validityLabel || '').trim();
    const amount = Number(price);
    const mb = dataMb == null || dataMb === '' ? null : Number(dataMb);
    if (n.length < 2 || n.length > 40 || !size || size.length > 60 ||
        !validity || validity.length > 80 || !Number.isFinite(amount) ||
        amount <= 0 || amount > 100000 ||
        !(mb === null || (Number.isInteger(mb) && mb > 0 && mb <= 10000000))) {
      return res.status(400).json({ error: 'Enter valid network, bundle size, validity, price and optional data size.' });
    }
    const result = await pool.query(
      'INSERT INTO telecom_bundles(network,bundle_size,data_mb,validity_label,price,provider_product_code) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,network,bundle_size,data_mb,validity_label,price,is_active',
      [n, size, mb, validity, amount, String(providerProductCode || '').trim() || null]
    );
    res.status(201).json({ success: true, bundle: result.rows[0] });
  } catch (error) { next(error); }
});

router.patch('/:id', requireAuth, requireRole('admin'), async (req, res, next) => {
  try {
    if (typeof req.body?.isActive !== 'boolean') return res.status(400).json({ error: 'isActive must be true or false.' });
    const result = await pool.query(
      'UPDATE telecom_bundles SET is_active=$1,updated_at=NOW() WHERE id=$2 RETURNING id,is_active',
      [req.body.isActive, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Bundle not found.' });
    res.json({ success: true, bundle: result.rows[0] });
  } catch (error) { next(error); }
});

module.exports = router;
