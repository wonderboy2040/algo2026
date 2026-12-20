// R = original entry-to-stop distance. Never resize the risk to justify a late fill.
export function entryBlock(side, entry, stop, target, price, resting = false) {
  if (![entry, stop, target, price].every(n => Number.isFinite(n) && n > 0)) return 'invalid-price';
  const sign = side === 'LONG' ? 1 : side === 'SHORT' ? -1 : 0;
  const risk = sign * (entry - stop);
  const reward = sign * (target - entry);
  const move = sign * (price - entry);
  if (risk <= 0 || reward <= 0) return 'invalid-plan';
  if (move <= -risk || move >= reward) return 'plan-expired';
  if (move < -0.5 * risk) return 'retest-breakdown';
  if (!resting && (move > risk * 0.35 || reward - move < 0.65 * reward / risk * (risk + move))) return 'late-entry';
  return null;
}

export function optionBlock(c, price) {
  return entryBlock('LONG', Number(c.entry), Number(c.stopLoss), Number(c.target), Number(price));
}

export function unstable(row) {
  return Boolean(row?.stale || row?.trapVeto || row?.zoneWallVeto || row?.trigger?.opposingFlow ||
    row?.barConfirmation?.stable === false || row?.signalStability?.stable === false);
}
