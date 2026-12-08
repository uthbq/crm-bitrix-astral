import 'dotenv/config'; 

process.env.BACKFILL_CLI = '1';
process.env.ENTITY_LINKS_AUTO = process.env.ENTITY_LINKS_AUTO || 'off';
process.env.DADATA_AUTOPILOT = process.env.DADATA_AUTOPILOT || 'off';
// Разовая догрузка может быть агрессивнее фонового режима сервера
process.env.API_MAX_CONCURRENCY = process.env.API_MAX_CONCURRENCY || '24';
process.env.API_MIN_GAP_MS = process.env.API_MIN_GAP_MS || '40';

import Database from 'better-sqlite3';

const argv = process.argv.slice(2);
const stage = (argv.find(a => a.startsWith('--stage='))?.split('=')[1])
  || (argv.includes('--stage') ? argv[argv.indexOf('--stage') + 1] : null)
  || 'all';
const AUTO_INN = argv.includes('--auto-inn');
const MIN_CONF = Number(argv.find(a => a.startsWith('--min-conf='))?.split('=')[1] || 0.9);
const PRODUCTS_BATCH = Number(argv.find(a => a.startsWith('--products-batch='))?.split('=')[1] || 3000);
const DADATA_BATCH = Number(argv.find(a => a.startsWith('--dadata-batch='))?.split('=')[1] || 1500);

const db = new Database('app.db');
db.pragma('busy_timeout = 30000');

const cnt = (sql: string): number => (db.prepare(sql).get() as any)?.c || 0;
const qProducts = () => cnt(`
  SELECT COUNT(*) c FROM deals
  WHERE products_list IS NULL
    AND (amount > 0 OR stage_semantic IN ('S','P') OR stage_semantic IS NULL)
    AND (products_retry_at IS NULL OR products_retry_at <= datetime('now'))`);
const qCooldown = () => cnt(`
  SELECT COUNT(*) c FROM deals
  WHERE products_list IS NULL AND products_retry_at IS NOT NULL AND products_retry_at > datetime('now')`);

const line = (t: string) => console.log('\n' + '='.repeat(70) + '\n' + t + '\n' + '='.repeat(70));
const prog = (label: string, done: number, total: number, t0: number) => {
  const sec = Math.max(1, (Date.now() - t0) / 1000);
  const rate = done / sec;
  const eta = rate > 0 ? Math.round((total - done) / rate) : 0;
  console.log(`  ${label}: ${done}/${total} · ${rate.toFixed(1)}/с · осталось ~${Math.floor(eta / 60)}м ${eta % 60}с`);
};
const masked = (v?: string) => (v ? `задан (${v.slice(0, 4)}…)` : 'НЕ ЗАДАН');

