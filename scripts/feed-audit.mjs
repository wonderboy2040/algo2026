// Node 22. Local Express app only. No credential files, orders or settings writes.
const port=Number(process.env.PORT||8080);
const base=new URL(`http://127.0.0.1:${port}`);
const seconds=Math.max(5,Math.min(300,Number(process.argv[2])||60));
const headers=process.env.AUDIT_SESSION?{Authorization:`Bearer ${process.env.AUDIT_SESSION}`} : {};
async function get(path,signal){
 const res=await fetch(new URL(path,base),{headers,signal,redirect:'error'});
 if(!res.ok) throw Error(`HTTP ${res.status}`);
 return res;
}
const stats=a=>{
 const v=a.filter(Number.isFinite).sort((x,y)=>x-y);
 const p=n=>v.length?Math.round(v[Math.ceil(n*v.length)-1]):null;
 return {samples:v.length,p50:p(.5),p95:p(.95),max:p(1)};
};
async function stream(nse){
 const signal=AbortSignal.timeout(seconds*1000), series=new Map();
 let status='timeout before stream';
 try{
  const res=await get(nse?'/api/ai/nse-fno/stream':'/api/stream?cx=100&crypto=BTC&fut=BTC,ETH',signal);
  if(!res.headers.get('content-type')?.includes('text/event-stream'))throw Error('not SSE');
  status='sampling'; let buf='';
  for await(const chunk of res.body.pipeThrough(new TextDecoderStream())){
   buf=(buf+chunk).replaceAll('\r\n','\n');
   const frames=buf.split('\n\n');buf=frames.pop();
   for(const frame of frames){
    if(!/^event: (tick|snapshot)$/m.test(frame))continue;
    const d=JSON.parse(frame.match(/^data: (.*)$/m)?.[1]||'{}');
    const now=performance.now();
    for(const [key,t] of Object.entries(nse?d.ticks||{}:d.key?{[d.key]:d}:d)){
     if(!((t?.ltp??t?.price)>0))continue;
     const id=JSON.stringify([key,t.source||t.src||'unknown',t.basis||'quote']);
     const row=series.get(id)||{gaps:[],age:[],exchange:[],updates:0};
     if(row.stamp!=null && t.receivedAt<=row.stamp)continue;
     if(row.last!=null)row.gaps.push(now-row.last);
     row.last=now;row.stamp=t.receivedAt;row.updates++;
     row.age.push(nse?d.asOf-t.receivedAt:t.feedAgeMs);
     if(t.exchangeTime>0)row.exchange.push(t.ageMs);
     series.set(id,row);
    }
   }
  }
  status='stream closed early';
 }catch(e){if(!signal.aborted)status=e.message;else if(status==='sampling')status='window complete'}
 return {status,series:Array.from(series,([id,r])=>({id:JSON.parse(id),updates:r.updates,arrivalGapMs:stats(r.gaps),ingestAgeAtSendMs:stats(r.age),exchangeAgeAtSendMs:stats(r.exchange)}))};
}
async function candles(symbol){
 const results=[];
 for(const tf of ['5m','15m','1h','1d']){
  const start=performance.now();
  try{
   const q=symbol==='BTC'?'market=FUTURES':'market=INDIA&indexSpot=1';
   const j=await (await get(`/api/ai/candles?${q}&symbol=${symbol}&tf=${tf}&bars=96`,AbortSignal.timeout(15000))).json();
   const a=j.candles;
   if(!j.ok||!Array.isArray(a)||a.length<20||!a.every((b,i)=>[b.time,b.open,b.high,b.low,b.close].every(x=>Number.isFinite(x)&&x>0)&&b.high>=Math.max(b.open,b.close)&&b.low<=Math.min(b.open,b.close)&&(!i||b.time>a[i-1].time)))throw Error('missing or invalid bars');
   results.push({symbol,tf,bars:a.length,lastBar:a.at(-1).time,requestMs:Math.round(performance.now()-start)});
  }catch(e){results.push({symbol,tf,error:e.message})}
 }
 return results;
}
const [nse,cx,nifty,btc]=await Promise.all([stream(true),stream(false),candles('NIFTY'),candles('BTC')]);
console.log(JSON.stringify({seconds,nse,cx,nifty,btc},null,2));
if([nse,cx].some(s=>s.status!=='window complete'||!s.series.some(r=>r.updates>=2))||[...nifty,...btc].some(r=>r.error))process.exitCode=1;
