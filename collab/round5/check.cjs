const {execFileSync}=require('node:child_process')
const git=(...args)=>execFileSync('git',args,{encoding:'utf8',maxBuffer:8*1024*1024})
const branch=git('branch','--show-current').trim()
const spec={
  "feature/r5-bili": [
    "tools/bili/",
    "bridge/adapters/dsh-bridge-context/",
    "bridge/src/bridge.mjs",
    "bridge/src/bili-*.mjs",
    "bridge/test/r5-bili-*.test.mjs",
    "qa/r5-bili/",
    "collab/round5/results/bili.md"
  ],
  "feature/r5-trace": [
    "modules/tool-trace/",
    "bridge/src/health-observer.mjs",
    "bridge/src/delivery-audit*.mjs",
    "bridge/test/r5-trace-*.test.mjs",
    "qa/r5-trace/",
    "collab/round5/results/trace.md"
  ],
  "feature/r5-memory": [
    "bridge/src/window-sync.mjs",
    "bridge/src/conversation-day.mjs",
    "bridge/src/day-digest.mjs",
    "bridge/test/r5-memory-*.test.mjs",
    "qa/r5-memory/",
    "collab/round5/results/memory.md"
  ],
  "feature/r5-galaxy": [
    "modules/memory-galaxy/",
    "bridge/src/galaxy.html",
    "bridge/src/operator-client.mjs",
    "qa/r5-galaxy/",
    "collab/round5/results/galaxy.md"
  ],
  "feature/r5-rates": [
    "qa/r5-rates/",
    "collab/round5/results/rates.md"
  ]
}
const rules=spec[branch],base='local/r5-start'
if(!rules||!branch.startsWith('feature/r5-'))throw Error('Use the assigned round-five branch')
if(git('rev-parse',base+'^').trim()!=='5505762babf433f8ceb763f35a3a1304708d69c6')throw Error('Unexpected baseline')
git('merge-base','--is-ancestor',base,'HEAD')
const paths=new Set()
for(const args of [['diff','--name-only','-z','--no-renames',base,'HEAD'],['diff','--name-only','-z','--no-renames','--cached','HEAD'],['diff','--name-only','-z','--no-renames'],['ls-files','--others','--exclude-standard','-z']]){
 for(const p of git(...args).split('\0'))if(p)paths.add(p)
}
function match(rule,p){
 if(rule.endsWith('/'))return p.startsWith(rule)
 if(!rule.includes('*'))return p===rule
 const [prefix,suffix]=rule.split('*')
 return p.startsWith(prefix)&&p.endsWith(suffix)&&!p.slice(prefix.length).includes('/')
}
const bad=[...paths].filter(p=>!rules.some(rule=>match(rule,p))||/(?:^|\/)(?:node_modules|\.env(?:\..*)?|\.ssh)(?:\/|$)|\.(?:pem|key|sqlite3?|db|bak|har|png|jpg|webp|xlsx|csv|log)$/i.test(p))
console.log(branch,'files',paths.size,'outside',bad.length)
if(bad.length){console.error(bad.slice(0,12));process.exitCode=1}
