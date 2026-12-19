const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { fetchCategoryPages, runSync, readState, buildPublicCategories } = require('./fetch.js');
const { resolveTargetCategory } = require('./scripts/catalogue-classifier.js');

function response(data) {
  return { ok: true, status: 200, json: async () => data };
}

function createItems(start, count) {
  return Array.from({ length: count }, (_, index) => ({
    vod_id: String(start + index),
    vod_name: `Movie ${start + index}`
  }));
}

function createFetch(categories, pageHandler) {
  return async input => {
    const url = new URL(String(input));
    if (url.searchParams.get('ac') === 'list') return response({ class: categories });
    if (url.searchParams.get('ac') === 'videolist') {
      return response(await pageHandler({
        category: url.searchParams.get('t'),
        page: Number(url.searchParams.get('pg')),
        hours: url.searchParams.get('h'),
        pageSize: Number(url.searchParams.get('pagesize'))
      }));
    }
    throw new Error(`Unexpected API URL: ${url}`);
  };
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), '360zy-test-'));
}

test('automatically fetches every page declared by the API', async () => {
  const fetchImpl = createFetch([{ type_id: 1, type_name: '电影' }], async ({ page }) => {
    if (page === 1) return { total: 250, pagecount: 3, list: createItems(1, 100) };
    if (page === 2) return { total: 250, pagecount: 3, list: createItems(101, 100) };
    return { total: 250, pagecount: 3, list: createItems(201, 50) };
  });
  const result = await fetchCategoryPages({ id: '1', name: '电影' }, { fetchImpl, wait: async () => {} });
  assert.equal(result.items.size, 250);
  assert.equal(result.stats.successful_pages, 3);
  assert.equal(result.stats.complete, true);
});

test('uses dynamically returned pagecount', async () => {
  let requestedPages = 0;
  const fetchImpl = createFetch([{ type_id: 99, type_name: '测试分类' }], async ({ page }) => {
    requestedPages++;
    return { total: 3, pagecount: 3, list: [{ vod_id: String(page), vod_name: `Test ${page}` }] };
  });
  const result = await fetchCategoryPages({ id: '99', name: '测试分类' }, { fetchImpl, wait: async () => {} });
  assert.equal(requestedPages, 3);
  assert.equal(result.items.size, 3);
});

test('fails when pagination metadata is missing', async () => {
  const fetchImpl = createFetch([{ type_id: 1, type_name: '电影' }], async () => ({ list: createItems(1, 1) }));
  await assert.rejects(
    fetchCategoryPages({ id: '1', name: '电影' }, { fetchImpl, wait: async () => {} }),
    /Missing pagination field/
  );
});

test('fails when API total does not match fetched records', async () => {
  const fetchImpl = createFetch(
    [{ type_id: 1, type_name: '电影' }],
    async ({ page }) => ({
      total: 250,
      pagecount: 2,
      list: page === 1
        ? createItems(1, 100)
        : createItems(101, 100)
    })
  );

  await assert.rejects(
    fetchCategoryPages(
      { id: '1', name: '电影' },
      {
        fetchImpl,
        wait: async () => {}
      }
    ),
    /Record count mismatch/
  );
});

test('fails when a page is repeated', async () => {
  const repeated = createItems(1, 2);
  const fetchImpl = createFetch([{ type_id: 1, type_name: '电影' }], async () => ({ total: 4, pagecount: 2, list: repeated }));
  await assert.rejects(
    fetchCategoryPages({ id: '1', name: '电影' }, { fetchImpl, wait: async () => {} }),
    /Repeated page detected/
  );
});

