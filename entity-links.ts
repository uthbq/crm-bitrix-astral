import db from './database';
import { CFG } from './config';
import { apiGet } from './api-client';
import { logSync } from './sync-log';
import { applyLinksSchema } from './schema-links';

applyLinksSchema(db);

const LEAD_PRODUCTS_PER_RUN = Number(process.env.LEAD_PRODUCTS_PER_RUN) || 300;
const NAME_MATCH_PER_RUN = Number(process.env.INN_NAME_MATCH_PER_RUN) || 200;
const LINKS_INTERVAL_MIN = Number(process.env.LINKS_INTERVAL_MIN) || 10;
const CHUNK_SIZE = 2000;

const yieldLoop = () => new Promise<void>(resolve => setImmediate(resolve));

const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();

const normalizeInn = (raw: any): string | null => {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).replace(/\D/g, '');
  if ((s.length === 11 || s.length === 13) && s.startsWith('0')) s = s.slice(1);
  return (s.length === 10 || s.length === 12) ? s : null;
};

const parseSegments = (raw: any): string[] => {
  if (!raw) return [];
  let arr: any = raw;
  if (typeof raw === 'string') { try { arr = JSON.parse(raw); } catch { arr = [raw]; } }
  if (!Array.isArray(arr)) arr = [arr];
  return arr
    .map(s => (typeof s === 'string' ? s : (s?.name ?? s?.value ?? '')))
    .map(s => String(s).trim())
    .filter(Boolean);
};

function createBaseLookup() {
  const map = new Map<string, number>();
  for (const b of db.prepare('SELECT id, name FROM bases').all() as any[]) {
    const k = normName(b.name);
    if (k && !map.has(k)) map.set(k, b.id);
  }
  const stmtIns = db.prepare('INSERT OR IGNORE INTO bases (name) VALUES (?)');
  const stmtSel = db.prepare('SELECT id FROM bases WHERE name = ?');

  return {
    getOrCreate(name: string): number | null {
      const trimmed = String(name || '').trim();
      const k = normName(trimmed);
      if (!k) return null;
      const hit = map.get(k);
      if (hit) return hit;
      stmtIns.run(trimmed);
      const row = stmtSel.get(trimmed) as any;
      if (row?.id) {
        map.set(k, row.id);
        return row.id;
      }
      return null;
    }
  };
}

function productIndex() {
  const byBitrix = new Map<number, number>();
  const byName = new Map<string, number>();
  const byGroup = new Map<string, number>();
  for (const p of db.prepare('SELECT id, name, bitrix_id, product_group FROM products').all() as any[]) {
    if (p.bitrix_id != null && !byBitrix.has(Number(p.bitrix_id))) byBitrix.set(Number(p.bitrix_id), p.id);
    const k = normName(p.name);
    if (k && !byName.has(k)) byName.set(k, p.id);
    const gk = normName(p.product_group);
    if (gk && !byGroup.has(gk)) byGroup.set(gk, p.id);
  }
  return { byBitrix, byName, byGroup };
}

function resolveProduct(raw: any, idx: ReturnType<typeof productIndex>): number | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const hit = idx.byBitrix.get(Number(s));
    if (hit) return hit;
  }
  for (const part of s.split(/[,;|+]/)) {
    const t = part.trim();
    if (!t) continue;
    const colon = t.indexOf(':');
    if (colon > 0) {
      const grp = normName(t.slice(0, colon));
      const trf = normName(t.slice(colon + 1));
      const hit = (trf ? idx.byName.get(trf) : undefined) || (grp ? (idx.byName.get(grp) || idx.byGroup.get(grp)) : undefined);
      if (hit) return hit;
    } else {
      const nk = normName(t);
      const hit = idx.byName.get(nk) || idx.byGroup.get(nk);
      if (hit) return hit;
    }
  }
  const nk = normName(s);
  return idx.byName.get(nk) || idx.byGroup.get(nk) || null;
}

function resolveBase(segments: string[], bases: ReturnType<typeof createBaseLookup>): { id: number | null; ambiguous: number } {
  const ids = [...new Set(segments.map(s => bases.getOrCreate(s)).filter(Boolean) as number[])];
  if (!ids.length) return { id: null, ambiguous: 0 };
  return { id: ids[0], ambiguous: ids.length > 1 ? 1 : 0 };
}

