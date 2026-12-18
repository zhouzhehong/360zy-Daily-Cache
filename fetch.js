const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pinyin } = require('pinyin-pro');

const API_BASE = 'https://360zyzz.com/api.php/provide/vod/';
const R2_PENDING_IDS_FILE = 'r2_pending_ids.json';
const STATE_FILE = 'sync_state.json';
const CATEGORIES_FILE = 'categories.json';
const PAGE_SIZE = 100;
const MAX_PAGES = 10000;
const MAX_RETRIES = 3;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getLetter(name) {
  if (!name) return 'Other';
  const first = String(name)[0];
  if (/[a-z]/i.test(first)) return first.toUpperCase();
  try {
    const result = pinyin(first, { pattern: 'first', toneType: 'none' });
    return result && /^[a-z]$/i.test(result[0]) ? result[0].toUpperCase() : 'Other';
  } catch {
    return 'Other';
  }
}

function safeFilePart(value) {
  const result = String(value).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim();
  if (!result || result === '.' || result === '..' || result.includes('..')) {
    throw new Error(`Invalid filename component: ${value}`);
  }
  return result;
}

function validateManagedFile(file) {
  if (
    typeof file !== 'string' || !file || path.basename(file) !== file ||
    file.includes('..') || !file.endsWith('.json') ||
    [STATE_FILE, CATEGORIES_FILE, 'package.json', 'package-lock.json'].includes(file)
  ) {
    throw new Error(`Invalid managed filename: ${file}`);
  }
  return file;
}

function validateOutputFile(file) {
  if (file === STATE_FILE || file === CATEGORIES_FILE) {
    return file;
  }
  return validateManagedFile(file);
}

async function fetchJson(url, fetchImpl = global.fetch) {
  if (typeof fetchImpl !== 'function') throw new Error('Fetch API is unavailable');
  let lastError;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://360zyzz.com/' }
      });
      if (!response || !response.ok) throw new Error(`HTTP ${response ? response.status : 'unknown'}`);
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid JSON response');
      return data;
    } catch (error) {
      lastError = error;
      if (attempt < MAX_RETRIES) await sleep(1500 * attempt);
    }
  }
  throw new Error(`Request failed after ${MAX_RETRIES} attempts: ${lastError.message}`);
}

function parseInteger(value, field) {
  if (value === undefined || value === null || value === '') throw new Error(`Missing pagination field: ${field}`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`Invalid pagination field: ${field}`);
  return number;
}

function validateVideoList(data, url) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error(`Invalid response: ${url}`);
  if (!Array.isArray(data.list)) throw new Error(`Missing list array: ${url}`);
  return data.list;
}

function normalizeVideo(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawId = raw.vod_id ?? raw.id;
  const rawName = raw.vod_name ?? raw.name;
  if (rawId === undefined || rawId === null || rawName === undefined || rawName === null) return null;
  const id = String(rawId).trim();
  const name = String(rawName).trim();
  if (!id || !name) return null;
  return { id, name };
}

async function getCategories(options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const data = await fetchJson(`${API_BASE}?ac=list`, fetchImpl);
  if (!Array.isArray(data.class)) throw new Error('Category API did not return a class array');
  const categories = data.class
    .filter(item => item && item.type_id !== undefined && item.type_id !== null && item.type_name)
    .map(item => ({ id: String(item.type_id).trim(), name: String(item.type_name).trim() }))
    .filter(item => item.id && item.name && !/福利|伦理/.test(item.name));
  if (categories.length === 0) throw new Error('No valid categories returned by API');
  const ids = new Set();
  const names = new Set();
  for (const category of categories) {
    if (ids.has(category.id)) throw new Error(`Duplicate category ID: ${category.id}`);
    if (names.has(category.name)) throw new Error(`Duplicate category name: ${category.name}`);
    ids.add(category.id);
    names.add(category.name);
    safeFilePart(category.name);
  }
  return categories;
}

