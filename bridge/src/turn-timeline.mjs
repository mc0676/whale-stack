const time=x=>Number.isSafeInteger(x)&&x>=0;
const seconds=ms=>ms==null?'未知':(ms/1000).toLocaleString('zh-CN',{maximumFractionDigits:3})+' 秒';
const clock=new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export function timeline(turn,calls){
  const {at,endedAt}=turn;
  const total=time(at)&&time(endedAt)&&endedAt>=at?endedAt-at:null;
  const spans=[],unknown=[];
  for(const c of calls){
    if(total==null||!time(c.startedAt)||!time(c.finishedAt)||c.finishedAt<c.startedAt||
       c.startedAt>endedAt||c.finishedAt<at){unknown.push(c);continue}
    spans.push({name:c.name,state:c.state,start:Math.max(0,c.startedAt-at),end:Math.min(total,c.finishedAt-at),
      clipped:c.startedAt<at||c.finishedAt>endedAt});
  }
  spans.sort((a,b)=>a.start-b.start||b.end-a.end);
  const gaps=[];
  let cursor=0,busy=0;
  for(const {start,end} of spans){
    if(start>cursor)gaps.push({start:cursor,end:start,label:cursor===0?'首个调用前':'调用之间'});
    busy+=Math.max(0,end-Math.max(cursor,start));
    cursor=Math.max(cursor,end);
  }
  if(total!=null&&cursor<total)gaps.push({start:cursor,end:total,label:spans.length?'末次调用后':'未见可计时调用'});
  return {total,spans,gaps,unknown,busy:spans.length?busy:null,outside:total==null?null:total-busy};
}

export function summarize(data){
  const rows=new Map(data.turns.map(t=>[t.id,{turn:t,calls:[]}]));
  let orphan=0,expected=0,matched=0,checked=0,noResult=0,resultOnly=0,extra=0,notObserved=0;
  for(const c of data.tools??[]){
    const row=rows.get(c.turnId);
    if(row)row.calls.push(c);else orphan++;
  }
  for(const row of rows.values()){
    const a=row.turn.audit;
    if(!a)continue;
    checked++;expected+=a.expected;matched+=a.matched;noResult+=a.noResult;
    resultOnly+=a.resultOnly;notObserved+=a.notObserved;
    extra+=Math.max(0,row.calls.length-a.matched);
    row.issue=a.expected!==a.matched||a.noResult||a.resultOnly||row.calls.length!==a.matched;
  }
  return {rows,expected,matched,checked,noResult,resultOnly,orphan,extra,notObserved};
}