async function linkLeadBases(): Promise<{ updated: number; ambiguous: number; missing: number }> {
  const bases = createBaseLookup();

  const callLeadBase = new Map<number, number>();
  for (const r of db.prepare(`
    SELECT primary_lead_id as lid, base_id FROM calls
    WHERE primary_lead_id IS NOT NULL AND base_id IS NOT NULL
  `).all() as any[]) {
    if (!callLeadBase.has(Number(r.lid))) callLeadBase.set(Number(r.lid), Number(r.base_id));
  }

  const rows = db.prepare(`
    SELECT bitrix_lead_id, segmentation, base_id, base_source, base_ambiguous FROM leads
  `).all() as any[];
  const upd = db.prepare(`
    UPDATE leads SET base_id = ?, base_source = ?, base_ambiguous = ? WHERE bitrix_lead_id = ?
  `);
  let updated = 0, ambiguous = 0, missing = 0;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    db.transaction(() => {
      for (const r of chunk) {
        const segs = parseSegments(r.segmentation);
        const res = resolveBase(segs, bases);
        let id = res.id;
        let source = id ? 'segment' : 'none';
        if (!id && callLeadBase.has(Number(r.bitrix_lead_id))) {
          id = callLeadBase.get(Number(r.bitrix_lead_id))!;
          source = 'call';
        }
        if (res.ambiguous) ambiguous++;
        if (!id) missing++;
        if (r.base_id !== id || r.base_source !== source || (r.base_ambiguous || 0) !== res.ambiguous) {
          upd.run(id, source, res.ambiguous, r.bitrix_lead_id);
          updated++;
        }
      }
    })();
    await yieldLoop();
  }
  return { updated, ambiguous, missing };
}

async function linkDealBases(): Promise<{ updated: number; own: number; viaLead: number; viaInn: number; ambiguous: number; missing: number }> {
  const bases = createBaseLookup();
  const leadBase = new Map<number, number>();
  for (const l of db.prepare('SELECT bitrix_lead_id, base_id FROM leads WHERE base_id IS NOT NULL').all() as any[]) {
    leadBase.set(Number(l.bitrix_lead_id), Number(l.base_id));
  }
  await yieldLoop();

  const callDealBase = new Map<number, number>();
  for (const c of db.prepare(`
    SELECT primary_deal_id as did, base_id FROM calls
    WHERE primary_deal_id IS NOT NULL AND base_id IS NOT NULL
  `).all() as any[]) {
    if (!callDealBase.has(Number(c.did))) callDealBase.set(Number(c.did), Number(c.base_id));
  }

  const innBases = new Map<string, Set<number>>();
  const addInnBase = (inn: string, bid: number) => {
    if (!inn || !bid) return;
    if (!innBases.has(inn)) innBases.set(inn, new Set());
    innBases.get(inn)!.add(bid);
  };
  for (const l of db.prepare(`
    SELECT inn, base_id FROM leads WHERE inn IS NOT NULL AND inn <> '' AND base_id IS NOT NULL
  `).all() as any[]) {
    addInnBase(l.inn, Number(l.base_id));
  }
  for (const d of db.prepare(`
    SELECT inn, base_id FROM deals WHERE inn IS NOT NULL AND inn <> '' AND base_id IS NOT NULL AND base_source = 'own_segment'
  `).all() as any[]) {
    addInnBase(d.inn, Number(d.base_id));
  }
  for (const c of db.prepare(`
    SELECT inn, base_id FROM calls WHERE inn IS NOT NULL AND inn <> '' AND base_id IS NOT NULL
  `).all() as any[]) {
    addInnBase(c.inn, Number(c.base_id));
  }
  await yieldLoop();

  const rows = db.prepare(`
    SELECT bitrix_deal_id, segments, lead_id, inn, base_id, base_source, base_ambiguous FROM deals
  `).all() as any[];
  const upd = db.prepare('UPDATE deals SET base_id = ?, base_source = ?, base_ambiguous = ? WHERE bitrix_deal_id = ?');

  let updated = 0, own = 0, viaLead = 0, viaInn = 0, ambiguous = 0, missing = 0;
  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    db.transaction(() => {
      for (const r of chunk) {
        let id: number | null = null;
        let source = 'none';
        let amb = 0;

        const ownRes = resolveBase(parseSegments(r.segments), bases);
        if (ownRes.id) { id = ownRes.id; source = 'own_segment'; amb = ownRes.ambiguous; own++; }
        else if (r.lead_id && leadBase.has(Number(r.lead_id))) { id = leadBase.get(Number(r.lead_id))!; source = 'lead'; viaLead++; }
        else if (callDealBase.has(Number(r.bitrix_deal_id))) { id = callDealBase.get(Number(r.bitrix_deal_id))!; source = 'call'; viaLead++; }
        else if (r.inn && innBases.has(r.inn)) {
          const set = innBases.get(r.inn)!;
          if (set.size === 1) { id = [...set][0]; source = 'inn'; viaInn++; }
          else { amb = 1; }
        }

        if (amb) ambiguous++;
        if (!id) missing++;
        if (r.base_id !== id || r.base_source !== source || (r.base_ambiguous || 0) !== amb) {
          upd.run(id, source, amb, r.bitrix_deal_id);
          updated++;
        }
      }
    })();
    await yieldLoop();
  }
  return { updated, own, viaLead, viaInn, ambiguous, missing };
}