test('incremental mode requests the 24-hour API filter', async () => {
  const directory = makeTempDir();
  try {
    const initialFetch = createFetch([{ type_id: 1, type_name: '电影' }], async () => ({ total: 1, pagecount: 1, list: createItems(1, 1) }));
    await runSync({ rootDir: directory, fullSync: true, fetchImpl: initialFetch, wait: async () => {} });
    let observedHours = null;
    const incrementalFetch = createFetch([{ type_id: 1, type_name: '电影' }], async ({ hours }) => {
      observedHours = hours;
      return { total: 1, pagecount: 1, list: createItems(2, 1) };
    });
    await runSync({ rootDir: directory, fullSync: false, fetchImpl: incrementalFetch, wait: async () => {} });
    assert.equal(observedHours, '24');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('failed category preserves previously committed files', async () => {
  const directory = makeTempDir();
  try {
    const initialFetch = createFetch([{ type_id: 1, type_name: '电影' }], async () => ({ total: 1, pagecount: 1, list: createItems(1, 1) }));
    await runSync({ rootDir: directory, fullSync: true, fetchImpl: initialFetch, wait: async () => {} });

    const before = new Map();
    for (const file of fs.readdirSync(directory)) {
      const fullPath = path.join(directory, file);
      if (fs.statSync(fullPath).isFile()) before.set(file, fs.readFileSync(fullPath));
    }

    const failingFetch = createFetch(
      [{ type_id: 1, type_name: '电影' }, { type_id: 2, type_name: '电视剧' }],
      async ({ category }) => {
        if (category === '1') return { total: 1, pagecount: 1, list: createItems(10, 1) };
        throw new Error('Simulated API failure');
      }
    );

    await assert.rejects(
      runSync({ rootDir: directory, fullSync: true, fetchImpl: failingFetch, wait: async () => {} }),
      /Request failed after 3 attempts/
    );

    for (const [file, oldContent] of before) {
      const current = fs.readFileSync(path.join(directory, file));
      assert.deepEqual(current, oldContent);
    }
    assert.equal(readState(directory).status, 'completed');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('unknown JSON files are never deleted', async () => {
  const directory = makeTempDir();
  try {
    const protectedFile = path.join(directory, 'important.json');
    fs.writeFileSync(protectedFile, JSON.stringify({ keep: true }));
    const fetchImpl = createFetch([{ type_id: 1, type_name: '电影' }], async () => ({ total: 1, pagecount: 1, list: createItems(1, 1) }));
    await runSync({ rootDir: directory, fullSync: true, fetchImpl, wait: async () => {} });
    assert.equal(fs.existsSync(protectedFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(protectedFile, 'utf8')), { keep: true });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('readState ignores legacy metadata files in managedFiles', () => {
  const directory = makeTempDir();

  try {
    fs.writeFileSync(
      path.join(directory, 'sync_state.json'),
      JSON.stringify({
        status: 'completed',
        managedFiles: [
          'categories.json',
          'sync_state.json',
          '电影_A.json'
        ]
      })
    );

    const state = readState(directory);

    assert.deepEqual(
      state.managedFiles,
      ['电影_A.json']
    );
  } finally {
    fs.rmSync(directory, {
      recursive: true,
      force: true
    });
  }
});

test('accepts an empty category with zero pages', async () => {
  const result = await fetchCategoryPages(
    { id: '1', name: '电影' },
    {
      wait: async () => {},
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          total: 0,
          pagecount: 0,
          list: []
        })
      })
    }
  );

  assert.equal(result.items.size, 0);
  assert.equal(result.stats.total, 0);
  assert.equal(result.stats.pagecount, 0);
  assert.equal(result.stats.successful_pages, 0);
  assert.equal(result.stats.complete, true);
});


test('short-drama CMS subcategories are canonicalized into one short-drama category', () => {
  const categories = [
    ['46', '爽文短剧'], ['47', '现代都市'], ['48', '脑洞悬疑'],
    ['49', '年代穿越'], ['50', '古装仙侠'], ['51', '反转爽剧'],
    ['52', '女频恋爱'], ['53', '成长逆袭']
  ];
  for (const [id, name] of categories) {
    assert.equal(resolveTargetCategory({ id: '1', name: '测试条目' }, { id, name }), '短剧');
  }
});

test('explicit short-drama tags such as 重生 and 逆袭 override a generic CMS category', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '1', name: '重生后的故事', metadata: { vod_tag: '重生,逆袭' } },
      { id: '13', name: '国产剧' }
    ),
    '短剧'
  );
  // A title word alone is deliberately insufficient; this protects ordinary
  // full-length drama/movies from being reclassified based on a vague title.
  assert.equal(
    resolveTargetCategory({ id: '2', name: '重生' }, { id: '13', name: '国产剧' }),
    '国产剧'
  );
});

test('concerts are separated from variety shows', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '3', name: '某歌手2026世界巡回演唱会' },
      { id: '34', name: '大陆综艺' }
    ),
    '演唱会'
  );
});

