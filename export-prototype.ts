import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { execSync } from 'child_process';
import Database from 'better-sqlite3';

const SERVER_URL = (process.env.PROTO_API_URL || 'http://localhost:3000').replace(/\/+$/, '');
const PORTAL_URL = (process.env.B24_PORTAL_URL || process.env.PROTO_PORTAL_URL || '').trim().replace(/\/+$/, '');
const TIMEOUT = Number(process.env.PROTO_TIMEOUT_MS || 25000);

const CLI_ARGS = Object.fromEntries(
  process.argv.slice(2).filter(a => a.startsWith('--')).map(a => {
    const i = a.indexOf('=');
    return i > 0 ? [a.slice(2, i), a.slice(i + 1)] : [a.slice(2), 'true'];
  })
);
const MANAGER_ID = Number(CLI_ARGS.manager || process.env.PROTO_MANAGER_ID || 827);

function findFrontendDir(): string {
  for (const rel of ['frontend', 'client', 'web', '.']) {
    const dir = path.resolve(rel);
    if (fs.existsSync(path.join(dir, 'src', 'App.vue')) && fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  throw new Error('Не найдена папка фронтенда (src/App.vue + package.json).');
}

function buildFrontendBundle(frontendDir: string): { css: string; js: string } {
  const outName = 'dist-prototype-tmp';
  const outDir = path.join(frontendDir, outName);
  const cfgName = 'vite.prototype.config.mts';
  const cfgPath = path.join(frontendDir, cfgName);
  const baseCfg = ['vite.config.ts', 'vite.config.mts', 'vite.config.js', 'vite.config.mjs']
    .find(f => fs.existsSync(path.join(frontendDir, f)));

  fs.writeFileSync(cfgPath, `
import { defineConfig, mergeConfig } from 'vite';
${baseCfg ? `import baseCfg from './${baseCfg}';` : ''}
const override = {
  base: './',
  build: {
    outDir: '${outName}', emptyOutDir: true, cssCodeSplit: false,
    assetsInlineLimit: 100000000, modulePreload: false, sourcemap: false,
    target: 'es2019', reportCompressedSize: false,
    rollupOptions: { output: {
      inlineDynamicImports: true,
      entryFileNames: 'assets/proto.js',
      chunkFileNames: 'assets/proto-[name].js',
      assetFileNames: 'assets/proto.[ext]'
    } }
  }
};
export default defineConfig(async (env) => {
${baseCfg
  ? `  const r: any = typeof (baseCfg as any) === 'function' ? await (baseCfg as any)(env) : baseCfg;
  return mergeConfig(r, override);`
  : `  return override;`}
});
`, 'utf-8');

  console.log('🏗️  Сборка фронтенда в один файл...');
  try {
    execSync(`npx vite build --config ${cfgName}`, { cwd: frontendDir, stdio: 'inherit' });
    const assets = path.join(outDir, 'assets');
    if (!fs.existsSync(assets)) throw new Error('Папка assets не создана.');
    const files = fs.readdirSync(assets);
    const js = files.filter(f => f.endsWith('.js'));
    const css = files.filter(f => f.endsWith('.css'));
    if (js.length !== 1) throw new Error(`Ожидался 1 JS-бандл, получено ${js.length}: ${js.join(', ')}.`);
    const esc = (s: string, tag: string) => s.replace(new RegExp(`</${tag}`, 'gi'), `<\\/${tag}`);
    return {
      js: esc(fs.readFileSync(path.join(assets, js[0]), 'utf-8'), 'script'),
      css: esc(css.map(f => fs.readFileSync(path.join(assets, f), 'utf-8')).join('\n'), 'style')
    };
  } finally {
    try { fs.rmSync(outDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(cfgPath, { force: true }); } catch {}
  }
}

const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shift = (s: string, n: number) => { const [y, m, d] = s.split('-').map(Number); return ymd(new Date(y, m - 1, d + n)); };
const monthBounds = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  return { start: `${ym}-01`, end: `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}` };
};
const weekBounds = (s: string, weeks = 0) => {
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const mon = new Date(dt.getTime() - ((dt.getUTCDay() + 6) % 7) * 86400000 + weeks * 7 * 86400000);
  return { start: mon.toISOString().slice(0, 10), end: new Date(mon.getTime() + 6 * 86400000).toISOString().slice(0, 10) };
};
const spanDays = (s: string, e: string) => Math.round((Date.parse(e) - Date.parse(s)) / 86400000);

type Period = { key: string; s: string; e: string; ps: string; pe: string };

function allPeriods(): Period[] {
  const now = new Date();
  const today = ymd(now);
  const y = now.getFullYear();
  const curYm = today.slice(0, 7);
  const prevDate = new Date(y, now.getMonth() - 1, 1);
  const prevYm = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, '0')}`;
  const cm = monthBounds(curYm), pm = monthBounds(prevYm);
  const cw = weekBounds(today, 0), pw = weekBounds(today, -1);

  const raw: Array<{ key: string; s: string; e: string }> = [
    { key: 'today', s: today, e: today },
    { key: 'yesterday', s: shift(today, -1), e: shift(today, -1) },
    { key: 'week7', s: shift(today, -6), e: today },
    { key: 'week7b', s: shift(today, -7), e: today },
    { key: 'month30', s: shift(today, -29), e: today },
    { key: 'month30b', s: shift(today, -30), e: today },
    { key: 'calMonth', s: cm.start, e: cm.end },
    { key: 'calMonthPrev', s: pm.start, e: pm.end },
    { key: 'calWeek', s: cw.start, e: cw.end },
    { key: 'calWeekPrev', s: pw.start, e: pw.end },
    { key: 'year', s: `${y}-01-01`, e: `${y}-12-31` },
    { key: 'yearPrev', s: `${y - 1}-01-01`, e: `${y - 1}-12-31` },
    { key: 'all', s: '', e: '' }
  ];

  const seen = new Set<string>();
  const out: Period[] = [];
  for (const p of raw) {
    const k = p.s + '|' + p.e;
    if (seen.has(k)) continue;
    seen.add(k);
    if (!p.s || !p.e) { out.push({ ...p, ps: '', pe: '' }); continue; }
    const len = spanDays(p.s, p.e) + 1;
    out.push({ ...p, ps: shift(p.s, -len), pe: shift(p.s, -1) });
  }
  return out;
}

const byKeys = (periods: Period[], keys: string[]): Period[] =>
  keys.map(k => periods.find(p => p.key === k)).filter((p): p is Period => Boolean(p));

const qs = (p: { s: string; e: string }, extra: Record<string, any> = {}) => {
  const u = new URLSearchParams();
  if (p.s) u.set('startDate', p.s);
  if (p.e) u.set('endDate', p.e);
  for (const [k, v] of Object.entries(extra)) {
    if (v !== '' && v !== null && v !== undefined && v !== false) u.set(k, String(v));
  }
  return u.toString();
};
const qsWithPrev = (p: Period, extra: Record<string, any> = {}) => {
  const u = new URLSearchParams(qs(p, extra));
  if (p.ps) u.set('prevStartDate', p.ps);
  if (p.pe) u.set('prevEndDate', p.pe);
  return u.toString();
};

function passwords(): string[] {
  const list: string[] = [];
  if (CLI_ARGS.pass) list.push(CLI_ARGS.pass);
  if (process.env.ADMIN_PASSWORD) list.push(process.env.ADMIN_PASSWORD);
  for (const f of ['server.ts', 'auth.ts', 'database.ts']) {
    const p = path.resolve(f);
    if (!fs.existsSync(p)) continue;
    const t = fs.readFileSync(p, 'utf-8');
    for (const re of [/ADMIN_PASSWORD\s*\|\|\s*['"`]([^'"`]+)['"`]/g, /hashSync\(\s*['"`]([^'"`]+)['"`]/g, /bcrypt\.hash\(\s*['"`]([^'"`]+)['"`]/g]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(t))) list.push(m[1]);
    }
  }
  list.push('qwerty123', 'admin123', 'admin', 'director123', 'crm12345', '123456', 'password');
  return [...new Set(list.filter(Boolean))];
}

