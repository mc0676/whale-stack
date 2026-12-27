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

let current=null;
function clear(){
  if(!current)return;
  const old=current;
  current=null;
  old.abort.abort();
  old.instance?.destroy();
  old.host.replaceChildren();
}

async function show(host,view,chatId){
  clear();
  const owner={host,abort:new AbortController()};
  current=owner;
  if(view==='guide')return manual(host);
  const token=new URL(location.href).searchParams.get('access_token');
  const note=document.createElement('p');
  const root=document.createElement('div');
  host.replaceChildren(note,root);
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
      body:JSON.stringify(view==='galaxy'?{view,chatId}:{view})
    });
    if(current!==owner)return;
    if(!res.ok){
      note.textContent=[401,403].includes(res.status)?'请登录控制台后重试，或检查操作员权限。':'读取失败，请检查服务及当前会话权限。';
      return;
    }
    const data=await res.json();
    if(current!==owner)return;
    note.textContent=view==='galaxy'
      ? '本群长期记录 '+data.count+' / '+data.total+' 条 · 当天及近期回顾 '+data.nodes.filter(n=>n.scope==='当天记忆').length+' 条 · 未完事项 '+data.nodes.filter(n=>n.scope==='未完事项').length+' 条。按来源域筛选。编号仅本次有效，使用次数按回答匹配估计，关联证据可能共用。'
      : '全部渠道 · 近 24 小时最多 256 个留存回合。未连续采集覆盖时段，缺失的价格和工具明细不会估算。';
    owner.instance=(view==='galaxy'?galaxy:health)(root,data);
  }catch{
    if(current===owner){
      root.replaceChildren();
      note.textContent='无法展示当前快照，请检查连接或数据版本。';
    }
  }
}
window.whalePanels={show,clear};
window.addEventListener('pagehide',clear);
