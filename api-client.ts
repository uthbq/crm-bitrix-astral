import { CFG } from './config';

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
  get retryable(): boolean { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

export const apiStats = { requests: 0, retries: 0, failed: 0, lastError: '' };
export const resetApiStats = () => {
  apiStats.requests = 0; apiStats.retries = 0; apiStats.failed = 0; apiStats.lastError = '';
};

const REQUEST_TIMEOUT_MS = Math.max(60000, CFG.apiTimeoutMs || 60000);

const adapt = {
  gapMs: Number(process.env.API_GAP_MS) || 180,
  minGap: Number(process.env.API_MIN_GAP_MS) || 120,
  maxGap: Number(process.env.API_MAX_GAP_MS) || 600,
  concurrency: Number(process.env.PRODUCTS_CONCURRENCY) || 4,
  minConc: Number(process.env.API_MIN_CONCURRENCY) || 2,
  maxConc: Number(process.env.API_MAX_CONCURRENCY) || 10,
  window: [] as boolean[],
  throttledAt: 0
};

export function currentConcurrency(): number { return adapt.concurrency; }
export function apiTuning(): any {
  return {
    gap_ms: Math.round(adapt.gapMs),
    concurrency: adapt.concurrency,
    bounds: { gap: [adapt.minGap, adapt.maxGap], concurrency: [adapt.minConc, adapt.maxConc] },
    recent_fail_rate: adapt.window.length
      ? Math.round(adapt.window.filter(x => !x).length / adapt.window.length * 100) / 100
      : 0,
    last_throttle: adapt.throttledAt ? new Date(adapt.throttledAt).toISOString() : null
  };
}

function reportOutcome(ok: boolean, status: number): void {
  if (!ok && (status === 0 || status === 429 || status >= 500)) {
    adapt.gapMs = Math.min(adapt.maxGap, adapt.gapMs * 1.6);
    adapt.concurrency = Math.max(adapt.minConc, adapt.concurrency - 1);
    adapt.window.length = 0;
    adapt.throttledAt = Date.now();
    return;
  }
  adapt.window.push(ok);
  if (adapt.window.length > 40) adapt.window.shift();
  const fails = adapt.window.filter(x => !x).length;
  if (ok && fails === 0 && adapt.window.length >= 25) {
    adapt.gapMs = Math.max(adapt.minGap, adapt.gapMs * 0.92);
    if (adapt.window.length >= 40) adapt.concurrency = Math.min(adapt.maxConc, adapt.concurrency + 1);
  } else if (fails > 3) {
    adapt.gapMs = Math.min(adapt.maxGap, adapt.gapMs * 1.4);
    adapt.concurrency = Math.max(adapt.minConc, adapt.concurrency - 1);
    adapt.throttledAt = Date.now();
  }
}

let nextSlot = 0;
async function gate(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + adapt.gapMs;
  if (slot > now) await sleep(slot - now);
}

const backoff = (attempt: number, retryAfter: string | null): number => {
  const header = Number(retryAfter);
  if (Number.isFinite(header) && header > 0) return header * 1000;
  return Math.min(30000, CFG.apiBackoffMs * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
};

export async function apiGet(path: string, params: Record<string, any> = {}): Promise<any> {
  if (!process.env.API_URL || !process.env.API_TOKEN) throw new Error('Не заданы API_URL / API_TOKEN');
  const url = new URL(`${process.env.API_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }

  let lastErr: ApiError = new ApiError('Неизвестная ошибка', 0);
  for (let attempt = 1; attempt <= CFG.apiRetries + 1; attempt++) {
    await gate();
    apiStats.requests++;
    let retryAfter: string | null = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${process.env.API_TOKEN}` },
        signal: ctrl.signal
      });
      retryAfter = res.headers.get('retry-after');
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.ok !== false) { reportOutcome(true, res.status); return data; }
      lastErr = new ApiError(data.message || `API ${path}: HTTP ${res.status}`, res.status);
      reportOutcome(false, res.status);
      if (!lastErr.retryable) break;
    } catch (e: any) {
      lastErr = new ApiError(e?.name === 'AbortError' ? `Таймаут ${path}` : `Сеть ${path}: ${e.message}`, 0);
      reportOutcome(false, 0);
    } finally { clearTimeout(timer); }

    if (attempt <= CFG.apiRetries) { apiStats.retries++; await sleep(backoff(attempt, retryAfter)); }
  }
  apiStats.failed++;
  apiStats.lastError = lastErr.message;
  throw lastErr;
}

export const apiStatsText = () =>
  `запросов: ${apiStats.requests}, повторов: ${apiStats.retries}, ошибок: ${apiStats.failed}, ` +
  `темп: ${adapt.concurrency} пот. / ${Math.round(adapt.gapMs)} мс`;