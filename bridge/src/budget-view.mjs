import { DatabaseSync } from 'node:sqlite';
import { calendarDayKey } from './shared-utils.mjs';

export function readBudget(now=Date.now()) {
  const file=process.env.WHALE_BUDGET_DB || process.env.WHALE_JUDGE_BUDGET_DB;
  if(!file)return {state:'not-configured'};
  let db;
  try {
    db=new DatabaseSync(file,{readOnly:true});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=100');
    const day=calendarDayKey(now/1000);
    const policy=JSON.parse(process.env.WHALE_BUDGET_POLICY || process.env.WHALE_JUDGE_BUDGET_POLICY || '{}');
    const stats=db.prepare(`SELECT origin, count(*) calls, sum(input) input, sum(output) output,
       sum(micro_cny) charge,sum(CASE WHEN settled=0 THEN micro_cny ELSE 0 END) reserved,
       sum(CASE WHEN settled=0 THEN 1 ELSE 0 END) pending
       FROM model_usage WHERE day=? GROUP BY origin ORDER BY charge DESC`).all(day);
    const entries=stats.map(r=>({...r,origin:String(r.origin).slice(0,32)}));
    const days=entries.reduce((n,x)=>n+x.charge,0);
    const auto=entries.filter(x=>x.origin.startsWith('bili-')||['formation','autonomous'].includes(x.origin))
      .reduce((n,x)=>n+x.charge,0);
    const left=(name,spent)=>Number.isSafeInteger(policy[name]?.micro_cny)
      ? Math.max(0,policy[name].micro_cny-spent):null;
    const trend=db.prepare('SELECT day,sum(micro_cny) charge,sum(total) tokens,count(*) calls FROM model_usage WHERE day BETWEEN ? AND ? GROUP BY day ORDER BY day').all(day-6,day);
    return {state:'available',day,entries,trend,dayLeft:left('day',days),autoLeft:left('autonomous',auto)};
  } catch(e) {
    return {state:'unknown',code:e.code||e.name};
  } finally {db?.close()}
}
