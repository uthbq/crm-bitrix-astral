import type { Express } from 'express';
import db from './database';
import { localDate, THRESHOLDS } from './config';
import {
  importStatusSql, paymentStageSql, invalidateMappings, logAudit, MAPPING_ROLES,
  tmSourceSql, tmDealSql, isTmSource
} from './mappings';
import { autopilotStatus, autopilotControl, dadataStatus } from './dadata';
import { syncDealProducts } from './sync';
import { logSync } from './sync-log';
import {
  registerDatamartRoutes, startDatamartScheduler, isMartReady,
  datamartVersion, getDatamartStatus, getCachedDataIssues
} from './datamart';

const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
try { db.function('norm_name', { deterministic: true }, normName); } catch { /* уже есть */ }

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_leads_source_id ON leads(source_id);
  CREATE INDEX IF NOT EXISTS idx_deals_source_id ON deals(source_id);
  CREATE INDEX IF NOT EXISTS idx_deals_base_id ON deals(base_id);
  CREATE INDEX IF NOT EXISTS idx_deal_products_group ON deal_products(product_group);
`);

const WORK_FROM = Number(process.env.COMPANY_WORK_FROM) || 9;
const WORK_TO = Number(process.env.COMPANY_WORK_TO) || 18;

const CACHE_TTL_MS = 120_000;
const CACHE_MAX = 300;
const respCache = new Map<string, { exp: number; data: any }>();

// Мемоизируем базовую версию БД на 3 сек, а версию витрины читаем мгновенно из ОЗУ
let dbVerBaseCache = { val: '', exp: 0 };
function dbVersion(): string {
  const now = Date.now();
  if (dbVerBaseCache.exp <= now) {
    const s = (db.prepare(`
      SELECT id FROM sync_log
      WHERE entity IN ('calls', 'leads', 'deals', 'stage_history', 'recalc', 'entity_links', 'turbo')
        AND (processed > 0 OR entity = 'recalc')
      ORDER BY id DESC LIMIT 1
    `).get() as any)?.id || 0;
    const a = (db.prepare('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1').get() as any)?.id || 0;
    dbVerBaseCache = { val: `${s}:${a}`, exp: now + 3000 };
  }
  return `${dbVerBaseCache.val}:${datamartVersion()}`;
}

function withCache<T>(req: any, compute: () => T): T {
  const sc = scopeOf(req);
  const scopeKey = sc.kind === 'all' ? 'all' : `${sc.kind}:${(sc.ids || []).join(',')}`;
  const key = `${dbVersion()}|${scopeKey}|${req.originalUrl}`;
  const now = Date.now();
  const hit = respCache.get(key);
  if (hit && hit.exp > now) return hit.data;

  const data = compute();
  if (respCache.size >= CACHE_MAX) {
    const oldest = respCache.keys().next().value;
    if (oldest !== undefined) respCache.delete(oldest);
  }
  respCache.set(key, { exp: now + CACHE_TTL_MS, data });
  return data;
}

function pushLocalDateRange(
  where: string[], params: any[], col: string, startDate?: any, endDate?: any
): void {
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) {
    const prevDay = new Date(Date.parse(`${startDate}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    where.push(`${col} >= ? AND ${localDate(col)} >= ?`);
    params.push(prevDay, String(startDate));
  }
  if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(String(endDate))) {
    const nextDay = new Date(Date.parse(`${endDate}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10);
    where.push(`${col} < ? AND ${localDate(col)} <= ?`);
    params.push(nextDay, String(endDate));
  }
}

function pushMartDateRange(where: string[], params: any[], col: string, startDate?: any, endDate?: any): void {
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) {
    where.push(`${col} >= ?`);
    params.push(String(startDate));
  }
  if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(String(endDate))) {
    where.push(`${col} <= ?`);
    params.push(String(endDate));
  }
}

function pushSourceFilter(
  where: string[], params: any[], alias: string, source_id?: any, source_name?: any
): void {
  if (source_id === 'TM') {
    where.push(tmSourceSql(alias));
  } else if (source_id !== undefined && source_id !== '') {
    where.push(`${alias}.source_id = ?`);
    params.push(String(source_id));
  }
  if (source_name !== undefined && source_name !== '') {
    where.push(`norm_name(COALESCE(${alias}.source_name, '')) = norm_name(?)`);
    params.push(String(source_name));
  }
}

function getSourcesList() {
  if (isMartReady('dm_sources')) {
    return db.prepare(`
      SELECT id, name, leads_count, deals_count, won_amount, is_tm
      FROM dm_sources
      ORDER BY is_tm DESC, (leads_count + deals_count) DESC, name ASC
    `).all();
  }
  const rows = db.prepare(`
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

  return rows
    .map(r => ({ ...r, is_tm: isTmSource(r.id, r.name) ? 1 : 0 }))
    .sort((a, b) =>
      (b.is_tm - a.is_tm)
      || ((b.leads_count + b.deals_count) - (a.leads_count + a.deals_count))
      || String(a.name).localeCompare(String(b.name), 'ru')
    );
}

type Scope = { kind: 'all' | 'team' | 'self'; ids: number[] | null };
function scopeOf(req: any): Scope {
  if (req.scope?.kind) return { kind: req.scope.kind, ids: req.scope.managerIds ?? null };
  const u = req.user;
  if (!u) return { kind: 'all', ids: null };
  const role = String(u.role || '');
  if (role === 'DIRECTOR') return { kind: 'all', ids: null };
  if (role === 'HEAD_OF_DEPT') {
    const row = db.prepare('SELECT department_id, bitrix_id FROM users WHERE id = ?').get(u.id) as any;
    const ids = row?.department_id
      ? (db.prepare('SELECT bitrix_id FROM users WHERE department_id = ? AND bitrix_id IS NOT NULL')
          .all(row.department_id) as any[]).map(r => r.bitrix_id)
      : [];
    if (row?.bitrix_id) ids.push(row.bitrix_id);
    return { kind: 'team', ids: [...new Set(ids)] };
  }
  return { kind: 'self', ids: u.bitrix_id ? [Number(u.bitrix_id)] : [] };
}

function scopeWhere(req: any, column: string, qOverride?: any): { sql: string; params: any[] } {
  const sc = scopeOf(req);
  const raw = (qOverride ?? req.query)?.manager_id;
  const explicit = raw !== undefined && raw !== '' ? Number(raw) : null;
  if (sc.kind === 'all') return explicit !== null ? { sql: `${column} = ?`, params: [explicit] } : { sql: '', params: [] };
  const allowed = sc.ids ?? [];
  if (explicit !== null) return allowed.includes(explicit) ? { sql: `${column} = ?`, params: [explicit] } : { sql: '1=0', params: [] };
  if (!allowed.length) return { sql: '1=0', params: [] };
  return { sql: `${column} IN (${allowed.map(() => '?').join(',')})`, params: allowed };
}

function scopeDealAnyOwner(req: any): { sql: string; params: any[] } {
  const sc = scopeOf(req);
  const raw = req.query?.manager_id;
  const explicit = raw !== undefined && raw !== '' ? Number(raw) : null;
  if (sc.kind === 'all') {
    return explicit !== null
      ? { sql: '(d.manager_id = ? OR d.tm_manager_id = ? OR l.manager_id = ?)', params: [explicit, explicit, explicit] }
      : { sql: '', params: [] };
  }
  const allowed = sc.ids ?? [];
  if (explicit !== null) {
    return allowed.includes(explicit)
      ? { sql: '(d.manager_id = ? OR d.tm_manager_id = ? OR l.manager_id = ?)', params: [explicit, explicit, explicit] }
      : { sql: '1=0', params: [] };
  }
  if (!allowed.length) return { sql: '1=0', params: [] };
  const ph = allowed.map(() => '?').join(',');
  return {
    sql: `(d.manager_id IN (${ph}) OR d.tm_manager_id IN (${ph}) OR l.manager_id IN (${ph}))`,
    params: [...allowed, ...allowed, ...allowed]
  };
}

function dealVisible(req: any, dealManagerId: any, leadManagerId: any): boolean {
  const sc = scopeOf(req);
  if (sc.kind === 'all') return true;
  const allowed = sc.ids ?? [];
  return [dealManagerId, leadManagerId].some(id => id != null && allowed.includes(Number(id)));
}

function canApprove(req: any): boolean {
  const role = req.scope?.role || req.user?.role;
  return role === 'DIRECTOR' || role === 'HEAD_OF_DEPT';
}

function isDirector(req: any): boolean {
  return (req.scope?.role || req.user?.role) === 'DIRECTOR';
}

function actualProductFilter(productId: any, alias = 'd'): { sql: string; params: any[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM deal_products dp
      WHERE dp.bitrix_deal_id = ${alias}.bitrix_deal_id
      AND (dp.bitrix_product_id = (SELECT bitrix_id FROM products WHERE id = ?)
        OR norm_name(dp.product_name) = (SELECT norm_name(name) FROM products WHERE id = ?)))`,
    params: [productId, productId]
  };
}

function productGroupFilter(groupName: string, alias = 'd'): { sql: string; params: any[] } {
  if (groupName === 'Без группы') {
    return {
      sql: `EXISTS (SELECT 1 FROM deal_products dp
        LEFT JOIN products pr ON (pr.bitrix_id IS NOT NULL AND pr.bitrix_id = dp.bitrix_product_id) OR norm_name(pr.name) = norm_name(dp.product_name)
        WHERE dp.bitrix_deal_id = ${alias}.bitrix_deal_id
          AND COALESCE(NULLIF(TRIM(dp.product_group), ''), NULLIF(TRIM(pr.product_group), '')) IS NULL)`,
      params: []
    };
  }
  return {
    sql: `EXISTS (SELECT 1 FROM deal_products dp
      LEFT JOIN products pr ON (pr.bitrix_id IS NOT NULL AND pr.bitrix_id = dp.bitrix_product_id) OR norm_name(pr.name) = norm_name(dp.product_name)
      WHERE dp.bitrix_deal_id = ${alias}.bitrix_deal_id
        AND norm_name(COALESCE(NULLIF(TRIM(dp.product_group), ''), NULLIF(TRIM(pr.product_group), ''))) = norm_name(?))`,
    params: [groupName]
  };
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
      if (grp) out.push({ group: grp, tariff: trf || grp });
    } else if (!/^\d+$/.test(trimmed)) {
      out.push({ group: trimmed, tariff: trimmed });
    }
  };
  if (rawJson) {
    try {
      const arr = JSON.parse(rawJson);
      if (Array.isArray(arr)) arr.forEach(x => pushStr(String(x || '')));
    } catch { /* ignore */ }
  }
  if (!out.length && fallbackField) {
    for (const part of String(fallbackField).split(/[,;|+]/)) pushStr(part);
  }
  return out;
}

const isPureDigits = (v: any) => /^\d+$/.test(String(v ?? '').trim());

function formatDealProductView(r: any) {
  const pairs = parseProductTariffs(r.product_tariffs, r.product_field);
  const tariffsText = pairs
    .map(p => (p.group !== p.tariff ? `${p.group}: ${p.tariff}` : p.tariff))
    .join(', ');

  const rawList = r.raw_products_list;
  const loaded = rawList !== null && rawList !== undefined;
  let productsList: string;
  let productsFromTariffs = false;

  if (loaded && String(rawList).trim() !== '') {
    productsList = String(rawList).trim();
  } else if (tariffsText) {
    productsList = tariffsText;
    productsFromTariffs = true;
  } else if (loaded) {
    productsList = 'Нет товаров';
  } else {
    productsList = 'Не загружены';
  }

  let productName = r.raw_product_name && !isPureDigits(r.raw_product_name)
    ? String(r.raw_product_name).trim()
    : '';
  if (!productName && pairs.length > 0) {
    productName = [...new Set(pairs.map(p => p.group))].join(', ');
  }
  if (!productName && r.product_field && !isPureDigits(r.product_field)) {
    productName = String(r.product_field).trim();
  }
  if (!productName) productName = 'Не назначен';

  return {
    products_list: productsList,
    products_loaded: loaded ? 1 : 0,
    products_from_tariffs: productsFromTariffs ? 1 : 0,
    product_name: productName
  };
}

function recalcCrossForBase(baseId: number): void {
  const main = db.prepare(`SELECT p.name, p.bitrix_id, p.product_group FROM bases b
    LEFT JOIN products p ON b.main_product_id = p.id WHERE b.id = ?`).get(baseId) as any;
  const nm = main?.name ?? null, bid = main?.bitrix_id ?? null, grp = main?.product_group ?? null;
  db.transaction(() => {
    db.prepare(`UPDATE deal_products SET is_cross_sale = CASE
        WHEN ? IS NULL THEN 0
        WHEN ? IS NOT NULL AND bitrix_product_id = ? THEN 0
        WHEN norm_name(product_name) = norm_name(?) THEN 0
        WHEN ? IS NOT NULL AND product_group IS NOT NULL AND norm_name(product_group) = norm_name(?) THEN 0
        ELSE 1 END
      WHERE bitrix_deal_id IN (SELECT d.bitrix_deal_id FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        WHERE COALESCE(d.base_id, l.base_id) = ?)`)
      .run(nm, bid, bid, nm, grp, grp, baseId);
    db.prepare(`UPDATE deals SET is_cross_sale = COALESCE((
        SELECT MAX(dp.is_cross_sale) FROM deal_products dp WHERE dp.bitrix_deal_id = deals.bitrix_deal_id), 0)
      WHERE bitrix_deal_id IN (SELECT d.bitrix_deal_id FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        WHERE COALESCE(d.base_id, l.base_id) = ?)`).run(baseId);
  })();
}

// ==================== ПЕРЕИСПОЛЬЗУЕМЫЕ ФУНКЦИИ ВИТРИН ====================
function computeDashboard(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, work_type, source_id, onlyTm } = q;
  if (isMartReady('dm_daily_kpi') && !work_type) {
    const where = ['dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    if (product_id) { where.push('dm.product_id = ?'); params.push(Number(product_id)); }
    pushSourceFilter(where, params, 'dm', source_id);
    if (onlyTm === 'true') where.push('dm.is_tm = 1');

    return db.prepare(`
      SELECT dm.date,
        SUM(dm.total_calls) as total_outbound,
        SUM(dm.valid_conversations) as valid_conversations,
        SUM(dm.unique_leads) as unique_leads,
        SUM(dm.quality_leads) as quality_leads,
        SUM(dm.transfers) as transfers,
        SUM(dm.paid_deals) as paid_deals,
        ROUND(SUM(dm.amount_sum), 2) as amount_sum
      FROM dm_daily_kpi dm
      WHERE ${where.join(' AND ')}
      GROUP BY dm.date
      ORDER BY dm.date DESC
    `).all(...params);
  }

  const where: string[] = [], params: any[] = [];
  const sc = scopeWhere(req, 'manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  if (startDate) { where.push('date >= ?'); params.push(startDate); }
  if (endDate) { where.push('date <= ?'); params.push(endDate); }
  if (base_id) { where.push('base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('product_id = ?'); params.push(product_id); }
  if (work_type) { where.push('work_type = ?'); params.push(work_type); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(`SELECT date,
    SUM(total_calls) as total_outbound, SUM(valid_conversations) as valid_conversations,
    SUM(unique_leads) as unique_leads, SUM(quality_leads) as quality_leads,
    SUM(transfers) as transfers, SUM(paid_deals) as paid_deals, SUM(amount_sum) as amount_sum
    FROM daily_stats ${w} GROUP BY date ORDER BY date DESC`).all(...params);
}

function computeManagers(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, department_id, source_id, onlyTm } = q;
  if (isMartReady('dm_daily_kpi')) {
    const where = ['dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    if (product_id) { where.push('dm.product_id = ?'); params.push(Number(product_id)); }
    if (department_id) { where.push('dm.department_id = ?'); params.push(Number(department_id)); }
    pushSourceFilter(where, params, 'dm', source_id);
    if (onlyTm === 'true') where.push('dm.is_tm = 1');

    return db.prepare(`
      SELECT dm.manager_id,
        COALESCE(u.login, 'ID ' || dm.manager_id) as manager_name,
        COALESCE(dept.name, 'Без отдела') as department_name,
        COALESCE(u.qualification, 'обычный') as qualification,
        CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
             THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END as threshold,
        SUM(dm.total_calls) as total_calls,
        SUM(dm.valid_conversations) as valid_conversations,
        SUM(dm.unique_leads) as unique_leads,
        SUM(dm.quality_leads) as quality_leads,
        SUM(dm.transfers) as transfers,
        SUM(dm.paid_deals) as paid_deals,
        ROUND(SUM(dm.amount_sum), 2) as amount_sum
      FROM dm_daily_kpi dm
      LEFT JOIN users u ON dm.manager_id = u.bitrix_id
      LEFT JOIN departments dept ON u.department_id = dept.id
      WHERE ${where.join(' AND ')}
      GROUP BY dm.manager_id
      HAVING total_calls > 0 OR unique_leads > 0 OR quality_leads > 0 OR paid_deals > 0 OR amount_sum > 0
      ORDER BY amount_sum DESC, quality_leads DESC, valid_conversations DESC, total_calls DESC
    `).all(...params);
  }

  const where: string[] = [], params: any[] = [];
  const sc = scopeWhere(req, 'ds.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  if (startDate) { where.push('ds.date >= ?'); params.push(startDate); }
  if (endDate) { where.push('ds.date <= ?'); params.push(endDate); }
  if (base_id) { where.push('ds.base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('ds.product_id = ?'); params.push(product_id); }
  if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(`SELECT ds.manager_id,
    COALESCE(u.login, 'ID ' || ds.manager_id) as manager_name,
    COALESCE(dept.name, 'Без отдела') as department_name,
    COALESCE(u.qualification, 'обычный') as qualification,
    CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END as threshold,
    SUM(ds.total_calls) as total_calls, SUM(ds.valid_conversations) as valid_conversations,
    SUM(ds.unique_leads) as unique_leads, SUM(ds.quality_leads) as quality_leads,
    SUM(ds.transfers) as transfers, SUM(ds.paid_deals) as paid_deals, SUM(ds.amount_sum) as amount_sum
    FROM daily_stats ds
    LEFT JOIN users u ON ds.manager_id = u.bitrix_id
    LEFT JOIN departments dept ON u.department_id = dept.id
    ${w} GROUP BY ds.manager_id
    ORDER BY amount_sum DESC, quality_leads DESC, valid_conversations DESC, total_calls DESC`).all(...params);
}

function computeBases(req: any, q: any) {
  const { startDate, endDate, product_id, okved, source_id, source_name, onlyTm } = q;
  if (isMartReady('dm_daily_kpi') && !okved && !source_name) {
    const where = ['dm.base_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    pushSourceFilter(where, params, 'dm', source_id);
    if (onlyTm === 'true') where.push('dm.is_tm = 1');

    const baseW: string[] = ['1=1'], baseP: any[] = [];
    if (product_id) { baseW.push('b.main_product_id = ?'); baseP.push(Number(product_id)); }

    return db.prepare(`
      WITH Agg AS (
        SELECT dm.base_id,
          SUM(dm.total_leads) as total_leads,
          SUM(dm.import_leads) as import_leads,
          SUM(dm.quality_leads) as quality_leads,
          SUM(dm.transfers) as transfers,
          SUM(dm.paid_deals) as paid_deals,
          SUM(dm.deals_without_lead) as deals_without_lead,
          SUM(dm.cross_deals) as cross_deals,
          ROUND(SUM(dm.amount_sum), 2) as amount_sum,
          ROUND(SUM(dm.main_amount), 2) as main_amount,
          ROUND(SUM(dm.cross_amount), 2) as cross_amount,
          ROUND(SUM(dm.unknown_amount), 2) as unknown_amount
        FROM dm_daily_kpi dm
        WHERE ${where.join(' AND ')}
        GROUP BY dm.base_id
      )
      SELECT b.id as base_id, b.name as base_name,
        COALESCE(p.name, 'Не назначен') as main_product_name,
        COALESCE(a.total_leads, 0) as total_leads,
        COALESCE(a.import_leads, 0) as import_leads,
        COALESCE(a.quality_leads, 0) as quality_leads,
        COALESCE(a.transfers, 0) as transfers,
        COALESCE(a.paid_deals, 0) as paid_deals,
        COALESCE(a.deals_without_lead, 0) as deals_without_lead,
        COALESCE(a.cross_deals, 0) as cross_deals,
        COALESCE(a.amount_sum, 0) as amount_sum,
        COALESCE(a.main_amount, 0) as main_amount,
        COALESCE(a.cross_amount, 0) as cross_amount,
        COALESCE(a.unknown_amount, 0) as unknown_amount
      FROM bases b
      LEFT JOIN Agg a ON a.base_id = b.id
      LEFT JOIN products p ON p.id = b.main_product_id
      WHERE ${baseW.join(' AND ')}
      ORDER BY amount_sum DESC, quality_leads DESC
      LIMIT 200
    `).all(...params, ...baseP);
  }

  const leadOn: string[] = [], leadParams: any[] = [];
  const scL = scopeWhere(req, 'l.manager_id', q);
  if (scL.sql) { leadOn.push(scL.sql); leadParams.push(...scL.params); }
  pushLocalDateRange(leadOn, leadParams, 'l.created_at', startDate, endDate);
  pushSourceFilter(leadOn, leadParams, 'l', source_id, source_name);
  const leadOnSql = leadOn.length ? ' AND ' + leadOn.join(' AND ') : '';
  const IMP = importStatusSql('l.status_id');
  const PAY = paymentStageSql('d');
  const dealOwnerExpr = 'COALESCE(d.tm_manager_id, l.manager_id, d.manager_id)';

  const dw: string[] = [PAY], dp: any[] = [];
  const scD = scopeWhere(req, dealOwnerExpr, q);
  if (scD.sql) { dw.push(scD.sql); dp.push(...scD.params); }
  pushLocalDateRange(dw, dp, 'd.created_at', startDate, endDate);
  if (product_id) { dw.push('b.main_product_id = ?'); dp.push(product_id); }
  if (okved) { dw.push('d.okved = ?'); dp.push(okved); }
  pushSourceFilter(dw, dp, 'd', source_id, source_name);
  if (onlyTm === 'true') dw.push(tmDealSql('d'));

  return db.prepare(`
    WITH LeadStats AS (
      SELECT b.id as base_id, b.name as base_name, b.main_product_id,
        COUNT(l.id) as total_leads,
        SUM(CASE WHEN ${IMP} THEN 1 ELSE 0 END) as import_leads,
        SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) as quality_leads,
        SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END) as transfers
      FROM bases b LEFT JOIN leads l ON b.id = l.base_id${leadOnSql} GROUP BY b.id
    ),
    FilteredDeals AS (
      SELECT b.id as base_id, d.id, d.bitrix_deal_id, d.lead_id, d.amount, d.is_cross_sale
      FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      JOIN bases b ON b.id = COALESCE(d.base_id, l.base_id)
      WHERE ${dw.join(' AND ')}
    ),
    RowStats AS (
      SELECT dp.bitrix_deal_id, COUNT(*) as rows_count, SUM(dp.sum) as rows_sum,
        SUM(CASE WHEN dp.is_cross_sale = 0 THEN dp.sum ELSE 0 END) as main_sum,
        SUM(CASE WHEN dp.is_cross_sale = 1 THEN dp.sum ELSE 0 END) as cross_sum,
        SUM(CASE WHEN dp.is_cross_sale = 0 THEN 1 ELSE 0 END) as main_count,
        SUM(CASE WHEN dp.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_count
      FROM (SELECT DISTINCT bitrix_deal_id FROM FilteredDeals) fd
      JOIN deal_products dp ON dp.bitrix_deal_id = fd.bitrix_deal_id GROUP BY dp.bitrix_deal_id
    ),
    DealStats AS (
      SELECT d.base_id, COUNT(d.id) as paid_deals, SUM(d.amount) as amount_sum,
        SUM(CASE WHEN d.lead_id IS NULL THEN 1 ELSE 0 END) as deals_without_lead,
        SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals,
        SUM(CASE WHEN rs.rows_sum > 0 THEN d.amount * rs.main_sum / rs.rows_sum
                 WHEN rs.rows_count > 0 THEN d.amount * rs.main_count * 1.0 / rs.rows_count ELSE 0 END) as main_amount,
        SUM(CASE WHEN rs.rows_sum > 0 THEN d.amount * rs.cross_sum / rs.rows_sum
                 WHEN rs.rows_count > 0 THEN d.amount * rs.cross_count * 1.0 / rs.rows_count ELSE 0 END) as cross_amount,
        SUM(CASE WHEN rs.rows_count IS NULL THEN d.amount ELSE 0 END) as unknown_amount
      FROM FilteredDeals d LEFT JOIN RowStats rs ON rs.bitrix_deal_id = d.bitrix_deal_id GROUP BY d.base_id
    )
    SELECT ls.base_id, ls.base_name, COALESCE(p.name, 'Не назначен') as main_product_name,
      ls.total_leads, ls.import_leads, ls.quality_leads, ls.transfers,
      COALESCE(ds.paid_deals, 0) as paid_deals,
      COALESCE(ds.deals_without_lead, 0) as deals_without_lead,
      COALESCE(ds.cross_deals, 0) as cross_deals,
      ROUND(COALESCE(ds.amount_sum, 0), 2) as amount_sum,
      ROUND(COALESCE(ds.main_amount, 0), 2) as main_amount,
      ROUND(COALESCE(ds.cross_amount, 0), 2) as cross_amount,
      ROUND(COALESCE(ds.unknown_amount, 0), 2) as unknown_amount
    FROM LeadStats ls LEFT JOIN DealStats ds ON ds.base_id = ls.base_id
    LEFT JOIN products p ON p.id = ls.main_product_id
    ORDER BY amount_sum DESC, quality_leads DESC LIMIT 200`).all(...leadParams, ...dp);
}

function computeRefusals(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, department_id, okved, source_id, source_name } = q;
  if (isMartReady('dm_refusals') && !source_name) {
    const where = ['dm.reason_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    if (product_id) { where.push('dm.product_id = ?'); params.push(Number(product_id)); }
    if (department_id) { where.push('dm.department_id = ?'); params.push(Number(department_id)); }
    if (okved) { where.push('dm.okved = ?'); params.push(String(okved)); }
    pushSourceFilter(where, params, 'dm', source_id);

    return db.prepare(`
      SELECT dm.reason_id as id, dm.reason_name, SUM(dm.refusals_count) as count
      FROM dm_refusals dm
      WHERE ${where.join(' AND ')}
      GROUP BY dm.reason_id
      HAVING count > 0
      ORDER BY count DESC
    `).all(...params);
  }

  const where = ['l.refusal_reason_id IS NOT NULL'], params: any[] = [];
  const sc = scopeWhere(req, 'l.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
  if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('b.main_product_id = ?'); params.push(product_id); }
  if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
  if (okved) { where.push('c.okved = ?'); params.push(okved); }
  pushSourceFilter(where, params, 'l', source_id, source_name);
  return db.prepare(`SELECT r.id, r.name as reason_name, COUNT(l.id) as count
    FROM leads l JOIN refusal_reasons r ON l.refusal_reason_id = r.id
    LEFT JOIN bases b ON l.base_id = b.id
    LEFT JOIN users u ON l.manager_id = u.bitrix_id
    LEFT JOIN companies c ON c.inn = l.inn
    WHERE ${where.join(' AND ')} GROUP BY r.id ORDER BY count DESC`).all(...params);
}

function computeSilentRefusals(req: any, q: any) {
  const { startDate, endDate, department_id, base_id, source_id, source_name } = q;
  if (isMartReady('dm_refusals') && !source_name) {
    const where = ['dm.silent_count > 0', 'dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (department_id) { where.push('dm.department_id = ?'); params.push(Number(department_id)); }
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    pushSourceFilter(where, params, 'dm', source_id);

    return db.prepare(`
      SELECT dm.manager_id, COALESCE(u.login, 'ID ' || dm.manager_id) as manager_name,
        SUM(dm.silent_count) as silent_count
      FROM dm_refusals dm
      LEFT JOIN users u ON dm.manager_id = u.bitrix_id
      WHERE ${where.join(' AND ')}
      GROUP BY dm.manager_id
      ORDER BY silent_count DESC LIMIT 5
    `).all(...params);
  }

  const where = ["l.refusal_reason_id IS NULL AND l.status_semantic = 'F'"], params: any[] = [];
  const sc = scopeWhere(req, 'l.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
  if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
  if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
  pushSourceFilter(where, params, 'l', source_id, source_name);
  return db.prepare(`SELECT l.manager_id, COALESCE(u.login, 'ID ' || l.manager_id) as manager_name,
    COUNT(l.id) as silent_count FROM leads l LEFT JOIN users u ON l.manager_id = u.bitrix_id
    WHERE ${where.join(' AND ')} GROUP BY l.manager_id ORDER BY silent_count DESC LIMIT 5`).all(...params);
}

function computeProductsAndCalls(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, okved, source_id, source_name } = q;

  // Быстрый путь из витрин dm_daily_kpi + dm_calls_coverage
  if (isMartReady('dm_daily_kpi') && isMartReady('dm_calls_coverage') && !okved && !source_name) {
    const lw = ['dm.quality_leads > 0'], lp: any[] = [];
    const scL = scopeWhere(req, 'dm.manager_id', q);
    if (scL.sql) { lw.push(scL.sql); lp.push(...scL.params); }
    pushMartDateRange(lw, lp, 'dm.date', startDate, endDate);
    if (base_id) { lw.push('dm.base_id = ?'); lp.push(Number(base_id)); }
    if (product_id) { lw.push('b.main_product_id = ?'); lp.push(Number(product_id)); }
    pushSourceFilter(lw, lp, 'dm', source_id);

    const leadsByProduct = db.prepare(`
      SELECT COALESCE(p.name, 'Без продукта') as product_name,
        SUM(dm.quality_leads) as quality_leads
      FROM dm_daily_kpi dm
      LEFT JOIN bases b ON dm.base_id = b.id
      LEFT JOIN products p ON b.main_product_id = p.id
      WHERE ${lw.join(' AND ')}
      GROUP BY p.id
      HAVING quality_leads > 0
      ORDER BY quality_leads DESC
    `).all(...lp);

    const cw: string[] = ['1=1'], cp: any[] = [];
    const scC = scopeWhere(req, 'cc.manager_id', q);
    if (scC.sql) { cw.push(scC.sql); cp.push(...scC.params); }
    pushMartDateRange(cw, cp, 'cc.date', startDate, endDate);
    if (base_id) { cw.push('cc.base_id = ?'); cp.push(Number(base_id)); }
    pushSourceFilter(cw, cp, 'cc', source_id);

    const rawCalls = db.prepare(`
      SELECT COALESCE(SUM(cc.total_calls), 0) as total_calls,
        COALESCE(SUM(cc.outgoing_calls), 0) as outgoing_calls,
        COALESCE(SUM(cc.assigned_calls), 0) as assigned_calls
      FROM dm_calls_coverage cc
      WHERE ${cw.join(' AND ')}
    `).get(...cp) as any;

    const totalCalls = rawCalls?.total_calls || 0;
    const assignedCalls = rawCalls?.assigned_calls || 0;
    return {
      leadsByProduct,
      callsStats: {
        total_calls: totalCalls,
        outgoing_calls: rawCalls?.outgoing_calls || 0,
        assigned_calls: assignedCalls,
        unassigned_calls: Math.max(0, totalCalls - assignedCalls)
      }
    };
  }

  // Фоллбек при фильтре по ОКВЭД или пока витрина прогревается
  const where = ['l.is_quality = 1'], params: any[] = [];
  const scL = scopeWhere(req, 'l.manager_id', q);
  if (scL.sql) { where.push(scL.sql); params.push(...scL.params); }
  pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
  if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('b.main_product_id = ?'); params.push(product_id); }
  if (okved) { where.push('c.okved = ?'); params.push(okved); }
  pushSourceFilter(where, params, 'l', source_id, source_name);

  const leadsByProduct = db.prepare(`SELECT COALESCE(p.name, 'Без продукта') as product_name,
    COUNT(l.id) as quality_leads FROM leads l
    LEFT JOIN bases b ON l.base_id = b.id
    LEFT JOIN products p ON b.main_product_id = p.id
    LEFT JOIN companies c ON c.inn = l.inn
    WHERE ${where.join(' AND ')} GROUP BY p.id ORDER BY quality_leads DESC`).all(...params);

  const cw: string[] = [], cp: any[] = [];
  const scC = scopeWhere(req, 'c.manager_id', q);
  if (scC.sql) { cw.push(scC.sql); cp.push(...scC.params); }
  pushLocalDateRange(cw, cp, 'c.started_at', startDate, endDate);
  if (base_id) { cw.push('COALESCE(c.base_id, l.base_id, d.base_id, 0) = ?'); cp.push(base_id); }
  const cLeadSrcW: string[] = [], cLeadSrcP: any[] = [];
  const cDealSrcW: string[] = [], cDealSrcP: any[] = [];
  pushSourceFilter(cLeadSrcW, cLeadSrcP, 'l', source_id, source_name);
  pushSourceFilter(cDealSrcW, cDealSrcP, 'd', source_id, source_name);
  if (cLeadSrcW.length) {
    cw.push(`((${cLeadSrcW.join(' AND ')}) OR (${cDealSrcW.join(' AND ')}))`);
    cp.push(...cLeadSrcP, ...cDealSrcP);
  }
  const cWhere = cw.length ? 'WHERE ' + cw.join(' AND ') : '';

  const rawCalls = db.prepare(`SELECT COUNT(c.id) as total_calls,
    SUM(CASE WHEN c.direction = 'outgoing' THEN 1 ELSE 0 END) as outgoing_calls,
    SUM(CASE WHEN c.base_id IS NOT NULL OR l.bitrix_lead_id IS NOT NULL OR d.bitrix_deal_id IS NOT NULL THEN 1 ELSE 0 END) as assigned_calls
    FROM calls c
    LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
    LEFT JOIN deals d ON d.bitrix_deal_id = c.primary_deal_id
    ${cWhere}`).get(...cp) as any;

  const totalCalls = rawCalls?.total_calls || 0;
  const assignedCalls = rawCalls?.assigned_calls || 0;
  return {
    leadsByProduct,
    callsStats: {
      total_calls: totalCalls,
      outgoing_calls: rawCalls?.outgoing_calls || 0,
      assigned_calls: assignedCalls,
      unassigned_calls: Math.max(0, totalCalls - assignedCalls)
    }
  };
}

function computeProducts(req: any, q: any) {
  const {
    startDate, endDate, base_id, okved, cross_only,
    source_id, onlyTm, department_id, category_id, product_group
  } = q;

  if (!isMartReady('dm_products_mart')) {
    return { salesByGroup: [], salesByProduct: [], leadsByGroup: [], groupsList: [] };
  }

  const mw: string[] = ['1=1'], mp: any[] = [];
  const sc = scopeWhere(req, 'dm.manager_id', q);
  if (sc.sql) { mw.push(sc.sql); mp.push(...sc.params); }
  pushMartDateRange(mw, mp, 'dm.date', startDate, endDate);
  if (base_id) { mw.push('dm.base_id = ?'); mp.push(Number(base_id)); }
  if (department_id) { mw.push('dm.department_id = ?'); mp.push(Number(department_id)); }
  if (category_id !== undefined && category_id !== '') { mw.push('dm.category_id = ?'); mp.push(Number(category_id)); }
  if (okved) { mw.push('dm.okved = ?'); mp.push(String(okved)); }
  if (cross_only === 'true') mw.push('dm.is_cross_sale = 1');
  pushSourceFilter(mw, mp, 'dm', source_id);
  if (onlyTm === 'true') mw.push('dm.is_tm = 1');

  const baseFilterSql = mw.join(' AND ');
  const groupsList = (db.prepare(`
    SELECT DISTINCT dm.product_group FROM dm_products_mart dm
    WHERE dm.level = 'group' AND ${baseFilterSql}
    ORDER BY dm.product_group ASC
  `).all(...mp) as any[]).map(r => r.product_group);

  const grpW = [...mw], grpP = [...mp];
  if (product_group) { grpW.push('dm.product_group = ?'); grpP.push(String(product_group)); }
  const grpFilterSql = grpW.join(' AND ');

  const groupRows = db.prepare(`
    SELECT dm.product_group,
      SUM(dm.deals_count) as deals_count,
      ROUND(SUM(dm.quantity), 2) as quantity,
      ROUND(SUM(dm.rows_amount), 2) as rows_amount,
      ROUND(SUM(dm.won_amount), 2) as won_amount,
      ROUND(SUM(dm.cross_amount), 2) as cross_amount,
      SUM(dm.cross_rows) as cross_rows
    FROM dm_products_mart dm
    WHERE dm.level = 'group' AND ${grpFilterSql}
    GROUP BY dm.product_group
    ORDER BY rows_amount DESC
  `).all(...grpP) as any[];

  const tariffRows = db.prepare(`
    SELECT dm.product_group, dm.product_name,
      SUM(dm.deals_count) as deals_count,
      ROUND(SUM(dm.quantity), 2) as quantity,
      ROUND(SUM(dm.rows_amount), 2) as rows_amount,
      ROUND(SUM(dm.won_amount), 2) as won_amount,
      ROUND(SUM(dm.cross_amount), 2) as cross_amount,
      SUM(dm.cross_rows) as cross_rows
    FROM dm_products_mart dm
    WHERE dm.level = 'tariff' AND ${grpFilterSql}
    GROUP BY dm.product_group, dm.product_name
    ORDER BY rows_amount DESC
  `).all(...grpP) as any[];

  const tariffsByGroup = new Map<string, any[]>();
  for (const t of tariffRows) {
    if (!tariffsByGroup.has(t.product_group)) tariffsByGroup.set(t.product_group, []);
    tariffsByGroup.get(t.product_group)!.push(t);
  }

  const leadGroupMap = new Map<string, { name: string; leads_count: number; quality_leads: number; tariffs: any[] }>();
  if (isMartReady('dm_lead_products_mart')) {
    const lw: string[] = ['1=1'], lp: any[] = [];
    const scL = scopeWhere(req, 'dm.manager_id', q);
    if (scL.sql) { lw.push(scL.sql); lp.push(...scL.params); }
    pushMartDateRange(lw, lp, 'dm.date', startDate, endDate);
    if (base_id) { lw.push('dm.base_id = ?'); lp.push(Number(base_id)); }
    pushSourceFilter(lw, lp, 'dm', source_id);
    if (product_group) { lw.push('dm.product_group = ?'); lp.push(String(product_group)); }

    const lRows = db.prepare(`
      SELECT dm.product_group, dm.tariff_name,
        SUM(dm.leads_count) as leads_count,
        SUM(dm.quality_leads) as quality_leads
      FROM dm_lead_products_mart dm
      WHERE ${lw.join(' AND ')}
      GROUP BY dm.product_group, dm.tariff_name
      ORDER BY quality_leads DESC, leads_count DESC
    `).all(...lp) as any[];

    for (const lr of lRows) {
      const k = normName(lr.product_group);
      let g = leadGroupMap.get(k);
      if (!g) { g = { name: lr.product_group, leads_count: 0, quality_leads: 0, tariffs: [] }; leadGroupMap.set(k, g); }
      g.leads_count += lr.leads_count || 0;
      g.quality_leads += lr.quality_leads || 0;
      g.tariffs.push({ tariff_name: lr.tariff_name, leads_count: lr.leads_count, quality_leads: lr.quality_leads });
    }
  }

  const salesByGroup = groupRows.map(g => {
    const tariffs = tariffsByGroup.get(g.product_group) || [];
    const lm = leadGroupMap.get(normName(g.product_group));
    return {
      ...g,
      tariffs_count: tariffs.length,
      leads_count: lm?.leads_count || 0,
      quality_leads: lm?.quality_leads || 0,
      tariffs
    };
  });

  const salesByProduct = tariffRows.slice(0, 120);
  const leadsByGroup = Array.from(leadGroupMap.values())
    .map(v => ({ product_group: v.name, leads_count: v.leads_count, quality_leads: v.quality_leads, tariffs: v.tariffs }))
    .sort((a, b) => (b.quality_leads - a.quality_leads) || (b.leads_count - a.leads_count))
    .slice(0, 60);

  return { salesByGroup, salesByProduct, leadsByGroup, groupsList };
}

function computeOkved(req: any, q: any) {
  const { startDate, endDate, base_id, department_id, product_id, product_group, onlyTm, source_id, source_name } = q;

  if (!product_id && !product_group && !source_name && isMartReady('dm_deals_funnel')) {
    const mw: string[] = ['1=1'], mp: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { mw.push(sc.sql); mp.push(...sc.params); }
    pushMartDateRange(mw, mp, 'dm.date', startDate, endDate);
    if (base_id) { mw.push('dm.base_id = ?'); mp.push(Number(base_id)); }
    if (department_id) { mw.push('dm.department_id = ?'); mp.push(Number(department_id)); }
    pushSourceFilter(mw, mp, 'dm', source_id);
    if (onlyTm === 'true') mw.push('dm.is_tm = 1');

    return db.prepare(`
      SELECT
        CASE WHEN dm.okved = '' THEN 'Не указан' ELSE dm.okved END as okved_code,
        ok.name as okved_name,
        ok.section,
        SUM(dm.total_deals) as deals_count,
        SUM(dm.leads_transferred) as leads_transferred,
        SUM(dm.won_deals) as won_deals,
        SUM(dm.lost_deals) as lost_deals,
        ROUND(SUM(dm.won_amount), 2) as won_amount,
        CASE WHEN SUM(dm.cnt_won_check) > 0 THEN ROUND(SUM(dm.sum_won_check) / SUM(dm.cnt_won_check), 0) ELSE NULL END as avg_check,
        CASE WHEN SUM(dm.cnt_days_to_pay) > 0 THEN ROUND(SUM(dm.sum_days_to_pay) / SUM(dm.cnt_days_to_pay), 1) ELSE NULL END as avg_days_to_pay
      FROM dm_deals_funnel dm
      LEFT JOIN okved ok ON ok.code = dm.okved
      WHERE ${mw.join(' AND ')}
      GROUP BY dm.okved
      ORDER BY won_amount DESC, deals_count DESC LIMIT 100
    `).all(...mp);
  }

  const where = ['1=1'], params: any[] = [];
  const sc = scopeWhere(req, 'd.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  pushLocalDateRange(where, params, 'd.created_at', startDate, endDate);
  if (base_id) { where.push('COALESCE(d.base_id, l.base_id) = ?'); params.push(base_id); }
  if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
  if (product_id) { const f = actualProductFilter(product_id); where.push(f.sql); params.push(...f.params); }
  if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
  pushSourceFilter(where, params, 'd', source_id, source_name);
  if (onlyTm === 'true') where.push(tmDealSql('d'));

  return db.prepare(`SELECT COALESCE(NULLIF(d.okved, ''), c.okved, 'Не указан') as okved_code,
    COALESCE(ok.name, c.okved_name) as okved_name, ok.section,
    COUNT(d.id) as deals_count, COUNT(DISTINCT d.lead_id) as leads_transferred,
    SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
    SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
    ROUND(SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END), 2) as won_amount,
    ROUND(AVG(CASE WHEN d.stage_semantic = 'S' AND d.amount > 0 THEN d.amount END), 0) as avg_check,
    ROUND(AVG(CASE WHEN d.stage_semantic = 'S' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
      THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) END), 1) as avg_days_to_pay
    FROM deals d
    LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    LEFT JOIN users u ON d.manager_id = u.bitrix_id
    LEFT JOIN companies c ON c.inn = d.inn
    LEFT JOIN okved ok ON ok.code = COALESCE(NULLIF(d.okved, ''), c.okved)
    WHERE ${where.join(' AND ')}
    GROUP BY COALESCE(NULLIF(d.okved, ''), c.okved, 'Не указан')
    ORDER BY won_amount DESC, deals_count DESC LIMIT 100`).all(...params);
}

function computeDataIssues() {
  const cached = getCachedDataIssues();
  if (cached) return cached;

  const IMP = importStatusSql('status_id');
  const details: any = {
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
  return { total: Object.values(details).reduce((s: number, a: any) => s + a.length, 0), details };
}

db.exec(`
  CREATE TABLE IF NOT EXISTS mapping_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    role TEXT NOT NULL, entity TEXT NOT NULL, source_kind TEXT NOT NULL,
    source_code TEXT NOT NULL, source_title TEXT NOT NULL DEFAULT '',
    match_value TEXT NOT NULL DEFAULT '',
    confidence REAL NOT NULL DEFAULT 0.5, reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    decided_at DATETIME, decided_by INTEGER,
    UNIQUE(role, source_code, match_value)
  );
  CREATE TABLE IF NOT EXISTS base_product_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    base_id INTEGER NOT NULL, base_name TEXT NOT NULL DEFAULT '',
    product_id INTEGER NOT NULL, product_name TEXT NOT NULL DEFAULT '',
    amount REAL NOT NULL DEFAULT 0, share REAL NOT NULL DEFAULT 0,
    deals_count INTEGER NOT NULL DEFAULT 0,
    confidence REAL NOT NULL DEFAULT 0.5, reason TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    decided_at DATETIME, decided_by INTEGER,
    UNIQUE(base_id, product_id)
  );
