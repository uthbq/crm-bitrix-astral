import type { Express } from 'express';
import db from './database';
import { apiGet } from './api-client.js';
import { logSync, setSyncState } from './sync-log.js';

const toArr = (v: any): any[] => {
  if (Array.isArray(v)) return v;
  if (v && typeof v === 'object') {
    return Object.entries(v).map(([id, x]: [string, any]) =>
      typeof x === 'object' && x !== null ? { id, ...x } : { id, name: String(x) });
  }
  return [];
};

export async function syncDictionaries(): Promise<number> {
  const t0 = Date.now();
  try {
    const data = await apiGet('/dictionaries');
    const categories = toArr(data.categories);
    const stages = toArr(data.dealStages);
    const statuses = toArr(data.leadStatuses);
    const sources = toArr(data.sources);
    let n = 0;
    db.transaction(() => {
      const cat = db.prepare(`INSERT INTO b24_categories (id, name, sort) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort = excluded.sort, synced_at = CURRENT_TIMESTAMP`);
      for (const c of categories) { if (c.id == null) continue; cat.run(Number(c.id), c.name ?? null, c.sort ?? null); n++; }

      const st = db.prepare(`INSERT INTO b24_deal_stages (id, name, category_id, semantic, sort) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, category_id = excluded.category_id,
        semantic = excluded.semantic, sort = excluded.sort, synced_at = CURRENT_TIMESTAMP`);
      for (const s of stages) { if (!s.id) continue; st.run(String(s.id), s.name ?? null, s.categoryId ?? null, s.semantic ?? null, s.sort ?? null); n++; }

      const ls = db.prepare(`INSERT INTO b24_lead_statuses (id, name, semantic, sort) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, semantic = excluded.semantic,
        sort = excluded.sort, synced_at = CURRENT_TIMESTAMP`);
      for (const s of statuses) { if (!s.id) continue; ls.run(String(s.id), s.name ?? null, s.semantic ?? null, s.sort ?? null); n++; }

      const src = db.prepare(`INSERT INTO b24_sources (id, name) VALUES (?, ?)
        ON CONFLICT(id) DO UPDATE SET name = excluded.name, synced_at = CURRENT_TIMESTAMP`);
      for (const s of sources) { if (s.id == null) continue; src.run(String(s.id), s.name ?? null); n++; }
    })();
    logSync('dictionaries', 'success', n, Date.now() - t0,
      `воронок: ${categories.length}, стадий: ${stages.length}, статусов: ${statuses.length}, источников: ${sources.length}`);
    setSyncState('dictionaries', true);
    console.log(`📚 Справочники Б24: ${n} записей`);
    return n;
  } catch (e: any) {
    logSync('dictionaries', 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Справочники:', e.message);
    return 0;
  }
}

export async function syncFields(): Promise<number> {
  const t0 = Date.now();
  try {
    let n = 0;
    const stmt = db.prepare(`
      INSERT INTO b24_fields (entity, code, title, type, multiple, custom, values_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(entity, code) DO UPDATE SET
        title = excluded.title, type = excluded.type, multiple = excluded.multiple,
        custom = excluded.custom, values_json = excluded.values_json, synced_at = CURRENT_TIMESTAMP
    `);
    for (const entity of ['lead', 'deal', 'company']) {
      const data = await apiGet('/fields', { entity });
      const fields = toArr(data.fields);
      db.transaction(() => {
        for (const f of fields) {
          if (!f.code) continue;
          stmt.run(entity, String(f.code), f.title ?? null, f.type ?? null,
            f.multiple ? 1 : 0, f.custom ? 1 : 0, f.values ? JSON.stringify(f.values) : null);
          n++;
        }
      })();
    }
    logSync('fields', 'success', n, Date.now() - t0, 'lead + deal + company');
    setSyncState('fields', true);
    console.log(`📚 Описания полей: ${n}`);
    return n;
  } catch (e: any) {
    logSync('fields', 'error', 0, Date.now() - t0, e.message);
    console.error('❌ Поля:', e.message);
    return 0;
  }
}

export function registerDictionaryRoutes(app: Express): void {
  app.get('/api/b24/dictionaries', (_req: any, res: any) => {
    res.json({
      categories: db.prepare('SELECT * FROM b24_categories ORDER BY sort, id').all(),
      dealStages: db.prepare('SELECT * FROM b24_deal_stages ORDER BY category_id, sort').all(),
      leadStatuses: db.prepare('SELECT * FROM b24_lead_statuses ORDER BY sort, id').all(),
      sources: db.prepare('SELECT * FROM b24_sources ORDER BY name').all()
    });
  });

  app.get('/api/b24/fields', (req: any, res: any) => {
    const entity = ['lead', 'deal', 'company'].includes(req.query.entity) ? req.query.entity : 'deal';
    const rows = db.prepare('SELECT entity, code, title, type, multiple, custom, values_json FROM b24_fields WHERE entity = ? ORDER BY custom DESC, title')
      .all(entity) as any[];
    res.json(rows.map(r => ({ ...r, values: r.values_json ? JSON.parse(r.values_json) : null })));
  });

  app.get('/api/sync-dictionaries', async (_req: any, res: any) => {
    const d = await syncDictionaries();
    const f = await syncFields();
    res.json({ message: 'Справочники и описания полей обновлены', dictionaries: d, fields: f });
  });
}