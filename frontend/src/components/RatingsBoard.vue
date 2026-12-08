<script setup lang="ts">
import { ref, reactive, computed, watch, onMounted, onUnmounted } from 'vue';
import { API } from '../api';
import { shortenProductsList } from '../productFormat';

const METRICS = [
  { key: 'calls',         label: 'Наборы',     icon: 'fa-phone',        hue: '#3b66f5', kind: 'count' },
  { key: 'conversations', label: 'Разговоры',  icon: 'fa-comment-dots', hue: '#0e9aa7', kind: 'count' },
  { key: 'quality',       label: 'Кач. лиды',  icon: 'fa-gem',          hue: '#7c3aed', kind: 'count' },
  { key: 'revenue',       label: 'Оплаты',     icon: 'fa-sack-dollar',  hue: '#0fa968', kind: 'money' },
  { key: 'conversion',    label: 'Конверсия',  icon: 'fa-bullseye',     hue: '#d6336c', kind: 'ratio' },
  { key: 'connection',    label: '% дозвона',  icon: 'fa-signal',       hue: '#d97706', kind: 'ratio' }
] as const;
type MetricKey = typeof METRICS[number]['key'];

const PERIODS = [
  { key: 'day', label: 'День' }, { key: 'week', label: 'Неделя' },
  { key: 'month', label: 'Месяц' }, { key: 'year', label: 'Год' },
  { key: 'all', label: 'Всё время' }
] as const;
type PeriodKey = typeof PERIODS[number]['key'];

const DISCIPLINES: MetricKey[] = ['calls', 'quality', 'revenue', 'conversion'];

async function api(path: string): Promise<{ ok: boolean; data: any; message: string }> {
  try {
    const token = localStorage.getItem('crm_token') || '';
    const res = await fetch(`${API}${path}`, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('json')) {
      return { ok: false, data: null, message: res.status === 404
        ? `Роут ${path.split('?')[0]} не зарегистрирован на сервере`
        : `Сервер вернул не-JSON (HTTP ${res.status})` };
    }
    const data = await res.json();
    if (!res.ok) return { ok: false, data, message: data?.error || `HTTP ${res.status}` };
    return { ok: true, data, message: '' };
  } catch {
    return { ok: false, data: null, message: 'Сервер не отвечает' };
  }
}

const money = (v: any): string => (Number(v) || 0).toLocaleString('ru-RU');
const compact = (v: any): string => {
  const n = Number(v) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace('.0', '') + ' млрд';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.0', '') + ' млн';
  if (n >= 1e3) return Math.round(n / 1e3) + ' тыс';
  return String(n);
};
const formatShortList = (raw: any): string => {
  const arr = shortenProductsList(raw);
  return arr.length ? arr.join(', ') : '—';
};
const csvCell = (v: any): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
function download(content: string, filename: string) {
  const blob = new Blob(['\ufeff' + content], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
const b24 = (type: string, id: any): string => {
  const base = (localStorage.getItem('b24_portal_url') || '').trim().replace(/\/+$/, '');
  return base ? `${base}/crm/${type === 'deal' ? 'deal' : 'lead'}/details/${id}/` : '';
};

const rows = ref<any[]>([]);
const prevRows = ref<any[]>([]);
const bases = ref<any[]>([]);
const departments = ref<any[]>([]);
const qualMap = ref<Record<string, { qualification: string | null; confirmed: boolean }>>({});
const loading = ref(false);
const error = ref('');
const loadedAt = ref('');
const search = ref('');

const f = reactive({
  metric: 'quality' as MetricKey,
  period: 'month' as PeriodKey,
  baseId: '' as string | number,
  deptId: '' as string | number,
  minVolume: 5,
  topN: 10,
  sortKey: 'quality' as string,
  sortDir: 'desc' as 'asc' | 'desc',
  density: 'cozy' as 'cozy' | 'compact',
  deltas: true
});

const views = ref<Array<{ id: number; name: string; state: any }>>([]);
const viewName = ref('');
const showViewForm = ref(false);
const toast = ref<{ text: string; undo?: () => void } | null>(null);
let toastTimer: any = null;
function say(text: string, undo?: () => void) {
  toast.value = { text, undo };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, undo ? 7000 : 3200);
}

const MSK = 180, DAY = 86400000;
const mskNow = () => new Date(Date.now() + MSK * 60000);
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function range(period: PeriodKey, shift = 0): { start: string; end: string; label: string } {
  if (period === 'all') return { start: '', end: '', label: 'за всё время' };
  const n = mskNow();
  const y = n.getUTCFullYear(), m = n.getUTCMonth(), d = n.getUTCDate();
  if (period === 'day') {
    const base = Date.UTC(y, m, d) + shift * DAY;
    return { start: iso(base), end: iso(base),
      label: new Date(base).toLocaleDateString('ru-RU', { day: '2-digit', month: 'long', timeZone: 'UTC' }) };
  }
  if (period === 'week') {
    const dow = (n.getUTCDay() + 6) % 7;
    const mon = Date.UTC(y, m, d) - dow * DAY + shift * 7 * DAY;
    const sun = mon + 6 * DAY;
    const f2 = (ms: number) => new Date(ms).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', timeZone: 'UTC' });
    return { start: iso(mon), end: iso(sun), label: `${f2(mon)} — ${f2(sun)}` };
  }
  if (period === 'month') {
    const first = Date.UTC(y, m + shift, 1);
    const dt = new Date(first);
    const last = Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth() + 1, 0);
    return { start: iso(first), end: iso(last),
      label: dt.toLocaleDateString('ru-RU', { month: 'long', year: 'numeric', timeZone: 'UTC' }) };
  }
  const yy = y + shift;
  return { start: `${yy}-01-01`, end: `${yy}-12-31`, label: String(yy) };
}
const cur = computed(() => range(f.period));
const prev = computed(() => range(f.period, -1));
const periodLabel = computed(() => cur.value.label);

const metricDef = (k: string) => METRICS.find(m => m.key === k) || METRICS[2];

function valueOf(r: any, k: string): number | null {
  if (k === 'calls') return Number(r.total_calls) || 0;
  if (k === 'conversations') return Number(r.valid_conversations) || 0;
  if (k === 'quality') return Number(r.quality_leads) || 0;
  if (k === 'revenue') return Number(r.amount_sum) || 0;
  if (k === 'conversion') {
    const den = Number(r.unique_leads) || 0;
    return den > 0 ? (Number(r.quality_leads) || 0) / den * 100 : null;
  }
  if (k === 'connection') {
    const den = Number(r.total_calls) || 0;
    return den > 0 ? (Number(r.valid_conversations) || 0) / den * 100 : null;
  }
  return null;
}
function fractionOf(r: any, k: string): string {
  if (k === 'conversion') return `${Number(r.quality_leads) || 0} / ${Number(r.unique_leads) || 0}`;
  if (k === 'connection') return `${Number(r.valid_conversations) || 0} / ${Number(r.total_calls) || 0}`;
  return '';
}
function denominatorOf(r: any, k: string): number {
  if (k === 'conversion') return Number(r.unique_leads) || 0;
  if (k === 'connection') return Number(r.total_calls) || 0;
  return Infinity;
}
function fmtMetric(v: number | null, k: string): string {
  if (v === null) return '—';
  const def = metricDef(k);
  if (def.kind === 'money') return `${money(Math.round(v))} ₽`;
  if (def.kind === 'ratio') return `${Math.round(v)}%`;
  return money(Math.round(v));
}