test('sports events incorrectly filed in short drama are routed out', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '4', name: '法甲联赛 2026 精彩赛事' },
      { id: '46', name: '爽文短剧' }
    ),
    '足球'
  );
  assert.equal(
    resolveTargetCategory(
      { id: '5', name: 'NBA 常规赛' },
      { id: '46', name: '爽文短剧' }
    ),
    'NBA'
  );
});

test('western drama and anime cannot be reclassified by generic short-drama tag words', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '70', name: 'Western Reborn Series', metadata: { vod_tag: '重生,悬疑' } },
      { id: '16', name: '欧美剧' }
    ),
    '欧美剧'
  );
  assert.equal(
    resolveTargetCategory(
      { id: '71', name: 'Anime Reborn Hero', metadata: { vod_tag: '重生,逆袭' } },
      { id: '40', name: '日韩动漫' }
    ),
    '日韩动漫'
  );
});

test('movie and variety categories stay intact when trope-like tags occur', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '72', name: '普通电影', metadata: { vod_tag: '重生,逆袭' } },
      { id: '6', name: '动作片' }
    ),
    '动作片'
  );
  assert.equal(
    resolveTargetCategory(
      { id: '73', name: '普通综艺', metadata: { vod_tag: '重生,逆袭' } },
      { id: '34', name: '大陆综艺' }
    ),
    '大陆综艺'
  );
  assert.equal(
    resolveTargetCategory(
      { id: '74', name: '普通韩剧', metadata: { vod_tag: '重生,逆袭' } },
      { id: '15', name: '韩国剧' }
    ),
    '韩国剧'
  );
});

test('compound short-drama title patterns are recognized without matching a lone trope word', () => {
  assert.equal(
    resolveTargetCategory(
      { id: '75', name: '重生后逆袭成为首富' },
      { id: '13', name: '国产剧' }
    ),
    '短剧'
  );
  assert.equal(
    resolveTargetCategory(
      { id: '76', name: '重生之门' },
      { id: '13', name: '国产剧' }
    ),
    '国产剧'
  );
});

test('ordinary movies, western series, variety and anime keep their CMS categories', () => {
  assert.equal(resolveTargetCategory({ id: '6', name: '普通影片' }, { id: '6', name: '动作片' }), '动作片');
  assert.equal(resolveTargetCategory({ id: '7', name: 'Ordinary Series' }, { id: '16', name: '欧美剧' }), '欧美剧');
  assert.equal(resolveTargetCategory({ id: '8', name: '普通综艺' }, { id: '34', name: '大陆综艺' }), '大陆综艺');
  assert.equal(resolveTargetCategory({ id: '9', name: '普通动画' }, { id: '40', name: '日韩动漫' }), '日韩动漫');
});

