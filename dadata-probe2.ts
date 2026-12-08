import Database from 'better-sqlite3';
import fs from 'node:fs';

const db = new Database('app.db');

console.log('='.repeat(70));
console.log('НЕПРОВЕРЕННЫЕ ПОЛЯ ИЗ СОХРАНЁННОГО ОТВЕТА (0 запросов)');
console.log('='.repeat(70));

if (!fs.existsSync('dadata-probe.json')) {
  console.log('Нет dadata-probe.json — сначала запусти dadata-probe.ts');
} else {
  const dump = JSON.parse(fs.readFileSync('dadata-probe.json', 'utf-8'));
  const legal = dump.party_legal?.data?.suggestions?.find((s: any) => s.data?.branch_type === 'MAIN')
    || dump.party_legal?.data?.suggestions?.[0];
  const ip = dump.party_ip?.data?.suggestions?.[0];

  const keys = ['finance', 'finance_history', 'capital', 'sites', 'okfs', 'okogu', 'authorities', 'documents', 'fio'];
  for (const k of keys) {
    const vLegal = legal?.data?.[k];
    const vIp = ip?.data?.[k];
    const show = (v: any) => {
      if (v === undefined) return 'нет поля';
      if (v === null) return 'null';
      const s = JSON.stringify(v);
      return s.length > 300 ? s.slice(0, 300) + '…' : s;
    };
    console.log(`\n--- ${k}`);
    console.log('  юрлицо:', show(vLegal));
    console.log('  ИП:    ', show(vIp));
  }
}

console.log('\n' + '='.repeat(70));
console.log('СТОИМОСТЬ НАЗВАНИЙ ОКВЭД (1 запрос = 1 код, разово)');
console.log('='.repeat(70));

const codes = db.prepare(`
  SELECT COUNT(DISTINCT code) c FROM (
    SELECT okved code FROM companies WHERE okved IS NOT NULL AND okved <> ''
    UNION SELECT okved FROM deals WHERE okved IS NOT NULL AND okved <> ''
    UNION SELECT code FROM okved
  )
`).get() as any;

const named = db.prepare(`SELECT COUNT(*) c FROM okved WHERE name IS NOT NULL AND name <> ''`).get() as any;
const unnamed = db.prepare(`
  SELECT COUNT(DISTINCT code) c FROM (
    SELECT okved code FROM companies WHERE okved IS NOT NULL AND okved <> ''
    UNION SELECT okved FROM deals WHERE okved IS NOT NULL AND okved <> ''
  )
  WHERE code NOT IN (SELECT code FROM okved WHERE name IS NOT NULL AND name <> '')
`).get() as any;

console.log(`Уникальных кодов ОКВЭД в базе:     ${codes.c}`);
console.log(`Уже с названиями:                  ${named.c}`);
console.log(`Без названий (столько запросов):   ${unnamed.c}`);
console.log(`Это ${Math.ceil(unnamed.c / 9000 * 100) / 100} дня лимита — разово.`);

console.log('\n' + '='.repeat(70));
console.log('ПРИОРИТЕТЫ: кого обогащать первым');
console.log('='.repeat(70));

const q = (label: string, sql: string) => {
  const r = db.prepare(sql).get() as any;
  console.log(`${label.padEnd(46)} ${r.c}`);
  return r.c;
};

const pending = `
  LEFT JOIN companies c ON c.inn = x.inn
  WHERE x.inn IS NOT NULL AND x.inn <> ''
    AND (c.inn IS NULL OR c.enriched_at IS NULL)
`;

const p1 = q('1. Лиды В РАБОТЕ (не импорт), ИНН без данных', `
  SELECT COUNT(DISTINCT l.inn) c FROM leads l
  LEFT JOIN companies c ON c.inn = l.inn
  WHERE l.inn IS NOT NULL AND l.inn <> ''
    AND l.status_semantic = 'P'
    AND l.status_id NOT LIKE '%NEW%' AND l.status_id NOT LIKE '%IMPORT%'
    AND (c.inn IS NULL OR c.enriched_at IS NULL)
`);

const p2 = q('2. Сделки с деньгами, ИНН без данных', `
  SELECT COUNT(DISTINCT d.inn) c FROM deals d
  LEFT JOIN companies c ON c.inn = d.inn
  WHERE d.inn IS NOT NULL AND d.inn <> '' AND d.amount > 0
    AND (c.inn IS NULL OR c.enriched_at IS NULL)
`);

const p3 = q('3. Все остальные лиды, ИНН без данных', `
  SELECT COUNT(DISTINCT l.inn) c FROM leads l
  LEFT JOIN companies c ON c.inn = l.inn
  WHERE l.inn IS NOT NULL AND l.inn <> ''
    AND (c.inn IS NULL OR c.enriched_at IS NULL)
`);

const total = db.prepare(`
  SELECT COUNT(DISTINCT inn) c FROM (
    SELECT inn FROM leads WHERE inn IS NOT NULL AND inn <> ''
    UNION SELECT inn FROM deals WHERE inn IS NOT NULL AND inn <> ''
  )
`).get() as any;
const done = db.prepare(`SELECT COUNT(*) c FROM companies WHERE enriched_at IS NOT NULL`).get() as any;
const notFound = db.prepare(`SELECT COUNT(*) c FROM companies WHERE enriched_at IS NOT NULL AND dadata_found = 0`).get() as any;

console.log('-'.repeat(70));
console.log(`Всего уникальных ИНН: ${total.c} · обогащено: ${done.c} · из них Dadata не нашёл: ${notFound.c}`);
console.log(`Осталось: ${total.c - done.c} → ${Math.ceil((total.c - done.c) / 9000)} дней при 9000/день`);
console.log(`\nПервый приоритет (${p1} ИНН) закроется за ${Math.ceil(p1 / 9000)} день — это база, которую звонят сейчас.`);

console.log('\n' + '='.repeat(70));
console.log('КАЧЕСТВО ТОГО, ЧТО УЖЕ ОБОГАЩЕНО');
console.log('='.repeat(70));
const stat = db.prepare(`
  SELECT
    COUNT(*) total,
    SUM(CASE WHEN okved IS NOT NULL AND okved <> '' THEN 1 ELSE 0 END) with_okved,
    SUM(CASE WHEN okved_name IS NOT NULL AND okved_name <> '' THEN 1 ELSE 0 END) with_okved_name,
    SUM(CASE WHEN company_name IS NOT NULL THEN 1 ELSE 0 END) with_name
  FROM companies WHERE enriched_at IS NOT NULL
`).get() as any;
console.log(`Обогащено записей:        ${stat.total}`);
console.log(`С кодом ОКВЭД:            ${stat.with_okved}`);
console.log(`С НАЗВАНИЕМ ОКВЭД:        ${stat.with_okved_name}`);
console.log(`С названием компании:     ${stat.with_name}`);