const rawOffset = process.env.REPORT_UTC_OFFSET_MIN;
export const REPORT_UTC_OFFSET_MIN = rawOffset !== undefined ? Number(rawOffset) : 180; 
if (!Number.isFinite(REPORT_UTC_OFFSET_MIN)) throw new Error('REPORT_UTC_OFFSET_MIN должен быть числом');

export const REPORT_TZ_NAME = process.env.REPORT_TZ || 'Europe/Moscow';
const sign = REPORT_UTC_OFFSET_MIN >= 0 ? '+' : '-';
const MOD = `${sign}${Math.abs(REPORT_UTC_OFFSET_MIN)} minutes`;

export const localDate = (column: string): string => `date(${column}, '${MOD}')`;
export const localToday = (): string =>
  new Date(Date.now() + REPORT_UTC_OFFSET_MIN * 60000).toISOString().slice(0, 10);

export const THRESHOLDS = { ordinary: 45, leading: 59 } as const;

export const ALLOW_HEURISTICS = process.env.ALLOW_MAPPING_HEURISTICS !== 'false';

export const CFG = {
  apiRetries: Number(process.env.API_RETRIES) || 3,
  apiTimeoutMs: Number(process.env.API_TIMEOUT_MS) || 30000,
  apiGapMs: Number(process.env.API_GAP_MS) || 120,
  apiBackoffMs: Number(process.env.API_BACKOFF_MS) || 800,
  productsConcurrency: Number(process.env.PRODUCTS_CONCURRENCY) || 10,
  productsPerRun: Number(process.env.PRODUCTS_PER_RUN) || 5000,
  backfillDays: Number(process.env.PRODUCTS_BACKFILL_DAYS) || 0,
  dadataConcurrency: Number(process.env.DADATA_CONCURRENCY) || 5,
  dadataGapMs: Number(process.env.DADATA_GAP_MS) || 80,
  dadataPerRun: Number(process.env.DADATA_PER_RUN) || 1500,
  dadataDailyLimit: Number(process.env.DADATA_DAILY_LIMIT) || 9000,
  overlapMinutes: Number(process.env.SYNC_OVERLAP_MIN) || 10
};