test('incremental category moves remove the stale copy from the old category', async () => {
  const directory = makeTempDir();
  try {
    const categories = [
      { type_id: 1, type_name: '电影' },
      { type_id: 13, type_name: '国产剧' }
    ];
    const initialFetch = createFetch(categories, async ({ category }) => {
      if (category === '1') return { total: 1, pagecount: 1, list: [{ vod_id: '9001', vod_name: '重生逆袭作品' }] };
      return { total: 0, pagecount: 0, list: [] };
    });
    await runSync({ rootDir: directory, fullSync: true, fetchImpl: initialFetch, wait: async () => {} });

    const incrementalFetch = createFetch(categories, async ({ category, hours }) => {
      assert.equal(hours, '24');
      if (category === '1') return { total: 0, pagecount: 0, list: [] };
      return {
        total: 1,
        pagecount: 1,
        list: [{ vod_id: '9001', vod_name: '重生逆袭作品', vod_tag: '重生,逆袭' }]
      };
    });
    const state = await runSync({
      rootDir: directory,
      fullSync: false,
      fetchImpl: incrementalFetch,
      wait: async () => {}
    });

    const shortFile = path.join(directory, '短剧_Z.json');
    assert.equal(fs.existsSync(shortFile), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(shortFile, 'utf8')), [
      { id: '9001', name: '重生逆袭作品' }
    ]);
    assert.equal(fs.existsSync(path.join(directory, '电影_Z.json')), false);
    assert.equal(state.statistics.uniqueCount, 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('same ID returned by incompatible current categories is quarantined, not duplicated', async () => {
  const directory = makeTempDir();
  try {
    const categories = [
      { type_id: 1, type_name: '电影' },
      { type_id: 16, type_name: '欧美剧' }
    ];
    const fetchImpl = createFetch(categories, async () => ({
      total: 1,
      pagecount: 1,
      list: [{ vod_id: '9002', vod_name: '同名冲突记录' }]
    }));
    const state = await runSync({
      rootDir: directory,
      fullSync: true,
      fetchImpl,
      wait: async () => {}
    });

    assert.equal(state.statistics.quarantinedIds, 1);
    assert.equal(fs.existsSync(path.join(directory, '待核验_T.json')), true);
    assert.equal(fs.existsSync(path.join(directory, '电影_T.json')), false);
    assert.equal(fs.existsSync(path.join(directory, '欧美剧_T.json')), false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('canonical root manifest hides legacy short-drama categories and exposes derived folders', () => {
  const categories = [
    { id: '16', name: '欧美剧' },
    { id: '34', name: '大陆综艺' },
    { id: '46', name: '爽文短剧' },
    { id: '47', name: '现代都市' },
    { id: '40', name: '日韩动漫' }
  ];
  const buckets = new Map([
    ['短剧', new Map([['1', {}]])],
    ['演唱会', new Map([['2', {}]])],
    ['待核验', new Map()]
  ]);
  const published = buildPublicCategories(categories, buckets);
  assert.deepEqual(published.map(item => item.name), [
    '欧美剧', '大陆综艺', '日韩动漫', '短剧', '演唱会'
  ]);
  assert.equal(published.some(item => item.name === '爽文短剧'), false);
  assert.equal(published.some(item => item.name === '现代都市'), false);
});

test('deduplicates repeated IDs within one CMS category without failing the full sync', async () => {
  const pages = [
    {
      code: 1, total: 2, pagecount: 2,
      list: [{ vod_id: '5106', vod_name: '同一影片', vod_tag: '' }]
    },
    {
      code: 1, total: 2, pagecount: 2,
      list: [{ vod_id: '5106', vod_name: '同一影片', vod_tag: '动作,剧情' }]
    }
  ];
  let call = 0;
  const result = await fetchCategoryPages(
    { id: '11', name: '剧情片' },
    {
      fetchImpl: async () => new Response(JSON.stringify(pages[call++]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      }),
      wait: async () => {}
    }
  );
  assert.equal(result.items.size, 1);
  assert.equal(result.items.get('5106').name, '同一影片');
  assert.equal(result.items.get('5106').metadata.vod_tag, '动作,剧情');
  assert.equal(result.stats.duplicate_records, 1);
  assert.equal(result.stats.raw_count, 2);
});
