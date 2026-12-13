import type { Express } from 'express';
import db from './database';
import { ALLOW_HEURISTICS } from './config';

export interface MappingRow {
  id: number; role: string; entity: string; source_kind: string;
  source_code: string; source_title: string | null; match_value: string;
  note: string | null; enabled: number; rule_version: number; updated_at: string;
}

export const MAPPING_ROLES = [
  { role: 'lead_import',         entity: 'lead', kind: 'status', required: true,  heuristic: true,
    label: 'Импорт / Поступило', hint: 'Исключается из знаменателя конверсий. Можно выбрать несколько статусов.' },
  { role: 'lead_talked',         entity: 'lead', kind: 'field',  required: false, heuristic: false,
    label: 'Поговорили с ЛПР (вкл. «Дожим на ТМ ЛПРа»)', hint: 'Поле/статус карточки лида (например, «Дожим на ТМ ЛПРа»). Включает конверсии по ЛПР.' },
  { role: 'lead_dumping',        entity: 'lead', kind: 'field',  required: false, heuristic: false,
    label: 'Демпинг (не прошли 1-й отбор по цене)', hint: 'Учитывается в поговоривших с ЛПР, исключается из знаменателя конверсии и выделяется отдельно в отчётах.' },
  { role: 'lead_lpr_interested', entity: 'lead', kind: 'field',  required: false, heuristic: false,
    label: 'Поле «Заинтересованный ЛПР»', hint: 'Пользовательское поле/статус для конверсии «Заинтересованные ЛПР / Разговоры с ЛПР».' },
  { role: 'lead_callback',       entity: 'lead', kind: 'field',  required: false, heuristic: true,
    label: 'Перезвонить («Перезвонить ЛПР» / «Перезвонить Секретарь»)', hint: 'Поля или статусы перезвона — оба учитываются в показателе «+N перезвонить».' },
  { role: 'lead_quality',        entity: 'lead', kind: 'status', required: true,  heuristic: true,
    label: 'Качественный лид', hint: 'Бизнес-критерий: разговор с ЛПР + готовность к демо/КП. Статус или поле со значением.' },
  { role: 'lead_transfer',       entity: 'lead', kind: 'status', required: true,  heuristic: false,
    label: 'Передача в продажу / корп', hint: 'Событие передачи. До настройки метрика «Передано» провизорная.' },
  { role: 'lead_return',         entity: 'lead', kind: 'status', required: false, heuristic: true,
    label: 'Возврат в работу (догрев / кросс)', hint: 'Статусы возврата. История циклов строится по stage_history.' },
  { role: 'lead_refusal_field',  entity: 'lead', kind: 'field',  required: true,  heuristic: true,
    label: 'Поле «Причина отказа»', hint: 'Поле лида, из которого берётся текст причины.' },
  { role: 'lead_product_field',  entity: 'lead', kind: 'field',  required: false, heuristic: true,
    label: 'Поле «Продукт» лида', hint: 'Продукт в карточке лида (несколько продуктов: КЦР+МЧД считаются как 2 передачи).' },
  { role: 'deal_product_field',  entity: 'deal', kind: 'field',  required: true,  heuristic: true,
    label: 'Поле «Продукт» сделки', hint: 'Сравнивается с товарами для проверки расхождений.' },
  { role: 'deal_tm_mark',        entity: 'deal', kind: 'field',  required: true,  heuristic: true,
    label: 'Метка ТМ в сделке', hint: 'Признак принадлежности продажи телемаркетингу.' },
  { role: 'tm_source',           entity: 'deal', kind: 'source', required: false, heuristic: true,
    label: 'Источники ТМ (Холод ТМ / Ивент ТМ)', hint: 'Источники лидов и сделок телемаркетинга, включая сделки без исходного лида.' },
  { role: 'deal_payment_stage',  entity: 'deal', kind: 'stage',  required: true,  heuristic: false,
    label: 'Подтверждение оплаты', hint: 'Стадии фактической оплаты. До настройки оплаты считаются по успешным стадиям (S).' }
] as const;

const FALSE_VALUES = new Set(['0', 'false', 'нет', 'no', 'n', 'не задано', '']);
const CODE_RE = /^[A-Za-z0-9_:.\-]+$/;
const TM_SOURCE_RE = /холод.*тм|ивент.*тм|телемаркетинг|^тм$/i;

const normText = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();

let cache: MappingRow[] | null = null;
let tmSourceIdsCache: { exp: number; ids: string[] } | null = null;

export const invalidateMappings = (): void => {
  cache = null;
  tmSourceIdsCache = null;
};

function all(): MappingRow[] {
  if (!cache) cache = db.prepare('SELECT * FROM mappings WHERE enabled = 1').all() as MappingRow[];
  return cache;
}
const byRole = (role: string, entity: string) => all().filter(m => m.role === role && m.entity === entity);

