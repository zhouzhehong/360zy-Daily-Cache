'use strict';

const API='https://360zyzz.com/api.php/provide/vod/';

async function request(params){
  const url=new URL(API);
  for(const [key,value] of Object.entries(params)) url.searchParams.set(key,String(value));
  const response=await fetch(url,{headers:{
    'User-Agent':'360zy-genre-title-search/1.0',
    'Referer':'https://360zyzz.com/',
    'Accept':'application/json'
  },signal:AbortSignal.timeout(20000)});
  if(!response.ok) throw new Error('CMS HTTP '+response.status);
  const data=await response.json();
  if(!data||typeof data!=='object') throw new Error('CMS returned invalid JSON');
  return data;
}

function inspectPlayUrl(raw){
  const sourceGroups=String(raw||'').split('$$$');
  const groups=sourceGroups.map((group,index)=>{
    const entries=group.split('#').map((entry,episodeIndex)=>{
      const value=entry.trim();
      if(!value)return null;
      const separator=value.indexOf('$');
      const title=separator>=0?value.slice(0,separator).trim():'播放'+(episodeIndex+1);
      const url=separator>=0?value.slice(separator+1).trim():value;
      let ext='',validHttp=false;
      try{
        const parsed=new URL(url);
        validHttp=['http:','https:'].includes(parsed.protocol)&&!!parsed.hostname;
        ext=parsed.pathname.includes('.')?parsed.pathname.split('.').pop().toLowerCase():'';
      }catch{}
      const accepted=validHttp&&['m3u8','mp4','m4v','mpd','flv','mov','mkv','webm','ts','avi'].includes(ext);
      return {title,validHttp,extension:ext||'(none)',workerAccepts:accepted};
    }).filter(Boolean);
    return {sourceIndex:index,episodeCount:entries.length,workerAcceptedCount:entries.filter(x=>x.workerAccepts).length,episodes:entries};
  });
  return {sourceGroupCount:groups.length,rawEpisodeEntries:groups.reduce((n,x)=>n+x.episodeCount,0),workerAcceptedEntries:groups.reduce((n,x)=>n+x.workerAcceptedCount,0),groups};
}

async function main(){
  const response=await request({ac:'videolist',t:11,wd:'零一',pg:1,pagesize:100});
  if(!Array.isArray(response.list)) throw new Error('剧情片搜索没有返回 list[]');
  const matched=response.list.filter(item=>String(item.vod_name||'').includes('零一'));
  console.log('SEARCH_RESULT',JSON.stringify({
    category:'剧情片',categoryId:'11',keyword:'零一',
    total:response.total??null,pagecount:response.pagecount??null,
    pageResults:response.list.length,
    matchingTitles:matched.map(item=>({
      id:String(item.vod_id),name:item.vod_name,typeName:item.type_name||null,
      remarks:item.vod_remarks||null,year:item.vod_year||null
    }))
  }));
  for(const item of matched){
    const id=String(item.vod_id);
    const detailResponse=await request({ac:'detail',ids:id,at:'json'});
    const detail=(detailResponse.list||[]).find(record=>String(record.vod_id)===id);
    if(!detail){console.log('DETAIL_NOT_RETURNED',JSON.stringify({id,name:item.vod_name}));continue;}
    console.log('TITLE_DETAIL',JSON.stringify({
      id:String(detail.vod_id),name:detail.vod_name,
      typeId:detail.type_id,typeName:detail.type_name,
      year:detail.vod_year,remarks:detail.vod_remarks,
      reportedTotal:detail.vod_total??null,
      playFrom:String(detail.vod_play_from||'').split('$$$'),
      playback:inspectPlayUrl(detail.vod_play_url)
    }));
  }
}
main().catch(error=>{console.error('SEARCH_FAILED',error.stack||error);process.exitCode=1;});
