import { it, expect } from 'vitest';
import { entryBlock, unstable, optionBlock } from '../server/ai/executionPrecision.js';
import { evaluatePreTp1NoLossTrail } from '../server/ai/preTp1Trail.js';
import { evaluateAdverseProtectiveExit } from '../server/ai/tradeGuards.js';
for (const d of [1,-1]) {
 const side = d===1?'LONG':'SHORT';
 it(side+' blocks gaps, target exhaustion and chase without blocking anchor',()=>{
  const check=(delta:number)=>entryBlock(side,100,100-d*10,100+d*15,100+d*delta);
  expect(check(0)).toBeNull(); expect(check(4)).toBe('late-entry'); expect(check(-6)).toBe('retest-breakdown');
  expect(check(16)).toBe('plan-expired'); expect(check(-11)).toBe('plan-expired');
 });
 it(side+' protected retrace never loosens or crosses',()=>{
  const input={mode:'enforce',side,entry:100,initialStopLoss:100-d*10,peakPrice:100+d*19,ltp:100+d*4,feeFloor:100+d*0.1,recoverFeeFloor:true,tickTrendAdverse:true};
  const v=evaluatePreTp1NoLossTrail(input);expect(v.fallbackLock).toBe(true);expect(v.applied).toBe(true);
  expect((input.ltp-v.proposedSl)*d).toBeGreaterThan(0);expect((v.proposedSl-100)*d).toBeGreaterThan(0);
  expect(evaluatePreTp1NoLossTrail({...input,currentStopLoss:v.proposedSl}).applied).toBe(false);
 });
}
it('invalid quotes, unstable confirmation and unsafe APX settings fail closed',()=>{
 expect(optionBlock({entry:100,stopLoss:90,target:120},NaN)).toBe('invalid-price');
 expect(unstable({signalStability:{stable:false}})).toBe(true);
 expect(evaluateAdverseProtectiveExit({mode:'enforce',currentR:0.1,peakR:0.2,boardFlipped:true,adverseThresholdR:0.2}).shouldExit).toBe(false);
});
