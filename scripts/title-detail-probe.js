'use strict';

const API = 'https://360zyzz.com/api.php/provide/vod/';
const { getObject } = require('./sync-r2-index');

async function cms(params) {
  const url = new URL(API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetch(url, {headers:{
    'User-Agent':'360zy-title-detail-diagnostic/1.0',
    'Referer':'https://360zyzz.com/',
    'Accept':'application/json'
  }, signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error('CMS HTTP ' + response.status);
  return response.json();
}

function summarizePlay(detail) {
  const raw = String(detail.vod_play_url || '');
  const from = String(detail.vod_play_from || '').split('$$$');
  const urlGroups = raw.split('$$$');
  const allowed = new Set(['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi']);
  const groups = urlGroups.map((group, sourceIndex) => {
    const entries = group.split('#').map((rawEntry, index) => {
      const entry = rawEntry.trim();
      if (!entry) return null;
      const splitAt = entry.indexOf('$');
      const title = splitAt >= 0 ? entry.slice(0, splitAt).trim() : '播放' + (index + 1);
      const url = splitAt >= 0 ? entry.slice(splitAt + 1).trim() : entry;
      let extension = '', protocol = '', hostname = '';
      try {
        const parsed = new URL(url);
        extension = parsed.pathname.toLowerCase().includes('.') ? parsed.pathname.toLowerCase().split('.').pop() : '';
        protocol = parsed.protocol;
        hostname = parsed.hostname;
      } catch {}
      const accepted = /^https?:\/\//i.test(url) && !!hostname && allowed.has(extension);
      return {title, accepted, extension:extension || '(none)', protocol:protocol || '(invalid)', host:hostname || '(invalid)'};
    }).filter(Boolean);
    return {sourceIndex, sourceName:from[sourceIndex] || '(unnamed source)', rawEntryCount:entries.length, workerAcceptedCount:entries.filter(x=>x.accepted).length, entries};
  });
  return {vod_play_from:from, rawChars:raw.length, sourceGroupCount:urlGroups.length, totalRawEntries:groups.reduce((n,g)=>n+g.rawEntryCount,0), totalWorkerAccepted:groups.reduce((n,g)=>n+g.workerAcceptedCount,0), groups};
}

async function main() {
  const list = await cms({ac:'videolist',wd:'终局',pg:1,pagesize:100});
  if (!Array.isArray(list.list)) throw new Error('CMS search returned no list[]');
  const candidates = list.list.filter(x => String(x.vod_name || '').includes('终局'));
  console.log('CMS_SEARCH', JSON.stringify({
    total:list.total ?? null, pagecount:list.pagecount ?? null, rawCount:list.list.length,
    candidates:candidates.map(x=>({id:String(x.vod_id),name:x.vod_name,type_id:x.type_id,type_name:x.type_name}))
  }));
  if (!candidates.length) throw new Error('No title containing 终局 found by CMS search. Try another search parameter.');
  for (const item of candidates) {
    const id=String(item.vod_id);
    const detailResponse=await cms({ac:'detail',ids:id,at:'json'});
    const detail=(detailResponse.list||[]).find(x=>String(x.vod_id)===id);
    if (!detail) { console.log('DETAIL_MISSING',id); continue; }
    const cmsSummary={id,name:detail.vod_name,type_id:detail.type_id,type_name:detail.type_name,play:summarizePlay(detail)};
    console.log('CMS_DETAIL_SUMMARY',JSON.stringify(cmsSummary));
    try {
      const bytes=await getObject('media/'+id+'.json');
      const wrapper=JSON.parse(bytes.toString('utf8'));
      const stored=wrapper.media || wrapper;
      const r2Summary={id:String(stored.vod_id),name:stored.vod_name,syncedAt:wrapper.syncedAt || null,play:summarizePlay(stored)};
      console.log('R2_DETAIL_SUMMARY',JSON.stringify(r2Summary));
      console.log('CMS_R2_PLAY_URL_EQUAL',String(detail.vod_play_url||'')===String(stored.vod_play_url||''));
    } catch (error) {
      console.log('R2_READ_ERROR',id,String(error.message||error));
    }
  }
}
main().catch(error=>{console.error('TITLE_DIAGNOSTIC_FAILED',error.stack||error);process.exitCode=1;});
