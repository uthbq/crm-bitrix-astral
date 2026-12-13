import bcrypt from 'bcrypt';
import type { Express } from 'express';
import db from './database';
import { CFG, THRESHOLDS, localDate } from './config';
import { apiGet, apiStatsText, resetApiStats, currentConcurrency, apiTuning } from './api-client';
import { logSync, setSyncState } from './sync-log';
import {
  importStatusSql, paymentStageSql, resolveLeadQuality,
  resolveLeadFlag, resolveTmMark, readField, mappedField
} from './mappings';
import { syncDictionaries, syncFields } from './dictionaries';
import {
  enrichPendingInns, syncOkvedNames, dadataPending, dadataStatus,
  dadataLeftToday, resetDadataStats
} from './dadata';
import { runEntityLinks, registerEntityLinkRoutes, entityLinksStatus } from './entity-links';

const PRODUCTS_RETRY_MIN = Number(process.env.PRODUCTS_RETRY_MIN) || 30;
const BG_PRODUCTS_PER_RUN = Math.min(CFG.productsPerRun, Number(process.env.BG_PRODUCTS_PER_RUN) || 350);

export interface ProductsBackfillStats {
  complete: number;
  waitingChatium: number;
  notFound: number;
}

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
ensureColumns('deals', { products_retry_at: 'DATETIME', product_tariffs: 'TEXT' });
ensureColumns('leads', {
  product_tariffs: 'TEXT',
  is_lpr_talked: 'INTEGER DEFAULT 0',
  is_lpr_interested: 'INTEGER DEFAULT 0',
  is_callback: 'INTEGER DEFAULT 0',
  is_dumping: 'INTEGER DEFAULT 0'
});
db.exec(`CREATE INDEX IF NOT EXISTS idx_deals_products_retry ON deals(products_retry_at);`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_deal_products_group ON deal_products(product_group);`);

function sqliteUtcAfterMinutes(minutes: number): string {
  return new Date(Date.now() + Math.floor(minutes) * 60000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
}

async function runPool<T>(
  items: T[], concurrency: number, worker: (item: T) => Promise<void>, errors?: string[]
): Promise<number> {
  if (items.length === 0) return 0;
  let index = 0, ok = 0;
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: n }, async () => {
    while (index < items.length) {
      const item = items[index++];
      try { await worker(item); ok++; }
      catch (e: any) { errors?.push(e.message); console.error('⚠️ Задача пула:', e.message); }
    }
  }));
  return ok;
}

function normalizeInn(raw: any): string | null {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).replace(/\D/g, '');
  if ((s.length === 11 || s.length === 13) && s.startsWith('0')) s = s.slice(1);
  return s || null;
}

function normName(s: any): string {
  return String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
}

function getLastSyncIso(entity: string): string | undefined {
  const row = db.prepare(`
    SELECT ts FROM sync_log
    WHERE entity = ? AND status = 'success' AND ts IS NOT NULL
    ORDER BY id DESC LIMIT 1
  `).get(entity) as any;

  let rawTs: string | null = row?.ts ?? null;
  if (!rawTs) {
    const st = db.prepare(`
      SELECT last_success_ts FROM sync_state
      WHERE entity = ? AND last_success_ts IS NOT NULL
    `).get(entity) as any;
    rawTs = st?.last_success_ts ?? null;
  }
  if (!rawTs) return undefined;

  const iso = rawTs.includes('T') ? rawTs : rawTs.replace(' ', 'T') + 'Z';
  const ms = Date.parse(iso) - CFG.overlapMinutes * 60000;
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function getStageHistoryFromIso(): string | undefined {
  const row = db.prepare(`SELECT MAX(changed_at) as maxTs FROM stage_history`).get() as any;
  if (!row?.maxTs) return undefined;
  const raw = String(row.maxTs);
  const iso = raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z';
  const ms = Date.parse(iso) - 15 * 60000;
  if (Number.isNaN(ms)) return undefined;
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function transliterate(text: string): string {
  const ru = 'А-а-Б-б-В-в-Г-г-Д-д-Е-е-Ё-ё-Ж-ж-З-з-И-и-Й-й-К-к-Л-л-М-м-Н-н-О-о-П-п-Р-р-С-с-Т-т-У-у-Ф-ф-Х-х-Ц-ц-Ч-ч-Ш-ш-Щ-щ-Ъ-ъ-Ы-ы-Ь-ь-Э-э-Ю-ю-Я-я'.split('-');
  const en = 'A-a-B-b-V-v-G-g-D-d-E-e-E-e-Zh-zh-Z-z-I-i-Y-y-K-k-L-l-M-m-N-n-O-o-P-p-R-r-S-s-T-t-U-u-F-f-Kh-kh-Ts-ts-Ch-ch-Sh-sh-Sch-sch---Y-y---E-e-Yu-yu-Ya-ya'.split('-');
  let res = '';
  for (let i = 0; i < text.length; i++) {
    const s = text.charAt(i), n = ru.indexOf(s);
    res += (n >= 0) ? en[n] : s;
  }
  return res.toLowerCase().replace(/[^a-z0-9]/g, '.').replace(/\.+/g, '.').replace(/(^\.|\.$)/g, '');
}

function createBaseResolver() {
  const map = new Map<string, number>();
  for (const b of db.prepare('SELECT id, name FROM bases').all() as any[]) {
    const k = normName(b.name);
    if (k && !map.has(k)) map.set(k, b.id);
  }
  const stmtIns = db.prepare('INSERT OR IGNORE INTO bases (name) VALUES (?)');
  const stmtSel = db.prepare('SELECT id FROM bases WHERE name = ?');

  return (segments: any): number | null => {
    if (!Array.isArray(segments) || segments.length === 0) return null;
    for (const seg of segments) {
      const raw = typeof seg === 'string' ? seg : (seg?.name ?? seg?.value ?? '');
      const trimmed = String(raw || '').trim();
      if (!trimmed) continue;
      const k = normName(trimmed);
      if (!k) continue;
      const hit = map.get(k);
      if (hit) return hit;
      stmtIns.run(trimmed);
      const row = stmtSel.get(trimmed) as any;
      if (row?.id) {
        map.set(k, row.id);
        return row.id;
      }
    }
    return null;
  };
}

function createFieldOptionResolver(entity: 'lead' | 'deal') {
  const optMap = new Map<string, Map<string, string>>();
  for (const f of db.prepare('SELECT code, values_json FROM b24_fields WHERE entity = ? AND values_json IS NOT NULL').all(entity) as any[]) {
    try {
      const parsed = JSON.parse(f.values_json);
      const m = new Map<string, string>();
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const id = item?.ID ?? item?.id ?? item?.value;
          const label = item?.VALUE ?? item?.value ?? item?.name;
          if (id != null && label) m.set(String(id).trim(), String(label).trim());
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (v != null) m.set(String(k).trim(), String(v).trim());
        }
      }
      if (m.size) optMap.set(String(f.code), m);
    } catch {  }
  }

  return (fields: any, role: string, fallback: RegExp): string | null => {
    const raw = readField(fields, role, entity, fallback).value;
    if (!raw) return null;
    const m = mappedField(role, entity);
    let dict: Map<string, string> | undefined = m ? optMap.get(m.source_code) : undefined;
    if (!dict && fields) {
      for (const code of Object.keys(fields)) {
        if (fields[code]?.title && fallback.test(fields[code].title) && optMap.has(code)) {
          dict = optMap.get(code);
          break;
        }
      }
    }
    if (!dict) return raw;
    return raw.split(/[,;|]/)
      .map(part => {
        const t = part.trim();
        return dict!.get(t) || t;
      })
      .filter(Boolean)
      .join(', ');
  };
}

function serializeTariffs(products: any): string | null {
  if (!Array.isArray(products) || products.length === 0) return null;
  const clean = products.map((p: any) => String(p ?? '').trim()).filter(Boolean);
  return clean.length ? JSON.stringify(clean) : null;
}

function tariffGroupMap(productTariffs: any): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(productTariffs)) return map;
  for (const raw of productTariffs) {
    const s = String(raw || '').trim();
    const idx = s.indexOf(':');
    if (idx <= 0) continue;
    const grp = s.slice(0, idx).trim();
    const tariff = s.slice(idx + 1).trim();
    if (grp && tariff) map.set(normName(tariff), grp);
  }
  return map;
}

function refreshTmManagers(): void {
  db.prepare(`
    UPDATE deals
    SET tm_manager_id = (SELECT l.manager_id FROM leads l WHERE l.bitrix_lead_id = deals.lead_id)
    WHERE lead_id IS NOT NULL
  `).run();
}

const backfillDaysSql = () => CFG.backfillDays > 0
  ? `AND date(d.created_at) >= date('now', '-${Math.floor(CFG.backfillDays)} days')`
  : '';

const PRODUCTS_BASE_WHERE = `
  d.products_list IS NULL
  AND (d.amount > 0 OR d.product_tariffs IS NOT NULL OR d.stage_semantic IN ('S','P') OR d.stage_semantic IS NULL)
`;

const PRODUCTS_QUEUE_WHERE = `
  ${PRODUCTS_BASE_WHERE}
  AND (d.products_retry_at IS NULL OR d.products_retry_at <= datetime('now'))
`;

function productsPending(): number {
  const row = db.prepare(`
    SELECT COUNT(*) as cnt FROM deals d WHERE ${PRODUCTS_QUEUE_WHERE} ${backfillDaysSql()}
  `).get() as any;
  return row?.cnt || 0;
}
function productsWaitingRetry(): number {
  const row = db.prepare(`
    SELECT COUNT(*) as cnt FROM deals d
    WHERE d.products_list IS NULL AND d.products_retry_at IS NOT NULL AND d.products_retry_at > datetime('now')
  `).get() as any;
  return row?.cnt || 0;
}

export function backfillOkvedFromCache(): number {
  const info = db.prepare(`
    UPDATE deals SET
      okved = (SELECT c.okved FROM companies c WHERE c.inn = deals.inn),
      dadata_enriched = 1
    WHERE deals.inn IS NOT NULL AND deals.inn <> ''
      AND (deals.okved IS NULL OR deals.okved = '')
      AND EXISTS (SELECT 1 FROM companies c
                  WHERE c.inn = deals.inn AND c.okved IS NOT NULL AND c.okved <> '')
  `).run();
  if (info.changes > 0) console.log(`🏭 ОКВЭД из кэша проставлен ${info.changes} сделкам (0 запросов)`);
  return info.changes;
}

export async function syncDealProducts(dealId: number): Promise<'complete' | 'waiting_chatium' | 'not_found'> {
  let afterId: number | null = 0;
  const rows: any[] = [];
  let fieldProducts: any[] = [];
  let productTariffs: any[] = [];
  let complete = true;
  let found = true;
  let pages = 0;

  while (afterId !== null && pages < 20) {
    pages++;
    const data = await apiGet('/products', { entity: 'deal', id: dealId, limit: 500, afterId });
    if (pages === 1) {
      if (data.found === false) {
        found = false;
        break;
      }
      fieldProducts = data.products || [];
      productTariffs = Array.isArray(data.productTariffs) ? data.productTariffs : [];
    }
    rows.push(...(data.productRows || []));
    if (data.productRowsComplete === false) complete = false;

    const next = data.nextAfterId ?? null;
    if (next === null || Number(next) <= Number(afterId)) break;
    afterId = Number(next);
  }

  if (!found) {
    db.prepare('UPDATE deals SET products_list = ?, products_retry_at = NULL WHERE bitrix_deal_id = ?')
      .run('', dealId);
    return 'not_found';
  }

  const grpByTariff = tariffGroupMap(productTariffs);

  const main = db.prepare(`
    SELECT p.id, p.name, p.bitrix_id, p.product_group
    FROM deals d
    LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    LEFT JOIN bases b ON COALESCE(CASE WHEN d.base_source IN ('own_segment', 'lead') OR d.base_source IS NULL THEN d.base_id END, l.base_id) = b.id
    LEFT JOIN products p ON b.main_product_id = p.id
    WHERE d.bitrix_deal_id = ?
  `).get(dealId) as any;

  const isMainProduct = (r: any, resolvedGroup: string | null): boolean => {
    if (!main?.name) return true;
    if (main.bitrix_id && r.productId && Number(r.productId) === Number(main.bitrix_id)) return true;
    if (normName(r.productName) === normName(main.name)) return true;
    if (main.product_group && resolvedGroup && normName(resolvedGroup) === normName(main.product_group)) return true;
    return false;
  };

  db.transaction(() => {
    db.prepare('DELETE FROM deal_products WHERE bitrix_deal_id = ?').run(dealId);
    const insRow = db.prepare(`
      INSERT INTO deal_products
        (bitrix_row_id, bitrix_deal_id, bitrix_product_id, product_name, product_group,
         quantity, price, sum, currency, is_cross_sale)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const upsertProduct = db.prepare(`
      INSERT INTO products (name, bitrix_id, product_group) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        bitrix_id = COALESCE(products.bitrix_id, excluded.bitrix_id),
        product_group = COALESCE(NULLIF(excluded.product_group, ''), products.product_group)
    `);

    let anyCross = 0;
    for (const r of rows) {
      const name = String(r.productName || 'Без названия').trim();
      const group = (r.group && String(r.group).trim()) || grpByTariff.get(normName(name)) || null;
      upsertProduct.run(name, r.productId ?? null, group);
      const cross = isMainProduct(r, group) ? 0 : 1;
      if (cross) anyCross = 1;
      insRow.run(r.id ?? null, dealId, r.productId ?? null, name, group,
        r.quantity ?? 1, r.price ?? 0, r.sum ?? 0, r.currency ?? 'RUB', cross);
    }

    const names = [...new Set(rows.map(r => String(r.productName || '').trim()).filter(Boolean))].join(', ');
    const pf = fieldProducts.find((p: any) => /продукт/i.test(p.title || '')) || fieldProducts[0];
    const retryAt = complete ? null : sqliteUtcAfterMinutes(PRODUCTS_RETRY_MIN);
    const tariffsJson = serializeTariffs(productTariffs);

    db.prepare(`
      UPDATE deals SET
        products_list = ?,
        product_field = COALESCE(?, product_field),
        product_tariffs = COALESCE(?, product_tariffs),
        is_cross_sale = ?,
        products_retry_at = ?
      WHERE bitrix_deal_id = ?
    `).run(
      complete ? names : null,
      pf?.value != null ? String(pf.value) : null,
      tariffsJson,
      anyCross,
      retryAt,
      dealId
    );
  })();

  return complete ? 'complete' : 'waiting_chatium';
}

