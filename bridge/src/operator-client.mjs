import {mount as galaxy} from '../../modules/memory-galaxy/src/ui.mjs';
import {mount as health} from '../../modules/health-dashboard/index.mjs';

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
  const token=new URL(location.href).searchParams.get('access_token');
  const note=document.createElement('p');
  const root=document.createElement('div');
  host.replaceChildren(note,root);
  if(view==='galaxy'&&!/^group:[1-9]\d*$/.test(chatId)){
    note.textContent='请先选择一个 QQ 群会话，星图只展示该群可见的记忆。';
    return;
  }
  if(!token){
    note.textContent='请通过本机已认证的操作员入口查看。';
    return;
  }
  note.textContent='正在读取只读快照…';
  try{
    const res=await fetch('./operator/panels',{
      method:'POST',cache:'no-store',redirect:'error',
      headers:{Authorization:'Bearer '+token,'X-Whale-Operator':'1','Content-Type':'application/json'},
      signal:AbortSignal.any([owner.abort.signal,AbortSignal.timeout(12000)]),
      body:JSON.stringify(view==='galaxy'?{view,chatId}:{view})
    });
    if(current!==owner)return;
    if(!res.ok){
      note.textContent=res.status===403?'仅限已认证的本机操作员。':'读取失败，请检查服务及当前会话权限。';
      return;
    }
    const data=await res.json();
    if(current!==owner)return;
    note.textContent=view==='galaxy'
      ? '当前群可见记忆 '+data.count+' / '+data.total+' 条，最多 500 条。编号仅本次有效，时间按版本入库计算。亮度和计数来自每条记录的去重关联证据，记录间可能共用证据。'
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
