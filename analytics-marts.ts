import type { Express } from 'express';
import db from './database';
import { THRESHOLDS } from './config';
import { importStatusSql, paymentStageSql, tmSourceSql, tmDealSql } from './mappings';
import { isMartReady, getDatamartStatus, getCachedDataIssues } from './datamart';
import {
  withCache, scopeWhere, pushLocalDateRange, pushMartDateRange,
  pushSourceFilter, pushDepartmentFilter, getSourcesList,
  actualProductFilter, productGroupFilter, normName, EXACT_DEAL_BASE
} from './analytics-shared';

export function computeDashboard(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, work_type, source_id, onlyTm, department_id } = q;
  if (isMartReady('dm_daily_kpi') && !work_type) {
    const where = ['dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    pushDepartmentFilter(where, params, 'dm.department_id', department_id);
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
  const sc = scopeWhere(req, 'ds.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  if (startDate) { where.push('ds.date >= ?'); params.push(startDate); }
  if (endDate) { where.push('ds.date <= ?'); params.push(endDate); }
  if (base_id) { where.push('ds.base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('ds.product_id = ?'); params.push(product_id); }
  if (work_type) { where.push('ds.work_type = ?'); params.push(work_type); }
  pushDepartmentFilter(where, params, 'u.department_id', department_id);
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  return db.prepare(`SELECT ds.date,
    SUM(ds.total_calls) as total_outbound, SUM(ds.valid_conversations) as valid_conversations,
    SUM(ds.unique_leads) as unique_leads, SUM(ds.quality_leads) as quality_leads,
    SUM(ds.transfers) as transfers, SUM(ds.paid_deals) as paid_deals, SUM(ds.amount_sum) as amount_sum
    FROM daily_stats ds LEFT JOIN users u ON ds.manager_id = u.bitrix_id
    ${w} GROUP BY ds.date ORDER BY ds.date DESC`).all(...params);
}

export function computeManagers(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, department_id, source_id, onlyTm } = q;
  if (isMartReady('dm_daily_kpi')) {
    const where = ['dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    if (product_id) { where.push('dm.product_id = ?'); params.push(Number(product_id)); }
    pushDepartmentFilter(where, params, 'dm.department_id', department_id);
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
  pushDepartmentFilter(where, params, 'u.department_id', department_id);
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

export function computeBases(req: any, q: any) {
  const { startDate, endDate, product_id, okved, source_id, source_name, onlyTm, department_id } = q;
  if (isMartReady('dm_daily_kpi') && !okved && !source_name) {
    const where = ['dm.base_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    pushDepartmentFilter(where, params, 'dm.department_id', department_id);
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
        AND (COALESCE(a.total_leads, 0) > 0 OR COALESCE(a.paid_deals, 0) > 0 OR COALESCE(a.amount_sum, 0) > 0)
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
  pushLocalDateRange(dw, dp, 'COALESCE(d.stage_changed_at, d.created_at)', startDate, endDate);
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
      JOIN bases b ON b.id = ${EXACT_DEAL_BASE}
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

export function computeRefusals(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, product_group, department_id, okved, source_id, source_name } = q;
  if (isMartReady('dm_refusals') && !source_name) {
    const where = ['dm.reason_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
    if (product_id) { where.push('dm.product_id = ?'); params.push(Number(product_id)); }
    if (product_group) { where.push('dm.product_group = ?'); params.push(String(product_group)); }
    pushDepartmentFilter(where, params, 'dm.department_id', department_id);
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
  pushDepartmentFilter(where, params, 'u.department_id', department_id);
  if (okved) { where.push('c.okved = ?'); params.push(okved); }
  pushSourceFilter(where, params, 'l', source_id, source_name);
  return db.prepare(`SELECT r.id, r.name as reason_name, COUNT(l.id) as count
    FROM leads l JOIN refusal_reasons r ON l.refusal_reason_id = r.id
    LEFT JOIN bases b ON l.base_id = b.id
    LEFT JOIN users u ON l.manager_id = u.bitrix_id
    LEFT JOIN companies c ON c.inn = l.inn
    WHERE ${where.join(' AND ')} GROUP BY r.id ORDER BY count DESC`).all(...params);
}

export function computeRefusalsByProduct(req: any, q: any) {
  if (!isMartReady('dm_refusals')) return [];
  const { startDate, endDate, base_id, department_id, okved, source_id } = q;
  const where = ['dm.reason_id > 0'], params: any[] = [];
  const sc = scopeWhere(req, 'dm.manager_id', q);
  if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
  pushMartDateRange(where, params, 'dm.date', startDate, endDate);
  if (base_id) { where.push('dm.base_id = ?'); params.push(Number(base_id)); }
  pushDepartmentFilter(where, params, 'dm.department_id', department_id);
  if (okved) { where.push('dm.okved = ?'); params.push(String(okved)); }
  pushSourceFilter(where, params, 'dm', source_id);

  return db.prepare(`
    SELECT COALESCE(NULLIF(dm.product_group, ''), 'Без продукта') as product_group,
      SUM(dm.refusals_count) as total_refusals,
      SUM(CASE WHEN LOWER(dm.reason_name) LIKE '%контур%' THEN dm.refusals_count ELSE 0 END) as kontur,
      SUM(CASE WHEN LOWER(dm.reason_name) LIKE '%сбис%' THEN dm.refusals_count ELSE 0 END) as sbis,
      SUM(CASE WHEN LOWER(dm.reason_name) LIKE '%конкурент%' AND LOWER(dm.reason_name) NOT LIKE '%контур%' AND LOWER(dm.reason_name) NOT LIKE '%сбис%'
               THEN dm.refusals_count ELSE 0 END) as other_competitors,
      SUM(CASE WHEN LOWER(dm.reason_name) NOT LIKE '%контур%' AND LOWER(dm.reason_name) NOT LIKE '%сбис%' AND LOWER(dm.reason_name) NOT LIKE '%конкурент%'
               THEN dm.refusals_count ELSE 0 END) as other_reasons
    FROM dm_refusals dm
    WHERE ${where.join(' AND ')}
    GROUP BY product_group
    HAVING total_refusals > 0
    ORDER BY (kontur + sbis + other_competitors) DESC, total_refusals DESC
  `).all(...params);
}

export function computeSilentRefusals(req: any, q: any) {
  const { startDate, endDate, department_id, base_id, source_id, source_name } = q;
  if (isMartReady('dm_refusals') && !source_name) {
    const where = ['dm.silent_count > 0', 'dm.manager_id > 0'], params: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
    pushMartDateRange(where, params, 'dm.date', startDate, endDate);
    pushDepartmentFilter(where, params, 'dm.department_id', department_id);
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
  pushDepartmentFilter(where, params, 'u.department_id', department_id);
  if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
  pushSourceFilter(where, params, 'l', source_id, source_name);
  return db.prepare(`SELECT l.manager_id, COALESCE(u.login, 'ID ' || l.manager_id) as manager_name,
    COUNT(l.id) as silent_count FROM leads l LEFT JOIN users u ON l.manager_id = u.bitrix_id
    WHERE ${where.join(' AND ')} GROUP BY l.manager_id ORDER BY silent_count DESC LIMIT 5`).all(...params);
}

export function computeProductsAndCalls(req: any, q: any) {
  const { startDate, endDate, base_id, product_id, okved, source_id, source_name, department_id } = q;

  if (isMartReady('dm_daily_kpi') && isMartReady('dm_calls_coverage') && !okved && !source_name) {
    const lw = ['dm.quality_leads > 0'], lp: any[] = [];
    const scL = scopeWhere(req, 'dm.manager_id', q);
    if (scL.sql) { lw.push(scL.sql); lp.push(...scL.params); }
    pushMartDateRange(lw, lp, 'dm.date', startDate, endDate);
    pushDepartmentFilter(lw, lp, 'dm.department_id', department_id);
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
    pushDepartmentFilter(cw, cp, 'cc.department_id', department_id);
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

  const where = ['l.is_quality = 1'], params: any[] = [];
  const scL = scopeWhere(req, 'l.manager_id', q);
  if (scL.sql) { where.push(scL.sql); params.push(...scL.params); }
  pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
  pushDepartmentFilter(where, params, 'u.department_id', department_id);
  if (base_id) { where.push('l.base_id = ?'); params.push(base_id); }
  if (product_id) { where.push('b.main_product_id = ?'); params.push(product_id); }
  if (okved) { where.push('c.okved = ?'); params.push(okved); }
  pushSourceFilter(where, params, 'l', source_id, source_name);

  const leadsByProduct = db.prepare(`SELECT COALESCE(p.name, 'Без продукта') as product_name,
    COUNT(l.id) as quality_leads FROM leads l
    LEFT JOIN bases b ON l.base_id = b.id
    LEFT JOIN products p ON b.main_product_id = p.id
    LEFT JOIN users u ON l.manager_id = u.bitrix_id
    LEFT JOIN companies c ON c.inn = l.inn
    WHERE ${where.join(' AND ')} GROUP BY p.id ORDER BY quality_leads DESC`).all(...params);

  const cw: string[] = [], cp: any[] = [];
  const scC = scopeWhere(req, 'c.manager_id', q);
  if (scC.sql) { cw.push(scC.sql); cp.push(...scC.params); }
  pushLocalDateRange(cw, cp, 'c.started_at', startDate, endDate);
  if (base_id) { cw.push('COALESCE(c.base_id, l.base_id, d.base_id, 0) = ?'); cp.push(base_id); }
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

export function computeProducts(req: any, q: any) {
  const {
    startDate, endDate, base_id, okved, cross_only,
    source_id, onlyTm, department_id, category_id, product_group, prod_tm_mode
  } = q;

  if (!isMartReady('dm_products_mart')) {
    return { salesByGroup: [], salesByProduct: [], leadsByGroup: [], groupsList: [] };
  }

  const mw: string[] = ['1=1'], mp: any[] = [];
  const sc = scopeWhere(req, 'dm.manager_id', q);
  if (sc.sql) { mw.push(sc.sql); mp.push(...sc.params); }
  pushMartDateRange(mw, mp, 'dm.date', startDate, endDate);
  if (base_id) { mw.push('dm.base_id = ?'); mp.push(Number(base_id)); }
  pushDepartmentFilter(mw, mp, 'dm.department_id', department_id);
  if (category_id !== undefined && category_id !== '') { mw.push('dm.category_id = ?'); mp.push(Number(category_id)); }
  if (okved) { mw.push('dm.okved = ?'); mp.push(String(okved)); }
  if (cross_only === 'true') mw.push('dm.is_cross_sale = 1');

  if (prod_tm_mode === 'source') {
    mw.push(tmSourceSql('dm'));
  } else if (prod_tm_mode === 'segment') {
    mw.push('dm.base_id > 0');
  } else if (prod_tm_mode === 'both') {
    mw.push(`(dm.is_tm = 1 OR dm.base_id > 0 OR ${tmSourceSql('dm')})`);
  } else {
    pushSourceFilter(mw, mp, 'dm', source_id);
    if (onlyTm === 'true') mw.push('dm.is_tm = 1');
  }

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
    ORDER BY won_amount DESC, rows_amount DESC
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
    ORDER BY won_amount DESC, rows_amount DESC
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

export function computeOkved(req: any, q: any) {
  const { startDate, endDate, base_id, department_id, product_id, product_group, onlyTm, source_id, source_name } = q;

  if (!product_id && !product_group && !source_name && isMartReady('dm_deals_funnel')) {
    const mw: string[] = ['1=1'], mp: any[] = [];
    const sc = scopeWhere(req, 'dm.manager_id', q);
    if (sc.sql) { mw.push(sc.sql); mp.push(...sc.params); }
    pushMartDateRange(mw, mp, 'dm.date', startDate, endDate);
    if (base_id) { mw.push('dm.base_id = ?'); mp.push(Number(base_id)); }
    pushDepartmentFilter(mw, mp, 'dm.department_id', department_id);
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
  if (base_id) { where.push(`${EXACT_DEAL_BASE} = ?`); params.push(base_id); }
  pushDepartmentFilter(where, params, 'COALESCE(u_tm.department_id, u.department_id)', department_id);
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
    LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
    LEFT JOIN companies c ON c.inn = d.inn
    LEFT JOIN okved ok ON ok.code = COALESCE(NULLIF(d.okved, ''), c.okved)
    WHERE ${where.join(' AND ')}
    GROUP BY COALESCE(NULLIF(d.okved, ''), c.okved, 'Не указан')
    ORDER BY won_amount DESC, deals_count DESC LIMIT 100`).all(...params);
}

export function computeDataIssues() {
  const cached = getCachedDataIssues();
  if (cached) return cached;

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
  return { total: Object.values(details).reduce((s: number, a: any) => s + a.length, 0), details };
}

export function registerMartRoutes(app: Express): void {
  app.get('/api/sources', (req: any, res: any) => {
    try { res.json(withCache(req, () => getSourcesList())); }
    catch { res.status(500).json({ error: 'Ошибка загрузки источников' }); }
  });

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
          refusalsByProduct: computeRefusalsByProduct(req, curQ),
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

  app.get('/api/analytics/refusals', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeRefusals(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка получения аналитики отказов' }); }
  });

  app.get('/api/analytics/refusals/by-product', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeRefusalsByProduct(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка разбивки отказов по продуктам' }); }
  });

  app.get('/api/analytics/refusals/silent', (req: any, res: any) => {
    try { res.json(withCache(req, () => computeSilentRefusals(req, req.query))); }
    catch { res.status(500).json({ error: 'Ошибка сервера' }); }
  });

  app.get('/api/analytics/refusals/:reason_id/details', (req: any, res: any) => {
    try {
      const { startDate, endDate, base_id, source_id, source_name, department_id } = req.query;
      const where = ['l.refusal_reason_id = ?'], params: any[] = [req.params.reason_id];
      const sc = scopeWhere(req, 'l.manager_id');
      if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
      pushLocalDateRange(where, params, 'l.created_at', startDate, endDate);
      pushDepartmentFilter(where, params, 'u.department_id', department_id);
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
          pushDepartmentFilter(mw, mp, 'dm.department_id', department_id);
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

        const where: string[] = ['1=1'], params: any[] = [];
        const sc = scopeWhere(req, 'd.manager_id');
        if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
        pushLocalDateRange(where, params, 'd.created_at', startDate, endDate);
        if (category_id !== undefined && category_id !== '') { where.push('d.category_id = ?'); params.push(Number(category_id)); }
        pushDepartmentFilter(where, params, 'COALESCE(u_tm.department_id, u.department_id)', department_id);
        if (base_id) { where.push(`${EXACT_DEAL_BASE} = ?`); params.push(Number(base_id)); }
        if (okved) { where.push('d.okved = ?'); params.push(okved); }
        if (cross_only === 'true') where.push('d.is_cross_sale = 1');
        if (product_id) { const f = actualProductFilter(product_id); where.push(f.sql); params.push(...f.params); }
        if (product_group) { const f = productGroupFilter(String(product_group)); where.push(f.sql); params.push(...f.params); }
        pushSourceFilter(where, params, 'd', source_id, source_name);
        if (onlyTm === 'true') where.push(tmDealSql('d'));
        const w = 'WHERE ' + where.join(' AND ');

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
            FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id ${w}`).get(...params);

          byDepartment = db.prepare(`SELECT COALESCE(dept.id, 0) as department_id,
            COALESCE(dept.name, 'Без отдела') as department_name, COUNT(d.id) as total_deals,
            SUM(CASE WHEN d.stage_semantic = 'P' OR d.stage_semantic IS NULL THEN 1 ELSE 0 END) as in_work,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN 1 ELSE 0 END) as won_deals,
            SUM(CASE WHEN d.stage_semantic = 'F' THEN 1 ELSE 0 END) as lost_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' THEN d.amount ELSE 0 END) as won_amount,
            SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals,
            SUM(CASE WHEN d.stage_semantic = 'S' AND d.is_cross_sale = 1 THEN d.amount ELSE 0 END) as cross_amount
            FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
            LEFT JOIN departments dept ON COALESCE(u_tm.department_id, u.department_id) = dept.id
            ${w} GROUP BY COALESCE(dept.id, 0) ORDER BY won_amount DESC, total_deals DESC`).all(...params);

          lossStages = db.prepare(`SELECT COALESCE(d.stage_name, d.stage_id, 'Не указана') as stage_name,
            COALESCE(d.category_name, 'Общая воронка') as category_name, COUNT(d.id) as count, SUM(d.amount) as lost_amount
            FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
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
            FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
            LEFT JOIN users u ON d.manager_id = u.bitrix_id
            LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
            LEFT JOIN departments dept ON COALESCE(u_tm.department_id, u.department_id) = dept.id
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
          FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN users u ON d.manager_id = u.bitrix_id
          LEFT JOIN users u_tm ON COALESCE(d.tm_manager_id, l.manager_id) = u_tm.bitrix_id
          LEFT JOIN companies c ON c.inn = d.inn
          ${w} AND (d.company_title IS NOT NULL OR d.inn IS NOT NULL)
          GROUP BY company_key ORDER BY won_amount DESC, deals_count DESC LIMIT 25`).all(...params) as any[];

        companiesRating = companiesRaw.map(c => ({ ...c, products_list: null }));
        return { categories, sources, summary: summary!, byDepartment: byDepartment!, lossStages: lossStages!, managersRating: managersRating!, companiesRating };
      });
      res.json(data);
    } catch { res.status(500).json({ error: 'Ошибка загрузки аналитики команд' }); }
  });
}