async function main() {
  const { syncOkvedNames, enrichPendingInns, dadataPending, dadataLeftToday } = await import('./dadata');
  const { suggestInnByNames, listInnSuggestions, decideInnSuggestion, runEntityLinks } = await import('./entity-links');
  const { syncProductsBackfill, backfillOkvedFromCache, calculateDailyStats } = await import('./sync');

  line('ПРОВЕРКА ОКРУЖЕНИЯ И ОЧЕРЕДЕЙ');
  console.log(`  API_URL:        ${masked(process.env.API_URL)}`);
  console.log(`  API_TOKEN:      ${masked(process.env.API_TOKEN)}`);
  console.log(`  DADATA_TOKEN:   ${masked(process.env.DADATA_TOKEN)}`);
  console.log(`  Бюджет Dadata сегодня: ${dadataLeftToday()} (лимит исчерпан → dadata-фазы дадут 0)`);
  console.log(`  Товары в очереди:      ${qProducts()} (на кулдауне: ${qCooldown()})`);
  console.log(`  Dadata в очереди:      ${dadataPending()}`);
  if (!process.env.API_TOKEN) console.log('  ⚠️  Без API_TOKEN фаза товаров не запустится.');
  if (!process.env.DADATA_TOKEN) console.log('  ⚠️  Без DADATA_TOKEN dadata-фазы не запустятся.');

  const want = (s: string) => stage === 'all' || stage === s;
  const report: string[] = [];

  if (want('okved')) {
    line('1. НАЗВАНИЯ ОКВЭД (Dadata suggest/okved2)');
    if (!process.env.DADATA_TOKEN || dadataLeftToday() <= 0) {
      console.log('  ⏭️ Пропущено: нет токена или исчерпан дневной бюджет. Повторите после полуночи МСК.');
    } else {
      let total = 0;
      for (let i = 0; i < 5; i++) {
        const n = await syncOkvedNames(2000);
        total += n;
        if (n === 0) break;
      }
      const left = cnt(`SELECT COUNT(*) c FROM okved WHERE name IS NULL OR name = ''`);
      report.push(`ОКВЭД названо: ${total}, осталось без названия: ${left}`);
      console.log(`  ✅ названо ${total}, осталось ${left}`);
    }
  }

  if (want('inn')) {
    line('2. ПОДБОР ИНН ПО НАЗВАНИЮ (Dadata suggest/party)');
    if (!process.env.DADATA_TOKEN || dadataLeftToday() <= 100) {
      console.log('  ⏭️ Пропущено: нет токена или бюджет почти исчерпан.');
    } else {
      const before = cnt(`SELECT COUNT(*) c FROM deals WHERE (inn IS NULL OR inn = '') AND company_title IS NOT NULL AND company_title <> ''`);
      let found = 0, rounds = 0;
      const t0 = Date.now();
      while (rounds < 20 && dadataLeftToday() > 100) {
        const n = await suggestInnByNames(500);
        found += n; rounds++;
        prog('предложений', found, before, t0);
        if (n === 0) break;
      }
      let applied = 0;
      if (AUTO_INN) {
        for (const s of listInnSuggestions('pending', 5000)) {
          if (s.confidence >= MIN_CONF) { decideInnSuggestion(s.id, 'apply', null); applied++; }
        }
        console.log(`  ✅ применено автоматически (≥${Math.round(MIN_CONF * 100)}%): ${applied}`);
      } else {
        console.log(`  ℹ️  Предложений создано: ${found}. Примените в «Качество данных → ИНН по названию» или перезапустите с --auto-inn`);
      }
      report.push(`ИНН по названию: найдено ${found}, применено ${applied}`);
    }
  }

  if (want('dadata')) {
    line('3. ОБОГАЩЕНИЕ КОМПАНИЙ (Dadata findById/party)');
    if (!process.env.DADATA_TOKEN) {
      console.log('  ⏭️ Пропущено: нет DADATA_TOKEN.');
    } else if (dadataLeftToday() <= 0) {
      console.log(`  ⏭️ Дневной лимит исчерпан. В очереди ${dadataPending()} ИНН — дойдёт за ${Math.ceil(dadataPending() / 9000)} дн.`);
    } else {
      const total = dadataPending();
      let done = 0;
      const t0 = Date.now();
      console.log(`  В очереди: ${total} ИНН · бюджет сегодня: ${dadataLeftToday()}`);
      while (dadataPending() > 0 && dadataLeftToday() > 0) {
        const n = await enrichPendingInns(DADATA_BATCH);
        done += n;
        prog('обогащено', done, total, t0);
        if (n === 0) break;
      }
      const cached = backfillOkvedFromCache();
      await syncOkvedNames(2000);
      report.push(`Dadata: обогащено ${done}, ОКВЭД из кэша ${cached}, остаток ${dadataPending()}`);
      console.log(`  ✅ обогащено ${done}; ОКВЭД из кэша проставлен ${cached} сделкам`);
    }
  }

  if (want('products')) {
    line('4. ТОВАРЫ СДЕЛОК (API модуля интеграции)');
    if (!process.env.API_URL || !process.env.API_TOKEN) {
      console.log('  ⛔ Пропущено: не заданы API_URL / API_TOKEN. Проверьте .env в корне проекта.');
    } else {
      const total = qProducts();
      let done = 0;
      const errors: string[] = [];
      const t0 = Date.now();
      console.log(`  В очереди: ${total} сделок (на кулдауне сейчас: ${qCooldown()})`);
      while (qProducts() > 0) {
        const n = await syncProductsBackfill(PRODUCTS_BATCH, errors);
        done += n;
        prog('товаров', done, total, t0);
        if (n === 0) {
          const cool = qCooldown();
          if (cool > 0) console.log(`  ⏸ ${cool} сделок на кулдауне 30 мин (API ещё не отдал позиции) — проход остановлен`);
          break;
        }
      }
      if (errors.length) {
        console.log(`  ⚠️ Ошибок за проход: ${errors.length}. Первые:`);
        [...new Set(errors)].slice(0, 5).forEach(e => console.log('     · ' + e));
      }
      report.push(`Товары: догружено ${done}, в очереди ${qProducts()}, на кулдауне ${qCooldown()}, ошибок ${errors.length}`);
    }
  }

  if (want('links') || stage === 'all') {
    line('5. СВЯЗИ И АГРЕГАТЫ');
    await runEntityLinks({ leadProducts: process.env.API_TOKEN ? 1000 : 0, nameMatch: 0 });
    backfillOkvedFromCache();
    calculateDailyStats();
    report.push('Связи пересчитаны, агрегаты обновлены');
    console.log('  ✅ готово');
  }

  line('ИТОГ ПРОХОДА');
  report.forEach(r => console.log('  • ' + r));
  console.log(`\n  Товары в очереди: ${qProducts()} · на кулдауне: ${qCooldown()}`);
  console.log(`  Dadata в очереди: ${dadataPending()} · бюджет сегодня: ${dadataLeftToday()}`);
  console.log('\nДыры в самом CRM (код не лечит): лиды без сегментации и без поля «Продукт».');
}

main().catch(e => { console.error('❌', e.message); process.exit(1); });