/** Explicit maintenance command. Never modifies the CLI during plugin startup. */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
const [action,entry]=process.argv.slice(2)
if(!['inspect','install','restore'].includes(action)||!entry)throw Error('inspect|install|restore <path to bili.mjs>')
const file=path.join(path.dirname(fs.realpathSync(entry)),'commands','dm-await.mjs')
const source=fs.readFileSync(file,'utf8')
const pattern=/^([ \t]*const STATE = )(path\.join\(U, ['"]\.bili-ai['"], ['"]dm-await-state\.json['"]\))/m
const adapt=s=>s.replace(pattern,'$1process.env.WHALE_DM_CURSOR || $2')
const backup=file+'.whale-original'
const fingerprint=s=>createHash('sha256').update(s).digest('hex').slice(0,12)
const installed=source.includes('process.env.WHALE_DM_CURSOR')
if(action==='inspect'){
 console.log({installed,supported:installed||pattern.test(source),revision:fingerprint(source)})
} else {
 let next
 if(action==='install'){
   if(installed||!pattern.test(source)||!source.includes('saveState('))throw Error('unsupported or already installed')
   fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL)
   next=adapt(source)
 }else{
   next=fs.readFileSync(backup,'utf8')
   if(!installed||adapt(next)!==source)throw Error('CLI changed after installation')
 }
 const tmp=file+'.whale-new'
 fs.writeFileSync(tmp,next,{flag:'wx',mode:fs.statSync(file).mode})
 fs.renameSync(tmp,file)
 console.log({action,revision:fingerprint(next)})
}
