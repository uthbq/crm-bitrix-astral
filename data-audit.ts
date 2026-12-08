import Database from 'better-sqlite3';

const FIX = process.argv.includes('--fix');
const db = new Database('app.db');

const hasCol = (t: string, c: string): boolean => {
  try { return (db.prepare(`PRAGMA table_info(${t})`).all() as any[]).some(x => x.name === c); }
  catch { return false; }
};
const cnt = (sql: string, ...p: any[]): number => {
  try { return (db.prepare(sql).get(...p) as any)?.c || 0; } catch { return 0; }
};
const norm = (s: any) => String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
const line = (t: string) => console.log('\n' + '='.repeat(74) + '\n' + t + '\n' + '='.repeat(74));
const row = (label: string, n: number, note = '') =>
  console.log(`  ${label.padEnd(46)} ${String(n).padStart(8)}${note ? '  ' + note : ''}`);

const parseSegs = (raw: any): string[] => {
  if (!raw) return [];
  let a: any = raw;
  if (typeof raw === 'string') { try { a = JSON.parse(raw); } catch { a = [raw]; } }
  if (!Array.isArray(a)) a = [a];
  return a.map((s: any) => typeof s === 'string' ? s : (s?.name ?? s?.value ?? ''))
    .map((s: any) => String(s).trim()).filter(Boolean);
};

const DEALS = cnt('SELECT COUNT(*) c FROM deals');
const LEADS = cnt('SELECT COUNT(*) c FROM leads');
const HAS_DEAL_BASE = hasCol('deals', 'base_id');
const HAS_DEAL_PROD = hasCol('deals', 'product_id');
const HAS_LEAD_PROD_SRC = hasCol('leads', 'product_source');

line('1. ИНН — корень большинства дыр');
const dealNoInn = cnt(`SELECT COUNT(*) c FROM deals WHERE inn IS NULL OR inn = ''`);
const dealNoInnPaid = cnt(`SELECT COUNT(*) c FROM deals WHERE (inn IS NULL OR inn = '') AND amount > 0`);
const dealNoInnTitle = cnt(`SELECT COUNT(*) c FROM deals WHERE (inn IS NULL OR inn = '') AND company_title IS NOT NULL AND company_title <> ''`);
const leadNoInn = cnt(`SELECT COUNT(*) c FROM leads WHERE inn IS NULL OR inn = ''`);
row('Сделок всего', DEALS);
row('Сделок без ИНН', dealNoInn, '← ОКВЭД, ЛПР, регион недоступны');
row('  из них с названием компании', dealNoInnTitle, '← ИНН можно найти по названию');
row('  из них оплаченных', dealNoInnPaid);
row('Лидов без ИНН', leadNoInn);

line('2. ОКВЭД');
const okvedMissing = cnt(`SELECT COUNT(*) c FROM deals WHERE okved IS NULL OR okved = ''`);
const okvedFromCache = cnt(`
  SELECT COUNT(*) c FROM deals d JOIN companies c ON c.inn = d.inn
  WHERE (d.okved IS NULL OR d.okved = '') AND c.okved IS NOT NULL AND c.okved <> ''`);
const innNotEnriched = cnt(`
  SELECT COUNT(*) c FROM deals d LEFT JOIN companies c ON c.inn = d.inn
  WHERE d.inn IS NOT NULL AND d.inn <> '' AND (c.inn IS NULL OR c.enriched_at IS NULL)`);
const okvedNoName = cnt(`
  SELECT COUNT(*) c FROM okved WHERE name IS NULL OR name = ''`);
row('Сделок без ОКВЭД', okvedMissing);
row('  заполняется из кэша компаний', okvedFromCache, '← ремонт без запросов');
row('  ИНН есть, компания не обогащена', innNotEnriched, '← нужен Dadata');
row('  ИНН отсутствует', dealNoInn, '← сначала ИНН');
row('Кодов ОКВЭД без названия', okvedNoName, '← нужен справочник');

line('3. ТОВАРЫ СДЕЛОК');
const prodNull = cnt(`SELECT COUNT(*) c FROM deals WHERE products_list IS NULL`);
const prodNullHasRows = cnt(`
  SELECT COUNT(*) c FROM deals d WHERE d.products_list IS NULL
    AND EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = d.bitrix_deal_id)`);
const prodNullNoRows = prodNull - prodNullHasRows;
const prodEmptyStr = cnt(`SELECT COUNT(*) c FROM deals WHERE products_list = ''`);
const prodInQueue = cnt(`
  SELECT COUNT(*) c FROM deals WHERE products_list IS NULL
    AND (amount > 0 OR stage_semantic IN ('S','P'))`);
