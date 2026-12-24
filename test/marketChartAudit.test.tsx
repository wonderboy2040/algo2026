import {it,expect,vi,afterEach} from 'vitest';
import {cleanup,render,screen,fireEvent} from '@testing-library/react';
import {canonicalizeCandles} from '../server/ai/lib/candles.js';
import {normalizeCandles} from '../server/ai/nseIndiaCandles.js';
import {CandleChart, mergeLiveTick} from '../src/components/aitrading/CandleChart';
import {apiFetch} from '../src/utils/api';
vi.mock('../src/utils/api',()=>({apiFetch:vi.fn()}));
afterEach(()=>{cleanup();vi.resetAllMocks()});
const base=1700000000000;
const bar=(i:number)=>({time:base+i*300000,open:100,high:101,low:99,close:100,volume:2});
it('sorts a mostly descending series with a local inversion and deduplicates updates',()=>{
 const input=[9,8,7,5,6,4,3,2,1,0].map(bar);
 const out=canonicalizeCandles([...input,{...bar(9),close:101}]);
 expect(out.map(c=>c.time)).toEqual(Array.from({length:10},(_,i)=>bar(i).time));
 expect(out.at(-1).close).toBe(101);
 expect(canonicalizeCandles([bar(1),bar(1)])).toBeNull();
 expect(canonicalizeCandles([bar(1),[base,100,Infinity,99,100,2]])).toBeNull();
});
it('normalizes NSE timestamp seconds alongside ISO dates',()=>{
 const {time,...prices}=bar(0);
 const rows=normalizeCandles({candles:[{...prices,date:new Date(bar(1).time).toISOString()},{...prices,timestamp:time/1000}]},'5m');
 expect(rows.map(c=>c.time)).toEqual([time,bar(1).time]);
});
for(const tf of ['1m','5m','15m','1h','4h','1d'] as const) it(`retains intrabar wick for ${tf}`,()=>{
 const first=mergeLiveTick([bar(0)],103,tf,base+100);
 expect(mergeLiveTick(first,99,tf,base+500)?.at(-1)).toMatchObject({open:100,high:103,low:99,close:99});
});
it('NSE routes to index history and clears old bars on interval change',async()=>{
 vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ok:true,candles:Array.from({length:30},(_,i)=>bar(i))}))).mockImplementationOnce(()=>new Promise(()=>{}));
 render(<CandleChart symbol="NIFTY" market="INDIA" indexSpot defaultTf="5m"/>);
 await screen.findByRole('img',{name:/NIFTY 5m/});
 expect(vi.mocked(apiFetch).mock.calls[0][0]).toContain('indexSpot=1');
 fireEvent.click(screen.getByText('1h'));
 expect(screen.queryByRole('img')).toBeNull();
 expect(vi.mocked(apiFetch).mock.calls[1][0]).toContain('tf=1h');
});

it('v21.56 chart offers 4h and requests it from the shared candle route',async()=>{
 const rows=Array.from({length:30},(_,i)=>({...bar(i),time:base+i*14_400_000}));
 vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ok:true,candles:rows,tfMs:14_400_000}))).mockImplementation(()=>new Promise(()=>{}));
 render(<CandleChart symbol="BTC" market="FUTURES" defaultTf="4h"/>);
 await screen.findByRole('img',{name:/BTC 4h/});
 expect(screen.getByText('4h')).toBeTruthy();
 expect(vi.mocked(apiFetch).mock.calls[0][0]).toContain('tf=4h');
});

it('USDT board aliases share a single base for REST and WS',async()=>{
 const {chartBaseSymbol}=await import('../server/ai/mtf.js');
 for(const s of ['BTC','BTCUSDT','FUT_BTC','B-BTC_USDT']) expect(chartBaseSymbol(s)).toBe('BTC');
});

it('revisits a warm timeframe immediately and keeps validated history on a failed refresh',async()=>{
 const rows=Array.from({length:30},(_,i)=>bar(i));
 vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ok:true,candles:rows})))
   .mockImplementationOnce(()=>new Promise(()=>{})).mockRejectedValueOnce(new Error('offline'));
 render(<CandleChart symbol="BTC" market="FUTURES" defaultTf="5m"/>);
 await screen.findByRole('img',{name:/BTC 5m/});
 fireEvent.click(screen.getByText('1h'));
 expect(screen.queryByRole('img')).toBeNull();
 fireEvent.click(screen.getByText('5m'));
 expect(screen.getByRole('img',{name:/BTC 5m/})).toBeTruthy();
 await screen.findByText(/retained history/);
 expect(screen.getByRole('img',{name:/BTC 5m/})).toBeTruthy();
});

it('sends only the latest observation per key at 100ms and stays quiet when idle',async()=>{
 const {createTradeBatch}=await import('../server/ai/cxTrades.js');
 vi.useFakeTimers();
 const send=vi.fn(); const queue=createTradeBatch(send,(t:number)=>t,Date.now);
 try {
  queue.push('FUT_BTC',1); queue.push('FUT_BTC',2); queue.push('IN_ETH',3);
  vi.advanceTimersByTime(99); expect(send).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1); expect(send).toHaveBeenCalledWith({FUT_BTC:2,IN_ETH:3});
  vi.advanceTimersByTime(500); expect(send).toHaveBeenCalledTimes(1);
 } finally {queue.stop();vi.useRealTimers()}
});
