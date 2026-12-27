import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const script=fileURLToPath(new URL('../../memory/tools/memory_history.py',import.meta.url));
export function memoryAdmin(data){
  return new Promise((resolve,reject)=>{
    const child=execFile(process.env.WHALE_PYTHON||'python3',['-B',process.env.WHALE_HISTORY_SCRIPT||script],
      {timeout:data.graph===true?9000:4000,maxBuffer:data.graph===true?4194304:131072},(err,out)=>{
        if(err)return reject(Error('operation unavailable'));
        try{resolve(JSON.parse(out))}catch{reject(Error('unreadable response'))}
      });
    child.stdin.on('error',()=>{});
    child.stdin.end(JSON.stringify(data));
  });
}
