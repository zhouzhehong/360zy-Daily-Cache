'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_CMS_API = 'https://360zyzz.com/api.php/provide/vod/';
const DEFAULT_BUCKET = '360zy';
const DEFAULT_REGION = 'auto';
const PAGE_BATCH_SIZE = 20;
const CMS_CONCURRENCY = 4;
const R2_CONCURRENCY = 8;
const MAX_RETRIES = 3;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function hmac(key, value, encoding) {
  return crypto.createHmac('sha256', key).update(value, 'utf8').digest(encoding);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function awsEncodePath(value) {
  return String(value).split('/').map(part =>
    encodeURIComponent(part).replace(/[!'()*]/g, char =>
      '%' + char.charCodeAt(0).toString(16).toUpperCase()
    )
  ).join('/');
}

function signS3Request(method, urlValue, body, credentials, now = new Date()) {
  const url = new URL(urlValue);
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(body || '');
  const payloadHash = sha256(payload);
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const canonicalHeaders =
    'host:' + url.host.toLowerCase() + '\n' +
    'x-amz-content-sha256:' + payloadHash + '\n' +
    'x-amz-date:' + amzDate + '\n';
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date';
  const canonicalQuery = [...url.searchParams.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]))
    .map(([key, value]) => encodeURIComponent(key).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()) + '=' +
      encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase()))
    .join('&');
  const canonicalRequest = [
    method.toUpperCase(),
    url.pathname || '/',
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const scope = dateStamp + '/' + DEFAULT_REGION + '/s3/aws4_request';
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256(canonicalRequest)
  ].join('\n');

  const kDate = hmac('AWS4' + credentials.secretAccessKey, dateStamp);
  const kRegion = hmac(kDate, DEFAULT_REGION);
  const kService = hmac(kRegion, 's3');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign, 'hex');

  return {
    authorization: 'AWS4-HMAC-SHA256 Credential=' + credentials.accessKeyId + '/' +
      scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature,
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
    'content-type': 'application/json'
  };
}

function chunk(values, size) {
  const result = [];
  for (let i = 0; i < values.length; i += size) result.push(values.slice(i, i + size));
  return result;
}

async function mapLimit(items, limit, mapper) {
  const output = new Array(items.length);
  let next = 0;
  const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await mapper(items[index], index);
    }
  });
  await Promise.all(workers);
  return output;
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function getCatalogueIds(rootDir = process.cwd()) {
  const state = readJson(path.join(rootDir, 'sync_state.json'), null);
  if (!state || !Array.isArray(state.managedFiles)) {
    throw new Error('sync_state.json is missing or invalid; run fetch.js first');
  }

  const ids = new Set();
  for (const filename of state.managedFiles) {
    if (typeof filename !== 'string' || filename.includes('..') ||
        filename.includes('/') || filename.includes('\\') || !filename.endsWith('.json')) {
      throw new Error('Invalid managed filename in sync_state.json');
    }
    const records = readJson(path.join(rootDir, filename), null);
    if (!Array.isArray(records)) throw new Error('Invalid catalogue file: ' + filename);
    for (const record of records) {
      const id = String(record && (record.id ?? record.vod_id) || '').trim();
      if (/^\d+$/.test(id)) ids.add(id);
    }
  }
  return [...ids];
}

function getPendingIds(rootDir = process.cwd(), limit = 0) {
  if (process.env.R2_FULL === 'true') {
    const allIds = getCatalogueIds(rootDir);
    return limit > 0 ? allIds.slice(0, limit) : allIds;
  }

  const pendingPath = path.join(rootDir, 'r2_pending_ids.json');
  let ids = readJson(pendingPath, []);
  if (!Array.isArray(ids)) throw new Error('r2_pending_ids.json must contain an array');
  ids = [...new Set(ids.map(value => String(value).trim()).filter(value => /^\d+$/.test(value)))];

  // A limited manual run with no recently changed records is a smoke test:
  // use a few existing catalogue IDs instead of silently doing nothing.
  if (ids.length === 0 && limit > 0) ids = getCatalogueIds(rootDir);
  return limit > 0 ? ids.slice(0, limit) : ids;
}