function getPaginationMetadata(data) {
  const total = parseInteger(data.total, 'total');
  const pagecount = parseInteger(data.pagecount, 'pagecount');
  if (pagecount > MAX_PAGES) throw new Error(`API pagecount exceeds MAX_PAGES: ${pagecount}`);
  if ((total === 0 && pagecount !== 0) || (total > 0 && pagecount === 0)) {
    throw new Error(`Inconsistent pagination: total=${total}, pagecount=${pagecount}`);
  }
  return { total, pagecount };
}

function getPageFingerprint(list) {
  const ids = list.map(raw => {
    if (!raw || typeof raw !== 'object') return null;
    const id = raw.vod_id ?? raw.id;
    return id === undefined || id === null ? null : String(id);
  });
  return crypto.createHash('sha256').update(JSON.stringify(ids)).digest('hex');
}

async function fetchCategoryPages(category, options = {}) {
  const fetchImpl = options.fetchImpl || global.fetch;
  const wait = options.wait || (() => sleep(1800));
  const hours = options.hours ?? null;
  const result = new Map();
  const stats = {
    category_id: category.id, category_name: category.name, mode: hours === null ? 'full' : 'incremental',
    total: null, pagecount: null, raw_count: 0, normalized_count: 0, unique_count: 0,
    successful_pages: 0, failed_pages: 0, complete: false, last_sync: new Date().toISOString()
  };
  let metadata = null;
  const fingerprints = new Set();

  for (let page = 1; page <= MAX_PAGES; page++) {
    const url = new URL(API_BASE);
    url.searchParams.set('ac', 'videolist');
    url.searchParams.set('t', String(category.id));
    url.searchParams.set('pg', String(page));
    url.searchParams.set('pagesize', String(PAGE_SIZE));
    if (hours !== null) url.searchParams.set('h', String(hours));

    await wait();
    let data;
    try {
      data = await fetchJson(url.toString(), fetchImpl);
    } catch (error) {
      stats.failed_pages++;
      throw new Error(`Category ${category.name}, page ${page}: ${error.message}`);
    }

    const list = validateVideoList(data, url.toString());

    if (page === 1) {
      metadata = getPaginationMetadata(data);
      stats.total = metadata.total;
      stats.pagecount = metadata.pagecount;
      if (metadata.total > 0 && list.length === 0) throw new Error(`Category ${category.name}: first page is empty`);
      if (metadata.total === 0 && list.length > 0) throw new Error(`Category ${category.name}: unexpected records`);
    } else {
      const current = getPaginationMetadata(data);
      if (current.total !== metadata.total || current.pagecount !== metadata.pagecount) {
        throw new Error(`Pagination metadata changed in ${category.name}, page ${page}`);
      }
    }

    if (page === 1 && metadata.pagecount === 0) {
      if (metadata.total !== 0 || list.length !== 0) {
        throw new Error(`Invalid empty category response: ${category.name}`);
      }
      break;
    }

    if (list.length > PAGE_SIZE) throw new Error(`Category ${category.name}, page ${page} exceeded page size`);

    stats.successful_pages++;

    if (list.length === 0) {
      if (page <= metadata.pagecount) throw new Error(`Unexpected empty page ${page}/${metadata.pagecount} in ${category.name}`);
      break;
    }

    const fingerprint = getPageFingerprint(list);
    if (fingerprints.has(fingerprint)) throw new Error(`Repeated page detected in ${category.name}, page ${page}`);
    fingerprints.add(fingerprint);

    for (const raw of list) {
      stats.raw_count++;
      const item = normalizeVideo(raw);
      if (!item) throw new Error(`Invalid video record in ${category.name}, page ${page}`);
      stats.normalized_count++;
      if (result.has(item.id)) throw new Error(`Duplicate video ID ${item.id} in ${category.name}`);
      result.set(item.id, item);
    }

    if (page >= metadata.pagecount) break;
  }

  if (!metadata) throw new Error(`No pagination metadata for ${category.name}`);
  if (stats.successful_pages !== metadata.pagecount) {
    throw new Error(`Incomplete category ${category.name}: fetched ${stats.successful_pages}, expected ${metadata.pagecount} pages`);
  }
  if (stats.raw_count !== metadata.total) {
    throw new Error(`Record count mismatch in ${category.name}: API=${metadata.total}, fetched=${stats.raw_count}`);
  }

  stats.unique_count = result.size;
  stats.complete = true;
  return { items: result, stats };
}