async function login(): Promise<string> {
  let alive = false;
  for (const probe of ['/api/health', '/api/sync-log']) {
    try {
      const r = await fetch(`${SERVER_URL}${probe}`, { signal: AbortSignal.timeout(TIMEOUT) });
      if (r.status < 500) { alive = true; break; }
    } catch {}
  }
  if (!alive) throw new Error(`Сервер ${SERVER_URL} не отвечает. Запусти: npx tsx server.ts`);

  for (const login of [CLI_ARGS.login || 'DIRECTOR', 'admin']) {
    for (const password of passwords()) {
      try {
        const r = await fetch(`${SERVER_URL}/api/auth/login`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ login, password }), signal: AbortSignal.timeout(TIMEOUT)
        });
        if (r.ok) {
          const d: any = await r.json();
          if (d?.token) { console.log(`🔐 Вход выполнен (${login}).`); return d.token; }
        }
      } catch {}
    }
  }
  throw new Error('Не удалось войти. Передай пароль: --pass=ТВОЙ_ПАРОЛЬ');
}

type Entry = { q: Record<string, string>; data: any };
function harvester(token: string, label: string) {
  const byPath: Record<string, Entry[]> = {};
  const seen = new Set<string>();
  const failed = new Map<string, string>();
  let ok = 0;

  async function capture(apiPath: string): Promise<any | null> {
    const u = new URL(`${SERVER_URL}${apiPath.startsWith('/') ? apiPath : '/' + apiPath}`);
    const q: Record<string, string> = {};
    const keys = [...u.searchParams.keys()].sort();
    for (const k of keys) q[k] = u.searchParams.get(k) || '';
    const key = u.pathname + '?' + keys.map(k => `${k}=${q[k]}`).join('&');
    if (seen.has(key)) {
      const e = (byPath[u.pathname] || []).find(x =>
        Object.keys(x.q).length === keys.length && keys.every(k => x.q[k] === q[k]));
      return e ? e.data : null;
    }
    seen.add(key);
    try {
      const res = await fetch(u.toString(), {
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(TIMEOUT)
      });
      if (!res.ok) { failed.set(u.pathname, `HTTP ${res.status}`); return null; }
      if (!(res.headers.get('content-type') || '').includes('json')) { failed.set(u.pathname, 'не JSON'); return null; }
      const data = await res.json();
      (byPath[u.pathname] ||= []).push({ q, data });
      ok++;
      if (ok % 100 === 0) process.stdout.write(`   ${label}: ${ok} ответов\n`);
      return data;
    } catch (e: any) {
      failed.set(u.pathname, e?.message || 'сеть');
      return null;
    }
  }
  return { capture, byPath, count: () => ok, failed };
}