`);

const STATUS_PATTERNS = [
  { role: 'lead_import', re: /импорт|поступил|не обработан|необработан|входящ|import|incoming/i, strong: /^(импорт|поступило|не обработан|new)/i, why: 'название похоже на поступление базы' },
  { role: 'lead_quality', re: /качеств|квал|лпр|демо|коммерческ|qualif|target/i, strong: /качественн/i, why: 'название содержит признак качественного лида' },
  { role: 'lead_transfer', re: /передан|передач|в продажу|корп|подключен|transfer|handover/i, strong: /^передан/i, why: 'название похоже на событие передачи' },
  { role: 'lead_return', re: /возврат|догрев|повторн|реанимац|return|rework/i, strong: /возврат|догрев/i, why: 'название похоже на возврат в работу' }
];
const FIELD_PATTERNS = [
  { role: 'lead_refusal_field', entity: 'lead', re: /отказ|причин|почему/i, strong: /причина отказа/i, why: 'поле похоже на причину отказа' },
  { role: 'lead_product_field', entity: 'lead', re: /продукт|наименование товаров/i, strong: /^продукт/i, why: 'поле похоже на продукт лида' },
  { role: 'deal_product_field', entity: 'deal', re: /продукт|наименование товаров/i, strong: /^продукт/i, why: 'поле похоже на продукт сделки' },
  { role: 'deal_tm_mark', entity: 'deal', re: /\bтм\b|телемаркетинг/i, strong: /метка тм|признак тм/i, why: 'поле похоже на метку телемаркетинга' }
];

function refreshSuggestions(): { mappings: number; bases: number } {
  const insMap = db.prepare(`INSERT INTO mapping_suggestions
    (role, entity, source_kind, source_code, source_title, confidence, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(role, source_code, match_value) DO NOTHING`);
  const taken = new Set((db.prepare('SELECT role, source_code FROM mappings').all() as any[]).map(r => `${r.role}|${r.source_code}`));
  const decided = new Set((db.prepare("SELECT role, source_code FROM mapping_suggestions WHERE status <> 'pending'").all() as any[]).map(r => `${r.role}|${r.source_code}`));
  const free = (role: string, code: string) => !taken.has(`${role}|${code}`) && !decided.has(`${role}|${code}`);

  let m = 0;
  db.transaction(() => {
    for (const s of db.prepare('SELECT id, name, semantic FROM b24_lead_statuses').all() as any[]) {
      const name = String(s.name || s.id || '');
      for (const p of STATUS_PATTERNS) {
        if (!p.re.test(name) || !free(p.role, String(s.id))) continue;
        insMap.run(p.role, 'lead', 'status', String(s.id), name,
          p.strong.test(name) ? 0.9 : 0.65, `${p.why}; semantic=${s.semantic ?? '—'}`);
        m++;
      }
    }
    for (const s of db.prepare('SELECT id, name, semantic, category_id FROM b24_deal_stages').all() as any[]) {
      const name = String(s.name || s.id || '');
      if (!/оплат|оплачен|платёж|платеж|payment|paid/i.test(name) || !free('deal_payment_stage', String(s.id))) continue;
      insMap.run('deal_payment_stage', 'deal', 'stage', String(s.id), name,
        /оплачен|paid/i.test(name) ? 0.9 : 0.6,
        `стадия похожа на факт оплаты; воронка ${s.category_id}, semantic=${s.semantic ?? '—'}`);
      m++;
    }
    for (const s of db.prepare('SELECT id, name FROM b24_sources').all() as any[]) {
      const name = String(s.name || s.id || '');
      if (!/холод.*тм|ивент.*тм|телемаркетинг|\bтм\b/i.test(name) || !free('tm_source', String(s.id))) continue;
      insMap.run('tm_source', 'deal', 'source', String(s.id), name,
        /холод.*тм|ивент.*тм/i.test(name) ? 0.95 : 0.7,
        'источник телемаркетинга (учитывается для лидов и сделок)');
      m++;
    }
    for (const p of FIELD_PATTERNS) {
      for (const f of db.prepare('SELECT code, title FROM b24_fields WHERE entity = ?').all(p.entity) as any[]) {
        const title = String(f.title || f.code || '');
        if (!p.re.test(title) || !free(p.role, String(f.code))) continue;
        insMap.run(p.role, p.entity, 'field', String(f.code), title, p.strong.test(title) ? 0.9 : 0.65, p.why);
        m++;
      }
    }
  })();

  let b = 0;
  const rows = db.prepare(`
    SELECT b.id AS base_id, b.name AS base_name, dp.product_name, dp.bitrix_product_id,
      SUM(dp.sum) AS amount, COUNT(DISTINCT d.bitrix_deal_id) AS deals_count
    FROM bases b
    JOIN deals d ON d.base_id = b.id
    JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id
    WHERE b.main_product_id IS NULL
    GROUP BY b.id, dp.product_name, dp.bitrix_product_id
    ORDER BY b.id, amount DESC`).all() as any[];
  const products = db.prepare('SELECT id, name, bitrix_id FROM products').all() as any[];
  const byBitrix = new Map<number, any>(), byName = new Map<string, any>();
  for (const p of products) {
    if (p.bitrix_id != null && !byBitrix.has(Number(p.bitrix_id))) byBitrix.set(Number(p.bitrix_id), p);
    const nn = normName(p.name);
    if (nn && !byName.has(nn)) byName.set(nn, p);
  }
  const decidedBases = new Set((db.prepare("SELECT base_id FROM base_product_suggestions WHERE status <> 'pending'").all() as any[]).map(r => r.base_id));
  const totals = new Map<number, number>();
  for (const r of rows) totals.set(r.base_id, (totals.get(r.base_id) || 0) + (Number(r.amount) || 0));
  const insBase = db.prepare(`INSERT INTO base_product_suggestions
    (base_id, base_name, product_id, product_name, amount, share, deals_count, confidence, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(base_id, product_id) DO NOTHING`);
  const seen = new Set<number>();
  db.transaction(() => {
    for (const r of rows) {
      if (seen.has(r.base_id) || decidedBases.has(r.base_id)) continue;
      const matched = (r.bitrix_product_id != null ? byBitrix.get(Number(r.bitrix_product_id)) : null) || byName.get(normName(r.product_name));
      if (!matched) continue;
      const total = totals.get(r.base_id) || 0;
      const share = total > 0 ? (Number(r.amount) || 0) / total : 0;
      if (share < 0.4) continue;
      insBase.run(r.base_id, r.base_name, matched.id, matched.name, Number(r.amount) || 0, share, r.deals_count,
        Math.min(0.95, 0.5 + share / 2),
        `доминирует по сумме товаров: ${Math.round(share * 100)}% от ${Math.round(total)} ₽`);
      seen.add(r.base_id); b++;
    }
  })();
  return { mappings: m, bases: b };
}

export function registerAnalyticsRoutes(app: Express): void {
  registerDatamartRoutes(app);
  startDatamartScheduler();

  app.get('/api/sources', (req: any, res: any) => {
    try { res.json(withCache(req, () => getSourcesList())); }
    catch { res.status(500).json({ error: 'Ошибка загрузки источников' }); }
  });

  // ---------- Пакетный эндпоинт главного дашборда (1 HTTP-запрос вместо 14) ----------
  app.get('/api/analytics/director-bundle', (req: any, res: any) => {
    const t0 = Date.now();
    try {
      const payload = withCache(req, () => {
        const curQ = { ...req.query };
        const okvedQ = { ...curQ, okved: '' };
        const hasPrev = Boolean(req.query.prevStartDate || req.query.prevEndDate);
        const prevQ = {
          ...curQ,
          startDate: req.query.prevStartDate || '',
          endDate: req.query.prevEndDate || ''
        };

        return {
          managers: computeManagers(req, curQ),
          bases: computeBases(req, curQ),
          dailyStats: computeDashboard(req, curQ),
          refusals: computeRefusals(req, curQ),
          silentManagers: computeSilentRefusals(req, curQ),
          productsAndCalls: computeProductsAndCalls(req, curQ),
          products: computeProducts(req, curQ),
          okved: computeOkved(req, okvedQ),
          prev: hasPrev ? {
            managers: computeManagers(req, prevQ),
            bases: computeBases(req, prevQ),
            refusals: computeRefusals(req, prevQ),
            dailyStats: computeDashboard(req, prevQ)
          } : null,
          dataIssues: computeDataIssues()
        };
      });

      res.json({
        ...payload,
        datamart: getDatamartStatus(),
        server_ms: Date.now() - t0
      });
    } catch (e: any) {
      console.error('Ошибка director-bundle:', e);
      res.status(500).json({ error: 'Ошибка загрузки сводки дашборда' });
    }
  });

  app.get('/api/dashboard', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeDashboard(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка дашборда' }); }
  });

  app.get('/api/stats/calls', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        if (isMartReady('dm_daily_kpi')) {
          const where = ['dm.manager_id > 0'], params: any[] = [];
          const sc = scopeWhere(req, 'dm.manager_id');
          if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
          return db.prepare(`
            SELECT dm.manager_id, SUM(dm.total_calls) as total_outbound, SUM(dm.valid_conversations) as valid_conversations
            FROM dm_daily_kpi dm WHERE ${where.join(' AND ')} GROUP BY dm.manager_id
          `).all(...params);
        }
        const where = ["c.direction = 'outgoing'"], params: any[] = [];
        const sc = scopeWhere(req, 'c.manager_id');
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        return db.prepare(`SELECT c.manager_id, COUNT(*) as total_outbound,
          SUM(CASE WHEN c.duration_seconds >= (
            CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
                 THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
          ) THEN 1 ELSE 0 END) as valid_conversations
          FROM calls c LEFT JOIN users u ON c.manager_id = u.bitrix_id
          WHERE ${where.join(' AND ')} GROUP BY c.manager_id`).all(...params);
      });
      res.json(data);
    } catch { res.status(500).json({ error: 'Внутренняя ошибка сервера' }); }
  });

  app.get('/api/analytics/managers', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeManagers(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка получения рейтинга' }); }
  });

  app.get('/api/analytics/bases', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeBases(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка получения аналитики баз' }); }
  });

  // ---------- Команды и воронка подключений (полностью на витринах dm_*) ----------
  app.get('/api/analytics/teams-funnel', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const {
          startDate, endDate, category_id, department_id, onlyTm,
          okved, product_id, product_group, cross_only, source_id, source_name, base_id
        } = req.query;

        const categories = db.prepare(`SELECT DISTINCT category_id as id,
          COALESCE(category_name, 'Воронка #' || category_id) as name
          FROM deals WHERE category_id IS NOT NULL ORDER BY category_id ASC`).all();
        const sources = getSourcesList();

        const useMart = !product_id && !product_group && !source_name
          && isMartReady('dm_deals_funnel') && isMartReady('dm_loss_stages');

        let summary: any, byDepartment: any[], lossStages: any[], managersRating: any[], companiesRating: any[] = [];

        if (useMart) {
          const mw: string[] = ['1=1'], mp: any[] = [];
          const sc = scopeWhere(req, 'dm.manager_id');
          if (sc.sql) { mw.push(sc.sql); mp.push(...sc.params); }
          pushMartDateRange(mw, mp, 'dm.date', startDate, endDate);
          if (category_id !== undefined && category_id !== '') { mw.push('dm.category_id = ?'); mp.push(Number(category_id)); }
          if (department_id) { mw.push('dm.department_id = ?'); mp.push(Number(department_id)); }
          if (base_id) { mw.push('dm.base_id = ?'); mp.push(Number(base_id)); }
          if (okved) { mw.push('dm.okved = ?'); mp.push(String(okved)); }
          if (cross_only === 'true') mw.push('dm.is_cross_sale = 1');
          pushSourceFilter(mw, mp, 'dm', source_id);
          if (onlyTm === 'true') mw.push('dm.is_tm = 1');
          const w = 'WHERE ' + mw.join(' AND ');

          summary = db.prepare(`
            SELECT
              COALESCE(SUM(dm.total_deals), 0) as total_deals,
              COALESCE(SUM(dm.in_work), 0) as in_work,
              COALESCE(SUM(dm.won_deals), 0) as won_deals,
              COALESCE(SUM(dm.lost_deals), 0) as lost_deals,
              ROUND(COALESCE(SUM(dm.won_amount), 0), 2) as won_amount,
              COALESCE(SUM(dm.cross_deals), 0) as cross_deals,
              ROUND(COALESCE(SUM(dm.cross_amount), 0), 2) as cross_amount,
              COALESCE(SUM(dm.deals_without_lead), 0) as deals_without_lead,
              COALESCE(SUM(dm.no_okved), 0) as no_okved,
              CASE WHEN SUM(dm.cnt_days_to_pay) > 0 THEN ROUND(SUM(dm.sum_days_to_pay) / SUM(dm.cnt_days_to_pay), 1) ELSE NULL END as avg_days_to_pay,
              CASE WHEN SUM(dm.cnt_days_to_loss) > 0 THEN ROUND(SUM(dm.sum_days_to_loss) / SUM(dm.cnt_days_to_loss), 1) ELSE NULL END as avg_days_to_loss
            FROM dm_deals_funnel dm ${w}
          `).get(...mp);

          byDepartment = db.prepare(`
            SELECT dm.department_id,
              COALESCE(dept.name, 'Без отдела') as department_name,
              SUM(dm.total_deals) as total_deals,
              SUM(dm.in_work) as in_work,
              SUM(dm.won_deals) as won_deals,
              SUM(dm.lost_deals) as lost_deals,
              ROUND(SUM(dm.won_amount), 2) as won_amount,
              SUM(dm.cross_deals) as cross_deals,
              ROUND(SUM(dm.cross_amount), 2) as cross_amount
            FROM dm_deals_funnel dm
            LEFT JOIN departments dept ON dm.department_id = dept.id
            ${w}
            GROUP BY dm.department_id
            ORDER BY won_amount DESC, total_deals DESC
          `).all(...mp);

          lossStages = db.prepare(`
            SELECT dm.stage_name, dm.category_name,
              SUM(dm.deals_count) as count,
              ROUND(SUM(dm.lost_amount), 2) as lost_amount
            FROM dm_loss_stages dm
            ${w}
            GROUP BY dm.stage_id, dm.category_id
            ORDER BY count DESC LIMIT 15
          `).all(...mp);

          managersRating = db.prepare(`
            SELECT dm.manager_id,
              COALESCE(u.login, 'ID ' || dm.manager_id) as manager_name,
              COALESCE(dept.name, 'Без отдела') as department_name,
              SUM(dm.total_deals) as total_deals,
              SUM(dm.in_work) as in_work,
              SUM(dm.won_deals) as won_deals,
              SUM(dm.lost_deals) as lost_deals,
              ROUND(SUM(dm.won_amount), 2) as won_amount,
              SUM(dm.cross_deals) as cross_deals,
              ROUND(SUM(dm.cross_amount), 2) as cross_amount,
              CASE WHEN SUM(dm.cnt_days_to_pay) > 0 THEN ROUND(SUM(dm.sum_days_to_pay) / SUM(dm.cnt_days_to_pay), 1) ELSE NULL END as avg_days_to_pay
            FROM dm_deals_funnel dm
            LEFT JOIN users u ON dm.manager_id = u.bitrix_id
            LEFT JOIN departments dept ON dm.department_id = dept.id
            ${w} AND dm.manager_id > 0
            GROUP BY dm.manager_id
            ORDER BY won_amount DESC, won_deals DESC, total_deals DESC LIMIT 30
          `).all(...mp);

          if (isMartReady('dm_company_deals_fact') && isMartReady('dm_company_profile')) {
            companiesRating = db.prepare(`
              WITH TopComp AS (
                SELECT dm.company_key,
                  SUM(dm.deals_count) as deals_count,
                  SUM(dm.won_deals) as won_deals,
                  ROUND(SUM(dm.won_amount), 2) as won_amount,
                  SUM(dm.cross_deals) as cross_deals
                FROM dm_company_deals_fact dm
                ${w}
                GROUP BY dm.company_key
                ORDER BY won_amount DESC, deals_count DESC
                LIMIT 25
              )
              SELECT t.company_key, p.company_name, p.inn, p.okved, p.okved_name,
                p.region, p.company_status, p.lpr_name, p.timezone, p.products_list,
                t.deals_count, t.won_deals, t.won_amount, t.cross_deals
              FROM TopComp t
              LEFT JOIN dm_company_profile p ON p.company_key = t.company_key
              ORDER BY t.won_amount DESC, t.deals_count DESC
            `).all(...mp);
            return { categories, sources, summary, byDepartment, lossStages, managersRating, companiesRating };
          }
        }

        // Фоллбек при фильтре по конкретному product_id / product_group
        const where: string[] = ['1=1'], params: any[] = [];
        const sc = scopeWhere(req, 'd.manager_id');
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        pushLocalDateRange(where, params, 'd.created_at', startDate, endDate);
        if (category_id !== undefined && category_id !== '') { where.push('d.category_id = ?'); params.push(Number(category_id)); }
        if (department_id) { where.push('u.department_id = ?'); params.push(Number(department_id)); }
        if (base_id) { where.push('COALESCE(d.base_id, l.base_id) = ?'); params.push(Number(base_id)); }
        if (okved) { where.push('d.okved = ?'); params.push(okved); }
        if (cross_only === 'true') where.push('d.is_cross_sale = 1');
        if (product_id) { const f = actualProductFilter(product_id); where.push(f.sql); params.push(...f.params); }
        if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
        pushSourceFilter(where, params, 'd', source_id, source_name);
        if (onlyTm === 'true') where.push(tmDealSql('d'));
        const w = 'WHERE ' + where.join(' AND ');
        const leadJoin = base_id ? 'LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id' : '';

        if (!useMart) {
          summary = db.prepare(`SELECT COUNT(d.id) as total_deals,
            SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END) as in_work,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
            SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) as won_amount,
            SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' AND d.is_cross_sale = 1 THEN d.amount ELSE 0 END) as cross_amount,
            SUM(CASE WHEN d.lead_id IS NULL THEN 1 ELSE 0 END) as deals_without_lead,
            SUM(CASE WHEN d.okved IS NULL OR d.okved = '' THEN 1 ELSE 0 END) as no_okved,
            ROUND(AVG(CASE WHEN d.stage_semantic = 'S' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
              THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) END), 1) as avg_days_to_pay,
            ROUND(AVG(CASE WHEN d.stage_semantic = 'F' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
              THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) END), 1) as avg_days_to_loss
            FROM deals d ${leadJoin} LEFT JOIN users u ON d.manager_id = u.bitrix_id ${w}`).get(...params);

          byDepartment = db.prepare(`SELECT COALESCE(dept.id, 0) as department_id,
            COALESCE(dept.name, 'Без отдела') as department_name, COUNT(d.id) as total_deals,
            SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END) as in_work,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
            SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) as won_amount,
            SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' AND d.is_cross_sale = 1 THEN d.amount ELSE 0 END) as cross_amount
            FROM deals d ${leadJoin} LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN departments dept ON u.department_id = dept.id
            ${w} GROUP BY COALESCE(dept.id, 0) ORDER BY won_amount DESC, total_deals DESC`).all(...params);

          lossStages = db.prepare(`SELECT COALESCE(d.stage_name, d.stage_id, 'Не указана') as stage_name,
            COALESCE(d.category_name, 'Общая воронка') as category_name, COUNT(d.id) as count, SUM(d.amount) as lost_amount
            FROM deals d ${leadJoin} LEFT JOIN users u ON d.manager_id = u.bitrix_id
            ${w} AND d.stage_semantic = 'F' GROUP BY d.stage_id, d.category_id ORDER BY count DESC LIMIT 15`).all(...params);

          managersRating = db.prepare(`SELECT d.manager_id,
            COALESCE(u.login, 'ID ' || d.manager_id) as manager_name,
            COALESCE(dept.name, 'Без отдела') as department_name, COUNT(d.id) as total_deals,
            SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END) as in_work,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
            SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) as won_amount,
            SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' AND d.is_cross_sale = 1 THEN d.amount ELSE 0 END) as cross_amount,
            ROUND(AVG(CASE WHEN d.stage_semantic = 'S' AND d.stage_changed_at IS NOT NULL AND d.created_at IS NOT NULL
              THEN MAX(0, julianday(d.stage_changed_at) - julianday(d.created_at)) END), 1) as avg_days_to_pay
            FROM deals d ${leadJoin} LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN departments dept ON u.department_id = dept.id
            ${w} GROUP BY d.manager_id ORDER BY won_amount DESC, won_deals DESC, total_deals DESC LIMIT 30`).all(...params);
        }

        const companiesRaw = db.prepare(`SELECT
          COALESCE(NULLIF(d.inn, ''), d.company_title) as company_key,
          COALESCE(NULLIF(d.company_title, ''), MAX(c.company_name), 'ИНН ' || NULLIF(d.inn, ''), 'Без компании') as company_name,
          d.inn, COALESCE(MAX(d.okved), MAX(c.okved)) as okved, MAX(c.okved_name) as okved_name,
          MAX(c.region) as region, MAX(c.status) as company_status, MAX(c.lpr_name) as lpr_name, MAX(c.timezone) as timezone,
          COUNT(d.id) as deals_count,
          SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
          SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) as won_amount,
          SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals
          FROM deals d ${leadJoin} LEFT JOIN users u ON d.manager_id = u.bitrix_id
          LEFT JOIN companies c ON c.inn = d.inn
          ${w} AND (d.company_title IS NOT NULL OR d.inn IS NOT NULL)
          GROUP BY company_key ORDER BY won_amount DESC, deals_count DESC LIMIT 25`).all(...params) as any[];

        const prodByKey = new Map<string, string>();
        const inns = companiesRaw.map(c => c.inn).filter((x: any) => x && String(x).trim());
        if (inns.length) {
          const ph = inns.map(() => '?').join(',');
          const rows = db.prepare(`
            SELECT d2.inn as k, GROUP_CONCAT(DISTINCT dp.product_name) as products_list
            FROM deals d2 JOIN deal_products dp ON dp.bitrix_deal_id = d2.bitrix_deal_id
            WHERE d2.inn IN (${ph}) GROUP BY d2.inn
          `).all(...inns) as any[];
          for (const r of rows) if (r.k && r.products_list) prodByKey.set(r.k, r.products_list);
        }
        const titlesOnly = companiesRaw.filter(c => !c.inn && c.company_key).map(c => c.company_key);
        if (titlesOnly.length) {
          const ph = titlesOnly.map(() => '?').join(',');
          const rows = db.prepare(`
            SELECT d2.company_title as k, GROUP_CONCAT(DISTINCT dp.product_name) as products_list
            FROM deals d2 JOIN deal_products dp ON dp.bitrix_deal_id = d2.bitrix_deal_id
            WHERE (d2.inn IS NULL OR d2.inn = '') AND d2.company_title IN (${ph})
            GROUP BY d2.company_title
          `).all(...titlesOnly) as any[];
          for (const r of rows) if (r.k && r.products_list) prodByKey.set(r.k, r.products_list);
        }
        companiesRating = companiesRaw.map(c => ({ ...c, products_list: prodByKey.get(c.company_key) || null }));

        return { categories, sources, summary: summary!, byDepartment: byDepartment!, lossStages: lossStages!, managersRating: managersRating!, companiesRating };
      });
      res.json(data);
    } catch { res.status(500).json({ error: 'Ошибка загрузки аналитики команд' }); }
  });

  // ---------- Зависшие лиды и сделки ----------
  app.get('/api/analytics/stuck', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const entity = req.query.entity === 'leads' ? 'leads' : 'deals';
        const days = Math.max(1, Number(req.query.days) || 7);
        const maxDays = req.query.maxDays ? Math.max(days, Number(req.query.maxDays)) : null;
        const sort = String(req.query.sort || 'days_desc');
        const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 200));
        const { base_id, product_id, department_id, okved, cross_only, source_id, source_name, onlyTm } = req.query;
        const where: string[] = [], params: any[] = [];

        if (entity === 'deals') {
          where.push("(d.stage_semantic = 'P' OR d.stage_semantic IS NULL)");
          where.push("CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) >= ?");
          params.push(days);
          if (maxDays) {
            where.push("CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) <= ?");
            params.push(maxDays);
          }
          const sc = scopeWhere(req, 'd.manager_id');
          if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
          if (base_id) { where.push('COALESCE(d.base_id, l.base_id) = ?'); params.push(base_id); }
          if (product_id) {
            where.push('(COALESCE(d.actual_product_id, d.product_id, b.main_product_id) = ? OR EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id AND (dp.bitrix_product_id = (SELECT bitrix_id FROM products WHERE id = ?) OR norm_name(dp.product_name) = (SELECT norm_name(name) FROM products WHERE id = ?))))');
            params.push(product_id, product_id, product_id);
          }
          if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
          if (okved) { where.push("COALESCE(NULLIF(d.okved, ''), c.okved) = ?"); params.push(okved); }
          if (cross_only === 'true') where.push('d.is_cross_sale = 1');
          pushSourceFilter(where, params, 'd', source_id, source_name);
          if (onlyTm === 'true') where.push(tmDealSql('d'));
          params.push(limit);

          const orderSql = sort === 'amount_desc'
            ? 'd.amount DESC, days_stuck DESC'
            : (sort === 'days_asc' ? 'days_stuck ASC, d.amount DESC' : 'days_stuck DESC');

          const rows = db.prepare(`
            SELECT d.bitrix_deal_id as id, 'deal' as entity_type,
              COALESCE(b.name, 'Без базы') as base_name,
              p.name as raw_product_name, d.products_list as raw_products_list,
              d.product_tariffs, d.product_field, d.is_cross_sale, d.source_id, d.source_name,
              COALESCE(NULLIF(d.okved, ''), c.okved) as okved,
              COALESCE(ok.name, c.okved_name) as okved_name,
              d.inn, d.company_title, d.lead_id,
              c.lpr_name, c.lpr_post, c.region, c.timezone, c.status as company_status,
              COALESCE(u.login, 'ID ' || d.manager_id) as manager_name,
              COALESCE(dept.name, 'Без отдела') as department_name,
              COALESCE(d.stage_name, d.stage_id, 'Не указана') as stage,
              COALESCE(d.category_name, 'Общая воронка') as category_name,
              COALESCE(d.last_activity_at, d.created_at) as last_contact_at,
              CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) as days_stuck,
              d.amount
            FROM deals d
            LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN bases b ON b.id = COALESCE(d.base_id, l.base_id)
            LEFT JOIN products p ON p.id = COALESCE(d.actual_product_id, d.product_id, b.main_product_id)
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN departments dept ON u.department_id = dept.id
            LEFT JOIN companies c ON c.inn = d.inn
            LEFT JOIN okved ok ON ok.code = COALESCE(NULLIF(d.okved, ''), c.okved)
            WHERE ${where.join(' AND ')}
            ORDER BY ${orderSql} LIMIT ?
          `).all(...params) as any[];

          return rows.map(r => {
            const view = formatDealProductView(r);
            const { raw_products_list, raw_product_name, ...rest } = r;
            return { ...rest, ...view };
          });
        } else {
          const IMP = importStatusSql('l.status_id');
          where.push("l.status_semantic = 'P'");
          where.push(`NOT ${IMP}`);
          where.push("CAST(julianday('now') - julianday(COALESCE(l.last_activity_at, l.created_at)) AS INTEGER) >= ?");
          params.push(days);
          if (maxDays) {
            where.push("CAST(julianday('now') - julianday(COALESCE(l.last_activity_at, l.created_at)) AS INTEGER) <= ?");
            params.push(maxDays);
          }
          const sc = scopeWhere(req, 'l.manager_id');
          if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
          if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
          if (product_id) { where.push('COALESCE(l.actual_product_id, l.product_id, b.main_product_id) = ?'); params.push(product_id); }
          if (department_id) { where.push('u.department_id = ?'); params.push(department_id); }
          if (okved) { where.push('c.okved = ?'); params.push(okved); }
          pushSourceFilter(where, params, 'l', source_id, source_name);
          params.push(limit);

          const orderSql = sort === 'days_asc' ? 'days_stuck ASC' : 'days_stuck DESC';
          const rows = db.prepare(`
            SELECT l.bitrix_lead_id as id, 'lead' as entity_type,
              COALESCE(b.name, 'Без базы') as base_name,
              p.name as raw_product_name, l.product_tariffs, l.product_field, l.source_id, l.source_name,
              (SELECT GROUP_CONCAT(DISTINCT dp.product_name)
                FROM deals d JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id
                WHERE d.lead_id = l.bitrix_lead_id) as raw_products_list,
              c.okved as okved, c.okved_name, l.inn, l.company_title,
              c.lpr_name, c.lpr_post, c.region, c.timezone, c.status as company_status,
              (SELECT COUNT(*) FROM deals d WHERE d.lead_id = l.bitrix_lead_id) as deals_count,
              COALESCE(u.login, 'ID ' || l.manager_id) as manager_name,
              COALESCE(dept.name, 'Без отдела') as department_name,
              COALESCE(l.status_id, 'В работе') as stage,
              COALESCE(l.last_activity_at, l.created_at) as last_contact_at,
              CAST(julianday('now') - julianday(COALESCE(l.last_activity_at, l.created_at)) AS INTEGER) as days_stuck,
              0 as amount
            FROM leads l
            LEFT JOIN bases b ON l.base_id = b.id
            LEFT JOIN products p ON p.id = COALESCE(l.actual_product_id, l.product_id, b.main_product_id)
            LEFT JOIN users u ON l.manager_id = u.bitrix_id
            LEFT JOIN departments dept ON u.department_id = dept.id
            LEFT JOIN companies c ON c.inn = l.inn
            WHERE ${where.join(' AND ')}
            ORDER BY ${orderSql} LIMIT ?
          `).all(...params) as any[];

          return rows.map(r => {
            const pairs = parseProductTariffs(r.product_tariffs, r.product_field);
            const tariffsText = pairs.map(p => (p.group !== p.tariff ? `${p.group}: ${p.tariff}` : p.tariff)).join(', ');
            const productsList = r.raw_products_list || tariffsText || '—';
            let productName = r.raw_product_name && !isPureDigits(r.raw_product_name) ? String(r.raw_product_name).trim() : '';
            if (!productName && pairs.length > 0) productName = [...new Set(pairs.map(p => p.group))].join(', ');
            if (!productName) productName = 'Не назначен';
            const { raw_products_list, raw_product_name, ...rest } = r;
            return { ...rest, products_list: productsList, products_loaded: 1, product_name: productName };
          });
        }
      });
      res.json(data);
    } catch (e) {
      console.error('Ошибка получения зависших сущностей:', e);
      res.status(500).json({ error: 'Ошибка загрузки зависших сделок/лидов' });
    }
  });

  app.get('/api/analytics/refusals', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeRefusals(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка получения аналитики отказов' }); }
  });

  app.get('/api/analytics/refusals/silent', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeSilentRefusals(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка сервера' }); }
  });

  app.get('/api/analytics/refusals/:reason_id/details', (req: any, res: any) => {
    try {
      const { startDate, endDate, base_id, source_id, source_name } = req.query;
      const where = ['l.refusal_reason_id = ?'], params: any[] = [req.params.reason_id];
      const sc = scopeWhere(req, 'l.manager_id');
      if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
      pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
      if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
      pushSourceFilter(where, params, 'l', source_id, source_name);
      res.json(db.prepare(`SELECT l.bitrix_lead_id, l.created_at, l.inn, l.source_name,
        COALESCE(b.name, 'Без базы') as base_name, COALESCE(p.name, 'Не назначен') as product_name,
        c.okved as okved, c.okved_name, c.lpr_name, c.region, c.status as company_status,
        COALESCE(l.status_id, '—') as status_id,
        COALESCE(u.login, 'ID ' || l.manager_id) as manager_name,
        (SELECT GROUP_CONCAT(DISTINCT dp.product_name) FROM deals d
          JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id WHERE d.lead_id = l.bitrix_lead_id) as products_list
        FROM leads l LEFT JOIN bases b ON l.base_id = b.id
        LEFT JOIN products p ON b.main_product_id = p.id
        LEFT JOIN users u ON l.manager_id = u.bitrix_id
        LEFT JOIN companies c ON c.inn = l.inn
        WHERE ${where.join(' AND ')} ORDER BY l.created_at DESC LIMIT 100`).all(...params));
    } catch { res.status(500).json({ error: 'Ошибка сервера' }); }
  });

  app.get('/api/analytics/products-and-calls', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeProductsAndCalls(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка сервера' }); }
  });

  app.get('/api/analytics/products', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeProducts(req, req.query))); }
    catch (e: any) {
      console.error('Ошибка аналитики по продуктам:', e);
      res.status(500).json({ error: 'Ошибка аналитики по продуктам' });
    }
  });

  app.get('/api/analytics/okved', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeOkved(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка аналитики ОКВЭД' }); }
  });

  // ---------- Детализация ----------
  app.get('/api/analytics/drilldown', (req: any, res: any) => {
    try {
      const {
        startDate, endDate, base_id, metric, okved,
        product_id, product_group, product_name, source_id, source_name, onlyTm
      } = req.query;
      if (metric === 'quality_leads' || metric === 'transfers') {
        const where = metric === 'transfers' ? ["l.status_semantic = 'S'"] : ['l.is_quality = 1'];
        const params: any[] = [];
        const sc = scopeWhere(req, 'l.manager_id');
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
        if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
        if (okved) { where.push('c.okved = ?'); params.push(okved); }
        if (product_id) { where.push('b.main_product_id = ?'); params.push(product_id); }
        pushSourceFilter(where, params, 'l', source_id, source_name);
        res.json(db.prepare(`SELECT l.bitrix_lead_id as b24_id, l.created_at, 'lead' as type,
          l.source_id, l.source_name,
          b.name as base_name, COALESCE(p.name, 'Не назначен') as product_name,
          c.okved as okved, c.okved_name, l.inn,
          c.lpr_name, c.lpr_post, c.region, c.city, c.timezone, c.status as company_status, c.company_name,
          COALESCE(u.login, 'ID ' || l.manager_id) as manager_name,
          (SELECT GROUP_CONCAT(DISTINCT dp.product_name) FROM deals d
            JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id WHERE d.lead_id = l.bitrix_lead_id) as products_list,
          0 as amount, 0 as is_cross_sale
          FROM leads l LEFT JOIN bases b ON l.base_id = b.id
          LEFT JOIN products p ON b.main_product_id = p.id
          LEFT JOIN users u ON l.manager_id = u.bitrix_id
          LEFT JOIN companies c ON c.inn = l.inn
          WHERE ${where.join(' AND ')} ORDER BY l.created_at DESC LIMIT 200`).all(...params));
      } else if (metric === 'paid_deals' || metric === 'cross_deals' || metric === 'won_deals' || metric === 'all_deals') {
        const PAY = paymentStageSql('d');
        const where = metric === 'all_deals' ? ['d.amount > 0'] : [PAY];
        const params: any[] = [];
        const sc = scopeDealAnyOwner(req);
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        if (metric === 'cross_deals') where.push('d.is_cross_sale = 1');
        pushLocalDateRange(where, params, 'd.created_at', startDate, endDate);
        if (base_id) { where.push('COALESCE(d.base_id, l.base_id) = ?'); params.push(base_id); }
        if (okved) { where.push('COALESCE(d.okved, c.okved) = ?'); params.push(okved); }
        if (product_id) { const f = actualProductFilter(product_id); where.push(f.sql); params.push(...f.params); }
        if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
        if (product_name) {
          where.push('EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id AND norm_name(dp.product_name) = norm_name(?))');
          params.push(String(product_name));
        }
        pushSourceFilter(where, params, 'd', source_id, source_name);
        if (onlyTm === 'true') where.push(tmDealSql('d'));
        const rows = db.prepare(`SELECT d.bitrix_deal_id as b24_id, d.created_at, 'deal' as type,
          d.amount, d.lead_id, d.inn, d.company_title, d.source_id, d.source_name,
          CASE
            WHEN d.lead_id IS NOT NULL THEN 'lead'
            WHEN d.tm_mark = 1 THEN 'tm_mark'
            WHEN ${tmSourceSql('d')} THEN 'tm_source'
            WHEN d.base_source = 'own_segment' AND d.base_id IS NOT NULL
              AND EXISTS (SELECT 1 FROM leads l_seg WHERE l_seg.base_id = d.base_id) THEN 'tm_segment'
            WHEN d.inn IS NOT NULL AND d.inn <> ''
              AND EXISTS (SELECT 1 FROM leads l_tm WHERE l_tm.inn = d.inn) THEN 'inn'
            ELSE 'other'
          END as tm_reason,
          b.name as base_name, p.name as raw_product_name,
          d.products_list as raw_products_list, d.product_tariffs,
          d.product_field, d.is_cross_sale, COALESCE(d.okved, c.okved) as okved, c.okved_name,
          c.lpr_name, c.lpr_post, c.region, c.city, c.timezone, c.status as company_status,
          COALESCE(d.stage_name, d.stage_id) as stage,
          COALESCE(u.login, 'ID ' || d.manager_id) as manager_name
          FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN bases b ON b.id = COALESCE(d.base_id, l.base_id)
          LEFT JOIN products p ON b.main_product_id = p.id
          LEFT JOIN users u ON d.manager_id = u.bitrix_id
          LEFT JOIN companies c ON c.inn = d.inn
          WHERE ${where.join(' AND ')} ORDER BY d.created_at DESC LIMIT 200`).all(...params) as any[];
        res.json(rows.map(r => {
          const view = formatDealProductView(r);
          const { raw_products_list, raw_product_name, ...rest } = r;
          return { ...rest, ...view };
        }));
      } else res.json([]);
    } catch { res.status(500).json({ error: 'Ошибка детализации' }); }
  });

  app.get('/api/deals/:id/products', async (req: any, res: any) => {
    try {
      const id = Number(req.params.id);
      const readDeal = () => db.prepare(`SELECT d.bitrix_deal_id, d.company_title, d.inn, d.okved, d.amount,
        d.products_list, d.product_tariffs, d.product_field, d.is_cross_sale, d.stage_name, d.category_name,
        d.source_id, d.source_name, d.manager_id, d.tm_manager_id, l.manager_id as lead_manager_id,
        b.name as base_name, p.name as main_product_name,
        c.lpr_name, c.region, c.timezone, c.status as company_status
        FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        LEFT JOIN bases b ON b.id = COALESCE(d.base_id, l.base_id)
        LEFT JOIN products p ON b.main_product_id = p.id
        LEFT JOIN companies c ON c.inn = d.inn
        WHERE d.bitrix_deal_id = ?`).get(id) as any;

      let deal = readDeal();
      if (!deal) return res.status(404).json({ error: 'Сделка не найдена в локальной БД' });
      if (!dealVisible(req, deal.manager_id, deal.tm_manager_id ?? deal.lead_manager_id)) {
        return res.status(403).json({ error: 'Сделка недоступна' });
      }
      if (deal.products_list === null) {
        try {
          const outcome = await syncDealProducts(id);
          if (outcome === 'complete') logSync('recalc', 'success', 1, 0, `on-demand deal #${id}`);
          deal = readDeal() || deal;
        } catch { /* вернём локальные данные */ }
      }
      const rows = db.prepare(`SELECT bitrix_row_id, bitrix_product_id, product_name, product_group,
        quantity, price, sum, currency, is_cross_sale, synced_at
        FROM deal_products WHERE bitrix_deal_id = ? ORDER BY id`).all(id);
      res.json({ deal, rows });
    } catch { res.status(500).json({ error: 'Ошибка загрузки товаров сделки' }); }
  });

  // ==================== КОМПАНИИ ====================
  app.get('/api/companies', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const sc = scopeOf(req);
        const ids = sc.kind === 'all' ? null : (sc.ids ?? []);
        if (ids && !ids.length) return { rows: [], has_more: false, limit: 0, offset: 0 };
        const ph = ids ? ids.map(() => '?').join(',') : '';
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        const { q, region, status, ownership, okved, timezone, has_lpr, sort } = req.query;

        const lw = ["inn IS NOT NULL AND inn <> ''"], lp: any[] = [];
        const dw = ["inn IS NOT NULL AND inn <> ''"], dp: any[] = [];
        if (ids) {
          lw.push(`manager_id IN (${ph})`); lp.push(...ids);
          dw.push(`manager_id IN (${ph})`); dp.push(...ids);
        }
        const w: string[] = ['c.enriched_at IS NOT NULL'], wp: any[] = [];
        if (q) { w.push('(c.company_name LIKE ? OR c.inn LIKE ?)'); wp.push(`%${q}%`, `%${q}%`); }
        if (region) { w.push('c.region = ?'); wp.push(region); }
        if (status) { w.push('c.status = ?'); wp.push(status); }
        if (ownership) { w.push('c.ownership = ?'); wp.push(ownership); }
        if (okved) { w.push('c.okved = ?'); wp.push(okved); }
        if (timezone) { w.push('c.timezone = ?'); wp.push(timezone); }
        if (has_lpr === 'true') w.push("c.lpr_name IS NOT NULL AND c.lpr_name <> ''");
        if (ids) {
          w.push(`(EXISTS (SELECT 1 FROM leads l WHERE l.inn = c.inn AND l.manager_id IN (${ph}))
                OR EXISTS (SELECT 1 FROM deals d WHERE d.inn = c.inn AND d.manager_id IN (${ph})))`);
          wp.push(...ids, ...ids);
        }
        const orderBy = sort === 'leads' ? 'leads_count DESC'
          : sort === 'name' ? 'c.company_name ASC'
          : sort === 'age' ? 'c.registration_date ASC'
          : sort === 'quality' ? 'quality_leads DESC'
          : 'our_amount DESC, deals_count DESC';

        const rows = db.prepare(`
          WITH l AS (
            SELECT inn, COUNT(*) AS leads_count,
              SUM(CASE WHEN is_quality = 1 THEN 1 ELSE 0 END) AS quality_leads
            FROM leads WHERE ${lw.join(' AND ')} GROUP BY inn
          ), d AS (
            SELECT inn, COUNT(*) AS deals_count,
              SUM(CASE WHEN stage_semantic = 'S' THEN 1 ELSE 0 END) AS won_deals,
              SUM(CASE WHEN stage_semantic = 'S' THEN amount ELSE 0 END) AS our_amount
            FROM deals WHERE ${dw.join(' AND ')} GROUP BY inn
          )
          SELECT c.inn, c.company_name, c.short_name, c.company_type, c.opf_short,
            c.okved, COALESCE(ok.name, c.okved_name) AS okved_name,
            c.status, c.registration_date, c.liquidation_date,
            CAST(COALESCE(julianday('now') - julianday(c.registration_date), 0) / 365.25 AS INTEGER) AS age_years,
            c.region, c.city, c.federal_district, c.timezone, c.ownership,
            c.lpr_name, c.lpr_post, c.branch_count, c.enriched_at,
            COALESCE(l.leads_count, 0) AS leads_count, COALESCE(l.quality_leads, 0) AS quality_leads,
            COALESCE(d.deals_count, 0) AS deals_count, COALESCE(d.won_deals, 0) AS won_deals,
            ROUND(COALESCE(d.our_amount, 0), 2) AS our_amount
          FROM companies c
          LEFT JOIN l ON l.inn = c.inn
          LEFT JOIN d ON d.inn = c.inn
          LEFT JOIN okved ok ON ok.code = c.okved
          WHERE ${w.join(' AND ')} ORDER BY ${orderBy} LIMIT ? OFFSET ?
        `).all(...lp, ...dp, ...wp, limit + 1, offset) as any[];

        const has_more = rows.length > limit;
        return { rows: has_more ? rows.slice(0, limit) : rows, has_more, limit, offset };
      });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: 'Ошибка загрузки компаний: ' + e.message }); }
  });

  app.get('/api/companies/:inn', (req: any, res: any) => {
    try {
      const inn = String(req.params.inn).replace(/\D/g, '');
      const company = db.prepare(`SELECT c.*, COALESCE(ok.name, c.okved_name) AS okved_name_full, ok.section,
        CAST(COALESCE(julianday('now') - julianday(c.registration_date), 0) / 365.25 AS INTEGER) AS age_years
        FROM companies c LEFT JOIN okved ok ON ok.code = c.okved WHERE c.inn = ?`).get(inn) as any;
      if (!company) return res.status(404).json({ error: 'Компания не найдена в локальной базе' });
      delete company.raw_json;
      const sc = scopeOf(req);
      const ids = sc.kind === 'all' ? null : (sc.ids ?? []);
      if (ids && !ids.length) return res.json({ company, leads: [], deals: [] });
      const ph = ids ? ids.map(() => '?').join(',') : '';
      const lw = ['l.inn = ?'], lp: any[] = [inn];
      const dw = ['d.inn = ?'], dp: any[] = [inn];
      if (ids) { lw.push(`l.manager_id IN (${ph})`); lp.push(...ids); dw.push(`d.manager_id IN (${ph})`); dp.push(...ids); }
      const leads = db.prepare(`SELECT l.bitrix_lead_id, l.created_at, l.status_id, l.status_semantic, l.is_quality,
        l.source_name, COALESCE(b.name, 'Без базы') AS base_name, COALESCE(u.login, 'ID ' || l.manager_id) AS manager_name,
        (SELECT COUNT(*) FROM calls c WHERE c.primary_lead_id = l.bitrix_lead_id) AS calls_count
        FROM leads l LEFT JOIN bases b ON l.base_id = b.id
        LEFT JOIN users u ON l.manager_id = u.bitrix_id
        WHERE ${lw.join(' AND ')} ORDER BY l.created_at DESC LIMIT 50`).all(...lp);
      const deals = db.prepare(`SELECT d.bitrix_deal_id, d.created_at, d.amount, d.stage_name, d.category_name,
        d.stage_semantic, d.is_cross_sale, d.lead_id, d.source_name,
        CASE WHEN d.products_list IS NULL THEN 'Не загружены' WHEN d.products_list = '' THEN 'Нет товаров' ELSE d.products_list END AS products_list,
        COALESCE(u.login, 'ID ' || d.manager_id) AS manager_name
        FROM deals d LEFT JOIN users u ON d.manager_id = u.bitrix_id
        WHERE ${dw.join(' AND ')} ORDER BY d.created_at DESC LIMIT 50`).all(...dp);
      res.json({ company, leads, deals });
    } catch (e: any) { res.status(500).json({ error: 'Ошибка карточки компании: ' + e.message }); }
  });

  app.get('/api/analytics/company-dimensions', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const { startDate, endDate } = req.query;
        const scL = scopeWhere(req, 'l.manager_id');
        const scD = scopeWhere(req, 'd.manager_id');
        const scC = scopeWhere(req, 'c.manager_id');
        const lw = ["l.inn IS NOT NULL AND l.inn <> ''"], lp: any[] = [];
        if (scL.sql) { lw.push(scL.sql); lp.push(...scL.params); }
        pushLocalDateRange(lw, lp, 'l.created_at', startDate, endDate);
        const dw = ["d.inn IS NOT NULL AND d.inn <> ''"], dp: any[] = [];
        if (scD.sql) { dw.push(scD.sql); dp.push(...scD.params); }
        pushLocalDateRange(dw, dp, 'd.created_at', startDate, endDate);

        const leadsBy = (col: string) => db.prepare(`SELECT COALESCE(NULLIF(${col}, ''), 'Не указано') AS k,
          COUNT(l.id) AS leads_count, SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) AS quality_leads,
          SUM(CASE WHEN l.status_semantic = 'F' THEN 1 ELSE 0 END) AS refusals
          FROM leads l JOIN companies c ON c.inn = l.inn WHERE ${lw.join(' AND ')} GROUP BY k`).all(...lp) as any[];
        const dealsBy = (col: string) => db.prepare(`SELECT COALESCE(NULLIF(${col}, ''), 'Не указано') AS k,
          COUNT(d.id) AS deals_count, SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) AS won_deals,
          ROUND(SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END), 2) AS won_amount
          FROM deals d JOIN companies c ON c.inn = d.inn WHERE ${dw.join(' AND ')} GROUP BY k`).all(...dp) as any[];
        const merge = (col: string) => {
          const map = new Map<string, any>();
          for (const r of leadsBy(col)) map.set(r.k, { key: r.k, ...r, deals_count: 0, won_deals: 0, won_amount: 0 });
          for (const r of dealsBy(col)) {
            const cur = map.get(r.k) || { key: r.k, leads_count: 0, quality_leads: 0, refusals: 0 };
            map.set(r.k, { ...cur, deals_count: r.deals_count, won_deals: r.won_deals, won_amount: r.won_amount });
          }
          return Array.from(map.values())
            .map(r => ({ ...r, quality_rate: r.leads_count ? Math.round(r.quality_leads / r.leads_count * 100) : null }))
            .sort((a, b) => (b.won_amount || 0) - (a.won_amount || 0) || (b.leads_count || 0) - (a.leads_count || 0));
        };

        const perCompany = db.prepare(`SELECT d.inn, COUNT(d.id) AS deals_count,
          SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) AS won_deals,
          SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) AS amount
          FROM deals d WHERE ${dw.join(' AND ')} GROUP BY d.inn`).all(...dp) as any[];
        const buckets = [
          { label: 'от 1 млрд', min: 1e9, max: Infinity }, { label: '500 млн – 1 млрд', min: 5e8, max: 1e9 },
          { label: '100 – 500 млн', min: 1e8, max: 5e8 }, { label: '10 – 100 млн', min: 1e7, max: 1e8 },
          { label: '1 – 10 млн', min: 1e6, max: 1e7 }, { label: 'до 1 млн', min: 0, max: 1e6 }
        ];
        const segments = buckets.map(b => ({ label: b.label, companies: 0, deals_count: 0, won_deals: 0, amount: 0 }));
        for (const r of perCompany) {
          const amt = Number(r.amount) || 0;
          if (amt <= 0) continue;
          const i = buckets.findIndex(b => amt >= b.min && amt < b.max);
          if (i < 0) continue;
          segments[i].companies++; segments[i].deals_count += r.deals_count || 0;
          segments[i].won_deals += r.won_deals || 0; segments[i].amount += amt;
        }
        segments.forEach(s => { s.amount = Math.round(s.amount * 100) / 100; });

        const cw = ["c.direction = 'outgoing'", 'c.started_at IS NOT NULL'], cp: any[] = [];
        if (scC.sql) { cw.push(scC.sql); cp.push(...scC.params); }
        pushLocalDateRange(cw, cp, 'c.started_at', startDate, endDate);
        const by_timezone = db.prepare(`
          WITH call_local AS (
            SELECT c.id,
              ((CAST(strftime('%H', c.started_at) AS INTEGER)
                + CAST(REPLACE(COALESCE(NULLIF(comp.timezone, ''), 'UTC+3'), 'UTC', '') AS INTEGER) + 24) % 24) AS local_hour,
              COALESCE(NULLIF(comp.timezone, ''), 'неизвестен') AS tz
            FROM calls c
            LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
            LEFT JOIN deals d ON d.bitrix_deal_id = c.primary_deal_id
            LEFT JOIN companies comp ON comp.inn = COALESCE(NULLIF(c.inn, ''), l.inn, d.inn)
            WHERE ${cw.join(' AND ')}
          )
          SELECT tz, COUNT(*) AS calls_count,
            SUM(CASE WHEN local_hour < ${WORK_FROM} OR local_hour >= ${WORK_TO} THEN 1 ELSE 0 END) AS off_hours,
            ROUND(AVG(local_hour), 1) AS avg_local_hour
          FROM call_local GROUP BY tz ORDER BY off_hours DESC`).all(...cp) as any[];
        const total = by_timezone.reduce((s, r) => s + (r.calls_count || 0), 0);
        const bad = by_timezone.reduce((s, r) => s + (r.off_hours || 0), 0);

        return {
          regions: merge('c.region'), statuses: merge('c.status'),
          ownership: merge('c.ownership'), timezones: merge('c.timezone'), segments,
          offHours: {
            by_timezone, total_calls: total, off_hours_calls: bad,
            off_hours_share: total ? Math.round(bad / total * 100) : null,
            work_window: `${WORK_FROM}:00–${WORK_TO}:00 по местному времени компании`
          },
          notes: [
            'Сегменты выручки считаются по НАШИМ оплатам от компании: выручка ФНС (finance) на текущем тарифе Dadata не отдаётся.',
            'Часовой пояс компании берётся из адреса Dadata; звонки без связи с лидом/сделкой отнесены к поясу отчёта.',
            'Дополнительные виды деятельности (okveds) тариф не отдаёт — показан только основной ОКВЭД.'
          ]
        };
      });
      res.json(data);
    } catch (e: any) { res.status(500).json({ error: 'Ошибка разрезов по компаниям: ' + e.message }); }
  });

  // ==================== ПРЕДЛОЖЕНИЯ ====================
  app.get('/api/suggestions', (req: any, res: any) => {
    try {
      const created = refreshSuggestions();
      res.json({
        created,
        mappings: db.prepare("SELECT * FROM mapping_suggestions WHERE status = 'pending' ORDER BY confidence DESC, role").all(),
        base_products: db.prepare("SELECT * FROM base_product_suggestions WHERE status = 'pending' ORDER BY confidence DESC").all(),
        decided: db.prepare("SELECT * FROM mapping_suggestions WHERE status <> 'pending' ORDER BY decided_at DESC LIMIT 30").all(),
        roles: MAPPING_ROLES
      });
    } catch (e: any) { res.status(500).json({ error: 'Ошибка подбора предложений: ' + e.message }); }
  });

  app.post('/api/suggestions/apply-confident', (req: any, res: any) => {
    if (!isDirector(req)) return res.status(403).json({ error: 'Пакетное утверждение доступно только директору' });
    const min = Math.max(0.5, Math.min(1, Number(req.body?.min_confidence) || 0.85));
    try {
      const maps = db.prepare("SELECT * FROM mapping_suggestions WHERE status = 'pending' AND confidence >= ?").all(min) as any[];
      let applied = 0;
      db.transaction(() => {
        for (const s of maps) {
          if (!MAPPING_ROLES.find(r => r.role === s.role)) continue;
          db.prepare(`INSERT INTO mappings (role, entity, source_kind, source_code, source_title, match_value, note, updated_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(role, entity, source_kind, source_code, match_value) DO UPDATE SET
              enabled = 1, rule_version = mappings.rule_version + 1, updated_at = CURRENT_TIMESTAMP`)
            .run(s.role, s.entity, s.source_kind, s.source_code, s.source_title, s.match_value || '',
              `пакетное утверждение (≥${Math.round(min * 100)}%)`, req.user?.id ?? null);
          db.prepare("UPDATE mapping_suggestions SET status = 'applied', decided_at = CURRENT_TIMESTAMP, decided_by = ? WHERE id = ?")
            .run(req.user?.id ?? null, s.id);
          applied++;
        }
      })();
      invalidateMappings();
      logAudit(req.user?.id ?? null, 'apply_confident', 'mappings', null, null, { min_confidence: min, applied });
      res.json({ message: `Утверждено соответствий: ${applied}`, applied, recalc_recommended: applied > 0 });
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/suggestions/:kind/:id/:action', (req: any, res: any) => {
    if (!canApprove(req)) return res.status(403).json({ error: 'Утверждать предложения может руководитель или директор' });
    const { kind, id, action } = req.params;
    if (!['mapping', 'base-product'].includes(kind) || !['apply', 'dismiss'].includes(action)) {
      return res.status(400).json({ error: 'Неверные параметры' });
    }
    try {
      if (kind === 'mapping') {
        const s = db.prepare('SELECT * FROM mapping_suggestions WHERE id = ?').get(id) as any;
        if (!s) return res.status(404).json({ error: 'Предложение не найдено' });
        if (action === 'apply') {
          if (!MAPPING_ROLES.find(r => r.role === s.role)) return res.status(400).json({ error: 'Неизвестная роль соответствия' });
          db.prepare(`INSERT INTO mappings (role, entity, source_kind, source_code, source_title, match_value, note, updated_by)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(role, entity, source_kind, source_code, match_value) DO UPDATE SET
              source_title = excluded.source_title, enabled = 1,
              rule_version = mappings.rule_version + 1, updated_at = CURRENT_TIMESTAMP, updated_by = excluded.updated_by`)
            .run(s.role, s.entity, s.source_kind, s.source_code, s.source_title, s.match_value || '',
              `утверждено из предложения (${Math.round(s.confidence * 100)}%)`, req.user?.id ?? null);
          invalidateMappings();
          logAudit(req.user?.id ?? null, 'apply_suggestion', 'mappings', s.id, s, { role: s.role, code: s.source_code });
        }
        db.prepare('UPDATE mapping_suggestions SET status = ?, decided_at = CURRENT_TIMESTAMP, decided_by = ? WHERE id = ?')
          .run(action === 'apply' ? 'applied' : 'dismissed', req.user?.id ?? null, id);
        res.json({ message: action === 'apply' ? 'Соответствие применено. Пересчитайте агрегаты.' : 'Предложение отклонено', recalc_recommended: action === 'apply' });
      } else {
        const s = db.prepare('SELECT * FROM base_product_suggestions WHERE id = ?').get(id) as any;
        if (!s) return res.status(404).json({ error: 'Предложение не найдено' });
        if (action === 'apply') {
          const before = db.prepare('SELECT * FROM bases WHERE id = ?').get(s.base_id);
          db.prepare('UPDATE bases SET main_product_id = ? WHERE id = ?').run(s.product_id, s.base_id);
          recalcCrossForBase(s.base_id);
          logAudit(req.user?.id ?? null, 'apply_suggestion', 'bases', s.base_id, before, { main_product_id: s.product_id });
        }
        db.prepare('UPDATE base_product_suggestions SET status = ?, decided_at = CURRENT_TIMESTAMP, decided_by = ? WHERE id = ?')
          .run(action === 'apply' ? 'applied' : 'dismissed', req.user?.id ?? null, id);
        res.json({ message: action === 'apply' ? 'Основной продукт назначен, кросс пересчитан' : 'Предложение отклонено' });
      }
    } catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  // ==================== АВТОПИЛОТ И КАЧЕСТВО ДАННЫХ ====================
  app.get('/api/autopilot', (req: any, res: any) => {
    try { res.json({ autopilot: autopilotStatus(), dadata: dadataStatus() }); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/autopilot/:action', (req: any, res: any) => {
    if (!isDirector(req)) return res.status(403).json({ error: 'Только директор' });
    const action = req.params.action;
    if (!['pause', 'resume', 'run-now'].includes(action)) return res.status(400).json({ error: 'Неверное действие' });
    logAudit(req.user?.id ?? null, action, 'autopilot', 'dadata', null, null);
    res.json(autopilotControl(action));
  });

  app.get('/api/data-issues', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeDataIssues())); }
    catch { res.status(500).json({ error: 'Ошибка проверки качества данных' }); }
  });

  const sugStart = setTimeout(() => { try { refreshSuggestions(); } catch { /* справочники ещё грузятся */ } }, 60000);
  sugStart.unref?.();
  const sugInt = setInterval(() => { try { refreshSuggestions(); } catch { /* ignore */ } }, 15 * 60000);
  sugInt.unref?.();
}