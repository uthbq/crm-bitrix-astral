import 'dotenv/config';
import Database from 'better-sqlite3';
import fs from 'node:fs';

const TOKEN = process.env.DADATA_TOKEN;
if (!TOKEN) { console.error('❌ Нет DADATA_TOKEN в .env'); process.exit(1); }

const db = new Database('app.db');
const URL_PARTY = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/findById/party';
const URL_SUGGEST = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/party';
const URL_OKVED = 'https://suggestions.dadata.ru/suggestions/api/4_1/rs/suggest/okved2';

async function call(url: string, body: any): Promise<any> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'Authorization': `Token ${TOKEN}`
    },
    body: JSON.stringify(body)
  });
  const text = await res.text();
  let data: any = null;
  try { data = JSON.parse(text); } catch { }
  return { status: res.status, data, text };
}

const get = (obj: any, path: string): any =>
  path.split('.').reduce((o, k) => (o === null || o === undefined ? undefined : o[k]), obj);

const short = (v: any, n = 140): string => {
  if (v === undefined) return 'НЕТ ПОЛЯ';
  if (v === null) return 'null';
  const s = typeof v === 'object' ? JSON.stringify(v) : String(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
};

const FIELDS: Array<[string, string]> = [
  ['okved', 'основной код ОКВЭД'],
  ['okveds', 'ВСЕ ОКВЭД с НАЗВАНИЯМИ'],
  ['okved_type', 'редакция ОКВЭД'],
  ['state.status', 'статус компании'],
  ['state.registration_date', 'дата регистрации'],
  ['state.liquidation_date', 'дата ликвидации'],
  ['finance.income', 'выручка ФНС'],
  ['finance.expense', 'расходы ФНС'],
  ['finance.year', 'год отчётности'],
  ['finance.tax_system', 'система налогообложения'],
  ['employee_count', 'численность сотрудников'],
  ['capital.value', 'уставный капитал'],
  ['opf.short', 'форма (ООО/ИП/АО)'],
  ['management.name', 'ФИО руководителя = ЛПР'],
  ['management.post', 'должность руководителя'],
  ['address.data.region', 'регион'],
  ['address.data.city', 'город'],
  ['address.data.federal_district', 'федеральный округ'],
  ['address.data.timezone', 'ЧАСОВОЙ ПОЯС компании'],
  ['address.data.geo_lat', 'широта'],
  ['address.data.geo_lon', 'долгота'],
  ['address.value', 'адрес строкой'],
  ['branch_type', 'головная/филиал'],
  ['branch_count', 'число филиалов'],
  ['successors', 'ИНН-преемники (реорганизация)'],
  ['predecessors', 'ИНН-предшественники'],
  ['founders', 'учредители'],
  ['managers', 'руководители (список)'],
  ['licenses', 'лицензии'],
  ['invalid', 'признак недействительности'],
  ['type', 'LEGAL / INDIVIDUAL'],
  ['name.short_with_opf', 'короткое название'],
  ['ogrn', 'ОГРН'],
  ['kpp', 'КПП'],
  ['okpo', 'ОКПО'],
  ['oktmo', 'ОКТМО'],
  ['okato', 'ОКАТО'],
  ['emails', 'почты'],
  ['phones', 'телефоны'],
  ['qc', 'качество записи']
];

function report(title: string, suggestion: any) {
  console.log(`\n${'='.repeat(70)}\n${title}\n${'='.repeat(70)}`);
  if (!suggestion) { console.log('Ничего не найдено'); return; }
  console.log('value:', suggestion.value);
  const d = suggestion.data || {};
  console.log('\nВСЕ КЛЮЧИ data:', Object.keys(d).join(', '), '\n');
  console.log('ПОЛЕ'.padEnd(32), 'ЗНАЧЕНИЕ'.padEnd(50), 'ЗАЧЕМ');
  console.log('-'.repeat(120));
  for (const [path, why] of FIELDS) {
    const v = get(d, path);
    const mark = v === undefined ? '✗' : (v === null ? '○' : '✓');
    console.log(`${mark} ${path}`.padEnd(32), short(v, 48).padEnd(50), why);
  }
}

(async () => {
  const pick = (sql: string) => db.prepare(sql).get() as any;

  const legal = pick(`SELECT inn, company_title FROM deals WHERE inn IS NOT NULL AND length(inn)=10 AND amount>0 ORDER BY amount DESC LIMIT 1`);
  const ip = pick(`SELECT inn, company_title FROM deals WHERE inn IS NOT NULL AND length(inn)=12 ORDER BY amount DESC LIMIT 1`);
  const leadOnly = pick(`SELECT l.inn FROM leads l LEFT JOIN companies c ON c.inn=l.inn
                         WHERE l.inn IS NOT NULL AND length(l.inn)=10 AND c.inn IS NULL LIMIT 1`);
  const noInn = pick(`SELECT company_title FROM deals WHERE (inn IS NULL OR inn='')
                      AND company_title IS NOT NULL AND company_title<>'' AND amount>0 ORDER BY amount DESC LIMIT 1`);

  const dump: any = {};

  if (legal) {
    const r = await call(URL_PARTY, { query: legal.inn, count: 5 });
    dump.party_legal = r;
    console.log(`\nHTTP ${r.status} · ИНН ${legal.inn} · найдено вариантов: ${r.data?.suggestions?.length ?? 0}`);
    if (r.status !== 200) console.log('ОТВЕТ:', short(r.text, 400));
    const main = (r.data?.suggestions || []).find((s: any) => s.data?.branch_type === 'MAIN') || r.data?.suggestions?.[0];
    report('1. ЮРЛИЦО (findById/party)', main);
  } else {
    console.log('⚠️ В базе нет сделок с 10-значным ИНН — тест юрлица пропущен');
  }

  if (ip) {
    const r = await call(URL_PARTY, { query: ip.inn, count: 3 });
    dump.party_ip = r;
    report(`2. ИП (findById/party), ИНН ${ip.inn}`, r.data?.suggestions?.[0]);
  } else {
    console.log('\n⚠️ 12-значных ИНН в сделках нет — тест ИП пропущен');
  }

  const code = get(dump.party_legal, 'data.suggestions.0.data.okved') || '62.01';
  const rOkved = await call(URL_OKVED, { query: code, count: 3 });
  dump.okved2 = rOkved;
  console.log(`\n${'='.repeat(70)}\n3. СПРАВОЧНИК ОКВЭД (suggest/okved2), код ${code} · HTTP ${rOkved.status}\n${'='.repeat(70)}`);
  console.log(short(rOkved.data ?? rOkved.text, 700));

  if (noInn) {
    const r = await call(URL_SUGGEST, { query: noInn.company_title, count: 3 });
    dump.suggest_by_name = r;
    console.log(`\n${'='.repeat(70)}\n4. ИНН ПО НАЗВАНИЮ (suggest/party) · HTTP ${r.status}\n   искали: «${noInn.company_title}»\n${'='.repeat(70)}`);
    for (const s of (r.data?.suggestions || [])) {
      console.log(`ИНН ${s.data?.inn} · ${s.value} · статус ${s.data?.state?.status} · qc=${s.data?.qc}`);
    }
    if (!r.data?.suggestions?.length) console.log('Ничего не найдено');
  }

  const total = db.prepare(`
    SELECT COUNT(DISTINCT inn) c FROM (
      SELECT inn FROM leads WHERE inn IS NOT NULL AND inn<>''
      UNION SELECT inn FROM deals WHERE inn IS NOT NULL AND inn<>''
    )
  `).get() as any;
  const done = db.prepare(`SELECT COUNT(*) c FROM companies WHERE enriched_at IS NOT NULL`).get() as any;
  const leadsInn = db.prepare(`SELECT COUNT(DISTINCT inn) c FROM leads WHERE inn IS NOT NULL AND inn<>''`).get() as any;

  console.log(`\n${'='.repeat(70)}\nМАСШТАБ\n${'='.repeat(70)}`);
  console.log(`Уникальных ИНН всего (лиды + сделки): ${total.c}`);
  console.log(`Из них в лидах (сейчас НЕ обогащаются): ${leadsInn.c}`);
  console.log(`Уже обогащено:                        ${done.c}`);
  console.log(`Осталось:                             ${total.c - done.c}`);
  console.log(`Дней при 9000 запросов/день:           ${Math.ceil((total.c - done.c) / 9000)}`);

  fs.writeFileSync('dadata-probe.json', JSON.stringify(dump, null, 2), 'utf-8');
  console.log('\n💾 Полные ответы сохранены в dadata-probe.json');
  console.log('Легенда: ✓ значение есть · ○ поле есть, но null · ✗ поля нет в ответе');
})();