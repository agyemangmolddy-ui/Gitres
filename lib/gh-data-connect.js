const BASE_URL = 'https://ghdataconnect.com/api/v1';

function getToken() {
  const token = process.env.GH_DATA_CONNECT_API_TOKEN;
  if (!token) throw new Error('GH_DATA_CONNECT_API_TOKEN is not configured.');
  return token;
}

async function request(path, options = {}) {
  const response = await fetch(BASE_URL + path, {
    ...options,
    headers: {
      Authorization: 'Bearer ' + getToken(),
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    signal: AbortSignal.timeout(15000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error('GH Data Connect returned an unreadable response.'); }
  if (!response.ok) {
    const error = new Error(data.message || 'GH Data Connect request failed.');
    error.status = response.status;
    error.providerResponse = data;
    throw error;
  }
  return data;
}

function getPurchaseDetails(order) {
  const network = String(order.network || '').trim().toLowerCase().replace(/[ _-]+/g, '');
  const phone = String(order.recipient_phone || '').trim();
  const reference = String(order.provider_reference || '');
  if (!reference) throw new Error('A supplier reference has not been assigned to this order.');

  if (network === 'atishare') {
    const capacity = Number(order.data_mb || String(order.bundle_size).match(/[0-9]+/)?.[0]);
    if (!Number.isInteger(capacity) || capacity < 1000 || capacity > 100000) {
      throw new Error('AT iShare bundles need a valid capacity in MB (1,000–100,000).');
    }
    return { path: '/createIshareBundleOrder', body: { msisdn: phone, capacity, reference } };
  }

  const networkMap = {
    mtn: 'mtn',
    telecel: 'telecel',
    at: 'atbigtime',
    atbigtime: 'atbigtime'
  };
  const providerNetwork = networkMap[network];
  if (!providerNetwork) throw new Error('This network is not supported by GH Data Connect. Use MTN, Telecel, AT Big Time or AT iShare.');

  const labelMatch = String(order.bundle_size || '').match(/[0-9]+(?:\.[0-9]+)?/);
  const mb = Number(order.data_mb);
  const capacity = labelMatch ? Number(labelMatch[0]) : (Number.isInteger(mb / 1024) ? mb / 1024 : NaN);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 100) {
    throw new Error('This bundle needs a whole-number capacity in GB (1–100) before it can be sent to the supplier.');
  }
  return { path: '/purchaseBundle', body: { network: providerNetwork, msisdn: phone, capacity, reference } };
}

async function getAllNetworks() {
  return request('/getAllNetworks', { method: 'GET' });
}

async function purchase(order) {
  const details = getPurchaseDetails(order);
  return request(details.path, { method: 'POST', body: JSON.stringify(details.body) });
}

async function getWalletBalance() {
  return request('/getWalletBalance', { method: 'GET' });
}

async function checkStatus(reference) {
  return request('/checkOrderStatus/' + encodeURIComponent(reference), { method: 'GET' });
}

module.exports = { getAllNetworks, purchase, checkStatus, getWalletBalance };
