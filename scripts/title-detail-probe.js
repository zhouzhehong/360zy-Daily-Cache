'use strict';

const API_BASES = [
  'https://360zyzz.com/api.php/provide/vod/',
  'https://360zy.com/api.php/provide/vod/'
];
const { getObject } = require('./sync-r2-index');

async function cms(base, params) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
  const response = await fetch(url, {headers:{
    'User-Agent':'360zy-title-detail-diagnostic/1.2',
    'Referer':new URL(base).origin+'/',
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

async function inspectId(base, id) {
  const detailResponse=await cms(base,{ac:'detail',ids:id,at:'json'});
  const detail=(detailResponse.list||[]).find(x=>String(x.vod_id)===String(id));
  if (!detail) { console.log('DETAIL_MISSING',JSON.stringify({host:new URL(base).host,id})); return; }
  const play=summarizePlay(detail);
  console.log('DETAIL_SUMMARY',JSON.stringify({host:new URL(base).host,id:String(detail.vod_id),name:detail.vod_name,type_id:detail.type_id,type_name:detail.type_name,remarks:detail.vod_remarks,total:detail.vod_total,play}));
  if (new URL(base).host!=='360zyzz.com') return;
  try {
    const bytes=await getObject('media/'+id+'.json');
    const wrapper=JSON.parse(bytes.toString('utf8'));
    const stored=wrapper.media || wrapper;
    console.log('R2_COMPARE',JSON.stringify({
      id:String(stored.vod_id),name:stored.vod_name,syncedAt:wrapper.syncedAt||null,
      r2Play:summarizePlay(stored),
      cmsR2PlayUrlEqual:String(detail.vod_play_url||'')===String(stored.vod_play_url||'')
    }));
  } catch (error) {
    console.log('R2_READ_ERROR',JSON.stringify({id,error:String(error.message||error)}));
  }
}

async function searchHost(base) {
  const host=new URL(base).host;
  try {
    const terms=['终局第一季','The Endgame','终局'];
    for (const term of terms) {
      const result=await cms(base,{ac:'videolist',wd:term,pg:1,pagesize:100});
      const matches=(result.list||[]).filter(x=>/终局|endgame/i.test(String(x.vod_name||'')));
      console.log('CMS_SEARCH',JSON.stringify({host,term,total:result.total,pagecount:result.pagecount,candidates:matches.map(x=>({id:String(x.vod_id),name:x.vod_name,type_id:x.type_id,type_name:x.type_name}))}));
      for (const item of matches) await inspectId(base,String(item.vod_id));
    }
  } catch(error) {
    console.log('HOST_SEARCH_FAILED',JSON.stringify({host,error:String(error.message||error)}));
  }
}

async function main() {
  for (const base of API_BASES) await searchHost(base);
  const knownIds=['112005','111922','110592','109665'];
  for (const id of knownIds) await inspectId(API_BASES[0],id);
}
main().catch(error=>{console.error('TITLE_DIAGNOSTIC_FAILED',error.stack||error);process.exitCode=1;});