row('Сделок с products_list = NULL', prodNull, '← на экране «Не загружены»');
row('  строки в БД ЕСТЬ, список не собран', prodNullHasRows, '← ремонт без запросов');
row('  строк нет вообще', prodNullNoRows, '← API не отдал или позиций нет');
row('Сделок с пустым списком (позиций нет)', prodEmptyStr, '← экран ошибочно пишет «Не загружены»');
row('Реально в очереди догрузки', prodInQueue);

line('4. БАЗА');
const leadNoBase = cnt('SELECT COUNT(*) c FROM leads WHERE base_id IS NULL');
const leadNoSeg = cnt(`SELECT COUNT(*) c FROM leads WHERE segmentation IS NULL OR segmentation = '' OR segmentation = '[]'`);
const leadSegNoBase = leadNoBase - leadNoSeg;
const dealNoLead = cnt('SELECT COUNT(*) c FROM deals WHERE lead_id IS NULL');
row('Лидов без базы', leadNoBase);
row('  сегментация пустая', leadNoSeg, '← дыра в источнике, не лечится');
row('  сегментация есть, база не сопоставлена', leadSegNoBase, '← ремонт без запросов');
row('Сделок без исходного лида', dealNoLead, '← база только через свой сегмент/ИНН');
if (!HAS_DEAL_BASE) row('Колонки deals.base_id НЕТ', 1, '← нужен schema-links.ts');

line('5. ПРОДУКТ');
const leadProdNull = cnt('SELECT COUNT(*) c FROM leads WHERE product_id IS NULL');
const leadProdField = cnt(`SELECT COUNT(*) c FROM leads WHERE product_id IS NULL AND product_field IS NOT NULL AND product_field <> ''`);
row('Лидов без продукта', leadProdNull);
row('  поле «Продукт» заполнено', leadProdField, '← ремонт без запросов');
row('  поле пустое', leadProdNull - leadProdField, '← дыра в источнике');
if (!HAS_DEAL_PROD) row('Колонки deals.product_id НЕТ', 1, '← нужен schema-links.ts');

line('6. СВЯЗЬ СДЕЛКА → ЛИД');
const linkableByInn = cnt(`
  SELECT COUNT(*) c FROM deals d
  WHERE d.lead_id IS NULL AND d.inn IS NOT NULL AND d.inn <> ''
    AND (SELECT COUNT(*) FROM leads l WHERE l.inn = d.inn) = 1`);
const ambiguousInn = cnt(`
  SELECT COUNT(*) c FROM deals d
  WHERE d.lead_id IS NULL AND d.inn IS NOT NULL AND d.inn <> ''
    AND (SELECT COUNT(*) FROM leads l WHERE l.inn = d.inn) > 1`);
row('Можно связать по ИНН (ровно 1 лид)', linkableByInn, '← ремонт без запросов');
row('Неоднозначно (несколько лидов)', ambiguousInn, '← только вручную, по ТЗ');

if (!FIX) {
  console.log('\nℹ️  Режим диагностики. Для ремонта: npx tsx data-audit.ts --fix');
  process.exit(0);
}

line('РЕМОНТ (только локальные данные, 0 запросов)');
const done: Record<string, number> = {};

done['Список товаров собран из строк'] = db.prepare(`
  UPDATE deals SET
    products_list = (SELECT GROUP_CONCAT(DISTINCT dp.product_name)
                     FROM deal_products dp WHERE dp.bitrix_deal_id = deals.bitrix_deal_id),
    is_cross_sale = COALESCE((SELECT MAX(dp.is_cross_sale)
                     FROM deal_products dp WHERE dp.bitrix_deal_id = deals.bitrix_deal_id), 0)
  WHERE products_list IS NULL
    AND EXISTS (SELECT 1 FROM deal_products dp WHERE dp.bitrix_deal_id = deals.bitrix_deal_id)
`).run().changes;

done['Пустые позиции отмечены явно'] = db.prepare(`
  UPDATE deals SET products_list = 'Нет позиций' WHERE products_list = ''
`).run().changes;

done['ОКВЭД проставлен из кэша'] = db.prepare(`
  UPDATE deals SET
    okved = (SELECT c.okved FROM companies c WHERE c.inn = deals.inn),
    dadata_enriched = 1
  WHERE inn IS NOT NULL AND inn <> '' AND (okved IS NULL OR okved = '')
    AND EXISTS (SELECT 1 FROM companies c WHERE c.inn = deals.inn AND c.okved IS NOT NULL AND c.okved <> '')
`).run().changes;

