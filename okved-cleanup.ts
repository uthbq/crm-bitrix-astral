import 'dotenv/config';
import Database from 'better-sqlite3';

const DRY = process.argv.includes('--dry');
const db = new Database('app.db');
db.pragma('foreign_keys = ON');

const CODE_RE = /^\d{2}(\.\d{1,2}){0,2}$/;
const TOKEN = process.env.DADATA_TOKEN;

const clean = (s: any) => String(s ?? '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
const stripWrap = (s: string) => s.replace(/^[(«"']+/, '').replace(/[)»"']+$/, '').trim();
const normName = (s: any) => clean(s).toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
const short = (s: any, n = 70) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n) + '…' : t; };

function parseCode(raw: any): { code: string; name: string | null } | null {
  const s = clean(raw);
  if (!s) return null;
  if (CODE_RE.test(s)) return { code: s, name: null };
  const m = s.match(/^(\d{2}(?:\.\d{1,2}){0,2})\s*[—–\-:.]?\s*(.*)$/);
  if (!m) return null;
  return { code: m[1], name: stripWrap(clean(m[2])) || null };
}

const allRows = db.prepare('SELECT code, name FROM okved').all() as any[];
const bad = allRows.filter(r => !CODE_RE.test(clean(r.code)));
const withCode = bad.filter(r => parseCode(r.code));
const nameOnly = bad.filter(r => !parseCode(r.code));

console.log('='.repeat(72));
console.log('ДИАГНОСТИКА');
console.log('='.repeat(72));
console.log(`Всего записей:                 ${allRows.length}`);
console.log(`С корректным кодом:            ${allRows.length - bad.length}`);
console.log(`Код + название в одном поле:   ${withCode.length}`);
console.log(`Только название, без кода:     ${nameOnly.length}`);
console.log(`Без названия:                  ${allRows.filter(r => !r.name).length}`);
if (nameOnly.length) {
  console.log('\nСтроки без кода (код найдём в Dadata):');
  nameOnly.forEach(r => console.log(`  «${short(r.code)}»`));
}

const badCompanies = db.prepare(`SELECT COUNT(*) c FROM companies WHERE okved LIKE '% %'`).get() as any;
const badDeals = db.prepare(`SELECT COUNT(*) c FROM deals WHERE okved LIKE '% %'`).get() as any;
console.log(`\ncompanies.okved с пробелом:    ${badCompanies.c}`);
console.log(`deals.okved с пробелом:        ${badDeals.c}`);

const getRow = db.prepare('SELECT code, name FROM okved WHERE code = ?');
const upsertClean = db.prepare(`
  INSERT INTO okved (code, name) VALUES (?, ?)
  ON CONFLICT(code) DO UPDATE SET
    name = CASE WHEN okved.name IS NULL OR okved.name = '' THEN excluded.name ELSE okved.name END
`);
const delRow = db.prepare('DELETE FROM okved WHERE code = ?');
const fixCompanies = db.prepare(`
  UPDATE companies SET okved = ?, okved_name = COALESCE(NULLIF(okved_name, ''), ?) WHERE okved = ?
`);
const fixDeals = db.prepare('UPDATE deals SET okved = ? WHERE okved = ?');

let merged = 0, renamed = 0, refsFixed = 0, skipped = 0, resolvedByName = 0;

const applyMapping = (oldCode: string, newCode: string, name: string | null) => {
  const existed = getRow.get(newCode);
  upsertClean.run(newCode, name);
  delRow.run(oldCode);
  if (existed) merged++; else renamed++;
  refsFixed += fixCompanies.run(newCode, name, oldCode).changes;
  refsFixed += fixDeals.run(newCode, oldCode).changes;
};

if (!DRY) {
  db.transaction(() => {
    for (const r of withCode) {
      const p = parseCode(r.code)!;
      applyMapping(r.code, p.code, r.name || p.name);
    }
    const wrapped = db.prepare(`SELECT code, name FROM okved WHERE name LIKE '(%' OR name LIKE '«%'`).all() as any[];
    const upd = db.prepare('UPDATE okved SET name = ? WHERE code = ?');
    for (const w of wrapped) upd.run(stripWrap(clean(w.name)), w.code);

    for (const t of ['companies', 'deals']) {
      const rows = db.prepare(`SELECT DISTINCT okved FROM ${t} WHERE okved LIKE '% %'`).all() as any[];
      for (const r of rows) {
        const p = parseCode(r.okved);
        if (!p) continue;
        upsertClean.run(p.code, p.name);
        refsFixed += t === 'companies'
          ? fixCompanies.run(p.code, p.name, r.okved).changes
          : fixDeals.run(p.code, r.okved).changes;
      }
    }
  })();
}

async function resolveNameOnly(): Promise<void> {
  if (!nameOnly.length) return;
  console.log('\n' + '='.repeat(72));
  console.log('ПОИСК КОДА ПО НАЗВАНИЮ (Dadata suggest/okved2)');
  console.log('='.repeat(72));
  if (!TOKEN) { console.log('⚠️ DADATA_TOKEN не задан — строки без кода пропущены'); skipped += nameOnly.length; return; }
  if (DRY) { console.log('Режим просмотра — запросы не отправляются'); return; }

  for (const r of nameOnly) {
    const query = stripWrap(clean(r.code));
    try {
      const res = await fetch('https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/okved2', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'Authorization': `Token ${TOKEN}`
        },
        body: JSON.stringify({ query, count: 10 })
      });
      if (!res.ok) { console.log(`  HTTP ${res.status} для «${short(query)}»`); skipped++; continue; }
      const data = await res.json();
      const list: any[] = data?.suggestions || [];
      const target = normName(query);
      const hit = list.find(x => normName(x?.data?.name || x?.value) === target)
        || list.find(x => normName(x?.data?.name || x?.value).startsWith(target));
      const code = hit?.data?.kod ? String(hit.data.kod) : null;
      if (!code || !CODE_RE.test(code)) {
        console.log(`  ✗ не найдено точное совпадение: «${short(query)}»`);
        skipped++;
        continue;
      }
      const name = hit?.data?.name || hit?.value || query;
      db.transaction(() => applyMapping(r.code, code, r.name || name))();
      resolvedByName++;
      console.log(`  ✓ «${short(query, 50)}» → ${code} (${short(name, 50)})`);
    } catch (e: any) {
      console.log(`  ✗ ошибка: ${e.message}`);
      skipped++;
    }
  }
}

