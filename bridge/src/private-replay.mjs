import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';

const id=(chat,mid)=>createHash('sha256').update(JSON.stringify([chat,String(mid)])).digest('hex');
function root() {
  const dir=process.env.WHALE_PRIVATE_REPLAY;
  if (!dir||!path.isAbsolute(dir))return null;
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const real=fs.realpathSync(dir);
  if(real===path.parse(real).root || real===os.homedir())throw Error('dedicated replay directory required');
  if(process.platform!=='win32' && (fs.statSync(real).mode & 0o077))throw Error('private directory required');
  for(let cur=real;;cur=path.dirname(cur)){
    if(fs.existsSync(path.join(cur,'.git')))throw Error('outside repository required');
    if(path.dirname(cur)===cur)break;
  }
  return real;
}

export function archive(chat,mid,item){
  if(!process.env.WHALE_PRIVATE_REPLAY)return;
  try {
    const dir=root();
    const file=path.join(dir,id(chat,mid)+'.jsonl');
    if(fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.statSync(file).size>=8388608))return;
    const line=JSON.stringify({at:Date.now(),...item},(key,value)=>{
      if(/^(authorization|cookie|api[_-]?key|access[_-]?token|password|secret)$/i.test(key))return '[redacted]';
      if(typeof value==='string')return value.replace(/Bearer\s+[a-zA-Z0-9._~+/=-]{12,}/gi,'Bearer [redacted]');
      return value;
    });
    if(Buffer.byteLength(line)>2097152){
      fs.appendFileSync(file,JSON.stringify({at:Date.now(),stage:item.stage,oversize:true})+'\n',{mode:0o600});
      return;
    }
    fs.appendFileSync(file,line+'\n',{mode:0o600});
    if(item.stage==='prepared'){
      const age=Date.now()-86400000*Math.min(7,Math.max(1,Number(process.env.WHALE_REPLAY_DAYS)||1));
      for(const name of fs.readdirSync(dir).filter(n=>/^[a-f0-9]{64}\.jsonl$/.test(n))){
        const f=path.join(dir,name);
        if(fs.lstatSync(f).mtimeMs<age)fs.unlinkSync(f);
      }
    }
  } catch { /* Archive failures must not replay a paid generation. */ }
}

export function readArchive(chat,mid){
  const dir=root();
  if(!dir)return {enabled:false,events:[]};
  const file=path.join(dir,id(chat,mid)+'.jsonl');
  if(!fs.existsSync(file))return {enabled:true,events:[]};
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.size>11*1024*1024)throw Error('invalid recording');
  return {enabled:true,events:fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l))};
}