done['Названия ОКВЭД в кэше'] = db.prepare(`
  UPDATE companies SET okved_name = (SELECT o.name FROM okved o WHERE o.code = companies.okved)
  WHERE okved IS NOT NULL AND okved <> '' AND (okved_name IS NULL OR okved_name = '')
    AND EXISTS (SELECT 1 FROM okved o WHERE o.code = companies.okved AND o.name IS NOT NULL AND o.name <> '')
`).run().changes;

const bases = new Map<string, number>();
for (const b of db.prepare('SELECT id, name FROM bases').all() as any[]) {
  const k = norm(b.name); if (k && !bases.has(k)) bases.set(k, b.id);
}
const insBase = db.prepare('INSERT OR IGNORE INTO bases (name) VALUES (?)');
const getBase = db.prepare('SELECT id FROM bases WHERE name = ?');
const updLeadBase = db.prepare('UPDATE leads SET base_id = ? WHERE bitrix_lead_id = ?');
let basesCreated = 0, leadBaseSet = 0;
const leadsSeg = db.prepare(`
  SELECT bitrix_lead_id, segmentation FROM leads
  WHERE base_id IS NULL AND segmentation IS NOT NULL AND segmentation <> '' AND segmentation <> '[]'
`).all() as any[];
db.transaction(() => {
  for (const l of leadsSeg) {
    for (const name of parseSegs(l.segmentation)) {
      const k = norm(name);
      if (!k) continue;
      if (!bases.has(k)) {
        insBase.run(name);
        const r = getBase.get(name) as any;
        if (r) { bases.set(k, r.id); basesCreated++; }
      }
      const id = bases.get(k);
      if (id) { updLeadBase.run(id, l.bitrix_lead_id); leadBaseSet++; break; }
    }
  }
})();
done['Баз создано из сегментации'] = basesCreated;
done['Лидов привязано к базе'] = leadBaseSet;

const byBitrix = new Map<number, number>(), byName = new Map<string, number>();
for (const p of db.prepare('SELECT id, name, bitrix_id FROM products').all() as any[]) {
  if (p.bitrix_id != null && !byBitrix.has(Number(p.bitrix_id))) byBitrix.set(Number(p.bitrix_id), p.id);
  const k = norm(p.name); if (k && !byName.has(k)) byName.set(k, p.id);
}
const resolveProd = (raw: any): number | null => {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) { const h = byBitrix.get(Number(s)); if (h) return h; }
  for (const part of s.split(/[,;|]/)) { const h = byName.get(norm(part)); if (h) return h; }
  return byName.get(norm(s)) ?? null;
};
const updLeadProd = db.prepare(
  HAS_LEAD_PROD_SRC
    ? `UPDATE leads SET product_id = ?, product_source = 'field' WHERE bitrix_lead_id = ?`
    : 'UPDATE leads SET product_id = ? WHERE bitrix_lead_id = ?'
);
let leadProdSet = 0;
const leadsProd = db.prepare(`
  SELECT bitrix_lead_id, product_field FROM leads
  WHERE product_id IS NULL AND product_field IS NOT NULL AND product_field <> ''
`).all() as any[];
db.transaction(() => {
  for (const l of leadsProd) {
    const pid = resolveProd(l.product_field);
    if (pid) { updLeadProd.run(pid, l.bitrix_lead_id); leadProdSet++; }
  }
})();
done['Лидов привязано к продукту'] = leadProdSet;

if (HAS_DEAL_PROD) {
  const updDealProd = db.prepare('UPDATE deals SET product_id = ? WHERE bitrix_deal_id = ?');
  let n = 0;
  const dp = db.prepare(`
    SELECT bitrix_deal_id, product_field FROM deals
    WHERE product_id IS NULL AND product_field IS NOT NULL AND product_field <> ''
  `).all() as any[];
  db.transaction(() => {
    for (const d of dp) { const pid = resolveProd(d.product_field); if (pid) { updDealProd.run(pid, d.bitrix_deal_id); n++; } }
  })();
  done['Сделок привязано к продукту'] = n;
}