async function linkFieldProducts(): Promise<{ leads: number; deals: number; unmatchedLeads: number; unmatchedDeals: number }> {
  const upsertProd = db.prepare(`
    INSERT INTO products (name, product_group) VALUES (?, ?)
    ON CONFLICT(name) DO UPDATE SET
      product_group = COALESCE(NULLIF(excluded.product_group, ''), products.product_group)
  `);
  const ingestTariffs = (rows: any[]) => {
    db.transaction(() => {
      for (const r of rows) {
        if (!r.product_tariffs) continue;
        try {
          const arr = JSON.parse(r.product_tariffs);
          if (!Array.isArray(arr)) continue;
          for (const raw of arr) {
            const s = String(raw || '').trim();
            if (!s) continue;
            const colon = s.indexOf(':');
            if (colon > 0) {
              const grp = s.slice(0, colon).trim();
              const trf = s.slice(colon + 1).trim();
              if (trf && !/^\d+$/.test(trf)) upsertProd.run(trf, grp || null);
              else if (grp && !/^\d+$/.test(grp)) upsertProd.run(grp, grp);
            } else if (!/^\d+$/.test(s)) {
              upsertProd.run(s, null);
            }
          }
        } catch { /* ignore */ }
      }
    })();
  };

  ingestTariffs(db.prepare('SELECT DISTINCT product_tariffs FROM leads WHERE product_tariffs IS NOT NULL').all() as any[]);
  ingestTariffs(db.prepare('SELECT DISTINCT product_tariffs FROM deals WHERE product_tariffs IS NOT NULL').all() as any[]);

  const idx = productIndex();
  let leads = 0, deals = 0, unmatchedLeads = 0, unmatchedDeals = 0;

  const leadRows = db.prepare('SELECT bitrix_lead_id, product_field, product_tariffs, product_id, product_source FROM leads').all() as any[];
  const updLead = db.prepare('UPDATE leads SET product_id = ?, product_source = ? WHERE bitrix_lead_id = ?');
  for (let i = 0; i < leadRows.length; i += CHUNK_SIZE) {
    db.transaction(() => {
      for (const r of leadRows.slice(i, i + CHUNK_SIZE)) {
        const fromField = resolveProduct(r.product_field, idx);
        const fromTariffs = fromField ? null : resolveProduct(r.product_tariffs, idx);
        const pid = fromField || fromTariffs;
        // Не затираем продукт, ранее подтянутый из товарных строк связанной сделки
        if (!pid && r.product_source === 'rows' && r.product_id) continue;
        const src = fromField ? 'field' : (fromTariffs ? 'tariffs' : 'none');
        if (!pid && r.product_field) unmatchedLeads++;
        if (r.product_id !== pid || r.product_source !== src) {
          updLead.run(pid, src, r.bitrix_lead_id);
          leads++;
        }
      }
    })();
    await yieldLoop();
  }

  const dealRows = db.prepare('SELECT bitrix_deal_id, product_field, product_tariffs, product_id, product_source FROM deals').all() as any[];
  const updDeal = db.prepare('UPDATE deals SET product_id = ?, product_source = ? WHERE bitrix_deal_id = ?');
  for (let i = 0; i < dealRows.length; i += CHUNK_SIZE) {
    db.transaction(() => {
      for (const r of dealRows.slice(i, i + CHUNK_SIZE)) {
        const fromField = resolveProduct(r.product_field, idx);
        const fromTariffs = fromField ? null : resolveProduct(r.product_tariffs, idx);
        const pid = fromField || fromTariffs;
        if (!pid && r.product_source === 'rows' && r.product_id) continue;
        const src = fromField ? 'field' : (fromTariffs ? 'tariffs' : 'none');
        if (!pid && r.product_field) unmatchedDeals++;
        if (r.product_id !== pid || r.product_source !== src) {
          updDeal.run(pid, src, r.bitrix_deal_id);
          deals++;
        }
      }
    })();
    await yieldLoop();
  }
  return { leads, deals, unmatchedLeads, unmatchedDeals };
}

