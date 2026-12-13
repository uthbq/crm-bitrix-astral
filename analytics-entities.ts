import type { Express } from 'express';
import db from './database';
import { importStatusSql, paymentStageSql, tmSourceSql, tmDealSql } from './mappings';
import { syncDealProducts } from './sync';
import { logSync } from './sync-log';
import {
  withCache, scopeOf, scopeWhere, scopeDealAnyOwner, dealVisible,
  pushLocalDateRange, pushSourceFilter, pushDepartmentFilter,
  actualProductFilter, productGroupFilter, parseProductTariffs,
  isPureDigits, formatDealProductView, EXACT_DEAL_BASE
} from './analytics-shared';

const WORK_FROM = Number(process.env.COMPANY_WORK_FROM) || 9;
const WORK_TO = Number(process.env.COMPANY_WORK_TO) || 18;

export function registerEntityRoutes(app: Express): void {
  app.get('/api/analytics/transferred-leads', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const {
          startDate, endDate, department_id, base_id, product_group,
          source_id, overdue_only, stage_semantic, search
        } = req.query;
        const overdueDays = Math.max(1, Number(req.query.overdueDays) || 3);
        const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));

        const where: string[] = [
          `(d.lead_id IS NOT NULL OR d.tm_manager_id IS NOT NULL OR ${tmDealSql('d')} OR d.base_source IN ('own_segment', 'lead'))`
        ];
        const params: any[] = [];

        const sc = scopeDealAnyOwner(req);
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        pushLocalDateRange(where, params, 'd.created_at', startDate, endDate);
        pushDepartmentFilter(where, params, 'COALESCE(u_tm.department_id, u_op.department_id)', department_id);
        if (base_id) { where.push(`${EXACT_DEAL_BASE} = ?`); params.push(Number(base_id)); }
        if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
        pushSourceFilter(where, params, 'd', source_id);
        if (stage_semantic && ['P', 'S', 'F'].includes(String(stage_semantic))) {
          where.push('COALESCE(d.stage_semantic, \'P\') = ?');
          params.push(String(stage_semantic));
        }
        if (overdue_only === 'true') {
          where.push(`(d.stage_semantic = 'P' OR d.stage_semantic IS NULL) AND CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) >= ?`);
          params.push(overdueDays);
        }
        if (search && String(search).trim()) {
          const q = `%${String(search).trim()}%`;
          where.push(`(d.company_title LIKE ? OR d.inn LIKE ? OR CAST(d.bitrix_deal_id AS TEXT) LIKE ? OR CAST(COALESCE(d.lead_id, '') AS TEXT) LIKE ?)`);
          params.push(q, q, q, q);
        }

        const wSql = 'WHERE ' + where.join(' AND ');

        const summary = db.prepare(`
          SELECT
            COUNT(d.id) as total_transferred,
            SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END) as in_work,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
            SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
            ROUND(SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END), 2) as won_amount,
            ROUND(SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN d.amount ELSE 0 END), 2) as pipeline_amount,
            SUM(CASE WHEN (d.stage_semantic = 'P' OR d.stage_semantic IS NULL)
              AND CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) >= ? THEN 1 ELSE 0 END) as overdue_count
          FROM deals d
          LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
          LEFT JOIN users u_op ON d.manager_id = u_op.bitrix_id
          ${wSql}
        `).get(overdueDays, ...params);

        const rows = db.prepare(`
          SELECT
            d.bitrix_deal_id as deal_id,
            d.lead_id,
            d.created_at as transferred_at,
            d.stage_changed_at,
            COALESCE(d.last_activity_at, d.created_at) as last_activity_at,
            CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) as days_inactive,
            COALESCE(u_tm.login, CASE WHEN COALESCE(d.tm_manager_id, l.manager_id) IS NOT NULL THEN 'ID ' || COALESCE(d.tm_manager_id, l.manager_id) ELSE 'Не указан' END) as tm_manager_name,
            COALESCE(dept_tm.name, 'Без отдела') as tm_department,
            COALESCE(u_op.login, 'ID ' || d.manager_id) as sales_manager_name,
            COALESCE(b.name, 'Без базы') as base_name,
            p.name as raw_product_name, d.products_list as raw_products_list, d.product_tariffs, d.product_field,
            d.inn,
            COALESCE(NULLIF(d.company_title, ''), c.company_name, '—') as company_name,
            COALESCE(NULLIF(d.city_name, ''), c.city, NULLIF(d.region_name, ''), c.region, '—') as city_region,
            COALESCE(d.stage_name, d.stage_id, '—') as stage_name,
            COALESCE(d.stage_semantic, 'P') as stage_semantic,
            COALESCE(d.category_name, 'Общая воронка') as category_name,
            d.amount,
            d.is_cross_sale,
            d.source_name
          FROM deals d
          LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
          LEFT JOIN products p ON p.id = COALESCE(d.actual_product_id, d.product_id, b.main_product_id)
          LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
          LEFT JOIN departments dept_tm ON u_tm.department_id = dept_tm.id
          LEFT JOIN users u_op ON d.manager_id = u_op.bitrix_id
          LEFT JOIN companies c ON c.inn = d.inn
          ${wSql}
          ORDER BY d.created_at DESC
          LIMIT ?
        `).all(...params, limit) as any[];

        const items = rows.map(r => {
          const view = formatDealProductView(r);
          const { raw_products_list, raw_product_name, ...rest } = r;
          return {
            ...rest,
            ...view,
            is_overdue: (r.stage_semantic === 'P' || !r.stage_semantic) && (r.days_inactive >= overdueDays)
          };
        });

        return { summary, items, overdue_days: overdueDays };
      });
      res.json(data);
    } catch (e: any) {
      console.error('Ошибка transferred-leads:', e);
      res.status(500).json({ error: 'Ошибка загрузки переданных лидов' });
    }
  });

  app.get('/api/analytics/stuck', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const entity = req.query.entity === 'leads' ? 'leads' : 'deals';
        const days = Math.max(1, Number(req.query.days) || 3);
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
          const sc = scopeDealAnyOwner(req);
          if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
          if (base_id) { where.push(`${EXACT_DEAL_BASE} = ?`); params.push(base_id); }
          if (product_id) {
            where.push('(COALESCE(d.actual_product_id, d.product_id, b.main_product_id) = ? OR EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id AND (dp.bitrix_product_id = (SELECT bitrix_id FROM products WHERE id = ?) OR norm_name(dp.product_name) = (SELECT norm_name(name) FROM products WHERE id = ?))))');
            params.push(product_id, product_id, product_id);
          }
          pushDepartmentFilter(where, params, 'COALESCE(u_tm.department_id, u.department_id)', department_id);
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
              COALESCE(u_tm.login, '') as tm_manager_name,
              COALESCE(dept.name, 'Без отдела') as department_name,
              COALESCE(d.stage_name, d.stage_id, 'Не указана') as stage,
              COALESCE(d.category_name, 'Общая воронка') as category_name,
              COALESCE(d.last_activity_at, d.created_at) as last_contact_at,
              CAST(julianday('now') - julianday(COALESCE(d.last_activity_at, d.created_at)) AS INTEGER) as days_stuck,
              d.amount
            FROM deals d
            LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
            LEFT JOIN products p ON p.id = COALESCE(d.actual_product_id, d.product_id, b.main_product_id)
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
            LEFT JOIN departments dept ON COALESCE(u_tm.department_id, u.department_id) = dept.id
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
          pushDepartmentFilter(where, params, 'u.department_id', department_id);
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
            if (!productName) productName = 'Без продукта';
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

  app.get('/api/analytics/drilldown', (req: any, res: any) => {
    try {
      const {
        startDate, endDate, base_id, metric, okved, department_id,
        product_id, product_group, product_name, source_id, source_name, onlyTm
      } = req.query;

      if (metric === 'quality_leads' || metric === 'transfers') {
        const where = metric === 'transfers' ? ["l.status_semantic = 'S'"] : ['l.is_quality = 1'];
        const params: any[] = [];
        const sc = scopeWhere(req, 'l.manager_id');
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
        pushDepartmentFilter(where, params, 'u.department_id', department_id);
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
        const dateCol = metric === 'all_deals' ? 'd.created_at' : 'COALESCE(d.stage_changed_at, d.created_at)';
        pushLocalDateRange(where, params, dateCol, startDate, endDate);
        pushDepartmentFilter(where, params, 'COALESCE(u_tm.department_id, u.department_id)', department_id);
        if (base_id) { where.push(`${EXACT_DEAL_BASE} = ?`); params.push(base_id); }
        if (okved) { where.push('COALESCE(d.okved, c.okved) = ?'); params.push(okved); }
        if (product_id) { const f = actualProductFilter(product_id); where.push(f.sql); params.push(...f.params); }
        if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
        if (product_name) {
          where.push('EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id AND norm_name(dp.product_name) = norm_name(?))');
          params.push(String(product_name));
        }
        pushSourceFilter(where, params, 'd', source_id, source_name);
        if (onlyTm === 'true') where.push(tmDealSql('d'));
        const rows = db.prepare(`SELECT d.bitrix_deal_id as b24_id, ${dateCol} as created_at, 'deal' as type,
          d.amount, d.lead_id, d.inn, d.company_title, d.source_id, d.source_name,
          CASE
            WHEN d.lead_id IS NOT NULL THEN 'lead'
            WHEN d.tm_mark = 1 THEN 'tm_mark'
            WHEN ${tmSourceSql('d')} THEN 'tm_source'
            WHEN d.base_source = 'own_segment' AND d.base_id IS NOT NULL THEN 'tm_segment'
            WHEN d.inn IS NOT NULL AND d.inn <> '' AND EXISTS (SELECT 1 FROM leads l_tm WHERE l_tm.inn = d.inn) THEN 'inn'
            ELSE 'other'
          END as tm_reason,
          b.name as base_name, p.name as raw_product_name,
          d.products_list as raw_products_list, d.product_tariffs,
          d.product_field, d.is_cross_sale, COALESCE(d.okved, c.okved) as okved, c.okved_name,
          c.lpr_name, c.lpr_post, c.region, c.city, c.timezone, c.status as company_status,
          COALESCE(d.stage_name, d.stage_id) as stage,
          COALESCE(u_tm.login, u.login, 'ID ' || d.manager_id) as manager_name
          FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
          LEFT JOIN products p ON p.id = COALESCE(d.actual_product_id, d.product_id, b.main_product_id)
          LEFT JOIN users u ON d.manager_id = u.bitrix_id
          LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
          LEFT JOIN companies c ON c.inn = d.inn
          WHERE ${where.join(' AND ')} ORDER BY ${dateCol} DESC LIMIT 200`).all(...params) as any[];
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
        LEFT JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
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
        } catch {  }
      }
      const rows = db.prepare(`SELECT bitrix_row_id, bitrix_product_id, product_name, product_group,
        quantity, price, sum, currency, is_cross_sale, synced_at
        FROM deal_products WHERE bitrix_deal_id = ? ORDER BY id`).all(id);
      res.json({ deal, rows });
    } catch { res.status(500).json({ error: 'Ошибка загрузки товаров сделки' }); }
  });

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
}