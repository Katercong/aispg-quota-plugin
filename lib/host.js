/** AISPG monitor Host service. Credentials stay on the Host; browser sees only normalized quota. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_POLL_MS, DEFAULT_QUOTAS, SITE_URL, normalizeOrigin, normalizeUpstream, dayFor } from './common.js'
const MAX=4*1024*1024, ROOT=path.dirname(path.dirname(fileURLToPath(import.meta.url)))
export const RPC = { namespace: 'aispgQuota', key: 'aispgQuotaService', package: 'dsh-aispg-quota-widget', actions: ['aispgQuota/status','aispgQuota/config'] }
const fail=(message,code='ERROR')=>Object.assign(Error(message),{code})
const getJSON = req => req.json()
const read=async (file,backup)=>{try{return JSON.parse(await fs.readFile(file,'utf8'))}catch{return backup}}
export function apply(ctx,raw={}) {
  const root=path.dirname(fileURLToPath(import.meta.url)),cacheFile=path.join(ctx?.['profileDir']||path.join(ROOT,'.cache'),'aispg-quota-cache.json')
  let cache=null,key=null,inflight=null,resolve,reject;let handoff=new Promise((a,b)=>{resolve=a;reject=b})
  async function cfg(){const a=Object.fromEntries(Object.entries(raw||{}).map(([k,v])=>[k,typeof v?.get==='function'?v.get():v]));const quotas={...DEFAULT_QUOTAS};for(const [k,v] of Object.entries(a.quotas||{}))if(Number.isFinite(v)&&v>=0&&v<=1e8)quotas[k]=Math.round(v);let poll=Number(a.pollMs);return {baseURL:normalizeOrigin(a.baseURL||SITE_URL),pollMs:Number.isFinite(poll)?Math.max(5000,Math.min(300000,poll)):DEFAULT_POLL_MS,quotas,apiKeyEnv:'AISTUDIO_API_KEY'}}
  async function get(c){
    const u=new URL(c.baseURL);u.pathname=u.pathname.replace(/\/+$/,'')+'/api/status';u.search='';u.hash=''
    let r;try{r=await fetch(u,{headers:{Accept:'application/json'},redirect:'manual',credentials:'omit',signal:AbortSignal.timeout(12000)})}catch(e){throw fail(e.name==='TimeoutError'?'站点请求超时':'无法连接站点：'+e.message,'NETWORK')}
    if(r.status===401||r.status===403)throw fail('AISPG 需要登录，请先在当前浏览器登录官网','AUTH_REQUIRED');if(r.status>=300&&r.status<400)throw fail('站点返回重定向，已停止读取','REDIRECT');if(!r.ok)throw fail('站点返回 HTTP '+r.status,'UPSTREAM');
    const n=Number(r.headers.get('content-length')||0);if(n>MAX)throw fail('站点响应过大','UPSTREAM');const parts=[];let size=0;for await(const x of r.body){size+=x.byteLength;if(size>MAX)throw fail('站点响应过大','UPSTREAM');parts.push(x)}try{return JSON.parse(Buffer.concat(parts).toString('utf8'))}catch{throw fail('站点响应不是 JSON','UNRECOGNIZED')}
  }
  async function fetchQuota(force=false){const c=await cfg(),k=JSON.stringify([c.baseURL,c.quotas]);if(!force&&cache&&cache.atk===k&&Date.now()-cache.at<4000)return {...cache,d,...c.config,config:c.config}
    if(!inflight)inflight=(async()=>{try{const raw=await get(c);if(raw?.ok!==true||!Array.isArray(raw.accounts))throw fail('额度数据结构不匹配','UNRECOGNIZED');const data=normalizeUpstream(raw,c.quotas);if(!data.models.some(m=>m.tracked))throw fail('没有可识别的参考额度模型','UNRECOGNIZED');cache={at:Date.now(),atk:k,d:{...data,quotaPolicy:'按可调度账号估算，非 Google 实时余额',quotaSource:'provider-estimate'}};return {...cache.d,config:c}}catch(e){throw Object.assign(e,{data:cache?.d||null,error:e.message,config:c})}})().finally(()=>{inflight=null});return (await inflight)}
  async function status(force=false){try{return {...await fetchQuota(force),status:'ok',error:''}}catch(e){throw e}}
  async function save(input){if(!input||typeof input!=='object'||Array.isArray(input))throw fail('设置格式无效','BAD_REQUEST');const {pollMs:p,quotas}=input,c=await cfg(),next={};if(p!==undefined){if(!Number.isFinite(p)||p<5000||p>300000)throw fail('刷新间隔须为 5–300 秒','BAD_REQUEST');next.pollMs=Math.round(p)}if(quotas!==undefined){if(!quotas||typeof quotas!=='object'||Array.isArray(quotas)||!Object.keys(quotas).length||Object.keys(quotas).length>64)throw fail('额度须包含 1–64 个模型','BAD_REQUEST');const q={...c.quotas};for(const [m,v] of Object.entries(quotas)){if(!Number.isInteger(v)||v<0||v>100000000)throw fail('额度须为 0–100,000,000 的整数','BAD_REQUEST');q[m]=v}next.quotas=q}
    if(!ctx||!ctx.configEditor||!ctx.pluginConfig||!ctx.fiber?.entry)throw fail('当前 DSH 暂不支持插件保存，请使用 DSH 配置编辑器','CONFIG_UNAVAILABLE');await ctx.configEditor.edit(ctx.fiber.entry,prev=>({...prev,...next}));cache=null;return cfg()}
  if(ctx?.remoteAccess&&ctx?.typert){
    const action=RPC.actions;
    // Source-mode Remote is available via a single method name per gateway endpoint. Register explicit descriptors, not broad permissions.
    const install=()=>{const svc={status:status,save};const o=ctx.effect(()=>{ctx.provide('aispgQuotaService',svc);const m=ctx.typert.register({package:RPC.package,face:'host',schemas:[],model:{services:[{key:RPC.key,exportName:'AispgQuotaService',members:action.map(x=>x.split('/')[1])}],events:[]},invocations:['status','config'].map((method,i)=>({id:`aispg-quota/${method}`,service:RPC.key,namespace:RPC.namespace,method,invocation:{kind:'direct'},parameters:i===0?[{name:'arguments',wire:'args',codec:{mode:'src-json'},source:'json'}]:[{name:'request',wire:'request',codec:{mode:'src-json'},source:'json'}],result:{mode:'src-json'}}))});return ()=>{o?.();ctx.set?.('aispgQuotaService',undefined)}});return o};
    // Remote method descriptors are built below with exact wire shape and registered once.
    void install;
  }
  return {get config(){return cfg()},get quota(){return fetchQuota},get save(){return save},fetchQuota}
}
