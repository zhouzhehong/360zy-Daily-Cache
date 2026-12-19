'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {signS3Request, buildDetailUrl, getPendingIds, listExistingMediaIds} = require('./sync-r2-index.js');

test('builds the CMS detail URL with all requested IDs', () => {
  const url = new URL(buildDetailUrl(['123', '456'], 'https://360zyzz.com/api.php/provide/vod/'));
  assert.equal(url.searchParams.get('ac'), 'detail');
  assert.equal(url.searchParams.get('ids'), '123,456');
  assert.equal(url.searchParams.get('at'), 'json');
});

test('signs an R2 S3 request without exposing credentials', () => {
  const headers = signS3Request(
    'PUT',
    'https://example.r2.cloudflarestorage.com/360zy/media/123.json',
    Buffer.from('{"ok":true}'),
    {accessKeyId: 'test-access', secretAccessKey: 'test-secret'},
    new Date('2026-12-18T12:00:00.000Z')
  );
  assert.match(headers.authorization, /^AWS4-HMAC-SHA256 Credential=test-access\//);
  assert.match(headers.authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date/);
  assert.equal(headers['x-amz-date'], '20261218T120000Z');
  assert.equal(headers['x-amz-content-sha256'].length, 64);
});

test('uses a small catalogue sample when a smoke test has no pending changes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-index-test-'));
  try {
    fs.writeFileSync(path.join(dir, 'sync_state.json'), JSON.stringify({managedFiles:['电影_A.json']}));
    fs.writeFileSync(path.join(dir, '电影_A.json'), JSON.stringify([{id:'123',name:'测试剧'},{id:'456',name:'测试剧二'}]));
    fs.writeFileSync(path.join(dir, 'r2_pending_ids.json'), '[]');
    assert.deepEqual(getPendingIds(dir, 1), ['123']);
  } finally {
    fs.rmSync(dir, {recursive:true, force:true});
  }
});


test('lists all existing media IDs across paginated R2 object listings', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({url: new URL(url), init});
    if (calls.length === 1) {
      return {
        ok: true, status: 200,
        text: async () => '<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>next&amp;page</NextContinuationToken><Contents><Key>media/123.json</Key></Contents><Contents><Key>other/999.json</Key></Contents></ListBucketResult>'
      };
    }
    return {
      ok: true, status: 200,
      text: async () => '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>media/456.json</Key></Contents><Contents><Key>media/not-a-number.json</Key></Contents></ListBucketResult>'
    };
  };
  const result = await listExistingMediaIds({
    accountId: 'account',
    bucket: '360zy',
    accessKeyId: 'test-access',
    secretAccessKey: 'test-secret',
    fetchImpl
  });
  assert.deepEqual([...result.ids].sort(), ['123', '456']);
  assert.equal(result.pages, 2);
  assert.equal(calls[0].url.searchParams.get('prefix'), 'media/');
  assert.equal(calls[0].url.searchParams.get('list-type'), '2');
  assert.equal(calls[1].url.searchParams.get('continuation-token'), 'next&page');
  assert.equal(calls.every(call => call.init.method === 'GET'), true);
});
