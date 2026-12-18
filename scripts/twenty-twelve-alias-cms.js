'use strict';
const API='https://360zyzz.com/api.php/provide/vod/';

async function cms(params){
 const url=new URL(API);
 for(const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
 const response=await fetch(url,{headers:{
  'User-Agent':'360zy-alias-investigation/1.0',
  'Referer':'https://360zyzz.com/',
  'Accept':'application/json'
 },signal:AbortSignal.timeout(20000)});
 if(!response.ok)throw new Error('CMS HTTP '+response.status);
 return response.json();
}

function summarizePlay(detail){
 const from=String(detail.vod_play_from||'').split('$$$');
 const groups=String(detail.vod_play_url||'').split('$$$').map((group,index)=>{
  const entries=group.split('#').map((raw,episodeIndex)=>{
   const text=raw.trim();if(!text)return null;
   const sep=text.indexOf('$');
   const title=sep>=0?text.slice(0,sep).trim():'播放'+(episodeIndex+1);
   const url=sep>=0?text.slice(sep+1).trim():text;
   let ext='',valid=false;
   try{const u=new URL(url);valid=['http:','https:'].includes(u.protocol)&&!!u.hostname;ext=u.pathname.toLowerCase().split('.').pop();}catch{}
   return {title,validHttp:valid,extension:ext||'(none)',workerAccepts:valid&&['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi'].includes(ext)};
  }).filter(Boolean);
  return {source:from[index]||'',entryCount:entries.length,workerAccepted:entries.filter(x=>x.workerAccepts).length,titles:entries.map(x=>x.title),entries};
 });
 return {groups,rawEntryCount:groups.reduce((n,g)=>n+g.entryCount,0),workerAcceptedCount:groups.reduce((n,g)=>n+g.workerAccepted,0)};
}

async function main(){
 const aliases=['二零一二','二零一二第一季','二零一二 第一季','奥运囧事多','奥运囧事多第一季','奥运囧事多 第一季','Twenty Twelve','Twenty Twelve Season 1'];
 const searches=[];
 for(const term of aliases){
  searches.push({scope:'global',term,params:{ac:'videolist',wd:term,pg:1,pagesize:100}});
  searches.push({scope:'欧美剧',term,params:{ac:'videolist',t:16,wd:term,pg:1,pagesize:100}});
  searches.push({scope:'海外剧',term,params:{ac:'videolist',t:32,wd:term,pg:1,pagesize:100}});
 }
 const seen=new Map();
 for(const item of searches){
  const response=await cms(item.params);
  const list=Array.isArray(response.list)?response.list:[];
  const matches=list.filter(v=>{
   const name=String(v.vod_name||'');
   return /二零一二|奥运囧事多|twenty\s*twelve/i.test(name);
  });
  console.log('CMS_ALIAS_SEARCH',JSON.stringify({
   scope:item.scope,term:item.term,total:response.total??null,pagecount:response.pagecount??null,
   returned:list.length,matched:matches.map(v=>({id:String(v.vod_id),name:v.vod_name,type_id:v.type_id,type_name:v.type_name,year:v.vod_year,remarks:v.vod_remarks}))
  }));
  for(const v of matches)seen.set(String(v.vod_id),v);
 }
 for(const id of seen.keys()){
  const response=await cms({ac:'detail',ids:id,at:'json'});
  const d=(response.list||[]).find(v=>String(v.vod_id)===id);
  if(!d){console.log('CMS_DETAIL_MISSING',id);continue;}
  console.log('CMS_DETAIL_RESULT',JSON.stringify({
   id:String(d.vod_id),name:d.vod_name,type_id:d.type_id,type_name:d.type_name,
   year:d.vod_year,remarks:d.vod_remarks,total:d.vod_total??null,
   playFrom:String(d.vod_play_from||'').split('$$$'),
   playback:summarizePlay(d)
  }));
 }
 console.log('CMS_ALIAS_DIAGNOSTIC_SUMMARY',JSON.stringify({uniqueMatchingIds:[...seen.keys()],matchedRecords:seen.size}));
}
main().catch(error=>{console.error('CMS_ALIAS_DIAGNOSTIC_FAILED',error.stack||error);process.exitCode=1;});
