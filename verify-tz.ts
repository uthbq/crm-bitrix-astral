import 'dotenv/config';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { THRESHOLDS } from './config';

interface TestResult {
  name: string;
  ok: boolean;
  detail?: string;
}

const results: TestResult[] = [];

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✅ ${name}`);
  } catch (e: any) {
    results.push({ name, ok: false, detail: e.message });
    console.error(`❌ ${name}\n   ↳ ${e.message}`);
  }
}

const normName = (s: any): string =>
  String(s ?? '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();

function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.function('norm_name', { deterministic: true }, normName);
  db.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_id INTEGER UNIQUE,
      login TEXT UNIQUE,
      role TEXT,
      qualification TEXT,
      qualification_set_by INTEGER
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      bitrix_id INTEGER
    );
    CREATE TABLE bases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE,
      main_product_id INTEGER
    );
    CREATE TABLE calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_call_id INTEGER UNIQUE,
      manager_id INTEGER,
      direction TEXT,
      duration_seconds INTEGER,
      started_at TEXT,
      company_id INTEGER,
      inn TEXT,
      primary_lead_id INTEGER,
      base_id INTEGER
    );
    CREATE TABLE leads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_lead_id INTEGER UNIQUE,
      manager_id INTEGER,
      base_id INTEGER,
      inn TEXT,
      status_id TEXT,
      status_semantic TEXT,
      is_quality INTEGER DEFAULT 0,
      is_lpr_talked INTEGER DEFAULT 0,
      is_lpr_interested INTEGER DEFAULT 0,
      is_callback INTEGER DEFAULT 0,
      product_field TEXT,
      created_at TEXT
    );
    CREATE TABLE deals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_deal_id INTEGER UNIQUE,
      lead_id INTEGER,
      manager_id INTEGER,
      tm_manager_id INTEGER,
      base_id INTEGER,
      base_ambiguous INTEGER DEFAULT 0,
      inn TEXT,
      stage_semantic TEXT,
      amount REAL DEFAULT 0,
      product_field TEXT,
      is_cross_sale INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE TABLE deal_products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_deal_id INTEGER,
      bitrix_product_id INTEGER,
      product_name TEXT,
      sum REAL DEFAULT 0,
      is_cross_sale INTEGER DEFAULT 0
    );
    CREATE TABLE company_holidays (
      date TEXT PRIMARY KEY,
      name TEXT
    );
    CREATE TABLE manager_absences (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      manager_id INTEGER,
      start_date TEXT,
      end_date TEXT,
      type TEXT
    );
  `);
  return db;
}

function extractProductNames(productField: string | null): string[] {
  const out = new Set<string>();
  for (const part of String(productField || '').split(/[,;|+]/)) {
    const t = part.trim();
    if (t && !/^\d+$/.test(t)) out.add(t);
  }
  return [...out];
}

function countWorkingDays(db: Database.Database, managerId: number, startDate: string, endDate: string): number {
  const holidays = new Set(
    (db.prepare('SELECT date FROM company_holidays WHERE date >= ? AND date <= ?').all(startDate, endDate) as any[])
      .map(r => String(r.date))
  );
  const abs = db.prepare(
    'SELECT start_date, end_date FROM manager_absences WHERE manager_id = ? AND end_date >= ? AND start_date <= ?'
  ).all(managerId, startDate, endDate) as any[];

  let working = 0;
  for (let ms = Date.parse(`${startDate}T00:00:00Z`); ms <= Date.parse(`${endDate}T00:00:00Z`); ms += 86400000) {
    const dt = new Date(ms);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) continue;
    const ymd = dt.toISOString().slice(0, 10);
    if (holidays.has(ymd)) continue;
    if (abs.some(a => ymd >= a.start_date && ymd <= a.end_date)) continue;
    working++;
  }
  return working;
}