async function fetchJson(url, fetchImpl = global.fetch) {
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          'User-Agent': '360zy-R2-Indexer/1.0',
          'Referer': new URL(process.env.CMS_API_BASE || DEFAULT_CMS_API).origin + '/'
        }
      });
      if (!response || !response.ok) {
        throw new Error('CMS HTTP ' + (response ? response.status : 'unknown'));
      }
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('CMS returned invalid JSON');
      }
      return data;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) await sleep(1200 * attempt);
    }
  }
  throw new Error('CMS request failed after ' + MAX_RETRIES + ' attempts: ' + lastError.message);
}

function buildDetailUrl(ids, apiBase = process.env.CMS_API_BASE || DEFAULT_CMS_API) {
  const url = new URL(apiBase);
  url.searchParams.set('ac', 'detail');
  url.searchParams.set('ids', ids.join(','));
  url.searchParams.set('at', 'json');
  return url.toString();
}

async function fetchDetailBatch(ids, options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const data = await fetchJson(buildDetailUrl(ids, options.apiBase), fetchImpl);
  if (Number(data.code) !== 1 || !Array.isArray(data.list)) {
    throw new Error('CMS detail response is invalid');
  }
  const wanted = new Set(ids.map(String));
  return data.list.filter(record => {
    const id = String(record && record.vod_id || '').trim();
    return /^\d+$/.test(id) && wanted.has(id);
  });
}

async function putObject(key, body, options = {}) {
  const accountId = options.accountId || process.env.R2_ACCOUNT_ID;
  const bucket = options.bucket || process.env.R2_BUCKET || DEFAULT_BUCKET;
  const accessKeyId = options.accessKeyId || process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = options.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY;
  const fetchImpl = options.fetchImpl || global.fetch;

  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing R2_ACCOUNT_ID or R2 S3 credentials');
  }

  const endpoint = options.endpoint || ('https://' + accountId + '.r2.cloudflarestorage.com');
  const url = new URL(endpoint.replace(/\/+$/, '') + '/' + bucket + '/' + awsEncodePath(key));
  const payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  let lastError;

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const headers = signS3Request('PUT', url.toString(), payload, {accessKeyId, secretAccessKey});
      const response = await fetchImpl(url, {method: 'PUT', headers, body: payload});
      if (response.ok) return {key, status: response.status, bytes: payload.length};

      const detail = await response.text().catch(() => '');
      lastError = new Error('R2 PUT ' + key + ' failed: HTTP ' + response.status +
        (detail ? ' (' + detail.slice(0, 240) + ')' : ''));
      if (![429, 500, 502, 503, 504].includes(response.status)) throw lastError;
    } catch (error) {
      lastError = error;
      if (error.message.startsWith('R2 PUT ') && !/HTTP (429|500|502|503|504)\b/.test(error.message)) {
        throw error;
      }
    }
    if (attempt < MAX_RETRIES) await sleep(1000 * attempt);
  }
  throw lastError || new Error('R2 upload failed: ' + key);
}

function decodeXml(value) {
  return String(value).replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
}

