// Usage readings are advisory snapshots. Once a window's reset time has passed the
// reading no longer describes the current window, so its percentage is withheld.
export function describeUsage(u,now,staleMs){
 const age_s=Math.max(0,(now-Date.parse(u.observed_at))/1000);
 const reset=u.resets_at===null||u.resets_at===undefined?NaN:Date.parse(u.resets_at);
 const expired=Number.isFinite(reset)&&reset<=now;
 return {...u,...(expired?{percent_used:null,last_percent_used:u.percent_used}:{}),age_s,stale:age_s*1000>staleMs,expired,advisory:true};
}
export const usageExpired=(usage,now)=>Array.isArray(usage)&&usage.some(u=>u.resets_at&&Date.parse(u.resets_at)<=now);
