import type Database from 'better-sqlite3';

function ensureColumns(db: Database.Database, table: string, expected: Record<string, string>): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  if (!cols.length) return;
  const have = new Set(cols.map(c => c.name));
  for (const [name, type] of Object.entries(expected)) {
    if (have.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
    console.log(`🔧 ${table}: добавлена колонка ${name}`);
  }
}

export function applyLinksSchema(db: Database.Database): void {
  ensureColumns(db, 'leads', {
    base_source: 'TEXT',        
    base_ambiguous: 'INTEGER DEFAULT 0',
    product_source: 'TEXT',        
    actual_product_id: 'INTEGER',   
    manager_name: 'TEXT',         
    products_synced_at: 'DATETIME',
    product_fields_json: 'TEXT'
  });

  ensureColumns(db, 'deals', {
    base_id: 'INTEGER',
    base_source: 'TEXT',          
    base_ambiguous: 'INTEGER DEFAULT 0',
    product_id: 'INTEGER',
    actual_product_id: 'INTEGER',
    product_source: 'TEXT',
    manager_name: 'TEXT',
    inn_source: 'TEXT',          
    inn_confidence: 'REAL',
    inn_ambiguous: 'INTEGER DEFAULT 0'
  });

  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_product_fields (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bitrix_lead_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      title TEXT,
      value TEXT,
      product_id INTEGER,
      synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(bitrix_lead_id, code)
    );

    CREATE TABLE IF NOT EXISTS inn_suggestions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id INTEGER NOT NULL,
      entity_title TEXT,
      suggested_inn TEXT NOT NULL,
      company_name TEXT,
      confidence REAL NOT NULL DEFAULT 0.5,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      decided_at DATETIME,
      decided_by INTEGER,
      UNIQUE(entity_type, entity_id, suggested_inn)
    );

    CREATE INDEX IF NOT EXISTS idx_leads_base_source ON leads(base_source);
    CREATE INDEX IF NOT EXISTS idx_leads_product ON leads(product_id);
    CREATE INDEX IF NOT EXISTS idx_deals_base ON deals(base_id);
    CREATE INDEX IF NOT EXISTS idx_deals_product ON deals(product_id);
    CREATE INDEX IF NOT EXISTS idx_deals_actual_product ON deals(actual_product_id);
    CREATE INDEX IF NOT EXISTS idx_lpf_lead ON lead_product_fields(bitrix_lead_id);
    CREATE INDEX IF NOT EXISTS idx_inn_sug_status ON inn_suggestions(status, entity_type);
  `);
}