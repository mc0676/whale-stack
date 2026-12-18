/** Route hints are calculated locally; caller-supplied conversation text is never a route name. */
export class CapabilityRoutes {
  constructor(cfg={}) { this.cfg=cfg; this.turns=new Map(); }
  remember(chatId,event,media,now) {
    if(!this.cfg.enabled)return;
    const parts=Array.isArray(event.message)?event.message:[];
    const text=parts.length ? parts.filter(s=>s.type==='text').map(s=>s.data?.text??'').join('') :
      typeof event.message==='string'?event.message:'';
    let kind='general';
    if(media.image||media.video||media.record||media.file)kind='media';
    else if(media.forward||media.json||media.xml||parts.some(s=>s.type==='reply'))kind='general';
    else if(text.length>=Number(this.cfg.complexChars??320)||/分析|解释|证明|设计|修复|计算|对比|代码|为什么|怎么做|规划|推理|翻译|总结|编写|https?:|\x60\x60\x60/u.test(text))kind='reasoning';
    else if(text.length<=32 && /^(?:在吗|早安|晚安|你好|谢谢|收到|好的|早|哈哈+|嗯+|好耶|hi|hello)[呀啊呢嘛哇吧！？!?,，。~～\s]*$/iu.test(text.trim()))kind='simple';
    this.turns.delete(chatId);
    this.turns.set(chatId,{kind,now});
    if(this.turns.size>256)this.turns.delete(this.turns.keys().next().value);
  }
  choose(chatId,catalog,now){
    if(!this.cfg.enabled)return null;
    const hint=this.turns.get(chatId);
    const kind=chatId.startsWith('bili-')?'bili':hint&&now-hint.now<300000?hint.kind:'general';
    const route=this.cfg[kind] || (kind!=='media'?this.cfg.general:null);
    if(!route || !catalog.some(m=>m.provider===route.provider && m.model===route.model))return null;
    return {chatId,provider:route.provider,model:route.model,automatic:true,capability:kind};
  }
}