async function linkActualProducts(): Promise<{ deals: number; leads: number }> {
  const idx = productIndex();
  const pick = (rows: any[]) => {
    const best = new Map<number, { key: string; sum: number; pid: number | null }>();
    for (const r of rows) {
      const pid = (r.bitrix_product_id != null ? idx.byBitrix.get(Number(r.bitrix_product_id)) : null)
        ?? idx.byName.get(normName(r.product_name)) ?? null;
      const key = pid ? `p:${pid}` : `n:${normName(r.product_name)}`;
      const cur = best.get(r.owner_id);
      const sum = Number(r.s) || 0;
      if (!cur || sum > cur.sum) best.set(r.owner_id, { key, sum, pid });
    }
    return best;
  };

  const dealRows = db.prepare(`
    SELECT bitrix_deal_id AS owner_id, bitrix_product_id, product_name, SUM(sum) AS s
    FROM deal_products GROUP BY bitrix_deal_id, bitrix_product_id, product_name
  `).all() as any[];
  const dealBest = pick(dealRows);
  const updDeal = db.prepare(`
    UPDATE deals SET actual_product_id = ?,
      product_id = COALESCE(product_id, ?),
      product_source = CASE WHEN product_id IS NULL AND ? IS NOT NULL THEN 'rows' ELSE product_source END
    WHERE bitrix_deal_id = ?
  `);
  let deals = 0;
  const dealIds = [...dealBest.keys()];
  for (let i = 0; i < dealIds.length; i += CHUNK_SIZE) {
    db.transaction(() => {
      for (const id of dealIds.slice(i, i + CHUNK_SIZE)) {
        const pid = dealBest.get(id)!.pid;
        updDeal.run(pid, pid, pid, id);
        deals++;
      }
    })();
    await yieldLoop();
  }

  const leadRows = db.prepare(`
    SELECT d.lead_id AS owner_id, dp.bitrix_product_id, dp.product_name, SUM(dp.sum) AS s
    FROM deal_products dp
    JOIN deals d ON d.bitrix_deal_id = dp.bitrix_deal_id
    WHERE d.lead_id IS NOT NULL
    GROUP BY d.lead_id, dp.bitrix_product_id, dp.product_name
  `).all() as any[];
  const leadBest = pick(leadRows);
  const updLead = db.prepare(`
    UPDATE leads SET actual_product_id = ?,
      product_id = COALESCE(product_id, ?),
      product_source = CASE WHEN product_id IS NULL AND ? IS NOT NULL THEN 'rows' ELSE product_source END
    WHERE bitrix_lead_id = ?
  `);
  let leads = 0;
  const leadIds = [...leadBest.keys()];
  for (let i = 0; i < leadIds.length; i += CHUNK_SIZE) {
    db.transaction(() => {
      for (const id of leadIds.slice(i, i + CHUNK_SIZE)) {
        const pid = leadBest.get(id)!.pid;
        updLead.run(pid, pid, pid, id);
        leads++;
      }
    })();
    await yieldLoop();
  }
  return { deals, leads };
}

async function fillManagerNames(): Promise<number> {
  const map = new Map<number, string>();
  try {
    const data = await apiGet('/users');
    for (const u of (data.users || [])) if (u.id && u.name) map.set(Number(u.id), String(u.name));
  } catch { return 0; }
  if (!map.size) return 0;
  let n = 0;
  const updL = db.prepare('UPDATE leads SET manager_name = ? WHERE manager_id = ? AND (manager_name IS NULL OR manager_name <> ?)');
  const updD = db.prepare('UPDATE deals SET manager_name = ? WHERE manager_id = ? AND (manager_name IS NULL OR manager_name <> ?)');
  db.transaction(() => {
    for (const [id, name] of map) { n += updL.run(name, id, name).changes; n += updD.run(name, id, name).changes; }
  })();
  return n;
}