let productsBusy = false;
export async function syncProductsBackfill(
  limit: number = CFG.productsPerRun,
  errors?: string[],
  opts: { ignoreCooldown?: boolean; ignoreBackfillDays?: boolean; stats?: ProductsBackfillStats } = {}
): Promise<number> {
  if (productsBusy || limit <= 0) {
    if (productsBusy) console.log('⏭️ Догрузка товаров уже выполняется');
    return 0;
  }
  productsBusy = true;
  try {
    const whereSql = opts.ignoreCooldown ? PRODUCTS_BASE_WHERE : PRODUCTS_QUEUE_WHERE;
    const daysSql = opts.ignoreBackfillDays ? '' : backfillDaysSql();
    const deals = db.prepare(`
      SELECT d.bitrix_deal_id FROM deals d
      WHERE ${whereSql} ${daysSql}
      ORDER BY
        (d.products_retry_at IS NOT NULL) ASC,
        (d.product_tariffs IS NOT NULL) DESC,
        (date(d.created_at) >= date('now', '-180 days')) DESC,
        (d.stage_semantic IN ('P', 'S')) DESC,
        d.amount DESC,
        d.bitrix_deal_id DESC
      LIMIT ?
    `).all(limit) as any[];

    if (!deals.length) return 0;

    const st = opts.stats || { complete: 0, waitingChatium: 0, notFound: 0 };
    let done = 0;
    console.log(`📦 Товары: старт догрузки ${deals.length} сделок...`);

    return await runPool(deals, currentConcurrency(), async (d: any) => {
      const outcome = await syncDealProducts(d.bitrix_deal_id);
      if (outcome === 'complete') st.complete++;
      else if (outcome === 'waiting_chatium') st.waitingChatium++;
      else if (outcome === 'not_found') st.notFound++;
      done++;
      if (done % 50 === 0 || done === deals.length) {
        console.log(`📦 Товары: ${done}/${deals.length} (готово: ${st.complete}, ждут Chatium: ${st.waitingChatium}, нет в API: ${st.notFound})`);
      }
    }, errors);
  } finally { productsBusy = false; }
}