export function mappedCodes(role: string, entity: string): Set<string> {
  return new Set(byRole(role, entity).filter(m => m.source_kind !== 'field').map(m => m.source_code));
}
export function mappedField(role: string, entity: string): MappingRow | null {
  return byRole(role, entity).find(m => m.source_kind === 'field') ?? null;
}
export function mappedFields(role: string, entity: string): MappingRow[] {
  return byRole(role, entity).filter(m => m.source_kind === 'field');
}

export function isLeadRoleConfigured(role: string): boolean {
  return byRole(role, 'lead').length > 0;
}

const rawValue = (fields: any, code: string): string => {
  const v = fields?.[code]?.value;
  if (v === null || v === undefined) return '';
  return Array.isArray(v) ? v.join(', ') : String(v);
};

export function readField(fields: any, role: string, entity: string, fallback: RegExp): { value: string | null; source: string } {
  const m = mappedField(role, entity);
  if (m) {
    const v = rawValue(fields, m.source_code);
    return { value: v || null, source: 'mapping' };
  }
  if (!ALLOW_HEURISTICS) return { value: null, source: 'none' };
  for (const key of Object.keys(fields || {})) {
    const f = fields[key];
    if (f?.title && fallback.test(f.title) && f.value !== null && f.value !== undefined && f.value !== '') {
      return { value: Array.isArray(f.value) ? f.value.join(', ') : String(f.value), source: 'heuristic' };
    }
  }
  return { value: null, source: 'none' };
}

export function resolveLeadFlag(lead: any, role: string, fallbackStatusRe?: RegExp): number {
  const codes = mappedCodes(role, 'lead');
  if (codes.size && codes.has(String(lead.status?.id ?? ''))) return 1;

  const fields = mappedFields(role, 'lead');
  for (const f of fields) {
    const raw = rawValue(lead.fields, f.source_code).trim();
    if (!raw) continue;
    if (f.match_value && f.match_value.trim()) {
      const target = normText(f.match_value);
      const tokens = raw.split(/[,;|]/).map(t => normText(t)).filter(Boolean);
      if (tokens.includes(target) || normText(raw) === target) return 1;
    } else if (!FALSE_VALUES.has(raw.toLowerCase())) {
      return 1;
    }
  }

  if (codes.size === 0 && fields.length === 0 && fallbackStatusRe && ALLOW_HEURISTICS) {
    const statusText = `${lead.status?.id ?? ''} ${lead.status?.name ?? ''}`;
    if (fallbackStatusRe.test(statusText)) return 1;
  }
  return 0;
}

export function importStatusSql(column = 'l.status_id'): string {
  const codes = [...mappedCodes('lead_import', 'lead')].filter(c => CODE_RE.test(c));
  if (codes.length) return `${column} IN (${codes.map(c => `'${c}'`).join(',')})`;
  return ALLOW_HEURISTICS ? `(${column} LIKE '%NEW%' OR ${column} LIKE '%IMPORT%')` : '0';
}

export function paymentStageSql(alias = 'd'): string {
  const codes = [...mappedCodes('deal_payment_stage', 'deal')].filter(c => CODE_RE.test(c));
  if (codes.length) return `${alias}.stage_id IN (${codes.map(c => `'${c}'`).join(',')})`;
  return `(${alias}.stage_semantic = 'S' AND ${alias}.amount > 0)`;
}

export function callbackStatusCodes(): string[] {
  const mapped = [...mappedCodes('lead_callback', 'lead')].filter(c => CODE_RE.test(c));
  if (mapped.length) return mapped;
  if (!ALLOW_HEURISTICS) return [];
  const rows = db.prepare(`
    SELECT id FROM b24_lead_statuses
    WHERE norm_name(COALESCE(name, '')) LIKE '%перезвон%'
       OR LOWER(COALESCE(id, '')) LIKE '%callback%'
  `).all() as any[];
  return rows.map(r => String(r.id)).filter(c => CODE_RE.test(c));
}

export function talkedStatusCodes(): string[] {
  return [...mappedCodes('lead_talked', 'lead')].filter(c => CODE_RE.test(c));
}

export function dumpingStatusCodes(): string[] {
  const mapped = [...mappedCodes('lead_dumping', 'lead')].filter(c => CODE_RE.test(c));
  if (mapped.length) return mapped;
  if (!ALLOW_HEURISTICS) return [];
  const rows = db.prepare(`
    SELECT id FROM b24_lead_statuses
    WHERE norm_name(COALESCE(name, '')) LIKE '%демпинг%'
  `).all() as any[];
  return rows.map(r => String(r.id)).filter(c => CODE_RE.test(c));
}