const C = `trim(substr(replace(NEW.code, char(160), ' '), 1, instr(replace(NEW.code, char(160), ' '), ' ') - 1))`;
const D = `trim(substr(replace(NEW.code, char(160), ' '), instr(replace(NEW.code, char(160), ' '), ' ') + 1))`;

const TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS trg_okved_code_insert
AFTER INSERT ON okved
WHEN instr(replace(NEW.code, char(160), ' '), ' ') > 0
BEGIN
  INSERT INTO okved (code, name)
  VALUES (${C}, COALESCE(NULLIF(NEW.name, ''), ${D}))
  ON CONFLICT(code) DO UPDATE SET
    name = CASE WHEN okved.name IS NULL OR okved.name = '' THEN excluded.name ELSE okved.name END;
  UPDATE companies SET okved = ${C}, okved_name = COALESCE(NULLIF(okved_name, ''), ${D}) WHERE okved = NEW.code;
  UPDATE deals SET okved = ${C} WHERE okved = NEW.code;
  DELETE FROM okved WHERE code = NEW.code;
END;

CREATE TRIGGER IF NOT EXISTS trg_companies_okved_insert
AFTER INSERT ON companies
WHEN NEW.okved IS NOT NULL AND instr(NEW.okved, ' ') > 0
BEGIN
  UPDATE companies SET okved = trim(substr(NEW.okved, 1, instr(NEW.okved, ' ') - 1)) WHERE inn = NEW.inn;
END;

CREATE TRIGGER IF NOT EXISTS trg_companies_okved_update
AFTER UPDATE OF okved ON companies
WHEN NEW.okved IS NOT NULL AND instr(NEW.okved, ' ') > 0
BEGIN
  UPDATE companies SET okved = trim(substr(NEW.okved, 1, instr(NEW.okved, ' ') - 1)) WHERE inn = NEW.inn;
END;

CREATE TRIGGER IF NOT EXISTS trg_deals_okved_insert
AFTER INSERT ON deals
WHEN NEW.okved IS NOT NULL AND instr(NEW.okved, ' ') > 0
BEGIN
  UPDATE deals SET okved = trim(substr(NEW.okved, 1, instr(NEW.okved, ' ') - 1)) WHERE bitrix_deal_id = NEW.bitrix_deal_id;
END;

CREATE TRIGGER IF NOT EXISTS trg_deals_okved_update
AFTER UPDATE OF okved ON deals
WHEN NEW.okved IS NOT NULL AND instr(NEW.okved, ' ') > 0
BEGIN
  UPDATE deals SET okved = trim(substr(NEW.okved, 1, instr(NEW.okved, ' ') - 1)) WHERE bitrix_deal_id = NEW.bitrix_deal_id;
END;
`;

(async () => {
  await resolveNameOnly();

  if (!DRY) {
    db.exec(TRIGGERS);
    console.log('\n🛡️ Триггеры установлены: грязный код не сохранится ни одним путём записи.');
  }

  const after = db.prepare('SELECT code, name FROM okved').all() as any[];
  const stillBad = after.filter(r => !CODE_RE.test(clean(r.code)));
  console.log('\n' + '='.repeat(72));
  console.log(DRY ? 'РЕЖИМ ПРОСМОТРА — ничего не изменено' : 'РЕЗУЛЬТАТ');
  console.log('='.repeat(72));
  console.log(`Слито с существующим кодом:    ${merged}`);
  console.log(`Переименовано в чистый код:    ${renamed}`);
  console.log(`Код найден по названию:        ${resolvedByName}`);
  console.log(`Исправлено ссылок:             ${refsFixed}`);
  console.log(`Пропущено:                     ${skipped}`);
  console.log(`Записей стало:                 ${after.length}`);
  console.log(`Осталось с грязным кодом:      ${stillBad.length}`);
  console.log(`Без названия:                  ${after.filter(r => !r.name).length}  ← добьёт автопилот Dadata`);
  if (stillBad.length) {
    console.log('\nОстаток:');
    stillBad.forEach(r => console.log(`  «${short(r.code)}»`));
  }
  console.log('\nГотово. Пересчитай агрегаты: /api/calculate-daily-stats');
})();