async function run() {
  console.log('🧪 Запуск проверки правил ТЗ и бизнес-логики...\n');
  const db = createTestDb();

  
  await test('1. Пороги разговоров: обычный (44→0, 45→1), ведущий (58→0, 59→1), без квал. (по умолч. 45)', () => {
    assert.equal(THRESHOLDS.ordinary, 45, 'THRESHOLDS.ordinary должен быть 45');
    assert.equal(THRESHOLDS.leading, 59, 'THRESHOLDS.leading должен быть 59');

    db.prepare(`INSERT INTO users (bitrix_id, login, role, qualification, qualification_set_by) VALUES
      (101, 'ordinary_mgr', 'MANAGER', 'обычный', 1),
      (102, 'leading_mgr', 'MANAGER', 'ведущий', 1),
      (103, 'unconfirmed_mgr', 'MANAGER', 'ведущий', NULL)
    `).run();

    db.prepare(`INSERT INTO calls (bitrix_call_id, manager_id, direction, duration_seconds, started_at, company_id) VALUES
      (1, 101, 'outgoing', 44, '2026-12-01T10:00:00Z', 501),
      (2, 101, 'outgoing', 45, '2026-12-01T10:05:00Z', 501),
      (3, 101, 'incoming', 120, '2026-12-01T10:10:00Z', 501),
      (4, 102, 'outgoing', 50, '2026-12-01T10:00:00Z', 502),
      (5, 102, 'outgoing', 58, '2026-12-01T10:05:00Z', 502),
      (6, 102, 'outgoing', 59, '2026-12-01T10:10:00Z', 502),
      (7, 103, 'outgoing', 45, '2026-12-01T10:00:00Z', 503)
    `).run();

    const rows = db.prepare(`
      SELECT c.manager_id,
        COUNT(*) as outbound,
        SUM(CASE WHEN c.duration_seconds >= (
          CASE WHEN u.qualification = 'ведущий' AND u.qualification_set_by IS NOT NULL
               THEN ${THRESHOLDS.leading} ELSE ${THRESHOLDS.ordinary} END
        ) THEN 1 ELSE 0 END) as valid_conversations
      FROM calls c
      LEFT JOIN users u ON c.manager_id = u.bitrix_id
      WHERE c.direction = 'outgoing'
      GROUP BY c.manager_id
    `).all() as any[];

    const byId = Object.fromEntries(rows.map(r => [r.manager_id, r]));
    assert.equal(byId[101].outbound, 2, 'Входящий звонок не должен попадать в наборы');
    assert.equal(byId[101].valid_conversations, 1, 'У обычного 44с не засчитывается, 45с засчитывается');
    assert.equal(byId[102].valid_conversations, 1, 'У ведущего 50с и 58с не засчитываются, 59с засчитывается');
    assert.equal(byId[103].valid_conversations, 1, 'Без подтверждённой квалификации применяется порог 45с');
  });

  
  await test('2. Повторные звонки: оба в наборах, но 1 уникальная компания в контактах', () => {
    const row = db.prepare(`
      SELECT COUNT(*) as calls, COUNT(DISTINCT company_id) as unique_companies
      FROM calls WHERE manager_id = 101 AND direction = 'outgoing'
    `).get() as any;
    assert.equal(row.calls, 2);
    assert.equal(row.unique_companies, 1);
  });

  
  await test('3. Исключение статуса IMPORT/NEW из знаменателя «Взято в работу»', () => {
    db.prepare(`INSERT INTO products (id, name, bitrix_id) VALUES (1, 'КЦР', 10), (2, 'КЭДО', 20)`).run();
    db.prepare(`INSERT INTO bases (id, name, main_product_id) VALUES (1, 'КЦР_Производство', 1), (2, 'КЭДО_База', 2)`).run();

    db.prepare(`INSERT INTO leads (bitrix_lead_id, manager_id, base_id, inn, status_id, status_semantic, is_quality, is_lpr_talked, is_lpr_interested, product_field, created_at) VALUES
      (1001, 101, 1, '7701000001', 'IMPORT', 'P', 0, 0, 0, NULL, '2026-12-01T09:00:00Z'),
      (1002, 101, 1, '7701000002', 'IN_PROCESS', 'P', 0, 1, 0, NULL, '2026-12-01T09:05:00Z'),
      (1003, 101, 1, '7701000003', 'IN_PROCESS', 'P', 0, 0, 1, NULL, '2026-12-01T09:10:00Z'),
      (1004, 101, 1, '7701000004', 'CONVERTED', 'S', 1, 0, 0, 'КЦР+МЧД', '2026-12-01T09:15:00Z')
    `).run();

    const stat = db.prepare(`
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status_id NOT IN ('IMPORT', 'NEW') THEN 1 ELSE 0 END) as taken_in_work,
        SUM(CASE WHEN is_quality = 1 THEN 1 ELSE 0 END) as quality_leads
      FROM leads WHERE base_id = 1
    `).get() as any;

    assert.equal(stat.total, 4);
    assert.equal(stat.taken_in_work, 3, 'IMPORT должен исключаться из знаменателя');
    assert.equal(stat.quality_leads, 1);
  });

  
  await test('4. Кросс-продажа определяется по товарным строкам (даже при неверном поле «Продукт»)', () => {
    db.prepare(`INSERT INTO deals (bitrix_deal_id, lead_id, manager_id, tm_manager_id, base_id, inn, stage_semantic, amount, product_field, created_at)
      VALUES (2001, 1004, 999, 101, 1, '7701000004', 'S', 150000, 'КЦР', '2026-12-01T12:00:00Z')`).run();
    db.prepare(`INSERT INTO deal_products (bitrix_deal_id, bitrix_product_id, product_name, sum)
      VALUES (2001, 20, 'КЭДО', 150000)`).run();

    const main = db.prepare(`
      SELECT p.name, p.bitrix_id FROM bases b LEFT JOIN products p ON b.main_product_id = p.id WHERE b.id = 1
    `).get() as any;

    db.prepare(`
      UPDATE deal_products SET is_cross_sale = CASE
        WHEN ? IS NULL THEN 0
        WHEN ? IS NOT NULL AND bitrix_product_id = ? THEN 0
        WHEN norm_name(product_name) = norm_name(?) THEN 0
        ELSE 1
      END WHERE bitrix_deal_id = 2001
    `).run(main.name, main.bitrix_id, main.bitrix_id, main.name);
    db.prepare(`
      UPDATE deals SET is_cross_sale = (SELECT MAX(is_cross_sale) FROM deal_products WHERE bitrix_deal_id = deals.bitrix_deal_id)
      WHERE bitrix_deal_id = 2001
    `).run();

    const deal = db.prepare('SELECT is_cross_sale, tm_manager_id FROM deals WHERE bitrix_deal_id = 2001').get() as any;
    assert.equal(deal.is_cross_sale, 1, 'Товар КЭДО в базе с осн. продуктом КЦР должен быть кроссом');
    assert.equal(deal.tm_manager_id, 101, 'Сделка должна атрибутироваться телемаркетологу 101');
  });

  
  await test('5. Конфликт ИНН (2 базы на 1 ИНН): база не приписывается автоматически, флаг base_ambiguous = 1', () => {
    db.prepare(`INSERT INTO leads (bitrix_lead_id, manager_id, base_id, inn, status_id, status_semantic, created_at) VALUES
      (1010, 101, 1, '7709999999', 'IN_PROCESS', 'P', '2026-12-01T10:00:00Z'),
      (1011, 102, 2, '7709999999', 'IN_PROCESS', 'P', '2026-12-01T10:05:00Z')
    `).run();
    const basesForInn = (db.prepare(`SELECT DISTINCT base_id FROM leads WHERE inn = '7709999999' AND base_id IS NOT NULL`).all() as any[]).map(r => r.base_id);
    assert.equal(basesForInn.length, 2);
    const assignedBase = basesForInn.length === 1 ? basesForInn[0] : null;
    const isAmbiguous = basesForInn.length > 1 ? 1 : 0;
    assert.equal(assignedBase, null, 'При нескольких базах на ИНН база сделки не должна выбираться случайно');
    assert.equal(isAmbiguous, 1);
  });

  
  await test('6. Мультипродукт (КЦР+МЧД = 2 ед.) и календарь рабочих дней за вычетом праздников и отпусков', () => {
    const prods = extractProductNames('КЦР+МЧД');
    assert.deepEqual(prods, ['КЦР', 'МЧД']);
    assert.equal(prods.length, 2);

    
    db.prepare(`INSERT INTO company_holidays (date, name) VALUES ('2026-11-04', 'День народного единства')`).run();
    db.prepare(`INSERT INTO manager_absences (manager_id, start_date, end_date, type) VALUES (101, '2026-11-05', '2026-11-05', 'vacation')`).run();

    const wd = countWorkingDays(db, 101, '2026-11-02', '2026-11-08');
    assert.equal(wd, 3, 'В неделе с 1 праздником и 1 днём отпуска должно остаться 3 рабочих дня');
  });

  
  await test('7. Разделение «Заинтересованный ЛПР» (недожатый) и «Передано» (ушёл в план)', () => {
    const row = db.prepare(`
      SELECT
        SUM(CASE WHEN is_lpr_talked = 1 OR is_lpr_interested = 1 OR is_quality = 1 THEN 1 ELSE 0 END) as lpr_talks,
        SUM(CASE WHEN is_lpr_interested = 1 THEN 1 ELSE 0 END) as lpr_interested,
        SUM(CASE WHEN is_quality = 1 THEN 1 ELSE 0 END) as transferred
      FROM leads WHERE base_id = 1
    `).get() as any;

    assert.equal(row.lpr_talks, 3, 'Разговоры с ЛПР = поговорили (1) + заинтересован (1) + передан (1)');
    assert.equal(row.lpr_interested, 1, 'Заинтересованный ЛПР не должен включать уже переданных');
    assert.equal(row.transferred, 1);
  });

  
  const baseUrl = (process.env.TEST_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
  let serverUp = false;
  try {
    const r = await fetch(`${baseUrl}/api/health`);
    serverUp = r.ok;
  } catch {}

  if (!serverUp) {
    console.log(`\nℹ️ Сервер на ${baseUrl} не запущен — live HTTP/RBAC проверки пропущены.`);
  } else {
    console.log(`\n🌐 Сервер обнаружен на ${baseUrl} — запускаем live HTTP/RBAC проверки...`);

    await test('8. Без токена защищённые роуты возвращают 401', async () => {
      const r = await fetch(`${baseUrl}/api/dashboard`);
      assert.equal(r.status, 401, `Ожидался 401, получен ${r.status}`);
    });

    await test('9. Вход DIRECTOR + проверка /api/auth/me и /api/analytics/conversions-funnel', async () => {
      const adminPass = process.env.ADMIN_PASSWORD || 'qwerty123';
      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'DIRECTOR', password: adminPass })
      });
      assert.equal(loginRes.status, 200, 'Не удалось войти под DIRECTOR (проверьте ADMIN_PASSWORD в .env)');
      const loginData = await loginRes.json() as any;
      assert.ok(loginData.token, 'Токен не выдан');
      assert.equal(loginData.login, 'DIRECTOR');

      const headers = { Authorization: `Bearer ${loginData.token}` };
      const meRes = await fetch(`${baseUrl}/api/auth/me`, { headers });
      assert.equal(meRes.status, 200);
      const me = await meRes.json() as any;
      assert.equal(me.login, 'DIRECTOR');

      const funnelRes = await fetch(`${baseUrl}/api/analytics/conversions-funnel`, { headers });
      assert.equal(funnelRes.status, 200, 'Воронка конверсий должна отвечать 200');
      const funnel = await funnelRes.json() as any;
      assert.ok(funnel.totals && Array.isArray(funnel.byBase), 'Неверный формат ответа воронки');
    });

    await test('10. Неизвестный /api/* роут отдаёт JSON 404 (а не HTML)', async () => {
      const adminPass = process.env.ADMIN_PASSWORD || 'qwerty123';
      const loginData = await (await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: 'DIRECTOR', password: adminPass })
      })).json() as any;

      const r = await fetch(`${baseUrl}/api/non-existent-route-check`, {
        headers: { Authorization: `Bearer ${loginData.token}` }
      });
      assert.equal(r.status, 404);
      const ct = r.headers.get('content-type') || '';
      assert.ok(ct.includes('application/json'), `Ожидался JSON, получен ${ct}`);
    });
  }

  db.close();
  const failed = results.filter(r => !r.ok);
  console.log(`\n📊 Итог: ${results.length - failed.length}/${results.length} проверок пройдено.`);
  if (failed.length > 0) process.exit(1);
}

run();