const enriched = computed(() => {
  const pm = new Map(prevRows.value.map(r => [r.manager_id, r]));
  return rows.value.map(r => {
    const q = qualMap.value[String(r.manager_id)];
    const qualification = q ? q.qualification : (r.qualification ?? null);
    const confirmed = q ? q.confirmed : !!r.qualification;
    const p = pm.get(r.manager_id);
    const deltas: Record<string, number | null> = {};
    for (const m of METRICS) {
      const c = valueOf(r, m.key);
      const pv = p ? valueOf(p, m.key) : null;
      deltas[m.key] = (c === null || pv === null) ? null : c - pv;
    }
    return {
      ...r, qualification, confirmed,
      threshold: confirmed && qualification === 'ведущий' ? 59 : (Number(r.threshold) || 45),
      values: Object.fromEntries(METRICS.map(m => [m.key, valueOf(r, m.key)])) as Record<string, number | null>,
      deltas
    };
  });
});

const searched = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return enriched.value;
  return enriched.value.filter(r =>
    String(r.manager_name || '').toLowerCase().includes(q) ||
    String(r.department_name || '').toLowerCase().includes(q));
});

const activeDef = computed(() => metricDef(f.metric));
const eligible = computed(() => searched.value.filter(r => {
  const v = r.values[f.metric];
  if (v === null) return false;
  return activeDef.value.kind === 'ratio' ? denominatorOf(r, f.metric) >= f.minVolume : v > 0;
}));
const ranked = computed(() => [...eligible.value].sort((a, b) => (b.values[f.metric] || 0) - (a.values[f.metric] || 0)));
const podium = computed(() => ranked.value.slice(0, 3));
const rest = computed(() => ranked.value.slice(3, f.topN));

const disciplines = computed(() => DISCIPLINES.map(k => {
  const def = metricDef(k);
  const list = searched.value.filter(r => {
    const v = r.values[k];
    if (v === null) return false;
    return def.kind === 'ratio' ? denominatorOf(r, k) >= f.minVolume : v > 0;
  }).sort((a, b) => (b.values[k] || 0) - (a.values[k] || 0)).slice(0, f.topN);
  return { key: k, def, list, max: Math.max(1, ...list.map(r => r.values[k] || 0)) };
}));

const tableRows = computed(() => {
  const k = f.sortKey, dir = f.sortDir === 'asc' ? 1 : -1;
  return [...searched.value].sort((a, b) => {
    if (k === 'name') return String(a.manager_name).localeCompare(String(b.manager_name)) * dir;
    const av = a.values[k], bv = b.values[k];
    if (av === null && bv === null) return 0;
    if (av === null) return 1;
    if (bv === null) return -1;
    return (av - bv) * dir;
  });
});

const unknownQual = computed(() => enriched.value.filter(r => !r.confirmed).length);
const totals = computed(() => ({
  people: enriched.value.length,
  calls: enriched.value.reduce((s, r) => s + (Number(r.total_calls) || 0), 0),
  quality: enriched.value.reduce((s, r) => s + (Number(r.quality_leads) || 0), 0),
  revenue: enriched.value.reduce((s, r) => s + (Number(r.amount_sum) || 0), 0)
}));

