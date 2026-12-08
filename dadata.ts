import db from './database';
import { CFG, REPORT_UTC_OFFSET_MIN } from './config';
import { logSync } from './sync-log';
import { importStatusSql } from './mappings';

const TTL_ACTIVE = Number(process.env.DADATA_TTL_ACTIVE_DAYS) || 30;
const TTL_IDLE = Number(process.env.DADATA_TTL_IDLE_DAYS) || 180;
const STORE_RAW = process.env.DADATA_STORE_RAW !== 'false';
const NAMES_PER_RUN = Number(process.env.DADATA_NAMES_PER_RUN) || 1500;

const BASE = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function ensureColumns(table: string, expected: Record<string, string>): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  if (!cols.length) return;
  const have = new Set(cols.map(c => c.name));
  for (const [name, type] of Object.entries(expected)) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    console.log(`🔧 ${table}: добавлена колонка ${name}`);
  }
}

ensureColumns('companies', {
  short_name: 'TEXT', company_type: 'TEXT',
  status: 'TEXT', registration_date: 'TEXT', liquidation_date: 'TEXT',
  opf_short: 'TEXT', opf_code: 'TEXT', okfs: 'TEXT', ownership: 'TEXT', okogu: 'TEXT',
  employee_count: 'INTEGER', capital_value: 'REAL',
  finance_income: 'REAL', finance_expense: 'REAL', finance_year: 'INTEGER',
  region: 'TEXT', city: 'TEXT', federal_district: 'TEXT', address: 'TEXT',
  timezone: 'TEXT', geo_lat: 'REAL', geo_lon: 'REAL',
  lpr_name: 'TEXT', lpr_post: 'TEXT', branch_type: 'TEXT', branch_count: 'INTEGER',
  ogrn: 'TEXT', kpp: 'TEXT', okpo: 'TEXT', oktmo: 'TEXT', okato: 'TEXT',
  sites: 'TEXT', successors: 'TEXT', predecessors: 'TEXT',
  raw_json: 'TEXT', enrich_version: 'INTEGER DEFAULT 0'
});
ensureColumns('okved', { section: 'TEXT', name_source: 'TEXT', updated_at: 'DATETIME' });

db.exec(`
  CREATE TABLE IF NOT EXISTS dadata_usage (
    day TEXT PRIMARY KEY, requests INTEGER NOT NULL DEFAULT 0,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS autopilot_state (
    key TEXT PRIMARY KEY, value TEXT, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_companies_status ON companies(status);
  CREATE INDEX IF NOT EXISTS idx_companies_region ON companies(region);
  CREATE INDEX IF NOT EXISTS idx_companies_enriched ON companies(enriched_at);
`);

const localDay = (ms: number = Date.now()): string =>
  new Date(ms + REPORT_UTC_OFFSET_MIN * 60000).toISOString().slice(0, 10);
const msToNextLocalDay = (): number => {
  const nowLocal = Date.now() + REPORT_UTC_OFFSET_MIN * 60000;
  return Math.floor(nowLocal / 86400000) * 86400000 + 86400000 - nowLocal + 60000;
};
const msToDate = (v: any): string | null => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n + REPORT_UTC_OFFSET_MIN * 60000).toISOString().slice(0, 10);
};

function usedToday(): number {
  const r = db.prepare('SELECT requests FROM dadata_usage WHERE day = ?').get(localDay()) as any;
  return r?.requests || 0;
}
function bumpUsage(): void {
  db.prepare(`INSERT INTO dadata_usage (day, requests) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET requests = requests + 1, updated_at = CURRENT_TIMESTAMP`).run(localDay());
}
export function dadataLeftToday(): number {
  return Math.max(0, CFG.dadataDailyLimit - usedToday());
}

export const dadataStats = { requests: 0, retries: 0, failed: 0, lastError: '', limitHit: false };
export function resetDadataStats(): void {
  dadataStats.requests = 0; dadataStats.retries = 0; dadataStats.failed = 0;
  dadataStats.lastError = ''; dadataStats.limitHit = false;
}