async function fetchAllCategoryItems(category, options = {}) {
  return fetchCategoryPages(category, options);
}

async function fetchRecentCategoryItems(category, options = {}) {
  return fetchCategoryPages(category, { ...options, hours: 24 });
}

function readState(rootDir) {
  const file = path.join(rootDir, STATE_FILE);
  if (!fs.existsSync(file)) return { status: 'not_initialized', managedFiles: [], categories: [] };
  const state = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!state || typeof state !== 'object' || !Array.isArray(state.managedFiles)) {
    throw new Error('Existing sync_state.json is invalid');
  }
  state.managedFiles = [
    ...new Set(
      state.managedFiles.filter(fileName =>
        fileName !== STATE_FILE &&
        fileName !== CATEGORIES_FILE
      )
    )
  ];
  for (const fileName of state.managedFiles) validateManagedFile(fileName);
  return state;
}

function readExistingCategoryItems(rootDir, categoryName, managedFiles) {
  const items = new Map();
  const prefix = `${safeFilePart(categoryName)}_`;
  for (const fileName of managedFiles) {
    if (!fileName.startsWith(prefix)) continue;
    const filePath = path.join(rootDir, fileName);
    if (!fs.existsSync(filePath)) continue;
    const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(content)) throw new Error(`Existing data file is not an array: ${fileName}`);
    for (const raw of content) {
      const item = normalizeVideo(raw);
      if (item) items.set(item.id, item);
    }
  }
  return items;
}

function buildCategoryFiles(categoryName, items) {
  const groups = new Map();
  const prefix = safeFilePart(categoryName);
  for (const item of items.values()) {
    const letter = getLetter(item.name);
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(item);
  }
  const files = new Map();
  for (const [letter, list] of groups) {
    list.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    const fileName = `${prefix}_${letter}.json`;
    validateManagedFile(fileName);
    files.set(fileName, JSON.stringify(list, null, 2));
  }
  return files;
}

function commitTransaction(rootDir, newFiles, obsoleteFiles) {
  const token = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const stageDir = path.join(rootDir, `.sync-stage-${token}`);
  const backupDir = path.join(rootDir, `.sync-backup-${token}`);
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });

  const targets = new Set();
  for (const [fileName, content] of newFiles) {
    validateOutputFile(fileName);
    if (typeof content !== 'string') throw new Error(`Invalid staged content: ${fileName}`);
    JSON.parse(content);
    fs.writeFileSync(path.join(stageDir, fileName), content, 'utf8');
    targets.add(fileName);
  }
  for (const fileName of obsoleteFiles) {
    validateOutputFile(fileName);
    targets.add(fileName);
  }

  const backedUp = [];
  const installed = [];
  try {
    for (const fileName of targets) {
      const target = path.join(rootDir, fileName);
      if (fs.existsSync(target)) {
        fs.renameSync(target, path.join(backupDir, fileName));
        backedUp.push(fileName);
      }
    }
    for (const fileName of newFiles.keys()) {
      fs.renameSync(path.join(stageDir, fileName), path.join(rootDir, fileName));
      installed.push(fileName);
    }
  } catch (error) {
    for (const fileName of installed) {
      const target = path.join(rootDir, fileName);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    }
    for (const fileName of backedUp.reverse()) {
      const backup = path.join(backupDir, fileName);
      const target = path.join(rootDir, fileName);
      if (fs.existsSync(backup)) fs.renameSync(backup, target);
    }
    throw new Error(`Transaction failed: ${error.message}`);
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
  }
}