const initials = (name: string) =>
  String(name || '?').trim().split(/[\s.]+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase() || '?';
const shortName = (name: string) => {
  const s = String(name || '');
  return s.length > 26 ? s.slice(0, 24) + '…' : s;
};
const medal = (i: number) => ['🥇', '🥈', '🥉'][i] || String(i + 1);

const deltaClass = (d: number | null) => d === null ? 'flat' : d > 0 ? 'up' : d < 0 ? 'down' : 'flat';
const deltaText = (d: number | null, k: string) => {
  if (d === null) return '—';
  if (d === 0) return '0';
  const def = metricDef(k), abs = Math.abs(d);
  const s = def.kind === 'money' ? compact(abs) : def.kind === 'ratio' ? `${Math.round(abs)} п.п.` : money(Math.round(abs));
  return `${d > 0 ? '+' : '−'}${s}`;
};

const podiumAnim = ref<number[]>([0, 0, 0]);
let raf = 0;
function animatePodium(targets: number[]) {
  cancelAnimationFrame(raf);
  const from = [...podiumAnim.value];
  const t0 = performance.now();
  const step = (t: number) => {
    const k = Math.min(1, (t - t0) / 500);
    const e = 1 - Math.pow(1 - k, 3);
    podiumAnim.value = targets.map((v, i) => (from[i] ?? 0) + (v - (from[i] ?? 0)) * e);
    if (k < 1) raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
}
watch(podium, list => animatePodium([0, 1, 2].map(i => list[i]?.values[f.metric] ?? 0)), { immediate: true });

function params(r: { start: string; end: string }) {
  const p = new URLSearchParams();
  if (r.start) p.set('startDate', r.start);
  if (r.end) p.set('endDate', r.end);
  if (f.baseId !== '') p.set('base_id', String(f.baseId));
  if (f.deptId !== '') p.set('department_id', String(f.deptId));
  return p.toString();
}

async function load() {
  loading.value = true; error.value = '';
  const qs = params(cur.value);
  const [main, before] = await Promise.all([
    api(`/analytics/managers?${qs}`),
    f.period === 'all' ? Promise.resolve(null) : api(`/analytics/managers?${params(prev.value)}`)
  ]);
  if (!main.ok) {
    rows.value = []; prevRows.value = [];
    error.value = main.message;
    loading.value = false;
    return;
  }
  rows.value = Array.isArray(main.data) ? main.data : [];
  prevRows.value = before && before.ok && Array.isArray(before.data) ? before.data : [];
  loadedAt.value = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  loading.value = false;
}

async function loadDicts() {
  const [b, d, u] = await Promise.all([api('/bases'), api('/departments'), api('/users')]);
  if (b.ok && Array.isArray(b.data)) bases.value = b.data;
  if (d.ok && Array.isArray(d.data)) departments.value = d.data;
  if (u.ok && Array.isArray(u.data)) {
    const map: Record<string, { qualification: string | null; confirmed: boolean }> = {};
    for (const x of u.data) {
      if (x.bitrix_id == null) continue;
      map[String(x.bitrix_id)] = {
        qualification: x.qualification ?? null,
        confirmed: x.qualification_confirmed !== undefined ? !!x.qualification_confirmed : !!x.qualification
      };
    }
    qualMap.value = map;
  }
}

let deb: any = null;
watch(() => [f.period, f.baseId, f.deptId], () => { clearTimeout(deb); deb = setTimeout(load, 240); });

function setMetric(k: MetricKey) { f.metric = k; f.sortKey = k; f.sortDir = 'desc'; }
function sortBy(k: string) {
  if (f.sortKey === k) f.sortDir = f.sortDir === 'desc' ? 'asc' : 'desc';
  else { f.sortKey = k; f.sortDir = 'desc'; }
}
function reset() {
  Object.assign(f, { metric: 'quality', period: 'month', baseId: '', deptId: '', minVolume: 5, topN: 10, sortKey: 'quality', sortDir: 'desc', density: 'cozy', deltas: true });
  search.value = '';
  say('Параметры сброшены');
}

const VIEWS_KEY = 'ratings_views_v1';
const persist = () => localStorage.setItem(VIEWS_KEY, JSON.stringify(views.value));
function saveView() {
  const name = viewName.value.trim();
  if (!name) return;
  views.value = [...views.value, { id: Date.now(), name, state: { ...f, search: search.value } }];
  persist(); viewName.value = ''; showViewForm.value = false;
  say(`Вид «${name}» сохранён`);
}
function applyView(v: any) { Object.assign(f, v.state); search.value = v.state.search || ''; say(`Вид «${v.name}» применён`); }
function deleteView(v: any) {
  const snap = [...views.value];
  views.value = views.value.filter(x => x.id !== v.id);
  persist();
  say(`Вид «${v.name}» удалён`, () => { views.value = snap; persist(); say('Восстановлено'); });
}

const drawer = ref(false);
const drawerLoading = ref(false);
const person = ref<any>(null);
const daily = ref<any[]>([]);
const drillTab = ref<'quality_leads' | 'paid_deals'>('quality_leads');
const drill = ref<any[]>([]);
const drillLoading = ref(false);

async function openPerson(r: any) {
  person.value = r; drawer.value = true; drawerLoading.value = true;
  daily.value = []; drill.value = []; drillTab.value = 'quality_leads';
  const res = await api(`/dashboard?manager_id=${r.manager_id}&${params(cur.value)}`);
  daily.value = res.ok && Array.isArray(res.data) ? [...res.data].reverse() : [];
  drawerLoading.value = false;
  loadDrill();
}
async function loadDrill() {
  if (!person.value) return;
  drillLoading.value = true; drill.value = [];
  const p = new URLSearchParams(params(cur.value));
  p.set('manager_id', String(person.value.manager_id));
  p.set('metric', drillTab.value);
  const res = await api(`/analytics/drilldown?${p}`);
  drill.value = res.ok && Array.isArray(res.data) ? res.data : [];
  drillLoading.value = false;
}
watch(drillTab, loadDrill);

const dailyMax = computed(() => Math.max(1, ...daily.value.map(d => Number(d.total_outbound) || 0)));
const personTotals = computed(() => {
  const p = person.value; if (!p) return [];
  return METRICS.map(m => ({ def: m, value: p.values[m.key], fraction: fractionOf(p, m.key), delta: p.deltas[m.key] }));
});

function exportTable() {
  let csv = `Доска почёта;${periodLabel.value}\n`;
  csv += 'Место;Менеджер;Отдел;Квалификация;Порог сек;Наборы;Разговоры;% дозвона;Взято в работу;Кач. лиды;Конверсия %;Передано;Оплаты шт;Сумма ₽\n';
  tableRows.value.forEach((r, i) => {
    const conv = r.values.conversion, conn = r.values.connection;
    csv += [i + 1, r.manager_name, r.department_name, r.confirmed ? (r.qualification || '—') : 'не задана', r.threshold,
      r.total_calls, r.valid_conversations, conn === null ? 'нет данных' : Math.round(conn),
      r.unique_leads, r.quality_leads, conv === null ? 'нет данных' : Math.round(conv),
      r.transfers, r.paid_deals, Math.round(r.amount_sum || 0)].map(csvCell).join(';') + '\n';
  });
  download(csv, `Доска_почёта_${f.period}.csv`);
  say('Таблица выгружена в CSV');
}
function exportPerson() {
  if (!person.value) return;
  let csv = `Менеджер;${person.value.manager_name}\nПериод;${periodLabel.value}\n`;
  csv += 'Метрика;Значение;Числитель/Знаменатель;К прошлому периоду\n';
  personTotals.value.forEach(t => {
    csv += [t.def.label, t.value === null ? 'нет данных' : fmtMetric(t.value, t.def.key), t.fraction,
      t.delta === null ? '' : Math.round(t.delta)].map(csvCell).join(';') + '\n';
  });
  csv += '\nДата;Наборы;Разговоры;Взято;Кач. лиды;Передано;Оплаты;Сумма\n';
  daily.value.forEach(d => {
    csv += [d.date, d.total_outbound, d.valid_conversations, d.unique_leads, d.quality_leads, d.transfers, d.paid_deals, d.amount_sum].map(csvCell).join(';') + '\n';
  });
  download(csv, `Карточка_${String(person.value.manager_name).replace(/[^\wа-яА-ЯёЁ .-]/g, '')}.csv`);
  say('Карточка выгружена');
}

onMounted(() => {
  try { views.value = JSON.parse(localStorage.getItem(VIEWS_KEY) || '[]'); } catch { views.value = []; }
  loadDicts(); load();
});
onUnmounted(() => { cancelAnimationFrame(raf); clearTimeout(deb); clearTimeout(toastTimer); });
</script>

<template>
  <div class="rb" :class="f.density">
    <header class="rb-header">
      <div>
        <h2><i class="fas fa-trophy"></i> Доска почёта</h2>
        <p>Рейтинг сотрудников за <strong>{{ periodLabel }}</strong> по наборам, разговорам, качественным лидам, оплатам и конверсии</p>
      </div>
      <div class="rb-actions">
        <span class="rb-stamp" :class="{ bad: error }">
          <span class="dot"></span>{{ error ? 'Нет данных' : 'Данные CRM' }}
          <template v-if="loadedAt"> · {{ loadedAt }}</template>
        </span>
        <button class="rb-btn" @click="load" :disabled="loading">
          <i class="fas fa-rotate" :class="{ spin: loading }"></i> Обновить
        </button>
        <button class="rb-btn success" @click="exportTable" :disabled="!tableRows.length">
          <i class="fas fa-file-export"></i> CSV
        </button>
      </div>
    </header>

    <div class="rb-kpis">
      <div class="rb-kpi">
        <span>Сотрудников в срезе</span>
        <strong>{{ totals.people }}</strong>
      </div>
      <div class="rb-kpi">
        <span>Исходящие наборы</span>
        <strong class="c-blue">{{ money(totals.calls) }}</strong>
      </div>
      <div class="rb-kpi">
        <span>Качественные лиды</span>
        <strong class="c-violet">{{ money(totals.quality) }}</strong>
      </div>
      <div class="rb-kpi">
        <span>Сумма оплат</span>
        <strong class="c-green">{{ compact(totals.revenue) }} ₽</strong>
      </div>
      <div class="rb-kpi" :class="{ warn: unknownQual > 0 }">
        <span>Без квалификации</span>
        <strong :class="unknownQual ? 'c-amber' : 'c-muted'">{{ unknownQual }}</strong>
      </div>
    </div>

    <div v-if="error" class="rb-banner err">
      <i class="fas fa-circle-exclamation"></i><span>{{ error }}</span>
      <button class="rb-btn sm" @click="load">Повторить</button>
    </div>
    <div v-else-if="unknownQual" class="rb-banner warn">
      <i class="fas fa-medal"></i>
      <span>У <strong>{{ unknownQual }}</strong> сотрудников квалификация не подтверждена — применён порог 45 сек по умолчанию.</span>
    </div>

    <section class="rb-card">
      <div class="rb-card-head">
        <h3><i class="fas fa-sliders"></i> Параметры рейтинга</h3>
        <div class="rb-views">
          <button v-for="v in views" :key="v.id" class="rb-view-chip" @click="applyView(v)">
            {{ v.name }}<i class="fas fa-xmark" @click.stop="deleteView(v)"></i>
          </button>
          <button class="rb-view-add" @click="showViewForm = !showViewForm">
            <i class="fas fa-bookmark"></i> Сохранить вид
          </button>
        </div>
      </div>

      <div v-if="showViewForm" class="rb-view-form">
        <input class="rb-input" v-model="viewName" type="text" placeholder="Название вида, например «Неделя · ЭПД»" @keyup.enter="saveView" />
        <button class="rb-btn primary sm" @click="saveView" :disabled="!viewName.trim()">Сохранить</button>
        <button class="rb-btn sm" @click="showViewForm = false">Отмена</button>
      </div>

      <div class="rb-control-row">
        <div class="rb-block" style="flex: 1.5;">
          <span class="rb-label">Метрика рейтинга</span>
          <div class="rb-chips">
            <button v-for="m in METRICS" :key="m.key"
                    :class="['rb-mchip', { active: f.metric === m.key }]"
                    :style="{ '--h': m.hue }" @click="setMetric(m.key)">
              <i class="fas" :class="m.icon"></i><span>{{ m.label }}</span>
            </button>
          </div>
        </div>

        <div class="rb-block" style="flex: 1;">
          <span class="rb-label">Период · {{ periodLabel }}</span>
          <div class="rb-seg">
            <button v-for="p in PERIODS" :key="p.key" :class="{ active: f.period === p.key }" @click="f.period = p.key">
              {{ p.label }}
            </button>
          </div>
        </div>
      </div>

      <div class="rb-tools">
        <label class="rb-fg"><span>База</span>
          <select class="rb-input" v-model="f.baseId">
            <option value="">Все базы</option>
            <option v-for="b in bases" :key="b.id" :value="b.id">{{ b.name }}</option>
          </select>
        </label>
        <label class="rb-fg"><span>Отдел</span>
          <select class="rb-input" v-model="f.deptId">
            <option value="">Все отделы</option>
            <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
          </select>
        </label>
        <label class="rb-fg"><span>Поиск</span>
          <div class="rb-search-box">
            <i class="fas fa-magnifying-glass"></i>
            <input v-model="search" type="text" placeholder="Имя или отдел" />
            <button v-if="search" class="rb-clr" type="button" @click="search = ''"><i class="fas fa-xmark"></i></button>
          </div>
        </label>
        <label class="rb-fg"><span>Мин. объём для % · <strong>{{ f.minVolume }}</strong></span>
          <input type="range" min="1" max="50" step="1" v-model.number="f.minVolume" class="rb-range" />
        </label>
        <label class="rb-fg"><span>Длина топа · <strong>{{ f.topN }}</strong></span>
          <input type="range" min="5" max="25" step="1" v-model.number="f.topN" class="rb-range" />
        </label>
        <label class="rb-fg"><span>Плотность</span>
          <div class="rb-seg">
            <button :class="{ active: f.density === 'cozy' }" @click="f.density = 'cozy'">Обычно</button>
            <button :class="{ active: f.density === 'compact' }" @click="f.density = 'compact'">Плотно</button>
          </div>
        </label>
        <label class="rb-fg"><span>Динамика</span>
          <label class="rb-check-pill">
            <input type="checkbox" v-model="f.deltas" />
            <span>К прошлому периоду</span>
          </label>
        </label>
        <div class="rb-fg">
          <span> </span>
          <button class="rb-btn full" @click="reset"><i class="fas fa-eraser"></i> Сбросить</button>
        </div>
      </div>
    </section>

    <section class="rb-card">
      <div class="rb-card-head">
        <h3><i class="fas" :class="activeDef.icon" :style="{ color: activeDef.hue }"></i> Лидеры · {{ activeDef.label }}</h3>
        <span class="rb-muted">
          {{ activeDef.kind === 'ratio' ? `минимум ${f.minVolume} в знаменателе` : 'абсолютные значения' }} · {{ eligible.length }} участников
        </span>
      </div>

      <div v-if="loading && !podium.length" class="rb-empty"><i class="fas fa-spinner spin"></i> Считаем рейтинг…</div>
      <div v-else-if="!podium.length" class="rb-empty">
        Нет участников с данными по метрике «{{ activeDef.label }}» ({{ periodLabel }}).
        <button class="rb-btn sm" @click="reset">Сбросить фильтры</button>
      </div>
      <div v-else class="rb-podium">
        <article v-for="(p, i) in podium" :key="p.manager_id"
                 :class="['rb-ped', 'ped-' + i]"
                 @click="openPerson(p)">
          <div class="ped-top">
            <span class="ped-medal">{{ medal(i) }}</span>
            <span class="ped-rank">{{ i + 1 }} место</span>
          </div>
          <div class="ped-ava" :class="'ava-' + i">{{ initials(p.manager_name) }}</div>
          <div class="ped-who">
            <strong :title="p.manager_name">{{ shortName(p.manager_name) }}</strong>
            <span class="ped-dept">{{ p.department_name || 'Без отдела' }}</span>
            <span class="ped-qual" :class="{ unknown: !p.confirmed }">
              {{ p.confirmed ? (p.qualification === 'ведущий' ? 'ведущий · 59 с' : 'обычный · 45 с') : 'квалификация не задана' }}
            </span>
          </div>
          <div class="ped-score">
            <b :style="{ color: activeDef.hue }">{{ fmtMetric(podiumAnim[i] ?? 0, f.metric) }}</b>
            <span v-if="activeDef.kind === 'ratio'" class="ped-frac">{{ fractionOf(p, f.metric) }}</span>
            <span v-if="f.deltas && p.deltas[f.metric] !== null" class="rb-delta" :class="deltaClass(p.deltas[f.metric])">
              {{ deltaText(p.deltas[f.metric], f.metric) }}
            </span>
          </div>
        </article>
      </div>

      <ul v-if="rest.length" class="rb-chasing">
        <li v-for="(p, i) in rest" :key="p.manager_id" @click="openPerson(p)">
          <span class="ch-rank">{{ i + 4 }}</span>
          <span class="ch-nm" :title="p.manager_name">{{ p.manager_name }}</span>
          <span class="ch-dp">{{ p.department_name || '—' }}</span>
          <span class="ch-bar"><i :style="{ width: ((p.values[f.metric] || 0) / (podium[0]?.values[f.metric] || 1) * 100) + '%', background: activeDef.hue }"></i></span>
          <span class="ch-vl">{{ fmtMetric(p.values[f.metric], f.metric) }}</span>
        </li>
      </ul>
    </section>

    <section class="rb-disc-grid">
      <article v-for="d in disciplines" :key="d.key" class="rb-card rb-disc" :style="{ '--h': d.def.hue }">
        <div class="rb-disc-head">
          <h4><i class="fas" :class="d.def.icon" :style="{ color: d.def.hue }"></i> {{ d.def.label }}</h4>
          <span class="rb-muted">{{ d.def.kind === 'ratio' ? `объём ≥ ${f.minVolume}` : 'абсолютные значения' }}</span>
        </div>
        <ul class="rb-disc-list">
          <li v-if="!d.list.length" class="rb-disc-empty">Нет данных для расчёта</li>
          <li v-for="(r, i) in d.list" :key="r.manager_id" @click="openPerson(r)">
            <span class="disc-med">{{ medal(i) }}</span>
            <span class="disc-info">
              <span class="disc-nm" :title="r.manager_name">{{ r.manager_name }}</span>
              <span class="disc-meta">
                <span>{{ r.department_name || 'Без отдела' }}</span>
                <span v-if="r.confirmed && r.qualification === 'ведущий'" class="rb-tag purple">ведущий</span>
                <span v-if="!r.confirmed" class="rb-tag warn">квал. ?</span>
              </span>
              <span class="disc-track"><i :style="{ width: ((r.values[d.key] || 0) / d.max * 100) + '%', background: d.def.hue }"></i></span>
            </span>
            <span class="disc-val">
              <b :style="{ color: d.def.hue }">{{ fmtMetric(r.values[d.key], d.key) }}</b>
              <em v-if="d.def.kind === 'ratio'">{{ fractionOf(r, d.key) }}</em>
            </span>
          </li>
        </ul>
      </article>
    </section>

    <section class="rb-card">
      <div class="rb-card-head">
        <h3><i class="fas fa-table-list"></i> Все сотрудники ({{ tableRows.length }})</h3>
        <span class="rb-muted">клик по заголовку — сортировка · клик по строке — карточка сотрудника</span>
      </div>
      <div class="rb-scroll">
        <table class="rb-table">
          <thead>
            <tr>
              <th class="sticky" @click="sortBy('name')">Сотрудник <i class="fas fa-sort" :class="{ act: f.sortKey === 'name' }"></i></th>
              <th>Отдел</th>
              <th>Порог</th>
              <th v-for="m in METRICS" :key="m.key" class="num" @click="sortBy(m.key)">
                <span class="th-in">
                  <i class="fas" :class="m.icon" :style="{ color: m.hue }"></i>
                  {{ m.label }}
                  <i class="fas fa-sort" :class="{ act: f.sortKey === m.key }"></i>
                </span>
              </th>
              <th class="num">Передано</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!tableRows.length"><td colspan="10" class="rb-empty">Нет данных за выбранный период</td></tr>
            <tr v-for="r in tableRows" :key="r.manager_id" @click="openPerson(r)">
              <td class="sticky">
                <span class="ava-xs">{{ initials(r.manager_name) }}</span>
                <strong>{{ r.manager_name }}</strong>
              </td>
              <td><span class="rb-tag gray">{{ r.department_name || 'Без отдела' }}</span></td>
              <td><span class="rb-tag" :class="r.confirmed ? 'blue' : 'warn'">{{ r.threshold }} с</span></td>
              <td v-for="m in METRICS" :key="m.key" class="num">
                <span v-if="r.values[m.key] === null" class="rb-muted">—</span>
                <template v-else>
                  <strong :style="{ color: m.hue }">{{ fmtMetric(r.values[m.key], m.key) }}</strong>
                  <em v-if="m.kind === 'ratio'" class="frac-sm">{{ fractionOf(r, m.key) }}</em>
                  <span v-if="f.deltas && f.period !== 'all' && r.deltas[m.key] !== null" class="d-sm" :class="deltaClass(r.deltas[m.key])">
                    {{ deltaText(r.deltas[m.key], m.key) }}
                  </span>
                </template>
              </td>
              <td class="num">{{ r.transfers || 0 }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="rb-note">
        Конверсия = качественные лиды / взятые в работу. % дозвона = разговоры / исходящие наборы.
        При нулевом знаменателе показывается прочерк, а не 0%. Динамика сравнивается с предыдущим календарным периодом той же длины.
      </p>
    </section>

    <transition name="slide">
      <aside v-if="drawer" class="rb-drawer" @click.self="drawer = false">
        <div class="rb-dcard">
          <header class="rb-dhead">
            <div class="rb-dwho">
              <div class="rb-dava">{{ initials(person?.manager_name) }}</div>
              <div>
                <div class="rb-muted" style="font-size: 12px;">{{ person?.department_name || 'Без отдела' }} · {{ periodLabel }}</div>
                <h3>{{ person?.manager_name }}</h3>
                <span class="rb-tag" :class="person?.confirmed ? (person?.qualification === 'ведущий' ? 'purple' : 'blue') : 'warn'">
                  {{ person?.confirmed ? (person?.qualification === 'ведущий' ? 'Ведущий · порог 59 сек' : 'Обычный · порог 45 сек') : 'Квалификация не подтверждена · порог 45 сек' }}
                </span>
              </div>
            </div>
            <div class="rb-dacts">
              <button class="rb-btn sm success" @click="exportPerson"><i class="fas fa-file-export"></i> CSV</button>
              <button class="rb-close" @click="drawer = false"><i class="fas fa-xmark"></i></button>
            </div>
          </header>

          <div class="rb-dbody">
            <div v-if="drawerLoading" class="rb-empty"><i class="fas fa-spinner spin"></i> Загрузка карточки…</div>
            <template v-else>
              <div class="rb-dkpis">
                <div v-for="t in personTotals" :key="t.def.key" class="rb-dk" :style="{ borderLeftColor: t.def.hue }">
                  <span><i class="fas" :class="t.def.icon" :style="{ color: t.def.hue }"></i> {{ t.def.label }}</span>
                  <strong v-if="t.value !== null" :style="{ color: t.def.hue }">{{ fmtMetric(t.value, t.def.key) }}</strong>
                  <strong v-else class="rb-muted" style="font-size: 14px;">нет данных</strong>
                  <em v-if="t.fraction">{{ t.fraction }}</em>
                  <span v-if="f.deltas && t.delta !== null" class="rb-delta" :class="deltaClass(t.delta)">
                    {{ deltaText(t.delta, t.def.key) }} к прошл. периоду
                  </span>
                </div>
              </div>

              <div class="rb-dbox">
                <h4><i class="fas fa-chart-column"></i> Активность по дням</h4>
                <div v-if="!daily.length" class="rb-empty sm">Активности за период нет</div>
                <svg v-else :viewBox="`0 0 ${Math.max(320, daily.length * 34)} 130`" class="rb-spark" preserveAspectRatio="none">
                  <g v-for="(d, i) in daily" :key="d.date">
                    <rect :x="i * 34 + 6" :y="110 - (Number(d.total_outbound) || 0) / dailyMax * 88"
                          width="20" :height="Math.max(2, (Number(d.total_outbound) || 0) / dailyMax * 88)" rx="4" fill="#c7d4ff" />
                    <rect :x="i * 34 + 6" :y="110 - (Number(d.valid_conversations) || 0) / dailyMax * 88"
                          width="20" :height="Math.max(1, (Number(d.valid_conversations) || 0) / dailyMax * 88)" rx="4" fill="#3b66f5" />
                    <text :x="i * 34 + 16" y="126" text-anchor="middle" class="sx">{{ String(d.date).slice(8, 10) }}</text>
                  </g>
                </svg>
                <div class="rb-legend">
                  <span><i style="background:#c7d4ff"></i> Все наборы</span>
                  <span><i style="background:#3b66f5"></i> Разговоры</span>
                </div>
              </div>

              <div class="rb-dbox">
                <div class="rb-dtabs">
                  <button :class="{ active: drillTab === 'quality_leads' }" @click="drillTab = 'quality_leads'">
                    <i class="fas fa-gem"></i> Качественные лиды
                  </button>
                  <button :class="{ active: drillTab === 'paid_deals' }" @click="drillTab = 'paid_deals'">
                    <i class="fas fa-sack-dollar"></i> Оплаты
                  </button>
                </div>
                <div v-if="drillLoading" class="rb-empty sm"><i class="fas fa-spinner spin"></i> Поиск карточек…</div>
                <div v-else class="rb-scroll short">
                  <table class="rb-table mini">
                    <thead><tr><th>ID</th><th>Дата</th><th>База</th><th>Компания</th><th>Товары / тарифы</th><th class="num">Сумма</th></tr></thead>
                    <tbody>
                      <tr v-if="!drill.length"><td colspan="6" class="rb-empty sm">Карточек не найдено</td></tr>
                      <tr v-for="it in drill" :key="it.type + it.b24_id">
                        <td>
                          <a v-if="b24(it.type, it.b24_id)" :href="b24(it.type, it.b24_id)" target="_blank" rel="noopener" class="rb-id">#{{ it.b24_id }}</a>
                          <span v-else class="rb-id">#{{ it.b24_id }}</span>
                        </td>
                        <td class="rb-muted">{{ String(it.created_at || '').slice(0, 10) }}</td>
                        <td class="clip">{{ it.base_name || '—' }}</td>
                        <td class="clip">{{ it.company_title || it.company_name || '—' }}</td>
                        <td class="clip" :title="it.products_list">{{ formatShortList(it.products_list) }}</td>
                        <td class="num c-green" style="font-weight: 700;">{{ it.amount ? money(it.amount) + ' ₽' : '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </div>
            </template>
          </div>
        </div>
      </aside>
    </transition>

    <transition name="pop">
      <div v-if="toast" class="rb-toast">
        <i class="fas fa-circle-check"></i><span>{{ toast.text }}</span>
        <button v-if="toast.undo" class="rb-undo" @click="toast.undo(); toast = null"><i class="fas fa-rotate-left"></i> Отменить</button>
        <button class="rb-x" @click="toast = null"><i class="fas fa-xmark"></i></button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.rb { width: 100%; font-family: var(--font, Arial, sans-serif); color: var(--text, #182338); display: flex; flex-direction: column; gap: 18px; }
.spin { animation: sp 1s linear infinite; } @keyframes sp { to { transform: rotate(360deg); } }

.c-blue { color: #3b66f5; } .c-violet { color: #7c3aed; } .c-green { color: #0fa968; }
.c-amber { color: #c05621; } .c-muted { color: var(--text-muted, #68758c); }
.rb-muted { color: var(--text-muted, #68758c); font-size: 12px; }

.rb-header { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.rb-header h2 { display: flex; align-items: center; gap: 10px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.rb-header h2 i { color: #d97706; }
.rb-header p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); }
.rb-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

.rb-stamp { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; padding: 7px 12px; border-radius: 999px; background: #e7f7ef; color: #0d7a4d; border: 1px solid #b8e6cf; }
.rb-stamp.bad { background: #fdecec; color: #c93a3f; border-color: #f8c9cb; }
.rb-stamp .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

.rb-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text, #182338); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: .15s; }
.rb-btn:hover:not(:disabled) { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); background: #eef2ff; }
.rb-btn:disabled { opacity: .5; cursor: not-allowed; }
.rb-btn.primary { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; }
.rb-btn.primary:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.rb-btn.success { background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; border-color: transparent; }
.rb-btn.success:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.rb-btn.sm { padding: 6px 11px; font-size: 12px; }
.rb-btn.full { width: 100%; height: 38px; }

.rb-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; }
.rb-kpi { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 15px 18px; box-shadow: var(--shadow-card, 0 4px 20px rgba(24,35,56,.05)); display: flex; flex-direction: column; gap: 6px; }
.rb-kpi span { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted, #68758c); }
.rb-kpi strong { font-size: 24px; font-variant-numeric: tabular-nums; }
.rb-kpi.warn { background: #fffbf2; border-color: #f7dcae; }

.rb-banner { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-radius: 10px; font-size: 13px; }
.rb-banner.err { background: #fdecec; border: 1px solid #f8c9cb; color: #c93a3f; }
.rb-banner.warn { background: #fff8ec; border: 1px solid #f7dcae; color: #b45309; }
.rb-banner .rb-btn { margin-left: auto; }

.rb-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 18px 20px; box-shadow: var(--shadow-card, 0 4px 20px rgba(24,35,56,.05)); }
.rb-card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.rb-card-head h3 { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 16px; color: var(--text, #182338); }
.rb-card-head h3 i { color: var(--accent, #4c6fff); }

.rb-views { display: flex; gap: 7px; flex-wrap: wrap; align-items: center; }
.rb-view-chip { display: inline-flex; align-items: center; gap: 7px; padding: 5px 11px; border-radius: 999px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text, #182338); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.rb-view-chip:hover { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); }
.rb-view-chip i { opacity: .55; } .rb-view-chip i:hover { opacity: 1; color: #e5484d; }
.rb-view-add { display: inline-flex; align-items: center; gap: 6px; padding: 5px 11px; border-radius: 999px; border: 1px dashed #cbd5e1; background: transparent; color: var(--text-muted, #68758c); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.rb-view-add:hover { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); }
.rb-view-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
.rb-view-form .rb-input { flex: 1; min-width: 240px; }

.rb-control-row { display: flex; gap: 18px; flex-wrap: wrap; margin-bottom: 16px; }
.rb-block { display: flex; flex-direction: column; gap: 7px; min-width: 260px; }
.rb-label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted, #68758c); }
.rb-chips { display: flex; gap: 7px; flex-wrap: wrap; }
.rb-mchip { --h: #3b66f5; display: inline-flex; align-items: center; gap: 7px; padding: 8px 13px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f8f9fc; color: var(--text, #182338); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: .15s; }
.rb-mchip i { color: var(--h); }
.rb-mchip:hover { border-color: var(--h); background: #fff; }
.rb-mchip.active { background: var(--h); color: #fff; border-color: transparent; box-shadow: 0 3px 10px rgba(24,35,56,.14); }
.rb-mchip.active i { color: #fff; }

.rb-seg { display: flex; gap: 4px; padding: 3px; border-radius: 10px; background: #f1f4f9; border: 1px solid var(--border, #e4e9f2); }
.rb-seg button { flex: 1; border: none; border-radius: 7px; background: transparent; color: var(--text-muted, #68758c); font: inherit; font-size: 12px; font-weight: 700; padding: 7px 9px; cursor: pointer; white-space: nowrap; }
.rb-seg button:hover { color: var(--text, #182338); }
.rb-seg button.active { background: #fff; color: var(--accent, #4c6fff); box-shadow: 0 1px 4px rgba(24,35,56,.1); }

.rb-tools { display: grid; grid-template-columns: repeat(auto-fit, minmax(175px, 1fr)); gap: 12px 14px; align-items: end; }
.rb-fg { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rb-fg > span { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted, #68758c); }
.rb-fg > span strong { color: var(--accent, #4c6fff); }
.rb-input { height: 38px; padding: 0 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; background: #fff; color: var(--text, #182338); font: inherit; font-size: 13px; outline: none; width: 100%; box-sizing: border-box; }
.rb-input:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.14); }

.rb-search-box { display: flex; align-items: center; gap: 8px; height: 38px; padding: 0 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; background: #fff; box-sizing: border-box; }
.rb-search-box:focus-within { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.14); }
.rb-search-box i { color: #94a3b8; font-size: 12px; }
.rb-search-box input { border: none; outline: none; background: transparent; flex: 1; min-width: 0; font: inherit; font-size: 13px; color: var(--text, #182338); }
.rb-clr { background: none; border: none; color: #94a3b8; cursor: pointer; padding: 2px; }
.rb-clr:hover { color: #e5484d; }

.rb-range { width: 100%; accent-color: var(--accent, #4c6fff); margin: 10px 0; cursor: pointer; }
.rb-check-pill { display: inline-flex; align-items: center; gap: 7px; height: 38px; padding: 0 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; background: #f8f9fc; font-size: 12px; font-weight: 600; color: var(--text, #182338); cursor: pointer; box-sizing: border-box; }
.rb-check-pill input { accent-color: var(--accent, #4c6fff); }

/* ПОДИУМ */
.rb-podium { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; align-items: stretch; }
.rb-ped { display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 18px 16px; border-radius: 14px; border: 1px solid var(--border, #e4e9f2); background: #fff; cursor: pointer; transition: transform .18s, box-shadow .18s; }
.rb-ped:hover { transform: translateY(-3px); box-shadow: 0 10px 24px rgba(24,35,56,.09); }
.rb-ped.ped-0 { order: 2; background: #fffdf5; border-color: #f3d27a; border-top: 4px solid #e6a817; }
.rb-ped.ped-1 { order: 1; background: #f8fafc; border-color: #cbd5e1; border-top: 4px solid #94a3b8; }
.rb-ped.ped-2 { order: 3; background: #fdf9f6; border-color: #e6c3a5; border-top: 4px solid #cd7f32; }
.ped-top { width: 100%; display: flex; justify-content: space-between; align-items: center; }
.ped-medal { font-size: 24px; }
.ped-rank { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); letter-spacing: .04em; }
.ped-ava { width: 52px; height: 52px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 17px; }
.ava-0 { background: #fef3c7; color: #92400e; border: 2px solid #f3d27a; }
.ava-1 { background: #e2e8f0; color: #334155; border: 2px solid #cbd5e1; }
.ava-2 { background: #ffedd5; color: #9a3412; border: 2px solid #fdba74; }
.ped-who { text-align: center; display: flex; flex-direction: column; gap: 4px; width: 100%; min-width: 0; }
.ped-who strong { font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ped-dept { font-size: 12px; color: var(--text-muted, #68758c); }
.ped-qual { display: inline-block; align-self: center; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 6px; background: #eef2ff; color: #3a59e8; }
.ped-qual.unknown { background: #fff4e5; color: #c05621; }
.ped-score { text-align: center; display: flex; flex-direction: column; gap: 3px; margin-top: auto; padding-top: 6px; }
.ped-score b { font-size: 26px; font-variant-numeric: tabular-nums; }
.ped-frac { font-size: 12px; color: var(--text-muted, #68758c); }

.rb-delta { font-size: 11px; font-weight: 700; }
.rb-delta.up, .d-sm.up { color: #0fa968; }
.rb-delta.down, .d-sm.down { color: #e5484d; }
.rb-delta.flat, .d-sm.flat { color: #94a3b8; }

.rb-chasing { list-style: none; margin: 16px 0 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
.rb-chasing li { display: grid; grid-template-columns: 28px 1.4fr 1fr 1.6fr auto; gap: 12px; align-items: center; padding: 9px 12px; border-radius: 9px; background: #f8f9fc; border: 1px solid #eef1f6; cursor: pointer; font-size: 13px; transition: .14s; }
.rb-chasing li:hover { background: #eef2ff; border-color: #c7d4ff; }
.ch-rank { font-weight: 800; color: var(--text-muted, #68758c); text-align: center; }
.ch-nm { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-dp { font-size: 12px; color: var(--text-muted, #68758c); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ch-bar { height: 8px; background: #e6eaf2; border-radius: 4px; overflow: hidden; }
.ch-bar i { display: block; height: 100%; border-radius: 4px; }
.ch-vl { font-weight: 700; font-variant-numeric: tabular-nums; white-space: nowrap; }

/* ДИСЦИПЛИНЫ */
.rb-disc-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 16px; }
.rb-disc { padding: 16px 18px; border-top: 3px solid var(--h); }
.rb-disc-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; margin-bottom: 12px; }
.rb-disc-head h4 { display: flex; align-items: center; gap: 8px; margin: 0; font-size: 15px; }
.rb-disc-list { list-style: none; margin: 0; padding: 0; }
.rb-disc-list li { display: grid; grid-template-columns: 26px 1fr auto; gap: 10px; align-items: center; padding: 9px 6px; border-bottom: 1px solid #f0f2f8; cursor: pointer; border-radius: 6px; }
.rb-disc-list li:last-child { border-bottom: none; }
.rb-disc-list li:hover { background: #f8faff; }
.rb-disc-empty { display: block !important; text-align: center; color: var(--text-muted, #68758c); font-size: 12px; padding: 18px !important; cursor: default !important; }
.disc-med { font-size: 15px; text-align: center; }
.disc-info { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.disc-nm { font-size: 13px; font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.disc-meta { display: flex; gap: 6px; align-items: center; font-size: 11px; color: var(--text-muted, #68758c); }
.disc-track { height: 6px; background: #eef1f6; border-radius: 3px; overflow: hidden; }
.disc-track i { display: block; height: 100%; border-radius: 3px; }
.disc-val { text-align: right; display: flex; flex-direction: column; gap: 2px; white-space: nowrap; }
.disc-val b { font-size: 14px; font-variant-numeric: tabular-nums; }
.disc-val em { font-style: normal; font-size: 11px; color: var(--text-muted, #68758c); }

/* ТАБЛИЦА */
.rb-scroll { width: 100%; overflow-x: auto; }
.rb-scroll.short { max-height: 300px; overflow-y: auto; }
.rb-table { width: 100%; border-collapse: collapse; min-width: 980px; }
.rb-table.mini { min-width: 600px; }
.rb-table th, .rb-table td { padding: 11px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; white-space: nowrap; }
.compact .rb-table th, .compact .rb-table td { padding: 7px 10px; font-size: 12px; }
.rb-table th { position: sticky; top: 0; z-index: 2; background: #f6f8fc; color: var(--text-muted, #68758c); font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; cursor: pointer; user-select: none; }
.rb-table th:hover { color: var(--text, #182338); }
.th-in { display: inline-flex; align-items: center; gap: 5px; }
.rb-table th .fa-sort { opacity: .35; font-size: 10px; }
.rb-table th .fa-sort.act { opacity: 1; color: var(--accent, #4c6fff); }
.rb-table tbody tr { cursor: pointer; transition: background .12s; }
.rb-table tbody tr:hover { background: #f5f8ff; }
.rb-table.mini tbody tr { cursor: default; }
.sticky { position: sticky; left: 0; background: #fff; z-index: 1; }
.rb-table tbody tr:hover .sticky { background: #f5f8ff; }
.rb-table th.sticky { z-index: 3; background: #f6f8fc; }
.num { text-align: right; }
.ava-xs { display: inline-grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; margin-right: 8px; font-size: 10px; font-weight: 800; background: #eef2ff; color: #3a59e8; vertical-align: middle; }
.frac-sm { display: block; font-style: normal; font-size: 10px; color: var(--text-muted, #68758c); }
.d-sm { display: block; font-size: 10px; font-weight: 700; }
.clip { max-width: 220px; overflow: hidden; text-overflow: ellipsis; }

.rb-tag { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.rb-tag.blue { background: #eef2ff; color: #3a59e8; }
.rb-tag.purple { background: #f4ecf7; color: #7d3c98; }
.rb-tag.warn { background: #fff4e5; color: #c05621; }
.rb-tag.gray { background: #f4f6fb; color: #475569; }

.rb-empty { text-align: center; color: var(--text-muted, #68758c); padding: 26px !important; font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 10px; }
.rb-empty.sm { padding: 16px !important; }
.rb-note { margin: 12px 0 0; font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; }

/* DRAWER */
.rb-drawer { position: fixed; inset: 0; background: rgba(15,23,42,.45); backdrop-filter: blur(2px); z-index: 1000; display: flex; justify-content: flex-end; }
.rb-dcard { width: min(920px, 100%); height: 100%; background: #f8f9fc; display: flex; flex-direction: column; box-shadow: -16px 0 40px rgba(15,23,42,.18); }
.rb-dhead { background: #fff; padding: 18px 22px; border-bottom: 1px solid var(--border, #e4e9f2); display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; }
.rb-dwho { display: flex; gap: 14px; align-items: center; }
.rb-dwho h3 { margin: 3px 0 5px; font-size: 20px; }
.rb-dava { width: 50px; height: 50px; border-radius: 50%; display: grid; place-items: center; font-weight: 800; font-size: 17px; background: #eef2ff; color: #3a59e8; flex-shrink: 0; }
.rb-dacts { display: flex; gap: 8px; align-items: center; }
.rb-close { width: 34px; height: 34px; border-radius: 9px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text-muted, #68758c); cursor: pointer; }
.rb-close:hover { background: #fdecec; color: #e5484d; border-color: #f8c9cb; }
.rb-dbody { flex: 1; padding: 18px 22px; overflow-y: auto; display: flex; flex-direction: column; gap: 16px; }
.rb-dkpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
.rb-dk { background: #fff; border: 1px solid var(--border, #e4e9f2); border-left: 3px solid #3b66f5; border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; }
.rb-dk span { display: inline-flex; align-items: center; gap: 6px; font-size: 10px; text-transform: uppercase; font-weight: 700; color: var(--text-muted, #68758c); }
.rb-dk strong { font-size: 19px; font-variant-numeric: tabular-nums; }
.rb-dk em { font-style: normal; font-size: 11px; color: var(--text-muted, #68758c); }
.rb-dbox { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 16px 18px; }
.rb-dbox h4 { display: flex; align-items: center; gap: 8px; margin: 0 0 12px; font-size: 14px; }
.rb-dbox h4 i { color: var(--accent, #4c6fff); }
.rb-spark { width: 100%; height: 125px; }
.sx { font-size: 8px; fill: #68758c; }
.rb-legend { display: flex; gap: 16px; margin-top: 8px; font-size: 11px; color: var(--text-muted, #68758c); }
.rb-legend span { display: inline-flex; align-items: center; gap: 6px; }
.rb-legend i { width: 10px; height: 10px; border-radius: 3px; }
.rb-dtabs { display: flex; gap: 8px; margin-bottom: 12px; }
.rb-dtabs button { display: inline-flex; align-items: center; gap: 7px; padding: 8px 14px; border-radius: 9px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text-muted, #68758c); font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }
.rb-dtabs button.active { background: var(--accent, #4c6fff); color: #fff; border-color: transparent; }
.rb-id { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #eef2ff; color: #3a59e8; font-size: 12px; font-weight: 700; text-decoration: none; }
a.rb-id:hover { background: #3a59e8; color: #fff; }

.rb-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 1200; display: flex; align-items: center; gap: 10px; background: #182338; color: #fff; padding: 11px 16px; border-radius: 12px; box-shadow: 0 12px 30px rgba(15,23,42,.25); font-size: 13px; }
.rb-toast > i { color: #34d399; }
.rb-undo { display: inline-flex; align-items: center; gap: 6px; background: rgba(255,255,255,.15); border: none; color: #fff; padding: 5px 10px; border-radius: 7px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.rb-undo:hover { background: var(--accent, #4c6fff); }
.rb-x { background: none; border: none; color: #cbd5e1; cursor: pointer; }

.pop-enter-active, .pop-leave-active { transition: .2s ease; }
.pop-enter-from, .pop-leave-to { opacity: 0; transform: translate(-50%, 10px); }
.slide-enter-active, .slide-leave-active { transition: opacity .2s; }
.slide-enter-active .rb-dcard, .slide-leave-active .rb-dcard { transition: transform .25s ease; }
.slide-enter-from, .slide-leave-to { opacity: 0; }
.slide-enter-from .rb-dcard, .slide-leave-to .rb-dcard { transform: translateX(36px); }

@media (max-width: 900px) {
  .rb-podium { grid-template-columns: 1fr; }
  .rb-ped.ped-0, .rb-ped.ped-1, .rb-ped.ped-2 { order: 0; }
  .rb-chasing li { grid-template-columns: 26px 1fr auto; }
  .ch-dp, .ch-bar { display: none; }
}
</style>