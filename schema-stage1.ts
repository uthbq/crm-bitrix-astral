import type Database from 'better-sqlite3';

type Db = Database.Database;

function tableInfo(db: Db, table: string): any[] {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  } catch {
    return [];
  }
}

function indexNames(db: Db, table: string): string[] {
  try {
    return (db.prepare(
      `SELECT name FROM sqlite_master WHERE type='index' AND tbl_name = ? AND name NOT LIKE 'sqlite_%'`
    ).all(table) as any[]).map(r => r.name);
  } catch {
    return [];
  }
}

function ensureColumns(db: Db, table: string, expected: Record<string, string>): void {
  const cols = tableInfo(db, table);
  if (!cols.length) return;
  const have = new Set(cols.map(c => c.name));
  for (const [name, type] of Object.entries(expected)) {
    if (have.has(name)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      console.log(`🔧 ${table}: добавлена колонка ${name}`);
    } catch (e: any) {
      console.error(`⚠️ Не удалось добавить ${table}.${name}: ${e.message}`);
    }
  }
}

function archiveName(db: Db, table: string): string {
  const base = `${table}_legacy`;
  return tableInfo(db, base).length ? `${base}_${Date.now()}` : base;
}

function ensureTable(db: Db, table: string, required: string[], ddl: string): void {
  const cols = tableInfo(db, table);
  if (!cols.length) {
    db.exec(ddl);
    return;
  }
  const have = new Set(cols.map(c => c.name));
  const missing = required.filter(c => !have.has(c));
  if (!missing.length) return;

  console.warn(`⚠️ ${table}: структура от другой версии. Нет колонок: ${missing.join(', ')}`);
  console.warn(`   Была: ${cols.map(c => c.name).join(', ')}`);

  for (const idx of indexNames(db, table)) {
    try { db.exec(`DROP INDEX IF EXISTS "${idx}"`); } catch { }
  }

  const archive = archiveName(db, table);
  try {
    db.exec(`ALTER TABLE "${table}" RENAME TO "${archive}"`);
    console.log(`📦 ${table} сохранена как ${archive}`);
  } catch (e: any) {
    console.warn(`⚠️ Переименовать не удалось (${e.message}) — удаляю старую таблицу`);
    db.exec(`DROP TABLE "${table}"`);
  }
  db.exec(ddl);
  console.log(`✅ ${table} создана заново`);
}

function ensureUnique(
  db: Db, name: string, table: string, columns: string[],
  repair?: () => void
): void {
  const cols = tableInfo(db, table);
  if (!cols.length) return;
  const have = new Set(cols.map(c => c.name));
  if (!columns.every(c => have.has(c))) return;

  const sql = `CREATE UNIQUE INDEX IF NOT EXISTS ${name} ON ${table}(${columns.join(', ')})`;
  try {
    db.exec(sql);
  } catch (e: any) {
    if (!repair) {
      console.warn(`⚠️ ${name}: ${e.message}. Возможны дубли в ${table} — сообщи, если появится ошибка синхронизации.`);
      return;
    }
    try {
      repair();
      db.exec(sql);
      console.log(`🧹 ${table}: дубли устранены, индекс ${name} создан`);
    } catch (e2: any) {
      console.error(`⚠️ ${name}: не удалось исправить — ${e2.message}`);
    }
  }
}