const targetedProducts = {
  running: false,
  total: 0,
  done: 0,
  complete: 0,
  waitingChatium: 0,
  notFound: 0,
  errors: 0
};

async function runTargetedProducts(ids: number[]): Promise<void> {
  if (targetedProducts.running || !ids.length) return;
  const t0 = Date.now();
  targetedProducts.running = true;
  targetedProducts.total = ids.length;
  targetedProducts.done = 0;
  targetedProducts.complete = 0;
  targetedProducts.waitingChatium = 0;
  targetedProducts.notFound = 0;
  targetedProducts.errors = 0;

  console.log(`🎯 Точечная догрузка товаров с экрана: ${ids.length} сделок...`);
  const errs: string[] = [];
  try {
    await runPool(ids, Math.max(2, Math.min(6, currentConcurrency())), async (dealId) => {
      const outcome = await syncDealProducts(dealId);
      if (outcome === 'complete') targetedProducts.complete++;
      else if (outcome === 'waiting_chatium') targetedProducts.waitingChatium++;
      else if (outcome === 'not_found') targetedProducts.notFound++;
      targetedProducts.done++;
      if (targetedProducts.done % 25 === 0 || targetedProducts.done === ids.length) {
        console.log(`🎯 Товары (экран): ${targetedProducts.done}/${ids.length} (готово: ${targetedProducts.complete}, ждут Chatium: ${targetedProducts.waitingChatium}, нет в API: ${targetedProducts.notFound})`);
      }
    }, errs);
    targetedProducts.errors = errs.length;
    backfillOkvedFromCache();
    await runEntityLinks({ leadProducts: 0, nameMatch: 0 });
    logSync('recalc', 'success', targetedProducts.complete, Date.now() - t0,
      `точечная догрузка товаров: ${targetedProducts.complete}/${ids.length}`);
    console.log(`✅ Точечная догрузка завершена: готово ${targetedProducts.complete}, ждут Chatium ${targetedProducts.waitingChatium}, ошибок ${errs.length}`);
  } finally {
    targetedProducts.running = false;
  }
}

