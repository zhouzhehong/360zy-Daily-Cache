'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {signS3Request, buildDetailUrl, getPendingIds} = require('./sync-r2-index.js');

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
