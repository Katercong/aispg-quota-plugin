const idx=(v,hi)=>Number.isInteger(v)&&v>=0&&v<=hi?v:0
const acceptedStates=new Set(['ready','error','pending','pending_reset','waiting_reset','unknown'])
export function sanitizeSite(raw,tenant,now=Date.now()){
  if(!raw||raw.ok!==true||typeof raw.tenantId!=='string'||!Array.isArray(raw.accounts)||(tenant&&raw.tenantId!==tenant))throw Error('登录的站点账号不匹配，请重新打开 DSH')
  if(!/^\d{4}-\d{2}-\d{2}$/u.test(String(raw.quotaClock?.day||'')))throw Error('登录页面不是 AISPG 额度接口')
  const day=String(raw.quotaClock.day)
  const counts=x=>{const o={};for(const [k,v] of Object.entries(x&&typeof x==='object'?x:{}).slice(0,64))if(/^[\w.-]{1,80}$/u.test(k)&&Number.isFinite(v)&&v>=0&&!k.toLowerCase().includes('argon'))o[k.replace(/^models\//,'')]=Math.min(1e9,Math.round(v));return o}
  const accounts=raw.accounts.slice(0,256).map(a=>{
    const history={};for(const [d,h] of Object.entries(a.history||{}).slice(-29))if(/^\d{4}-\d{2}-\d{2}$/u.test(d))history[d]={dailyModelCounts:counts(h.dailyModelCounts)}
    const cooldowns=[];for(const c of (a.cooldowns||[]).slice(0,64))if(typeof c?.model==='string'&&!c.model.toLowerCase().includes('argon')&&Number.isFinite(c.until))cooldowns.push({model:c.model,until:c.until})
    const modelOutcomes={};if(a.modelOutcomes&&typeof a.modelOutcomes==='object')for(const [m,out] of Object.entries(a.modelOutcomes).slice(0,64))if(/^[\w.-]{1,80}$/u.test(m))modelOutcomes[m]=Object.fromEntries(Object.entries(out||{}).slice(0,12).map(([k,v])=>[k,idx(v,1e9)]))
    const only=n=>(['direct','light'].includes(n)?n:'')
    return {accountId:/^acc_\w{8,40}$/u.test(a.accountId)?a.accountId:'',email:/^[\w.+-]{1,80}@[\w.-]{1,200}$/u.test(a.email||'')?a.email:'',g1Tier:/^[A-Z0-9_]{2,24}$/u.test(a.g1Tier)?a.g1Tier:'TIER0',proxyRoute:only(a.proxyRoute),effectiveProxyRoute:only(a.effectiveProxyRoute),status:acceptedStates.has(a.status)?a.status:'unknown',sessionDead:a.sessionDead===true,dailyBucket:/^\d{4}-\d{2}-\d{2}$/u.test(a.dailyBucket)?a.dailyBucket:'',requestsCount:idx(a.requestsCount,1e9),modelCounts:counts(a.modelCounts),history,cooldowns,modelOutcomes,lastError:typeof a.lastError==='string'?a.lastError.slice(0,220):null}
  })
  const reset=Number(raw.quotaClock.nextResetAt);return {ok:true,tenantId:raw.tenantId,accounts,quotaClock:{day,timeZone:'America/Los_Angeles',serverNow:now,nextResetAt:Number.isFinite(reset)&&reset>now&&reset<now+50*3600000?reset:0}}
}
