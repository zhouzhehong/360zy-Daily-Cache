'use strict';
const API_BASES=['https://360zyzz.com/api.php/provide/vod/','https://360zy.com/api.php/provide/vod/'];
const {getObject}=require('./sync-r2-index');
async function cms(base,params){
 const u=new URL(base);for(const [k,v] of Object.entries(params))u.searchParams.set(k,String(v));
 const r=await fetch(u,{headers:{'User-Agent':'360zy-title-diagnostic/1.0','Referer':new URL(base).origin+'/','Accept':'application/json'},signal:AbortSignal.timeout(20000)});
 if(!r.ok)throw new Error('CMS HTTP '+r.status+' '+new URL(base).host);
 return r.json();
}
function inspect(d){
 const names=String(d.vod_play_from||'').split('$$$');
 const groups=String(d.vod_play_url||'').split('$$$').map((g,i)=>{
  const entries=g.split('#').map((s,j)=>{
   const x=s.trim();if(!x)return null;
   const n=x.indexOf('$');const title=n>=0?x.slice(0,n).trim():'播放'+(j+1);const url=n>=0?x.slice(n+1).trim():x;
   let ext='',host='',proto='';try{const u=new URL(url);host=u.hostname;proto=u.protocol;ext=u.pathname.split('.').pop().toLowerCase()}catch{}
   const ok=/^https?:\/\//i.test(url)&&!!host&&['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi'].includes(ext);
   return {title,ok,ext:ext||'(none)',host:host||'(invalid)',proto:proto||'(invalid)'};
  }).filter(Boolean);
  return {source:names[i]||'',rawCount:entries.length,accepted:entries.filter(x=>x.ok).length,episodes:entries};
 });
 return {remarks:d.vod_remarks||'',episodeField:d.vod_total??null,playFrom:names,groups,rawCount:groups.reduce((n,g)=>n+g.rawCount,0),acceptedCount:groups.reduce((n,g)=>n+g.accepted,0)};
}
async function detail(base,id){
 const r=await cms(base,{ac:'detail',ids:id,at:'json'});return (r.list||[]).find(x=>String(x.vod_id)===String(id));
}
async function main(){
 for(const base of API_BASES){
  const host=new URL(base).host;
  const searches=['二零一二','2012','Twenty Twelve','Twenty','二零一二 第1季'];
  const found=new Map();
  for(const wd of searches){
   const r=await cms(base,{ac:'videolist',wd,pg:1,pagesize:100});
   const list=(r.list||[]).filter(x=>/二零一二|2012|twenty|twelve/i.test(String(x.vod_name||'')));
   console.log('SEARCH',JSON.stringify({host,wd,total:r.total??null,pagecount:r.pagecount??null,found:list.map(x=>({id:String(x.vod_id),name:x.vod_name,type_id:x.type_id,type_name:x.type_name,remarks:x.vod_remarks}))}));
   for(const x of list)found.set(String(x.vod_id),x);
  }
  if(host==='360zyzz.com'){
   const cats=await cms(base,{ac:'list'});
   const targets=(cats.class||[]).filter(c=>/欧美剧|海外剧|英国/i.test(String(c.type_name||'')));
   for(const c of targets){
    const first=await cms(base,{ac:'videolist',t:c.type_id,pg:1,pagesize:100});
    const n=Number(first.pagecount||1);const pages=await Promise.all(Array.from({length:n-1},(_,i)=>cms(base,{ac:'videolist',t:c.type_id,pg:i+2,pagesize:100})));
    const all=[...(first.list||[]),...pages.flatMap(p=>p.list||[])];
    const list=all.filter(x=>/二零一二|2012|twenty|twelve/i.test(String(x.vod_name||'')));
    console.log('CATEGORY_SCAN',JSON.stringify({host,category:c.type_name,id:String(c.type_id),total:first.total,pagecount:n,found:list.map(x=>({id:String(x.vod_id),name:x.vod_name,type_name:x.type_name,remarks:x.vod_remarks}))}));
    for(const x of list)found.set(String(x.vod_id),x);
   }
  }
  for(const [id,summary] of found){
   const d=await detail(base,id);
   if(!d){console.log('DETAIL_MISSING',JSON.stringify({host,id}));continue;}
   const report={host,id,name:d.vod_name,type_id:d.type_id,type_name:d.type_name,play:inspect(d)};
   console.log('DETAIL',JSON.stringify(report));
   if(host==='360zyzz.com'){
    try{
     const bytes=await getObject('media/'+id+'.json');const w=JSON.parse(bytes.toString('utf8'));const stored=w.media||w;
     console.log('R2',JSON.stringify({id,name:stored.vod_name,syncedAt:w.syncedAt||null,play:inspect(stored),playUrlEqual:String(stored.vod_play_url||'')===String(d.vod_play_url||'')}));
    }catch(e){console.log('R2_ERROR',JSON.stringify({id,error:String(e.message||e)}));}
   }
  }
 }
}
main().catch(e=>{console.error('DIAG_FAILED',e.stack||e);process.exitCode=1});
