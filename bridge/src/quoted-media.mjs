import { cardLabel, cardTitle, extractSegments, summarizeSegments } from './filters.mjs';

const clean=value=>String(value??'').replace(/[\u0000-\u001f]/g,' ').trim();
const name=value=>{
  const file=clean(value).split(/[\\/]/).at(-1)?.split(/[?#]/)[0]??'';
  return /^[\w\u4e00-\u9fff .()-]{1,72}\.[a-zA-Z0-9]{1,8}$/.test(file)?file:'';
};
const isMedia=type=>['image','file','record','video','face','forward','json','xml','node','share','music','mface','marketface','location','contact','dice','rps','poke'].includes(type);

export function segmentCounts(event) {
  const counts={};
  for (const part of extractSegments(event)) {
    if (isMedia(part?.type)) counts[part.type]=(counts[part.type]??0)+1;
  }
  return counts;
}

function describe(segment) {
  const d=segment.data??{};
  if (segment.type==='text') return String(d.text??'');
  if (segment.type==='file') {
    const title=name(d.name)||name(d.file);
    const size=Number(d.file_size??d.size);
    return '[文件'+(title?' '+title:'')+(Number.isSafeInteger(size)&&size>0?' '+size+'B':'')+']';
  }
  if (segment.type==='record') return '[语音·未转写]';
  if (segment.type==='video') return '[视频·未解析]';
  if (segment.type==='image') return String(d.sub_type)==='1'?'[表情包·未看图]':'[图片·未看图]';
  if (segment.type==='face') return /^\d+$/.test(String(d.id))?'[表情 '+d.id+']':'[表情]';
  if (['mface','marketface'].includes(segment.type)) return '[商城表情·未看图]';
  if (['json','xml','share','music','location','contact'].includes(segment.type)) {
    const title=segment.type==='json'?cardTitle(d):cardLabel(d.title);
    return '[卡片 '+segment.type+(title?' '+title:'')+']';
  }
  return summarizeSegments({message:[segment]}).full;
}

// Only resolve forward IDs found in gateway-verified message segments.
export async function quoteText(message,fetchForward) {
  let nodes=0,calls=0;
  const path=new Set();
  async function renderNodes(list,depth) {
    const lines=[];
    for (const node of list) {
      if(nodes>=8){lines.push('[更多节点已省略]');break}
      nodes++;
      const content=node?.content??node?.message??node?.data?.content;
      const text=typeof content==='string'||Array.isArray(content)
        ? await render({message:content},depth+1) : '';
      lines.push('转发节点 '+(text||'[内容不可用]'));
    }
    return '[合并转发]\n'+lines.join('\n');
  }
  async function render(event,depth) {
    const parts=[];
    for (const seg of extractSegments(event)) {
      if (!seg?.type) continue;
      if (seg.type==='node' || (seg.type==='forward' && Array.isArray(seg.data?.content) && seg.data.content.some(n=>n?.content||n?.message||n?.data?.content))) {
        if(!fetchForward){parts.push('[合并转发·未展开]');continue}
        if(depth>=2 || nodes>=8){parts.push('[合并转发·已截断]');continue}
        const list=seg.type==='node'?[seg]:seg.data.content;
        parts.push(await renderNodes(list,depth));
        continue;
      }
      if (seg.type!=='forward') { parts.push(describe(seg)); continue; }
      const id=String(seg.data?.id??'');
      if (!id || id.length>256 || !fetchForward) {parts.push('[合并转发·未展开]');continue}
      if (depth>=2 || path.has(id) || calls>=2 || nodes>=8) {
        parts.push('[合并转发·已截断]'); continue;
      }
      path.add(id);
      try {
        calls++;
        const result=await fetchForward(id);
        const messages=result?.messages;
        if (!Array.isArray(messages) || !messages.length) throw Error('no messages');
        parts.push(await renderNodes(messages,depth));
      } catch {parts.push('[合并转发·回查失败]')}
      finally {path.delete(id)}
    }
    return parts.join('');
  }
  return render(message,0);
}

export async function resolveQuote({reply,chatId,prior,current,call,allowForward}) {
  if (!reply) return null;
  const stored=prior && prior.seq<current.seq ? {author:prior.user_id,text:prior.raw_text} : null;
  const isGroup=chatId.startsWith('group:');
  const isPriv=chatId.startsWith('private:');
  if ((!isGroup && !isPriv) || (stored?.text && !/\[(合并转发|图片|表情包|表情|卡片|语音|视频|文件|node|share|music|mface|marketface|location|contact)(:|\])/.test(stored.text))) return stored;
  if (!Number.isSafeInteger(Number(reply))) return stored;
  try {
    const original=await call('get_msg',{message_id:Number(reply)},600);
    const author=String(original?.user_id??original?.sender?.user_id??'');
    if ((original?.sender?.user_id!=null && String(original.sender.user_id)!==author) ||
        String(original?.message_id)!==reply || !/^[1-9]\d*$/.test(author) ||
        (stored && String(stored.author)!==author)) return stored;
    if (isGroup && 'group:'+original?.group_id!==chatId) return stored;
    if (isPriv && (original?.group_id!=null || (author!==chatId.slice(8) && author!==String(original?.self_id??'') && !stored))) return stored;
    const text=await quoteText(original,allowForward ? id=>call('get_forward_msg',{id},600) : null);
    return text ? {author,text,media:segmentCounts(original)} : stored;
  } catch {return stored}
}
