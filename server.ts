import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import express from 'express';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import cors from 'cors';
import db from './database';
import { registerSyncRoutes, runBackgroundSync, calculateDailyStats } from './sync';
import { registerAnalyticsRoutes } from './analytics';
import { registerReportRoutes } from './reports';
import { registerDictionaryRoutes } from './dictionaries';
import { registerMappingRoutes, mappingStatus, mappedCodes, importStatusSql, logAudit } from './mappings';
import { getSyncStates } from './sync-log';
import { THRESHOLDS } from './config';
import {
  authenticateToken, requireRole, protectApi,
  assertManagerParam, scopeAllowsManager, SECRET_KEY
} from './auth';

const app = express();
app.use(cors());
app.use(express.json());


const distCandidates = [
  process.env.FRONTEND_DIST,
  path.resolve(process.cwd(), 'frontend', 'dist'),
  path.resolve(process.cwd(), 'dist')
].filter(Boolean) as string[];
const FRONTEND_DIST = distCandidates.find(dir => fs.existsSync(path.join(dir, 'index.html'))) || null;

if (FRONTEND_DIST) {
  app.use(express.static(FRONTEND_DIST, { maxAge: '1d' }));
}

protectApi(app);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const SYNC_INTERVAL_MIN = Number(process.env.SYNC_INTERVAL_MIN) || 15;

const trimOrNull = (v: any): string | null => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
};

const qualificationKnown = (u: any): boolean =>
  !!u?.qualification && u?.qualification_set_by !== null && u?.qualification_set_by !== undefined;

const thresholdFor = (u: any): number =>
  qualificationKnown(u) && u.qualification === 'ведущий' ? THRESHOLDS.leading : THRESHOLDS.ordinary;

const CODE_RE = /^[A-Za-z0-9_:.\-]+$/;

function returnStatusSql(column = 'l.status_id'): string {
  const codes = [...mappedCodes('lead_return', 'lead')].filter(c => CODE_RE.test(c));
  if (codes.length) return `${column} IN (${codes.map(c => `'${c}'`).join(',')})`;
  return `(l.is_return_customer = 1 OR LOWER(COALESCE(${column}, '')) LIKE '%return%')`;
}

function recalcCrossForBase(baseId: number): void {
  const main = db.prepare(`
    SELECT p.name, p.bitrix_id
    FROM bases b LEFT JOIN products p ON b.main_product_id = p.id
    WHERE b.id = ?
  `).get(baseId) as any;
  const mainName = main?.name ?? null;
  const mainBitrixId = main?.bitrix_id ?? null;
  db.transaction(() => {
    db.prepare(`
      UPDATE deal_products SET is_cross_sale = CASE
        WHEN ? IS NULL THEN 0
        WHEN ? IS NOT NULL AND bitrix_product_id = ? THEN 0
        WHEN norm_name(product_name) = norm_name(?) THEN 0
        ELSE 1
      END
      WHERE bitrix_deal_id IN (
        SELECT d.bitrix_deal_id FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        WHERE COALESCE(d.base_id, l.base_id) = ?
      )
    `).run(mainName, mainBitrixId, mainBitrixId, mainName, baseId);
    db.prepare(`
      UPDATE deals SET is_cross_sale = COALESCE((
        SELECT MAX(dp.is_cross_sale) FROM deal_products dp
        WHERE dp.bitrix_deal_id = deals.bitrix_deal_id
      ), 0)
      WHERE bitrix_deal_id IN (
        SELECT d.bitrix_deal_id FROM deals d
        LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
        WHERE COALESCE(d.base_id, l.base_id) = ?
      )
    `).run(baseId);
  })();
}

app.post('/api/auth/login', async (req: any, res: any): Promise<any> => {
  const { login, password } = req.body;
  if (!login || !password) return res.status(400).json({ error: 'Введите логин и пароль' });
  const user = db.prepare('SELECT * FROM users WHERE login = ?').get(login) as any;
  if (!user) return res.status(401).json({ error: 'Пользователь не найден' });
  const valid = await bcrypt.compare(password, user.password_hash);
  if (!valid) return res.status(401).json({ error: 'Неверный пароль' });
  const token = jwt.sign(
    { id: user.id, login: user.login, role: user.role, bitrix_id: user.bitrix_id },
    SECRET_KEY,
    { expiresIn: '24h' }
  );
  res.json({
    message: 'Успешный вход',
    token,
    login: user.login,
    role: user.role,
    bitrix_id: user.bitrix_id,
    qualification: qualificationKnown(user) ? user.qualification : null,
    qualification_missing: !qualificationKnown(user)
  });
});

app.get('/api/auth/me', (req: any, res: any) => {
  try {
    const user = db.prepare(`
      SELECT u.id, u.login, u.role, u.bitrix_id, u.department_id,
        u.qualification, u.qualification_set_by, d.name as department_name
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.id = ?
    `).get(req.user.id) as any;
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json({
      id: user.id,
      login: user.login,
      role: user.role,
      bitrix_id: user.bitrix_id,
      department_id: user.department_id,
      department_name: user.department_name || null,
      qualification: qualificationKnown(user) ? user.qualification : null,
      threshold: thresholdFor(user),
      qualification_missing: !qualificationKnown(user)
    });
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки профиля' });
  }
});