let leadProductsBusy = false;
export async function syncLeadProducts(limit: number = LEAD_PRODUCTS_PER_RUN): Promise<number> {
  if (leadProductsBusy || limit <= 0) return 0;
  leadProductsBusy = true;
  const t0 = Date.now();
  try {
    const queue = db.prepare(`
      SELECT l.bitrix_lead_id FROM leads l
      WHERE l.products_synced_at IS NULL
        AND (l.is_quality = 1 OR l.status_semantic = 'P'
             OR EXISTS (SELECT 1 FROM deals d WHERE d.lead_id = l.bitrix_lead_id))
      ORDER BY l.is_quality DESC, l.created_at DESC
      LIMIT ?
    `).all(limit) as any[];
    if (!queue.length) return 0;

    const idx = productIndex();
    const upsert = db.prepare(`
      INSERT INTO lead_product_fields (bitrix_lead_id, code, title, value, product_id)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(bitrix_lead_id, code) DO UPDATE SET
        title = excluded.title, value = excluded.value,
        product_id = excluded.product_id, synced_at = CURRENT_TIMESTAMP
    `);
    const mark = db.prepare('UPDATE leads SET products_synced_at = CURRENT_TIMESTAMP WHERE bitrix_lead_id = ?');
    const setProduct = db.prepare(`
      UPDATE leads SET product_id = ?, product_source = 'field'
      WHERE bitrix_lead_id = ? AND product_id IS NULL AND ? IS NOT NULL
    `);
    const setFieldText = db.prepare(`
      UPDATE leads SET product_field = COALESCE(product_field, ?) WHERE bitrix_lead_id = ?
    `);

    let done = 0;
    let index = 0;
    const workers = Math.max(1, Math.min(CFG.productsConcurrency, queue.length));
    await Promise.all(Array.from({ length: workers }, async () => {
      while (index < queue.length) {
        const row = queue[index++];
        try {
          let afterId: number | null = 0;
          const fields: any[] = [];
          while (afterId !== null) {
            const data = await apiGet('/products', { entity: 'lead', id: row.bitrix_lead_id, limit: 500, afterId });
            if (afterId === 0) fields.push(...(data.products || []));
            afterId = data.nextAfterId ?? null;
          }
          let firstProduct: number | null = null;
          let firstText: string | null = null;
          db.transaction(() => {
            for (const f of fields) {
              const value = f.value == null ? null : String(f.value);
              const pid = resolveProduct(value, idx);
              upsert.run(row.bitrix_lead_id, String(f.code), f.title ?? null, value, pid);
              if (pid && !firstProduct) { firstProduct = pid; firstText = value; }
            }
            if (firstProduct) setProduct.run(firstProduct, row.bitrix_lead_id, firstProduct);
            if (firstText) setFieldText.run(firstText, row.bitrix_lead_id);
            mark.run(row.bitrix_lead_id);
          })();
          done++;
        } catch { }
      }
    }));
    logSync('lead_products', 'success', done, Date.now() - t0, `лидов обработано: ${done}`);
    return done;
  } catch (e: any) {
    logSync('lead_products', 'error', 0, Date.now() - t0, e.message);
    return 0;
  } finally { leadProductsBusy = false; }
}

const localDay = (): string => {
  const off = Number(process.env.REPORT_UTC_OFFSET_MIN ?? 180);
  return new Date(Date.now() + off * 60000).toISOString().slice(0, 10);
};
function usedToday(): number {
  return (db.prepare('SELECT requests FROM dadata_usage WHERE day = ?').get(localDay()) as any)?.requests || 0;
}
function bumpUsage(): void {
  db.prepare(`INSERT INTO dadata_usage (day, requests) VALUES (?, 1)
    ON CONFLICT(day) DO UPDATE SET requests = requests + 1, updated_at = CURRENT_TIMESTAMP`).run(localDay());
}

let nameGate = 0;
async function suggestByName(title: string): Promise<any | null> {
  if (!process.env.DADATA_TOKEN) return null;
  if (usedToday() >= CFG.dadataDailyLimit) return null;
  const wait = Math.max(0, nameGate - Date.now());
  nameGate = Date.now() + wait + CFG.dadataGapMs;
  if (wait) await new Promise(r => setTimeout(r, wait));
  bumpUsage();
  const res = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/party', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json', 'Accept': 'application/json',
      'Authorization': `Token ${process.env.DADATA_TOKEN}`
    },
    body: JSON.stringify({ query: title, count: 5 })
  });
  if (!res.ok) return null;
  const data = await res.json();
  const list: any[] = data?.suggestions || [];
  const target = normName(title);
  const main = list.filter(s => s?.data?.branch_type !== 'BRANCH');
  return main.find(s => normName(s?.value) === target)
    || main.find(s => normName(s?.data?.name?.short_with_opf) === target)
    || null;
}

