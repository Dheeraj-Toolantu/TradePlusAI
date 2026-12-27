/**
 * Groww's chain and candles carry the last price but no bid / ask, so half the spread is estimated from the
 * premium and its IV (one tick at least). Used by the live option chain and by the hedge backtest.
 */
export const estimateHalfSpread = (premium: number, iv: number, tickSize = 0.05) => Math.max(premium * (iv > 0 ? Math.min(iv, 60) / 100 * 0.06 : 0.02), tickSize || 0.05);
