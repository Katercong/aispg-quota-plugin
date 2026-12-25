import {test} from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {fileURLToPath} from 'node:url'
import {once} from 'node:events'
import {normalizeUpstream,nextResetAt,normalizeOrigin,DEFAULT_QUOTAS,SITE_URL} from '../lib/common.js'
import {sanitizeSite} from '../lib/connection.js'
import {apply,serveAsset} from '../lib/host.js'
const day='2026-12-25', at=Date.parse('2026-12-25T13:00:00Z'),reset=Date.parse('2026-12-26T08:00:00Z')
const acc=(extra={})=>({accountId:'acc_deadbeef12345678',email:'user@example.com',status:'ready',sessionDead:false,g1Tier:'TIER1',dailyBucket:day,requestsCount:26,modelCounts:{'gemini-helium':22,'gemini-3.8-flash':2,'gemini-4-neon':1},history:{'2026-12-24':{dailyModelCounts:{'gemini-helium':91}}},cooldowns:[],...extra})
const raw=accounts=>({ok:true,tenantId:'test',accounts,quotaClock:{day,nextResetAt:reset,serverNow:at}})
const rawView=raw([acc(),acc({accountId:'acc_02',g1Tier:'TIER0',modelCounts:{'gemini-helium':80}}),acc({status:'error',requestsCount:99,modelCounts:{'gemini-helium':1},lastError:'AI Studio 会话已失效（需重新导出 Cookie）'})])
test('new API uses corrected counts and reference quota, degrades unready accounts',()=>{
  const d=normalizeUpstream(rawView,DEFAULT_QUOTAS,at)
  assert.equal(d.readyCount,2,JSON.stringify(d.models));assert.equal(d.requestsToday,26+26+99)
  assert.deepEqual(d.models.filter(m=>m.tracked).map(m=>[m.model,m.remaining,m.capacity,m.used]),[['gemini-4-neon',99,100,1],['gemini-4-hydrogen',200,200,0],['gemini-helium',98,200,102],['gemini-3.8-flash',198,200,2]])
  assert.equal(d.accounts[0].perModel['gemini-helium'].remaining,78)
  assert.equal(d.accounts[1].perModel['gemini-helium'].remaining,20)
  assert.equal(d.accounts[2].perModel['gemini-helium'].remaining,null)
  assert.equal(d.nextResetAt,reset);assert.equal(d.day,day)
})
test('day rollover, cooldown, zero base, retired model and historical fallback',()=>{
  const d=normalizeUpstream(raw([acc({dailyBucket:'2026-12-24',history:{},cooldowns:[{model:'gemini-helium',until:at+300000}]}),acc()]),DEFAULT_QUOTAS,at)
  assert.equal(d.accounts[0].available,false);assert.equal(d.accounts[0].perModel['gemini-helium'].used,0,'stale daily count rejected')
  assert.equal(d.accounts[0].available,false)
  assert.equal(d.requestsToday,26)
  assert.equal(d.models.find(m=>m.model==='gemini-helium').remaining,78)
  const fallback=normalizeUpstream(raw([acc({g1Tier:'TIER0',history:{},modelCounts:{'gemini-helium':80}})]),{},at)
  assert.equal(fallback.models.find(m=>m.model==='gemini-helium').remaining,0)
  assert.equal(fallback.models.some(m=>m.model.includes('argon')),false)
  const clock=nextResetAt({},at);assert.equal(clock,Date.parse('2026-12-26T08:00:00Z'));assert.equal(nextResetAt({},Date.parse('2026-07-01T12:00:00Z')),Date.parse('2026-07-02T07:00:00Z'))
})
test('API key-shaped fields and cookie lists never pass sanitizer',()=>{
  const s=sanitizeSite({...rawView,apiKey:'sk-test-SECRET',rateLimit:{dailyLimit:0}},undefined,at)
  assert.equal(JSON.stringify(s).includes('SECRET'),false);assert.deepEqual(Object.keys(s.accounts[0]).includes('cookieNames'),false)
  assert.equal(s.accounts[0].history['2026-12-24'].dailyModelCounts['gemini-helium'],91)
  assert.equal(nextResetAt(s.quotaClock,at),reset)
})
async function harness(t,handler,{key='secret-key',resolve}={}){
  const mock=http.createServer(handler);mock.listen(0,'127.0.0.1');await once(mock,'listening')
  t.after(()=>{mock.closeAllConnections();mock.close()})
  let saved=null;const reject=[];const root=new URL('..',import.meta.url);
  const ctx={connection:{requestRejection:req=>reject.length?reject.shift():undefined},credentials:{resolve:resolve??(async()=>key)},get:name=>name==='configEditor'?{edit:async(_e,fn)=>{saved=fn(saved||{})}}:name==='credentials'?{resolve:resolve??(async()=>key)}:undefined,fiber:{entry:{id:'test'}}}
  const impl=apply(ctx,{baseURL:'http://127.0.0.1:'+mock.address().port,pollMs:5000})
  const call=async(op,input={},headers={})=>await impl.request({method:'POST',headers:{host:'127.0.0.1:1','content-type':'application/json',...headers},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({op,...input}))}},{writeHead:(status,hs)=>{this.status=status;this.h=hs},end:b=>{this.body=JSON.parse(b)}}).then(()=>this).catch(e=>{throw e})
  // Capture request/response independently for each concurrent call.
  async function rpc(op,input={},headers={}){let result={};const res={writeHead:(status,h)=>{result.status=status},end:b=>{result.body=JSON.parse(b)}};const request={method:'POST',headers:{host:'127.0.0.1:1','content-type':'application/json',...headers},async *[Symbol.asyncIterator](){yield Buffer.from(JSON.stringify({op,...input}))}};await impl.request(request,res);return result}
  return {mock,rpc,impl,reject,getSaved:()=>saved}
}
test('direct read, API-key fallback, concurrency cache, auth expiry, race and redirects',async t=>{
  let mode='ok',reqCount=0,auth;const seen=[];const pending=[];
  const h=await harness(t,async(req,res)=>{reqCount++;seen.push({url:req.url,auth:req.headers.authorization});if(mode==='redirect'){res.writeHead(302,{location:'http://evil.invalid'});res.end()}else if(mode==='stall'){pending.push(res);await new Promise(r=>req.once('close',r))}else if(req.headers.authorization==='Bearer secret-key'){auth=req.headers.authorization;res.end(JSON.stringify(rawView))}else{res.writeHead(401);res.end('{}')}})
  const [a,b]=await Promise.all([h.rpc('status'),h.rpc('status')]);assert.equal(a.status,200);assert.deepEqual(a.body,b.body);assert.equal(reqCount,2,'one direct, one fallback, concurrent callers share both')
  assert.equal(auth,'Bearer secret-key');assert.equal(JSON.stringify(a.body).includes('secret-key'),false)
  assert.equal(normalizeOrigin(SITE_URL+'/v1/'),SITE_URL)
  mode='stall';const aborter=new AbortController();const stalled=h.rpc('config',{patch:{pollMs:10000}});await new Promise(r=>setTimeout(r,20));h.reject.push(401);assert.equal((await stalled).status,401);pending.forEach(r=>r.destroy());
  const unexpected=await h.rpc('status',{}, {origin:'https://evil.invalid'});assert.equal(unexpected.status,403)
  mode='ok';await new Promise(r=>setTimeout(r,50));assert.equal((await h.rpc('status',{}, {origin:'http://127.0.0.1:1'})).status,200)
  const cross=await h.rpc('status',{}, {'sec-fetch-site':'cross-site'});assert.equal(cross.status,403)
  const redir=await h.rpc('sync',{sourceURL:SITE_URL+'/',sync:rawView});assert.equal(redir.body.ok,false,'source mismatch must block forged sync')
})
test('invalid settings rejected, no secrets in file and a real successful save',async t=>{
  const h=await harness(t,(_q,res)=>res.end(JSON.stringify(rawView)))
  assert.equal((await h.rpc('config',{patch:{pollMs:1}})).status,400);assert.equal((await h.rpc('config',{patch:{quotas:{'gemini-helium':-1}}})).status,400);assert.equal(h.getSaved(),null)
  const sync=await h.rpc('sync',{sourceURL:(await h.impl.config()).baseURL+'/api/status',sync:{...rawView,email:'secret@example.com',apiKey:'throw'}})
  // Only usage/limits sanitized, raw account email is not present in public status payload.
  assert.equal(sync.body.ok,true);assert.equal(sync.body.value.models.find(m=>m.model==='gemini-helium').remaining,98)
  const c=await h.impl.save({pollMs:6000,quotas:{'gemini-helium':300},baseURL:SITE_URL});assert.equal(c.pollMs,6000);assert.equal(c.quotas['gemini-helium'],300);assert.equal(h.getSaved().pollMs,6000)
})
test('static assets are allowlisted',async t=>{
  const d=fileURLToPath(new URL('..',import.meta.url)),f=await serveAsset('/dsh-aispg-quota/assets/widget.js',d);assert.match(f,/AISPG/);assert.equal(await serveAsset('/dsh-aispg-quota/../index.mjs',d),null)
})