export function mountTimeline(host,data,root){
  const {rows,expected,matched,checked,noResult,resultOnly,orphan,extra,notObserved}=summarize(data);
  const add=(parent,tag,text)=>{
    const e=document.createElement(tag);
    if(text!=null)e.textContent=text;
    parent.append(e);return e;
  };
  const box=add(host,'section');
  box.style.cssText='padding:14px;margin:12px 0;border:1px solid #53667e66;border-radius:12px;overflow-wrap:anywhere;line-height:1.7';
  const rate=expected?(100*matched/expected).toFixed(1)+'% · '+matched+' / '+expected:'暂无可计算样本';
  add(box,'strong','工具追踪完整率　'+rate);
  const detail=add(box,'details');
  add(detail,'summary','已核对 '+checked+' / '+rows.size+' 个回合 · 漏记 '+(expected-matched)+' · 缺结果 '+noResult+' · 查看口径');
  add(detail,'p','分母是宿主可见的调用或结果去重后的调用数，分子是同回合、同编号的入库记录。未核对回合不参与。漏记中监听未见 '+notObserved+'，已监听尚未入库 '+(expected-matched-notObserved)+'。仅见结果 '+resultOnly+'，额外记录 '+extra+'，窗口内缺关联 '+orphan+'。上报可能迟到，请刷新复核。完整率不表示任务成功率。');
  const bar=add(box,'div');
  bar.style.cssText='display:flex;flex-wrap:wrap;gap:8px;margin-top:10px';
  const filter=add(bar,'select');
  filter.setAttribute('aria-label','筛选回合');
  for(const [v,label] of [['all','最慢优先'],['issue','核对差异'],['none','未核对'],['new','最新优先']]){
    add(filter,'option',label).value=v;
  }
  const pick=add(bar,'select');
  pick.setAttribute('aria-label','选择回合');
  pick.style.maxWidth='100%';
  const panel=add(box,'div');
  const labels={group:'群聊',private:'私聊',bili:'B 站'};
  function draw(row){
    panel.replaceChildren();
    if(!row)return;
    const {turn,calls}=row,a=turn.audit;
    const {total,spans,gaps,unknown,busy,outside}=timeline(turn,calls);
    add(panel,'h3','回合耗时时间线 · '+turn.status);
    add(panel,'div','总计 '+seconds(total)+'　工具占用 '+seconds(busy)+'　未被已知调用覆盖 '+seconds(outside));
    add(panel,'div',(a?'核对 '+a.matched+' / '+a.expected+' · 缺结果 '+a.noResult+' · 仅见结果 '+a.resultOnly:'未核对')+' · '+turn.id.slice(0,13));
    add(panel,'small','以回合准备为起点，按秒显示。并发取并集。空档可能包含生成、排队或未记录的工具，不能直接归因。');
    const list=add(panel,'div');
    list.style.cssText='max-height:340px;overflow:auto;margin-top:8px';
    for(const item of [...spans,...gaps].sort((a,b)=>a.start-b.start)){
      const {start,end}=item;
      add(list,'div','+'+seconds(start)+' 至 +'+seconds(end)+'　'+(item.label||item.name+' · '+item.state)+'　'+seconds(end-start)+(item.clipped?'（已截到回合内）':''));
      const track=add(list,'div');
      track.style.cssText='height:6px;background:#75859c26;margin:3px 0 9px;border-radius:4px;overflow:hidden';
      const mark=add(track,'div');
      Object.assign(mark.style,{height:'100%',background:item.label?'#99a9c2':'#31bfa3',marginLeft:(100*start/(total||1))+'%',width:(100*(end-start)/(total||1))+'%',minWidth:'1px'});
    }
    for(const c of unknown)add(list,'div',c.name+' · '+c.state+' · 时间缺失、异常或回合未结束，未计入');
  }
  const duration=t=>time(t.endedAt)&&t.endedAt>=t.at?t.endedAt-t.at:null;
  function fill(selected){
    const mode=filter.value;
    const items=[...rows.values()].filter(r=>mode==='issue'?r.issue:mode==='none'?!r.turn.audit:true);
    items.sort((a,b)=>(mode==='new'?0:(duration(b.turn)??-1)-(duration(a.turn)??-1))||b.turn.at-a.turn.at);
    pick.replaceChildren();
    add(pick,'option',items.length?'查看时间线 · '+items.length+' 轮':'暂无符合条件的回合').value='';
    for(const {turn:t} of items.slice(0,100)){
      add(pick,'option',clock.format(t.at)+' · '+(labels[t.channel]||'其他')+' · '+seconds(duration(t))).value=t.id;
    }
    if(selected&&!Array.from(pick.options).some(o=>o.value===selected))add(pick,'option','已选回合 '+selected.slice(0,13)).value=selected;
    pick.value=selected||'';
    draw(rows.get(selected));
  }
  filter.onchange=()=>fill();
  pick.onchange=()=>draw(rows.get(pick.value));
  fill();
  add(box,'small','列表最多显示前 100 轮。点击下方健康或工具表格的回合编号，也可定位到该轮。');
  root.addEventListener('click',e=>{
    const id=e.target.closest('[data-turn-timeline]')?.getAttribute('data-turn-timeline');
    if(!rows.has(id))return;
    filter.value='all';fill(id);box.scrollIntoView({block:'start'});
  });
}
