import type { Express, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import db from './database';

export type Role = 'MANAGER' | 'HEAD_OF_DEPT' | 'DIRECTOR';

export interface Scope {
  role: Role;
  userId: number;
  bitrixId: number | null;
  kind: 'self' | 'team' | 'all';
  managerIds: number[] | null;
}

const secret = process.env.JWT_SECRET;
if (!secret && process.env.NODE_ENV === 'production') {
  throw new Error('JWT_SECRET обязателен в production');
}
export const SECRET_KEY = secret || 'dev-only-insecure-secret';

export const authenticateToken = (req: any, res: Response, next: NextFunction) => {
  const token = req.headers['authorization']?.split(' ')[1];
  if (!token) return res.status(401).json({ error: 'Нет токена доступа' });
  jwt.verify(token, SECRET_KEY, (err: any, user: any) => {
    if (err) return res.status(403).json({ error: 'Токен недействителен' });
    req.user = user;
    next();
  });
};

export const requireRole = (...roles: Role[]) => (req: any, res: Response, next: NextFunction) => {
  if (!req.scope || !roles.includes(req.scope.role)) {
    return res.status(403).json({ error: 'Недостаточно прав для этого действия' });
  }
  next();
};

export const attachScope = (req: any, res: Response, next: NextFunction) => {
  const row = db.prepare('SELECT id, bitrix_id, role, department_id FROM users WHERE id = ?')
    .get(req.user.id) as any;
  if (!row) return res.status(401).json({ error: 'Учётная запись не найдена' });

  const role: Role = row.role;
  let scope: Scope;

  if (role === 'DIRECTOR') {
    scope = { role, userId: row.id, bitrixId: row.bitrix_id, kind: 'all', managerIds: null };
  } else if (role === 'HEAD_OF_DEPT') {
    const ids = row.department_id
      ? (db.prepare('SELECT bitrix_id FROM users WHERE department_id = ? AND bitrix_id IS NOT NULL')
          .all(row.department_id) as any[]).map(r => r.bitrix_id)
      : [];
    if (row.bitrix_id) ids.push(row.bitrix_id);
    scope = { role, userId: row.id, bitrixId: row.bitrix_id, kind: 'team', managerIds: [...new Set(ids)] };
  } else {
    scope = {
      role, userId: row.id, bitrixId: row.bitrix_id, kind: 'self',
      managerIds: row.bitrix_id ? [row.bitrix_id] : []
    };
  }
  req.scope = scope;
  next();
};

export function scopeWhere(req: any, column: string): { sql: string; params: any[] } {
  const sc: Scope | undefined = req.scope;
  const raw = req.query?.manager_id;
  const explicit = raw !== undefined && raw !== '' ? Number(raw) : null;

  if (!sc) return { sql: '1=0', params: [] };
  if (sc.kind === 'all') {
    return explicit !== null ? { sql: `${column} = ?`, params: [explicit] } : { sql: '', params: [] };
  }
  const allowed = sc.managerIds ?? [];
  if (explicit !== null) {
    return allowed.includes(explicit)
      ? { sql: `${column} = ?`, params: [explicit] }
      : { sql: '1=0', params: [] };
  }
  if (allowed.length === 0) return { sql: '1=0', params: [] };
  return { sql: `${column} IN (${allowed.map(() => '?').join(',')})`, params: allowed };
}

export function scopeAllowsManager(req: any, target: any): boolean {
  const sc: Scope = req.scope;
  if (sc.kind === 'all') return true;
  return (sc.managerIds ?? []).includes(Number(target));
}

export function assertManagerParam(req: any, res: Response): boolean {
  if (scopeAllowsManager(req, req.params.manager_id)) return true;
  res.status(403).json({ error: 'Чужие данные недоступны' });
  return false;
}

export function dealVisible(req: any, dealManagerId: any, leadManagerId: any): boolean {
  const sc: Scope = req.scope;
  if (!sc) return false;
  if (sc.kind === 'all') return true;
  const allowed = sc.managerIds ?? [];
  if (dealManagerId !== null && dealManagerId !== undefined && allowed.includes(Number(dealManagerId))) return true;
  if (leadManagerId !== null && leadManagerId !== undefined && allowed.includes(Number(leadManagerId))) return true;
  return false;
}

const PUBLIC = new Set(['/api/auth/login', '/api/health']);
const ADMIN_ONLY = [
  /^\/api\/sync-(calls|leads|deals|segments|products|dadata|turbo|dictionaries)/,
  /^\/api\/calculate-daily-stats$/,
  /^\/api\/data-issues$/,
  /^\/api\/okved\/load-names$/,
  /^\/api\/calls-test$/
];
const DICT_WRITE = /^\/api\/(bases|products|segments|refusal-reasons|okved|conversions|departments|plans|users|mappings)(\/|$)/;

export function protectApi(app: Express): void {
  app.use((req: any, res: Response, next: NextFunction) => {
    const path = req.path;
    if (!path.startsWith('/api/') || PUBLIC.has(path)) return next();

    authenticateToken(req, res, () => attachScope(req, res, () => {
      if (ADMIN_ONLY.some(r => r.test(path)) && req.scope.role !== 'DIRECTOR') {
        return res.status(403).json({ error: 'Действие доступно только администратору' });
      }
      if (req.method !== 'GET' && DICT_WRITE.test(path) && req.scope.role === 'MANAGER') {
        return res.status(403).json({ error: 'Изменение справочников недоступно менеджеру' });
      }
      if (path === '/api/users' && req.method === 'GET' && req.scope.role === 'MANAGER') {
        return res.status(403).json({ error: 'Список сотрудников недоступен менеджеру' });
      }
      next();
    }));
  });
}