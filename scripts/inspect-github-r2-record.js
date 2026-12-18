'use strict';
const fs=require('node:fs');
const {getObject}=require('./sync-r2-index');

function summarize(media){
 const groups=String(media.vod_play_url||'').split('$$$').map((group,index)=>{
  const entries=group.split('#').map((raw,i)=>{
   const text=raw.trim(); if(!text)return null;
   const pos=text.indexOf('$'); const title=pos>=0?text.slice(0,pos).trim():'播放'+(i+1);
   const url=pos>=0?text.slice(pos+1).trim():text;
   let ext='',http=false;
   try{const u=new URL(url);http=['http:','https:'].includes(u.protocol)&&!!u.hostname;ext=u.pathname.toLowerCase().split('.').pop();}catch{}
   return {title,http,extension:ext,workerAccepts:http&&['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi'].includes(ext)};
  }).filter(Boolean);
  return {sourceIndex:index,entries:entries.length,accepted:entries.filter(x=>x.workerAccepts).length,titles:entries.map(x=>x.title)};
 });
 return {name:media.vod_name,type_id:media.type_id,type_name:media.type_name,remarks:media.vod_remarks,total:media.vod_total??null,sourceCount:groups.length,rawEntries:groups.reduce((n,x)=>n+x.entries,0),workerAccepted:groups.reduce((n,x)=>n+x.accepted,0),groups};
}
async function main(){
 const id='12009';
 const category=JSON.parse(fs.readFileSync('剧情片_L.json','utf8'));
 const entry=category.find(x=>String(x.id)===id);
 console.log('GITHUB_CATALOGUE',JSON.stringify({file:'剧情片_L.json',found:!!entry,entry:entry||null,count:category.length}));
 const state=JSON.parse(fs.readFileSync('sync_state.json','utf8'));
 console.log('GITHUB_SYNC_STATE',JSON.stringify({lastSync:state.lastSync,syncMode:state.syncMode,status:state.status,managedFile:state.managedFiles.includes('剧情片_L.json'),itemCount:state.statistics.uniqueCount,totalCategories:state.statistics.totalCategories}));
 try{
  const bytes=await getObject('media/'+id+'.json');
  const wrapper=JSON.parse(bytes.toString('utf8')); const media=wrapper.media||wrapper;
  console.log('R2_DETAIL',JSON.stringify({found:true,id:String(media.vod_id),syncedAt:wrapper.syncedAt||null,summary:summarize(media)}));
 }catch(error){console.log('R2_DETAIL',JSON.stringify({found:false,error:String(error.message||error)}));}
 try{
  const bytes=await getObject('meta/last-sync.json');
  const meta=JSON.parse(bytes.toString('utf8'));
  console.log('R2_LAST_SYNC',JSON.stringify(meta));
 }catch(error){console.log('R2_LAST_SYNC_ERROR',String(error.message||error));}
}
main().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
