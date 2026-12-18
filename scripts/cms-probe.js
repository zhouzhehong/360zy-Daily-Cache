const fs = require('node:fs');
const API_BASES = [
  // The current public homepage advertises this Apple CMS interface.
  'https://360zyzz.com/api.php/provide/vod/',
  // Keep the repository's previous host as a fallback for domain migration.
  'https://360zy.com/api.php/provide/vod/'
];
let activeApi = '';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function request(params) {
  if (!activeApi) throw new Error('CMS API host has not been selected');
  const url = new URL(activeApi);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; 360zy-CMS-Probe/1.0)',
      'Referer': 'https://360zy.com/',
      'Accept': 'application/json,text/plain,*/*'
    },
    signal: AbortSignal.timeout(20000)
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url.pathname}?ac=${params.ac || ''}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Non-JSON response: ' + text.slice(0, 160).replaceAll('\\n', ' ').replaceAll('\\r', ' '));
  }

  return data;
}

function countEpisodes(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw.split('$$$').map((group, sourceIndex) => {
    const entries = group.split('#').map((item, episodeIndex) => {
      const value = item.trim();
      if (!value) return null;
      const splitAt = value.indexOf('$');
      return {
        sourceIndex,
        episodeIndex,
        title: splitAt >= 0 ? value.slice(0, splitAt).trim() : `播放${episodeIndex + 1}`,
        hasHttpUrl: splitAt >= 0 && (value.slice(splitAt + 1).trim().startsWith('http://') || value.slice(splitAt + 1).trim().startsWith('https://'))
      };
    }).filter(Boolean);
    return { sourceIndex, count: entries.length, entries };
  });
}

function inspectPlayLink(entry) {
  const splitAt = entry.indexOf('$');
  if (splitAt < 0) return {http:false, extension:'', workerAccepted:false};
  const value = entry.slice(splitAt + 1).trim();
  try {
    const url = new URL(value);
    const path = url.pathname.toLowerCase();
    const extension = path.includes('.') ? path.slice(path.lastIndexOf('.') + 1) : '';
    const http = url.protocol === 'http:' || url.protocol === 'https:';
    const allowed = new Set(['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi']);
    return {http, extension, workerAccepted:http && allowed.has(extension)};
  } catch {
    return {http:false, extension:'', workerAccepted:false};
  }
}

function summarizeDetail(detail) {
  const from = typeof detail.vod_play_from === 'string' ? detail.vod_play_from : '';
  const playUrl = typeof detail.vod_play_url === 'string' ? detail.vod_play_url : '';
  const groups = countEpisodes(playUrl);
  return {
    id:String(detail.vod_id ?? ''),
    name:String(detail.vod_name ?? ''),
    type_id:detail.type_id ?? null,
    type_name:detail.type_name ?? null,
    vod_time:detail.vod_time ?? null,
    play_from_type:typeof detail.vod_play_from,
    play_from:from.slice(0,300),
    play_url_type:typeof detail.vod_play_url,
    play_url_chars:playUrl.length,
    source_group_count:groups.length,
    source_groups:groups.map(group => {
      const rawEntries = group.entries.map(item => {
        const raw = group.sourceIndex >= 0 ? playUrl.split('$$$')[group.sourceIndex].split('#')[item.episodeIndex] : '';
        return {title:item.title, ...inspectPlayLink(raw)};
      });
      return {
        sourceIndex:group.sourceIndex,
        episode_count:group.count,
        titles:group.entries.slice(0,15).map(item=>item.title),
        http_url_entries:rawEntries.filter(item=>item.http).length,
        worker_extension_accepted:rawEntries.filter(item=>item.workerAccepted).length,
        extension_counts:rawEntries.reduce((acc,item)=>{const key=item.extension || '(none)';acc[key]=(acc[key]||0)+1;return acc;},{})
      };
    }),
    raw_url_payload_redacted:true
  };
}

