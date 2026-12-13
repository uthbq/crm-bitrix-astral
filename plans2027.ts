import type { Express } from 'express';
import db from './database';
import { localDate } from './config';
import { requireRole } from './auth';
import { paymentStageSql, tmDealSql, logAudit } from './mappings';
import { normalizeProductGroup } from './datamart';
import { getTmDepartmentIds } from './analytics-shared';

const DEFAULT_2027_SEED: Array<{
  product_name: string;
  sort_order: number;
  events: number[];
  cold: number[];
}> = [
  {
    product_name: 'ЭПД',
    sort_order: 10,
    events: [224, 284, 329, 165, 83, 83, 84, 83, 83, 84, 83, 83],
    cold: [63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63, 63]
  },
  {
    product_name: '1СО',
    sort_order: 20,
    events: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    cold: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  }
];

function ensurePlans2027Schema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS dept_product_plans (
      year INTEGER NOT NULL,
      product_name TEXT NOT NULL,
      month INTEGER NOT NULL CHECK (month BETWEEN 1 AND 12),
      events_plan INTEGER NOT NULL DEFAULT 0,
      cold_plan INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 100,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (year, product_name, month)
    );
  `);

  const has2027 = (db.prepare('SELECT COUNT(*) as c FROM dept_product_plans WHERE year = 2027').get() as any)?.c || 0;
  if (has2027 === 0) {
    const ins = db.prepare(`
      INSERT OR IGNORE INTO dept_product_plans (year, product_name, month, events_plan, cold_plan, sort_order)
      VALUES (2027, ?, ?, ?, ?, ?)
    `);
    db.transaction(() => {
      for (const item of DEFAULT_2027_SEED) {
        for (let m = 1; m <= 12; m++) {
          ins.run(item.product_name, m, item.events[m - 1] || 0, item.cold[m - 1] || 0, item.sort_order);
        }
      }
    })();
  }
}
ensurePlans2027Schema();

function canonicalProductKey(name: string): string {
  const s = String(name || '').trim().toLowerCase().replace(/ё/g, 'е');
  if (!s) return '';
  if (s === '1со' || s === '1co' || /1с[\s\-]*отчет/i.test(s)) return '1С-Отчётность';
  if (s === 'эпд' || /1с[\s\-]*эпд/i.test(s)) return 'ЭПД';
  return normalizeProductGroup(name, name);
}

function parseFirstProductGroup(rawTariffs: any, rawField: any, prodGroup: any, prodName: any): string {
  if (rawTariffs) {
    try {
      const arr = JSON.parse(rawTariffs);
      if (Array.isArray(arr) && arr.length) {
        const first = String(arr[0] || '').trim();
        const idx = first.indexOf(':');
        if (idx > 0) return normalizeProductGroup(first.slice(0, idx), first.slice(idx + 1));
        if (first && !/^\d+$/.test(first)) return normalizeProductGroup('', first);
      }
    } catch {  }
  }
  if (rawField && !/^\d+$/.test(String(rawField).trim())) {
    const part = String(rawField).split(/[,;|+]/)[0]?.trim();
    if (part) return normalizeProductGroup('', part);
  }
  if (prodGroup || prodName) return normalizeProductGroup(prodGroup, prodName);
  return 'Без продукта';
}

function buildYearFacts(year: number) {
  const yPrefix = `${year}-`;
  const startDate = `${year}-01-01`;
  const endDate = `${year}-12-31`;
  const tmDepts = getTmDepartmentIds();
  const deptCond = tmDepts.length ? `AND u.department_id IN (${tmDepts.join(',')})` : '';

  const leadsFact = new Map<string, number>();
  const leadRows = db.prepare(`
    SELECT
      substr(${localDate('l.created_at')}, 6, 2) as mm,
      l.product_tariffs, l.product_field,
      COALESCE(pl.product_group, pb.product_group, '') as pg,
      COALESCE(pl.name, pb.name, '') as pn
    FROM leads l
    LEFT JOIN users u ON l.manager_id = u.bitrix_id
    LEFT JOIN products pl ON pl.id = l.product_id
    LEFT JOIN bases b ON b.id = l.base_id
    LEFT JOIN products pb ON pb.id = b.main_product_id
    WHERE l.is_quality = 1
      AND l.created_at >= ? AND l.created_at <= ?
      AND ${localDate('l.created_at')} LIKE ?
      ${deptCond}
  `).all(`${year - 1}-12-30`, `${year + 1}-01-02`, `${yPrefix}%`) as any[];

  for (const r of leadRows) {
    const m = Number(r.mm);
    if (m < 1 || m > 12) continue;
    const grp = parseFirstProductGroup(r.product_tariffs, r.product_field, r.pg, r.pn);
    const key = `${grp}|${m}`;
    leadsFact.set(key, (leadsFact.get(key) || 0) + 1);
  }

  const PAY = paymentStageSql('d');
  const TM = tmDealSql('d');
  const dealsFact = new Map<string, { count: number; amount: number }>();

  const dealRows = db.prepare(`
    SELECT
      substr(${localDate('COALESCE(d.stage_changed_at, d.created_at)')}, 6, 2) as mm,
      d.amount, d.product_tariffs, d.product_field,
      COALESCE(p.product_group, pb.product_group, '') as pg,
      COALESCE(p.name, pb.name, '') as pn,
      (SELECT dp.product_group FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id LIMIT 1) as dp_pg,
      (SELECT dp.product_name FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id LIMIT 1) as dp_pn
    FROM deals d
    LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    LEFT JOIN bases b ON b.id = COALESCE(CASE WHEN d.base_source IN ('own_segment', 'lead') OR d.base_source IS NULL THEN d.base_id END, l.base_id)
    LEFT JOIN products p ON p.id = COALESCE(d.actual_product_id, d.product_id)
    LEFT JOIN products pb ON pb.id = b.main_product_id
    WHERE ${PAY}
      AND (${TM} OR d.tm_manager_id IS NOT NULL)
      AND COALESCE(d.stage_changed_at, d.created_at) >= ?
      AND COALESCE(d.stage_changed_at, d.created_at) <= ?
      AND ${localDate('COALESCE(d.stage_changed_at, d.created_at)')} >= ?
      AND ${localDate('COALESCE(d.stage_changed_at, d.created_at)')} <= ?
  `).all(`${year - 1}-12-30`, `${year + 1}-01-02`, startDate, endDate) as any[];

  for (const r of dealRows) {
    const m = Number(r.mm);
    if (m < 1 || m > 12) continue;
    const grp = (r.dp_pg || r.dp_pn)
      ? normalizeProductGroup(r.dp_pg, r.dp_pn)
      : parseFirstProductGroup(r.product_tariffs, r.product_field, r.pg, r.pn);
    const key = `${grp}|${m}`;
    const cur = dealsFact.get(key) || { count: 0, amount: 0 };
    cur.count += 1;
    cur.amount += Number(r.amount) || 0;
    dealsFact.set(key, cur);
  }

  return { leadsFact, dealsFact };
}

export function registerPlans2027Routes(app: Express): void {
  app.get('/api/plans-2027', (req: any, res: any) => {
    try {
      const year = Math.min(2035, Math.max(2024, Number(req.query.year) || 2027));
      let rows = db.prepare(`
        SELECT product_name, month, events_plan, cold_plan, sort_order
        FROM dept_product_plans
        WHERE year = ?
        ORDER BY sort_order ASC, product_name ASC, month ASC
      `).all(year) as any[];

      if (!rows.length && year !== 2027) {
        const templateProducts = db.prepare(`
          SELECT DISTINCT product_name, MIN(sort_order) as sort_order
          FROM dept_product_plans
          WHERE year = 2027
          GROUP BY product_name
          ORDER BY sort_order ASC, product_name ASC
        `).all() as any[];
        rows = [];
        for (const tp of templateProducts) {
          for (let m = 1; m <= 12; m++) {
            rows.push({
              product_name: tp.product_name,
              month: m,
              events_plan: 0,
              cold_plan: 0,
              sort_order: tp.sort_order
            });
          }
        }
      }

      const { leadsFact, dealsFact } = buildYearFacts(year);

      const byProduct = new Map<string, { product_name: string; sort_order: number; months: any[] }>();
      for (const r of rows) {
        if (!byProduct.has(r.product_name)) {
          byProduct.set(r.product_name, {
            product_name: r.product_name,
            sort_order: r.sort_order,
            months: Array.from({ length: 12 }, (_, idx) => ({
              month: idx + 1,
              events_plan: 0,
              cold_plan: 0
            }))
          });
        }
        const mIdx = Number(r.month) - 1;
        if (mIdx >= 0 && mIdx < 12) {
          byProduct.get(r.product_name)!.months[mIdx] = {
            month: r.month,
            events_plan: Number(r.events_plan) || 0,
            cold_plan: Number(r.cold_plan) || 0
          };
        }
      }

      const products = Array.from(byProduct.values()).map(prod => {
        const canon = canonicalProductKey(prod.product_name);
        let yearEvents = 0, yearCold = 0, yearFactLeads = 0, yearPaidCount = 0, yearPaidAmount = 0;

        const months = prod.months.map(m => {
          const totalPlan = m.events_plan + m.cold_plan;
          const key = `${canon}|${m.month}`;
          const factLeads = leadsFact.get(key) || 0;
          const d = dealsFact.get(key) || { count: 0, amount: 0 };
          const paidCount = d.count;
          const paidAmount = Math.round(d.amount * 100) / 100;

          yearEvents += m.events_plan;
          yearCold += m.cold_plan;
          yearFactLeads += factLeads;
          yearPaidCount += paidCount;
          yearPaidAmount += paidAmount;

          return {
            month: m.month,
            events_plan: m.events_plan,
            cold_plan: m.cold_plan,
            total_plan: totalPlan,
            fact_leads: factLeads,
            plan_pct: totalPlan > 0 ? Math.round((factLeads / totalPlan) * 1000) / 10 : null,
            paid_count: paidCount,
            paid_amount: paidAmount,
            lead_to_sale_pct: factLeads > 0 ? Math.round((paidCount / factLeads) * 1000) / 10 : null,
            avg_check: paidCount > 0 ? Math.round(paidAmount / paidCount) : null
          };
        });

        const yearTotalPlan = yearEvents + yearCold;
        yearPaidAmount = Math.round(yearPaidAmount * 100) / 100;

        return {
          product_name: prod.product_name,
          canonical_group: canon,
          sort_order: prod.sort_order,
          months,
          totals: {
            events_plan: yearEvents,
            cold_plan: yearCold,
            total_plan: yearTotalPlan,
            fact_leads: yearFactLeads,
            plan_pct: yearTotalPlan > 0 ? Math.round((yearFactLeads / yearTotalPlan) * 1000) / 10 : null,
            paid_count: yearPaidCount,
            paid_amount: yearPaidAmount,
            lead_to_sale_pct: yearFactLeads > 0 ? Math.round((yearPaidCount / yearFactLeads) * 1000) / 10 : null,
            avg_check: yearPaidCount > 0 ? Math.round(yearPaidAmount / yearPaidCount) : null
          }
        };
      });

      res.json({ year, products });
    } catch (e: any) {
      console.error('Ошибка /api/plans-2027:', e);
      res.status(500).json({ error: 'Ошибка загрузки годового плана' });
    }
  });

  app.post('/api/plans-2027', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
    try {
      const year = Math.min(2035, Math.max(2024, Number(req.body?.year) || 2027));
      const productName = String(req.body?.product_name || '').trim();
      const months = Array.isArray(req.body?.months) ? req.body.months : [];
      const sortOrder = Number(req.body?.sort_order) || 100;

      if (!productName) return res.status(400).json({ error: 'Укажите название продукта' });

      const stmt = db.prepare(`
        INSERT INTO dept_product_plans (year, product_name, month, events_plan, cold_plan, sort_order, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(year, product_name, month) DO UPDATE SET
          events_plan = excluded.events_plan,
          cold_plan = excluded.cold_plan,
          sort_order = excluded.sort_order,
          updated_at = CURRENT_TIMESTAMP
      `);

      db.transaction(() => {
        for (let m = 1; m <= 12; m++) {
          const item = months.find((x: any) => Number(x.month) === m) || months[m - 1] || {};
          const ev = Math.max(0, Math.round(Number(item.events_plan) || 0));
          const cl = Math.max(0, Math.round(Number(item.cold_plan) || 0));
          stmt.run(year, productName, m, ev, cl, sortOrder);
        }
      })();

      logAudit(req.user.id, 'upsert', 'dept_product_plans', `${year}:${productName}`, null, { year, productName });
      res.json({ message: `План «${productName}» на ${year} год сохранён` });
    } catch (e: any) {
      res.status(500).json({ error: 'Ошибка сохранения плана: ' + e.message });
    }
  });

  app.delete('/api/plans-2027/:year/:product', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
    try {
      const year = Number(req.params.year);
      const productName = decodeURIComponent(String(req.params.product || '')).trim();
      if (!year || !productName) return res.status(400).json({ error: 'Неверные параметры' });
      db.prepare('DELETE FROM dept_product_plans WHERE year = ? AND product_name = ?').run(year, productName);
      logAudit(req.user.id, 'delete', 'dept_product_plans', `${year}:${productName}`, null, null);
      res.json({ message: `Продукт «${productName}» удалён из плана ${year}` });
    } catch (e: any) {
      res.status(500).json({ error: 'Ошибка удаления: ' + e.message });
    }
  });
}