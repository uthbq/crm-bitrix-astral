import type { Express } from 'express';
import db from './database';
import { invalidateMappings, logAudit, MAPPING_ROLES } from './mappings';
import { autopilotStatus, autopilotControl, dadataStatus } from './dadata';
import { withCache, canApprove, isDirector, normName, recalcCrossForBase } from './analytics-shared';
import { computeDataIssues } from './analytics-marts';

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
  { role: 'lead_return', re: /возврат|догрев|повторн|реанимац|return|rework/i, strong: /возврат|догрев/i, why: 'название похоже на возврат в работу' },
  { role: 'lead_callback', re: /перезв|callback/i, strong: /перезвонить\s+(лпр|секретар)/i, why: 'статус/поле перезвона' },
  { role: 'lead_talked', re: /дожим|поговорил|разговор.*лпр/i, strong: /дожим\s+на\s+тм/i, why: 'признак разговора с ЛПР' }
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

export function registerAdminRoutes(app: Express): void {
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

  const sugStart = setTimeout(() => { try { refreshSuggestions(); } catch {  } }, 60000);
  sugStart.unref?.();
  const sugInt = setInterval(() => { try { refreshSuggestions(); } catch {  } }, 15 * 60000);
  sugInt.unref?.();
}