async function listExistingMediaIds(options = {}) {
  const accountId = options.accountId || process.env.R2_ACCOUNT_ID;
  const bucket = options.bucket || process.env.R2_BUCKET || DEFAULT_BUCKET;
  const accessKeyId = options.accessKeyId || process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = options.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY;
  const fetchImpl = options.fetchImpl || global.fetch;
  if (!accountId || !accessKeyId || !secretAccessKey) throw new Error('Missing R2_ACCOUNT_ID or R2 S3 credentials');

  const endpoint = options.endpoint || ('https://' + accountId + '.r2.cloudflarestorage.com');
  const url = new URL(endpoint.replace(/\/+$/, '') + '/' + bucket + '/');
  const ids = new Set();
  let continuationToken = '';
  let pages = 0;
  const seenTokens = new Set();

  do {
    url.search = '';
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', 'media/');
    if (continuationToken) url.searchParams.set('continuation-token', continuationToken);
    const headers = signS3Request('GET', url.toString(), Buffer.alloc(0), {accessKeyId, secretAccessKey});
    let response;
    let lastError;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        response = await fetchImpl(url, {method: 'GET', headers});
        if (response.ok) break;
        const detail = await response.text().catch(() => '');
        lastError = new Error('R2 LIST failed: HTTP ' + response.status + (detail ? ' (' + detail.slice(0, 240) + ')' : ''));
        if (![429, 500, 502, 503, 504].includes(response.status)) throw lastError;
      } catch (error) {
        lastError = error;
        if (error.message.startsWith('R2 LIST failed: HTTP ') && !/HTTP (429|500|502|503|504)\b/.test(error.message)) throw error;
      }
      if (attempt < MAX_RETRIES) await sleep(1000 * attempt);
    }
    if (!response || !response.ok) throw lastError || new Error('R2 LIST failed');
    const xml = await response.text();
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      const found = /^media\/(\d+)\.json$/.exec(decodeXml(match[1]));
      if (found) ids.add(found[1]);
    }
    pages++;
    const truncated = /<IsTruncated>true<\/IsTruncated>/i.test(xml);
    const tokenMatch = xml.match(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/);
    continuationToken = truncated && tokenMatch ? decodeXml(tokenMatch[1]) : '';
    if (truncated && !continuationToken) throw new Error('R2 LIST is truncated but has no continuation token');
    if (continuationToken) {
      if (seenTokens.has(continuationToken)) throw new Error('R2 LIST repeated a continuation token');
      seenTokens.add(continuationToken);
    }
  } while (continuationToken);

  return {ids, pages};
}

async function getObject(key, options = {}) {
  const accountId = options.accountId || process.env.R2_ACCOUNT_ID;
  const bucket = options.bucket || process.env.R2_BUCKET || DEFAULT_BUCKET;
  const accessKeyId = options.accessKeyId || process.env.R2_ACCESS_KEY_ID;
  const secretAccessKey = options.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY;
  const fetchImpl = options.fetchImpl || global.fetch;
  if (!accountId || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing R2_ACCOUNT_ID or R2 S3 credentials');
  }
  const endpoint = options.endpoint || ('https://' + accountId + '.r2.cloudflarestorage.com');
  const url = new URL(endpoint.replace(/\/+$/, '') + '/' + bucket + '/' + awsEncodePath(key));
  const headers = signS3Request('GET', url.toString(), Buffer.alloc(0), {accessKeyId, secretAccessKey});
  const response = await fetchImpl(url, {method: 'GET', headers});
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error('R2 GET ' + key + ' failed: HTTP ' + response.status +
      (detail ? ' (' + detail.slice(0, 240) + ')' : ''));
  }
  return Buffer.from(await response.arrayBuffer());
}

async function uploadRecords(records, options = {}) {
  const syncedAt = options.syncedAt || new Date().toISOString();
  return mapLimit(records, options.concurrency || R2_CONCURRENCY, record => {
    const id = String(record.vod_id);
    const body = JSON.stringify({schemaVersion: 1, syncedAt, media: record});
    return putObject('media/' + id + '.json', body, options);
  });
}

