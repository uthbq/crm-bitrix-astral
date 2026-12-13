import type { Express } from 'express';
import db from './database';
import { localDate, localToday, THRESHOLDS } from './config';
import { scopeWhere, scopeAllowsManager, requireRole } from './auth';
import {
  importStatusSql, paymentStageSql, tmSourceSql, tmDealSql, logAudit,
  callbackStatusCodes, talkedStatusCodes, dumpingStatusCodes,
  interestedLprStatusCodes, transferStatusCodes, isLeadRoleConfigured
} from './mappings';
import { normalizeProductGroup } from './datamart';
import { pushDepartmentFilter, EXACT_DEAL_BASE } from './analytics-shared';

const DEFAULT_DAILY_CALLS_ORDINARY = 50;
const DEFAULT_DAILY_CALLS_LEADING = 30;
const DEFAULT_DAILY_LEADS = 2;

const ABSENCE_TYPES = ['vacation', 'sick', 'day_off', 'other'] as const;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function ensureReportsSchema(): void {
  try {
    const planCols = new Set((db.prepare('PRAGMA table_info(plans)').all() as any[]).map(c => c.name));
    if (!planCols.has('weekly_calls_norm')) db.exec('ALTER TABLE plans ADD COLUMN weekly_calls_norm INTEGER DEFAULT 0');
    if (!planCols.has('weekly_leads_norm')) db.exec('ALTER TABLE plans ADD COLUMN weekly_leads_norm INTEGER DEFAULT 0');

    const leadCols = new Set((db.prepare('PRAGMA table_info(leads)').all() as any[]).map(c => c.name));
    if (!leadCols.has('is_lpr_talked')) db.exec('ALTER TABLE leads ADD COLUMN is_lpr_talked INTEGER DEFAULT 0');
    if (!leadCols.has('is_lpr_interested')) db.exec('ALTER TABLE leads ADD COLUMN is_lpr_interested INTEGER DEFAULT 0');
    if (!leadCols.has('is_callback')) db.exec('ALTER TABLE leads ADD COLUMN is_callback INTEGER DEFAULT 0');
    if (!leadCols.has('is_dumping')) db.exec('ALTER TABLE leads ADD COLUMN is_dumping INTEGER DEFAULT 0');

    db.exec(`
      CREATE TABLE IF NOT EXISTS company_holidays (
        date TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT 'Праздничный день',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS manager_absences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        manager_id INTEGER NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'vacation',
        note TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_absences_mgr_dates
        ON manager_absences(manager_id, start_date, end_date);
    `);
  } catch (e: any) {
    console.error('⚠️ Миграция reports schema:', e.message);
  }
}
ensureReportsSchema();

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 120;
const repCache = new Map<string, { exp: number; data: any }>();

function dbVersion(): string {
  const s = (db.prepare(`
    SELECT id FROM sync_log
    WHERE entity IN ('calls', 'leads', 'deals', 'stage_history', 'recalc', 'entity_links', 'turbo')
      AND (processed > 0 OR entity = 'recalc')
    ORDER BY id DESC LIMIT 1
  `).get() as any)?.id || 0;
  const a = (db.prepare('SELECT id FROM audit_log ORDER BY id DESC LIMIT 1').get() as any)?.id || 0;
  return `${s}:${a}`;
}

function withCache<T>(req: any, compute: () => T): T {
  const sc = req.scope;
  const scopeKey = !sc || sc.kind === 'all' ? 'all' : `${sc.kind}:${(sc.managerIds || []).join(',')}`;
  const key = `${dbVersion()}|${scopeKey}|${req.originalUrl}`;
  const now = Date.now();
  const hit = repCache.get(key);
  if (hit && hit.exp > now) return hit.data;

  const data = compute();
  if (repCache.size >= CACHE_MAX) {
    const oldest = repCache.keys().next().value;
    if (oldest !== undefined) repCache.delete(oldest);
  }
  repCache.set(key, { exp: now + CACHE_TTL_MS, data });
  return data;
}

function pushLocalDateRange(
  where: string[], params: any[], col: string, startDate?: any, endDate?: any
): void {
  if (startDate && DATE_RE.test(String(startDate))) {
    const prevDay = new Date(Date.parse(`${startDate}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    where.push(`${col} >= ? AND ${localDate(col)} >= ?`);
    params.push(prevDay, String(startDate));
  }
  if (endDate && DATE_RE.test(String(endDate))) {
    const nextDay = new Date(Date.parse(`${endDate}T00:00:00Z`) + 2 * 86400000).toISOString().slice(0, 10);
    where.push(`${col} < ? AND ${localDate(col)} <= ?`);
    params.push(nextDay, String(endDate));
  }
}

function pushSourceFilter(where: string[], params: any[], alias: string, source_id?: any): void {
  if (source_id === 'TM') {
    where.push(tmSourceSql(alias));
  } else if (source_id !== undefined && source_id !== '') {
    where.push(`${alias}.source_id = ?`);
    params.push(String(source_id));
  }
}

function weekBounds(ymd: string): { start: string; end: string } {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = (dt.getUTCDay() + 6) % 7;
  const mon = new Date(dt.getTime() - dow * 86400000);
  const sun = new Date(mon.getTime() + 6 * 86400000);
  return {
    start: mon.toISOString().slice(0, 10),
    end: sun.toISOString().slice(0, 10)
  };
}

function monthBounds(ym: string): { start: string; end: string } {
  const [y, m] = ym.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, '0')}` };
}

function countWorkingDays(managerId: number | null, startDate: string, endDate: string) {
  if (!DATE_RE.test(startDate) || !DATE_RE.test(endDate) || startDate > endDate) {
    return { workingDays: 0, totalDays: 0, weekends: 0, holidays: 0, absences: 0 };
  }

  const holidayRows = db.prepare(`
    SELECT date FROM company_holidays WHERE date >= ? AND date <= ?
  `).all(startDate, endDate) as any[];
  const holidaySet = new Set(holidayRows.map(r => String(r.date)));

  const absRows = managerId
    ? (db.prepare(`
        SELECT start_date, end_date FROM manager_absences
        WHERE manager_id = ? AND end_date >= ? AND start_date <= ?
      `).all(managerId, startDate, endDate) as any[])
    : [];

  let totalDays = 0, weekends = 0, holidays = 0, absences = 0, workingDays = 0;
  const startMs = Date.parse(`${startDate}T00:00:00Z`);
  const endMs = Date.parse(`${endDate}T00:00:00Z`);
  const maxEnd = Math.min(endMs, startMs + 366 * 86400000);

  for (let ms = startMs; ms <= maxEnd; ms += 86400000) {
    totalDays++;
    const dt = new Date(ms);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) { weekends++; continue; }
    const ymd = dt.toISOString().slice(0, 10);
    if (holidaySet.has(ymd)) { holidays++; continue; }
    if (absRows.some(a => ymd >= a.start_date && ymd <= a.end_date)) { absences++; continue; }
    workingDays++;
  }

  return { workingDays, totalDays, weekends, holidays, absences };
}

function formatShortName(fullName: string | null, login: string): string {
  const s = String(fullName || '').trim();
  if (s) {
    const parts = s.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return `${parts[0]} ${parts[1][0].toUpperCase()}.`;
    return parts[0];
  }
  return login;
}

function extractProductNames(
  rawTariffs: any,
  productField: any,
  leadProductName: any,
  leadProductGroup: any,
  dealProducts: any,
  mainProductName: any
): string[] {
  const out = new Set<string>();
  const addClean = (rawGrp: any, rawNm: any) => {
    const g = String(rawGrp ?? '').trim();
    const n = String(rawNm ?? '').trim();
    if (!g && !n) return;
    if (/^\d+$/.test(g) && /^\d+$/.test(n)) return;
    const short = normalizeProductGroup(g, n);
    if (short && short !== 'Без продукта') out.add(short);
  };

  if (rawTariffs) {
    try {
      const arr = JSON.parse(rawTariffs);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const s = String(item || '').trim();
          if (!s) continue;
          const idx = s.indexOf(':');
          if (idx > 0) addClean(s.slice(0, idx), s.slice(idx + 1));
          else if (!/^\d+$/.test(s)) addClean('', s);
        }
      }
    } catch {}
  }

  if (!out.size && productField) {
    for (const part of String(productField).split(/[,;|+]/)) {
      const t = part.trim();
      if (t && !/^\d+$/.test(t)) addClean('', t);
    }
  }

  if (!out.size && (leadProductName || leadProductGroup)) {
    addClean(leadProductGroup, leadProductName);
  }

  if (!out.size && dealProducts) {
    for (const part of String(dealProducts).split(/[,;|+]/)) {
      const t = part.trim();
      if (t && !/^\d+$/.test(t)) addClean('', t);
    }
  }

  if (!out.size && mainProductName) {
    addClean('', mainProductName);
  }

  return [...out];
}