app.get('/api/users', (req: any, res: any) => {
  try {
    const includeDirectors = req.query.includeDirectors === 'true' && req.scope?.role === 'DIRECTOR';
    const rolesSql = includeDirectors
      ? "('MANAGER', 'HEAD_OF_DEPT', 'DIRECTOR')"
      : "('MANAGER', 'HEAD_OF_DEPT')";
    const rows = db.prepare(`
      SELECT u.id, u.bitrix_id, u.login, u.role, u.department_id,
        u.qualification, u.qualification_set_by, u.team, u.head_id,
        d.name as department_name
      FROM users u
      LEFT JOIN departments d ON u.department_id = d.id
      WHERE u.role IN ${rolesSql}
      ORDER BY u.login ASC
    `).all() as any[];
    res.json(rows.map(u => ({
      ...u,
      qualification_confirmed: qualificationKnown(u) ? 1 : 0,
      threshold: thresholdFor(u)
    })));
  } catch {
    res.status(500).json({ error: 'Ошибка получения пользователей' });
  }
});

app.post('/api/users', async (req: any, res: any): Promise<any> => {
  const creatorRole = req.scope.role;
  const { bitrix_id, login, password, role, department_id, qualification, team, head_id } = req.body;
  if (creatorRole === 'MANAGER') return res.status(403).json({ error: 'Нет прав на создание сотрудников' });
  if (creatorRole === 'HEAD_OF_DEPT' && role !== 'MANAGER') {
    return res.status(403).json({ error: 'Руководитель отдела может создавать только менеджеров' });
  }
  if (!login || !password) return res.status(400).json({ error: 'Логин и пароль обязательны' });
  if (qualification && !['обычный', 'ведущий'].includes(qualification)) {
    return res.status(400).json({ error: 'Квалификация: обычный или ведущий' });
  }
  try {
    const hash = await bcrypt.hash(password, 10);
    const qualProvided = !!qualification;
    const info = db.prepare(`
      INSERT INTO users (bitrix_id, login, password_hash, role, department_id, qualification,
                         qualification_set_by, qualification_set_at, team, head_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      bitrix_id || null, login, hash, role || 'MANAGER', department_id || null,
      qualification || null,
      qualProvided ? req.user.id : null,
      qualProvided ? new Date().toISOString() : null,
      trimOrNull(team), head_id || null
    );
    logAudit(req.user.id, 'create', 'users', info.lastInsertRowid, null,
      { login, role: role || 'MANAGER', bitrix_id, qualification: qualification || null });
    res.json({ message: `Пользователь ${login} успешно создан` });
  } catch (err: any) {
    res.status(400).json({ error: 'Ошибка сохранения: ' + err.message });
  }
});

app.put('/api/users/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), async (req: any, res: any): Promise<any> => {
  const id = Number(req.params.id);
  const { role, qualification, department_id, password, team, head_id } = req.body;
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(id) as any;
  if (!user) return res.status(404).json({ error: 'Сотрудник не найден' });
  if (role && role !== user.role && req.scope.role !== 'DIRECTOR') {
    return res.status(403).json({ error: 'Менять роль может только директор' });
  }
  if (qualification !== undefined && qualification !== null && qualification !== '' && !['обычный', 'ведущий'].includes(qualification)) {
    return res.status(400).json({ error: 'Квалификация: обычный или ведущий' });
  }
  try {
    const qualProvided = qualification !== undefined;
    const newQual = qualProvided ? (qualification || null) : user.qualification;
    const wasKnown = qualificationKnown(user);
    const nowKnown = !!newQual;
    db.prepare(`
      UPDATE users SET
        role = ?,
        qualification = ?,
        department_id = ?,
        team = ?,
        head_id = ?,
        qualification_set_by = CASE WHEN ? THEN ? ELSE qualification_set_by END,
        qualification_set_at = CASE WHEN ? THEN ? ELSE qualification_set_at END
      WHERE id = ?
    `).run(
      role || user.role,
      newQual,
      department_id === undefined ? user.department_id : (department_id || null),
      team === undefined ? user.team : trimOrNull(team),
      head_id === undefined ? user.head_id : (head_id || null),
      qualProvided ? 1 : 0, newQual ? req.user.id : null,
      qualProvided ? 1 : 0, newQual ? new Date().toISOString() : null,
      id
    );
    if (password) {
      const hash = await bcrypt.hash(password, 10);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, id);
    }
    logAudit(req.user.id, 'update', 'users', id,
      { role: user.role, qualification: user.qualification, department_id: user.department_id },
      { role: role || user.role, qualification: newQual, department_id: department_id === undefined ? user.department_id : department_id });

    if (qualProvided && (newQual !== user.qualification || wasKnown !== nowKnown)) {
      calculateDailyStats();
    }
    res.json({ message: 'Данные сотрудника обновлены' });
  } catch {
    res.status(500).json({ error: 'Ошибка обновления сотрудника' });
  }
});

app.get('/api/users/:bitrix_id/info', (req: any, res: any) => {
  if (!scopeAllowsManager(req, req.params.bitrix_id)) {
    return res.status(403).json({ error: 'Чужие данные недоступны' });
  }
  try {
    const user = db.prepare('SELECT login, qualification, qualification_set_by FROM users WHERE bitrix_id = ?')
      .get(req.params.bitrix_id) as any;
    const known = qualificationKnown(user);
    res.json({
      login: user?.login || null,
      qualification: known ? user.qualification : null,
      applied_qualification: known ? user.qualification : 'обычный',
      threshold: thresholdFor(user),
      qualification_missing: !known
    });
  } catch {
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/departments', (req: any, res: any) => {
  try {
    res.json(db.prepare(`
      SELECT d.id, d.name, COUNT(u.id) as members_count
      FROM departments d
      LEFT JOIN users u ON u.department_id = d.id
      GROUP BY d.id ORDER BY d.id ASC
    `).all());
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки отделов' });
  }
});

app.post('/api/departments', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Название отдела обязательно' });
  try {
    const info = db.prepare('INSERT INTO departments (name) VALUES (?)').run(name);
    logAudit(req.user.id, 'create', 'departments', info.lastInsertRowid, null, { name });
    res.json({ id: info.lastInsertRowid, name, message: 'Отдел создан' });
  } catch {
    res.status(500).json({ error: 'Ошибка создания отдела' });
  }
});

app.delete('/api/departments/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM departments WHERE id = ?').get(req.params.id);
  try {
    db.transaction(() => {
      db.prepare('UPDATE users SET department_id = NULL WHERE department_id = ?').run(req.params.id);
      db.prepare('DELETE FROM departments WHERE id = ?').run(req.params.id);
    })();
    logAudit(req.user.id, 'delete', 'departments', req.params.id, before, null);
    res.json({ message: 'Отдел удален' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления отдела' });
  }
});

app.put('/api/departments/:id/members', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const deptId = Number(req.params.id);
  const { userIds } = req.body;
  if (!Array.isArray(userIds)) return res.status(400).json({ error: 'Ожидается массив userIds' });
  const before = db.prepare('SELECT id FROM users WHERE department_id = ?').all(deptId) as any[];
  try {
    db.transaction(() => {
      db.prepare('UPDATE users SET department_id = NULL WHERE department_id = ?').run(deptId);
      const upd = db.prepare('UPDATE users SET department_id = ? WHERE id = ?');
      for (const uid of userIds) upd.run(deptId, uid);
    })();
    logAudit(req.user.id, 'update', 'department_members', deptId,
      before.map(b => b.id), userIds);
    res.json({ message: 'Состав отдела успешно обновлен' });
  } catch {
    res.status(500).json({ error: 'Ошибка обновления состава отдела' });
  }
});

app.get('/api/products', (req: any, res: any) => {
  try {
    res.json(db.prepare(`
      SELECT p.id, p.name, p.bitrix_id, p.product_group,
        COALESCE(bc.cnt, 0) as bases_count
      FROM products p
      LEFT JOIN (
        SELECT main_product_id, COUNT(*) as cnt
        FROM bases
        WHERE main_product_id IS NOT NULL
        GROUP BY main_product_id
      ) bc ON bc.main_product_id = p.id
      ORDER BY p.name ASC
    `).all());
  } catch {
    res.status(500).json({ error: 'Ошибка получения списка продуктов' });
  }
});

app.post('/api/products', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Имя продукта обязательно' });
  try {
    const info = db.prepare(`
      INSERT INTO products (name, bitrix_id, product_group) VALUES (?, ?, ?)
    `).run(name, req.body.bitrix_id || null, trimOrNull(req.body.product_group));
    logAudit(req.user.id, 'create', 'products', info.lastInsertRowid, null, req.body);
    res.json({ id: info.lastInsertRowid, name, message: 'Продукт успешно добавлен' });
  } catch (e: any) {
    res.status(500).json({ error: e.message.includes('UNIQUE') ? 'Такой продукт уже существует' : 'Ошибка создания' });
  }
});

app.put('/api/products/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const id = Number(req.params.id);
  const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
  if (!product) return res.status(404).json({ error: 'Продукт не найден' });
  const name = trimOrNull(req.body.name) || product.name;
  try {
    db.prepare(`
      UPDATE products SET name = ?, bitrix_id = ?, product_group = ? WHERE id = ?
    `).run(
      name,
      req.body.bitrix_id === undefined ? product.bitrix_id : (req.body.bitrix_id || null),
      req.body.product_group === undefined ? product.product_group : trimOrNull(req.body.product_group),
      id
    );
    const affected = db.prepare('SELECT id FROM bases WHERE main_product_id = ?').all(id) as any[];
    for (const b of affected) recalcCrossForBase(b.id);
    logAudit(req.user.id, 'update', 'products', id, product, { ...product, name });
    res.json({ message: 'Продукт обновлен', recalculated_bases: affected.length });
  } catch (e: any) {
    res.status(500).json({ error: e.message.includes('UNIQUE') ? 'Такое название уже занято' : 'Ошибка обновления' });
  }
});

app.delete('/api/products/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const id = Number(req.params.id);
  const before = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  try {
    const affected = db.prepare('SELECT id FROM bases WHERE main_product_id = ?').all(id) as any[];
    db.transaction(() => {
      db.prepare('UPDATE bases SET main_product_id = NULL WHERE main_product_id = ?').run(id);
      db.prepare('DELETE FROM products WHERE id = ?').run(id);
    })();
    for (const b of affected) recalcCrossForBase(b.id);
    logAudit(req.user.id, 'delete', 'products', id, before, null);
    res.json({ message: 'Продукт удален', affected_bases: affected.length });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

app.get('/api/products/:id/deals', (req: any, res: any) => {
  const id = Number(req.params.id);
  try {
    const product = db.prepare('SELECT * FROM products WHERE id = ?').get(id) as any;
    if (!product) return res.status(404).json({ error: 'Продукт не найден' });
    const sc = req.scope;
    let scopeSql = '';
    const scopeParams: any[] = [];
    if (sc.kind !== 'all') {
      const ids = sc.managerIds ?? [];
      if (ids.length === 0) return res.json([]);
      scopeSql = ` AND d.manager_id IN (${ids.map(() => '?').join(',')})`;
      scopeParams.push(...ids);
    }
    res.json(db.prepare(`
      SELECT d.bitrix_deal_id, d.company_title, d.inn, d.okved, d.amount,
        d.stage_name, d.category_name, d.created_at, d.is_cross_sale,
        dp.product_name, dp.quantity, dp.price, dp.sum as row_sum, dp.is_cross_sale as row_cross,
        b.name as base_name,
        COALESCE(u.login, 'ID ' || d.manager_id) as manager_name
      FROM deal_products dp
      JOIN deals d ON d.bitrix_deal_id = dp.bitrix_deal_id
      LEFT JOIN leads l ON d.lead_id = l.bitrix_lead_id
      LEFT JOIN bases b ON b.id = COALESCE(d.base_id, l.base_id)
      LEFT JOIN users u ON d.manager_id = u.bitrix_id
      WHERE ((? IS NOT NULL AND dp.bitrix_product_id = ?)
        OR norm_name(dp.product_name) = norm_name(?))${scopeSql}
      ORDER BY d.created_at DESC LIMIT 200
    `).all(product.bitrix_id, product.bitrix_id, product.name, ...scopeParams));
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки продаж продукта' });
  }
});

app.get('/api/bases', (req: any, res: any) => {
  try {
    res.json(db.prepare(`
      SELECT b.id, b.name, b.main_product_id, p.name as main_product_name
      FROM bases b
      LEFT JOIN products p ON b.main_product_id = p.id
      ORDER BY b.name ASC
    `).all());
  } catch {
    res.status(500).json({ error: 'Ошибка получения списка баз' });
  }
});

app.post('/api/bases', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Имя базы обязательно' });
  try {
    const info = db.prepare('INSERT INTO bases (name, main_product_id) VALUES (?, ?)')
      .run(name, req.body.main_product_id || null);
    if (req.body.main_product_id) recalcCrossForBase(Number(info.lastInsertRowid));
    logAudit(req.user.id, 'create', 'bases', info.lastInsertRowid, null, req.body);
    res.json({ id: info.lastInsertRowid, name, message: 'База успешно добавлена' });
  } catch (e: any) {
    res.status(500).json({ error: e.message.includes('UNIQUE') ? 'Такая база уже существует' : 'Ошибка создания' });
  }
});

app.put('/api/bases/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const id = Number(req.params.id);
  const base = db.prepare('SELECT * FROM bases WHERE id = ?').get(id) as any;
  if (!base) return res.status(404).json({ error: 'База не найдена' });
  const name = trimOrNull(req.body.name) || base.name;
  const mainProductId = req.body.main_product_id === undefined
    ? base.main_product_id
    : (req.body.main_product_id || null);
  try {
    db.prepare('UPDATE bases SET name = ?, main_product_id = ? WHERE id = ?')
      .run(name, mainProductId, id);
    if (mainProductId !== base.main_product_id) recalcCrossForBase(id);
    logAudit(req.user.id, 'update', 'bases', id, base, { name, main_product_id: mainProductId });
    res.json({ message: 'База обновлена. Кросс-продажи пересчитаны по товарам.' });
  } catch (e: any) {
    res.status(500).json({ error: e.message.includes('UNIQUE') ? 'Такое название уже занято' : 'Ошибка обновления' });
  }
});

app.delete('/api/bases/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM bases WHERE id = ?').get(req.params.id);
  try {
    db.prepare('DELETE FROM bases WHERE id = ?').run(req.params.id);
    logAudit(req.user.id, 'delete', 'bases', req.params.id, before, null);
    res.json({ message: 'База удалена' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

app.get('/api/segments', (req: any, res: any) => {
  try {
    res.json(db.prepare('SELECT * FROM segments ORDER BY name ASC').all());
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки сегментов' });
  }
});

app.post('/api/segments', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Название сегмента обязательно' });
  try {
    db.prepare(`
      INSERT INTO segments (name, entity) VALUES (?, ?)
      ON CONFLICT(name) DO UPDATE SET entity = excluded.entity
    `).run(name, trimOrNull(req.body.entity) || 'lead');
    logAudit(req.user.id, 'upsert', 'segments', name, null, req.body);
    res.json({ message: 'Сегмент сохранен' });
  } catch {
    res.status(500).json({ error: 'Ошибка сохранения сегмента' });
  }
});

app.delete('/api/segments/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM segments WHERE id = ?').get(req.params.id);
  try {
    db.prepare('DELETE FROM segments WHERE id = ?').run(req.params.id);
    logAudit(req.user.id, 'delete', 'segments', req.params.id, before, null);
    res.json({ message: 'Сегмент удален' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

app.get('/api/refusal-reasons', (req: any, res: any) => {
  try {
    res.json(db.prepare('SELECT * FROM refusal_reasons ORDER BY name ASC').all());
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки причин отказов' });
  }
});

app.post('/api/refusal-reasons', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Название обязательно' });
  try {
    const info = db.prepare('INSERT INTO refusal_reasons (name) VALUES (?)').run(name);
    logAudit(req.user.id, 'create', 'refusal_reasons', info.lastInsertRowid, null, { name });
    res.json({ message: 'Причина успешно добавлена' });
  } catch (e: any) {
    res.status(e.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 400 : 500)
      .json({ error: e.code === 'SQLITE_CONSTRAINT_UNIQUE' ? 'Такая причина уже существует' : 'Ошибка сохранения' });
  }
});

app.put('/api/refusal-reasons/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const name = trimOrNull(req.body.name);
  if (!name) return res.status(400).json({ error: 'Название обязательно' });
  const before = db.prepare('SELECT * FROM refusal_reasons WHERE id = ?').get(req.params.id);
  try {
    db.prepare('UPDATE refusal_reasons SET name = ? WHERE id = ?').run(name, req.params.id);
    logAudit(req.user.id, 'update', 'refusal_reasons', req.params.id, before, { name });
    res.json({ message: 'Причина обновлена' });
  } catch {
    res.status(500).json({ error: 'Ошибка обновления' });
  }
});

app.delete('/api/refusal-reasons/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM refusal_reasons WHERE id = ?').get(req.params.id);
  try {
    db.transaction(() => {
      db.prepare('UPDATE leads SET refusal_reason_id = NULL WHERE refusal_reason_id = ?').run(req.params.id);
      db.prepare('DELETE FROM refusal_reasons WHERE id = ?').run(req.params.id);
    })();
    logAudit(req.user.id, 'delete', 'refusal_reasons', req.params.id, before, null);
    res.json({ message: 'Причина удалена' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

const NUMERATORS = ['quality_leads', 'paid_deals', 'transfers'];
const DENOMINATORS = ['unique_leads', 'quality_leads', 'total_calls', 'valid_conversations'];
const CALC_TYPES = ['уникальные лиды', 'события', 'сделки'];

app.get('/api/conversions', (req: any, res: any) => {
  try {
    res.json(db.prepare(`
      SELECT c.*, b.name as base_name
      FROM conversion_rules c
      JOIN bases b ON c.base_id = b.id
      ORDER BY b.name ASC
    `).all());
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки правил конверсии' });
  }
});

app.post('/api/conversions', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  try {
    const { base_id, numerator, denominator, calc_type, product_type, cycle_type } = req.body;
    if (!base_id || !numerator || !denominator) {
      return res.status(400).json({ error: 'Заполните базу, числитель и знаменатель' });
    }
    if (!NUMERATORS.includes(numerator) || !DENOMINATORS.includes(denominator)) {
      return res.status(400).json({ error: 'Недопустимая метрика в формуле' });
    }
    if (numerator === 'paid_deals' && ['total_calls', 'valid_conversations'].includes(denominator)) {
      return res.status(400).json({ error: 'Ошибка логики: нельзя делить оплаты на звонки без правила связи.' });
    }
    if (calc_type && !CALC_TYPES.includes(calc_type)) {
      return res.status(400).json({ error: 'Недопустимый способ подсчёта' });
    }
    let excluded: string[] = [];
    try { excluded = JSON.parse(req.body.excluded_statuses || '[]'); } catch { excluded = []; }
    if (!Array.isArray(excluded)) excluded = [];
    if (!excluded.includes('IMPORT')) excluded.push('IMPORT');

    const before = db.prepare('SELECT * FROM conversion_rules WHERE base_id = ?').get(base_id);
    db.prepare(`
      INSERT INTO conversion_rules
        (base_id, numerator, denominator, calc_type, product_type, cycle_type, excluded_statuses, version)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
      ON CONFLICT(base_id) DO UPDATE SET
        numerator = excluded.numerator,
        denominator = excluded.denominator,
        calc_type = excluded.calc_type,
        product_type = excluded.product_type,
        cycle_type = excluded.cycle_type,
        excluded_statuses = excluded.excluded_statuses,
        version = conversion_rules.version + 1
    `).run(
      base_id, numerator, denominator,
      calc_type || 'уникальные лиды',
      product_type || 'all',
      cycle_type || 'all',
      JSON.stringify(excluded)
    );
    const after = db.prepare('SELECT * FROM conversion_rules WHERE base_id = ?').get(base_id);
    logAudit(req.user.id, before ? 'update' : 'create', 'conversion_rules', base_id, before, after);
    res.json({ message: 'Правило успешно сохранено' });
  } catch {
    res.status(500).json({ error: 'Ошибка сохранения' });
  }
});

app.delete('/api/conversions/:id', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM conversion_rules WHERE id = ?').get(req.params.id);
  try {
    db.prepare('DELETE FROM conversion_rules WHERE id = ?').run(req.params.id);
    logAudit(req.user.id, 'delete', 'conversion_rules', req.params.id, before, null);
    res.json({ message: 'Правило удалено' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления правила' });
  }
});

app.get('/api/plans', (req: any, res: any) => {
  const { manager_id, month } = req.query;
  if (!manager_id || !month) return res.status(400).json({ error: 'Нужны manager_id и month' });
  if (!scopeAllowsManager(req, manager_id)) {
    return res.status(403).json({ error: 'Чужой план недоступен' });
  }
  try {
    const plan = db.prepare('SELECT * FROM plans WHERE manager_id = ? AND month = ?').get(manager_id, month) as any;
    res.json(plan ? {
      ...plan,
      weekly_calls_norm: plan.weekly_calls_norm ?? 0,
      weekly_leads_norm: plan.weekly_leads_norm ?? 0
    } : {
      manager_id, month, working_days: 21, calls_norm: 0, leads_norm: 0,
      weekly_calls_norm: 0, weekly_leads_norm: 0
    });
  } catch {
    res.status(500).json({ error: 'Ошибка получения плана' });
  }
});

app.post('/api/plans', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const { manager_id, month, working_days, calls_norm, leads_norm, weekly_calls_norm, weekly_leads_norm } = req.body;
  if (!manager_id || !month) return res.status(400).json({ error: 'Обязательные поля: manager_id, month' });
  if (!scopeAllowsManager(req, manager_id)) {
    return res.status(403).json({ error: 'План можно задать только своей команде' });
  }
  const days = Number(working_days) || 21;
  if (days < 1 || days > 31) return res.status(400).json({ error: 'Рабочих дней должно быть от 1 до 31' });
  const before = db.prepare('SELECT * FROM plans WHERE manager_id = ? AND month = ?').get(manager_id, month);
  try {
    db.prepare(`
      INSERT INTO plans (manager_id, month, working_days, calls_norm, leads_norm, weekly_calls_norm, weekly_leads_norm)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(manager_id, month) DO UPDATE SET
        working_days = excluded.working_days,
        calls_norm = excluded.calls_norm,
        leads_norm = excluded.leads_norm,
        weekly_calls_norm = excluded.weekly_calls_norm,
        weekly_leads_norm = excluded.weekly_leads_norm
    `).run(
      manager_id, month, days,
      Math.max(0, Number(calls_norm) || 0),
      Math.max(0, Number(leads_norm) || 0),
      Math.max(0, Number(weekly_calls_norm) || 0),
      Math.max(0, Number(weekly_leads_norm) || 0)
    );
    const after = db.prepare('SELECT * FROM plans WHERE manager_id = ? AND month = ?').get(manager_id, month);
    logAudit(req.user.id, before ? 'update' : 'create', 'plans', `${manager_id}:${month}`, before, after);
    res.json({ message: 'План успешно сохранен' });
  } catch {
    res.status(500).json({ error: 'Ошибка сохранения плана' });
  }
});

app.get('/api/manager/:manager_id/remainder', (req: any, res: any) => {
  if (!assertManagerParam(req, res)) return;
  try {
    const managerId = Number(req.params.manager_id);
    const user = db.prepare('SELECT qualification, qualification_set_by FROM users WHERE bitrix_id = ?')
      .get(managerId) as any;
    const threshold = thresholdFor(user);
    const IMP = importStatusSql('l.status_id');
    const RET = returnStatusSql('l.status_id');

    const stats = db.prepare(`
      WITH mgr_leads AS (
        SELECT l.id, l.bitrix_lead_id, l.status_id, l.status_semantic, l.is_quality,
               l.refusal_reason_id, l.is_return_customer
        FROM leads l
        WHERE l.manager_id = ?
      ),
      lead_calls AS (
        SELECT c.primary_lead_id as lid,
          MAX(CASE WHEN c.direction = 'outgoing' AND c.duration_seconds >= ? THEN 1 ELSE 0 END) as has_talk
        FROM calls c
        JOIN mgr_leads ml ON ml.bitrix_lead_id = c.primary_lead_id
        GROUP BY c.primary_lead_id
      )
      SELECT
        COUNT(l.id) as total,
        SUM(CASE WHEN ${IMP} THEN 1 ELSE 0 END) as import_count,
        SUM(CASE WHEN l.is_quality = 1 THEN 1 ELSE 0 END) as quality_count,
        SUM(CASE WHEN l.refusal_reason_id IS NOT NULL OR l.status_semantic = 'F' THEN 1 ELSE 0 END) as refusal_count,
        SUM(CASE WHEN l.status_semantic = 'P' AND l.is_quality = 0 AND NOT ${IMP} THEN 1 ELSE 0 END) as in_progress_count,
        SUM(CASE WHEN ${RET} THEN 1 ELSE 0 END) as returned_count,
        SUM(CASE WHEN l.status_semantic = 'P' AND NOT ${IMP} AND lc.lid IS NOT NULL AND lc.has_talk = 0 THEN 1 ELSE 0 END) as no_answer_count
      FROM mgr_leads l
      LEFT JOIN lead_calls lc ON lc.lid = l.bitrix_lead_id
    `).get(managerId, threshold);

    res.json({
      ...(stats || {}),
      threshold,
      qualification_missing: !qualificationKnown(user),
      duration_provisional: true
    });
  } catch (e) {
    console.error('Ошибка остатка базы:', e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/manager/:manager_id/work-list', (req: any, res: any) => {
  if (!assertManagerParam(req, res)) return;
  try {
    const managerId = Number(req.params.manager_id);
    const IMP = importStatusSql('l.status_id');
    const RET = returnStatusSql('l.status_id');

    const rawLeads = db.prepare(`
      SELECT l.bitrix_lead_id,
        COALESCE(b.name, 'Без базы') as base_name,
        COALESCE(p.name, 'Не назначен') as product_name,
        l.created_at, l.status_id,
        CASE WHEN ${RET} THEN 1 ELSE 0 END as is_return
      FROM leads l
      LEFT JOIN bases b ON l.base_id = b.id
      LEFT JOIN products p ON b.main_product_id = p.id
      WHERE l.manager_id = ?
        AND l.status_semantic = 'P'
        AND l.is_quality = 0
        AND NOT ${IMP}
      ORDER BY l.created_at DESC
      LIMIT 100
    `).all(managerId) as any[];

    const callStats = new Map<number, { calls_count: number; last_call_at: string | null }>();
    if (rawLeads.length > 0) {
      const ids = rawLeads.map(l => l.bitrix_lead_id);
      const ph = ids.map(() => '?').join(',');
      for (const r of db.prepare(`
        SELECT primary_lead_id as lid, COUNT(*) as calls_count, MAX(started_at) as last_call_at
        FROM calls
        WHERE primary_lead_id IN (${ph})
        GROUP BY primary_lead_id
      `).all(...ids) as any[]) {
        callStats.set(Number(r.lid), { calls_count: r.calls_count || 0, last_call_at: r.last_call_at || null });
      }
    }

    const leads = rawLeads.map(l => {
      const cs = callStats.get(Number(l.bitrix_lead_id));
      return {
        ...l,
        calls_count: cs?.calls_count || 0,
        last_call_at: cs?.last_call_at || null
      };
    });

    res.json({
      returns: leads.filter(l => l.is_return || l.calls_count > 5),
      retries: leads.filter(l => l.calls_count > 0 && l.calls_count <= 5 && !l.is_return),
      new_in_work: leads.filter(l => l.calls_count === 0 && !l.is_return)
    });
  } catch (e) {
    console.error('Ошибка рабочих списков:', e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/sync-status', (req: any, res: any) => {
  try {
    const states = getSyncStates();
    const entities = ['calls', 'leads', 'deals', 'stage_history', 'segments', 'dictionaries', 'fields'];
    const items = entities.map(entity => {
      const last = db.prepare(`
        SELECT ts, status, processed, message FROM sync_log
        WHERE entity = ? ORDER BY id DESC LIMIT 1
      `).get(entity) as any;
      const st = states[entity];
      return {
        entity,
        last_ts: last?.ts ?? null,
        last_status: last?.status ?? 'never',
        processed: last?.processed ?? 0,
        message: last?.message ?? '',
        last_success_ts: st?.last_success_ts ?? null,
        data_incomplete: !st || st.data_complete === 0
      };
    });
    const pending = db.prepare(`
      SELECT COUNT(*) as cnt FROM deals
      WHERE products_list IS NULL AND (amount > 0 OR stage_semantic IN ('S','P'))
    `).get() as any;
    const unknownQual = db.prepare(`
      SELECT COUNT(*) as cnt FROM users
      WHERE role = 'MANAGER' AND qualification_set_by IS NULL
        AND login NOT LIKE 'system_bot_%'
    `).get() as any;
    const mappings = mappingStatus();
    res.json({
      items,
      products_pending: pending?.cnt ?? 0,
      qualification_unknown: unknownQual?.cnt ?? 0,
      mappings,
      incomplete: items.some(i => i.data_incomplete || !i.last_success_ts)
        || (pending?.cnt ?? 0) > 0
        || mappings.gaps.length > 0
    });
  } catch {
    res.status(500).json({ error: 'Ошибка получения состояния синхронизации' });
  }
});

app.get('/api/health', (req: any, res: any) => {
  res.json({ ok: true, frontend: Boolean(FRONTEND_DIST), ts: new Date().toISOString() });
});

app.get('/api/okved', (req: any, res: any) => {
  try {
    res.json(db.prepare('SELECT code, name FROM okved ORDER BY code ASC').all());
  } catch {
    res.status(500).json({ error: 'Ошибка загрузки ОКВЭД' });
  }
});

app.post('/api/okved', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const code = String(req.body.code || '').trim();
  const name = req.body.name ? String(req.body.name).trim() : null;
  if (!code) return res.status(400).json({ error: 'Код ОКВЭД обязателен' });
  try {
    db.prepare(`
      INSERT INTO okved (code, name) VALUES (?, ?)
      ON CONFLICT(code) DO UPDATE SET name = COALESCE(excluded.name, okved.name)
    `).run(code, name);
    logAudit(req.user.id, 'upsert', 'okved', code, null, { code, name });
    res.json({ message: 'ОКВЭД сохранён' });
  } catch {
    res.status(500).json({ error: 'Ошибка сохранения' });
  }
});

app.delete('/api/okved/:code', requireRole('DIRECTOR', 'HEAD_OF_DEPT'), (req: any, res: any) => {
  const before = db.prepare('SELECT * FROM okved WHERE code = ?').get(req.params.code);
  try {
    db.prepare('DELETE FROM okved WHERE code = ?').run(req.params.code);
    logAudit(req.user.id, 'delete', 'okved', req.params.code, before, null);
    res.json({ message: 'ОКВЭД удалён' });
  } catch {
    res.status(500).json({ error: 'Ошибка удаления' });
  }
});

app.get('/api/okved/load-names', requireRole('DIRECTOR'), async (req: any, res: any) => {
  try {
    console.log('🌐 Загрузка справочника ОКВЭД...');
    const response = await fetch('https://raw.githubusercontent.com/epogrebniy/okved/master/okved2.json');
    if (!response.ok) {
      return res.status(500).json({ error: `Не удалось скачать справочник: HTTP ${response.status}` });
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
      return res.status(500).json({ error: 'Неверный формат справочника' });
    }
    const stmt = db.prepare(`
      INSERT INTO okved (code, name) VALUES (?, ?)
      ON CONFLICT(code) DO UPDATE SET name = COALESCE(excluded.name, okved.name)
    `);
    const exists = db.prepare('SELECT code FROM okved WHERE code = ?');
    let updated = 0;
    let inserted = 0;
    db.transaction(() => {
      for (const item of data) {
        if (!item.code || !item.name) continue;
        const had = exists.get(item.code);
        stmt.run(item.code, item.name);
        if (had) updated++; else inserted++;
      }
    })();
    console.log(`✅ ОКВЭД обновлен: добавлено ${inserted}, обновлено ${updated}`);
    res.json({
      message: `Загружено: добавлено ${inserted}, обновлено ${updated} кодов`,
      inserted, updated, total: data.length
    });
  } catch (e: any) {
    res.status(500).json({ error: `Ошибка: ${e.message}` });
  }
});

registerDictionaryRoutes(app);
registerMappingRoutes(app);
registerSyncRoutes(app, authenticateToken);
registerAnalyticsRoutes(app);
registerReportRoutes(app);


app.use('/api', (_req: any, res: any) => {
  res.status(404).json({ error: 'API-маршрут не найден' });
});


if (FRONTEND_DIST) {
  app.get(/^(?!\/api).*/, (_req: any, res: any) => {
    res.sendFile(path.join(FRONTEND_DIST, 'index.html'));
  });
}

setTimeout(() => {
  runBackgroundSync();
  setInterval(runBackgroundSync, SYNC_INTERVAL_MIN * 60 * 1000);
}, 10000);

app.listen(PORT, HOST, () => {
  console.log(`🚀 Сервер запущен на http://localhost:${PORT} (bind ${HOST})`);
  if (FRONTEND_DIST) {
    console.log(`🌐 Собранный фронтенд раздаётся из ${FRONTEND_DIST}`);
  } else {
    console.log('ℹ️ Собранный фронтенд (dist/index.html) не найден — работает только API');
  }
  console.log(`⏱️ Автосинхронизация каждые ${SYNC_INTERVAL_MIN} мин`);
  if (!process.env.DADATA_TOKEN) console.warn('⚠️ DADATA_TOKEN не задан — ОКВЭД обогащаться не будет');
  if (!process.env.JWT_SECRET) console.warn('⚠️ JWT_SECRET не задан — используется небезопасный dev-ключ');
  if (!process.env.ADMIN_PASSWORD) console.warn('⚠️ ADMIN_PASSWORD не задан — учётка DIRECTOR создана с паролем по умолчанию');
});