function loadExistingIndexIds() {
  const ids = new Set();
  for (const file of fs.readdirSync(process.cwd())) {
    if (!file.endsWith('.json') || file === 'categories.json' || file === 'sync_state.json') continue;
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Array.isArray(data)) continue;
      for (const item of data) {
        const id = item && (item.id ?? item.vod_id);
        if (id !== undefined && id !== null) ids.add(String(id));
      }
    } catch {}
  }
  return ids;
}
async function selectApi() {
  const errors = [];
  for (const base of API_BASES) {
    activeApi = base;
    try {
      const data = await request({ac:'list'});
      if (!Array.isArray(data.class)) throw new Error('ac=list did not return class[]');
      console.log('CMS_API_SELECTED:', new URL(base).host);
      return data.class;
    } catch (error) {
      errors.push({host:new URL(base).host, error:String(error.message || error)});
    }
  }
  throw new Error('All published/legacy API hosts failed: ' + JSON.stringify(errors));
}


async function probeHomepagePagination() {
  async function getPage(path) {
    const url = new URL(path, 'https://360zy.com/');
    const response = await fetch(url, {
      headers: {
        'User-Agent':'Mozilla/5.0 (compatible; 360zy-CMS-Probe/1.0)',
        'Referer':'https://360zy.com/',
        'Accept':'text/html,application/xhtml+xml'
      },
      signal:AbortSignal.timeout(20000)
    });
    const html = await response.text();
    if (!response.ok) throw new Error(`Homepage HTTP ${response.status} for ${path}`);
    const ids = [];
    const marker = '/voddetail/';
    let cursor = 0;
    while (true) {
      const found = html.indexOf(marker, cursor);
      if (found < 0) break;
      const digitStart = found + marker.length;
      let digitEnd = digitStart;
      while (digitEnd < html.length && html.charCodeAt(digitEnd) >= 48 && html.charCodeAt(digitEnd) <= 57) digitEnd++;
      if (digitEnd > digitStart && html.slice(digitEnd, digitEnd + 5) === '.html') ids.push({id:html.slice(digitStart,digitEnd)});
      cursor = Math.max(digitEnd,found + marker.length);
    }
    return {status:response.status,bytes:Buffer.byteLength(html),ids};
  }
  try {
    const [page1,page2] = await Promise.all([getPage('/'),getPage('/index-2.html')]);
    const firstIds = new Set(page1.ids.map(item=>item.id));
    const indexIds = loadExistingIndexIds();
    const missing = page2.ids.filter(item=>!indexIds.has(item.id));
    console.log('HOMEPAGE_PAGINATION_AND_INDEX_COVERAGE', {
      page1:{status:page1.status,html_bytes:page1.bytes,items:page1.ids.length},
      page2:{status:page2.status,html_bytes:page2.bytes,items:page2.ids.length},
      shared_ids_between_pages:page2.ids.filter(item=>firstIds.has(item.id)).length,
      existing_index_ids:indexIds.size,
      page1_ids_present_in_category_index:page1.ids.filter(item=>indexIds.has(item.id)).length,
      page2_ids_present_in_category_index:page2.ids.filter(item=>indexIds.has(item.id)).length,
      page2_missing_from_category_index:missing.length,
      missing_page2_sample:missing.slice(0,15).map(item=>item.id)
    });
  } catch(error) {
    console.log('HOMEPAGE_PAGINATION_PROBE_FAILED:',String(error.message||error));
  }
}
async function main() {
  console.log('360zy public CMS probe');
  console.log('Started:', new Date().toISOString());
  await probeHomepagePagination();

  const classes = await selectApi();
  const serialCategories = classes
    .filter(item => item && item.type_id != null && item.type_name)
    .filter(item => /连续剧|电视剧|国产剧|香港剧|韩国剧|欧美剧|日本剧|海外剧|泰国剧|台湾剧|动漫|动画|短剧/i.test(String(item.type_name)))
    .slice(0, 8);

  console.log('Category total:', classes.length);
  console.log('Selected serial categories:', serialCategories.map(item => ({
    id:String(item.type_id), name:String(item.type_name)
  })));
  if (!serialCategories.length) throw new Error('No serial/drama categories found in ac=list');

  let detailProbes = 0;
  let pageTwoProbes = 0;
  let pageTwoDetailProbes = 0;

  for (const category of serialCategories) {
    await sleep(500);
    const first = await request({
      ac:'videolist', t:category.type_id, pg:1, pagesize:100
    });
    if (!Array.isArray(first.list)) {
      console.log('LIST_INVALID', {category:category.type_name, keys:Object.keys(first || {})});
      continue;
    }

    const total = Number(first.total);
    const pagecount = Number(first.pagecount);
    console.log('PAGE_1', {
      category_id:String(category.type_id),
      category_name:String(category.type_name),
      total, pagecount, list_count:first.list.length,
      sample:first.list.slice(0,3).map(item => ({
        id:String(item.vod_id ?? ''), name:String(item.vod_name ?? '')
      }))
    });

    if (Number.isFinite(pagecount) && pagecount >= 2) {
      await sleep(500);
      const second = await request({
        ac:'videolist', t:category.type_id, pg:2, pagesize:100
      });
      if (!Array.isArray(second.list)) {
        console.log('PAGE_2_INVALID', {category_name:category.type_name, keys:Object.keys(second || {})});
      } else {
        pageTwoProbes++;
        const firstIds = new Set(first.list.map(item => String(item.vod_id ?? '')));
        const secondIds = second.list.map(item => String(item.vod_id ?? ''));
        console.log('PAGE_2', {
          category_id:String(category.type_id),
          category_name:String(category.type_name),
          total:Number(second.total), pagecount:Number(second.pagecount),
          list_count:second.list.length,
          overlap_with_page_1:secondIds.filter(id => firstIds.has(id)).length,
          sample:second.list.slice(0,3).map(item => ({
            id:String(item.vod_id ?? ''), name:String(item.vod_name ?? '')
          }))
        });
        if (String(category.type_id) === '14' && second.list[0] && second.list[0].vod_id != null) {
          await sleep(500);
          const pageTwoId = String(second.list[0].vod_id);
          const pageTwoDetail = await request({ac:'detail',ids:pageTwoId,at:'json'});
          const pageTwoRecord = Array.isArray(pageTwoDetail.list) ? pageTwoDetail.list.find(item=>String(item.vod_id)===pageTwoId) : null;
          console.log('PAGE_2_DETAIL',pageTwoRecord ? summarizeDetail(pageTwoRecord) : {requested_id:pageTwoId,detail_keys:Object.keys(pageTwoDetail||{})});
          pageTwoDetailProbes++;
        }
      }
    }

    const candidate = first.list.find(item => item && item.vod_id != null);
    if (candidate && detailProbes < 4) {
      await sleep(500);
      const detailResponse = await request({
        ac:'detail', ids:candidate.vod_id, at:'json'
      });
      const details = detailResponse.list;
      if (!Array.isArray(details)) {
        console.log('DETAIL_INVALID', {
          category_name:category.type_name,
          id:String(candidate.vod_id),
          keys:Object.keys(detailResponse || {})
        });
      } else {
        const detail = details.find(item => String(item.vod_id) === String(candidate.vod_id));
        console.log('DETAIL', detail
          ? summarizeDetail(detail)
          : {requested_id:String(candidate.vod_id), returned_ids:details.map(item => String(item.vod_id))});
      }
      detailProbes++;
    }
  }

  console.log('Probe summary:', {
    api_host:new URL(activeApi).host,
    detail_probes:detailProbes,
    page_two_probes:pageTwoProbes,
    page_two_detail_probes:pageTwoDetailProbes,
    completed_at:new Date().toISOString()
  });
}

main().catch(error => {
  console.error('CMS probe failed:', error && error.stack || error);
  process.exitCode = 1;
});