function fetchDealProductsByLeadIds(leadIds: number[]): Map<number, string> {
  const map = new Map<number, string>();
  for (let i = 0; i < leadIds.length; i += 500) {
    const chunk = leadIds.slice(i, i + 500);
    const ph = chunk.map(() => '?').join(',');
    for (const r of db.prepare(`
      SELECT d.lead_id, GROUP_CONCAT(DISTINCT COALESCE(NULLIF(dp.product_group, ''), dp.product_name)) as products
      FROM deals d
      JOIN deal_products dp ON dp.bitrix_deal_id = d.bitrix_deal_id
      WHERE d.lead_id IN (${ph})
      GROUP BY d.lead_id
    `).all(...chunk) as any[]) {
      if (r.lead_id && r.products) map.set(Number(r.lead_id), r.products);
    }
  }
  return map;
}

function getManagerMeta(bitrixId: number) {
  const u = db.prepare(`
    SELECT u.id, u.bitrix_id, u.login, u.qualification, u.qualification_set_by,
      COALESCE(d.name, 'Без отдела') as department_name
    FROM users u
    LEFT JOIN departments d ON u.department_id = d.id
    WHERE u.bitrix_id = ?
  `).get(bitrixId) as any;

  const nameRow = db.prepare(`
    SELECT manager_name as name FROM leads WHERE manager_id = ? AND manager_name IS NOT NULL AND manager_name <> '' LIMIT 1
  `).get(bitrixId) as any
    || db.prepare(`
    SELECT responsible_name as name FROM calls WHERE manager_id = ? AND responsible_name IS NOT NULL AND responsible_name <> '' LIMIT 1
  `).get(bitrixId) as any;

  const qualKnown = !!(u?.qualification && u?.qualification_set_by != null);
  const isLeading = qualKnown && u.qualification === 'ведущий';
  const threshold = isLeading ? THRESHOLDS.leading : THRESHOLDS.ordinary;
  const login = u?.login || `ID ${bitrixId}`;
  const fullName = nameRow?.name || null;

  return {
    bitrix_id: bitrixId,
    login,
    full_name: fullName,
    short_name: formatShortName(fullName, login),
    department_name: u?.department_name || 'Без отдела',
    qualification: qualKnown ? u.qualification : null,
    applied_qualification: qualKnown ? u.qualification : 'обычный',
    is_leading: isLeading,
    qualification_missing: !qualKnown,
    threshold,
    daily_calls_default: isLeading ? DEFAULT_DAILY_CALLS_LEADING : DEFAULT_DAILY_CALLS_ORDINARY,
    daily_leads_default: DEFAULT_DAILY_LEADS
  };
}

function countTransferredUnits(managerId: number, startDate: string, endDate: string): { leads: number; units: number } {
  const trCodes = transferStatusCodes();
  const trPh = trCodes.map(() => '?').join(',');
  const leadMap = new Map<number, {
    tariffs: any; productField: any; leadProdName: any; leadProdGroup: any; mainProduct: any;
  }>();

  const shW = ["sh.entity = 'lead'", `sh.to_stage_id IN (${trPh})`];
  const shP: any[] = [...trCodes];
  pushLocalDateRange(shW, shP, 'sh.changed_at', startDate, endDate);
  shW.push('(l.manager_id = ? OR sh.changed_by_id = ?)');
  shP.push(managerId, managerId);

  for (const r of db.prepare(`
    SELECT DISTINCT sh.entity_id as lead_id, l.product_tariffs, l.product_field,
      pl.name as lead_prod_name, pl.product_group as lead_prod_group,
      p.name as main_product_name
    FROM stage_history sh
    LEFT JOIN leads l ON l.bitrix_lead_id = sh.entity_id
    LEFT JOIN products pl ON pl.id = l.product_id
    LEFT JOIN bases b ON b.id = l.base_id
    LEFT JOIN products p ON p.id = b.main_product_id
    WHERE ${shW.join(' AND ')}
  `).all(...shP) as any[]) {
    leadMap.set(Number(r.lead_id), {
      tariffs: r.product_tariffs,
      productField: r.product_field,
      leadProdName: r.lead_prod_name,
      leadProdGroup: r.lead_prod_group,
      mainProduct: r.main_product_name
    });
  }

  if (leadMap.size === 0) {
    const lw = ['l.manager_id = ?', "(l.is_quality = 1 OR l.status_semantic = 'S')"];
    const lp: any[] = [managerId];
    pushLocalDateRange(lw, lp, 'COALESCE(l.status_changed_at, l.created_at)', startDate, endDate);
    for (const r of db.prepare(`
      SELECT l.bitrix_lead_id as lead_id, l.product_tariffs, l.product_field,
        pl.name as lead_prod_name, pl.product_group as lead_prod_group,
        p.name as main_product_name
      FROM leads l
      LEFT JOIN products pl ON pl.id = l.product_id
      LEFT JOIN bases b ON b.id = l.base_id
      LEFT JOIN products p ON p.id = b.main_product_id
      WHERE ${lw.join(' AND ')}
    `).all(...lp) as any[]) {
      leadMap.set(Number(r.lead_id), {
        tariffs: r.product_tariffs,
        productField: r.product_field,
        leadProdName: r.lead_prod_name,
        leadProdGroup: r.lead_prod_group,
        mainProduct: r.main_product_name
      });
    }
  }

  if (leadMap.size === 0) return { leads: 0, units: 0 };

  const dealProdMap = fetchDealProductsByLeadIds([...leadMap.keys()]);
  let units = 0;
  for (const [lid, meta] of leadMap.entries()) {
    const prods = extractProductNames(
      meta.tariffs, meta.productField, meta.leadProdName, meta.leadProdGroup,
      dealProdMap.get(lid), meta.mainProduct
    );
    units += Math.max(1, prods.length);
  }
  return { leads: leadMap.size, units };
}

function calcWeeklyPlans(managerId: number, refDate: string, mgr: ReturnType<typeof getManagerMeta>) {
  const wb = weekBounds(refDate);
  const cal = countWorkingDays(managerId, wb.start, wb.end);
  const month = refDate.slice(0, 7);
  const plan = db.prepare('SELECT * FROM plans WHERE manager_id = ? AND month = ?').get(managerId, month) as any;

  const baseDailyCalls = plan?.weekly_calls_norm > 0
    ? Number(plan.weekly_calls_norm) / 5
    : (plan?.calls_norm > 0 && plan?.working_days > 0
        ? Number(plan.calls_norm) / Number(plan.working_days)
        : mgr.daily_calls_default);

  const baseDailyLeads = plan?.weekly_leads_norm > 0
    ? Number(plan.weekly_leads_norm) / 5
    : (plan?.leads_norm > 0 && plan?.working_days > 0
        ? Number(plan.leads_norm) / Number(plan.working_days)
        : mgr.daily_leads_default);

  const weeklyCallsTarget = Math.round(baseDailyCalls * cal.workingDays);
  const weeklyLeadsTarget = Math.round(baseDailyLeads * cal.workingDays);

  const cw = ['c.manager_id = ?', "c.direction = 'outgoing'", 'c.started_at IS NOT NULL'];
  const cp: any[] = [managerId];
  pushLocalDateRange(cw, cp, 'c.started_at', wb.start, wb.end);
  const cRow = db.prepare(`
    SELECT COUNT(c.id) as outbound,
      SUM(CASE WHEN c.duration_seconds >= ? THEN 1 ELSE 0 END) as valid_calls
    FROM calls c WHERE ${cw.join(' AND ')}
  `).get(mgr.threshold, ...cp) as any;

  const tr = countTransferredUnits(managerId, wb.start, wb.end);
  const validCalls = cRow?.valid_calls || 0;

  const xw = ['d.is_cross_sale = 1', 'COALESCE(d.tm_manager_id, l.manager_id, d.manager_id) = ?'];
  const xp: any[] = [managerId];
  pushLocalDateRange(xw, xp, 'COALESCE(d.stage_changed_at, d.created_at)', wb.start, wb.end);
  const crossRow = db.prepare(`
    SELECT COUNT(d.id) as cnt
    FROM deals d LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
    WHERE ${xw.join(' AND ')}
  `).get(...xp) as any;

  return {
    week_start: wb.start,
    week_end: wb.end,
    working_days: cal.workingDays,
    excluded_holidays: cal.holidays,
    excluded_absences: cal.absences,
    calls_fact: validCalls,
    outbound_fact: cRow?.outbound || 0,
    calls_target: weeklyCallsTarget,
    calls_pct: weeklyCallsTarget > 0 ? Math.round((validCalls / weeklyCallsTarget) * 100) : null,
    connections_fact: tr.units,
    connections_leads: tr.leads,
    connections_target: weeklyLeadsTarget,
    connections_pct: weeklyLeadsTarget > 0 ? Math.round((tr.units / weeklyLeadsTarget) * 100) : null,
    cross_fact: crossRow?.cnt || 0,
    cross_target: cal.workingDays,
    source: (plan?.weekly_calls_norm > 0 || plan?.weekly_leads_norm > 0)
      ? 'weekly_plan'
      : (plan?.calls_norm > 0 || plan?.leads_norm > 0 ? 'from_monthly' : 'auto_default')
  };
}

