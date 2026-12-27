// Times are seconds in playback order. Include the requested point even near an edge.
export function framePlan(duration, mode='overview', at) {
  if (!Number.isFinite(duration) || duration<=0 || duration>3600) throw Error('duration_limit');
  const last = Math.max(0,duration-0.08);
  const round = t=>Number(Math.min(last,t).toFixed(3));
  if (mode==='overview') {
    const count=Math.ceil(duration/600);
    return Array.from({length:count},(_,i)=>{
      const from=i*duration/count, to=i+1===count?duration:(i+1)*duration/count;
      return {from,to,times:Array.from({length:9},(_,j)=>round(from+(j+0.5)*(to-from)/9))};
    });
  }
  if (!['detail','frame'].includes(mode) || !Number.isFinite(at) || at<0 || at>=duration)
    throw Error('invalid_timestamp');
  if (mode==='frame') return [{from:at,to:at,times:[round(at)]}];
  const from=Math.max(0,at-30), to=Math.min(duration,at+30);
  const times=Array.from({length:9},(_,i)=>round(from+(to-from)*i/8));
  times[Math.round((at-from)*8/(to-from))]=round(at);
  return [{from,to,times}];
}