async function run(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const limit = Number.isSafeInteger(options.limit)
    ? Math.max(0, options.limit)
    : Math.max(0, Number(process.env.R2_LIMIT || 0) || 0);
  const candidateIds = getPendingIds(rootDir, limit);
  const syncedAt = new Date().toISOString();
  const reconcileAll = process.env.FULL_SYNC === 'true' || process.env.R2_FULL === 'true';
  let ids = candidateIds;
  let existingPages = 0;
  let skippedExisting = 0;
  if (reconcileAll && ids.length > 0) {
    const existing = await listExistingMediaIds(options);
    existingPages = existing.pages;
    ids = candidateIds.filter(id => !existing.ids.has(id));
    skippedExisting = candidateIds.length - ids.length;
    console.log(JSON.stringify({r2Reconcile: 'full', catalogueIds: candidateIds.length, existingObjects: existing.ids.size, missingToUpload: ids.length, listPages: existingPages}));
  }

  if (ids.length === 0) {
    const noChangeStats = {status: 'no_changes', syncedAt, requestedIds: candidateIds.length, writtenRecords: 0, skippedExisting, existingListPages: existingPages, missingIds: 0};
    await putObject('meta/last-sync.json', JSON.stringify(noChangeStats, null, 2), options);
    console.log(JSON.stringify(noChangeStats, null, 2));
    return noChangeStats;
  }

  const stats = {
    status: 'completed',
    syncedAt,
    requestedIds: candidateIds.length,
    candidatesToFetch: ids.length,
    skippedExisting,
    existingListPages: existingPages,
    batches: 0,
    writtenRecords: 0,
    missingIds: 0,
    recordsWithPlayUrl: 0,
    recordsWithoutPlayUrl: 0,
    limitedRun: limit > 0
  };

  const batches = chunk(ids, PAGE_BATCH_SIZE);
  const recordsForVerification = new Set();
  for (let offset = 0; offset < batches.length; offset += CMS_CONCURRENCY) {
    const current = batches.slice(offset, offset + CMS_CONCURRENCY);
    const results = await Promise.all(current.map(batch => fetchDetailBatch(batch, options)));
    const records = results.flat();
    const returned = new Set(records.map(record => String(record.vod_id)));
    const requested = current.flat();
    stats.missingIds += requested.filter(id => !returned.has(id)).length;
    stats.recordsWithPlayUrl += records.filter(record =>
      typeof record.vod_play_url === 'string' && record.vod_play_url.trim()
    ).length;
    stats.recordsWithoutPlayUrl += records.filter(record =>
      !(typeof record.vod_play_url === 'string' && record.vod_play_url.trim())
    ).length;

    await uploadRecords(records, {...options, syncedAt});
    for (const record of records) recordsForVerification.add(String(record.vod_id));
    stats.writtenRecords += records.length;
    stats.batches += current.length;
    if (offset + CMS_CONCURRENCY < batches.length) await sleep(150);

    if (stats.batches % 20 === 0 || offset + CMS_CONCURRENCY >= batches.length) {
      console.log(JSON.stringify({
        progress: stats.batches + '/' + batches.length,
        requestedIds: stats.requestedIds,
        writtenRecords: stats.writtenRecords,
        missingIds: stats.missingIds
      }));
    }
  }

  await putObject('meta/last-sync.json', JSON.stringify(stats, null, 2), options);

  // Read one object back immediately to verify both S3 write and read permissions.
  const verificationId = ids.find(id => recordsForVerification.has(id));
  if (verificationId) {
    const stored = await getObject('media/' + verificationId + '.json', options);
    const parsed = JSON.parse(stored.toString('utf8'));
    if (String(parsed?.media?.vod_id || '') !== verificationId) {
      throw new Error('R2 read-back verification failed for media/' + verificationId + '.json');
    }
    stats.readBackVerified = true;
    stats.readBackId = verificationId;
  }
  console.log(JSON.stringify(stats, null, 2));
  if (stats.writtenRecords === 0 && stats.requestedIds > 0) {
    throw new Error('CMS returned no detail records for the requested IDs');
  }
  return stats;
}

if (require.main === module) {
  run().catch(error => {
    console.error('R2 detail-index sync failed:', error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  signS3Request, buildDetailUrl, fetchDetailBatch,
  getCatalogueIds, getPendingIds, putObject, getObject, listExistingMediaIds, uploadRecords, run
};