let nextSlot = 0;
async function gate(): Promise<void> {
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + CFG.dadataGapMs;
  if (slot > now) await sleep(slot - now);
}

class DadataError extends Error {
  constructor(message: string, public status: number) { super(message); }
  get retryable(): boolean { return this.status === 0 || this.status === 429 || this.status >= 500; }
}

async function post(path: string, body: any): Promise<any> {
  if (!process.env.DADATA_TOKEN) throw new DadataError('DADATA_TOKEN не задан', 0);
  if (dadataStats.limitHit) throw new DadataError('Суточный лимит Dadata исчерпан', 403);
  if (dadataLeftToday() <= 0) {
    dadataStats.limitHit = true;
    throw new DadataError('Суточный лимит исчерпан', 403);
  }
  let lastErr = new DadataError('Неизвестная ошибка', 0);
  for (let attempt = 1; attempt <= 4; attempt++) {
    await gate(); bumpUsage(); dadataStats.requests++;
    let retryAfter: string | null = null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      const res = await fetch(`${BASE}/${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json', 'Accept': 'application/json',
          'Authorization': `Token ${process.env.DADATA_TOKEN}`
        },
        body: JSON.stringify(body), signal: ctrl.signal
      });
      retryAfter = res.headers.get('retry-after');
      const data = await res.json().catch(() => ({}));
      if (res.ok) return data;
      if (res.status === 403 || res.status === 401) {
        dadataStats.limitHit = true;
        lastErr = new DadataError(`Dadata ${res.status}: ${data?.message || 'доступ запрещён'}`, res.status);
        break;
      }
      lastErr = new DadataError(`Dadata HTTP ${res.status}`, res.status);
      if (!lastErr.retryable) break;
    } catch (e: any) {
      lastErr = new DadataError(e?.name === 'AbortError' ? 'Dadata таймаут' : `Dadata сеть: ${e.message}`, 0);
    } finally { clearTimeout(timer); }
    if (attempt < 4) {
      dadataStats.retries++;
      const h = Number(retryAfter);
      await sleep(Number.isFinite(h) && h > 0 ? h * 1000
        : Math.min(20000, 700 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 200));
    }
  }
  dadataStats.failed++; dadataStats.lastError = lastErr.message;
  throw lastErr;
}

async function runPool<T>(items: T[], concurrency: number, worker: (i: T) => Promise<void>, errors?: string[]): Promise<number> {
  if (!items.length) return 0;
  let index = 0, ok = 0;
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, async () => {
    while (index < items.length && !dadataStats.limitHit) {
      const item = items[index++];
      try { await worker(item); ok++; } catch (e: any) { errors?.push(e.message); }
    }
  }));
  return ok;
}

function normalizeInn(raw: any): string | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).replace(/\D/g, '');
  if ((s.length === 11 || s.length === 13) && s.startsWith('0')) s = s.slice(1);
  return (s.length === 10 || s.length === 12) ? s : null;
}
function ownershipByOkfs(code: any): string | null {
  const c = String(code ?? '');
  if (c === '16') return 'Частная';
  if (c === '12' || c === '13') return 'Государственная';
  if (c === '14') return 'Муниципальная';
  return null;
}

function pendingSql(select: string, tail: string = ''): string {
  const IMP = importStatusSql('l.status_id');
  return `
    WITH prio AS (
      SELECT inn, MIN(p) AS priority FROM (
        SELECT l.inn AS inn, CASE WHEN l.status_semantic = 'P' AND NOT ${IMP} THEN 1 ELSE 4 END AS p
        FROM leads l WHERE l.inn IS NOT NULL AND l.inn <> ''
        UNION ALL
        SELECT d.inn AS inn, CASE WHEN d.amount > 0 THEN 2 WHEN d.stage_semantic = 'P' THEN 3 ELSE 4 END AS p
        FROM deals d WHERE d.inn IS NOT NULL AND d.inn <> ''
      ) GROUP BY inn
    )
    ${select}
    FROM prio p
    LEFT JOIN companies c ON c.inn = p.inn
    WHERE c.inn IS NULL OR c.enriched_at IS NULL
       OR (c.dadata_found = 1 AND julianday('now') - julianday(c.enriched_at) >=
           CASE WHEN p.priority <= 2 THEN ${TTL_ACTIVE} ELSE ${TTL_IDLE} END)
    ${tail}`;
}

export function dadataPending(): number {
  return (db.prepare(pendingSql('SELECT COUNT(*) AS cnt')).get() as any)?.cnt || 0;
}
export function dadataPendingByPriority(): Array<{ priority: number; cnt: number }> {
  return db.prepare(pendingSql('SELECT p.priority, COUNT(*) AS cnt', 'GROUP BY p.priority ORDER BY p.priority')).all() as any[];
}

let upsertCompany: any = null;

export async function enrichCompanyByInn(rawInn: string, force = false): Promise<'updated' | 'not_found' | 'skipped'> {
  const inn = normalizeInn(rawInn);
  if (!inn) return 'skipped';
  if (!force) {
    const cached = db.prepare('SELECT enriched_at FROM companies WHERE inn = ?').get(inn) as any;
    if (cached?.enriched_at) return 'skipped';
  }
  const data = await post('findById/party', { query: inn, count: 10 });
  const list: any[] = data?.suggestions || [];
  const exact = list.filter(s => String(s?.data?.inn ?? '') === inn);
  const s = exact.find(x => x?.data?.branch_type === 'MAIN') || exact[0] || list[0] || null;
  const d = s?.data || {};
  const addr = d.address?.data || {};
  const fio = d.fio || null;
  const lprName = d.management?.name
    || (fio ? [fio.surname, fio.name, fio.patronymic].filter(Boolean).join(' ') : null);
  const lprPost = d.management?.post || (d.type === 'INDIVIDUAL' ? 'Индивидуальный предприниматель' : null);
  const okved = d.okved || null;
  const okvedName = okved ? (db.prepare('SELECT name FROM okved WHERE code = ?').get(okved) as any)?.name || null : null;

  const row: Record<string, any> = {
    inn,
    company_name: d.name?.full_with_opf || s?.value || null,
    short_name: d.name?.short_with_opf || null,
    company_type: d.type || null,
    okved, okved_name: okvedName, okved_type: d.okved_type || null,
    status: d.state?.status || null,
    registration_date: msToDate(d.state?.registration_date),
    liquidation_date: msToDate(d.state?.liquidation_date),
    opf_short: d.opf?.short || null, opf_code: d.opf?.code || null,
    okfs: d.okfs || null, ownership: ownershipByOkfs(d.okfs), okogu: d.okogu || null,
    employee_count: d.employee_count ?? null, capital_value: d.capital?.value ?? null,
    finance_income: d.finance?.income ?? null, finance_expense: d.finance?.expense ?? null,
    finance_year: d.finance?.year ?? null,
    region: addr.region || null, city: addr.city || addr.settlement || null,
    federal_district: addr.federal_district || null, address: d.address?.value || null,
    timezone: addr.timezone || null, geo_lat: addr.geo_lat ?? null, geo_lon: addr.geo_lon ?? null,
    lpr_name: lprName, lpr_post: lprPost,
    branch_type: d.branch_type || null, branch_count: d.branch_count ?? null,
    ogrn: d.ogrn || null, kpp: d.kpp || null, okpo: d.okpo || null,
    oktmo: d.oktmo || null, okato: d.okato || null,
    sites: d.sites ? JSON.stringify(d.sites) : null,
    successors: d.successors ? JSON.stringify(d.successors) : null,
    predecessors: d.predecessors ? JSON.stringify(d.predecessors) : null,
    raw_json: STORE_RAW && s ? JSON.stringify(d) : null,
    dadata_found: s ? 1 : 0,
    enriched_at: new Date().toISOString()
  };

  if (!upsertCompany) {
    const cols = Object.keys(row);
    const updates = cols.filter(c => c !== 'inn').map(c => `${c} = excluded.${c}`).join(', ');
    upsertCompany = db.prepare(`
      INSERT INTO companies (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
      ON CONFLICT(inn) DO UPDATE SET ${updates},
        enrich_version = COALESCE(companies.enrich_version, 0) + 1`);
  }
  db.transaction(() => {
    upsertCompany.run(...Object.values(row));
    if (okved) {
      db.prepare('INSERT INTO okved (code) VALUES (?) ON CONFLICT(code) DO NOTHING').run(okved);
      db.prepare('UPDATE deals SET okved = ?, dadata_enriched = 1 WHERE inn = ?').run(okved, inn);
    }
  })();
  return s ? 'updated' : 'not_found';
}

let enrichBusy = false;
export async function enrichPendingInns(limit: number = CFG.dadataPerRun, errors?: string[]): Promise<number> {
  if (enrichBusy || !process.env.DADATA_TOKEN) return 0;
  const left = dadataLeftToday();
  if (left <= 0) return 0;
  enrichBusy = true;
  const t0 = Date.now();
  try {
    const batch = Math.min(limit, left);
    const queue = db.prepare(pendingSql('SELECT p.inn, p.priority',
      'ORDER BY p.priority ASC, (c.enriched_at IS NOT NULL) ASC, p.inn ASC LIMIT ' + Math.floor(batch))).all() as any[];
    if (!queue.length) return 0;
    let updated = 0, notFound = 0;
    await runPool(queue, CFG.dadataConcurrency, async (r: any) => {
      const res = await enrichCompanyByInn(r.inn, true);
      if (res === 'updated') updated++; else if (res === 'not_found') notFound++;
    }, errors);
    logSync('dadata', 'success', updated, Date.now() - t0,
      `обновлено: ${updated}, не найдено: ${notFound}; осталось: ${dadataPending()}; запросов сегодня: ${usedToday()}/${CFG.dadataDailyLimit}`);
    console.log(`✅ Dadata: обновлено ${updated}, осталось ${dadataPending()}`);
    return updated;
  } catch (e: any) {
    logSync('dadata', 'error', 0, Date.now() - t0, e.message);
    return 0;
  } finally { enrichBusy = false; }
}

let namesBusy = false;
export async function syncOkvedNames(limit: number = NAMES_PER_RUN): Promise<number> {
  if (namesBusy || !process.env.DADATA_TOKEN) return 0;
  const left = dadataLeftToday();
  if (left <= 0) return 0;
  namesBusy = true;
  const t0 = Date.now();
  try {
    const codes = db.prepare(`
      SELECT code FROM (
        SELECT code FROM okved WHERE (name IS NULL OR name = '') AND (name_source IS NULL OR name_source <> 'missing')
        UNION SELECT okved FROM companies WHERE okved IS NOT NULL AND okved <> ''
        UNION SELECT okved FROM deals WHERE okved IS NOT NULL AND okved <> ''
      )
      WHERE code IS NOT NULL AND code <> ''
        AND code NOT IN (SELECT code FROM okved WHERE name IS NOT NULL AND name <> '')
        AND code NOT IN (SELECT code FROM okved WHERE name_source = 'missing')
      ORDER BY code LIMIT ?`).all(Math.min(limit, left)) as any[];
    if (!codes.length) return 0;
    const upsert = db.prepare(`
      INSERT INTO okved (code, name, section, name_source, updated_at) VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(code) DO UPDATE SET
        name = CASE WHEN okved.name IS NULL OR okved.name = '' THEN excluded.name ELSE okved.name END,
        section = COALESCE(excluded.section, okved.section),
        name_source = CASE WHEN okved.name IS NULL OR okved.name = '' THEN excluded.name_source ELSE okved.name_source END,
        updated_at = CURRENT_TIMESTAMP`);
    const fill = db.prepare(`UPDATE companies SET okved_name = ? WHERE okved = ? AND (okved_name IS NULL OR okved_name = '')`);
    let named = 0, missing = 0;
    await runPool(codes, CFG.dadataConcurrency, async (r: any) => {
      const code = String(r.code).trim();
      const data = await post('suggest/okved2', { query: code, count: 10 });
      const hit = (data?.suggestions || []).find((x: any) => String(x?.data?.kod ?? '') === code);
      const name = hit?.data?.name || hit?.value || null;
      db.transaction(() => {
        upsert.run(code, name, hit?.data?.razdel || null, name ? 'dadata' : 'missing');
        if (name) fill.run(name, code);
      })();
      if (name) named++; else missing++;
    });
    logSync('okved_names', 'success', named, Date.now() - t0, `названо: ${named}, без названия: ${missing}`);
    console.log(`📚 Названия ОКВЭД: +${named}`);
    return named;
  } catch (e: any) {
    logSync('okved_names', 'error', 0, Date.now() - t0, e.message);
    return 0;
  } finally { namesBusy = false; }
}

export function dadataStatus(): any {
  const total = db.prepare(`SELECT COUNT(DISTINCT inn) c FROM (
    SELECT inn FROM leads WHERE inn IS NOT NULL AND inn <> ''
    UNION SELECT inn FROM deals WHERE inn IS NOT NULL AND inn <> '')`).get() as any;
  const enriched = db.prepare('SELECT COUNT(*) c FROM companies WHERE enriched_at IS NOT NULL').get() as any;
  const notFound = db.prepare('SELECT COUNT(*) c FROM companies WHERE enriched_at IS NOT NULL AND dadata_found = 0').get() as any;
  const codes = db.prepare(`SELECT COUNT(DISTINCT code) c FROM (
    SELECT code FROM okved UNION SELECT okved FROM companies WHERE okved IS NOT NULL AND okved <> ''
    UNION SELECT okved FROM deals WHERE okved IS NOT NULL AND okved <> '') WHERE code IS NOT NULL AND code <> ''`).get() as any;
  const named = db.prepare("SELECT COUNT(*) c FROM okved WHERE name IS NOT NULL AND name <> ''").get() as any;
  const withLpr = db.prepare("SELECT COUNT(*) c FROM companies WHERE lpr_name IS NOT NULL AND lpr_name <> ''").get() as any;
  const withTz = db.prepare("SELECT COUNT(*) c FROM companies WHERE timezone IS NOT NULL AND timezone <> ''").get() as any;
  const pending = dadataPending();
  return {
    day: localDay(), used_today: usedToday(), daily_limit: CFG.dadataDailyLimit,
    left_today: dadataLeftToday(), limit_hit: dadataStats.limitHit,
    total_inn: total?.c || 0, enriched: enriched?.c || 0, not_found: notFound?.c || 0,
    pending, pending_by_priority: dadataPendingByPriority(),
    days_to_finish: Math.ceil(pending / Math.max(1, CFG.dadataDailyLimit)),
    okved_codes: codes?.c || 0, okved_named: named?.c || 0,
    with_lpr: withLpr?.c || 0, with_timezone: withTz?.c || 0,
    ttl_active_days: TTL_ACTIVE, ttl_idle_days: TTL_IDLE, store_raw: STORE_RAW,
    busy: enrichBusy || namesBusy, stats: { ...dadataStats },
    unavailable: ['okveds (доп. виды деятельности)', 'finance (выручка ФНС)', 'capital', 'employee_count', 'sites']
  };
}

const AUTO_ENABLED = process.env.DADATA_AUTOPILOT !== 'off';
const AUTO_BATCH = Math.max(20, Number(process.env.DADATA_AUTOPILOT_BATCH) || 250);
const AUTO_PAUSE_MS = Math.max(500, Number(process.env.DADATA_AUTOPILOT_PAUSE_MS) || 3000);
const AUTO_DELAY_MS = Math.max(0, Number(process.env.DADATA_AUTOPILOT_DELAY_MS) || 25000);
const AUTO_IDLE_MS = 15 * 60000;

function readState(key: string): string | null {
  return (db.prepare('SELECT value FROM autopilot_state WHERE key = ?').get(key) as any)?.value ?? null;
}
function writeState(key: string, value: string): void {
  db.prepare(`INSERT INTO autopilot_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).run(key, value);
}

const auto = {
  enabled: AUTO_ENABLED, paused: readState('paused') === '1', running: false,
  phase: 'idle' as 'idle' | 'names' | 'enrich' | 'waiting' | 'no_token',
  rounds: 0, namedTotal: 0, enrichedTotal: 0,
  lastRunAt: null as string | null, nextRunAt: null as string | null, lastError: ''
};
let autoTimer: any = null;

async function autopilotTick(): Promise<number> {
  if (!auto.enabled || auto.paused || auto.running) return AUTO_IDLE_MS;
  if (!process.env.DADATA_TOKEN) { auto.phase = 'no_token'; return AUTO_IDLE_MS; }
  if (dadataLeftToday() <= 0) { auto.phase = 'waiting'; return msToNextLocalDay(); }
  auto.running = true;
  let worked = 0;
  try {
    auto.phase = 'names';
    const named = await syncOkvedNames(Math.min(400, dadataLeftToday()));
    worked += named; auto.namedTotal += named;
    auto.phase = 'enrich';
    const done = await enrichPendingInns(Math.min(AUTO_BATCH, dadataLeftToday()));
    worked += done; auto.enrichedTotal += done;
    auto.rounds++; auto.lastRunAt = new Date().toISOString();
    auto.lastError = dadataStats.lastError || '';
  } catch (e: any) { auto.lastError = e.message; }
  finally {
    auto.running = false;
    auto.phase = dadataLeftToday() <= 0 ? 'waiting' : 'idle';
  }
  if (dadataLeftToday() <= 0) {
    console.log(`🌙 Dadata: квота ${CFG.dadataDailyLimit} на ${localDay()} выбрана, продолжим после полуночи МСК`);
    return msToNextLocalDay();
  }
  return worked === 0 ? AUTO_IDLE_MS : AUTO_PAUSE_MS;
}

function schedule(delay: number): void {
  if (autoTimer) clearTimeout(autoTimer);
  auto.nextRunAt = new Date(Date.now() + delay).toISOString();
  autoTimer = setTimeout(async () => { schedule(await autopilotTick()); }, delay);
}

export function autopilotStatus(): any {
  return {
    ...auto, batch: AUTO_BATCH, pause_ms: AUTO_PAUSE_MS,
    next_run_at: auto.nextRunAt, ms_to_next_day: msToNextLocalDay(),
    used_today: usedToday(), left_today: dadataLeftToday(), daily_limit: CFG.dadataDailyLimit
  };
}

export function autopilotControl(action: 'pause' | 'resume' | 'run-now'): any {
  if (action === 'pause') { auto.paused = true; writeState('paused', '1'); console.log('⏸️ Автопилот Dadata на паузе'); }
  else if (action === 'resume') { auto.paused = false; writeState('paused', '0'); schedule(1000); console.log('▶️ Автопилот Dadata возобновлён'); }
  else { auto.paused = false; writeState('paused', '0'); schedule(0); }
  return autopilotStatus();
}

if (auto.enabled && !auto.paused) {
  schedule(AUTO_DELAY_MS);
  console.log(`🤖 Автопилот Dadata: пачки по ${AUTO_BATCH}, старт через ${Math.round(AUTO_DELAY_MS / 1000)} с, квота ${CFG.dadataDailyLimit}/день`);
} else {
  console.log(`🤖 Автопилот Dadata ${auto.paused ? 'на паузе' : 'выключен (DADATA_AUTOPILOT=off)'}`);
}