const OBJECT_SHAPES: Array<{ re: RegExp; shape: Record<string, any> }> = [
  { re: /^\/api\/companies\/[^/]+/, shape: { company: {}, deal: {}, leads: [], deals: [], rows: [] } },
  { re: /^\/api\/deals\/[^/]+/, shape: { deal: {}, company: {}, rows: [], leads: [], deals: [] } },
  { re: /^\/api\/companies$/, shape: { rows: [], has_more: false, total: 0, limit: 0, offset: 0 } },
  { re: /^\/api\/analytics\/director-bundle$/, shape: { managers: [], bases: [], dailyStats: [], refusals: [], refusalsByProduct: [], silentManagers: [], productsAndCalls: { leadsByProduct: [], callsStats: {} }, products: { salesByGroup: [], salesByProduct: [], leadsByGroup: [], groupsList: [] }, okved: [], dataIssues: { total: 0, details: {} }, datamart: {} } },
  { re: /^\/api\/analytics\/transferred-leads$/, shape: { summary: {}, items: [], overdue_days: 3 } },
  { re: /^\/api\/plans-2027$/, shape: { year: 2027, products: [] } },
  { re: /^\/api\/analytics\/teams-funnel$/, shape: { categories: [], sources: [], summary: {}, byDepartment: [], lossStages: [], managersRating: [], companiesRating: [] } },
  { re: /^\/api\/analytics\/products$/, shape: { salesByProduct: [], salesByGroup: [], leadsByGroup: [], groupsList: [] } },
  { re: /^\/api\/analytics\/products-and-calls$/, shape: { leadsByProduct: [], callsStats: {} } },
  { re: /^\/api\/analytics\/company-dimensions$/, shape: { regions: [], statuses: [], ownership: [], timezones: [], segments: [], offHours: { by_timezone: [], total_calls: 0, off_hours_calls: 0, off_hours_share: null, work_window: '' }, notes: [] } },
  { re: /^\/api\/analytics\/conversions-funnel$/, shape: { lpr_mapping_configured: false, dumping_mapping_configured: false, interested_mapping_configured: false, totals: {}, selected_rule: null, byBase: [], byManager: [] } },
  { re: /^\/api\/reports\/monthly-payroll$/, shape: { month: '', startDate: '', endDate: '', rows: [], departments_summary: [] } },
  { re: /^\/api\/reports\/manager$/, shape: { period: {}, manager: {}, totals: {}, bases: [], weekly_plan: {}, formatted_text: '', notes: [] } },
  { re: /^\/api\/calendar\/working-days$/, shape: { workingDays: 21, totalDays: 30, weekends: 8, holidays: 0, absences: 0, month: '' } },
  { re: /^\/api\/sync-status$/, shape: { items: [], products_pending: 0, incomplete: false, qualification_unknown: 0, mappings: { roles: [], gaps: [], provisional: [] } } },
  { re: /^\/api\/sync-tuning$/, shape: { api: {}, products_pending: 0, products_waiting_retry: 0, dadata: {}, links: {} } },
  { re: /^\/api\/sync-turbo\/status$/, shape: { running: false, rounds: 0, productsDone: 0, dadataDone: 0, productsPending: 0, dadataPending: 0, config: {} } },
  { re: /^\/api\/data-issues$/, shape: { total: 0, details: {} } },
  { re: /^\/api\/users\/\d+\/info$/, shape: { qualification: 'обычный', applied_qualification: 'обычный', threshold: 45, qualification_missing: false } },
  { re: /^\/api\/manager\/\d+\/remainder$/, shape: { total: 0, import_count: 0, quality_count: 0, refusal_count: 0, in_progress_count: 0, no_answer_count: 0, returned_count: 0, threshold: 45, qualification_missing: false, duration_provisional: true } },
  { re: /^\/api\/manager\/\d+\/work-list$/, shape: { returns: [], retries: [], new_in_work: [] } },
  { re: /^\/api\/plans$/, shape: { working_days: 21, calls_norm: 0, leads_norm: 0 } },
  { re: /^\/api\/autopilot$/, shape: { autopilot: { enabled: false, paused: true, running: false, phase: 'idle', rounds: 0, batch: 250, pause_ms: 3000, lastError: '' }, dadata: { day: '', used_today: 0, daily_limit: 9000, left_today: 0, total_inn: 0, enriched: 0, not_found: 0, pending: 0, pending_by_priority: [], days_to_finish: 0, okved_codes: 0, okved_named: 0, with_lpr: 0, with_timezone: 0, ttl_active_days: 30, ttl_idle_days: 180, unavailable: [], stats: {} } } },
  { re: /^\/api\/dadata-status$/, shape: { day: '', used_today: 0, daily_limit: 9000, left_today: 0, total_inn: 0, enriched: 0, not_found: 0, pending: 0, pending_by_priority: [], days_to_finish: 0, okved_codes: 0, okved_named: 0, with_lpr: 0, with_timezone: 0, ttl_active_days: 30, ttl_idle_days: 180, unavailable: [], stats: {} } },
  { re: /^\/api\/entity-links\/status$/, shape: { running: false, leads: { total: 0, with_base: 0, base_ambiguous: 0, without_base: 0, with_product: 0, with_actual_product: 0, product_field_unmatched: 0, products_synced: 0 }, deals: { total: 0, with_base: 0, base_own_segment: 0, base_via_lead: 0, base_via_inn: 0, base_ambiguous: 0, without_base: 0, with_product: 0, with_actual_product: 0, product_field_unmatched: 0, without_inn: 0 }, inn_suggestions: { pending: 0, applied: 0, dismissed: 0 }, notes: [] } },
  { re: /^\/api\/suggestions$/, shape: { created: { mappings: 0, bases: 0 }, mappings: [], base_products: [], decided: [], roles: [] } },
  { re: /^\/api\/mappings\/status$/, shape: { roles: [], gaps: [], provisional: [], heuristics_allowed: true } },
  { re: /^\/api\/b24\/dictionaries$/, shape: { categories: [], dealStages: [], leadStatuses: [], sources: [] } },
  { re: /^\/api\/b24-dictionaries$/, shape: { categories: [], dealStages: [], leadStatuses: [], sources: [] } },
  { re: /^\/api\/datamart\/status$/, shape: {} },
  { re: /^\/api\/auth\/me$/, shape: {} }
];