let nameMatchBusy = false;
export async function suggestInnByNames(limit: number = NAME_MATCH_PER_RUN): Promise<number> {
  if (nameMatchBusy || limit <= 0 || !process.env.DADATA_TOKEN) return 0;
  nameMatchBusy = true;
  const t0 = Date.now();
  try {
    const queue = db.prepare(`
      SELECT 'deal' AS entity_type, d.bitrix_deal_id AS entity_id, d.company_title AS title
      FROM deals d
      WHERE (d.inn IS NULL OR d.inn = '') AND d.company_title IS NOT NULL AND d.company_title <> ''
        AND d.amount > 0
        AND NOT EXISTS (SELECT 1 FROM inn_suggestions s WHERE s.entity_type='deal' AND s.entity_id=d.bitrix_deal_id)
      UNION ALL
      SELECT 'lead', l.bitrix_lead_id, COALESCE(l.company_title, l.title)
      FROM leads l
      WHERE (l.inn IS NULL OR l.inn = '') AND COALESCE(l.company_title, l.title) IS NOT NULL
        AND l.status_semantic = 'P'
        AND NOT EXISTS (SELECT 1 FROM inn_suggestions s WHERE s.entity_type='lead' AND s.entity_id=l.bitrix_lead_id)
      LIMIT ?
    `).all(limit) as any[];
    if (!queue.length) return 0;

    const ins = db.prepare(`
      INSERT INTO inn_suggestions (entity_type, entity_id, entity_title, suggested_inn, company_name, confidence, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity_type, entity_id, suggested_inn) DO NOTHING
    `);
    let found = 0;
    for (const q of queue) {
      if (usedToday() >= CFG.dadataDailyLimit) break;
      const title = String(q.title || '').trim();
      if (title.length < 4) continue;
      try {
        const hit = await suggestByName(title);
        const inn = normalizeInn(hit?.data?.inn);
        if (!inn) continue;
        const exact = normName(hit.value) === normName(title);
        ins.run(q.entity_type, q.entity_id, title, inn, hit.value,
          exact ? 0.9 : 0.65,
          exact ? 'точное совпадение названия, головная организация' : 'частичное совпадение названия — требует проверки');
        found++;
      } catch { /* пропустим */ }
    }
    logSync('inn_by_name', 'success', found, Date.now() - t0,
      `предложений ИНН: ${found}; проверено карточек: ${queue.length}`);
    return found;
  } catch (e: any) {
    logSync('inn_by_name', 'error', 0, Date.now() - t0, e.message);
    return 0;
  } finally { nameMatchBusy = false; }
}