export function interestedLprStatusCodes(): string[] {
  return [...mappedCodes('lead_lpr_interested', 'lead')].filter(c => CODE_RE.test(c));
}

export function transferStatusCodes(): string[] {
  const tr = [...mappedCodes('lead_transfer', 'lead')].filter(c => CODE_RE.test(c));
  if (tr.length) return tr;
  const ql = [...mappedCodes('lead_quality', 'lead')].filter(c => CODE_RE.test(c));
  if (ql.length) return ql;
  return ['CONVERTED'];
}

export function isTmSource(sourceId: any, sourceName: any): boolean {
  const codes = new Set([
    ...mappedCodes('tm_source', 'deal'),
    ...mappedCodes('tm_source', 'lead')
  ]);
  if (sourceId != null && codes.has(String(sourceId))) return true;
  if (!ALLOW_HEURISTICS && codes.size > 0) return false;
  return TM_SOURCE_RE.test(normText(sourceName));
}

function resolvedTmSourceIds(): string[] {
  const now = Date.now();
  if (tmSourceIdsCache && tmSourceIdsCache.exp > now) return tmSourceIdsCache.ids;

  const set = new Set<string>();
  for (const c of mappedCodes('tm_source', 'deal')) if (CODE_RE.test(c)) set.add(c);
  for (const c of mappedCodes('tm_source', 'lead')) if (CODE_RE.test(c)) set.add(c);

  if (ALLOW_HEURISTICS || set.size === 0) {
    try {
      const srcRows = db.prepare(`
        SELECT id, name FROM b24_sources
        UNION
        SELECT DISTINCT source_id as id, source_name as name FROM deals WHERE source_id IS NOT NULL AND source_id <> ''
        UNION
        SELECT DISTINCT source_id as id, source_name as name FROM leads WHERE source_id IS NOT NULL AND source_id <> ''
      `).all() as any[];
      for (const r of srcRows) {
        const id = String(r.id || '').trim();
        if (id && CODE_RE.test(id) && TM_SOURCE_RE.test(normText(r.name))) {
          set.add(id);
        }
      }
    } catch {  }
  }

  const ids = [...set];
  tmSourceIdsCache = { exp: now + 5 * 60_000, ids };
  return ids;
}

export function tmSourceSql(alias = 'd'): string {
  const ids = resolvedTmSourceIds();
  if (!ids.length) return '0';
  return `${alias}.source_id IN (${ids.map(c => `'${c}'`).join(',')})`;
}

export function tmDealSql(alias = 'd'): string {
  return `(
    ${alias}.lead_id IS NOT NULL
    OR ${alias}.tm_manager_id IS NOT NULL
    OR ${alias}.tm_mark = 1
    OR ${tmSourceSql(alias)}
    OR (${alias}.base_source = 'own_segment' AND ${alias}.base_id IS NOT NULL)
    OR (${alias}.inn IS NOT NULL AND ${alias}.inn <> ''
        AND EXISTS (SELECT 1 FROM leads l_tm WHERE l_tm.inn = ${alias}.inn))
  )`;
}

export function resolveLeadQuality(lead: any): { isQuality: number; source: string } {
  const codes = mappedCodes('lead_quality', 'lead');
  if (codes.size) return { isQuality: codes.has(String(lead.status?.id ?? '')) ? 1 : 0, source: 'mapping' };
  const f = mappedField('lead_quality', 'lead');
  if (f) {
    const v = rawValue(lead.fields, f.source_code).trim().toLowerCase();
    const ok = f.match_value ? v === f.match_value.trim().toLowerCase() : !FALSE_VALUES.has(v);
    return { isQuality: ok ? 1 : 0, source: 'mapping' };
  }
  if (!ALLOW_HEURISTICS) return { isQuality: 0, source: 'none' };
  return { isQuality: (lead.status?.semantic === 'S' || lead.isConverted) ? 1 : 0, source: 'heuristic' };
}

export function resolveTmMark(deal: any): number {
  const f = mappedField('deal_tm_mark', 'deal');
  const raw = f ? rawValue(deal.fields, f.source_code) : readField(deal.fields, 'deal_tm_mark', 'deal', /тм|телемаркетинг/i).value;
  if (!raw) return 0;
  if (f?.match_value) return raw.trim().toLowerCase() === f.match_value.trim().toLowerCase() ? 1 : 0;
  return FALSE_VALUES.has(raw.trim().toLowerCase()) ? 0 : 1;
}