export function registerReportRoutes(app: Express): void {

  app.get('/api/holidays', (req: any, res: any) => {
    try {
      const year = /^\d{4}$/.test(String(req.query.year || '')) ? String(req.query.year) : '';
      const rows = year
        ? db.prepare('SELECT date, name FROM company_holidays WHERE date LIKE ? ORDER BY date ASC').all(`${year}-%`)
        : db.prepare('SELECT date, name FROM company_holidays ORDER BY date ASC').all();
      res.json(rows);
    } catch {
      res.status(500).json({ error: 'Ошибка загрузки праздников' });
    }
  });

  app.post('/api/holidays', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
    try {
      const list = Array.isArray(req.body?.dates)
        ? req.body.dates
        : [{ date: req.body?.date, name: req.body?.name }];
      const valid = list.filter((x: any) => DATE_RE.test(String(x?.date || '')));
      if (!valid.length) return res.status(400).json({ error: 'Укажите дату в формате ГГГГ-ММ-ДД' });

      const stmt = db.prepare(`
        INSERT INTO company_holidays (date, name) VALUES (?, ?)
        ON CONFLICT(date) DO UPDATE SET name = excluded.name
      `);
      db.transaction(() => {
        for (const item of valid) {
          stmt.run(String(item.date), String(item.name || 'Праздничный день').trim() || 'Праздничный день');
        }
      })();
      logAudit(req.user.id, 'upsert', 'company_holidays', valid.map((v: any) => v.date).join(','), null, valid);
      res.json({ message: `Сохранено праздничных дней: ${valid.length}`, saved: valid.length });
    } catch {
      res.status(500).json({ error: 'Ошибка сохранения праздника' });
    }
  });

  app.delete('/api/holidays/:date', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
    const date = String(req.params.date || '');
    const before = db.prepare('SELECT * FROM company_holidays WHERE date = ?').get(date);
    try {
      db.prepare('DELETE FROM company_holidays WHERE date = ?').run(date);
      logAudit(req.user.id, 'delete', 'company_holidays', date, before, null);
      res.json({ message: 'Праздничный день удалён' });
    } catch {
      res.status(500).json({ error: 'Ошибка удаления' });
    }
  });

  app.get('/api/absences', (req: any, res: any) => {
    try {
      const { month } = req.query;
      const where: string[] = ['1=1'];
      const params: any[] = [];
      const sc = scopeWhere(req, 'a.manager_id');
      if (sc.sql) { where.push(sc.sql); params.push(...sc.params); }
      if (month && /^\d{4}-\d{2}$/.test(String(month))) {
        const mb = monthBounds(String(month));
        where.push('a.end_date >= ? AND a.start_date <= ?');
        params.push(mb.start, mb.end);
      }
      res.json(db.prepare(`
        SELECT a.*, COALESCE(u.login, 'ID ' || a.manager_id) as manager_name
        FROM manager_absences a
        LEFT JOIN users u ON u.bitrix_id = a.manager_id
        WHERE ${where.join(' AND ')}
        ORDER BY a.start_date DESC, a.id DESC
      `).all(...params));
    } catch {
      res.status(500).json({ error: 'Ошибка загрузки отсутствий' });
    }
  });

  app.post('/api/absences', requireRole('DIRECTOR', 'HEAD_OF_DEPT', 'MANAGER'), (req: any, res: any) => {
    const targetManagerId = req.body.manager_id ? Number(req.body.manager_id) : req.scope?.bitrixId;
    const { start_date, end_date, type, note } = req.body;
    if (!targetManagerId || !DATE_RE.test(String(start_date || '')) || !DATE_RE.test(String(end_date || ''))) {
      return res.status(400).json({ error: 'Укажите сотрудника, дату начала и дату окончания' });
    }
    if (String(start_date) > String(end_date)) {
      return res.status(400).json({ error: 'Дата начала не может быть позже даты окончания' });
    }
    if (!scopeAllowsManager(req, targetManagerId)) {
      return res.status(403).json({ error: 'Отсутствия можно задавать только себе или своей команде' });
    }
    const cleanType = ABSENCE_TYPES.includes(type) ? type : 'vacation';
    try {
      const info = db.prepare(`
        INSERT INTO manager_absences (manager_id, start_date, end_date, type, note)
        VALUES (?, ?, ?, ?, ?)
      `).run(targetManagerId, String(start_date), String(end_date), cleanType, note ? String(note).trim() : null);
      logAudit(req.user.id, 'create', 'manager_absences', info.lastInsertRowid, null, { ...req.body, manager_id: targetManagerId });
      res.json({ id: info.lastInsertRowid, message: 'Отсутствие добавлено, нормы пересчитаются автоматически' });
    } catch {
      res.status(500).json({ error: 'Ошибка сохранения отсутствия' });
    }
  });

  app.delete('/api/absences/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT', 'MANAGER'), (req: any, res: any) => {
    const id = Number(req.params.id);
    const before = db.prepare('SELECT * FROM manager_absences WHERE id = ?').get(id) as any;
    if (!before) return res.status(404).json({ error: 'Запись не найдена' });
    if (!scopeAllowsManager(req, before.manager_id)) {
      return res.status(403).json({ error: 'Нет прав на удаление чужого отсутствия' });
    }
    try {
      db.prepare('DELETE FROM manager_absences WHERE id = ?').run(id);
      logAudit(req.user.id, 'delete', 'manager_absences', id, before, null);
      res.json({ message: 'Запись об отсутствии удалена' });
    } catch {
      res.status(500).json({ error: 'Ошибка удаления' });
    }
  });

  app.get('/api/calendar/working-days', (req: any, res: any) => {
    try {
      const month = /^\d{4}-\d{2}$/.test(String(req.query.month || ''))
        ? String(req.query.month)
        : localToday().slice(0, 7);
      const managerId = req.query.manager_id ? Number(req.query.manager_id) : null;
      if (managerId && !scopeAllowsManager(req, managerId)) {
        return res.status(403).json({ error: 'Чужие данные недоступны' });
      }
      const mb = monthBounds(month);
      const cal = countWorkingDays(managerId, mb.start, mb.end);
      const mgr = managerId ? getManagerMeta(managerId) : null;
      const dailyCalls = mgr ? mgr.daily_calls_default : DEFAULT_DAILY_CALLS_ORDINARY;
      const dailyLeads = DEFAULT_DAILY_LEADS;

      res.json({
        month,
        ...mb,
        ...cal,
        daily_calls_default: dailyCalls,
        daily_leads_default: dailyLeads,
        auto_monthly_calls: dailyCalls * cal.workingDays,
        auto_monthly_leads: dailyLeads * cal.workingDays,
        auto_weekly_calls: dailyCalls * 5,
        auto_weekly_leads: dailyLeads * 5
      });
    } catch {
      res.status(500).json({ error: 'Ошибка расчёта рабочих дней' });
    }
  });

  app.get('/api/reports/manager', (req: any, res: any) => {
    try {
      const requestedId = req.query.manager_id ? Number(req.query.manager_id) : req.scope?.bitrixId;
      if (!requestedId) return res.status(400).json({ error: 'Укажите manager_id сотрудника' });
      if (!scopeAllowsManager(req, requestedId)) return res.status(403).json({ error: 'Чужой отчёт недоступен' });

      const data = withCache(req, () => {
        const today = localToday();
        const startDate = req.query.startDate ? String(req.query.startDate) : today;
        const endDate = req.query.endDate ? String(req.query.endDate) : startDate;
        const sourceId = req.query.source_id ? String(req.query.source_id) : '';

        const mgr = getManagerMeta(requestedId);
        const lprConfigured = isLeadRoleConfigured('lead_talked');
        const dumpingConfigured = isLeadRoleConfigured('lead_dumping');
        const cbCodes = new Set(callbackStatusCodes());
        const cbConfigured = isLeadRoleConfigured('lead_callback') || cbCodes.size > 0;
        const talkedCodes = new Set(talkedStatusCodes());
        const dumpCodes = new Set(dumpingStatusCodes());
        const trCodes = new Set(transferStatusCodes());

        const companyKeyOf = (companyId: any, inn: any, leadId: any, fallback: string): string => {
          if (companyId) return `company:${companyId}`;
          if (inn && String(inn).trim()) return `inn:${String(inn).trim()}`;
          if (leadId) return `lead:${leadId}`;
          return fallback;
        };

        const cw = ['c.manager_id = ?', "c.direction = 'outgoing'", 'c.started_at IS NOT NULL'];
        const cp: any[] = [requestedId];
        pushLocalDateRange(cw, cp, 'c.started_at', startDate, endDate);
        if (sourceId) {
          const lsw: string[] = [], lsp: any[] = [];
          const dsw: string[] = [], dsp: any[] = [];
          pushSourceFilter(lsw, lsp, 'l', sourceId);
          pushSourceFilter(dsw, dsp, 'dd', sourceId);
          cw.push(`((${lsw.join(' AND ')}) OR (${dsw.join(' AND ')}))`);
          cp.push(...lsp, ...dsp);
        }

        const calls = db.prepare(`
          SELECT c.bitrix_call_id, c.duration_seconds, c.owner_type, c.owner_id,
            c.company_id, c.inn, c.primary_lead_id as lead_id,
            l.company_id as lead_company_id, l.inn as lead_inn,
            dd.company_id as deal_company_id, dd.inn as deal_inn,
            COALESCE(
              l.base_id,
              CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END,
              l2.base_id,
              c.base_id,
              0
            ) as eff_base_id,
            COALESCE(b.name, 'Без базы') as base_name
          FROM calls c
          LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
          LEFT JOIN deals dd ON dd.bitrix_deal_id = c.primary_deal_id
          LEFT JOIN leads l2 ON dd.lead_id = l2.bitrix_lead_id
          LEFT JOIN bases b ON b.id = COALESCE(
            l.base_id,
            CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END,
            l2.base_id,
            c.base_id,
            0
          )
          WHERE ${cw.join(' AND ')}
        `).all(...cp) as any[];

        let totalOutbound = 0;
        let validConversations = 0;

        interface BaseAcc {
          base_id: number;
          base_name: string;
          outbound_calls: number;
          valid_calls: number;
          contacts: Set<string>;
          talked: Set<string>;
          dumping: Set<string>;
          transferredLeads: Set<number>;
          transferredUnits: number;
          callbacks: Set<number>;
          products: Set<string>;
        }
        const byBase = new Map<number, BaseAcc>();
        const getBase = (id: number, name: string): BaseAcc => {
          let acc = byBase.get(id);
          if (!acc) {
            acc = {
              base_id: id,
              base_name: name || 'Без базы',
              outbound_calls: 0,
              valid_calls: 0,
              contacts: new Set(),
              talked: new Set(),
              dumping: new Set(),
              transferredLeads: new Set(),
              transferredUnits: 0,
              callbacks: new Set(),
              products: new Set()
            };
            byBase.set(id, acc);
          }
          return acc;
        };

        for (const c of calls) {
          totalOutbound++;
          const isValid = (c.duration_seconds || 0) >= mgr.threshold;
          if (isValid) validConversations++;

          const acc = getBase(Number(c.eff_base_id) || 0, c.base_name);
          acc.outbound_calls++;
          if (isValid) acc.valid_calls++;

          const contactKey = companyKeyOf(
            c.company_id || c.lead_company_id || c.deal_company_id,
            c.inn || c.lead_inn || c.deal_inn,
            c.lead_id,
            c.owner_id ? `${c.owner_type}:${c.owner_id}` : `call:${c.bitrix_call_id}`
          );
          acc.contacts.add(contactKey);
          if (isValid && !lprConfigured) acc.talked.add(contactKey);
        }

        const transferredMeta = new Map<number, {
          baseId: number; tariffs: any; productField: any; leadProdName: any; leadProdGroup: any; mainProduct: any;
        }>();

        const shW = ["sh.entity = 'lead'"];
        const shP: any[] = [];
        pushLocalDateRange(shW, shP, 'sh.changed_at', startDate, endDate);
        shW.push('(l.manager_id = ? OR sh.changed_by_id = ?)');
        shP.push(requestedId, requestedId);
        if (sourceId) pushSourceFilter(shW, shP, 'l', sourceId);

        const historyRows = db.prepare(`
          SELECT sh.entity_id as lead_id, sh.to_stage_id, sh.to_stage_name, sh.to_semantic,
            l.company_id, l.inn, l.is_lpr_talked, l.is_lpr_interested, l.is_callback, l.is_dumping,
            COALESCE(l.base_id, 0) as eff_base_id,
            COALESCE(b.name, 'Без базы') as base_name,
            l.product_tariffs, l.product_field,
            pl.name as lead_prod_name, pl.product_group as lead_prod_group,
            p.name as main_product_name
          FROM stage_history sh
          LEFT JOIN leads l ON l.bitrix_lead_id = sh.entity_id
          LEFT JOIN products pl ON pl.id = l.product_id
          LEFT JOIN bases b ON b.id = l.base_id
          LEFT JOIN products p ON p.id = b.main_product_id
          WHERE ${shW.join(' AND ')}
        `).all(...shP) as any[];

        const hasHistory = historyRows.length > 0;
        for (const h of historyRows) {
          const baseId = Number(h.eff_base_id) || 0;
          const acc = getBase(baseId, h.base_name);
          const key = companyKeyOf(h.company_id, h.inn, h.lead_id, `lead:${h.lead_id}`);
          acc.contacts.add(key);

          const stId = String(h.to_stage_id || '');
          const stNameNorm = String(h.to_stage_name || '').toLowerCase();
          const isDumping = h.is_dumping === 1 || dumpCodes.has(stId) || stNameNorm.includes('демпинг');

          if (isDumping) {
            acc.dumping.add(key);
            acc.talked.add(key);
          }
          if (h.is_lpr_talked === 1 || h.is_lpr_interested === 1 || talkedCodes.has(stId) || stNameNorm.includes('дожим')) {
            acc.talked.add(key);
          }
          if (trCodes.has(stId) || h.to_semantic === 'S') {
            const lid = Number(h.lead_id);
            acc.transferredLeads.add(lid);
            acc.talked.add(key);
            transferredMeta.set(lid, {
              baseId,
              tariffs: h.product_tariffs,
              productField: h.product_field,
              leadProdName: h.lead_prod_name,
              leadProdGroup: h.lead_prod_group,
              mainProduct: h.main_product_name
            });
          }
          if (h.is_callback === 1 || cbCodes.has(stId) || stNameNorm.includes('перезвон')) {
            acc.callbacks.add(Number(h.lead_id));
          }
        }

        const lw = ['l.manager_id = ?'];
        const lp: any[] = [requestedId];
        pushLocalDateRange(lw, lp, 'COALESCE(l.status_changed_at, l.updated_at, l.created_at)', startDate, endDate);
        if (sourceId) pushSourceFilter(lw, lp, 'l', sourceId);

        const touchedLeads = db.prepare(`
          SELECT l.bitrix_lead_id as lead_id, l.status_id, l.status_semantic, l.is_quality,
            l.is_lpr_talked, l.is_lpr_interested, l.is_callback, l.is_dumping,
            l.company_id, l.inn,
            COALESCE(l.base_id, 0) as eff_base_id,
            COALESCE(b.name, 'Без базы') as base_name,
            l.product_tariffs, l.product_field,
            pl.name as lead_prod_name, pl.product_group as lead_prod_group,
            p.name as main_product_name,
            bs.name as status_name
          FROM leads l
          LEFT JOIN products pl ON pl.id = l.product_id
          LEFT JOIN bases b ON b.id = l.base_id
          LEFT JOIN products p ON p.id = b.main_product_id
          LEFT JOIN b24_lead_statuses bs ON bs.id = l.status_id
          WHERE ${lw.join(' AND ')}
        `).all(...lp) as any[];

        for (const l of touchedLeads) {
          const stId = String(l.status_id || '');
          const stNameNorm = String(l.status_name || '').toLowerCase();
          const isTransferred = l.is_quality === 1 || l.status_semantic === 'S' || trCodes.has(stId);
          const isCallback = l.is_callback === 1 || cbCodes.has(stId) || stNameNorm.includes('перезвон');
          const isDumping = l.is_dumping === 1 || dumpCodes.has(stId) || stNameNorm.includes('демпинг');
          const isTalked = l.is_lpr_talked === 1 || l.is_lpr_interested === 1 || isDumping || talkedCodes.has(stId) || stNameNorm.includes('дожим');
          if (!isTransferred && !isCallback && !isTalked) continue;

          const baseId = Number(l.eff_base_id) || 0;
          const acc = getBase(baseId, l.base_name);
          const key = companyKeyOf(l.company_id, l.inn, l.lead_id, `lead:${l.lead_id}`);
          acc.contacts.add(key);

          if (isDumping) acc.dumping.add(key);
          if (isTalked) acc.talked.add(key);
          if (isTransferred) {
            const lid = Number(l.lead_id);
            acc.transferredLeads.add(lid);
            acc.talked.add(key);
            if (!transferredMeta.has(lid)) {
              transferredMeta.set(lid, {
                baseId,
                tariffs: l.product_tariffs,
                productField: l.product_field,
                leadProdName: l.lead_prod_name,
                leadProdGroup: l.lead_prod_group,
                mainProduct: l.main_product_name
              });
            }
          }
          if (isCallback) acc.callbacks.add(Number(l.lead_id));
        }

        if (transferredMeta.size > 0) {
          const dealProdMap = fetchDealProductsByLeadIds([...transferredMeta.keys()]);
          for (const [lid, meta] of transferredMeta.entries()) {
            const acc = byBase.get(meta.baseId);
            if (!acc) continue;
            const prods = extractProductNames(
              meta.tariffs, meta.productField, meta.leadProdName, meta.leadProdGroup,
              dealProdMap.get(lid), meta.mainProduct
            );
            acc.transferredUnits += Math.max(1, prods.length);
            for (const pn of prods) acc.products.add(pn);
          }
        }

        const basesReport = Array.from(byBase.values())
          .filter(b => b.contacts.size > 0 || b.transferredLeads.size > 0 || b.callbacks.size > 0)
          .map(b => {
            const contacts = b.contacts.size;
            const talked = b.talked.size;
            const dumping = b.dumping.size;
            const talkedForConv = Math.max(0, talked - dumping);
            const transferredLeads = b.transferredLeads.size;
            const transferredUnits = b.transferredUnits || transferredLeads;
            const callbacks = b.callbacks.size;
            const conversionPct = talkedForConv > 0 ? Math.round((transferredLeads / talkedForConv) * 100) : 0;
            return {
              base_id: b.base_id,
              base_name: b.base_name,
              outbound_calls: b.outbound_calls,
              valid_calls: b.valid_calls,
              contacts,
              talked,
              dumping,
              transferred: transferredUnits,
              transferred_leads: transferredLeads,
              callbacks,
              products: [...b.products],
              conversion_pct: conversionPct
            };
          })
          .sort((a, b) => (b.transferred - a.transferred) || (b.contacts - a.contacts));

        const weekly = calcWeeklyPlans(requestedId, endDate, mgr);

        const lines: string[] = [];
        lines.push(`${mgr.short_name} ${validConversations} звонок(ов) (от ${mgr.threshold} сек; наборов: ${totalOutbound})`);
        for (const b of basesReport) {
          const prodSuffix = b.transferred > 0 && b.products.length > 0 ? ` на ${b.products.join('+')}` : '';
          lines.push(`База ${b.base_name} из ${b.contacts} контактов, ${b.talked} поговорили, ${b.transferred} передано${prodSuffix}`);
          if (b.dumping > 0) lines.push(`из них демпинг: ${b.dumping} (вне конверсии)`);
          if (b.callbacks > 0) lines.push(`+${b.callbacks} перезвонить`);
          lines.push(`Конверсия ${b.conversion_pct}%`);
        }
        if (basesReport.length === 0) lines.push('Нет активности по базам за выбранный период.');
        lines.push('');
        lines.push(`Еженедельный план по подключениям выполнен на ${weekly.connections_pct !== null ? weekly.connections_pct + '%' : '— (нет рабочих дней)'}`);
        if (weekly.cross_fact > 0) lines.push(`Бонусный кросс за неделю: ${weekly.cross_fact} (вне общего плана)`);
        lines.push(`Еженедельный план по звонкам выполнен на ${weekly.calls_pct !== null ? weekly.calls_pct + '%' : '— (нет рабочих дней)'}`);

        const notes: string[] = [];
        if (mgr.qualification_missing) {
          notes.push(`Квалификация сотрудника не подтверждена — применён порог ${THRESHOLDS.ordinary} сек и норма ${DEFAULT_DAILY_CALLS_ORDINARY} зв./день.`);
        }
        if (!lprConfigured) {
          notes.push('Поле «Дожим на ТМ ЛПРа» / «Поговорили с ЛПР» в Б24 ещё не настроено — временно считаются уникальные компании с разговором ≥ порога.');
        }
        if (!dumpingConfigured) {
          notes.push('Поле «Демпинг» ещё не добавлено в Б24 — после настройки демпинг будет выделяться отдельно и исключаться из конверсии.');
        }
        if (!cbConfigured) {
          notes.push('Поля «Перезвонить ЛПР» и «Перезвонить Секретарь» ещё не добавлены в Б24.');
        }
        if (!hasHistory) {
          notes.push('За этот период нет записей в stage_history — переходы взяты по текущему статусу лидов.');
        }

        return {
          period: { startDate, endDate },
          manager: mgr,
          totals: {
            outbound_calls: totalOutbound,
            valid_conversations: validConversations,
            contacts: basesReport.reduce((s, b) => s + b.contacts, 0),
            talked: basesReport.reduce((s, b) => s + b.talked, 0),
            dumping: basesReport.reduce((s, b) => s + b.dumping, 0),
            transferred: basesReport.reduce((s, b) => s + b.transferred, 0),
            transferred_leads: basesReport.reduce((s, b) => s + b.transferred_leads, 0),
            callbacks: basesReport.reduce((s, b) => s + b.callbacks, 0)
          },
          bases: basesReport,
          weekly_plan: weekly,
          formatted_text: lines.join('\n'),
          notes
        };
      });

      res.json(data);
    } catch (e: any) {
      console.error('Ошибка формирования отчёта менеджера:', e);
      res.status(500).json({ error: 'Ошибка формирования отчёта: ' + e.message });
    }
  });

  app.get('/api/reports/monthly-payroll', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const month = /^\d{4}-\d{2}$/.test(String(req.query.month || ''))
          ? String(req.query.month)
          : localToday().slice(0, 7);
        const { start, end } = monthBounds(month);
        const departmentId = req.query.department_id;
        const sourceId = req.query.source_id ? String(req.query.source_id) : '';
        const onlyTm = req.query.onlyTm === 'true';

        const uw = ["u.role IN ('MANAGER', 'HEAD_OF_DEPT')", 'u.bitrix_id IS NOT NULL', "u.login NOT LIKE 'system_bot_%'"];
        const up: any[] = [];
        const scU = scopeWhere(req, 'u.bitrix_id');
        if (scU.sql) { uw.push(scU.sql); up.push(...scU.params); }
        pushDepartmentFilter(uw, up, 'u.department_id', departmentId);

        const users = db.prepare(`
          SELECT u.bitrix_id, u.login, u.qualification, u.qualification_set_by, u.department_id,
            COALESCE(d.name, 'Без отдела') as department_name,
            p.working_days as plan_working_days,
            COALESCE(p.calls_norm, 0) as calls_norm,
            COALESCE(p.leads_norm, 0) as leads_norm,
            COALESCE(p.weekly_calls_norm, 0) as weekly_calls_norm,
            COALESCE(p.weekly_leads_norm, 0) as weekly_leads_norm
          FROM users u
          LEFT JOIN departments d ON u.department_id = d.id
          LEFT JOIN plans p ON p.manager_id = u.bitrix_id AND p.month = ?
          WHERE ${uw.join(' AND ')}
          ORDER BY department_name ASC, u.login ASC
        `).all(month, ...up) as any[];

        const cw = ["c.direction = 'outgoing'", 'c.manager_id IS NOT NULL', 'c.started_at IS NOT NULL'];
        const cp: any[] = [];
        const scC = scopeWhere(req, 'c.manager_id');
        if (scC.sql) { cw.push(scC.sql); cp.push(...scC.params); }
        pushLocalDateRange(cw, cp, 'c.started_at', start, end);
        pushDepartmentFilter(cw, cp, 'u.department_id', departmentId);
        const callsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT c.manager_id, COUNT(c.id) as outbound,
            SUM(CASE WHEN c.duration_seconds >= (
              CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
                   THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
            ) THEN 1 ELSE 0 END) as valid_calls,
            COUNT(DISTINCT COALESCE(c.company_id, c.primary_lead_id)) as contacted_companies,
            COUNT(DISTINCT ${localDate('c.started_at')}) as active_days
          FROM calls c
          LEFT JOIN users u ON c.manager_id = u.bitrix_id
          WHERE ${cw.join(' AND ')}
          GROUP BY c.manager_id
        `).all(...cp) as any[]) {
          callsByMgr.set(Number(r.manager_id), r);
        }

        const IMP = importStatusSql('l.status_id');
        const lw = ['l.manager_id IS NOT NULL', 'l.created_at IS NOT NULL'];
        const lp: any[] = [];
        const scL = scopeWhere(req, 'l.manager_id');
        if (scL.sql) { lw.push(scL.sql); lp.push(...scL.params); }
        pushLocalDateRange(lw, lp, 'l.created_at', start, end);
        pushDepartmentFilter(lw, lp, 'u.department_id', departmentId);
        pushSourceFilter(lw, lp, 'l', sourceId);
        const leadsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT l.manager_id,
            SUM(CASE WHEN NOT ${IMP} THEN 1 ELSE 0 END) as unique_leads,
            SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) as quality_leads,
            SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END) as transfers,
            SUM(CASE WHEN l.status_semantic = 'F' THEN 1 ELSE 0 END) as refusals
          FROM leads l
          LEFT JOIN users u ON l.manager_id = u.bitrix_id
          WHERE ${lw.join(' AND ')}
          GROUP BY l.manager_id
        `).all(...lp) as any[]) {
          leadsByMgr.set(Number(r.manager_id), r);
        }

        const qLeads = db.prepare(`
          SELECT l.bitrix_lead_id as lead_id, l.manager_id, l.product_tariffs, l.product_field,
            pl.name as lead_prod_name, pl.product_group as lead_prod_group,
            p.name as main_product_name
          FROM leads l
          LEFT JOIN users u ON l.manager_id = u.bitrix_id
          LEFT JOIN products pl ON pl.id = l.product_id
          LEFT JOIN bases b ON b.id = l.base_id
          LEFT JOIN products p ON p.id = b.main_product_id
          WHERE ${lw.join(' AND ')} AND l.is_quality = 1
        `).all(...lp) as any[];
        const dealProdMap = qLeads.length
          ? fetchDealProductsByLeadIds(qLeads.map(r => Number(r.lead_id)))
          : new Map<number, string>();
        const unitsByMgr = new Map<number, number>();
        for (const q of qLeads) {
          const mid = Number(q.manager_id);
          const prods = extractProductNames(
            q.product_tariffs, q.product_field, q.lead_prod_name, q.lead_prod_group,
            dealProdMap.get(Number(q.lead_id)), q.main_product_name
          );
          unitsByMgr.set(mid, (unitsByMgr.get(mid) || 0) + Math.max(1, prods.length));
        }

        const PAY = paymentStageSql('d');
        const dealOwnerExpr = 'COALESCE(d.tm_manager_id, l.manager_id, d.manager_id)';
        const dw = [PAY, 'COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL'];
        const dp: any[] = [];
        pushLocalDateRange(dw, dp, 'COALESCE(d.stage_changed_at, d.created_at)', start, end);
        pushDepartmentFilter(dw, dp, 'u.department_id', departmentId);
        pushSourceFilter(dw, dp, 'd', sourceId);
        if (onlyTm) dw.push(tmDealSql('d'));
        const dealsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT ${dealOwnerExpr} as owner_mgr,
            COUNT(d.id) as paid_deals,
            ROUND(SUM(d.amount), 2) as paid_amount,
            SUM(CASE WHEN d.is_cross_sale = 1 THEN 1 ELSE 0 END) as cross_deals
          FROM deals d
          LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN users u ON ${dealOwnerExpr} = u.bitrix_id
          WHERE ${dw.join(' AND ')} AND ${dealOwnerExpr} IS NOT NULL
          GROUP BY owner_mgr
        `).all(...dp) as any[]) {
          dealsByMgr.set(Number(r.owner_mgr), r);
        }

        const rows = users.map(u => {
          const mid = Number(u.bitrix_id);
          const c = callsByMgr.get(mid) || {};
          const l = leadsByMgr.get(mid) || {};
          const d = dealsByMgr.get(mid) || {};
          const qualKnown = !!(u.qualification && u.qualification_set_by != null);
          const isLeading = qualKnown && u.qualification === 'ведущий';
          const threshold = isLeading ? THRESHOLDS.leading : THRESHOLDS.ordinary;

          const cal = countWorkingDays(mid, start, end);
          const workingDays = u.plan_working_days != null && Number(u.plan_working_days) > 0
            ? Number(u.plan_working_days)
            : cal.workingDays;
          const callsTarget = u.calls_norm > 0
            ? Number(u.calls_norm)
            : (isLeading ? DEFAULT_DAILY_CALLS_LEADING : DEFAULT_DAILY_CALLS_ORDINARY) * workingDays;
          const leadsTarget = u.leads_norm > 0
            ? Number(u.leads_norm)
            : DEFAULT_DAILY_LEADS * workingDays;

          const outbound = c.outbound || 0;
          const validCalls = c.valid_calls || 0;
          const uniqueLeads = l.unique_leads || 0;
          const qualityLeads = l.quality_leads || 0;
          const qualityUnits = unitsByMgr.get(mid) || qualityLeads;
          const transfers = l.transfers || 0;
          const paidDeals = d.paid_deals || 0;
          const paidAmount = d.paid_amount || 0;

          return {
            manager_id: mid,
            login: u.login,
            department_id: u.department_id || 0,
            department_name: u.department_name,
            qualification: qualKnown ? u.qualification : 'не задана',
            threshold,
            active_days: c.active_days || 0,
            working_days: workingDays,
            absences_days: cal.absences,
            holidays_days: cal.holidays,
            outbound_calls: outbound,
            valid_conversations: validCalls,
            connection_rate: outbound > 0 ? Math.round((validCalls / outbound) * 100) : 0,
            contacted_leads: c.contacted_companies || 0,
            unique_leads: uniqueLeads,
            quality_leads: qualityUnits,
            quality_leads_raw: qualityLeads,
            transfers,
            refusals: l.refusals || 0,
            paid_deals: paidDeals,
            cross_deals: d.cross_deals || 0,
            paid_amount: paidAmount,
            calls_norm: callsTarget,
            leads_norm: leadsTarget,
            calls_plan_pct: callsTarget > 0 ? Math.round((validCalls / callsTarget) * 100) : null,
            leads_plan_pct: leadsTarget > 0 ? Math.round((qualityUnits / leadsTarget) * 100) : null,
            lead_to_quality_pct: uniqueLeads > 0 ? Math.round((qualityLeads / uniqueLeads) * 100) : null,
            quality_to_sale_pct: qualityLeads > 0 ? Math.round((paidDeals / qualityLeads) * 100) : null
          };
        }).filter(r =>
          r.outbound_calls > 0 || r.unique_leads > 0 || r.quality_leads > 0
          || r.paid_deals > 0 || r.absences_days > 0
        );

        const deptMap = new Map<string, any>();
        for (const r of rows) {
          const key = r.department_name;
          let d = deptMap.get(key);
          if (!d) {
            d = {
              department_name: key, managers_count: 0,
              valid_conversations: 0, calls_norm: 0,
              quality_leads: 0, leads_norm: 0,
              cross_deals: 0, paid_deals: 0, paid_amount: 0
            };
            deptMap.set(key, d);
          }
          d.managers_count++;
          d.valid_conversations += r.valid_conversations;
          d.calls_norm += r.calls_norm;
          d.quality_leads += r.quality_leads;
          d.leads_norm += r.leads_norm;
          d.cross_deals += r.cross_deals;
          d.paid_deals += r.paid_deals;
          d.paid_amount = Math.round((d.paid_amount + r.paid_amount) * 100) / 100;
        }
        const departments_summary = Array.from(deptMap.values()).map(d => ({
          ...d,
          calls_plan_pct: d.calls_norm > 0 ? Math.round((d.valid_conversations / d.calls_norm) * 100) : null,
          leads_plan_pct: d.leads_norm > 0 ? Math.round((d.quality_leads / d.leads_norm) * 100) : null
        }));

        return { month, startDate: start, endDate: end, rows, departments_summary };
      });

      res.json(data);
    } catch (e: any) {
      console.error('Ошибка месячного отчёта:', e);
      res.status(500).json({ error: 'Ошибка формирования месячного отчёта' });
    }
  });

  app.get('/api/analytics/conversions-funnel', (req: any, res: any) => {
    try {
      const data = withCache(req, () => {
        const { startDate, endDate, base_id, department_id, source_id, onlyTm } = req.query;
        const IMP = importStatusSql('l.status_id');
        const PAY = paymentStageSql('d');
        const talkedCodes = talkedStatusCodes();
        const dumpCodes = dumpingStatusCodes();
        const interestedCodes = interestedLprStatusCodes();
        const lprConfigured = isLeadRoleConfigured('lead_talked');
        const dumpingConfigured = isLeadRoleConfigured('lead_dumping') || dumpCodes.length > 0;
        const interestedConfigured = isLeadRoleConfigured('lead_lpr_interested');

        const callBaseExpr = `COALESCE(l.base_id, CASE WHEN dd.base_source IN ('own_segment', 'lead') THEN dd.base_id END, l2.base_id, c.base_id, 0)`;
        const cwB = ["c.direction = 'outgoing'", 'c.started_at IS NOT NULL'];
        const cpB: any[] = [];
        const scC = scopeWhere(req, 'c.manager_id');
        if (scC.sql) { cwB.push(scC.sql); cpB.push(...scC.params); }
        pushLocalDateRange(cwB, cpB, 'c.started_at', startDate, endDate);
        if (base_id) { cwB.push(`${callBaseExpr} = ?`); cpB.push(Number(base_id)); }
        pushDepartmentFilter(cwB, cpB, 'u.department_id', department_id);

        const callsByBase = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT ${callBaseExpr} as eff_base_id,
            COUNT(c.id) as outbound_calls,
            SUM(CASE WHEN c.duration_seconds >= (
              CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
                   THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
            ) THEN 1 ELSE 0 END) as valid_conversations
          FROM calls c
          LEFT JOIN users u ON c.manager_id = u.bitrix_id
          LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
          LEFT JOIN deals dd ON dd.bitrix_deal_id = c.primary_deal_id
          LEFT JOIN leads l2 ON dd.lead_id = l2.bitrix_lead_id
          WHERE ${cwB.join(' AND ')}
          GROUP BY eff_base_id
        `).all(...cpB) as any[]) {
          callsByBase.set(Number(r.eff_base_id), r);
        }

        const lwB = ['l.created_at IS NOT NULL'];
        const lpB: any[] = [];
        const scL = scopeWhere(req, 'l.manager_id');
        if (scL.sql) { lwB.push(scL.sql); lpB.push(...scL.params); }
        pushLocalDateRange(lwB, lpB, 'l.created_at', startDate, endDate);
        if (base_id) { lwB.push('COALESCE(l.base_id, 0) = ?'); lpB.push(Number(base_id)); }
        pushDepartmentFilter(lwB, lpB, 'u.department_id', department_id);
        pushSourceFilter(lwB, lpB, 'l', source_id);

        const talkedSql = lprConfigured
          ? (talkedCodes.length
              ? `(l.is_lpr_talked = 1 OR l.status_id IN (${talkedCodes.map(c => `'${c}'`).join(',')}))`
              : 'l.is_lpr_talked = 1')
          : '0';
        const dumpSql = dumpingConfigured
          ? (dumpCodes.length
              ? `(l.is_dumping = 1 OR l.status_id IN (${dumpCodes.map(c => `'${c}'`).join(',')}))`
              : 'l.is_dumping = 1')
          : '0';
        const interestedSql = interestedConfigured
          ? (interestedCodes.length
              ? `(l.is_lpr_interested = 1 OR l.status_id IN (${interestedCodes.map(c => `'${c}'`).join(',')}))`
              : 'l.is_lpr_interested = 1')
          : '0';

        const uniqCompanyExpr = `COALESCE(CAST(NULLIF(l.company_id, 0) AS TEXT), NULLIF(TRIM(l.inn), ''), 'lead:' || l.bitrix_lead_id)`;

        const leadsByBase = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT COALESCE(l.base_id, 0) as eff_base_id,
            COUNT(l.id) as total_leads,
            SUM(CASE WHEN ${IMP} THEN 1 ELSE 0 END) as import_leads,
            COUNT(DISTINCT CASE WHEN NOT ${IMP} THEN ${uniqCompanyExpr} END) as taken_in_work,
            SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) as quality_leads,
            SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END) as transfers,
            SUM(CASE WHEN l.status_semantic = 'F' THEN 1 ELSE 0 END) as refusals,
            SUM(CASE WHEN ${dumpSql} THEN 1 ELSE 0 END) as dumping_raw,
            SUM(CASE WHEN ${talkedSql} OR ${dumpSql} OR ${interestedSql} OR l.is_quality = 1 THEN 1 ELSE 0 END) as lpr_talks_raw,
            SUM(CASE WHEN ${interestedSql} THEN 1 ELSE 0 END) as lpr_interested_raw
          FROM leads l
          LEFT JOIN users u ON l.manager_id = u.bitrix_id
          WHERE ${lwB.join(' AND ')}
          GROUP BY eff_base_id
        `).all(...lpB) as any[]) {
          leadsByBase.set(Number(r.eff_base_id), r);
        }

        const dealOwnerExpr = 'COALESCE(d.tm_manager_id, l.manager_id, d.manager_id)';
        const exactBaseExpr = `COALESCE(${EXACT_DEAL_BASE}, 0)`;
        const dwB = ['COALESCE(d.stage_changed_at, d.created_at) IS NOT NULL', PAY];
        const dpB: any[] = [];
        const scD = scopeWhere(req, dealOwnerExpr);
        if (scD.sql) { dwB.push(scD.sql); dpB.push(...scD.params); }
        pushLocalDateRange(dwB, dpB, 'COALESCE(d.stage_changed_at, d.created_at)', startDate, endDate);
        if (base_id) { dwB.push(`${exactBaseExpr} = ?`); dpB.push(Number(base_id)); }
        pushDepartmentFilter(dwB, dpB, 'u.department_id', department_id);
        pushSourceFilter(dwB, dpB, 'd', source_id);
        if (onlyTm === 'true') dwB.push(tmDealSql('d'));

        const dealsByBase = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT ${exactBaseExpr} as eff_base_id,
            COUNT(d.id) as paid_deals,
            COUNT(DISTINCT CASE WHEN d.lead_id IS NOT NULL THEN d.lead_id END) as unique_paid_leads,
            SUM(CASE WHEN d.lead_id IS NULL THEN 1 ELSE 0 END) as deals_without_lead,
            ROUND(SUM(d.amount), 2) as paid_amount
          FROM deals d
          LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN users u ON ${dealOwnerExpr} = u.bitrix_id
          WHERE ${dwB.join(' AND ')}
          GROUP BY eff_base_id
        `).all(...dpB) as any[]) {
          dealsByBase.set(Number(r.eff_base_id), r);
        }

        const baseNames = new Map<number, { name: string; main_product: string }>();
        for (const b of db.prepare(`
          SELECT b.id, b.name, COALESCE(p.name, 'Не назначен') as main_product
          FROM bases b LEFT JOIN products p ON b.main_product_id = p.id
        `).all() as any[]) {
          baseNames.set(Number(b.id), { name: b.name, main_product: b.main_product });
        }
        const rulesMap = new Map<number, any>();
        for (const r of db.prepare('SELECT * FROM conversion_rules').all() as any[]) {
          rulesMap.set(Number(r.base_id), r);
        }

        const allBaseIds = new Set<number>([...callsByBase.keys(), ...leadsByBase.keys(), ...dealsByBase.keys()]);
        const pct = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 1000) / 10 : null);

        const byBase = Array.from(allBaseIds).map(bid => {
          const c = callsByBase.get(bid) || {};
          const l = leadsByBase.get(bid) || {};
          const d = dealsByBase.get(bid) || {};
          const meta = baseNames.get(bid);

          const outbound = c.outbound_calls || 0;
          const validConv = c.valid_conversations || 0;
          const taken = l.taken_in_work || 0;
          const quality = l.quality_leads || 0;
          const transfers = l.transfers || 0;
          const dumping = dumpingConfigured ? (l.dumping_raw || 0) : 0;
          const lprTalks = lprConfigured ? (l.lpr_talks_raw || 0) : null;
          const lprTalksClean = lprTalks !== null ? Math.max(0, lprTalks - dumping) : null;
          const lprInterested = (lprConfigured && interestedConfigured) ? (l.lpr_interested_raw || 0) : null;
          const paidDeals = d.paid_deals || 0;
          const uniquePaidLeads = d.unique_paid_leads || 0;

          return {
            base_id: bid,
            base_name: meta?.name || (bid === 0 ? 'Без базы' : `База #${bid}`),
            main_product_name: meta?.main_product || 'Не назначен',
            has_custom_rule: rulesMap.has(bid),
            outbound_calls: outbound,
            valid_conversations: validConv,
            total_leads: l.total_leads || 0,
            import_leads: l.import_leads || 0,
            taken_in_work: taken,
            quality_leads: quality,
            transfers,
            lpr_talks: lprTalks,
            dumping_count: dumping,
            lpr_interested: lprInterested,
            refusals: l.refusals || 0,
            paid_deals: paidDeals,
            unique_paid_leads: uniquePaidLeads,
            deals_without_lead: d.deals_without_lead || 0,
            paid_amount: d.paid_amount || 0,
            conv_calls_to_talk: pct(validConv, outbound),
            conv_transfer_from_all_talks: pct(quality, validConv),
            conv_transfer_from_lpr: lprTalksClean !== null ? pct(quality, lprTalksClean) : null,
            conv_lpr_from_all_talks: lprTalks !== null ? pct(lprTalks, validConv) : null,
            conv_interested_from_lpr: (lprInterested !== null && lprTalksClean !== null) ? pct(lprInterested, lprTalksClean) : null,
            conv_work_to_quality: pct(quality, taken),
            conv_quality_to_sale: pct(uniquePaidLeads, quality),
            conv_quality_to_deals: pct(paidDeals, quality)
          };
        }).sort((a, b) => (b.paid_amount - a.paid_amount) || (b.quality_leads - a.quality_leads) || (b.taken_in_work - a.taken_in_work));

        const callsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT c.manager_id,
            COUNT(c.id) as outbound_calls,
            SUM(CASE WHEN c.duration_seconds >= (
              CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
                   THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
            ) THEN 1 ELSE 0 END) as valid_conversations
          FROM calls c
          LEFT JOIN users u ON c.manager_id = u.bitrix_id
          LEFT JOIN leads l ON l.bitrix_lead_id = c.primary_lead_id
          LEFT JOIN deals dd ON dd.bitrix_deal_id = c.primary_deal_id
          LEFT JOIN leads l2 ON dd.lead_id = l2.bitrix_lead_id
          WHERE ${cwB.join(' AND ')} AND c.manager_id IS NOT NULL
          GROUP BY c.manager_id
        `).all(...cpB) as any[]) {
          callsByMgr.set(Number(r.manager_id), r);
        }

        const leadsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT l.manager_id,
            COUNT(DISTINCT CASE WHEN NOT ${IMP} THEN ${uniqCompanyExpr} END) as taken_in_work,
            SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) as quality_leads,
            SUM(CASE WHEN l.status_semantic = 'S' THEN 1 ELSE 0 END) as transfers,
            SUM(CASE WHEN l.status_semantic = 'F' THEN 1 ELSE 0 END) as refusals,
            SUM(CASE WHEN ${dumpSql} THEN 1 ELSE 0 END) as dumping_raw,
            SUM(CASE WHEN ${talkedSql} OR ${dumpSql} OR ${interestedSql} OR l.is_quality = 1 THEN 1 ELSE 0 END) as lpr_talks_raw,
            SUM(CASE WHEN ${interestedSql} THEN 1 ELSE 0 END) as lpr_interested_raw
          FROM leads l
          LEFT JOIN users u ON l.manager_id = u.bitrix_id
          WHERE ${lwB.join(' AND ')} AND l.manager_id IS NOT NULL
          GROUP BY l.manager_id
        `).all(...lpB) as any[]) {
          leadsByMgr.set(Number(r.manager_id), r);
        }

        const dealsByMgr = new Map<number, any>();
        for (const r of db.prepare(`
          SELECT ${dealOwnerExpr} as owner_mgr,
            COUNT(d.id) as paid_deals,
            COUNT(DISTINCT CASE WHEN d.lead_id IS NOT NULL THEN d.lead_id END) as unique_paid_leads,
            ROUND(SUM(d.amount), 2) as paid_amount
          FROM deals d
          LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
          LEFT JOIN users u ON ${dealOwnerExpr} = u.bitrix_id
          WHERE ${dwB.join(' AND ')} AND ${dealOwnerExpr} IS NOT NULL
          GROUP BY owner_mgr
        `).all(...dpB) as any[]) {
          dealsByMgr.set(Number(r.owner_mgr), r);
        }

        const mgrMeta = new Map<number, any>();
        for (const u of db.prepare(`
          SELECT u.bitrix_id, u.login, COALESCE(d.name, 'Без отдела') as department_name
          FROM users u LEFT JOIN departments d ON u.department_id = d.id
          WHERE u.bitrix_id IS NOT NULL
        `).all() as any[]) {
          mgrMeta.set(Number(u.bitrix_id), u);
        }

        const allMgrIds = new Set<number>([...callsByMgr.keys(), ...leadsByMgr.keys(), ...dealsByMgr.keys()]);
        const byManager = Array.from(allMgrIds).map(mid => {
          const c = callsByMgr.get(mid) || {};
          const l = leadsByMgr.get(mid) || {};
          const d = dealsByMgr.get(mid) || {};
          const meta = mgrMeta.get(mid);

          const outbound = c.outbound_calls || 0;
          const validConv = c.valid_conversations || 0;
          const taken = l.taken_in_work || 0;
          const quality = l.quality_leads || 0;
          const transfers = l.transfers || 0;
          const dumping = dumpingConfigured ? (l.dumping_raw || 0) : 0;
          const lprTalks = lprConfigured ? (l.lpr_talks_raw || 0) : null;
          const lprTalksClean = lprTalks !== null ? Math.max(0, lprTalks - dumping) : null;
          const lprInterested = (lprConfigured && interestedConfigured) ? (l.lpr_interested_raw || 0) : null;
          const paidDeals = d.paid_deals || 0;
          const uniquePaidLeads = d.unique_paid_leads || 0;

          return {
            manager_id: mid,
            manager_name: meta?.login || `ID ${mid}`,
            department_name: meta?.department_name || 'Без отдела',
            outbound_calls: outbound,
            valid_conversations: validConv,
            taken_in_work: taken,
            quality_leads: quality,
            transfers,
            lpr_talks: lprTalks,
            dumping_count: dumping,
            lpr_interested: lprInterested,
            refusals: l.refusals || 0,
            paid_deals: paidDeals,
            unique_paid_leads: uniquePaidLeads,
            paid_amount: d.paid_amount || 0,
            conv_calls_to_talk: pct(validConv, outbound),
            conv_transfer_from_all_talks: pct(quality, validConv),
            conv_transfer_from_lpr: lprTalksClean !== null ? pct(quality, lprTalksClean) : null,
            conv_lpr_from_all_talks: lprTalks !== null ? pct(lprTalks, validConv) : null,
            conv_interested_from_lpr: (lprInterested !== null && lprTalksClean !== null) ? pct(lprInterested, lprTalksClean) : null,
            conv_work_to_quality: pct(quality, taken),
            conv_quality_to_sale: pct(uniquePaidLeads, quality),
            conv_quality_to_deals: pct(paidDeals, quality)
          };
        }).sort((a, b) => (b.paid_amount - a.paid_amount) || (b.quality_leads - a.quality_leads) || (b.valid_conversations - a.valid_conversations));

        const totals = byBase.reduce((acc, b) => {
          acc.outbound_calls += b.outbound_calls;
          acc.valid_conversations += b.valid_conversations;
          acc.taken_in_work += b.taken_in_work;
          acc.quality_leads += b.quality_leads;
          acc.transfers += b.transfers;
          acc.dumping_count += b.dumping_count;
          if (b.lpr_talks !== null) acc.lpr_talks += b.lpr_talks;
          if (b.lpr_interested !== null) acc.lpr_interested += b.lpr_interested;
          acc.paid_deals += b.paid_deals;
          acc.unique_paid_leads += b.unique_paid_leads;
          acc.deals_without_lead += b.deals_without_lead;
          acc.paid_amount += b.paid_amount;
          return acc;
        }, {
          outbound_calls: 0, valid_conversations: 0, taken_in_work: 0, quality_leads: 0,
          transfers: 0, dumping_count: 0, lpr_talks: 0, lpr_interested: 0,
          paid_deals: 0, unique_paid_leads: 0, deals_without_lead: 0, paid_amount: 0
        });

        const totalLprClean = Math.max(0, totals.lpr_talks - totals.dumping_count);

        return {
          lpr_mapping_configured: lprConfigured,
          dumping_mapping_configured: dumpingConfigured,
          interested_mapping_configured: interestedConfigured,
          totals: {
            ...totals,
            lpr_talks: lprConfigured ? totals.lpr_talks : null,
            lpr_interested: (lprConfigured && interestedConfigured) ? totals.lpr_interested : null,
            paid_amount: Math.round(totals.paid_amount * 100) / 100,
            conv_calls_to_talk: pct(totals.valid_conversations, totals.outbound_calls),
            conv_transfer_from_all_talks: pct(totals.quality_leads, totals.valid_conversations),
            conv_transfer_from_lpr: lprConfigured ? pct(totals.quality_leads, totalLprClean) : null,
            conv_lpr_from_all_talks: lprConfigured ? pct(totals.lpr_talks, totals.valid_conversations) : null,
            conv_interested_from_lpr: (lprConfigured && interestedConfigured) ? pct(totals.lpr_interested, totalLprClean) : null,
            conv_work_to_quality: pct(totals.quality_leads, totals.taken_in_work),
            conv_quality_to_sale: pct(totals.unique_paid_leads, totals.quality_leads),
            conv_quality_to_deals: pct(totals.paid_deals, totals.quality_leads)
          },
          selected_rule: base_id ? (rulesMap.get(Number(base_id)) || null) : null,
          byBase: byBase.slice(0, 150),
          byManager: byManager.slice(0, 100)
        };
      });

      res.json(data);
    } catch (e: any) {
      console.error('Ошибка воронки конверсий:', e);
      res.status(500).json({ error: 'Ошибка расчёта воронки конверсий' });
    }
  });
}