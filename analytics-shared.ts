import db from './database';
import { localDate } from './config';
import { tmSourceSql, isTmSource } from './mappings';
import { isMartReady, datamartVersion, normalizeProductGroup } from './datamart';

export const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
try { db.function('norm_name', { deterministic: true }, normName); } catch {  }

db.exec(`
  CREATE INDEX IF NOT EXISTS idx_leads_source_id ON leads(source_id);
  CREATE INDEX IF NOT EXISTS idx_deals_source_id ON deals(source_id);
  CREATE INDEX IF NOT EXISTS idx_deals_base_id ON deals(base_id);
  CREATE INDEX IF NOT EXISTS idx_deal_products_group ON deal_products(product_group);
`);

export const EXACT_DEAL_BASE =
  `COALESCE(CASE WHEN d.base_source IN ('own_segment', 'lead') OR d.base_source IS NULL THEN d.base_id END, l.base_id)`;

const CACHE_TTL_MS = 120_000;
const CACHE_MAX = 300;
const respCache = new Map<string, { exp: number; data: any }>();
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

export type Scope = { kind: 'all' | 'team' | 'self'; ids: number[] | null };

export function scopeOf(req: any): Scope {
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

export function withCache<T>(req: any, compute: () => T): T {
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

export function scopeWhere(req: any, column: string, qOverride?: any): { sql: string; params: any[] } {
  const sc = scopeOf(req);
  const raw = (qOverride ?? req.query)?.manager_id;
  const explicit = raw !== undefined && raw !== '' ? Number(raw) : null;
  if (sc.kind === 'all') return explicit !== null ? { sql: `${column} = ?`, params: [explicit] } : { sql: '', params: [] };
  const allowed = sc.ids ?? [];
  if (explicit !== null) return allowed.includes(explicit) ? { sql: `${column} = ?`, params: [explicit] } : { sql: '1=0', params: [] };
  if (!allowed.length) return { sql: '1=0', params: [] };
  return { sql: `${column} IN (${allowed.map(() => '?').join(',')})`, params: allowed };
}

export function scopeDealAnyOwner(req: any): { sql: string; params: any[] } {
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

export function dealVisible(req: any, dealManagerId: any, leadManagerId: any): boolean {
  const sc = scopeOf(req);
  if (sc.kind === 'all') return true;
  const allowed = sc.ids ?? [];
  return [dealManagerId, leadManagerId].some(id => id != null && allowed.includes(Number(id)));
}

export const canApprove = (req: any): boolean => {
  const role = req.scope?.role || req.user?.role;
  return role === 'DIRECTOR' || role === 'HEAD_OF_DEPT';
};

export const isDirector = (req: any): boolean =>
  (req.scope?.role || req.user?.role) === 'DIRECTOR';

export function getTmDepartmentIds(): number[] {
  const rows = db.prepare('SELECT id, name FROM departments').all() as any[];
  return rows
    .filter(r => /(^|[\s\-_(])(тм|tm|телемаркет)/i.test(String(r.name || '')))
    .map(r => Number(r.id))
    .filter(Boolean);
}

export function pushDepartmentFilter(where: string[], params: any[], col: string, department_id?: any): void {
  if (department_id === undefined || department_id === null || department_id === '') return;
  if (String(department_id) === 'TM_ALL') {
    const ids = getTmDepartmentIds();
    if (ids.length) {
      where.push(`${col} IN (${ids.map(() => '?').join(',')})`);
      params.push(...ids);
    } else {
      where.push('1=0');
    }
    return;
  }
  where.push(`${col} = ?`);
  params.push(Number(department_id));
}

export function pushLocalDateRange(where: string[], params: any[], col: string, startDate?: any, endDate?: any): void {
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

export function pushMartDateRange(where: string[], params: any[], col: string, startDate?: any, endDate?: any): void {
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(startDate))) {
    where.push(`${col} >= ?`);
    params.push(String(startDate));
  }
  if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(String(endDate))) {
    where.push(`${col} <= ?`);
    params.push(String(endDate));
  }
}

export function pushSourceFilter(where: string[], params: any[], alias: string, source_id?: any, source_name?: any): void {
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

export function getSourcesList() {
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
    l_cnt AS (SELECT source_id, COUNT(*) AS cnt FROM leads WHERE source_id IS NOT NULL AND source_id <> '' GROUP BY source_id),
    d_cnt AS (
      SELECT source_id, COUNT(*) AS cnt, SUM(CASE WHEN stage_semantic = 'S' THEN amount ELSE 0 END) AS won_amount
      FROM deals WHERE source_id IS NOT NULL AND source_id <> '' GROUP BY source_id
    )
    SELECT a.source_id AS id, COALESCE(NULLIF(MAX(a.source_name), ''), a.source_id) AS name,
      COALESCE(l.cnt, 0) AS leads_count, COALESCE(d.cnt, 0) AS deals_count,
      ROUND(COALESCE(d.won_amount, 0), 2) AS won_amount
    FROM all_src a
    LEFT JOIN l_cnt l ON l.source_id = a.source_id
    LEFT JOIN d_cnt d ON d.source_id = a.source_id
    WHERE a.source_id IS NOT NULL AND a.source_id <> ''
    GROUP BY a.source_id
  `).all() as any[];

  return rows
    .map(r => ({ ...r, is_tm: isTmSource(r.id, r.name) ? 1 : 0 }))
    .sort((a, b) => (b.is_tm - a.is_tm) || ((b.leads_count + b.deals_count) - (a.leads_count + a.deals_count)));
}

export function actualProductFilter(productId: any, alias = 'd'): { sql: string; params: any[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM deal_products dp
      WHERE dp.bitrix_deal_id = ${alias}.bitrix_deal_id
      AND (dp.bitrix_product_id = (SELECT bitrix_id FROM products WHERE id = ?)
        OR norm_name(dp.product_name) = (SELECT norm_name(name) FROM products WHERE id = ?)))`,
    params: [productId, productId]
  };
}

export function productGroupFilter(groupName: string, alias = 'd'): { sql: string; params: any[] } {
  return {
    sql: `(EXISTS (
      SELECT 1 FROM deal_products dp
      LEFT JOIN products pr ON (pr.bitrix_id IS NOT NULL AND pr.bitrix_id = dp.bitrix_product_id) OR norm_name(pr.name) = norm_name(dp.product_name)
      WHERE dp.bitrix_deal_id = ${alias}.bitrix_deal_id
        AND (norm_name(COALESCE(NULLIF(TRIM(dp.product_group), ''), NULLIF(TRIM(pr.product_group), ''))) = norm_name(?)
          OR INSTR(LOWER(COALESCE(dp.product_group, '') || ' ' || COALESCE(dp.product_name, '')), LOWER(?)) > 0)
    ) OR INSTR(LOWER(COALESCE(${alias}.product_tariffs, '') || ' ' || COALESCE(${alias}.product_field, '')), LOWER(?)) > 0)`,
    params: [groupName, groupName, groupName]
  };
}

export function parseProductTariffs(rawJson: any, fallbackField?: any): Array<{ group: string; tariff: string }> {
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

export const isPureDigits = (v: any) => /^\d+$/.test(String(v ?? '').trim());

export function formatDealProductView(r: any) {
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
  } else if (r.raw_product_name && !isPureDigits(r.raw_product_name)) {
    productsList = String(r.raw_product_name).trim();
    productsFromTariffs = true;
  } else if (loaded) {
    productsList = 'Нет товаров';
  } else {
    productsList = 'Не загружены';
  }

  let productName = '';
  if (pairs.length > 0) {
    productName = [...new Set(pairs.map(p => normalizeProductGroup(p.group, p.tariff)))].join(', ');
  } else if (r.raw_product_name && !isPureDigits(r.raw_product_name)) {
    productName = normalizeProductGroup('', r.raw_product_name);
  } else if (r.product_field && !isPureDigits(r.product_field)) {
    productName = normalizeProductGroup('', r.product_field);
  }
  if (!productName) productName = 'Без продукта';

  return {
    products_list: productsList,
    products_loaded: loaded ? 1 : 0,
    products_from_tariffs: productsFromTariffs ? 1 : 0,
    product_name: productName
  };
}

export function recalcCrossForBase(baseId: number): void {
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
        WHERE ${EXACT_DEAL_BASE} = ?)`)
      .run(nm, bid, bid, nm, grp, grp, baseId);
    db.prepare(`UPDATE deals SET is_cross_sale = COALESCE((
        SELECT MAX(dp.is_cross_sale) FROM deal_products dp WHERE dp.bitrix_deal_id = deals.bitrix_deal_id), 0)
      WHERE bitrix_deal_id IN (SELECT d.bitrix_deal_id FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        WHERE ${EXACT_DEAL_BASE} = ?)`).run(baseId);
  })();
}