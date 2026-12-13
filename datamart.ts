import type { Express } from 'express';
import db from './database';
import { localDate, THRESHOLDS } from './config';
import { importStatusSql, paymentStageSql, tmDealSql, isTmSource } from './mappings';

const DATAMART_INTERVAL_MIN = Math.max(1, Number(process.env.DATAMART_INTERVAL_MIN) || 5);
const CHUNK_SIZE = 4000;

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
try { db.function('norm_name', { deterministic: true }, normName); } catch {  }

export function normalizeProductGroup(rawGroup?: any, rawName?: any): string {
  const g = String(rawGroup ?? '').trim();
  const n = String(rawName ?? '').trim();
  const src = `${g} ${n}`.toLowerCase().replace(/ё/g, 'е');

  if (!src.trim()) return 'Без продукта';
  if (/(^|[^a-zа-я0-9])кцр([^a-zа-я0-9]|$)|центр\s+регистрац/i.test(src)) return 'КЦР';
  if (/(^|[^a-zа-я0-9])(i?кэдо|ikedo)([^a-zа-я0-9]|$)|кадров\S*\s+эдо/i.test(src)) return 'КЭДО';
  if (/1с[\s\-]*эпд|эпд|перевозочн/i.test(src)) return 'ЭПД';
  if (/(^|[^a-zа-я0-9])(доки|doki)([^a-zа-я0-9]|$)/i.test(src)) return 'Доки';
  if (/1с[\s\-]*отчет/i.test(src)) return '1С-Отчётность';
  if (/астрал[\s.\-]*отчет|отчет\s*5|отчет\s*онлайн/i.test(src)) return 'Астрал Отчёт';
  if (/1с[\s\-]*эдо|астрал[\s.\-]*эдо|сервер\s*эдо|коннектор\S*\s*эдо/i.test(src)) return 'Астрал.ЭДО';
  if (/мчд|доверенност/i.test(src)) return 'МЧД / Доверенность';
  if (/офд|ккт/i.test(src)) return 'Астрал.ОФД / ККТ';
  if (/эксперт|checker|чекер|скрининг|контрагент/i.test(src)) return 'Астрал.Эксперт / Checker';
  if (/подпис|астрал[\s\-]*эт|кэп|эцп/i.test(src)) return 'Астрал.Подпись';
  if (/криптопро|носител|рутокен|джакарт|jacarta|токен|флеш/i.test(src)) return 'КриптоПро / Носители';
  if (/(^|[^a-zа-я0-9])1с([^a-zа-я0-9]|$)/i.test(src)) return '1С';
  if (/(^|[^a-zа-я0-9])эдо([^a-zа-я0-9]|$)/i.test(src)) return 'Астрал.ЭДО';

  if (g && !/^\d+$/.test(g) && !/избранное|неактуально|без группы/i.test(g) && g.length <= 42) {
    return g;
  }
  return 'Прочие продукты';
}

try {
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('temp_store = MEMORY');
  db.pragma('cache_size = -64000');
  db.pragma('mmap_size = 268435456');
} catch {  }