let running = false;
export async function runEntityLinks(opts: { leadProducts?: number; nameMatch?: number } = {}): Promise<any> {
  if (running) return { skipped: true };
  running = true;
  const t0 = Date.now();
  try {
    const lb = await linkLeadBases();
    const dbase = await linkDealBases();
    const fp = await linkFieldProducts();
    const ap = await linkActualProducts();
    const names = await fillManagerNames();
    const leadProducts = await syncLeadProducts(opts.leadProducts ?? LEAD_PRODUCTS_PER_RUN);
    const innSuggestions = await suggestInnByNames(opts.nameMatch ?? NAME_MATCH_PER_RUN);

    const result = { leadBases: lb, dealBases: dbase, fieldProducts: fp, actualProducts: ap, managerNames: names, leadProducts, innSuggestions };
    logSync('entity_links', 'success', lb.updated + dbase.updated + fp.leads + fp.deals, Date.now() - t0,
      `базы лидов +${lb.updated}, базы сделок +${dbase.updated} (свои ${dbase.own} / лид ${dbase.viaLead} / ИНН ${dbase.viaInn}); ` +
      `продукты: лиды ${fp.leads}, сделки ${fp.deals}; факт. продукт: сделки ${ap.deals}, лиды ${ap.leads}; ` +
      `имена ${names}; продукты лидов ${leadProducts}; предложений ИНН ${innSuggestions}`);
    console.log(`🔗 Связи: базы лидов +${lb.updated}, базы сделок +${dbase.updated}, продукты +${fp.leads + fp.deals}, ИНН-предложений ${innSuggestions}`);
    return result;
  } catch (e: any) {
    logSync('entity_links', 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Связи сущностей:', e.message);
    return { error: e.message };
  } finally { running = false; }
}

export function entityLinksStatus(): any {
  const one = (sql: string) => (db.prepare(sql).get() as any)?.c || 0;
  return {
    running,
    leads: {
      total: one('SELECT COUNT(*) c FROM leads'),
      with_base: one('SELECT COUNT(*) c FROM leads WHERE base_id IS NOT NULL'),
      base_ambiguous: one('SELECT COUNT(*) c FROM leads WHERE base_ambiguous = 1'),
      without_base: one('SELECT COUNT(*) c FROM leads WHERE base_id IS NULL'),
      with_product: one('SELECT COUNT(*) c FROM leads WHERE product_id IS NOT NULL'),
      with_actual_product: one('SELECT COUNT(*) c FROM leads WHERE actual_product_id IS NOT NULL'),
      product_field_unmatched: one(`SELECT COUNT(*) c FROM leads WHERE product_field IS NOT NULL AND product_field <> '' AND product_id IS NULL`),
      products_synced: one('SELECT COUNT(*) c FROM leads WHERE products_synced_at IS NOT NULL')
    },
    deals: {
      total: one('SELECT COUNT(*) c FROM deals'),
      with_base: one('SELECT COUNT(*) c FROM deals WHERE base_id IS NOT NULL'),
      base_own_segment: one(`SELECT COUNT(*) c FROM deals WHERE base_source = 'own_segment'`),
      base_via_lead: one(`SELECT COUNT(*) c FROM deals WHERE base_source = 'lead'`),
      base_via_inn: one(`SELECT COUNT(*) c FROM deals WHERE base_source = 'inn'`),
      base_ambiguous: one('SELECT COUNT(*) c FROM deals WHERE base_ambiguous = 1'),
      without_base: one('SELECT COUNT(*) c FROM deals WHERE base_id IS NULL'),
      with_product: one('SELECT COUNT(*) c FROM deals WHERE product_id IS NOT NULL'),
      with_actual_product: one('SELECT COUNT(*) c FROM deals WHERE actual_product_id IS NOT NULL'),
      product_field_unmatched: one(`SELECT COUNT(*) c FROM deals WHERE product_field IS NOT NULL AND product_field <> '' AND product_id IS NULL`),
      without_inn: one(`SELECT COUNT(*) c FROM deals WHERE (inn IS NULL OR inn = '') AND amount > 0`)
    },
    inn_suggestions: {
      pending: one(`SELECT COUNT(*) c FROM inn_suggestions WHERE status = 'pending'`),
      applied: one(`SELECT COUNT(*) c FROM inn_suggestions WHERE status = 'applied'`),
      dismissed: one(`SELECT COUNT(*) c FROM inn_suggestions WHERE status = 'dismissed'`)
    },
    notes: [
      'База сделки: сначала собственная сегментация, затем исходный лид, затем звонки/ИНН. Несколько баз на один ИНН — связь не проставляется, случай помечается как неоднозначный.',
      'Продукт сопоставляется по Bitrix ID, полю «Продукт» и массиву «Продукт: Тариф». Фактический продукт считается по доминирующей товарной строке.',
      'ИНН по названию компании — только предложение: применяет человек, автоматическая подстановка не выполняется.'
    ]
  };
}

export function unmatchedProducts(entity: 'lead' | 'deal', limit = 100): any[] {
  if (entity === 'lead') {
    return db.prepare(`
      SELECT bitrix_lead_id AS id, product_field, created_at, manager_name
      FROM leads WHERE product_field IS NOT NULL AND product_field <> '' AND product_id IS NULL
      ORDER BY created_at DESC LIMIT ?`).all(limit);
  }
  return db.prepare(`
    SELECT bitrix_deal_id AS id, product_field, products_list, amount, created_at, manager_name
    FROM deals WHERE product_field IS NOT NULL AND product_field <> '' AND product_id IS NULL
    ORDER BY amount DESC LIMIT ?`).all(limit);
}

export function ambiguousBases(limit = 100): any[] {
  return db.prepare(`
    SELECT 'deal' AS entity_type, d.bitrix_deal_id AS id, d.inn, d.company_title, d.amount,
      (SELECT COUNT(DISTINCT l.base_id) FROM leads l WHERE l.inn = d.inn AND l.base_id IS NOT NULL) AS bases_count
    FROM deals d WHERE d.base_ambiguous = 1
    UNION ALL
    SELECT 'lead', l.bitrix_lead_id, l.inn, l.company_title, 0,
      (SELECT COUNT(DISTINCT b.id) FROM bases b WHERE l.segmentation LIKE '%' || b.name || '%')
    FROM leads l WHERE l.base_ambiguous = 1
    LIMIT ?`).all(limit);
}

export function listInnSuggestions(status = 'pending', limit = 200): any[] {
  return db.prepare(`
    SELECT * FROM inn_suggestions WHERE status = ? ORDER BY confidence DESC, id DESC LIMIT ?
  `).all(status, limit);
}

export function decideInnSuggestion(id: number, action: 'apply' | 'dismiss', userId: number | null): any {
  const s = db.prepare('SELECT * FROM inn_suggestions WHERE id = ?').get(id) as any;
  if (!s) return { error: 'Предложение не найдено' };
  if (action === 'apply') {
    db.transaction(() => {
      if (s.entity_type === 'deal') {
        db.prepare(`UPDATE deals SET inn = ?, inn_source = 'name_match', inn_confidence = ? WHERE bitrix_deal_id = ?`)
          .run(s.suggested_inn, s.confidence, s.entity_id);
      } else {
        db.prepare('UPDATE leads SET inn = ? WHERE bitrix_lead_id = ?').run(s.suggested_inn, s.entity_id);
      }
      db.prepare(`UPDATE inn_suggestions SET status='applied', decided_at=CURRENT_TIMESTAMP, decided_by=? WHERE id=?`)
        .run(userId, id);
    })();
    return { message: `ИНН ${s.suggested_inn} подставлен. Обогащение Dadata подтянет ОКВЭД и реквизиты.`, inn: s.suggested_inn };
  }
  db.prepare(`UPDATE inn_suggestions SET status='dismissed', decided_at=CURRENT_TIMESTAMP, decided_by=? WHERE id=?`)
    .run(userId, id);
  return { message: 'Предложение отклонено' };
}

export function registerEntityLinkRoutes(app: any, authenticateToken: any, admin: any): void {
  const canManage = (req: any, res: any, next: any) => {
    const role = req.scope?.role || req.user?.role;
    if (!role) return res.status(401).json({ error: 'Нет токена доступа' });
    if (role !== 'DIRECTOR' && role !== 'HEAD_OF_DEPT') {
      return res.status(403).json({ error: 'Недостаточно прав' });
    }
    next();
  };

  app.get('/api/entity-links/status', authenticateToken, canManage, (req: any, res: any) => {
    try { res.json(entityLinksStatus()); }
    catch (e: any) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/sync-entity-links', authenticateToken, admin, (req: any, res: any) => {
    const leadProducts = Math.min(5000, Math.max(0, Number(req.query.leadProducts) || LEAD_PRODUCTS_PER_RUN));
    const nameMatch = Math.min(2000, Math.max(0, Number(req.query.nameMatch) || NAME_MATCH_PER_RUN));
    res.json({ message: 'Пересчёт связей запущен в фоне. Прогресс: /api/entity-links/status' });
    runEntityLinks({ leadProducts, nameMatch });
  });

  app.get('/api/entity-links/unmatched', authenticateToken, canManage, (req: any, res: any) => {
    const entity = req.query.entity === 'lead' ? 'lead' : 'deal';
    res.json(unmatchedProducts(entity, Math.min(500, Number(req.query.limit) || 100)));
  });

  app.get('/api/entity-links/ambiguous', authenticateToken, canManage, (req: any, res: any) => {
    res.json(ambiguousBases(Math.min(500, Number(req.query.limit) || 100)));
  });

  app.get('/api/inn-suggestions', authenticateToken, canManage, (req: any, res: any) => {
    const status = ['pending', 'applied', 'dismissed'].includes(req.query.status) ? req.query.status : 'pending';
    res.json(listInnSuggestions(status, Math.min(500, Number(req.query.limit) || 200)));
  });

  app.post('/api/inn-suggestions/:id/:action', authenticateToken, admin, (req: any, res: any) => {
    const action = req.params.action;
    if (!['apply', 'dismiss'].includes(action)) return res.status(400).json({ error: 'Неверное действие' });
    const out = decideInnSuggestion(Number(req.params.id), action, req.user?.id ?? null);
    if (out.error) return res.status(404).json(out);
    res.json(out);
  });
}

if (process.env.ENTITY_LINKS_AUTO !== 'off') {
  setTimeout(() => {
    runEntityLinks();
    setInterval(() => runEntityLinks(), LINKS_INTERVAL_MIN * 60000);
  }, 45000);
  console.log(`🔗 Автопересчёт связей включён: каждые ${LINKS_INTERVAL_MIN} мин`);
}