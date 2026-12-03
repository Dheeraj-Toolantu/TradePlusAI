/**
 * Groww's historical candle API reads start_time / end_time as IST wall-clock ("yyyy-MM-dd HH:mm:ss").
 * Formatting the UTC time instead asks for candles ending 5h30m earlier than meant.
 */
export const toGrowwIstDate = (ms: number) => new Date(ms + 330 * 60_000).toISOString().slice(0, 19).replace("T", " ");
