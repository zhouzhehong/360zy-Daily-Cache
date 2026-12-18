'use strict';

const API = 'https://360zyzz.com/api.php/provide/vod/';
const { getObject } = require('./sync-r2-index');

async function cms(params) {
  const url = new URL(API);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetch(url, {headers:{
    'User-Agent':'360zy-title-detail-diagnostic/1.1',
    'Referer':'https://360zyzz.com/',
    'Accept':'application/json'
  }, signal:AbortSignal.timeout(20000)});
  if (!response.ok) throw new Error('CMS HTTP ' + response.status);
  return response.json();
}

function summarizePlay(detail) {
  const raw = String(detail.vod_play_url || '');
  const from = String(detail.vod_play_from || '').split('$$$');
  const groups = raw.split('$$$').map((group, sourceIndex) => {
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
      const allowed = new Set(['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi']);
      const accepted = /^https?:\/\//i.test(url) && !!hostname && !url.includes('@') && allowed.has(extension);
      return {title, accepted, extension:extension || '(none)', protocol:protocol || '(invalid)', host:hostname || '(invalid)'};
    }).filter(Boolean);
    return {sourceIndex, sourceName:from[sourceIndex] || '(unnamed source)', rawEntryCount:entries.length, workerAcceptedCount:entries.filter(x=>x.accepted).length, entries};
  });
  return {rawChars:raw.length, sourceGroupCount:groups.length, totalRawEntries:groups.reduce((n,g)=>n+g.rawEntryCount,0), totalWorkerAccepted:groups.reduce((n,g)=>n+g.workerAcceptedCount,0), groups};
}

async function inspectId(id, sourceName) {
  const detailResponse=await cms({ac:'detail',ids:id,at:'json'});
  const detail=(detailResponse.list||[]).find(x=>String(x.vod_id)===String(id));
  if (!detail) { console.log('DETAIL_MISSING',JSON.stringify({id,sourceName})); return; }
  const cmsSummary={id:String(detail.vod_id),name:detail.vod_name,type_id:detail.type_id,type_name:detail.type_name,remarks:detail.vod_remarks,total:detail.vod_total,play:summarizePlay(detail)};
  console.log('CMS_DETAIL_SUMMARY',JSON.stringify(cmsSummary));
  try {
    const bytes=await getObject('media/'+id+'.json');
    const wrapper=JSON.parse(bytes.toString('utf8'));
    const stored=wrapper.media || wrapper;
    console.log('R2_DETAIL_SUMMARY',JSON.stringify({
      id:String(stored.vod_id),name:stored.vod_name,syncedAt:wrapper.syncedAt||null,
      play:summarizePlay(stored),
      cmsR2PlayUrlEqual:String(detail.vod_play_url||'')===String(stored.vod_play_url||'')
    }));
  } catch (error) {
    console.log('R2_READ_ERROR',JSON.stringify({id,error:String(error.message||error)}));
  }
}

async function main() {
  const categories=await cms({ac:'list'});
  if (!Array.isArray(categories.class)) throw new Error('CMS ac=list has no class[]');
  const western=categories.class.filter(x=>/欧美剧/i.test(String(x.type_name||'')));
  console.log('WESTERN_CATEGORIES',JSON.stringify(western.map(x=>({id:String(x.type_id),name:x.type_name}))));
  const candidates=[];
  for (const category of western) {
    const first=await cms({ac:'videolist',t:category.type_id,pg:1,pagesize:100});
    const pagecount=Number(first.pagecount||1);
    const pages=await Promise.all(Array.from({length:Math.max(0,pagecount-1)},(_,i)=>cms({ac:'videolist',t:category.type_id,pg:i+2,pagesize:100})));
    const all=[...(first.list||[]),...pages.flatMap(x=>x.list||[])];
    const found=all.filter(x=>/终局|endgame/i.test(String(x.vod_name||'')));
    console.log('WESTERN_CATEGORY_SCAN',JSON.stringify({id:String(category.type_id),name:category.type_name,total:first.total,pagecount,listCount:all.length,found:found.map(x=>({id:String(x.vod_id),name:x.vod_name,remarks:x.vod_remarks}))}));
    candidates.push(...found);
  }
  const searchTerms=['终局第一季','The Endgame','终局'];
  for (const term of searchTerms) {
    const result=await cms({ac:'videolist',wd:term,pg:1,pagesize:100});
    const matches=(result.list||[]).filter(x=>/终局|endgame/i.test(String(x.vod_name||'')));
    console.log('CMS_SEARCH',JSON.stringify({term,total:result.total,pagecount:result.pagecount,candidates:matches.map(x=>({id:String(x.vod_id),name:x.vod_name,type_id:x.type_id,type_name:x.type_name}))}));
    candidates.push(...matches);
  }
  const unique=[...new Map(candidates.map(x=>[String(x.vod_id),x])).values()];
  if (!unique.length) throw new Error('No Endgame/终局 entry found in CMS western drama categories or title searches');
  for (const item of unique) await inspectId(String(item.vod_id),'catalogue/search');
}
main().catch(error=>{console.error('TITLE_DIAGNOSTIC_FAILED',error.stack||error);process.exitCode=1;});