const DDL: Record<string, string> = {
  b24_categories: `
    CREATE TABLE IF NOT EXISTS b24_categories (
      id INTEGER PRIMARY KEY, name TEXT, sort INTEGER,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
  b24_deal_stages: `
    CREATE TABLE IF NOT EXISTS b24_deal_stages (
      id TEXT PRIMARY KEY, name TEXT, category_id INTEGER, semantic TEXT, sort INTEGER,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
  b24_lead_statuses: `
    CREATE TABLE IF NOT EXISTS b24_lead_statuses (
      id TEXT PRIMARY KEY, name TEXT, semantic TEXT, sort INTEGER,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
  b24_sources: `
    CREATE TABLE IF NOT EXISTS b24_sources (
      id TEXT PRIMARY KEY, name TEXT, synced_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
  b24_fields: `
    CREATE TABLE IF NOT EXISTS b24_fields (
      entity TEXT NOT NULL, code TEXT NOT NULL, title TEXT, type TEXT,
      multiple INTEGER, custom INTEGER, values_json TEXT,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (entity, code)
    )`,
  mappings: `
    CREATE TABLE IF NOT EXISTS mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      role TEXT NOT NULL,
      entity TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_code TEXT NOT NULL,
      source_title TEXT,
      match_value TEXT NOT NULL DEFAULT '',
      note TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      rule_version INTEGER NOT NULL DEFAULT 1,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_by INTEGER,
      UNIQUE(role, entity, source_kind, source_code, match_value)
    )`,
  audit_log: `
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts DATETIME DEFAULT CURRENT_TIMESTAMP,
      user_id INTEGER, action TEXT, entity TEXT, entity_id TEXT,
      before_json TEXT, after_json TEXT
    )`,
  sync_state: `
    CREATE TABLE IF NOT EXISTS sync_state (
      entity TEXT PRIMARY KEY,
      data_complete INTEGER DEFAULT 0,
      last_success_ts DATETIME,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`
};

const REQUIRED: Record<string, string[]> = {
  b24_categories: ['id', 'name', 'sort', 'synced_at'],
  b24_deal_stages: ['id', 'name', 'category_id', 'semantic', 'sort', 'synced_at'],
  b24_lead_statuses: ['id', 'name', 'semantic', 'sort', 'synced_at'],
  b24_sources: ['id', 'name', 'synced_at'],
  b24_fields: ['entity', 'code', 'title', 'type', 'multiple', 'custom', 'values_json', 'synced_at'],
  mappings: ['id', 'role', 'entity', 'source_kind', 'source_code', 'source_title',
             'match_value', 'note', 'enabled', 'rule_version', 'updated_at', 'updated_by'],
  audit_log: ['id', 'ts', 'user_id', 'action', 'entity', 'entity_id', 'before_json', 'after_json'],
  sync_state: ['entity', 'data_complete', 'last_success_ts', 'updated_at']
};

export function applyStage1Schema(db: Database.Database): void {
  for (const table of Object.keys(DDL)) {
    ensureTable(db, table, REQUIRED[table], DDL[table]);
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_mappings_role ON mappings(role, entity);
    CREATE INDEX IF NOT EXISTS idx_b24_fields_entity ON b24_fields(entity);
    CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);
  `);

  ensureColumns(db, 'users', {
    qualification_set_by: 'INTEGER',
    qualification_set_at: 'DATETIME',
    team: 'TEXT',
    head_id: 'INTEGER'
  });

  ensureColumns(db, 'calls', {
    completed: 'INTEGER', status: 'INTEGER', missed_call: 'INTEGER',
    ended_at: 'DATETIME', provider_id: 'TEXT', updated_at: 'DATETIME',
    duration_source: 'TEXT', duration_confirmed: 'INTEGER DEFAULT 0'
  });

  ensureColumns(db, 'leads', {
    title: 'TEXT', company_id: 'INTEGER', company_title: 'TEXT',
    is_converted: 'INTEGER', is_return_customer: 'INTEGER',
    status_changed_at: 'DATETIME', closed_at: 'DATETIME',
    source_id: 'TEXT', source_name: 'TEXT', region_name: 'TEXT', city_name: 'TEXT',
    product_field: 'TEXT', updated_at: 'DATETIME',
    quality_source: 'TEXT', segments_multiple: 'INTEGER DEFAULT 0'
  });

  ensureColumns(db, 'deals', {
    title: 'TEXT', company_id: 'INTEGER', currency: 'TEXT', closed: 'INTEGER',
    source_id: 'TEXT', source_name: 'TEXT', region_name: 'TEXT', city_name: 'TEXT',
    segments: 'TEXT', planned_close_date: 'DATETIME', updated_at: 'DATETIME',
    tm_manager_id: 'INTEGER', payment_confirmed: 'INTEGER DEFAULT 0'
  });

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_calls_updated ON calls(updated_at);
    CREATE INDEX IF NOT EXISTS idx_leads_status ON leads(status_id);
    CREATE INDEX IF NOT EXISTS idx_deals_tm_manager ON deals(tm_manager_id);
  `);

  ensureUnique(db, 'ux_daily_stats_slice', 'daily_stats',
    ['date', 'manager_id', 'base_id', 'product_id', 'work_type'],
    () => { db.exec('DELETE FROM daily_stats'); }); // производные данные, пересчитаются

  ensureUnique(db, 'ux_calls_bitrix', 'calls', ['bitrix_call_id'], () => {
    db.exec(`DELETE FROM calls WHERE id NOT IN (SELECT MAX(id) FROM calls GROUP BY bitrix_call_id)`);
  });

  ensureUnique(db, 'ux_leads_bitrix', 'leads', ['bitrix_lead_id'], () => {
    db.exec(`DELETE FROM leads WHERE id NOT IN (SELECT MAX(id) FROM leads GROUP BY bitrix_lead_id)`);
  });

  ensureUnique(db, 'ux_deals_bitrix', 'deals', ['bitrix_deal_id'], () => {
    const removed = db.prepare(
      `DELETE FROM deals WHERE id NOT IN (SELECT MAX(id) FROM deals GROUP BY bitrix_deal_id)`
    ).run().changes;
    if (removed > 0) {
      db.exec(`
        UPDATE deals SET products_list = NULL
        WHERE products_list IS NOT NULL AND products_list != ''
          AND bitrix_deal_id NOT IN (SELECT bitrix_deal_id FROM deal_products)
      `);
    }
  });

  ensureUnique(db, 'ux_plans_manager_month', 'plans', ['manager_id', 'month']);
  ensureUnique(db, 'ux_conversion_rules_base', 'conversion_rules', ['base_id']);
  ensureUnique(db, 'ux_bases_name', 'bases', ['name']);
  ensureUnique(db, 'ux_products_name', 'products', ['name']);
  ensureUnique(db, 'ux_segments_name', 'segments', ['name']);
  ensureUnique(db, 'ux_refusal_reasons_name', 'refusal_reasons', ['name']);

  const userCols = new Set(tableInfo(db, 'users').map(c => c.name));
  if (userCols.has('qualification') && userCols.has('qualification_set_by')) {
    if (process.env.KEEP_LEGACY_QUALIFICATION === '1') {
      const n = db.prepare(`
        UPDATE users SET qualification_set_by = 0, qualification_set_at = CURRENT_TIMESTAMP
        WHERE qualification IS NOT NULL AND qualification_set_by IS NULL
      `).run().changes;
      if (n) console.log(`ℹ️ Квалификация подтверждена как есть у ${n} сотрудников (KEEP_LEGACY_QUALIFICATION=1)`);
    } else {
      const n = db.prepare(`
        UPDATE users SET qualification = NULL
        WHERE qualification IS NOT NULL AND qualification_set_by IS NULL
      `).run().changes;
      if (n) console.warn(`⚠️ Квалификация сброшена у ${n} сотрудников: значение проставлялось по умолчанию. Задайте её в «Сотрудниках» — до этого расчёт разговоров помечается неполным.`);
    }
  }
}