export function ensureDatamartSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dm_meta (
      mart_name TEXT PRIMARY KEY,
      rows_count INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      source_version TEXT,
      status TEXT NOT NULL DEFAULT 'ready',
      last_error TEXT,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS dm_daily_kpi (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      product_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      is_tm INTEGER NOT NULL DEFAULT 0,
      total_calls INTEGER NOT NULL DEFAULT 0,
      valid_conversations INTEGER NOT NULL DEFAULT 0,
      total_leads INTEGER NOT NULL DEFAULT 0,
      import_leads INTEGER NOT NULL DEFAULT 0,
      unique_leads INTEGER NOT NULL DEFAULT 0,
      quality_leads INTEGER NOT NULL DEFAULT 0,
      transfers INTEGER NOT NULL DEFAULT 0,
      paid_deals INTEGER NOT NULL DEFAULT 0,
      deals_without_lead INTEGER NOT NULL DEFAULT 0,
      cross_deals INTEGER NOT NULL DEFAULT 0,
      amount_sum REAL NOT NULL DEFAULT 0,
      main_amount REAL NOT NULL DEFAULT 0,
      cross_amount REAL NOT NULL DEFAULT 0,
      unknown_amount REAL NOT NULL DEFAULT 0,
      PRIMARY KEY (date, manager_id, base_id, product_id, source_id, is_tm)
    );
    CREATE INDEX IF NOT EXISTS idx_dm_kpi_date ON dm_daily_kpi(date);
    CREATE INDEX IF NOT EXISTS idx_dm_kpi_mgr ON dm_daily_kpi(manager_id, date);
    CREATE INDEX IF NOT EXISTS idx_dm_kpi_base ON dm_daily_kpi(base_id, date);
    CREATE INDEX IF NOT EXISTS idx_dm_kpi_src ON dm_daily_kpi(source_id, is_tm);
    CREATE INDEX IF NOT EXISTS idx_dm_kpi_dept ON dm_daily_kpi(department_id);

    CREATE TABLE IF NOT EXISTS dm_deals_funnel (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      category_id INTEGER NOT NULL DEFAULT 0,
      category_name TEXT NOT NULL DEFAULT 'Общая воронка',
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      is_tm INTEGER NOT NULL DEFAULT 0,
      okved TEXT NOT NULL DEFAULT '',
      is_cross_sale INTEGER NOT NULL DEFAULT 0,
      total_deals INTEGER NOT NULL DEFAULT 0,
      in_work INTEGER NOT NULL DEFAULT 0,
      won_deals INTEGER NOT NULL DEFAULT 0,
      lost_deals INTEGER NOT NULL DEFAULT 0,
      won_amount REAL NOT NULL DEFAULT 0,
      cross_deals INTEGER NOT NULL DEFAULT 0,
      cross_amount REAL NOT NULL DEFAULT 0,
      deals_without_lead INTEGER NOT NULL DEFAULT 0,
      no_okved INTEGER NOT NULL DEFAULT 0,
      leads_transferred INTEGER NOT NULL DEFAULT 0,
      sum_days_to_pay REAL NOT NULL DEFAULT 0,
      cnt_days_to_pay INTEGER NOT NULL DEFAULT 0,
      sum_days_to_loss REAL NOT NULL DEFAULT 0,
      cnt_days_to_loss INTEGER NOT NULL DEFAULT 0,
      sum_won_check REAL NOT NULL DEFAULT 0,
      cnt_won_check INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_funnel_date ON dm_deals_funnel(date, is_tm);
    CREATE INDEX IF NOT EXISTS idx_dm_funnel_cat ON dm_deals_funnel(category_id, department_id);
    CREATE INDEX IF NOT EXISTS idx_dm_funnel_okved ON dm_deals_funnel(okved, base_id);

    CREATE TABLE IF NOT EXISTS dm_loss_stages (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      category_id INTEGER NOT NULL DEFAULT 0,
      category_name TEXT NOT NULL DEFAULT 'Общая воронка',
      stage_id TEXT NOT NULL DEFAULT '',
      stage_name TEXT NOT NULL DEFAULT 'Не указана',
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      is_tm INTEGER NOT NULL DEFAULT 0,
      okved TEXT NOT NULL DEFAULT '',
      is_cross_sale INTEGER NOT NULL DEFAULT 0,
      deals_count INTEGER NOT NULL DEFAULT 0,
      lost_amount REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_loss_date ON dm_loss_stages(date, is_tm);

    CREATE TABLE IF NOT EXISTS dm_products_mart (
      level TEXT NOT NULL,
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      category_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      is_tm INTEGER NOT NULL DEFAULT 0,
      okved TEXT NOT NULL DEFAULT '',
      product_group TEXT NOT NULL DEFAULT 'Без продукта',
      product_name TEXT NOT NULL DEFAULT '',
      is_cross_sale INTEGER NOT NULL DEFAULT 0,
      deals_count INTEGER NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 0,
      rows_amount REAL NOT NULL DEFAULT 0,
      won_amount REAL NOT NULL DEFAULT 0,
      cross_amount REAL NOT NULL DEFAULT 0,
      cross_rows INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_prod_lvl_date ON dm_products_mart(level, date, is_tm);
    CREATE INDEX IF NOT EXISTS idx_dm_prod_grp ON dm_products_mart(level, product_group);

    CREATE TABLE IF NOT EXISTS dm_lead_products_mart (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      product_group TEXT NOT NULL DEFAULT 'Без продукта',
      tariff_name TEXT NOT NULL DEFAULT '',
      leads_count INTEGER NOT NULL DEFAULT 0,
      quality_leads INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_lprod_date ON dm_lead_products_mart(date, product_group);

    CREATE TABLE IF NOT EXISTS dm_refusals (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      product_id INTEGER NOT NULL DEFAULT 0,
      product_group TEXT NOT NULL DEFAULT '',
      source_id TEXT NOT NULL DEFAULT '',
      okved TEXT NOT NULL DEFAULT '',
      reason_id INTEGER NOT NULL DEFAULT 0,
      reason_name TEXT NOT NULL DEFAULT '',
      refusals_count INTEGER NOT NULL DEFAULT 0,
      silent_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_ref_date ON dm_refusals(date, reason_id);

    CREATE TABLE IF NOT EXISTS dm_calls_coverage (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      total_calls INTEGER NOT NULL DEFAULT 0,
      outgoing_calls INTEGER NOT NULL DEFAULT 0,
      assigned_calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (date, manager_id, base_id, source_id)
    );
    CREATE INDEX IF NOT EXISTS idx_dm_cc_date ON dm_calls_coverage(date, manager_id);

    CREATE TABLE IF NOT EXISTS dm_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      leads_count INTEGER NOT NULL DEFAULT 0,
      deals_count INTEGER NOT NULL DEFAULT 0,
      won_amount REAL NOT NULL DEFAULT 0,
      is_tm INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS dm_company_profile (
      company_key TEXT PRIMARY KEY,
      company_name TEXT NOT NULL DEFAULT 'Без компании',
      inn TEXT,
      okved TEXT,
      okved_name TEXT,
      region TEXT,
      company_status TEXT,
      lpr_name TEXT,
      timezone TEXT,
      products_list TEXT
    );

    CREATE TABLE IF NOT EXISTS dm_company_deals_fact (
      date TEXT NOT NULL,
      manager_id INTEGER NOT NULL DEFAULT 0,
      department_id INTEGER NOT NULL DEFAULT 0,
      category_id INTEGER NOT NULL DEFAULT 0,
      base_id INTEGER NOT NULL DEFAULT 0,
      source_id TEXT NOT NULL DEFAULT '',
      is_tm INTEGER NOT NULL DEFAULT 0,
      okved TEXT NOT NULL DEFAULT '',
      is_cross_sale INTEGER NOT NULL DEFAULT 0,
      company_key TEXT NOT NULL,
      deals_count INTEGER NOT NULL DEFAULT 0,
      won_deals INTEGER NOT NULL DEFAULT 0,
      won_amount REAL NOT NULL DEFAULT 0,
      cross_deals INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_dm_cdf_date ON dm_company_deals_fact(date, is_tm, category_id);
    CREATE INDEX IF NOT EXISTS idx_dm_cdf_comp ON dm_company_deals_fact(company_key);

    CREATE TABLE IF NOT EXISTS dm_issues_cache (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      total INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  try { db.exec(`ALTER TABLE dm_refusals ADD COLUMN product_group TEXT NOT NULL DEFAULT ''`); } catch {  }
  try { db.exec(`ALTER TABLE dm_calls_coverage ADD COLUMN department_id INTEGER NOT NULL DEFAULT 0`); } catch {  }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_dm_ref_pg ON dm_refusals(product_group, reason_id)`); } catch {  }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_dm_cc_dept ON dm_calls_coverage(department_id, date)`); } catch {  }
}
ensureDatamartSchema();

const ALL_MARTS = [
  'dm_daily_kpi',
  'dm_deals_funnel',
  'dm_loss_stages',
  'dm_products_mart',
  'dm_lead_products_mart',
  'dm_refusals',
  'dm_calls_coverage',
  'dm_sources',
  'dm_company_profile',
  'dm_company_deals_fact',
  'dm_issues_cache'
] as const;

const martState = {
  running: false,
  version: 0,
  lastSourceFingerprint: '',
  lastRunAt: null as string | null,
  lastDurationMs: 0,
  nextRunAt: null as string | null,
  lastTrigger: 'none',
  intervalMinutes: DATAMART_INTERVAL_MIN
};

export function datamartVersion(): number {
  return martState.version;
}

const readyCache = new Map<string, boolean>();
export function isMartReady(name: string): boolean {
  if (readyCache.get(name) === true) return true;
  const row = db.prepare(`SELECT status FROM dm_meta WHERE mart_name = ?`).get(name) as any;
  const ok = row?.status === 'ready';
  if (ok) readyCache.set(name, true);
  return ok;
}

export function getCachedDataIssues(): { total: number; details: any } | null {
  if (!isMartReady('dm_issues_cache')) return null;
  const row = db.prepare('SELECT payload_json FROM dm_issues_cache WHERE id = 1').get() as any;
  if (!row?.payload_json) return null;
  try { return JSON.parse(row.payload_json); }
  catch { return null; }
}

function sourceFingerprint(): string {
  const s = (db.prepare(`
    SELECT id FROM sync_log
    WHERE entity IN ('calls', 'leads', 'deals', 'stage_history', 'recalc', 'entity_links', 'turbo')
      AND (processed > 0 OR entity = 'recalc')
    ORDER BY id DESC LIMIT 1
  `).get() as any)?.id || 0;
  const a = (db.prepare('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1').get() as any)?.id || 0;
  const d = (db.prepare('SELECT COUNT(*) c FROM deals').get() as any)?.c || 0;
  const l = (db.prepare('SELECT COUNT(*) c FROM leads').get() as any)?.c || 0;
  const c = (db.prepare('SELECT COUNT(*) c FROM calls').get() as any)?.c || 0;
  return `v2:${s}:${a}:${d}:${l}:${c}`;
}

function writeMeta(martName: string, rows: number, ms: number, fp: string, status = 'ready', err: string | null = null): void {
  db.prepare(`
    INSERT INTO dm_meta (mart_name, rows_count, duration_ms, source_version, status, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(mart_name) DO UPDATE SET
      rows_count = excluded.rows_count,
      duration_ms = excluded.duration_ms,
      source_version = excluded.source_version,
      status = excluded.status,
      last_error = excluded.last_error,
      updated_at = CURRENT_TIMESTAMP
  `).run(martName, rows, ms, fp, status, err);
  if (status === 'ready') readyCache.set(martName, true);
}

function parseProductTariffs(rawJson: any, fallbackField?: any): Array<{ group: string; tariff: string }> {
  const out: Array<{ group: string; tariff: string }> = [];
  const pushStr = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return;
    const idx = trimmed.indexOf(':');
    if (idx > 0) {
      const grp = trimmed.slice(0, idx).trim();
      const trf = trimmed.slice(idx + 1).trim();
      if (grp && !/^\d+$/.test(grp)) out.push({ group: grp, tariff: trf || grp });
    } else if (!/^\d+$/.test(trimmed)) {
      out.push({ group: trimmed, tariff: trimmed });
    }
  };
  if (rawJson) {
    try {
      const arr = JSON.parse(rawJson);
      if (Array.isArray(arr)) arr.forEach(x => pushStr(String(x || '')));
    } catch {  }
  }
  if (!out.length && fallbackField) {
    for (const part of String(fallbackField).split(/[,;|+]/)) pushStr(part);
  }
  return out;
}

const EXACT_DEAL_BASE = `COALESCE(CASE WHEN d.base_source IN ('own_segment', 'lead') OR d.base_source IS NULL THEN d.base_id END, l.base_id, 0)`;

function buildDailyKpi(fp: string): number {
  const t0 = Date.now();
  const IMP = importStatusSql('l.status_id');
  const PAY = paymentStageSql('d');
  const TM = tmDealSql('d');

  db.transaction(() => {
    db.prepare('DELETE FROM dm_daily_kpi').run();

    db.prepare(`
      INSERT INTO dm_daily_kpi (
        date, manager_id, department_id, base_id, product_id, source_id, is_tm,
        total_calls, valid_conversations
      )
      SELECT
        ${localDate('c.started_at')} as d_date,
        COALESCE(c.manager_id, 0),
        COALESCE(u.department_id, 0),
        COALESCE(
          l.base_id,
          CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END,
          l2.base_id,
          c.base_id,
          0
        ),
        COALESCE(b.main_product_id, 0),
        COALESCE(NULLIF(l.source_id, ''), NULLIF(dd.source_id, ''), ''),
        1,
        COUNT(c.id),
        SUM(CASE WHEN c.duration_seconds >= (
          CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
               THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
        ) THEN 1 ELSE 0 END)
      FROM calls c
      LEFT JOIN users u ON c.manager_id = u.bitrix_id
      LEFT JOIN leads l ON l.bitrix_lead_id = COALESCE(c.primary_lead_id, CASE WHEN c.owner_type = 'lead' THEN c.owner_id END)
      LEFT JOIN deals dd ON dd.bitrix_deal_id = COALESCE(c.primary_deal_id, CASE WHEN c.owner_type = 'deal' THEN c.owner_id END)
      LEFT JOIN leads l2 ON dd.lead_id = l2.bitrix_lead_id
      LEFT JOIN bases b ON b.id = COALESCE(
        l.base_id,
        CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END,
        l2.base_id,
        c.base_id,
        0
      )
      WHERE c.direction = 'outgoing' AND c.started_at IS NOT NULL
      GROUP BY d_date, COALESCE(c.manager_id, 0),
               COALESCE(
                 l.base_id,
                 CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END,
                 l2.base_id,
                 c.base_id,
                 0
               ),
               COALESCE(b.main_product_id, 0),
               COALESCE(NULLIF(l.source_id, ''), NULLIF(dd.source_id, ''), '')
    `).run();

    db.prepare(`
      INSERT INTO dm_daily_kpi (
        date, manager_id, department_id, base_id, product_id, source_id, is_tm,
        total_leads, import_leads, unique_leads, quality_leads, transfers
      )
      SELECT
        ${localDate('l.created_at')} as d_date,
        COALESCE(l.manager_id, 0),
        COALESCE(u.department_id, 0),
        COALESCE(l.base_id, 0),
        COALESCE(l.product_id, b.main_product_id, 0),
        COALESCE(l.source_id, ''),
        1,
        COUNT(l.id),
        SUM(CASE WHEN ${IMP} THEN 1 ELSE 0 END),
        SUM(CASE WHEN NOT ${IMP} THEN 1 ELSE 0 END),
        SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END),
        SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END)
      FROM leads l
      LEFT JOIN users u ON l.manager_id = u.bitrix_id
      LEFT JOIN bases b ON l.base_id = b.id
      WHERE l.created_at IS NOT NULL
      GROUP BY d_date, COALESCE(l.manager_id, 0), COALESCE(l.base_id, 0),
               COALESCE(l.product_id, b.main_product_id, 0), COALESCE(l.source_id, '')
      ON CONFLICT(date, manager_id, base_id, product_id, source_id, is_tm) DO UPDATE SET
        department_id = CASE WHEN dm_daily_kpi.department_id = 0 THEN excluded.department_id ELSE dm_daily_kpi.department_id END,
        total_leads = dm_daily_kpi.total_leads + excluded.total_leads,
        import_leads = dm_daily_kpi.import_leads + excluded.import_leads,
        unique_leads = dm_daily_kpi.unique_leads + excluded.unique_leads,
        quality_leads = dm_daily_kpi.quality_leads + excluded.quality_leads,
        transfers = dm_daily_kpi.transfers + excluded.transfers
    `).run();

    db.prepare(`
      WITH PaidDeals AS (
        SELECT
          d.id, d.bitrix_deal_id, d.lead_id, d.amount, d.is_cross_sale,
          ${localDate('COALESCE(d.stage_changed_at, d.created_at)')} as d_date,
          COALESCE(d.tm_manager_id, l.manager_id, d.manager_id, 0) as owner_mgr,
          ${EXACT_DEAL_BASE} as eff_base_id,
          COALESCE(d.actual_product_id, d.product_id, b.main_product_id, 0) as eff_prod_id,
          COALESCE(d.source_id, '') as eff_source_id,
          CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as eff_is_tm
        FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        LEFT JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
        WHERE COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL AND ${PAY}
      ),
      RowStats AS (
        SELECT dp.bitrix_deal_id, COUNT(*) as rows_count, SUM(dp.sum) as rows_sum,
          SUM(CASE WHEN dp.is_cross_sale = 0 THEN dp.sum ELSE 0 END) as main_sum,
          SUM(CASE WHEN dp.is_cross_sale = 1 THEN dp.sum ELSE 0 END) as cross_sum,
          SUM(CASE WHEN dp.is_cross_sale = 0 THEN 1 ELSE 0 END) as main_count,
          SUM(CASE WHEN dp.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_count
        FROM (SELECT DISTINCT bitrix_deal_id FROM PaidDeals) pd
        JOIN deal_products dp ON dp.bitrix_deal_id = pd.bitrix_deal_id
        GROUP BY dp.bitrix_deal_id
      )
      INSERT INTO dm_daily_kpi (
        date, manager_id, department_id, base_id, product_id, source_id, is_tm,
        paid_deals, deals_without_lead, cross_deals, amount_sum, main_amount, cross_amount, unknown_amount
      )
      SELECT
        pd.d_date, pd.owner_mgr, COALESCE(u.department_id, 0),
        pd.eff_base_id, pd.eff_prod_id, pd.eff_source_id, pd.eff_is_tm,
        COUNT(pd.id),
        SUM(CASE WHEN pd.lead_id IS NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN pd.is_cross_sale = 1 THEN 1 ELSE 0 END),
        SUM(pd.amount),
        SUM(CASE WHEN rs.rows_sum > 0 THEN pd.amount * rs.main_sum / rs.rows_sum
                 WHEN rs.rows_count > 0 THEN pd.amount * rs.main_count * 1.0 / rs.rows_count ELSE 0 END),
        SUM(CASE WHEN rs.rows_sum > 0 THEN pd.amount * rs.cross_sum / rs.rows_sum
                 WHEN rs.rows_count > 0 THEN pd.amount * rs.cross_count * 1.0 / rs.rows_count ELSE 0 END),
        SUM(CASE WHEN rs.rows_count IS NULL THEN pd.amount ELSE 0 END)
      FROM PaidDeals pd
      LEFT JOIN RowStats rs ON rs.bitrix_deal_id = pd.bitrix_deal_id
      LEFT JOIN users u ON pd.owner_mgr = u.bitrix_id
      GROUP BY pd.d_date, pd.owner_mgr, pd.eff_base_id, pd.eff_prod_id, pd.eff_source_id, pd.eff_is_tm
      ON CONFLICT(date, manager_id, base_id, product_id, source_id, is_tm) DO UPDATE SET
        department_id = CASE WHEN dm_daily_kpi.department_id = 0 THEN excluded.department_id ELSE dm_daily_kpi.department_id END,
        paid_deals = dm_daily_kpi.paid_deals + excluded.paid_deals,
        deals_without_lead = dm_daily_kpi.deals_without_lead + excluded.deals_without_lead,
        cross_deals = dm_daily_kpi.cross_deals + excluded.cross_deals,
        amount_sum = dm_daily_kpi.amount_sum + excluded.amount_sum,
        main_amount = dm_daily_kpi.main_amount + excluded.main_amount,
        cross_amount = dm_daily_kpi.cross_amount + excluded.cross_amount,
        unknown_amount = dm_daily_kpi.unknown_amount + excluded.unknown_amount
    `).run();
  })();

  const cnt = (db.prepare('SELECT COUNT(*) c FROM dm_daily_kpi').get() as any)?.c || 0;
  writeMeta('dm_daily_kpi', cnt, Date.now() - t0, fp);
  return cnt;
}

function buildDealsFunnel(fp: string): { funnel: number; loss: number } {
  const t0 = Date.now();
  const TM = tmDealSql('d');

  db.transaction(() => {
    db.prepare('DELETE FROM dm_deals_funnel').run();
    db.prepare(`
      INSERT INTO dm_deals_funnel (
        date, manager_id, department_id, category_id, category_name,
        base_id, source_id, is_tm, okved, is_cross_sale,
        total_deals, in_work, won_deals, lost_deals, won_amount,
        cross_deals, cross_amount, deals_without_lead, no_okved, leads_transferred,
        sum_days_to_pay, cnt_days_to_pay, sum_days_to_loss, cnt_days_to_loss,
        sum_won_check, cnt_won_check
      )
      SELECT
        ${localDate('d.created_at')} as d_date,
        COALESCE(d.manager_id, 0),
        COALESCE(u_tm.department_id, u.department_id, 0),
        COALESCE(d.category_id, 0),
        COALESCE(d.category_name, 'Общая воронка'),
        ${EXACT_DEAL_BASE} as eff_base,
        COALESCE(d.source_id, ''),
        CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as eff_is_tm,
        COALESCE(NULLIF(d.okved, ''), c.okved, '') as eff_okved,
        CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END as eff_cross,
        COUNT(d.id),
        SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END),
        SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' AND d.is_cross_sale = 1 THEN d.amount ELSE 0 END),
        SUM(CASE WHEN d.lead_id IS NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN COALESCE(NULLIF(d.okved, ''), c.okved, '') = '' THEN 1 ELSE 0 END),
        COUNT(DISTINCT d.lead_id),
        SUM(CASE WHEN d.stage_semantic = 'S' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
          THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'F' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
          THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'F' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' AND d.amount > 0 THEN d.amount ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' AND d.amount > 0 THEN 1 ELSE 0 END)
      FROM deals d
      LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      LEFT JOIN users u ON d.manager_id = u.bitrix_id
      LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
      LEFT JOIN companies c ON c.inn = d.inn
      WHERE d.created_at IS NOT NULL
      GROUP BY d_date, COALESCE(d.manager_id, 0), COALESCE(u_tm.department_id, u.department_id, 0),
               COALESCE(d.category_id, 0), eff_base,
               COALESCE(d.source_id, ''), eff_is_tm, eff_okved, eff_cross
    `).run();

    db.prepare('DELETE FROM dm_loss_stages').run();
    db.prepare(`
      INSERT INTO dm_loss_stages (
        date, manager_id, department_id, category_id, category_name,
        stage_id, stage_name, base_id, source_id, is_tm, okved, is_cross_sale,
        deals_count, lost_amount
      )
      SELECT
        ${localDate('d.created_at')} as d_date,
        COALESCE(d.manager_id, 0),
        COALESCE(u_tm.department_id, u.department_id, 0),
        COALESCE(d.category_id, 0),
        COALESCE(d.category_name, 'Общая воронка'),
        COALESCE(d.stage_id, ''),
        COALESCE(d.stage_name, d.stage_id, 'Не указана'),
        ${EXACT_DEAL_BASE} as eff_base,
        COALESCE(d.source_id, ''),
        CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as eff_is_tm,
        COALESCE(NULLIF(d.okved, ''), c.okved, '') as eff_okved,
        CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END as eff_cross,
        COUNT(d.id),
        SUM(d.amount)
      FROM deals d
      LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      LEFT JOIN users u ON d.manager_id = u.bitrix_id
      LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
      LEFT JOIN companies c ON c.inn = d.inn
      WHERE d.created_at IS NOT NULL AND d.stage_semantic = 'F'
      GROUP BY d_date, COALESCE(d.manager_id, 0), COALESCE(u_tm.department_id, u.department_id, 0),
               COALESCE(d.category_id, 0), COALESCE(d.stage_id, ''),
               eff_base, COALESCE(d.source_id, ''),
               eff_is_tm, eff_okved, eff_cross
    `).run();
  })();

  const ms = Date.now() - t0;
  const fCnt = (db.prepare('SELECT COUNT(*) c FROM dm_deals_funnel').get() as any)?.c || 0;
  const lCnt = (db.prepare('SELECT COUNT(*) c FROM dm_loss_stages').get() as any)?.c || 0;
  writeMeta('dm_deals_funnel', fCnt, ms, fp);
  writeMeta('dm_loss_stages', lCnt, ms, fp);
  return { funnel: fCnt, loss: lCnt };
}

function buildCallsAndSources(fp: string): { callsCov: number; sources: number } {
  const t0 = Date.now();
  db.transaction(() => {
    db.prepare('DELETE FROM dm_calls_coverage').run();
    db.prepare(`
      INSERT INTO dm_calls_coverage (
        date, manager_id, department_id, base_id, source_id, total_calls, outgoing_calls, assigned_calls
      )
      SELECT
        COALESCE(${localDate('c.started_at')}, '') as d_date,
        COALESCE(c.manager_id, 0),
        COALESCE(u.department_id, 0),
        COALESCE(l.base_id, CASE WHEN d.base_source IN ('own_segment', 'lead') THEN d.base_id END, c.base_id, 0),
        COALESCE(NULLIF(l.source_id, ''), NULLIF(d.source_id, ''), ''),
        COUNT(c.id),
        SUM(CASE WHEN c.direction = 'outgoing' THEN 1 ELSE 0 END),
        SUM(CASE WHEN c.base_id IS NOT NULL OR l.bitrix_lead_id IS NOT NULL OR d.bitrix_deal_id IS NOT NULL THEN 1 ELSE 0 END)
      FROM calls c
      LEFT JOIN users u ON c.manager_id = u.bitrix_id
      LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
      LEFT JOIN deals d ON d.bitrix_deal_id = c.primary_deal_id
      GROUP BY d_date, COALESCE(c.manager_id, 0),
               COALESCE(l.base_id, CASE WHEN d.base_source IN ('own_segment', 'lead') THEN d.base_id END, c.base_id, 0),
               COALESCE(NULLIF(l.source_id, ''), NULLIF(d.source_id, ''), '')
    `).run();
  })();
  const ccCnt = (db.prepare('SELECT COUNT(*) c FROM dm_calls_coverage').get() as any)?.c || 0;
  writeMeta('dm_calls_coverage', ccCnt, Date.now() - t0, fp);

  const t1 = Date.now();
  const srcRows = db.prepare(`
    WITH all_src AS (
      SELECT id AS source_id, name AS source_name FROM b24_sources
      UNION
      SELECT DISTINCT source_id, source_name FROM leads WHERE source_id IS NOT NULL AND source_id <> ''
      UNION
      SELECT DISTINCT source_id, source_name FROM deals WHERE source_id IS NOT NULL AND source_id <> ''
    ),
    l_cnt AS (
      SELECT source_id, COUNT(*) AS cnt FROM leads WHERE source_id IS NOT NULL AND source_id <> '' GROUP BY source_id
    ),
    d_cnt AS (
      SELECT source_id, COUNT(*) AS cnt,
        SUM(CASE WHEN stage_semantic = 'S' THEN amount ELSE 0 END) AS won_amount
      FROM deals WHERE source_id IS NOT NULL AND source_id <> '' GROUP BY source_id
    )
    SELECT
      a.source_id AS id,
      COALESCE(NULLIF(MAX(a.source_name), ''), a.source_id) AS name,
      COALESCE(l.cnt, 0) AS leads_count,
      COALESCE(d.cnt, 0) AS deals_count,
      ROUND(COALESCE(d.won_amount, 0), 2) AS won_amount
    FROM all_src a
    LEFT JOIN l_cnt l ON l.source_id = a.source_id
    LEFT JOIN d_cnt d ON d.source_id = a.source_id
    WHERE a.source_id IS NOT NULL AND a.source_id <> ''
    GROUP BY a.source_id
  `).all() as any[];

  const insSrc = db.prepare(`
    INSERT INTO dm_sources (id, name, leads_count, deals_count, won_amount, is_tm)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    db.prepare('DELETE FROM dm_sources').run();
    for (const r of srcRows) {
      insSrc.run(r.id, r.name, r.leads_count, r.deals_count, r.won_amount, isTmSource(r.id, r.name) ? 1 : 0);
    }
  })();
  writeMeta('dm_sources', srcRows.length, Date.now() - t1, fp);
  return { callsCov: ccCnt, sources: srcRows.length };
}

function buildCompaniesMart(fp: string): { profile: number; facts: number } {
  const t0 = Date.now();
  const TM = tmDealSql('d');

  db.transaction(() => {
    db.prepare('DELETE FROM dm_company_profile').run();
    db.prepare(`
      WITH CompProds AS (
        SELECT COALESCE(NULLIF(d.inn, ''), d.company_title) as k,
          GROUP_CONCAT(DISTINCT dp.product_name) as products_list
        FROM deals d
        JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id
        WHERE d.company_title IS NOT NULL OR (d.inn IS NOT NULL AND d.inn <> '')
        GROUP BY k
      )
      INSERT INTO dm_company_profile (
        company_key, company_name, inn, okved, okved_name,
        region, company_status, lpr_name, timezone, products_list
      )
      SELECT
        COALESCE(NULLIF(d.inn, ''), d.company_title) as company_key,
        COALESCE(NULLIF(MAX(d.company_title), ''), MAX(c.company_name), 'ИНН ' || NULLIF(MAX(d.inn), ''), 'Без компании') as company_name,
        MAX(NULLIF(d.inn, '')) as inn,
        COALESCE(MAX(NULLIF(d.okved, '')), MAX(c.okved)) as okved,
        MAX(c.okved_name) as okved_name,
        MAX(c.region) as region,
        MAX(c.status) as company_status,
        MAX(c.lpr_name) as lpr_name,
        MAX(c.timezone) as timezone,
        MAX(cp.products_list) as products_list
      FROM deals d
      LEFT JOIN companies c ON c.inn = d.inn
      LEFT JOIN CompProds cp ON cp.k = COALESCE(NULLIF(d.inn, ''), d.company_title)
      WHERE d.company_title IS NOT NULL OR (d.inn IS NOT NULL AND d.inn <> '')
      GROUP BY company_key
    `).run();

    db.prepare('DELETE FROM dm_company_deals_fact').run();
    db.prepare(`
      INSERT INTO dm_company_deals_fact (
        date, manager_id, department_id, category_id, base_id, source_id,
        is_tm, okved, is_cross_sale, company_key,
        deals_count, won_deals, won_amount, cross_deals
      )
      SELECT
        ${localDate('d.created_at')} as d_date,
        COALESCE(d.manager_id, 0),
        COALESCE(u_tm.department_id, u.department_id, 0),
        COALESCE(d.category_id, 0),
        ${EXACT_DEAL_BASE} as eff_base,
        COALESCE(d.source_id, ''),
        CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as eff_is_tm,
        COALESCE(NULLIF(d.okved, ''), c.okved, '') as eff_okved,
        CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END as eff_cross,
        COALESCE(NULLIF(d.inn, ''), d.company_title) as company_key,
        COUNT(d.id),
        SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END),
        SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END),
        SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END)
      FROM deals d
      LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      LEFT JOIN users u ON d.manager_id = u.bitrix_id
      LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
      LEFT JOIN companies c ON c.inn = d.inn
      WHERE d.created_at IS NOT NULL AND (d.company_title IS NOT NULL OR (d.inn IS NOT NULL AND d.inn <> ''))
      GROUP BY d_date, COALESCE(d.manager_id, 0), COALESCE(u_tm.department_id, u.department_id, 0),
               COALESCE(d.category_id, 0), eff_base,
               COALESCE(d.source_id, ''), eff_is_tm, eff_okved, eff_cross, company_key
    `).run();
  })();

  const ms = Date.now() - t0;
  const pCnt = (db.prepare('SELECT COUNT(*) c FROM dm_company_profile').get() as any)?.c || 0;
  const fCnt = (db.prepare('SELECT COUNT(*) c FROM dm_company_deals_fact').get() as any)?.c || 0;
  writeMeta('dm_company_profile', pCnt, ms, fp);
  writeMeta('dm_company_deals_fact', fCnt, ms, fp);
  return { profile: pCnt, facts: fCnt };
}

async function buildProductsMart(fp: string): Promise<{ products: number; leadProducts: number }> {
  const t0 = Date.now();
  const TM = tmDealSql('d');

  const productsRows = db.prepare('SELECT id, bitrix_id, name, product_group FROM products').all() as any[];
  const byId = new Map<number, any>();
  const byBitrixId = new Map<number, any>();
  const byNormName = new Map<string, any>();
  for (const p of productsRows) {
    byId.set(Number(p.id), p);
    if (p.bitrix_id != null && !byBitrixId.has(Number(p.bitrix_id))) byBitrixId.set(Number(p.bitrix_id), p);
    const nn = normName(p.name);
    if (nn && !byNormName.has(nn)) byNormName.set(nn, p);
  }

  const normCache = new Map<string, string>();
  const getNorm = (s: string) => {
    let v = normCache.get(s);
    if (v === undefined) { v = normName(s); normCache.set(s, v); }
    return v;
  };

  type MartAgg = {
    level: 'group' | 'tariff';
    date: string; manager_id: number; department_id: number; category_id: number;
    base_id: number; source_id: string; is_tm: number; okved: string;
    product_group: string; product_name: string; is_cross_sale: number;
    deals: Set<number>; quantity: number; rows_amount: number;
    won_amount: number; cross_amount: number; cross_rows: number;
  };

  const aggMap = new Map<string, MartAgg>();
  const dealsWithRows = new Set<number>();

  const addEntry = (
    level: 'group' | 'tariff',
    slice: { date: string; mgr: number; dept: number; cat: number; base: number; src: string; tm: number; okved: string; cross: number },
    group: string, prodName: string, dealId: number, stageSem: string | null, qty: number, sum: number
  ) => {
    const key = `${level}|${slice.date}|${slice.mgr}|${slice.dept}|${slice.cat}|${slice.base}|${slice.src}|${slice.tm}|${slice.okved}|${slice.cross}|${getNorm(group)}|${level === 'tariff' ? getNorm(prodName) : ''}`;
    let it = aggMap.get(key);
    if (!it) {
      it = {
        level, date: slice.date, manager_id: slice.mgr, department_id: slice.dept,
        category_id: slice.cat, base_id: slice.base, source_id: slice.src,
        is_tm: slice.tm, okved: slice.okved, product_group: group,
        product_name: level === 'tariff' ? prodName : '', is_cross_sale: slice.cross,
        deals: new Set<number>(), quantity: 0, rows_amount: 0,
        won_amount: 0, cross_amount: 0, cross_rows: 0
      };
      aggMap.set(key, it);
    }
    it.deals.add(dealId);
    it.quantity += qty;
    it.rows_amount += sum;
    if (stageSem === 'S') it.won_amount += sum;
    if (slice.cross === 1) { it.cross_amount += sum; it.cross_rows += 1; }
  };

  const dpRows = db.prepare(`
    SELECT
      dp.bitrix_product_id, dp.product_name, dp.product_group, dp.quantity, dp.sum, dp.is_cross_sale,
      d.bitrix_deal_id, d.stage_semantic, d.product_tariffs,
      ${localDate('COALESCE(d.stage_changed_at, d.created_at)')} as d_date,
      COALESCE(d.tm_manager_id, l.manager_id, d.manager_id, 0) as mgr,
      COALESCE(u_tm.department_id, u.department_id, 0) as dept,
      COALESCE(d.category_id, 0) as cat,
      ${EXACT_DEAL_BASE} as base_id,
      COALESCE(d.source_id, '') as src,
      CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as is_tm,
      COALESCE(NULLIF(d.okved, ''), c.okved, '') as okved
    FROM deal_products dp
    JOIN deals d ON d.bitrix_deal_id = dp.bitrix_deal_id
    LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    LEFT JOIN users u ON d.manager_id = u.bitrix_id
    LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
    LEFT JOIN companies c ON c.inn = d.inn
    WHERE d.amount > 0 AND COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL
  `).all() as any[];

  const dealTariffCache = new Map<number, Map<string, string>>();
  const groupFromTariffs = (dealId: number, rawTariffs: any, name: string): string | null => {
    if (!rawTariffs) return null;
    let m = dealTariffCache.get(dealId);
    if (!m) {
      m = new Map();
      for (const p of parseProductTariffs(rawTariffs)) {
        if (p.group && p.tariff && p.group !== p.tariff) m.set(getNorm(p.tariff), p.group);
      }
      dealTariffCache.set(dealId, m);
    }
    return m.get(getNorm(name)) || null;
  };

  for (let i = 0; i < dpRows.length; i++) {
    const r = dpRows[i];
    const did = Number(r.bitrix_deal_id);
    dealsWithRows.add(did);
    let matched = r.bitrix_product_id != null ? byBitrixId.get(Number(r.bitrix_product_id)) : undefined;
    const rawName = String(r.product_name || 'Без названия').trim();
    if (!matched) matched = byNormName.get(getNorm(rawName));
    const displayName = matched ? matched.name : rawName;
    const rawGrp = String(r.product_group || '').trim()
      || String(matched?.product_group || '').trim()
      || groupFromTariffs(did, r.product_tariffs, rawName)
      || '';
    const grp = normalizeProductGroup(rawGrp, displayName);

    const slice = {
      date: r.d_date || '', mgr: Number(r.mgr) || 0, dept: Number(r.dept) || 0,
      cat: Number(r.cat) || 0, base: Number(r.base_id) || 0, src: String(r.src || ''),
      tm: r.is_tm ? 1 : 0, okved: String(r.okved || ''), cross: r.is_cross_sale === 1 ? 1 : 0
    };
    const qty = Number(r.quantity) || 0;
    const sum = Number(r.sum) || 0;
    addEntry('group', slice, grp, '', did, r.stage_semantic, qty, sum);
    addEntry('tariff', slice, grp, displayName, did, r.stage_semantic, qty, sum);
    if ((i + 1) % CHUNK_SIZE === 0) await yieldLoop();
  }
  dealTariffCache.clear();

  const fbRows = db.prepare(`
    SELECT
      d.bitrix_deal_id, d.stage_semantic, d.amount, d.product_tariffs, d.product_field,
      d.product_id, d.actual_product_id, d.is_cross_sale,
      ${localDate('COALESCE(d.stage_changed_at, d.created_at)')} as d_date,
      COALESCE(d.tm_manager_id, l.manager_id, d.manager_id, 0) as mgr,
      COALESCE(u_tm.department_id, u.department_id, 0) as dept,
      COALESCE(d.category_id, 0) as cat,
      ${EXACT_DEAL_BASE} as base_id,
      COALESCE(d.source_id, '') as src,
      CASE WHEN ${TM} OR d.tm_manager_id IS NOT NULL OR d.base_source IN ('own_segment', 'lead') THEN 1 ELSE 0 END as is_tm,
      COALESCE(NULLIF(d.okved, ''), c.okved, '') as okved
    FROM deals d
    LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    LEFT JOIN users u ON d.manager_id = u.bitrix_id
    LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
    LEFT JOIN companies c ON c.inn = d.inn
    WHERE d.amount > 0 AND COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL
      AND (d.product_tariffs IS NOT NULL OR (d.product_field IS NOT NULL AND d.product_field <> '') OR d.product_id IS NOT NULL OR d.actual_product_id IS NOT NULL)
  `).all() as any[];

  for (let i = 0; i < fbRows.length; i++) {
    const fd = fbRows[i];
    const did = Number(fd.bitrix_deal_id);
    if (!dealsWithRows.has(did)) {
      const slice = {
        date: fd.d_date || '', mgr: Number(fd.mgr) || 0, dept: Number(fd.dept) || 0,
        cat: Number(fd.cat) || 0, base: Number(fd.base_id) || 0, src: String(fd.src || ''),
        tm: fd.is_tm ? 1 : 0, okved: String(fd.okved || ''), cross: fd.is_cross_sale === 1 ? 1 : 0
      };
      const pairs = parseProductTariffs(fd.product_tariffs, fd.product_field);
      if (pairs.length) {
        const share = (Number(fd.amount) || 0) / pairs.length;
        for (const pair of pairs) {
          const matched = byNormName.get(getNorm(pair.tariff));
          const displayName = matched ? matched.name : pair.tariff;
          const grp = normalizeProductGroup(pair.group || matched?.product_group, displayName);
          addEntry('group', slice, grp, '', did, fd.stage_semantic, 1, share);
          addEntry('tariff', slice, grp, displayName, did, fd.stage_semantic, 1, share);
        }
      } else {
        const prodObj = byId.get(Number(fd.actual_product_id || fd.product_id || 0));
        if (prodObj) {
          const grp = normalizeProductGroup(prodObj.product_group, prodObj.name);
          addEntry('group', slice, grp, '', did, fd.stage_semantic, 1, Number(fd.amount) || 0);
          addEntry('tariff', slice, grp, prodObj.name, did, fd.stage_semantic, 1, Number(fd.amount) || 0);
        }
      }
    }
    if ((i + 1) % CHUNK_SIZE === 0) await yieldLoop();
  }

  const insProd = db.prepare(`
    INSERT INTO dm_products_mart (
      level, date, manager_id, department_id, category_id, base_id, source_id, is_tm, okved,
      product_group, product_name, is_cross_sale,
      deals_count, quantity, rows_amount, won_amount, cross_amount, cross_rows
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    db.prepare('DELETE FROM dm_products_mart').run();
    for (const it of aggMap.values()) {
      insProd.run(
        it.level, it.date, it.manager_id, it.department_id, it.category_id, it.base_id,
        it.source_id, it.is_tm, it.okved, it.product_group, it.product_name, it.is_cross_sale,
        it.deals.size, it.quantity, it.rows_amount, it.won_amount, it.cross_amount, it.cross_rows
      );
    }
  })();
  const prodCnt = aggMap.size;
  aggMap.clear();
  writeMeta('dm_products_mart', prodCnt, Date.now() - t0, fp);

  await yieldLoop();

  const t1 = Date.now();
  const leadRows = db.prepare(`
    SELECT
      l.bitrix_lead_id, l.is_quality, l.product_tariffs, l.product_field, l.product_id,
      ${localDate('l.created_at')} as d_date,
      COALESCE(l.manager_id, 0) as mgr,
      COALESCE(l.base_id, 0) as base_id,
      COALESCE(l.source_id, '') as src
    FROM leads l
    WHERE l.created_at IS NOT NULL
      AND (l.product_tariffs IS NOT NULL OR (l.product_field IS NOT NULL AND l.product_field <> '') OR l.product_id IS NOT NULL)
  `).all() as any[];

  const leadAgg = new Map<string, {
    date: string; mgr: number; base: number; src: string;
    group: string; tariff: string; leads: number; quality: number;
  }>();

  for (let i = 0; i < leadRows.length; i++) {
    const lr = leadRows[i];
    const pairs = parseProductTariffs(lr.product_tariffs, lr.product_field);
    const items: Array<{ group: string; tariff: string }> = pairs.length
      ? pairs.map(p => ({ group: normalizeProductGroup(p.group, p.tariff), tariff: p.tariff }))
      : (() => {
          const po = byId.get(Number(lr.product_id || 0));
          return po ? [{ group: normalizeProductGroup(po.product_group, po.name), tariff: po.name }] : [];
        })();

    const seenPairs = new Set<string>();
    for (const pair of items) {
      const pSig = `${getNorm(pair.group)}|${getNorm(pair.tariff)}`;
      if (!pair.group || seenPairs.has(pSig)) continue;
      seenPairs.add(pSig);
      const key = `${lr.d_date}|${lr.mgr}|${lr.base_id}|${lr.src}|${pSig}`;
      let it = leadAgg.get(key);
      if (!it) {
        it = {
          date: lr.d_date || '', mgr: Number(lr.mgr) || 0, base: Number(lr.base_id) || 0,
          src: String(lr.src || ''), group: pair.group, tariff: pair.tariff, leads: 0, quality: 0
        };
        leadAgg.set(key, it);
      }
      it.leads += 1;
      if (lr.is_quality === 1) it.quality += 1;
    }
    if ((i + 1) % CHUNK_SIZE === 0) await yieldLoop();
  }

  const insLeadProd = db.prepare(`
    INSERT INTO dm_lead_products_mart (
      date, manager_id, base_id, source_id, product_group, tariff_name, leads_count, quality_leads
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    db.prepare('DELETE FROM dm_lead_products_mart').run();
    for (const it of leadAgg.values()) {
      insLeadProd.run(it.date, it.mgr, it.base, it.src, it.group, it.tariff, it.leads, it.quality);
    }
  })();
  const lpCnt = leadAgg.size;
  leadAgg.clear();
  writeMeta('dm_lead_products_mart', lpCnt, Date.now() - t1, fp);

  return { products: prodCnt, leadProducts: lpCnt };
}

async function buildRefusalsMart(fp: string): Promise<number> {
  const t0 = Date.now();
  const rows = db.prepare(`
    SELECT
      ${localDate('l.created_at')} as d_date,
      COALESCE(l.manager_id, 0) as mgr,
      COALESCE(u.department_id, 0) as dept,
      COALESCE(l.base_id, 0) as base_id,
      COALESCE(l.product_id, b.main_product_id, 0) as prod_id,
      COALESCE(p.product_group, '') as p_group,
      COALESCE(p.name, '') as p_name,
      l.product_tariffs, l.product_field,
      COALESCE(l.source_id, '') as src,
      COALESCE(c.okved, '') as okved,
      COALESCE(l.refusal_reason_id, 0) as reason_id,
      COALESCE(r.name, '') as reason_name,
      l.status_semantic
    FROM leads l
    LEFT JOIN refusal_reasons r ON l.refusal_reason_id = r.id
    LEFT JOIN bases b ON l.base_id = b.id
    LEFT JOIN products p ON p.id = COALESCE(l.product_id, b.main_product_id)
    LEFT JOIN users u ON l.manager_id = u.bitrix_id
    LEFT JOIN companies c ON c.inn = l.inn
    WHERE l.created_at IS NOT NULL
      AND (l.refusal_reason_id IS NOT NULL OR l.status_semantic = 'F')
  `).all() as any[];

  const agg = new Map<string, {
    date: string; mgr: number; dept: number; base: number; prod: number; pg: string;
    src: string; okved: string; reasonId: number; reasonName: string; refCnt: number; silCnt: number;
  }>();

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    let pg = '';
    const pairs = parseProductTariffs(r.product_tariffs, r.product_field);
    if (pairs.length) pg = normalizeProductGroup(pairs[0].group, pairs[0].tariff);
    else if (r.p_group || r.p_name) pg = normalizeProductGroup(r.p_group, r.p_name);
    else pg = 'Без продукта';

    const key = `${r.d_date}|${r.mgr}|${r.dept}|${r.base_id}|${r.prod_id}|${pg}|${r.src}|${r.okved}|${r.reason_id}`;
    let it = agg.get(key);
    if (!it) {
      it = {
        date: r.d_date || '', mgr: Number(r.mgr) || 0, dept: Number(r.dept) || 0,
        base: Number(r.base_id) || 0, prod: Number(r.prod_id) || 0, pg,
        src: String(r.src || ''), okved: String(r.okved || ''),
        reasonId: Number(r.reason_id) || 0, reasonName: String(r.reason_name || ''),
        refCnt: 0, silCnt: 0
      };
      agg.set(key, it);
    }
    if (r.reason_id > 0) it.refCnt += 1;
    else if (r.status_semantic === 'F') it.silCnt += 1;
    if ((i + 1) % CHUNK_SIZE === 0) await yieldLoop();
  }

  const ins = db.prepare(`
    INSERT INTO dm_refusals (
      date, manager_id, department_id, base_id, product_id, product_group,
      source_id, okved, reason_id, reason_name, refusals_count, silent_count
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.transaction(() => {
    db.prepare('DELETE FROM dm_refusals').run();
    for (const it of agg.values()) {
      ins.run(
        it.date, it.mgr, it.dept, it.base, it.prod, it.pg,
        it.src, it.okved, it.reasonId, it.reasonName, it.refCnt, it.silCnt
      );
    }
  })();

  const cnt = agg.size;
  agg.clear();
  writeMeta('dm_refusals', cnt, Date.now() - t0, fp);
  return cnt;
}

function buildIssuesCache(fp: string): number {
  const t0 = Date.now();
  const IMP = importStatusSql('status_id');
  const details: any = {
    dealsNoProduct: db.prepare(`SELECT bitrix_deal_id as id, created_at, amount FROM deals
      WHERE amount > 0
        AND product_id IS NULL AND actual_product_id IS NULL
        AND (product_field IS NULL OR TRIM(product_field) = '')
        AND (product_tariffs IS NULL OR product_tariffs = '[]')
        AND (products_list IS NULL OR products_list = '')
      ORDER BY amount DESC LIMIT 50`).all(),
    noBase: db.prepare(`SELECT bitrix_lead_id as id, created_at, manager_id FROM leads WHERE base_id IS NULL AND NOT ${IMP} LIMIT 50`).all(),
    noManager: db.prepare('SELECT bitrix_lead_id as id, created_at FROM leads WHERE manager_id IS NULL LIMIT 50').all(),
    dealsNoInn: db.prepare("SELECT bitrix_deal_id as id, created_at, amount FROM deals WHERE (inn IS NULL OR inn = '') AND amount > 0 LIMIT 50").all(),
    dealsNoOkved: db.prepare("SELECT bitrix_deal_id as id, created_at, amount, inn FROM deals WHERE (okved IS NULL OR okved = '') AND amount > 0 LIMIT 50").all(),
    productMismatch: db.prepare(`SELECT bitrix_deal_id as id, product_field, products_list, amount FROM deals
      WHERE product_field IS NOT NULL AND product_field != '' AND products_list IS NOT NULL AND products_list != ''
        AND INSTR(norm_name(products_list), norm_name(product_field)) = 0 LIMIT 50`).all(),
    ambiguousInn: db.prepare(`SELECT d.inn, COUNT(DISTINCT d.bitrix_deal_id) as deals_count,
      (SELECT COUNT(*) FROM leads l WHERE l.inn = d.inn) as leads_count, ROUND(SUM(d.amount), 2) as amount
      FROM deals d WHERE d.inn IS NOT NULL AND d.inn != '' AND d.lead_id IS NULL AND d.amount > 0
      GROUP BY d.inn HAVING leads_count > 1 LIMIT 50`).all(),
    callsNoOwner: db.prepare(`SELECT bitrix_call_id as id, started_at, owner_type FROM calls
      WHERE base_id IS NULL AND primary_lead_id IS NULL AND primary_deal_id IS NULL
        AND (owner_type IS NULL OR owner_id IS NULL OR owner_type NOT IN ('lead', 'deal')) LIMIT 50`).all(),
    unknownQualification: db.prepare(`SELECT id, login, bitrix_id FROM users
      WHERE role = 'MANAGER' AND (qualification IS NULL OR qualification NOT IN ('обычный','ведущий'))
        AND login NOT LIKE 'system_bot_%' LIMIT 50`).all(),
    dealsNoProducts: db.prepare('SELECT bitrix_deal_id as id, amount, stage_semantic FROM deals WHERE products_list IS NULL AND amount > 0 LIMIT 50').all(),
    deadCompanies: db.prepare(`SELECT l.bitrix_lead_id as id, c.company_name, c.status, l.inn
      FROM leads l JOIN companies c ON c.inn = l.inn
      WHERE c.status IN ('LIQUIDATED','BANKRUPT','LIQUIDATING') AND l.status_semantic = 'P' LIMIT 50`).all(),
    basesNoProduct: db.prepare('SELECT id, name FROM bases WHERE main_product_id IS NULL LIMIT 50').all()
  };
  const total = Object.values(details).reduce((s: number, a: any) => s + a.length, 0);
  const payload = JSON.stringify({ total, details });

  db.prepare(`
    INSERT INTO dm_issues_cache (id, total, payload_json, updated_at)
    VALUES (1, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(id) DO UPDATE SET
      total = excluded.total,
      payload_json = excluded.payload_json,
      updated_at = CURRENT_TIMESTAMP
  `).run(total, payload);

  writeMeta('dm_issues_cache', total, Date.now() - t0, fp);
  return total;
}

export async function refreshDatamart(trigger = 'schedule', force = false): Promise<{
  skipped?: boolean;
  duration_ms: number;
  counts?: Record<string, number>;
  error?: string;
}> {
  if (martState.running) return { skipped: true, duration_ms: 0 };

  const fp = sourceFingerprint();
  const hasAllMarts = ALL_MARTS.every(m => isMartReady(m));

  if (!force && hasAllMarts && fp === martState.lastSourceFingerprint) {
    martState.nextRunAt = new Date(Date.now() + DATAMART_INTERVAL_MIN * 60000).toISOString();
    return { skipped: true, duration_ms: 0 };
  }

  martState.running = true;
  const t0 = Date.now();
  try {
    const kpi = buildDailyKpi(fp);
    await yieldLoop();
    const { funnel, loss } = buildDealsFunnel(fp);
    await yieldLoop();
    const { callsCov, sources } = buildCallsAndSources(fp);
    await yieldLoop();
    const { profile, facts } = buildCompaniesMart(fp);
    await yieldLoop();
    const refusals = await buildRefusalsMart(fp);
    await yieldLoop();
    const { products, leadProducts } = await buildProductsMart(fp);
    await yieldLoop();
    const issuesTotal = buildIssuesCache(fp);

    try { db.pragma('optimize'); } catch {  }

    const duration = Date.now() - t0;
    martState.version++;
    martState.lastSourceFingerprint = fp;
    martState.lastRunAt = new Date().toISOString();
    martState.lastDurationMs = duration;
    martState.lastTrigger = trigger;
    martState.nextRunAt = new Date(Date.now() + DATAMART_INTERVAL_MIN * 60000).toISOString();

    const counts = {
      dm_daily_kpi: kpi,
      dm_deals_funnel: funnel,
      dm_loss_stages: loss,
      dm_calls_coverage: callsCov,
      dm_sources: sources,
      dm_company_profile: profile,
      dm_company_deals_fact: facts,
      dm_products_mart: products,
      dm_lead_products_mart: leadProducts,
      dm_refusals: refusals,
      dm_issues_cache: issuesTotal
    };
    console.log(
      `🏛️ Витрина данных обновлена [${trigger}] за ${duration} мс · ` +
      `KPI: ${kpi}, воронка: ${funnel}, компании: ${profile}/${facts}, продукты: ${products}, отказы: ${refusals}`
    );
    return { duration_ms: duration, counts };
  } catch (e: any) {
    console.error('❌ Ошибка пересчёта витрины данных:', e.message);
    return { duration_ms: Date.now() - t0, error: e.message };
  } finally {
    martState.running = false;
  }
}

export function getDatamartStatus() {
  const marts = db.prepare('SELECT * FROM dm_meta ORDER BY mart_name ASC').all() as any[];
  const totalRows = marts.reduce((s, m) => s + (Number(m.rows_count) || 0), 0);
  return {
    ...martState,
    total_rows: totalRows,
    marts
  };
}

let schedulerStarted = false;
export function startDatamartScheduler(): void {
  if (schedulerStarted || process.env.DATAMART_AUTO === 'off') return;
  schedulerStarted = true;
  console.log(`🏛️ Витрина данных: автообновление каждые ${DATAMART_INTERVAL_MIN} мин`);

  const startTimer = setTimeout(() => {
    refreshDatamart('startup', true);
    const interval = setInterval(() => {
      refreshDatamart('schedule', false);
    }, DATAMART_INTERVAL_MIN * 60000);
    interval.unref?.();
  }, 3000);
  startTimer.unref?.();
}

export function registerDatamartRoutes(app: Express): void {
  app.get('/api/datamart/status', (_req: any, res: any) => {
    try { res.json(getDatamartStatus()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  const handleRefresh = async (req: any, res: any) => {
    const role = req.scope?.role || req.user?.role;
    if (role !== 'DIRECTOR' && role !== 'HEAD_OF_DEPT') {
      return res.status(403).json({ error: 'Обновлять витрину может только руководитель или директор' });
    }
    if (martState.running) {
      return res.json({ message: 'Пересчёт витрины уже выполняется', status: getDatamartStatus() });
    }
    const result = await refreshDatamart('manual', true);
    res.json({
      message: result.error
        ? `Ошибка пересчёта витрины: ${result.error}`
        : `Витрина данных обновлена за ${result.duration_ms} мс`,
      ...result,
      status: getDatamartStatus()
    });
  };

  app.post('/api/datamart/refresh', handleRefresh);
  app.get('/api/datamart/refresh', handleRefresh);
}