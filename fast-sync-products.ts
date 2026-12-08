import 'dotenv/config';
import db from './database';
import { apiGet } from './api-client';

const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();

function createBaseResolver() {
  const map = new Map<string, number>();
  for (const b of db.prepare('SELECT id, name FROM bases').all() as any[]) {
    const k = normName(b.name);
    if (k && !map.has(k)) map.set(k, b.id);
  }
  const ins = db.prepare('INSERT OR IGNORE INTO bases (name) VALUES (?)');
  const sel = db.prepare('SELECT id FROM bases WHERE name = ?');
  return (segments: any): number | null => {
    if (!Array.isArray(segments) || !segments.length) return null;
    for (const seg of segments) {
      const raw = typeof seg === 'string' ? seg : (seg?.name ?? seg?.value ?? '');
      const trimmed = String(raw || '').trim();
      const k = normName(trimmed);
      if (!k) continue;
      const hit = map.get(k);
      if (hit) return hit;
      ins.run(trimmed);
      const row = sel.get(trimmed) as any;
      if (row?.id) { map.set(k, row.id); return row.id; }
    }
    return null;
  };
}

function printCoverage(title: string) {
  const one = (sql: string) => (db.prepare(sql).get() as any)?.c || 0;
  const dealsTotal = one('SELECT COUNT(*) c FROM deals');
  const dealsWithBase = one('SELECT COUNT(*) c FROM deals WHERE base_id IS NOT NULL');
  const dealsWithSeg = one("SELECT COUNT(*) c FROM deals WHERE segments IS NOT NULL AND segments <> '[]'");
  const dealsWithTariffs = one('SELECT COUNT(*) c FROM deals WHERE product_tariffs IS NOT NULL');
  const dealsWithRows = one("SELECT COUNT(*) c FROM deals WHERE products_list IS NOT NULL AND products_list <> ''");
  const dealsEmptyChecked = one("SELECT COUNT(*) c FROM deals WHERE products_list = ''");
  const dealsPending = one('SELECT COUNT(*) c FROM deals WHERE products_list IS NULL');
  const dealsPendingWithMoney = one('SELECT COUNT(*) c FROM deals WHERE products_list IS NULL AND (amount > 0 OR product_tariffs IS NOT NULL)');

  const leadsTotal = one('SELECT COUNT(*) c FROM leads');
  const leadsWithBase = one('SELECT COUNT(*) c FROM leads WHERE base_id IS NOT NULL');
  const leadsWithTariffs = one('SELECT COUNT(*) c FROM leads WHERE product_tariffs IS NOT NULL');
  const leadsWithProduct = one('SELECT COUNT(*) c FROM leads WHERE product_id IS NOT NULL');

  console.log(`\n📊 ${title}`);
  console.log(`   СДЕЛКИ (${dealsTotal}):`);
  console.log(`     • с базой: ${dealsWithBase} (своя сегментация: ${dealsWithSeg})`);
  console.log(`     • с «Продукт: Тариф»: ${dealsWithTariffs}`);
  console.log(`     • с товарами (непустые): ${dealsWithRows}`);
  console.log(`     • проверено — в Б24 нет товаров: ${dealsEmptyChecked}`);
  console.log(`     • не проверялись (NULL): ${dealsPending} (из них с суммой/тарифом: ${dealsPendingWithMoney})`);
  console.log(`   ЛИДЫ (${leadsTotal}):`);
  console.log(`     • с базой: ${leadsWithBase}`);
  console.log(`     • с «Продукт: Тариф»: ${leadsWithTariffs}`);
  console.log(`     • с продуктом (product_id): ${leadsWithProduct}`);
}