export function mappingStatus() {
  const rows = all();
  const roles = MAPPING_ROLES.map(r => {
    const n = rows.filter(m => m.role === r.role).length;
    return { ...r, configured: n, mode: n ? 'mapping' : (ALLOW_HEURISTICS && r.heuristic ? 'heuristic' : 'none') };
  });
  const has = (role: string) => rows.some(m => m.role === role);
  return {
    roles,
    heuristics_allowed: ALLOW_HEURISTICS,
    gaps: roles.filter(r => r.required && !r.configured).map(r => r.role),
    provisional: [
      { metric: 'conversation_duration', reason: 'API не подтверждает длительность: endTime − startTime не считается разговором' },
      ...(has('lead_quality') ? [] : [{ metric: 'quality_leads', reason: 'Не заданы коды качественного лида — применена эвристика S/сконвертирован' }]),
      ...(has('lead_transfer') ? [] : [{ metric: 'transfers', reason: 'Событие передачи не определено — показаны сконвертированные лиды' }]),
      ...(has('lead_talked') ? [] : [{ metric: 'lpr_talks', reason: 'Ожидает добавления поля «Дожим на ТМ ЛПРа» в Б24 и настройки в «Соответствиях»' }]),
      ...(has('lead_dumping') ? [] : [{ metric: 'dumping', reason: 'Ожидает добавления поля «Демпинг» в Б24 (учитывается в ЛПР, исключается из конверсии)' }]),
      ...(has('lead_lpr_interested') ? [] : [{ metric: 'lpr_interested', reason: 'Ожидает добавления поля «Заинтересованный ЛПР» в Б24 и настройки в «Соответствиях»' }]),
      ...(has('deal_payment_stage') ? [] : [{ metric: 'payments', reason: 'Источник подтверждения оплаты не задан — оплаты по успешным стадиям (S)' }])
    ]
  };
}

export function logAudit(userId: number | null, action: string, entity: string, entityId: any, before: any, after: any): void {
  db.prepare(`INSERT INTO audit_log (user_id, action, entity, entity_id, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(userId, action, entity, String(entityId ?? ''), before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null);
}

export function registerMappingRoutes(app: Express): void {
  app.get('/api/mappings', (_req: any, res: any) => {
    res.json(db.prepare('SELECT * FROM mappings ORDER BY role, source_code').all());
  });

  app.get('/api/mappings/status', (_req: any, res: any) => res.json(mappingStatus()));

  app.post('/api/mappings', (req: any, res: any) => {
    const { role, source_code, match_value, note } = req.body;
    const meta = MAPPING_ROLES.find(r => r.role === role);
    if (!meta) return res.status(400).json({ error: 'Неизвестная роль соответствия' });
    const code = String(source_code || '').trim();
    if (!code) return res.status(400).json({ error: 'Не выбран код статуса / стадии / поля / источника' });
    if (meta.kind !== 'field' && !CODE_RE.test(code)) {
      return res.status(400).json({ error: 'Код содержит недопустимые символы' });
    }
    const mv = String(match_value || '').trim();
    try {
      const before = db.prepare('SELECT * FROM mappings WHERE role=? AND entity=? AND source_kind=? AND source_code=? AND match_value=?')
        .get(role, meta.entity, meta.kind, code, mv);
      db.prepare(`
        INSERT INTO mappings (role, entity, source_kind, source_code, source_title, match_value, note, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(role, entity, source_kind, source_code, match_value) DO UPDATE SET
          source_title = excluded.source_title,
          note = excluded.note,
          enabled = 1,
          rule_version = mappings.rule_version + 1,
          updated_at = CURRENT_TIMESTAMP,
          updated_by = excluded.updated_by
      `).run(role, meta.entity, meta.kind, code, req.body.source_title || null, mv, note || null, req.user?.id ?? null);
      const after = db.prepare('SELECT * FROM mappings WHERE role=? AND entity=? AND source_kind=? AND source_code=? AND match_value=?')
        .get(role, meta.entity, meta.kind, code, mv);
      logAudit(req.user?.id ?? null, before ? 'update' : 'create', 'mappings', (after as any)?.id, before, after);
      invalidateMappings();
      res.json({ message: 'Соответствие сохранено', recalc_recommended: true });
    } catch (e: any) {
      res.status(500).json({ error: 'Ошибка сохранения: ' + e.message });
    }
  });

  app.delete('/api/mappings/:id', (req: any, res: any) => {
    const before = db.prepare('SELECT * FROM mappings WHERE id = ?').get(req.params.id);
    if (!before) return res.status(404).json({ error: 'Соответствие не найдено' });
    db.prepare('DELETE FROM mappings WHERE id = ?').run(req.params.id);
    logAudit(req.user?.id ?? null, 'delete', 'mappings', req.params.id, before, null);
    invalidateMappings();
    res.json({ message: 'Соответствие удалено', recalc_recommended: true });
  });

  app.get('/api/audit-log', (_req: any, res: any) => {
    res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all());
  });
}