function demoJwt(payload: Record<string, any>): string {
  const ascii = (o: any) => JSON.stringify(o).replace(/[\u007f-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const b64 = (s: string) => Buffer.from(s, 'utf-8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${b64(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64(ascii({ ...payload, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 86400 * 3650 }))}.prototype`;
}
const safeJson = (o: any) => JSON.stringify(o)
  .replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  .replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

function buildShim(payload: any): string {
  const code = `
(function() {
  var PROTO = ${safeJson(payload)};
  var SHAPES = ${safeJson(OBJECT_SHAPES.map(s => ({ source: s.re.source, flags: s.re.flags, shape: s.shape })))}
    .map(function(s) { return { re: new RegExp(s.source, s.flags), shape: s.shape }; });
  window.__CRM_PROTOTYPE__ = PROTO;

  var MISSES = [], ERRORS = [], missSeen = Object.create(null);

  var mem = Object.create(null);
  mem.crm_token = PROTO.token;
  mem.crm_login = PROTO.user.login;
  if (PROTO.portalUrl) mem.b24_portal_url = PROTO.portalUrl;
  var store = {
    getItem: function(k) { return Object.prototype.hasOwnProperty.call(mem, String(k)) ? mem[String(k)] : null; },
    setItem: function(k, v) { mem[String(k)] = String(v); },
    removeItem: function(k) { delete mem[String(k)]; },
    clear: function() { mem = Object.create(null); },
    key: function(i) { return Object.keys(mem)[i] || null; },
    get length() { return Object.keys(mem).length; }
  };
  try { Object.defineProperty(window, 'localStorage', { value: store, configurable: true }); } catch (e) {}
  try { Object.defineProperty(window, 'sessionStorage', { value: store, configurable: true }); } catch (e) {}

  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function clone(v) { return JSON.parse(JSON.stringify(v)); }
  function skeleton(p) {
    for (var i = 0; i < SHAPES.length; i++) if (SHAPES[i].re.test(p)) return SHAPES[i].shape;
    return [];
  }
  function coerce(shape, data) {
    if (Array.isArray(shape)) return Array.isArray(data) ? data : [];
    if (!isObj(data)) return clone(shape);
    var out = {}, k;
    for (k in data) if (Object.prototype.hasOwnProperty.call(data, k)) out[k] = data[k];
    for (k in shape) {
      if (!Object.prototype.hasOwnProperty.call(shape, k)) continue;
      var want = shape[k], got = out[k];
      if (Array.isArray(want)) out[k] = Array.isArray(got) ? got : [];
      else if (isObj(want)) out[k] = isObj(got) ? coerce(want, got) : clone(want);
      else if (got === undefined || got === null) out[k] = want;
    }
    return out;
  }
  function matches(shape, data) { return Array.isArray(shape) ? Array.isArray(data) : isObj(data); }
  function json(data, status) {
    return new Response(JSON.stringify(data), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
  }

  function span(a, b) {
    if (!a || !b) return null;
    var t1 = Date.parse(a + 'T00:00:00Z'), t2 = Date.parse(b + 'T00:00:00Z');
    if (isNaN(t1) || isNaN(t2)) return null;
    return Math.round((t2 - t1) / 86400000);
  }
  function endsToday(e, ref) { if (!e) return false; var d = span(e, ref); return d !== null && Math.abs(d) <= 1; }

  function pick(pathname, reqQ, shape) {
    var all = PROTO.byPath[pathname] || [];
    var list = all.filter(function(e) { return matches(shape, e.data); });
    if (!list.length) {
      if (all.length) MISSES.push({ path: pathname, query: reqQ, why: 'форма ответа не совпала' });
      return null;
    }
    var rk = Object.keys(reqQ).filter(function(k) { return reqQ[k] !== ''; });
    var rs = reqQ.startDate || reqQ.dateFrom || '', re = reqQ.endDate || reqQ.dateTo || '';
    var rspan = span(rs, re);
    var today = new Date().toISOString().slice(0, 10);
    var rToday = endsToday(re, today) || endsToday(re, PROTO.today);
    var important = [
      'onlyTm','entity','metric','manager_id','product_group','base_id','department_id',
      'source_id','okved','cross_only','month','status','sort','role','year','product_id',
      'days','maxDays','includeDirectors','category_id','prod_tm_mode','overdue_only',
      'overdueDays','stage_semantic','search'
    ];
    var best = null, bestScore = -1e9;
    for (var i = 0; i < list.length; i++) {
      var e = list[i], eq = e.q || {};
      var ek = Object.keys(eq).filter(function(k) { return eq[k] !== ''; });
      if (rk.length === ek.length && rk.every(function(k) { return eq[k] === reqQ[k]; })) return e.data;
      var sc = 0;
      for (var j = 0; j < important.length; j++) {
        var k = important[j], rv = reqQ[k] || '', ev = eq[k] || '';
        if (rv === ev) sc += (rv ? 90 : 16);
        else sc -= (k === 'entity' || k === 'metric' || k === 'manager_id' || k === 'department_id' || k === 'year') ? 90 : 22;
      }
      var extra = rk.filter(function(k) {
        return important.indexOf(k) === -1 &&
          ['startDate','endDate','dateFrom','dateTo','prevStartDate','prevEndDate','limit','offset'].indexOf(k) === -1;
      });
      if (!extra.length) sc += 25;
      var es = eq.startDate || eq.dateFrom || '', ee = eq.endDate || eq.dateTo || '';
      var espan = span(es, ee);
      if (rspan === null && espan === null) sc += 130;
      else if (rspan !== null && espan !== null) {
        var d = Math.abs(rspan - espan);
        sc += d === 0 ? 125 : d <= 3 ? 95 : d <= 10 ? 55 : -Math.min(90, d);
        sc += (rToday === endsToday(ee, PROTO.today)) ? 55 : -35;
        if (rs === es && re === ee) sc += 250;
      } else sc -= 70;
      if (Boolean(reqQ.prevStartDate || reqQ.prevEndDate) === Boolean(eq.prevStartDate || eq.prevEndDate)) sc += 25;
      if (sc > bestScore) { bestScore = sc; best = e; }
    }
    var sig = pathname + '?' + JSON.stringify(reqQ);
    if (!missSeen[sig]) { missSeen[sig] = true; MISSES.push({ path: pathname, query: reqQ, why: 'нет точного снимка, score ' + bestScore }); }
    return best ? best.data : null;
  }

  var native = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  var isFile = location.protocol === 'file:';
  function empty() { return new Response('', { status: 200 }); }

  window.fetch = function(input, init) {
    var url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input || ''));
    var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    var u;
    try { u = new URL(url, 'http://localhost:3000'); } catch (e) { return Promise.resolve(empty()); }
    var p = u.pathname || '';
    if (p.indexOf('/api/') !== 0) {
      if (isFile || !url || /^(file:|about:|blob:|data:)/i.test(url)) return Promise.resolve(empty());
      return native ? native(input, init) : Promise.resolve(empty());
    }
    var reqQ = {};
    u.searchParams.forEach(function(v, k) { reqQ[k] = v; });

    if (p === '/api/auth/me') return Promise.resolve(json(PROTO.user));
    if (p === '/api/auth/login') return Promise.resolve(json({
      token: PROTO.token, login: PROTO.user.login, role: PROTO.user.role,
      bitrix_id: PROTO.user.bitrix_id, qualification: PROTO.user.qualification || null
    }));
    if (p === '/api/health') return Promise.resolve(json({ ok: true, ts: new Date().toISOString() }));
    if (p === '/api/datamart/refresh' || p === '/api/calculate-daily-stats')
      return Promise.resolve(json({ message: 'Предрасчитанный срез (' + PROTO.generatedAt + ')', duration_ms: 0 }));
    if (p.indexOf('/api/sync-') === 0 && !PROTO.byPath[p])
      return Promise.resolve(json({ message: 'Демо-режим: синхронизация не запускается' }));

    if (method !== 'GET') {
      var body = {};
      try { body = JSON.parse((init && init.body) || '{}'); } catch (e) {}
      var out = { ok: true, id: body.id || Date.now(), message: 'Действие выполнено в демо-режиме' };
      for (var k in body) if (Object.prototype.hasOwnProperty.call(body, k)) out[k] = body[k];
      return Promise.resolve(json(out));
    }

    if (p === '/api/companies' && Number(reqQ.offset || 0) > 0) {
      var exact = (PROTO.byPath[p] || []).filter(function(e) { return String(e.q.offset || '0') === String(reqQ.offset); });
      if (!exact.length) return Promise.resolve(json({ rows: [], has_more: false, total: 0, limit: Number(reqQ.limit || 50), offset: Number(reqQ.offset) }));
    }

    var shape = skeleton(p);
    var hit = pick(p, reqQ, shape);
    if (hit !== null) return Promise.resolve(json(coerce(shape, hit)));

    if (/^\\/api\\/users\\/\\d+\\/info$/.test(p)) return Promise.resolve(json({
      qualification: PROTO.user.qualification || 'обычный',
      applied_qualification: PROTO.user.qualification || 'обычный',
      threshold: PROTO.user.qualification === 'ведущий' ? 59 : 45, qualification_missing: false
    }));

    var sig2 = p + '?' + JSON.stringify(reqQ);
    if (!missSeen[sig2]) { missSeen[sig2] = true; MISSES.push({ path: p, query: reqQ, why: 'роут вообще не снимался' }); }
    return Promise.resolve(json(coerce(shape, null)));
  };

  if (isFile) {
    var open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function(m, u) {
      if (!u || /^(file:|about:)/i.test(String(u)) || String(u).indexOf('/api/') !== 0) {
        return open.call(this, 'GET', 'data:text/plain,');
      }
      return open.apply(this, arguments);
    };
    var create = document.createElement.bind(document);
    document.createElement = function(tag, opts) {
      var el = create(tag, opts);
      var t = String(tag).toLowerCase();
      if (t === 'iframe' || t === 'link') {
        var sa = el.setAttribute.bind(el);
        el.setAttribute = function(a, v) {
          var an = String(a).toLowerCase();
          if ((an === 'src' || an === 'href') && (!v || /^file:/i.test(String(v)))) {
            if (t === 'iframe') return sa('srcdoc', '<!doctype html><html><body></body></html>');
            return;
          }
          return sa(a, v);
        };
      }
      return el;
    };
  }

  function pushError(msg) { if (ERRORS.length < 60) ERRORS.push(String(msg)); render(); }
  window.addEventListener('error', function(e) { pushError((e.message || 'error') + ' @ ' + (e.filename || '') + ':' + (e.lineno || 0)); });
  window.addEventListener('unhandledrejection', function(e) { pushError('promise: ' + ((e.reason && e.reason.message) || e.reason)); });

  var badge, panel;
  function esc(s) { return String(s).replace(/[&<>]/g, function(c) { return ({ '&': '&', '<': '<', '>': '>' })[c]; }); }
  function fill() {
    var rows = ERRORS.map(function(e) { return '<div class="r err">' + esc(e) + '</div>'; }).join('');
    rows += MISSES.slice(0, 250).map(function(m) {
      return '<div class="r"><b>' + esc(m.path) + '</b><span>' + esc(JSON.stringify(m.query)) + '</span><i>' + esc(m.why) + '</i></div>';
    }).join('');
    panel.querySelector('.body').innerHTML = rows || '<div class="r">Всё чисто</div>';
  }
  function render() {
    if (!badge) return;
    var n = MISSES.length + ERRORS.length;
    badge.textContent = 'PROTO ' + (n ? '⚠ ' + n : '✓');
    badge.style.background = ERRORS.length ? '#B0203C' : (MISSES.length ? '#A2600B' : '#0B7A57');
    if (panel && panel.style.display === 'block') fill();
  }
  window.addEventListener('DOMContentLoaded', function() {
    badge = document.createElement('button');
    badge.style.cssText = 'position:fixed;right:14px;bottom:14px;z-index:99999;padding:8px 13px;border:none;border-radius:999px;color:#fff;font:700 12px/1 Arial;cursor:pointer;box-shadow:0 6px 18px rgba(0,0,0,.35)';
    badge.onclick = function() {
      if (!panel) {
        panel = document.createElement('div');
        panel.style.cssText = 'position:fixed;right:14px;bottom:56px;width:min(700px,94vw);max-height:64vh;overflow:auto;z-index:99999;background:#0B1024;color:#EEF2FF;border:1px solid rgba(255,255,255,.2);border-radius:14px;padding:14px;font:12px/1.5 Arial';
        panel.innerHTML = '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px"><b>Диагностика прототипа</b><button id="pcopy" style="background:#1E2757;color:#fff;border:1px solid rgba(255,255,255,.2);border-radius:8px;padding:5px 10px;cursor:pointer;font:700 11px Arial">Копировать</button></div><div class="body"></div>';
        var st = document.createElement('style');
        st.textContent = '.r{padding:7px 9px;border-bottom:1px solid rgba(255,255,255,.08)}.r b{display:block;color:#9DB4FF}.r span{display:block;color:#8B96C4;font-size:11px;word-break:break-all}.r i{color:#FFD98A;font-style:normal;font-size:11px}.r.err{color:#FFA8B6}';
        document.head.appendChild(st);
        document.body.appendChild(panel);
        panel.querySelector('#pcopy').onclick = function() {
          var txt = ERRORS.join('\\n') + '\\n\\n' + MISSES.map(function(m) { return m.path + ' ' + JSON.stringify(m.query) + ' — ' + m.why; }).join('\\n');
          navigator.clipboard && navigator.clipboard.writeText(txt);
        };
      }
      panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
      fill();
    };
    document.body.appendChild(badge);
    render();
    setTimeout(render, 3000);
  });
})();
`;
  new vm.Script(code, { filename: 'prototype-shim.js' });
  return code;
}

function html(o: { title: string; css: string; js: string; shim: string }): string {
  return `<!doctype html>
<html lang="ru"><head><meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${o.title}</title>
<link id="fa-cdn" rel="stylesheet" href="https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css" />
<style>${o.css}</style>
<script>${o.shim}</script>
</head><body><div id="app"></div><script type="module">${o.js}</script></body></html>
`;
}

async function captureCommon(h: ReturnType<typeof harvester>, managerId?: number) {
  const now = new Date();
  const y = now.getFullYear();
  const months = [0, -1, 1].map(d => {
    const dt = new Date(y, now.getMonth() + d, 1);
    return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
  });

  await Promise.all([
    h.capture('/api/users'),
    h.capture('/api/users?includeDirectors=true'),
    h.capture('/api/bitrix-users'),
    h.capture('/api/bases'), h.capture('/api/departments'), h.capture('/api/products'),
    h.capture('/api/okved'), h.capture('/api/segments'), h.capture('/api/refusal-reasons'),
    h.capture('/api/conversions'), h.capture('/api/sources'),
    h.capture('/api/sync-status'), h.capture('/api/sync-log'), h.capture('/api/sync-tuning'),
    h.capture('/api/sync-turbo/status'),
    h.capture('/api/dadata-status'), h.capture('/api/autopilot'), h.capture('/api/data-issues'),
    h.capture('/api/entity-links/status'), h.capture('/api/suggestions'),
    h.capture('/api/mappings'), h.capture('/api/mappings/status'),
    h.capture('/api/b24/dictionaries'), h.capture('/api/b24-dictionaries'),
    h.capture('/api/b24/fields'), h.capture('/api/b24-fields'),
    h.capture('/api/b24/fields?entity=lead'), h.capture('/api/b24/fields?entity=deal'),
    h.capture('/api/b24-fields?entity=lead'), h.capture('/api/b24-fields?entity=deal'),
    h.capture('/api/entity-links/unmatched?entity=deal&limit=100'),
    h.capture('/api/entity-links/unmatched?entity=lead&limit=100'),
    h.capture('/api/entity-links/ambiguous?limit=100'),
    h.capture('/api/inn-suggestions?status=pending&limit=100'),
    h.capture('/api/datamart/status'),
    h.capture('/api/plans-2027?year=2027'),
    h.capture('/api/plans-2027?year=2026'),
    h.capture('/api/absences'),
    h.capture('/api/holidays'),
    h.capture(`/api/holidays?year=${y}`),
    h.capture(`/api/holidays?year=${y - 1}`),
    h.capture(`/api/holidays?year=${y + 1}`)
  ]);

  for (const m of months) {
    await Promise.all([
      h.capture(`/api/plans?month=${m}`),
      h.capture(`/api/calendar/working-days?month=${m}`),
      h.capture(`/api/reports/monthly-payroll?month=${m}`),
      h.capture(`/api/reports/monthly-payroll?month=${m}&onlyTm=true`),
      h.capture(`/api/reports/monthly-payroll?month=${m}&department_id=TM_ALL`),
      h.capture(`/api/reports/monthly-payroll?month=${m}&department_id=TM_ALL&onlyTm=true`)
    ]);
    if (managerId) {
      await Promise.all([
        h.capture(`/api/plans?manager_id=${managerId}&month=${m}`),
        h.capture(`/api/calendar/working-days?manager_id=${managerId}&month=${m}`),
        h.capture(`/api/absences?manager_id=${managerId}`)
      ]);
    }
  }
}

const ANALYTICS = [
  '/api/analytics/managers', '/api/analytics/bases', '/api/dashboard',
  '/api/analytics/refusals', '/api/analytics/refusals/by-product', '/api/analytics/refusals/silent',
  '/api/analytics/products-and-calls', '/api/analytics/products',
  '/api/analytics/okved', '/api/analytics/teams-funnel',
  '/api/analytics/company-dimensions', '/api/analytics/conversions-funnel'
];

async function harvestDirector(token: string) {
  console.log('\n📊 Съём для РУКОВОДИТЕЛЯ...');
  const h = harvester(token, 'директор');
  await captureCommon(h);

  const periods = allPeriods();
  const keyPeriods = byKeys(periods, ['today', 'yesterday', 'week7', 'month30', 'calMonth', 'all']);
  let monthManagers: any[] = [];
  const now = new Date();
  const cm = monthBounds(ymd(now).slice(0, 7));

  for (const p of periods) {
    for (const department_id of ['TM_ALL', '']) {
      for (const onlyTm of ['true', '']) {
        const extra: Record<string, any> = {};
        if (department_id) extra.department_id = department_id;
        if (onlyTm) extra.onlyTm = onlyTm;
        const q = qs(p, extra);
        const qp = qsWithPrev(p, extra);
        const res = await Promise.all([
          ...ANALYTICS.map(route => h.capture(`${route}?${q}`)),
          h.capture(`/api/analytics/director-bundle?${qp}`),
          h.capture(`/api/analytics/director-bundle?${q}`)
        ]);
        if (p.s === cm.start && p.e === cm.end && department_id === 'TM_ALL' && !onlyTm && Array.isArray(res[0])) {
          monthManagers = res[0];
        }
      }
    }
  }

  for (const p of byKeys(periods, ['week7', 'month30', 'all'])) {
    for (const prod_tm_mode of ['source', 'segment', 'both']) {
      await h.capture(`/api/analytics/director-bundle?${qsWithPrev(p, { department_id: 'TM_ALL', onlyTm: 'true', prod_tm_mode })}`);
    }
  }

  let transferredItems: any[] = [];
  for (const p of keyPeriods) {
    for (const department_id of ['TM_ALL', '']) {
      const data = await h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id })}`);
      if (p.key === 'month30' && department_id === 'TM_ALL' && Array.isArray(data?.items)) {
        transferredItems = data.items;
      }
    }
  }
  for (const p of byKeys(periods, ['month30', 'all'])) {
    await Promise.all([
      h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id: 'TM_ALL', overdue_only: 'true' })}`),
      h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id: 'TM_ALL', stage_semantic: 'P' })}`),
      h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id: 'TM_ALL', stage_semantic: 'S' })}`),
      h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id: 'TM_ALL', stage_semantic: 'F' })}`)
    ]);
  }

  const bases = await h.capture('/api/bases');
  for (const b of (Array.isArray(bases) ? bases : []).slice(0, 10)) {
    for (const p of byKeys(periods, ['today', 'week7', 'month30', 'all'])) {
      const q = qs(p, { base_id: b.id, department_id: 'TM_ALL' });
      await Promise.all([
        h.capture(`/api/analytics/managers?${q}`),
        h.capture(`/api/dashboard?${q}`),
        h.capture(`/api/analytics/bases?${q}`),
        h.capture(`/api/analytics/director-bundle?${qsWithPrev(p, { base_id: b.id, department_id: 'TM_ALL', onlyTm: 'true' })}`)
      ]);
    }
  }

  for (const m of monthManagers.slice(0, 10)) {
    for (const p of byKeys(periods, ['today', 'yesterday', 'week7', 'month30', 'calMonth'])) {
      const q = qs(p, { manager_id: m.manager_id });
      await Promise.all([
        h.capture(`/api/dashboard?${q}`),
        h.capture(`/api/analytics/bases?${q}`),
        h.capture(`/api/reports/manager?${q}`),
        h.capture(`/api/analytics/drilldown?${q}&metric=quality_leads`),
        h.capture(`/api/analytics/drilldown?${q}&metric=paid_deals`)
      ]);
    }
  }

  for (const metric of ['quality_leads', 'transfers', 'paid_deals', 'won_deals', 'cross_deals', 'all_deals']) {
    for (const p of byKeys(periods, ['today', 'week7', 'month30', 'calMonth', 'all'])) {
      await Promise.all([
        h.capture(`/api/analytics/drilldown?${qs(p, { metric, department_id: 'TM_ALL', onlyTm: 'true' })}`),
        h.capture(`/api/analytics/drilldown?${qs(p, { metric, department_id: 'TM_ALL' })}`),
        h.capture(`/api/analytics/drilldown?${qs(p, { metric, onlyTm: 'true' })}`),
        h.capture(`/api/analytics/drilldown?${qs(p, { metric })}`)
      ]);
    }
  }

  for (const entity of ['deals', 'leads']) {
    for (const days of [3, 7, 14, 30]) {
      for (const department_id of ['TM_ALL', '']) {
        for (const sort of ['amount_desc', 'days_desc', 'days_asc']) {
          for (const onlyTm of ['true', '']) {
            if (entity === 'leads' && (sort === 'amount_desc' || onlyTm === 'true')) continue;
            await h.capture(`/api/analytics/stuck?${qs({ s: '', e: '' }, { entity, days, maxDays: 180, sort, limit: 200, department_id, onlyTm })}`);
          }
        }
      }
    }
    await h.capture(`/api/analytics/stuck?${qs({ s: '', e: '' }, { entity, days: 7, limit: 1000, department_id: 'TM_ALL', onlyTm: entity === 'deals' ? 'true' : '' })}`);
  }

  for (const sort of ['amount', 'leads', 'name', 'age', 'quality']) {
    for (const limit of [25, 50, 100]) {
      await h.capture(`/api/companies?limit=${limit}&offset=0&sort=${sort}`);
    }
  }
  const companies = await h.capture('/api/companies?limit=50&offset=0');
  for (const c of (companies?.rows || []).slice(0, 20)) if (c.inn) await h.capture(`/api/companies/${c.inn}`);

  const stuck = await h.capture('/api/analytics/stuck?entity=deals&days=7&maxDays=180&sort=amount_desc&limit=200&department_id=TM_ALL&onlyTm=true');
  const dealIds = new Set<number>();
  for (const d of (Array.isArray(stuck) ? stuck : []).slice(0, 15)) if (d.id) dealIds.add(Number(d.id));
  for (const t of transferredItems.slice(0, 15)) if (t.deal_id) dealIds.add(Number(t.deal_id));
  for (const did of dealIds) await h.capture(`/api/deals/${did}/products`);

  const pMonth = periods.find(p => p.key === 'month30') || periods[0];
  const pWeek = periods.find(p => p.key === 'week7') || periods[0];
  const refs = await h.capture(`/api/analytics/refusals?${qs(pMonth, { department_id: 'TM_ALL' })}`);
  for (const r of (Array.isArray(refs) ? refs : []).slice(0, 10)) {
    await Promise.all([
      h.capture(`/api/analytics/refusals/${r.id}/details?${qs(pMonth, { department_id: 'TM_ALL' })}`),
      h.capture(`/api/analytics/refusals/${r.id}/details?${qs(pWeek, { department_id: 'TM_ALL' })}`),
      h.capture(`/api/analytics/refusals/${r.id}/details?${qs(pMonth)}`)
    ]);
  }

  const user = { id: 1, bitrix_id: 1, login: 'DIRECTOR', role: 'DIRECTOR', qualification: null, threshold: 45 };
  console.log(`   ✅ ${h.count()} ответов, роутов с ошибкой: ${h.failed.size}`);
  return {
    role: 'DIRECTOR', user, token: demoJwt(user), portalUrl: PORTAL_URL,
    today: ymd(now), generatedAt: new Date().toLocaleString('ru-RU'),
    byPath: h.byPath, failed: h.failed
  };
}

async function harvestManager(token: string) {
  console.log(`\n👤 Съём для МЕНЕДЖЕРА bitrix_id=${MANAGER_ID}...`);
  const h = harvester(token, 'менеджер');
  await captureCommon(h, MANAGER_ID);

  const users = await h.capture('/api/users');
  const found = (Array.isArray(users) ? users : []).find((u: any) => Number(u.bitrix_id) === MANAGER_ID);
  const mid = MANAGER_ID;
  const login = found?.login || `manager_${mid}`;
  console.log(`   🎯 ${login}`);

  const info = await h.capture(`/api/users/${mid}/info`);
  await Promise.all([
    h.capture(`/api/manager/${mid}/remainder`),
    h.capture(`/api/manager/${mid}/work-list`),
    h.capture(`/api/absences?manager_id=${mid}`),
    h.capture(`/api/analytics/managers?manager_id=${mid}`),
    h.capture(`/api/analytics/managers?department_id=TM_ALL`)
  ]);

  const periods = allPeriods();
  let monthRefs: any[] = [];
  let monthPaid: any[] = [];

  for (const p of periods) {
    const q = qs(p, { manager_id: mid });
    const res = await Promise.all([
      h.capture(`/api/dashboard?${q}`),
      h.capture(`/api/analytics/bases?${q}`),
      h.capture(`/api/analytics/refusals?${q}`),
      h.capture(`/api/analytics/refusals/by-product?${qs(p, { department_id: 'TM_ALL' })}`),
      h.capture(`/api/analytics/managers?${qs(p, { department_id: 'TM_ALL' })}`),
      h.capture(`/api/analytics/managers?${q}`),
      h.capture(`/api/reports/manager?${q}`),
      h.capture(`/api/analytics/drilldown?${q}&metric=quality_leads`),
      h.capture(`/api/analytics/drilldown?${q}&metric=paid_deals`),
      h.capture(`/api/analytics/drilldown?${q}&metric=transfers`),
      h.capture(`/api/analytics/products-and-calls?${q}`),
      h.capture(`/api/analytics/conversions-funnel?${qs(p, { department_id: 'TM_ALL', onlyTm: 'true' })}`),
      h.capture(`/api/analytics/conversions-funnel?${q}`)
    ]);
    if (p.key === 'month30' && Array.isArray(res[2])) monthRefs = res[2];
    if (p.key === 'month30' && Array.isArray(res[8])) monthPaid = res[8];
  }

  for (const p of byKeys(periods, ['today', 'yesterday', 'week7', 'month30', 'calMonth', 'all'])) {
    await h.capture(`/api/analytics/transferred-leads?${qs(p, { limit: 300, overdueDays: 3, department_id: 'TM_ALL' })}`);
  }

  const bases = await h.capture('/api/bases');
  for (const b of (Array.isArray(bases) ? bases : []).slice(0, 14)) {
    for (const p of byKeys(periods, ['today', 'week7', 'month30', 'calMonth'])) {
      const q = qs(p, { manager_id: mid, base_id: b.id });
      await Promise.all([
        h.capture(`/api/dashboard?${q}`),
        h.capture(`/api/analytics/bases?${q}`)
      ]);
    }
  }

  const pMonth = periods.find(p => p.key === 'month30') || periods[0];
  for (const r of monthRefs.slice(0, 8)) {
    await h.capture(`/api/analytics/refusals/${r.id}/details?${qs(pMonth, { manager_id: mid })}`);
  }
  for (const d of monthPaid.slice(0, 12)) if (d.b24_id) await h.capture(`/api/deals/${d.b24_id}/products`);

  const user = {
    id: found?.id || 2, bitrix_id: mid, login, role: 'MANAGER',
    department_id: found?.department_id ?? null,
    qualification: info?.qualification || found?.qualification || 'обычный',
    threshold: info?.threshold || (found?.qualification === 'ведущий' ? 59 : 45)
  };
  console.log(`   ✅ ${h.count()} ответов, роутов с ошибкой: ${h.failed.size}`);
  return {
    role: 'MANAGER', user, token: demoJwt(user), portalUrl: PORTAL_URL,
    today: ymd(new Date()), generatedAt: new Date().toLocaleString('ru-RU'),
    byPath: h.byPath, failed: h.failed
  };
}

async function main() {
  const dir = findFrontendDir();
  const token = await login();
  const bundle = buildFrontendBundle(dir);

  const director = await harvestDirector(token);
  const manager = await harvestManager(token);

  const dirFile = path.resolve('prototype-director.html');
  const mgrFile = path.resolve('prototype-manager.html');

  fs.writeFileSync(dirFile, html({ title: 'CRM — Прототип (Руководитель)', css: bundle.css, js: bundle.js, shim: buildShim(director) }), 'utf-8');
  fs.writeFileSync(mgrFile, html({ title: `CRM — Прототип (Менеджер ${manager.user.login})`, css: bundle.css, js: bundle.js, shim: buildShim(manager) }), 'utf-8');

  const mb = (f: string) => (fs.statSync(f).size / 1048576).toFixed(2);
  console.log('\n✅ Прототипы готовы:');
  console.log(`   ${dirFile} (${mb(dirFile)} МБ)`);
  console.log(`   ${mgrFile} (${mb(mgrFile)} МБ) — ${manager.user.login} (${manager.user.bitrix_id})`);

  const allFailed = new Map<string, string>();
  for (const [k, v] of director.failed) allFailed.set(k, v);
  for (const [k, v] of manager.failed) if (!allFailed.has(k)) allFailed.set(k, v);
  if (allFailed.size) {
    console.log('\n⚠️  РОУТЫ, КОТОРЫЕ СЕРВЕР НЕ ОТДАЛ:');
    for (const [route, why] of [...allFailed].sort()) console.log(`   ${route} — ${why}`);
  }

  try {
    const dbPath = path.resolve('app.db');
    if (fs.existsSync(dbPath)) {
      const db = new Database(dbPath, { readonly: true });
      const one = (sql: string): any => { try { return (db.prepare(sql).get() as any)?.c ?? 0; } catch { return 'н/д'; } };
      console.log('\n📋 СОСТОЯНИЕ ДАННЫХ:');
      console.log(`   Строк daily_stats у менеджера ${MANAGER_ID}: ${one(`SELECT COUNT(*) c FROM daily_stats WHERE manager_id=${MANAGER_ID}`)}`);
      console.log(`   Правил конверсий: ${one('SELECT COUNT(*) c FROM conversion_rules')}`);
      console.log(`   Сделок без товаров: ${one('SELECT COUNT(*) c FROM deals WHERE products_list IS NULL')}`);
      db.close();
    }
  } catch {}
}

main().catch(e => { console.error('\n❌', e?.message || e); process.exit(1); });