import {mount as galaxy} from '../../modules/memory-galaxy/src/ui.mjs';
import {mount as health} from '../../modules/health-dashboard/index.mjs';
import guide from '../docs/使用指南.md';

function manual(host){
  const make=(tag,text='')=>Object.assign(document.createElement(tag),{textContent:text});
  const style=make('style',`
    article{max-width:780px;margin:auto;padding:0 5px 26px;line-height:1.8;font-size:15px;color:#d9e5f4}
    details{padding:12px 0;border-bottom:1px solid #304050}
    summary{color:#78e5cc;cursor:pointer;font-size:16px;font-weight:600}
    p{margin:10px 0}li{margin:10px 0 10px 18px;list-style:disc}
    input{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #465970;background:#101822;color:inherit;font:inherit}
    a{color:#86caff}strong{color:#ffd499}
  `);
  const root=make('article'),input=make('input'),none=make('p','未找到相关用法，试试“通话”“权限”或“视频”。');
  input.type='search';input.placeholder='搜索功能或指令';input.setAttribute('aria-label',input.placeholder);
  none.hidden=true;
  root.append(input,none);
  let section=root;
  const blocks=[];
  for(const line of guide.split(/\r?\n/)){
    if(!line||line.startsWith('# '))continue;
    if(line.startsWith('## ')){
      section=make('details');
      section.open=!blocks.length;
      section.append(make('summary',line.slice(3)));
      blocks.push(section);root.append(section);continue;
    }
    const item=make(line.startsWith('- ')?'li':line.startsWith('注意')?'strong':'p');
    const text=line.replace(/^- /,'');
    let start=0;
    for(const match of text.matchAll(/\[([^\]]+)\]\(https:\/\/startiney\.top\/bridge\/(?:console#([a-z]+)|(galaxy))\)/g)){
      const dest=match[2]||match[3];
      const link=make('a',match[1]);link.href=dest==='galaxy'?'./galaxy':'#'+dest;
      link.onclick=e=>{e.preventDefault();document.dispatchEvent(new CustomEvent('whale-guide-page',{detail:dest}))};
      item.append(text.slice(start,match.index),link);
      start=match.index+match[0].length;
    }
    item.append(text.slice(start));section.append(item);
  }
  input.oninput=()=>{
    const query=input.value.trim().toLowerCase();
    for(const block of blocks){
      block.hidden=!block.textContent.toLowerCase().includes(query);
      block.open=query?!block.hidden:block===blocks[0];
    }
    none.hidden=blocks.some(x=>!x.hidden);
  };
  host.replaceChildren(style,root);
}

import {mountTimeline} from './turn-timeline.mjs';
let current=null;
function clear(){
  if(!current)return;
  const old=current;
  current=null;
  old.abort.abort();
  try{old.instance?.destroy();}finally{old.host.replaceChildren();}
}

async function show(host,view,chatId,days=1,opts={}){
  clear();
  const owner={host,abort:new AbortController()};
  current=owner;
  if(view==='guide')return manual(host);
  const token=new URL(location.href).searchParams.get('access_token');
  const note=document.createElement('p');
  const root=document.createElement('div');
  if(view==='galaxy'){
    note.style.cssText='margin:0 0 5px;font-size:11.5px;color:#9cb4cc;line-height:1.35;flex:none;padding:0 2px';
    root.style.cssText='flex:1 1 0;min-height:0;min-width:0;display:flex;flex-direction:column;overflow:hidden';
  }
  host.replaceChildren(note,root);
  if(view==='health'){
    const label=document.createElement('label');
    label.textContent='统计范围 ';
    const range=document.createElement('select');
    for(const [n,title] of [[1,'近 24 小时'],[7,'近 7 天'],[30,'近 30 天'],[0,'原 24 小时快照']]){
      const option=document.createElement('option');
      option.value=String(n);option.textContent=title;option.selected=days===n;
      range.append(option);
    }
    range.onchange=()=>show(host,view,chatId,Number(range.value));
    label.append(range);
    const refresh=document.createElement('button');
    refresh.textContent='刷新';refresh.style.marginLeft='8px';
    refresh.onclick=()=>show(host,view,chatId,days);
    host.prepend(label,refresh);
  }
  const renderGalaxyError=(msg,allowRetry=false)=>{
    root.replaceChildren();
    note.textContent=msg;
    if(allowRetry){
      const retry=document.createElement('button');
      retry.type='button';
      retry.textContent='重试';
      retry.style.cssText='margin-left:8px;padding:2px 8px;border-radius:6px;border:1px solid #314b66;background:#132234;color:#eaf2fb;cursor:pointer';
      retry.onclick=()=>show(host,view,chatId,days,opts);
      note.append(retry);
    }
  };
  if(view==='galaxy'&&!/^group:[1-9]\d*$/.test(chatId)){
    note.textContent='请先选择一个 QQ 群会话，星图只展示该群可见的记忆。';
    return;
  }
  note.textContent='正在读取只读快照…';
  try{
    const res=await fetch('./operator/panels',{
      method:'POST',cache:'no-store',redirect:'error',
      headers:{...(token?{Authorization:'Bearer '+token}:{}),'X-Whale-Operator':'1','Content-Type':'application/json'},
      signal:AbortSignal.any([owner.abort.signal,AbortSignal.timeout(12000)]),
      body:JSON.stringify(view==='galaxy'?{view,chatId}:{view,days})
    });
    if(current!==owner||owner.abort.signal.aborted)return;
    if(!res.ok){
      const msg=[401,403].includes(res.status)?'请登录控制台后重试，或检查操作员权限。':'读取失败，请检查服务及当前会话权限。';
      if(view==='galaxy')renderGalaxyError(msg,![401,403].includes(res.status));
      else note.textContent=msg;
      return;
    }
    const data=await res.json();
    if(current!==owner||owner.abort.signal.aborted)return;
    if(view==='galaxy'){
      const nodes=Array.isArray(data?.nodes)?data.nodes:[];
      const dailyCount=nodes.filter(n=>n?.scope==='当天记忆').length;
      const loopCount=nodes.filter(n=>n?.scope==='未完事项').length;
      const hasCounts=Number.isSafeInteger(data?.count)&&Number.isSafeInteger(data?.total);
      note.textContent=(hasCounts?'长期 '+data.count+'/'+data.total:'节点 '+nodes.length)+' · 当天回顾 '+dailyCount+' · 未完 '+loopCount+' · 编号仅本次有效，使用按回答匹配估计。';
      owner.instance=galaxy(root,data,{embeddedInStandalone:Boolean(opts?.standalone)});
      return;
    }
    note.textContent=data.history ? '覆盖条表示网关心跳，非工具采集完整率。仅统计已关联回合的宿主工具事件，成功表示宿主未报错。上线前仅保留部分回合状态，未补录工具或费用。'+
        (data.writeErrors?' 写入异常 '+data.writeErrors+' 次，请检查服务。':'')
      : (days?'历史库暂不可用，已切回原快照。':'')+'近 24 小时最多 256 个回合，不含新工具明细。';
    owner.instance=health(root,data);
    if(data.history){
      const timeline=document.createElement('div');
      root.before(timeline);
      mountTimeline(timeline,data,root);
    }
  }catch{
    if(current===owner&&!owner.abort.signal.aborted){
      if(view==='galaxy')renderGalaxyError('无法展示当前快照，请检查连接或数据版本。',true);
      else{
        root.replaceChildren();
        note.textContent='无法展示当前快照，请检查连接或数据版本。';
      }
    }
  }
}
window.whalePanels={show,clear};
window.addEventListener('pagehide',clear);