if (!hasCol('deals', 'lead_id_source')) {
  db.exec(`ALTER TABLE deals ADD COLUMN lead_id_source TEXT`);
}
done['Сделок связано с лидом по ИНН'] = db.prepare(`
  UPDATE deals SET
    lead_id = (SELECT l.bitrix_lead_id FROM leads l WHERE l.inn = deals.inn LIMIT 1),
    lead_id_source = 'inn_unique'
  WHERE lead_id IS NULL AND inn IS NOT NULL AND inn <> ''
    AND (SELECT COUNT(*) FROM leads l WHERE l.inn = deals.inn) = 1
`).run().changes;

if (HAS_DEAL_BASE) {
  if (!hasCol('deals', 'base_source')) db.exec(`ALTER TABLE deals ADD COLUMN base_source TEXT`);
  if (!hasCol('deals', 'base_ambiguous')) db.exec(`ALTER TABLE deals ADD COLUMN base_ambiguous INTEGER DEFAULT 0`);
  const leadBase = new Map<number, number>();
  for (const l of db.prepare('SELECT bitrix_lead_id, base_id FROM leads WHERE base_id IS NOT NULL').all() as any[])
    leadBase.set(l.bitrix_lead_id, l.base_id);
  const innBases = new Map<string, Set<number>>();
  for (const l of db.prepare(`SELECT inn, base_id FROM leads WHERE inn IS NOT NULL AND inn <> '' AND base_id IS NOT NULL`).all() as any[]) {
    if (!innBases.has(l.inn)) innBases.set(l.inn, new Set());
    innBases.get(l.inn)!.add(l.base_id);
  }
  const updDealBase = db.prepare('UPDATE deals SET base_id = ?, base_source = ?, base_ambiguous = ? WHERE bitrix_deal_id = ?');
  let own = 0, viaLead = 0, viaInn = 0, amb = 0;
  const ds = db.prepare('SELECT bitrix_deal_id, segments, lead_id, inn, base_id FROM deals').all() as any[];
  for (let i = 0; i < ds.length; i += 5000) {
    db.transaction(() => {
      for (const d of ds.slice(i, i + 5000)) {
        let id: number | null = null, src = 'none', a = 0;
        const segIds = [...new Set(parseSegs(d.segments).map(s => bases.get(norm(s))).filter(Boolean) as number[])];
        if (segIds.length) { id = segIds[0]; src = 'own_segment'; a = segIds.length > 1 ? 1 : 0; own++; }
        else if (d.lead_id && leadBase.has(d.lead_id)) { id = leadBase.get(d.lead_id)!; src = 'lead'; viaLead++; }
        else if (d.inn && innBases.has(d.inn)) {
          const set = innBases.get(d.inn)!;
          if (set.size === 1) { id = [...set][0]; src = 'inn'; viaInn++; } else { a = 1; amb++; }
        }
        if (a) a = 1;
        if (d.base_id !== id) updDealBase.run(id, src, a, d.bitrix_deal_id);
      }
    })();
  }
  done['База сделки: своя сегментация'] = own;
  done['База сделки: через лида'] = viaLead;
  done['База сделки: через ИНН'] = viaInn;
  done['Сделок с неоднозначной базой'] = amb;
}

for (const [k, v] of Object.entries(done)) row(k, v);

line('ОСТАЛОСЬ — и почему это не лечится локально');
row('Сделок без ИНН', cnt(`SELECT COUNT(*) c FROM deals WHERE inn IS NULL OR inn = ''`), '→ подбор ИНН по названию');
row('ИНН есть, компания не обогащена', cnt(`
  SELECT COUNT(*) c FROM deals d LEFT JOIN companies c ON c.inn = d.inn
  WHERE d.inn IS NOT NULL AND d.inn <> '' AND (c.inn IS NULL OR c.enriched_at IS NULL)`), '→ очередь Dadata');
row('Товары не загружены (строк нет)', cnt(`SELECT COUNT(*) c FROM deals WHERE products_list IS NULL`), '→ очередь товаров / нет позиций');
row('Лидов без сегментации', cnt(`SELECT COUNT(*) c FROM leads WHERE segmentation IS NULL OR segmentation = '' OR segmentation = '[]'`), '→ дыра в CRM');
row('Лидов без поля «Продукт»', cnt(`SELECT COUNT(*) c FROM leads WHERE product_field IS NULL OR product_field = ''`), '→ дыра в CRM');
row('Кодов ОКВЭД без названия', cnt(`SELECT COUNT(*) c FROM okved WHERE name IS NULL OR name = ''`), '→ справочник Dadata');
console.log('\nГотово. Пересчитайте агрегаты: /api/calculate-daily-stats');