export async function syncCalls(force: boolean = false): Promise<number> {
  const t0 = Date.now();
  const entity = 'calls';
  try {
    const updatedFrom = force ? undefined : getLastSyncIso(entity);
    console.log(`📞 Звонки: ${updatedFrom ? `изменения с ${updatedFrom}` : 'полная загрузка'}...`);
    let processed = 0, dataComplete = false;
    let afterId: number | null = 0;

    const resolveBase = createBaseResolver();
    const stmt = db.prepare(`
      INSERT INTO calls (
        bitrix_call_id, manager_id, responsible_name, direction, duration_seconds, started_at,
        owner_type, owner_id, company_id, company_ids, inn, deal_ids, lead_ids, segments,
        base_id, primary_lead_id, primary_deal_id,
        completed, status, missed_call, ended_at, provider_id, updated_at,
        duration_source, duration_confirmed
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'interval', 0)
      ON CONFLICT(bitrix_call_id) DO UPDATE SET
        manager_id = excluded.manager_id,
        responsible_name = COALESCE(excluded.responsible_name, calls.responsible_name),
        direction = excluded.direction,
        duration_seconds = excluded.duration_seconds,
        started_at = excluded.started_at,
        owner_type = excluded.owner_type,
        owner_id = excluded.owner_id,
        company_id = COALESCE(excluded.company_id, calls.company_id),
        company_ids = COALESCE(excluded.company_ids, calls.company_ids),
        inn = COALESCE(excluded.inn, calls.inn),
        deal_ids = COALESCE(excluded.deal_ids, calls.deal_ids),
        lead_ids = COALESCE(excluded.lead_ids, calls.lead_ids),
        segments = COALESCE(excluded.segments, calls.segments),
        base_id = COALESCE(excluded.base_id, calls.base_id),
        primary_lead_id = COALESCE(excluded.primary_lead_id, calls.primary_lead_id),
        primary_deal_id = COALESCE(excluded.primary_deal_id, calls.primary_deal_id),
        completed = excluded.completed,
        status = excluded.status,
        missed_call = excluded.missed_call,
        ended_at = excluded.ended_at,
        provider_id = excluded.provider_id,
        updated_at = excluded.updated_at,
        duration_source = 'interval',
        duration_confirmed = 0
    `);
    const tri = (v: any) => (v === null || v === undefined ? null : (v ? 1 : 0));
    const jsonArr = (v: any) => (Array.isArray(v) && v.length ? JSON.stringify(v) : null);

    while (afterId !== null) {
      const data = await apiGet('/calls', { limit: 500, afterId, updatedFrom });
      dataComplete = data.dataComplete === true;
      const chunk = data.calls || [];
      if (chunk.length === 0) break;
      db.transaction((calls: any[]) => {
        for (const call of calls) {
          const startTime = call.startTime ? new Date(call.startTime).getTime() : 0;
          const endTime = call.endTime ? new Date(call.endTime).getTime() : startTime;
          const dur = startTime ? Math.max(0, Math.round((endTime - startTime) / 1000)) : 0;

          const ownerType = call.owner?.type ?? null;
          const ownerId = call.owner?.id ?? null;
          const leadIds = Array.isArray(call.leadIds) ? call.leadIds : [];
          const dealIds = Array.isArray(call.dealIds) ? call.dealIds : [];

          const primaryLeadId = ownerType === 'lead' && ownerId
            ? Number(ownerId)
            : (leadIds.length ? Number(leadIds[0]) : null);
          const primaryDealId = ownerType === 'deal' && ownerId
            ? Number(ownerId)
            : (dealIds.length ? Number(dealIds[0]) : null);
          const baseId = resolveBase(call.segments);

          const info = stmt.run(
            call.id,
            call.responsibleId ?? null,
            call.responsibleName ?? null,
            call.direction ?? null,
            dur,
            call.startTime ?? null,
            ownerType,
            ownerId,
            call.companyId ?? null,
            jsonArr(call.companyIds),
            normalizeInn(call.inn),
            jsonArr(dealIds),
            jsonArr(leadIds),
            jsonArr(call.segments),
            baseId,
            Number.isFinite(primaryLeadId) ? primaryLeadId : null,
            Number.isFinite(primaryDealId) ? primaryDealId : null,
            tri(call.completed),
            call.status ?? null,
            tri(call.missedCall),
            call.endTime ?? null,
            call.providerId ?? null,
            call.updatedAt ?? null
          );
          if (info.changes > 0) processed++;
        }
      })(chunk);
      afterId = data.nextAfterId ?? null;
    }

    logSync(entity, 'success', processed, Date.now() - t0, `dataComplete=${dataComplete}`);
    setSyncState(entity, dataComplete);
    console.log(`✅ Звонки: ${processed}`);
    return processed;
  } catch (e: any) {
    logSync(entity, 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Звонки:', e.message);
    return 0;
  }
}

export async function syncLeads(force: boolean = false): Promise<number> {
  const t0 = Date.now();
  const entity = 'leads';
  try {
    const updatedFrom = force ? undefined : getLastSyncIso(entity);
    console.log(`🎯 Лиды: ${updatedFrom ? `изменения с ${updatedFrom}` : 'полная загрузка'}...`);
    let processed = 0, dataComplete = false;
    let afterId: number | null = 0;

    const resolveBase = createBaseResolver();
    const resolveProductField = createFieldOptionResolver('lead');
    const stmtLead = db.prepare(`
      INSERT INTO leads (bitrix_lead_id, inn, status_id, status_semantic, manager_id, segmentation, base_id,
                         is_quality, is_lpr_talked, is_lpr_interested, is_callback, is_dumping,
                         refusal_reason_id, created_at, last_activity_at,
                         title, company_id, company_title, is_converted, is_return_customer,
                         status_changed_at, closed_at, source_id, source_name, region_name, city_name,
                         product_field, product_tariffs, updated_at, quality_source, segments_multiple, manager_name)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bitrix_lead_id) DO UPDATE SET
        inn = COALESCE(excluded.inn, leads.inn),
        status_id = excluded.status_id, status_semantic = excluded.status_semantic,
        manager_id = excluded.manager_id, segmentation = excluded.segmentation,
        base_id = COALESCE(excluded.base_id, leads.base_id),
        is_quality = excluded.is_quality,
        is_lpr_talked = excluded.is_lpr_talked,
        is_lpr_interested = excluded.is_lpr_interested,
        is_callback = excluded.is_callback,
        is_dumping = excluded.is_dumping,
        refusal_reason_id = COALESCE(excluded.refusal_reason_id, leads.refusal_reason_id),
        last_activity_at = excluded.last_activity_at,
        title = excluded.title, company_id = excluded.company_id, company_title = excluded.company_title,
        is_converted = excluded.is_converted, is_return_customer = excluded.is_return_customer,
        status_changed_at = excluded.status_changed_at, closed_at = excluded.closed_at,
        source_id = excluded.source_id, source_name = excluded.source_name,
        region_name = excluded.region_name, city_name = excluded.city_name,
        product_field = COALESCE(excluded.product_field, leads.product_field),
        product_tariffs = COALESCE(excluded.product_tariffs, leads.product_tariffs),
        updated_at = excluded.updated_at, quality_source = excluded.quality_source,
        segments_multiple = excluded.segments_multiple,
        manager_name = COALESCE(excluded.manager_name, leads.manager_name)
    `);

    const stmtReasonInsert = db.prepare('INSERT OR IGNORE INTO refusal_reasons (name) VALUES (?)');
    const stmtReasonSelect = db.prepare('SELECT id FROM refusal_reasons WHERE name = ?');

    while (afterId !== null) {
      const data = await apiGet('/leads', { limit: 200, fields: 'yes', products: 'yes', afterId, updatedFrom });
      dataComplete = data.dataComplete === true;
      const chunk = data.leads || [];
      if (chunk.length === 0) break;

      db.transaction((leads: any[]) => {
        for (const lead of leads) {
          const statusId = lead.status?.id ?? null;
          const statusSemantic = lead.status?.semantic ?? null;
          const quality = resolveLeadQuality(lead);
          const isLprTalked = resolveLeadFlag(lead, 'lead_talked');
          const isLprInterested = resolveLeadFlag(lead, 'lead_lpr_interested');
          const isCallback = resolveLeadFlag(lead, 'lead_callback', /перезвон|callback/i);
          const isDumping = resolveLeadFlag(lead, 'lead_dumping', /демпинг/i);

          const segmentsArr = Array.isArray(lead.segments) ? lead.segments : [];
          const segmentsStr = segmentsArr.length ? JSON.stringify(segmentsArr) : null;
          const segmentsMultiple = segmentsArr.length > 1 ? 1 : 0;
          const baseId = resolveBase(segmentsArr);

          const reason = readField(lead.fields, 'lead_refusal_field', 'lead', /отказ|причин|почему/i);
          let rawReasonText = reason.value;
          if (!rawReasonText && statusSemantic === 'F' && lead.status?.name) {
            const sName = lead.status.name;
            if (!['Некачественный лид', 'Провал', 'Junk'].includes(sName)) rawReasonText = sName;
          }
          let refusalReasonId = null;
          if (rawReasonText) {
            const trimmed = rawReasonText.trim();
            stmtReasonInsert.run(trimmed);
            const row = stmtReasonSelect.get(trimmed) as any;
            if (row) refusalReasonId = row.id;
          }

          const productField = resolveProductField(lead.fields, 'lead_product_field', /продукт|наименование товаров/i);
          const productTariffs = serializeTariffs(lead.products);
          const lastActivity = lead.lastActivityAt || lead.updatedAt || lead.createdAt || null;

          const info = stmtLead.run(
            lead.id, normalizeInn(lead.inn), statusId, statusSemantic,
            lead.assignedById ?? null, segmentsStr, baseId,
            quality.isQuality, isLprTalked, isLprInterested, isCallback, isDumping,
            refusalReasonId, lead.createdAt ?? null, lastActivity,
            lead.title ?? null, lead.companyId ?? null, lead.companyTitle ?? null,
            lead.isConverted ? 1 : 0, lead.isReturnCustomer ? 1 : 0,
            lead.statusChangedAt ?? null, lead.closedAt ?? null,
            lead.source?.id ?? null, lead.source?.name ?? null,
            lead.region?.name ?? null, lead.city?.name ?? null,
            productField, productTariffs, lead.updatedAt ?? null, quality.source, segmentsMultiple,
            lead.assignedByName ?? null
          );
          if (info.changes > 0) processed++;
        }
      })(chunk);
      afterId = data.nextAfterId ?? null;
    }

    refreshTmManagers();
    logSync(entity, 'success', processed, Date.now() - t0, `dataComplete=${dataComplete}`);
    setSyncState(entity, dataComplete);
    console.log(`✅ Лиды: ${processed}`);
    return processed;
  } catch (e: any) {
    logSync(entity, 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Лиды:', e.message);
    return 0;
  }
}

export async function syncDeals(force: boolean = false, productsLimit: number = BG_PRODUCTS_PER_RUN): Promise<number> {
  const t0 = Date.now();
  const entity = 'deals';
  try {
    const updatedFrom = force ? undefined : getLastSyncIso(entity);
    console.log(`💼 Сделки: ${updatedFrom ? `изменения с ${updatedFrom}` : 'полная загрузка'}...`);
    let processed = 0, dataComplete = false;
    let afterId: number | null = 0;

    const resolveBase = createBaseResolver();
    const resolveProductField = createFieldOptionResolver('deal');
    const stmtCacheGet = db.prepare('SELECT okved FROM companies WHERE inn = ?');
    const stmt = db.prepare(`
      INSERT INTO deals (
        bitrix_deal_id, lead_id, manager_id, inn, company_title, tm_mark,
        category_id, category_name, stage_id, stage_name, stage_semantic,
        product_field, product_tariffs, amount, created_at, stage_changed_at, last_activity_at,
        okved, dadata_enriched,
        title, company_id, currency, closed, source_id, source_name, region_name, city_name,
        segments, base_id, planned_close_date, updated_at, tm_manager_id, payment_confirmed, manager_name, inn_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(bitrix_deal_id) DO UPDATE SET
        lead_id = COALESCE(excluded.lead_id, deals.lead_id),
        manager_id = COALESCE(excluded.manager_id, deals.manager_id),
        inn = COALESCE(excluded.inn, deals.inn),
        company_title = COALESCE(excluded.company_title, deals.company_title),
        tm_mark = CASE WHEN excluded.tm_mark = 1 THEN 1 ELSE deals.tm_mark END,
        category_id = excluded.category_id, category_name = excluded.category_name,
        stage_id = excluded.stage_id, stage_name = excluded.stage_name, stage_semantic = excluded.stage_semantic,
        product_field = COALESCE(excluded.product_field, deals.product_field),
        product_tariffs = COALESCE(excluded.product_tariffs, deals.product_tariffs),
        amount = excluded.amount,
        stage_changed_at = COALESCE(excluded.stage_changed_at, deals.stage_changed_at),
        last_activity_at = excluded.last_activity_at,
        okved = COALESCE(excluded.okved, deals.okved),
        dadata_enriched = CASE WHEN excluded.okved IS NOT NULL THEN 1 ELSE deals.dadata_enriched END,
        title = excluded.title, company_id = excluded.company_id, currency = excluded.currency,
        closed = excluded.closed, source_id = excluded.source_id, source_name = excluded.source_name,
        region_name = excluded.region_name, city_name = excluded.city_name,
        segments = COALESCE(excluded.segments, deals.segments),
        base_id = COALESCE(excluded.base_id, deals.base_id),
        planned_close_date = excluded.planned_close_date, updated_at = excluded.updated_at,
        tm_manager_id = COALESCE(excluded.tm_manager_id, deals.tm_manager_id),
        manager_name = COALESCE(excluded.manager_name, deals.manager_name),
        inn_source = CASE WHEN excluded.inn IS NOT NULL THEN 'crm' ELSE deals.inn_source END,
        products_list = CASE
          WHEN excluded.stage_id IS NOT deals.stage_id OR excluded.amount IS NOT deals.amount THEN NULL
          ELSE deals.products_list
        END
    `);

    while (afterId !== null) {
      const data = await apiGet('/deals', { limit: 200, fields: 'yes', products: 'yes', afterId, updatedFrom });
      dataComplete = data.dataComplete === true;
      const chunk = data.deals || [];
      if (chunk.length === 0) break;

      db.transaction((deals: any[]) => {
        for (const deal of deals) {
          const inn = normalizeInn(deal.inn);
          const cached = inn ? stmtCacheGet.get(inn) as any : null;
          const okved = cached?.okved ?? null;
          const tmMark = resolveTmMark(deal);
          const productField = resolveProductField(deal.fields, 'deal_product_field', /продукт|наименование товаров/i);
          const productTariffs = serializeTariffs(deal.products);
          const lastActivity = deal.lastActivityAt || deal.updatedAt || deal.createdAt || null;
          const segmentsArr = Array.isArray(deal.segments) ? deal.segments : [];
          const baseId = resolveBase(segmentsArr);

          const info = stmt.run(
            deal.id, deal.leadId ?? null, deal.assignedById ?? null, inn,
            deal.companyTitle ?? null, tmMark,
            deal.category?.id ?? 0, deal.category?.name ?? 'Общая воронка',
            deal.stage?.id ?? null, deal.stage?.name ?? null, deal.stage?.semantic ?? null,
            productField, productTariffs, deal.amount ?? 0,
            deal.createdAt ?? null, deal.stageChangedAt ?? null, lastActivity,
            okved, okved ? 1 : 0,
            deal.title ?? null, deal.companyId ?? null, deal.currency ?? null, deal.closed ? 1 : 0,
            deal.source?.id ?? null, deal.source?.name ?? null,
            deal.region?.name ?? null, deal.city?.name ?? null,
            segmentsArr.length ? JSON.stringify(segmentsArr) : null,
            baseId,
            deal.plannedCloseDate ?? null, deal.updatedAt ?? null,
            null, 0,
            deal.assignedByName ?? null,
            inn ? 'crm' : null
          );
          if (info.changes > 0) processed++;
        }
      })(chunk);
      afterId = data.nextAfterId ?? null;
    }

    refreshTmManagers();

    const productErrors: string[] = [];
    const dadataErrors: string[] = [];
    const pStats: ProductsBackfillStats = { complete: 0, waitingChatium: 0, notFound: 0 };
    const [productsDone, dadataDone] = await Promise.all([
      syncProductsBackfill(productsLimit, productErrors, { stats: pStats }),
      enrichPendingInns(Math.min(CFG.dadataPerRun, 250), dadataErrors)
    ]);
    const okvedCached = backfillOkvedFromCache();

    logSync(entity, 'success', processed, Date.now() - t0,
      `dataComplete=${dataComplete}; товаров: ${productsDone} (готово ${pStats.complete}, ждут Chatium ${pStats.waitingChatium}); ИНН: ${dadataDone}; ОКВЭД из кэша: ${okvedCached}; ` +
      `осталось товаров: ${productsPending()} (ждут кулдаун: ${productsWaitingRetry()}), ИНН: ${dadataPending()}; ` +
      `ошибок товаров: ${productErrors.length}, ИНН: ${dadataErrors.length}`);
    setSyncState(entity, dataComplete);
    console.log(`✅ Сделки: ${processed}, товары: ${productsDone} (готово: ${pStats.complete}, ждут Chatium: ${pStats.waitingChatium}), Dadata: ${dadataDone}, ОКВЭД-кэш: ${okvedCached}`);
    return processed + pStats.complete;
  } catch (e: any) {
    logSync(entity, 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Сделки:', e.message);
    return 0;
  }
}

let stageHistoryBusy = false;
export async function syncStageHistory(force: boolean = false): Promise<number> {
  if (stageHistoryBusy) { console.log('⏭️ Синхронизация истории стадий уже идёт'); return 0; }
  stageHistoryBusy = true;
  const t0 = Date.now();
  const entity = 'stage_history';
  let processed = 0, dataComplete = false;
  try {
    const from = force ? undefined : getStageHistoryFromIso();
    console.log(`📜 История стадий: ${from ? `с ${from}` : 'полная загрузка'}...`);
    let afterId: string | undefined = undefined;
    let pageLimit = 100;

    const stmt = db.prepare(`
      INSERT INTO stage_history (
        id, entity, entity_id, kind,
        from_stage_id, from_stage_name,
        to_stage_id, to_stage_name, to_semantic,
        changed_at, changed_by_id, changed_by_name
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        from_stage_id = excluded.from_stage_id,
        from_stage_name = excluded.from_stage_name,
        to_stage_id = excluded.to_stage_id,
        to_stage_name = excluded.to_stage_name,
        to_semantic = excluded.to_semantic,
        changed_at = excluded.changed_at,
        changed_by_id = excluded.changed_by_id,
        changed_by_name = excluded.changed_by_name
    `);

    while (true) {
      let data: any;
      try {
        data = await apiGet('/deals~stage-history', { limit: pageLimit, afterId, from });
      } catch (e: any) {
        if (pageLimit > 50) {
          await new Promise(r => setTimeout(r, 2500));
          pageLimit = 50;
          data = await apiGet('/deals~stage-history', { limit: pageLimit, afterId, from });
        } else {
          throw e;
        }
      }

      dataComplete = data.dataComplete === true;
      const chunk = data.stageHistory || [];
      if (chunk.length === 0) break;

      db.transaction((rows: any[]) => {
        for (const h of rows) {
          const eid = Number(h?.entityId);
          if (!h?.id || !h?.entity || !Number.isFinite(eid)) continue;
          const changedBy = h.changedById != null && Number.isFinite(Number(h.changedById))
            ? Number(h.changedById)
            : null;
          const info = stmt.run(
            String(h.id),
            String(h.entity),
            eid,
            h.kind ?? null,
            h.from?.id != null ? String(h.from.id) : null,
            h.from?.name ?? null,
            h.to?.id != null ? String(h.to.id) : null,
            h.to?.name ?? null,
            h.to?.semantic ?? null,
            h.changedAt ?? null,
            changedBy,
            h.changedByName ?? null
          );
          if (info.changes > 0) processed++;
        }
      })(chunk);

      if (!data.nextAfterId) break;
      afterId = String(data.nextAfterId);
    }

    logSync(entity, 'success', processed, Date.now() - t0, `dataComplete=${dataComplete}`);
    setSyncState(entity, dataComplete);
    console.log(`✅ История стадий: ${processed}`);
    return processed;
  } catch (e: any) {
    if (processed > 0) {
      logSync(entity, 'success', processed, Date.now() - t0, `частично (${processed}): ${e.message}`);
      console.warn(`⚠️ История стадий: частично сохранено ${processed} (${e.message})`);
      return processed;
    }
    const hasRows = ((db.prepare('SELECT 1 FROM stage_history LIMIT 1').get() as any) != null);
    if (hasRows && String(e.message || '').includes('500')) {
      console.warn('⚠️ История стадий: временный HTTP 500 на стороне API интеграции, догрузится в следующем цикле');
      return 0;
    }
    logSync(entity, 'error', 0, Date.now() - t0, e.message);
    console.error('❌ История стадий:', e.message);
    return 0;
  } finally {
    stageHistoryBusy = false;
  }
}

export async function syncSegments(): Promise<number> {
  const t0 = Date.now();
  try {
    const data = await apiGet('/segments');
    const segments = data.segments || [];
    const stmtSegment = db.prepare(`
      INSERT INTO segments (name, entity) VALUES (?, ?)
      ON CONFLICT(name) DO UPDATE SET entity = excluded.entity
    `);
    const stmtBase = db.prepare('INSERT OR IGNORE INTO bases (name) VALUES (?)');
    db.transaction((list: any[]) => {
      for (const seg of list) {
        if (!seg.name) continue;
        stmtSegment.run(seg.name, seg.entity ?? null);
        stmtBase.run(seg.name);
      }
    })(segments);
    logSync('segments', 'success', segments.length, Date.now() - t0, '');
    setSyncState('segments', true);
    console.log(`✅ Сегменты: ${segments.length}`);
    return segments.length;
  } catch (e: any) {
    logSync('segments', 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Сегменты:', e.message);
    return 0;
  }
}

export async function autoSyncUsers(): Promise<void> {
  const t0 = Date.now();
  try {
    const data = await apiGet('/users');
    const defaultPassword = process.env.DEFAULT_USER_PASSWORD || 'crm12345';
    if (!process.env.DEFAULT_USER_PASSWORD) {
      console.warn('⚠️ DEFAULT_USER_PASSWORD не задан — новые учётки создаются с паролем по умолчанию');
    }
    const hash = await bcrypt.hash(defaultPassword, 10);
    const checkBitrixId = db.prepare('SELECT id FROM users WHERE bitrix_id = ?');
    const checkLogin = db.prepare('SELECT id FROM users WHERE login = ?');
    const insertUser = db.prepare(`
      INSERT INTO users (bitrix_id, login, password_hash, role, qualification)
      VALUES (?, ?, ?, ?, NULL)
    `);

    let added = 0;
    db.transaction((usersList: any[]) => {
      for (const u of usersList) {
        if (!u.id || checkBitrixId.get(u.id)) continue;
        let baseName = u.name ? transliterate(u.name) : '';
        if (!baseName) baseName = `user_${u.id}`;
        let login = baseName;
        if (checkLogin.get(login)) login = `${login}.${u.id}`;
        insertUser.run(u.id, login, hash, 'MANAGER');
        added++;
      }
    })(data.users || []);

    const info = db.prepare(`
      INSERT INTO users (bitrix_id, login, password_hash, role, qualification)
      SELECT DISTINCT manager_id, 'system_bot_' || manager_id, ?, 'MANAGER', NULL
      FROM (
        SELECT manager_id FROM leads WHERE manager_id IS NOT NULL
        UNION SELECT manager_id FROM deals WHERE manager_id IS NOT NULL
        UNION SELECT manager_id FROM calls WHERE manager_id IS NOT NULL
      )
      WHERE manager_id NOT IN (SELECT bitrix_id FROM users WHERE bitrix_id IS NOT NULL)
    `).run(hash);

    if (added > 0 || info.changes > 0) {
      console.log(`✅ Сотрудники: из API ${added}, системных ${info.changes}`);
      logSync('users', 'success', added + info.changes, Date.now() - t0, `из API: ${added}, системных: ${info.changes}`);
    }
  } catch (e: any) {
    logSync('users', 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Сотрудники:', e.message);
  }
}

export function calculateDailyStats(): void {
  const IMP = importStatusSql('l.status_id');
  const PAY = paymentStageSql('d');
  const EXACT_BASE = `COALESCE(CASE WHEN d.base_source IN ('own_segment', 'lead') OR d.base_source IS NULL THEN d.base_id END, l.base_id, 0)`;

  db.transaction(() => {
    db.prepare('DELETE FROM daily_stats').run();

    db.prepare(`
      INSERT INTO daily_stats (date, manager_id, base_id, product_id, work_type, total_calls, valid_conversations)
      SELECT ${localDate('c.started_at')}, c.manager_id,
        COALESCE(l.base_id, CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END, l2.base_id, c.base_id, 0),
        COALESCE(b.main_product_id, 0), 'primary',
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
      LEFT JOIN bases b ON b.id = COALESCE(l.base_id, CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END, l2.base_id, c.base_id, 0)
      WHERE c.manager_id IS NOT NULL AND c.direction = 'outgoing' AND c.started_at IS NOT NULL
      GROUP BY ${localDate('c.started_at')}, c.manager_id,
               COALESCE(l.base_id, CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END, l2.base_id, c.base_id, 0),
               COALESCE(b.main_product_id, 0)
    `).run();

    db.prepare(`
      INSERT INTO daily_stats (date, manager_id, base_id, product_id, work_type, unique_leads, quality_leads, transfers)
      SELECT ${localDate('l.created_at')}, l.manager_id, COALESCE(l.base_id, 0),
        COALESCE(l.product_id, b.main_product_id, 0), 'primary',
        SUM(CASE WHEN NOT ${IMP} THEN 1 ELSE 0 END),
        SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END),
        SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END)
      FROM leads l
      LEFT JOIN bases b ON l.base_id = b.id
      WHERE l.manager_id IS NOT NULL AND l.created_at IS NOT NULL
      GROUP BY ${localDate('l.created_at')}, l.manager_id, COALESCE(l.base_id, 0),
               COALESCE(l.product_id, b.main_product_id, 0)
      ON CONFLICT(date, manager_id, base_id, product_id, work_type) DO UPDATE SET
        unique_leads = excluded.unique_leads, quality_leads = excluded.quality_leads, transfers = excluded.transfers
    `).run();

    db.prepare(`
      INSERT INTO daily_stats (date, manager_id, base_id, product_id, work_type, paid_deals, amount_sum)
      SELECT ${localDate('COALESCE(d.stage_changed_at, d.created_at)')},
        COALESCE(d.tm_manager_id, l.manager_id, d.manager_id),
        ${EXACT_BASE},
        COALESCE(d.actual_product_id, d.product_id, b.main_product_id, 0), 'primary',
        COUNT(d.id), SUM(d.amount)
      FROM deals d
      LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      LEFT JOIN bases b ON b.id = ${EXACT_BASE}
      WHERE COALESCE(d.tm_manager_id, l.manager_id, d.manager_id) IS NOT NULL
        AND COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL
        AND ${PAY}
      GROUP BY ${localDate('COALESCE(d.stage_changed_at, d.created_at)')},
               COALESCE(d.tm_manager_id, l.manager_id, d.manager_id),
               ${EXACT_BASE},
               COALESCE(d.actual_product_id, d.product_id, b.main_product_id, 0)
      ON CONFLICT(date, manager_id, base_id, product_id, work_type) DO UPDATE SET
        paid_deals = excluded.paid_deals, amount_sum = excluded.amount_sum
    `).run();
  })();
  console.log('📊 Агрегаты пересчитаны');
}

let syncRunning = false;
export async function runBackgroundSync(): Promise<void> {
  if (syncRunning || turbo.running) { console.log('⏭️ Синхронизация уже идёт'); return; }
  syncRunning = true;
  resetApiStats();
  resetDadataStats();
  console.log('🔄 Фоновая синхронизация...');
  try {
    await syncDictionaries();
    await syncFields();
    await autoSyncUsers();
    await syncSegments();
    const c = await syncCalls();
    const l = await syncLeads();
    const d = await syncDeals(false, BG_PRODUCTS_PER_RUN);
    const sh = await syncStageHistory();
    await syncOkvedNames();

    const changed = c + l + d + sh;
    const statsCount = (db.prepare('SELECT COUNT(*) cnt FROM daily_stats').get() as any)?.cnt || 0;
    if (changed > 0 || statsCount === 0) {
      await runEntityLinks();
      calculateDailyStats();
    } else {
      console.log('⚡ Новых изменений нет — пересчёт агрегатов пропущен');
    }

    logSync('cycle', 'success', changed, 0, apiStatsText());
    console.log('✅ Фоновая синхронизация завершена ·', apiStatsText());
  } catch (e: any) {
    logSync('cycle', 'error', 0, 0, e.message);
    console.error('❌ Фоновая синхронизация:', e.message);
  } finally { syncRunning = false; }
}

const turbo = {
  running: false,
  startedAt: null as string | null,
  finishedAt: null as string | null,
  rounds: 0,
  productsDone: 0,
  dadataDone: 0,
  okvedNamed: 0,
  okvedCached: 0,
  linksDone: 0,
  productsPending: 0,
  productsRetry: 0,
  dadataPending: 0,
  errors: 0,
  lastError: ''
};

async function runTurbo(opts: { deals?: boolean; rounds?: number; minutes?: number; products?: number; dadata?: number } = {}) {
  if (turbo.running) return;
  const rounds = Math.max(1, Math.min(200, opts.rounds || 40));
  const deadline = Date.now() + Math.max(1, Math.min(240, opts.minutes || 40)) * 60000;
  const productsBatch = Math.max(1, opts.products || 1000);
  const dadataBatch = Math.max(1, opts.dadata || CFG.dadataPerRun);

  turbo.running = true;
  turbo.startedAt = new Date().toISOString();
  turbo.finishedAt = null;
  turbo.rounds = 0; turbo.productsDone = 0; turbo.dadataDone = 0;
  turbo.okvedNamed = 0; turbo.okvedCached = 0; turbo.linksDone = 0;
  turbo.errors = 0; turbo.lastError = '';
  resetApiStats(); resetDadataStats();
  console.log(`🚀 ТУРБО: до ${rounds} раундов, товары ${productsBatch}/раунд, ИНН ${dadataBatch}/раунд (параллельно)`);

  try {
    if (opts.deals) {
      await syncDictionaries();
      await syncFields();
      await autoSyncUsers();
      await syncSegments();
      await syncCalls();
      await syncLeads();
      await syncDeals(false, productsBatch);
      await syncStageHistory();
    }
    for (let round = 1; round <= rounds && Date.now() < deadline; round++) {
      turbo.rounds = round;
      const errors: string[] = [];
      const [named, p, d] = await Promise.all([
        syncOkvedNames(1000),
        syncProductsBackfill(productsBatch, errors),
        enrichPendingInns(dadataBatch, errors)
      ]);
      const cached = backfillOkvedFromCache();
      const links = await runEntityLinks({ leadProducts: 500, nameMatch: 200 });
      turbo.okvedNamed += named; turbo.productsDone += p; turbo.dadataDone += d;
      turbo.okvedCached += cached; turbo.linksDone += (links?.leadProducts || 0);
      turbo.errors += errors.length;
      turbo.productsPending = productsPending();
      turbo.productsRetry = productsWaitingRetry();
      turbo.dadataPending = dadataPending();
      console.log(`🚀 Раунд ${round}: ОКВЭД-имена +${named}, ОКВЭД-кэш +${cached}, товары +${p}, ИНН +${d}; ` +
        `осталось ${turbo.productsPending} (+${turbo.productsRetry} на кулдауне) / ${turbo.dadataPending}`);
      if (p === 0 && d === 0 && named === 0 && !links?.leadProducts) break;
      if (dadataLeftToday() <= 0 && p === 0 && named === 0) break;
    }
    calculateDailyStats();
    logSync('turbo', 'success', turbo.productsDone + turbo.dadataDone + turbo.okvedNamed,
      turbo.startedAt ? Date.now() - Date.parse(turbo.startedAt) : 0,
      `раундов: ${turbo.rounds}; ОКВЭД-имена: ${turbo.okvedNamed}; ОКВЭД-кэш: ${turbo.okvedCached}; ` +
      `товаров: ${turbo.productsDone}; ИНН: ${turbo.dadataDone}; продуктов лидов: ${turbo.linksDone}; ` +
      `ошибок: ${turbo.errors}; ${apiStatsText()}`);
    console.log('✅ ТУРБО завершён');
  } catch (e: any) {
    turbo.lastError = e.message;
    logSync('turbo', 'error', 0, 0, e.message);
    console.error('❌ ТУРБО:', e.message);
  } finally {
    turbo.productsPending = productsPending();
    turbo.productsRetry = productsWaitingRetry();
    turbo.dadataPending = dadataPending();
    turbo.finishedAt = new Date().toISOString();
    turbo.running = false;
  }
}

export function registerSyncRoutes(app: Express, authenticateToken: any): void {
  const admin = (req: any, res: any, next: any) => {
    const role = req.scope?.role || req.user?.role;
    if (!role) return res.status(401).json({ error: 'Нет токена доступа' });
    if (role !== 'DIRECTOR') return res.status(403).json({ error: 'Действие доступно только администратору' });
    next();
  };
  const canManage = (req: any, res: any, next: any) => {
    const role = req.scope?.role || req.user?.role;
    if (!role) return res.status(401).json({ error: 'Нет токена доступа' });
    if (role !== 'DIRECTOR' && role !== 'HEAD_OF_DEPT') {
      return res.status(403).json({ error: 'Недостаточно прав' });
    }
    next();
  };

  let cachedUsers: any = null;
  let cacheTime = 0;
  const CACHE_LIFETIME_MS = 60 * 60 * 1000;

  app.get('/api/bitrix-users', authenticateToken, canManage, async (req: any, res: any) => {
    const now = Date.now();
    if (cachedUsers && (now - cacheTime < CACHE_LIFETIME_MS)) return res.json(cachedUsers);
    try {
      const data = await apiGet('/users');
      cachedUsers = (data.users || []).map((u: any) => ({ id: u.id, name: u.name || 'Без имени' }));
      cacheTime = now;
      res.json(cachedUsers);
    } catch {
      res.status(500).json({ error: 'Ошибка загрузки из API' });
    }
  });

  app.get('/api/calls-test', authenticateToken, admin, async (req: any, res: any) => {
    try { res.json(await apiGet('/calls', { limit: 5 })); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/sync-calls', authenticateToken, admin, (req: any, res: any) => {
    res.json({ message: 'Синхронизация звонков запущена в фоне.' });
    syncCalls(req.query.force === 'true').then(n => { if (n > 0) calculateDailyStats(); });
  });

  app.get('/api/sync-leads', authenticateToken, admin, (req: any, res: any) => {
    res.json({ message: 'Синхронизация лидов запущена в фоне.' });
    syncLeads(req.query.force === 'true').then(async n => { await runEntityLinks(); if (n > 0) calculateDailyStats(); });
  });

  app.get('/api/sync-deals', authenticateToken, admin, (req: any, res: any) => {
    res.json({ message: 'Синхронизация сделок запущена в фоне (товары ∥ Dadata, параллельно).' });
    syncDeals(req.query.force === 'true').then(async n => {
      await syncOkvedNames(); await runEntityLinks(); if (n > 0) calculateDailyStats();
    });
  });

  app.get('/api/sync-stage-history', authenticateToken, admin, (req: any, res: any) => {
    res.json({ message: 'Синхронизация истории стадий запущена в фоне.' });
    syncStageHistory(req.query.force === 'true');
  });

  app.get('/api/stage-history', authenticateToken, canManage, (req: any, res: any) => {
    try {
      const { entity, entityId, toStageId, changedById, from, to } = req.query;
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
      const where: string[] = ['1=1'];
      const params: any[] = [];
      if (entity === 'lead' || entity === 'deal') { where.push('entity = ?'); params.push(entity); }
      if (entityId) { where.push('entity_id = ?'); params.push(Number(entityId)); }
      if (toStageId) { where.push('to_stage_id = ?'); params.push(String(toStageId)); }
      if (changedById) { where.push('changed_by_id = ?'); params.push(Number(changedById)); }
      if (from) { where.push(`${localDate('changed_at')} >= ?`); params.push(String(from)); }
      if (to) { where.push(`${localDate('changed_at')} <= ?`); params.push(String(to)); }
      params.push(limit);

      res.json(db.prepare(`
        SELECT * FROM stage_history
        WHERE ${where.join(' AND ')}
        ORDER BY changed_at DESC
        LIMIT ?
      `).all(...params));
    } catch {
      res.status(500).json({ error: 'Ошибка чтения истории стадий' });
    }
  });

  app.get('/api/sync-segments', authenticateToken, admin, async (req: any, res: any) => {
    const n = await syncSegments();
    await runEntityLinks({ leadProducts: 0, nameMatch: 0 });
    res.json({ message: 'Синхронизация сегментов завершена, связи пересчитаны', total_fetched: n });
  });

  app.post('/api/sync-products', authenticateToken, canManage, (req: any, res: any) => {
    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : [];
    const ids = [...new Set(rawIds.map((x: any) => Number(x)).filter((n: number) => Number.isInteger(n) && n > 0))].slice(0, 500);
    if (!ids.length) {
      return res.status(400).json({ error: 'Передайте массив ID сделок (ids)' });
    }
    if (targetedProducts.running) {
      return res.json({
        message: `Точечная догрузка уже идёт: ${targetedProducts.done}/${targetedProducts.total}`,
        ...targetedProducts
      });
    }
    res.json({
      message: `Запущена догрузка ${ids.length} сделок с экрана…`,
      started: true,
      total: ids.length
    });
    runTargetedProducts(ids);
  });

  app.get('/api/sync-products/status', authenticateToken, canManage, (_req: any, res: any) => {
    res.json({
      ...targetedProducts,
      background_busy: productsBusy,
      pending: productsPending(),
      waiting_retry: productsWaitingRetry()
    });
  });

  app.get('/api/sync-products', authenticateToken, admin, (req: any, res: any) => {
    const ready = productsPending();
    const waiting = productsWaitingRetry();
    if (productsBusy) {
      return res.json({
        message: 'Фоновая догрузка товаров уже выполняется — дождитесь завершения текущего прохода.',
        pending: ready,
        waiting_retry: waiting
      });
    }
    const limit = Math.min(20000, Math.max(1, Number(req.query.limit) || 1000));
    const force = req.query.force === 'true' || ready === 0;
    res.json({
      message: `Догрузка товаров запущена (до ${limit} сделок, ${currentConcurrency()} параллельно${force ? ', включая отложенные/старые' : ''}).`,
      pending: ready,
      waiting_retry: waiting
    });

    const stats: ProductsBackfillStats = { complete: 0, waitingChatium: 0, notFound: 0 };
    const errors: string[] = [];
    syncProductsBackfill(limit, errors, {
      ignoreCooldown: force,
      ignoreBackfillDays: force,
      stats
    }).then(async n => {
      console.log(
        `✅ Догрузка товаров: проверено ${n} (завершено: ${stats.complete}, ждут Chatium: ${stats.waitingChatium}, нет в API: ${stats.notFound}, ошибок: ${errors.length})`
      );
      backfillOkvedFromCache();
      await runEntityLinks({ leadProducts: 300, nameMatch: 0 });
      logSync('recalc', 'success', stats.complete, 0, `догрузка товаров: ${stats.complete}`);
    });
  });

  app.get('/api/sync-okved', authenticateToken, admin, (req: any, res: any) => {
    const limit = Math.min(5000, Math.max(1, Number(req.query.limit) || 2000));
    const cached = backfillOkvedFromCache();
    res.json({ message: `Названия ОКВЭД запускаются (до ${limit} кодов); из кэша проставлено ${cached}.` });
    syncOkvedNames(limit);
  });

  app.get('/api/sync-okved-names', authenticateToken, admin, (req: any, res: any) => {
    const limit = Math.min(5000, Math.max(1, Number(req.query.limit) || 1500));
    res.json({ message: `Загрузка названий ОКВЭД запущена (до ${limit} кодов).` });
    syncOkvedNames(limit);
  });

  app.get('/api/sync-dadata', authenticateToken, admin, (req: any, res: any) => {
    const limit = Math.min(10000, Math.max(1, Number(req.query.limit) || CFG.dadataPerRun));
    res.json({ message: `Обогащение компаний запущено (до ${limit} ИНН).`, left_today: dadataLeftToday() });
    enrichPendingInns(limit).then(() => backfillOkvedFromCache());
  });

  app.get('/api/dadata-status', authenticateToken, canManage, (req: any, res: any) => {
    try { res.json(dadataStatus()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/sync-tuning', authenticateToken, canManage, (req: any, res: any) => {
    res.json({
      api: apiTuning(),
      products_pending: productsPending(),
      products_waiting_retry: productsWaitingRetry(),
      products_retry_minutes: PRODUCTS_RETRY_MIN,
      dadata: dadataStatus(),
      links: entityLinksStatus()
    });
  });

  app.get('/api/sync-turbo', authenticateToken, admin, (req: any, res: any) => {
    if (turbo.running) return res.json({ message: 'ТУРБО уже выполняется', status: turbo });
    const opts = {
      deals: req.query.deals === 'true',
      rounds: Number(req.query.rounds) || 40,
      minutes: Number(req.query.minutes) || 40,
      products: Number(req.query.products) || 1000,
      dadata: Number(req.query.dadata) || CFG.dadataPerRun
    };
    res.json({ message: 'ТУРБО запущен. Прогресс: /api/sync-turbo/status', opts });
    runTurbo(opts);
  });

  app.get('/api/sync-turbo/status', authenticateToken, canManage, (req: any, res: any) => {
    res.json({
      ...turbo,
      productsPending: productsPending(),
      productsRetry: productsWaitingRetry(),
      dadataPending: dadataPending(),
      dadata: dadataStatus(),
      links: entityLinksStatus(),
      tuning: apiTuning(),
      config: CFG
    });
  });

  app.get('/api/calculate-daily-stats', authenticateToken, admin, async (req: any, res: any) => {
    try {
      backfillOkvedFromCache();
      await runEntityLinks({ leadProducts: 0, nameMatch: 0 });
      calculateDailyStats();
      logSync('recalc', 'success', 0, 0, 'ручной пересчёт агрегатов');
      res.json({ message: 'ОКВЭД из кэша и связи пересчитаны, агрегация завершена.' });
    } catch {
      res.status(500).json({ error: 'Ошибка агрегации данных' });
    }
  });

  app.get('/api/sync-log', authenticateToken, (req: any, res: any) => {
    try { res.json(db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 50').all()); }
    catch { res.status(500).json({ error: 'Ошибка чтения журнала' }); }
  });

  registerEntityLinkRoutes(app, authenticateToken, admin);
}