async function bulkFetch(
  endpoint: '/deals' | '/leads',
  listKey: 'deals' | 'leads',
  onChunk: (rows: any[]) => void
) {
  let afterId: number | null = 0;
  let pageLimit = 500;
  let total = 0;
  let pages = 0;

  while (afterId !== null) {
    let data: any;
    try {
      data = await apiGet(endpoint, { limit: pageLimit, fields: 'no', products: 'yes', afterId });
    } catch (e: any) {
      if (pageLimit > 200) {
        console.warn(`⚠️ ${endpoint} (${e.message}) — снижаем страницу до 200...`);
        pageLimit = 200;
        data = await apiGet(endpoint, { limit: pageLimit, fields: 'no', products: 'yes', afterId });
      } else {
        throw e;
      }
    }

    const chunk = data[listKey] || [];
    if (!chunk.length) break;
    onChunk(chunk);
    total += chunk.length;
    pages++;
    if (pages % 10 === 0) console.log(`   ${endpoint}: обработано ${total}...`);

    const next = data.nextAfterId ?? null;
    if (next === null || Number(next) <= Number(afterId)) break;
    afterId = Number(next);
  }
  console.log(`✅ ${endpoint}: всего обработано ${total} записей за ${pages} запросов`);
}

async function main() {
  printCoverage('ДО МАССОВОЙ ДОГРУЗКИ');

  const resolveBase = createBaseResolver();

  console.log('\n🚀 1/2 Массовая загрузка «Продукт: Тариф» и сегментов по СДЕЛКАМ (500 за запрос)...');
  const updDeal = db.prepare(`
    UPDATE deals SET
      product_tariffs = COALESCE(?, product_tariffs),
      segments = COALESCE(?, segments),
      base_id = COALESCE(base_id, ?),
      products_list = CASE
        WHEN products_list IS NULL AND ? = 1 THEN ''
        ELSE products_list
      END,
      products_retry_at = CASE
        WHEN ? = 1 THEN NULL
        ELSE products_retry_at
      END
    WHERE bitrix_deal_id = ?
  `);

  let dealsTariffsFound = 0;
  let dealsClosedEmpty = 0;

  await bulkFetch('/deals', 'deals', (chunk) => {
    db.transaction(() => {
      for (const d of chunk) {
        const prods = Array.isArray(d.products)
          ? d.products.map((x: any) => String(x ?? '').trim()).filter(Boolean)
          : [];
        const tariffsJson = prods.length ? JSON.stringify(prods) : null;
        if (tariffsJson) dealsTariffsFound++;

        const segs = Array.isArray(d.segments) ? d.segments : [];
        const segsJson = segs.length ? JSON.stringify(segs) : null;
        const baseId = resolveBase(segs);

        const markEmpty = (!tariffsJson && (Number(d.amount) || 0) <= 0) ? 1 : 0;
        if (markEmpty) dealsClosedEmpty++;

        updDeal.run(tariffsJson, segsJson, baseId, markEmpty, markEmpty, d.id);
      }
    })();
  });
  console.log(`   ↳ Сделок с «Продукт: Тариф»: ${dealsTariffsFound}; закрыто пустых нулевых: ${dealsClosedEmpty}`);

  console.log('\n🚀 2/2 Массовая загрузка «Продукт: Тариф» и сегментов по ЛИДАМ (500 за запрос)...');
  const updLead = db.prepare(`
    UPDATE leads SET
      product_tariffs = COALESCE(?, product_tariffs),
      segmentation = COALESCE(?, segmentation),
      base_id = COALESCE(base_id, ?)
    WHERE bitrix_lead_id = ?
  `);

  let leadsTariffsFound = 0;
  await bulkFetch('/leads', 'leads', (chunk) => {
    db.transaction(() => {
      for (const l of chunk) {
        const prods = Array.isArray(l.products)
          ? l.products.map((x: any) => String(x ?? '').trim()).filter(Boolean)
          : [];
        const tariffsJson = prods.length ? JSON.stringify(prods) : null;
        if (tariffsJson) leadsTariffsFound++;

        const segs = Array.isArray(l.segments) ? l.segments : [];
        const segsJson = segs.length ? JSON.stringify(segs) : null;
        const baseId = resolveBase(segs);

        updLead.run(tariffsJson, segsJson, baseId, l.id);
      }
    })();
  });
  console.log(`   ↳ Лидов с «Продукт: Тариф»: ${leadsTariffsFound}`);

  printCoverage('ПОСЛЕ МАССОВОЙ ДОГРУЗКИ');
  db.close();
  process.exit(0);
}

main().catch((e) => {
  console.error('❌ Ошибка:', e.message);
  db.close();
  process.exit(1);
});