async function runSync(options = {}) {
  const rootDir = path.resolve(options.rootDir || process.cwd());
  const fetchImpl = options.fetchImpl || global.fetch;
  const wait = options.wait || (() => sleep(1800));
  const fullSync = options.fullSync === true;

  const oldState = readState(rootDir);
  const oldManagedFiles = new Set(oldState.managedFiles);

  const categories = await getCategories({ fetchImpl });
  const newFiles = new Map();
  const statsArray = [];
  const currentManagedFiles = new Set();
  const r2PendingIds = new Set();

  for (const category of categories) {
    const fetched = fullSync
      ? await fetchAllCategoryItems(category, { fetchImpl, wait })
      : await fetchRecentCategoryItems(category, { fetchImpl, wait });

    for (const id of fetched.items.keys()) r2PendingIds.add(String(id));

    let merged;
    if (fullSync) {
      merged = fetched.items;
    } else {
      merged = readExistingCategoryItems(rootDir, category.name, [...oldManagedFiles]);
      for (const [id, item] of fetched.items) merged.set(id, item);
    }

    const categoryFiles = buildCategoryFiles(category.name, merged);
    for (const [fileName, content] of categoryFiles) {
      newFiles.set(fileName, content);
      currentManagedFiles.add(fileName);
    }
    fetched.stats.unique_count = merged.size;
    statsArray.push(fetched.stats);
  }

  if (statsArray.length !== categories.length || statsArray.some(item => !item.complete)) {
    throw new Error('Not all categories completed successfully');
  }

  const obsoleteFiles = fullSync ? [...oldManagedFiles].filter(file => !currentManagedFiles.has(file)) : [];

  const state = {
    status: 'completed', lastSync: new Date().toISOString(), syncMode: fullSync ? 'full' : 'incremental',
    categories: categories.map(item => item.name), managedFiles: [...currentManagedFiles].sort(),
    statistics: {
      totalCategories: categories.length, completedCategories: statsArray.length, failedCategories: 0,
      rawCount: statsArray.reduce((sum, item) => sum + item.raw_count, 0),
      normalizedCount: statsArray.reduce((sum, item) => sum + item.normalized_count, 0),
      uniqueCount: statsArray.reduce((sum, item) => sum + item.unique_count, 0),
      successfulPages: statsArray.reduce((sum, item) => sum + item.successful_pages, 0),
      failedPages: statsArray.reduce((sum, item) => sum + item.failed_pages, 0)
    },
    categoryStatistics: statsArray
  };

  newFiles.set(CATEGORIES_FILE, JSON.stringify(categories, null, 2));
  newFiles.set(STATE_FILE, JSON.stringify(state, null, 2));
  // Transient input for the R2 detail-index step; workflow does not commit this file.
  newFiles.set(R2_PENDING_IDS_FILE, JSON.stringify([...r2PendingIds]));

  commitTransaction(rootDir, newFiles, obsoleteFiles);
  return state;
}

async function main() {
  const fullSync = process.env.FULL_SYNC === 'true' || !fs.existsSync(path.join(process.cwd(), STATE_FILE));
  const state = await runSync({ fullSync });
  console.log(JSON.stringify({ status: state.status, mode: state.syncMode, statistics: state.statistics }, null, 2));
}

if (require.main === module) {
  main().catch(error => {
    console.error('Sync failed:', error);
    process.exitCode = 1;
  });
}

module.exports = {
  getCategories, fetchCategoryPages, fetchAllCategoryItems, fetchRecentCategoryItems,
  normalizeVideo, getLetter, buildCategoryFiles, readState, commitTransaction, runSync
};
