<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';
import { API } from '../api';
import { shortenProductsList } from '../productFormat';

const props = withDefaults(defineProps<{ canControl?: boolean; canApprove?: boolean }>(), {
  canControl: true, canApprove: true
});

async function api(path: string, init: RequestInit = {}): Promise<{ ok: boolean; data: any; message: string }> {
  try {
    const token = localStorage.getItem('crm_token') || '';
    const res = await fetch(`${API}${path}`, {
      ...init,
      headers: { ...(init.headers as any), ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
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

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const compact = (v: any) => {
  const n = Number(v) || 0;
  if (n >= 1e9) return (n / 1e9).toFixed(1).replace('.0', '') + ' млрд';
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace('.0', '') + ' млн';
  if (n >= 1e3) return Math.round(n / 1e3) + ' тыс';
  return String(n);
};
const formatShortList = (raw: any) => {
  const arr = shortenProductsList(raw);
  return arr.length ? arr.join(', ') : '—';
};
const pctOf = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const fmtDate = (s: string) => {
  if (!s) return '—';
  const d = new Date(String(s).includes('T') ? s : String(s).replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? '—' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const b24 = (type: string, id: any) => {
  const base = (localStorage.getItem('b24_portal_url') || '').trim().replace(/\/+$/, '');
  return base ? `${base}/crm/${type === 'deal' ? 'deal' : 'lead'}/details/${id}/` : '';
};
const csvCell = (v: any) => {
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

const TABS = [
  { key: 'overview', label: 'Обзор', icon: 'fa-gauge-high' },
  { key: 'auto', label: 'Автоутверждение', icon: 'fa-wand-magic-sparkles' },
  { key: 'links', label: 'Связи', icon: 'fa-link-slash' },
  { key: 'inn', label: 'ИНН по названию', icon: 'fa-magnifying-glass-location' },
  { key: 'issues', label: 'Проблемы', icon: 'fa-triangle-exclamation' }
] as const;
type TabKey = typeof TABS[number]['key'];

const tab = ref<TabKey>('overview');
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const loadedAt = ref('');
const search = ref('');
const density = ref<'cozy' | 'compact'>('cozy');

const links = ref<any>(null);
const dd = ref<any>(null);
const issues = ref<any>({ total: 0, details: {} });
const unmatched = ref<any[]>([]);
const ambiguous = ref<any[]>([]);
const innSug = ref<any[]>([]);
const sug = ref<any>({ mappings: [], base_products: [], decided: [], roles: [] });
const products = ref<any[]>([]);
const entity = ref<'deal' | 'lead'>('deal');
const limit = ref(100);

const linkModal = ref<{ row: any; productId: number | '' } | null>(null);
const toast = ref<{ text: string; undo?: () => void } | null>(null);
let toastTimer: any = null;
function say(text: string, undo?: () => void) {
  toast.value = { text, undo };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, undo ? 7000 : 3800);
}

const RULES_KEY = 'dq_auto_rules_v1';
const JOURNAL_KEY = 'dq_auto_journal_v1';
const rules = reactive({
  inn: false, innMin: 0.9,
  baseProduct: false, baseMin: 0.85,
  productCreate: false, productMinLen: 3,
  mapping: false, mappingMin: 0.95
});
const autoRunning = ref(false);
const dryRun = ref(false);
const journal = ref<any[]>([]);
let autoTimer: any = null;

function persistRules() { localStorage.setItem(RULES_KEY, JSON.stringify({ ...rules })); }
function persistJournal() { localStorage.setItem(JOURNAL_KEY, JSON.stringify(journal.value.slice(0, 200))); }
function logAction(kind: string, target: string, detail: string, dry: boolean) {
  journal.value = [{ ts: new Date().toISOString(), kind, target, detail, dry }, ...journal.value].slice(0, 200);
  persistJournal();
}

const numericField = (v: any) => /^\d+$/.test(String(v ?? '').trim());
const roleLabel = (r: string) => sug.value.roles?.find((x: any) => x.role === r)?.label || r;

const candidates = computed(() => ({
  inn: rules.inn ? innSug.value.filter(s => s.confidence >= rules.innMin) : [],
  baseProduct: rules.baseProduct ? sug.value.base_products.filter((b: any) => b.share >= rules.baseMin) : [],
  productCreate: rules.productCreate
    ? unmatched.value.filter(r => !numericField(r.product_field) && String(r.product_field || '').trim().length >= rules.productMinLen)
    : [],
  mapping: rules.mapping ? sug.value.mappings.filter((m: any) => m.confidence >= rules.mappingMin) : []
}));
const candidateTotal = computed(() =>
  candidates.value.inn.length + candidates.value.baseProduct.length +
  candidates.value.productCreate.length + candidates.value.mapping.length);

const L = computed(() => links.value?.leads || {});
const D = computed(() => links.value?.deals || {});
const coverage = computed(() => [
  { label: 'Лиды · база', v: L.value.with_base || 0, t: L.value.total || 0, hue: '#3b66f5' },
  { label: 'Лиды · продукт', v: L.value.with_product || 0, t: L.value.total || 0, hue: '#7c3aed' },
  { label: 'Сделки · база', v: D.value.with_base || 0, t: D.value.total || 0, hue: '#0fa968' },
  { label: 'Сделки · продукт', v: D.value.with_product || 0, t: D.value.total || 0, hue: '#d97706' },
  { label: 'Сделки · факт. продукт', v: D.value.with_actual_product || 0, t: D.value.total || 0, hue: '#0e9aa7' }
]);
const dealSources = computed(() => {
  const t = D.value.total || 0;
  return [
    { label: 'Своя сегментация', v: D.value.base_own_segment || 0, t, hue: '#0fa968' },
    { label: 'Через лид', v: D.value.base_via_lead || 0, t, hue: '#3b66f5' },
    { label: 'Через ИНН', v: D.value.base_via_inn || 0, t, hue: '#0e9aa7' },
    { label: 'Неоднозначно', v: D.value.base_ambiguous || 0, t, hue: '#d97706' },
    { label: 'Без базы', v: D.value.without_base || 0, t, hue: '#e5484d' }
  ];
});
const quotaPct = computed(() => pctOf(dd.value?.used_today || 0, dd.value?.daily_limit || 1));

const ISSUE_GROUPS = [
  { key: 'dealsNoInn', type: 'deal', title: 'Оплаченные сделки без ИНН', desc: 'Нельзя связать продажу с лидами ТМ и обогатить ОКВЭД.', fmt: (d: any) => `#${d.id} · ${money(d.amount)} ₽` },
  { key: 'dealsNoOkved', type: 'deal', title: 'Оплаченные сделки без ОКВЭД', desc: 'ИНН есть, Dadata ещё не обогатил или код не найден.', fmt: (d: any) => `#${d.id} · ИНН ${d.inn || '—'}` },
  { key: 'noBase', type: 'lead', title: 'Лиды в работе без базы', desc: 'Не заполнена сегментация — лид выпадает из конверсии баз.', fmt: (l: any) => `#${l.id}` },
  { key: 'noManager', type: 'lead', title: 'Лиды без ответственного', desc: 'Некому атрибутировать активность.', fmt: (l: any) => `#${l.id}` },
  { key: 'productMismatch', type: 'deal', title: 'Поле «Продукт» расходится с товарами', desc: 'Кросс определяется по товарам, поле в карточке не обновили.', fmt: (d: any) => `#${d.id}: «${d.product_field}» ≠ ${formatShortList(d.products_list)}` },
  { key: 'ambiguousInn', type: '', title: 'Неоднозначная связь по ИНН', desc: 'Сделка без прямой связи, на ИНН несколько лидов. Выручка не распределяется.', fmt: (d: any) => `ИНН ${d.inn}: ${d.deals_count} сделок / ${d.leads_count} лидов` },
  { key: 'callsNoOwner', type: '', title: 'Звонки без связи с лидом/сделкой', desc: 'Владелец — контакт, компания или не указан. В наборах учтены, в конверсии баз — нет.', fmt: (c: any) => `#${c.id} · ${c.owner_type || 'без владельца'}` },
  { key: 'unknownQualification', type: '', title: 'Квалификация не подтверждена', desc: 'Применён порог 45 сек, расчёт разговоров помечен неполным.', fmt: (u: any) => u.login },
  { key: 'dealsNoProducts', type: 'deal', title: 'Товары не загружены', desc: 'Временное: позиции догрузятся. Кросс по ним не определён.', fmt: (d: any) => `#${d.id} · ${money(d.amount)} ₽` },
  { key: 'deadCompanies', type: 'lead', title: 'Лиды в работе на мёртвые компании', desc: 'Ликвидация или банкротство по ЕГРЮЛ — качество базы, не работа менеджера.', fmt: (l: any) => `#${l.id} · ${l.company_name || l.inn}` },
  { key: 'basesNoProduct', type: '', title: 'Базы без основного продукта', desc: 'Кросс-продажи по ним не определяются.', fmt: (b: any) => b.name }
];
const activeIssues = computed(() => ISSUE_GROUPS.filter(g => (issues.value.details?.[g.key] || []).length > 0));

const filteredUnmatched = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return unmatched.value;
  return unmatched.value.filter(r => [r.id, r.product_field, r.manager_name, r.products_list].some(v => String(v ?? '').toLowerCase().includes(q)));
});
const filteredAmbiguous = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return ambiguous.value;
  return ambiguous.value.filter(r => [r.id, r.inn, r.company_title].some(v => String(v ?? '').toLowerCase().includes(q)));
});
const filteredInn = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return innSug.value;
  return innSug.value.filter(r => [r.entity_id, r.entity_title, r.suggested_inn, r.company_name].some(v => String(v ?? '').toLowerCase().includes(q)));
});

async function load(silent = false) {
  if (!silent) loading.value = true;
  const [st, ap, is, un, am, inn, sg, pr] = await Promise.all([
    api('/entity-links/status'), api('/autopilot'), api('/data-issues'),
    api(`/entity-links/unmatched?entity=${entity.value}&limit=${limit.value}`),
    api(`/entity-links/ambiguous?limit=${limit.value}`),
    api(`/inn-suggestions?status=pending&limit=${limit.value}`),
    api('/suggestions'), api('/products')
  ]);
  if (!st.ok) { error.value = st.message; links.value = null; loading.value = false; return; }
  error.value = '';
  links.value = st.data;
  if (ap.ok) dd.value = ap.data?.dadata || null;
  if (is.ok) issues.value = is.data;
  unmatched.value = un.ok && Array.isArray(un.data) ? un.data : [];
  ambiguous.value = am.ok && Array.isArray(am.data) ? am.data : [];
  innSug.value = inn.ok && Array.isArray(inn.data) ? inn.data : [];
  if (sg.ok && sg.data?.mappings) sug.value = { ...sg.data, decided: sg.data.decided || [] };
  products.value = pr.ok && Array.isArray(pr.data) ? pr.data : [];
  loadedAt.value = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  loading.value = false;
}

async function runLinks() {
  busy.value = true;
  const res = await api('/sync-entity-links?leadProducts=300&nameMatch=200');
  busy.value = false;
  if (!res.ok) return say(res.message);
  say('Пересчёт связей запущен. Обновляю через 12 секунд…');
  setTimeout(() => load(true), 12000);
}

async function recalc() {
  busy.value = true;
  const res = await api('/calculate-daily-stats');
  busy.value = false;
  say(res.ok ? 'Агрегаты пересчитаны' : 'Пересчёт недоступен: ' + res.message);
}

async function createProduct(row: any, silent = false) {
  const name = String(row.product_field || '').trim();
  if (!name) return false;
  const res = await api('/products', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name })
  });
  if (!res.ok) { if (!silent) say(res.message); return false; }
  if (!silent) { say(`Продукт «${name}» создан`); await load(true); }
  return true;
}

async function confirmLink() {
  const m = linkModal.value;
  if (!m || !m.productId) return;
  const bitrixId = Number(String(m.row.product_field).trim());
  busy.value = true;
  const res = await api(`/products/${m.productId}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bitrix_id: bitrixId })
  });
  busy.value = false;
  if (!res.ok) return say(res.message);
  linkModal.value = null;
  say(`Bitrix ID ${bitrixId} закреплён за продуктом`);
  await api('/sync-entity-links?leadProducts=0&nameMatch=0');
  setTimeout(() => load(true), 6000);
}

async function decideInn(id: number, action: 'apply' | 'dismiss', silent = false) {
  const snapshot = [...innSug.value];
  const res = await api(`/inn-suggestions/${id}/${action}`, { method: 'POST' });
  if (!res.ok) { if (!silent) say(res.message); return false; }
  innSug.value = innSug.value.filter(s => s.id !== id);
  if (!silent) {
    say(res.data.message || 'Готово', action === 'dismiss'
      ? () => { innSug.value = snapshot; say('Список восстановлен'); } : undefined);
  }
  return true;
}

async function decideSug(kind: 'mapping' | 'base-product', id: number, action: 'apply' | 'dismiss', silent = false) {
  const key = kind === 'mapping' ? 'mappings' : 'base_products';
  const list = sug.value[key] as any[];
  const idx = list.findIndex(x => x.id === id);
  if (idx < 0) return false;
  const item = list[idx];
  const snapshot = [...list];
  const res = await api(`/suggestions/${kind}/${id}/${action}`, { method: 'POST' });
  if (!res.ok) { if (!silent) say(res.message); return false; }
  list.splice(idx, 1);
  sug.value.decided = [{ ...item, status: action === 'apply' ? 'applied' : 'dismissed', decided_at: new Date().toISOString(), decided_by: 'вы' }, ...(sug.value.decided || [])].slice(0, 40);
  if (!silent) say(action === 'apply' ? 'Применено' : 'Отклонено', () => { sug.value[key] = snapshot; say('Список восстановлен'); });
  return true;
}

async function runAuto(manual = false) {
  if (busy.value) return;
  const c = candidates.value;
  const total = c.inn.length + c.baseProduct.length + c.productCreate.length + c.mapping.length;
  if (!total) { if (manual) say('Под правила ничего не подходит'); return; }
  busy.value = true;
  let done = 0;
  const dry = dryRun.value;

  for (const s of c.inn) {
    if (dry) { logAction('ИНН', `${s.entity_type} #${s.entity_id}`, `${s.suggested_inn} · ${Math.round(s.confidence * 100)}%`, true); done++; continue; }
    if (await decideInn(s.id, 'apply', true)) { logAction('ИНН', `${s.entity_type} #${s.entity_id}`, `${s.suggested_inn} · ${s.company_name}`, false); done++; }
  }
  for (const b of c.baseProduct) {
    if (dry) { logAction('Продукт базы', b.base_name, `${b.product_name} · ${Math.round(b.share * 100)}%`, true); done++; continue; }
    if (await decideSug('base-product', b.id, 'apply', true)) { logAction('Продукт базы', b.base_name, `${b.product_name} · ${Math.round(b.share * 100)}%`, false); done++; }
  }
  for (const r of c.productCreate) {
    if (dry) { logAction('Новый продукт', String(r.product_field), `из ${entity.value} #${r.id}`, true); done++; continue; }
    if (await createProduct(r, true)) { logAction('Новый продукт', String(r.product_field), `из ${entity.value} #${r.id}`, false); done++; }
  }
  for (const m of c.mapping) {
    if (dry) { logAction('Соответствие', roleLabel(m.role), `${m.source_code} · ${Math.round(m.confidence * 100)}%`, true); done++; continue; }
    if (await decideSug('mapping', m.id, 'apply', true)) { logAction('Соответствие', roleLabel(m.role), m.source_code, false); done++; }
  }

  busy.value = false;
  if (dry) { say(`Предпросмотр: ${done} действий. Ничего не применено.`); return; }
  if (done) {
    await api('/sync-entity-links?leadProducts=0&nameMatch=0');
    await api('/calculate-daily-stats');
    say(`Автоутверждено: ${done}. Связи и агрегаты пересчитаны.`);
  }
  await load(true);
}

function toggleAuto() {
  if (!props.canControl) return say('Управлять автоутверждением может только директор');
  autoRunning.value = !autoRunning.value;
  clearInterval(autoTimer);
  if (autoRunning.value) {
    persistRules();
    say('Автоутверждение включено — проход каждые 60 секунд');
    runAuto();
    autoTimer = setInterval(() => runAuto(), 60000);
  } else {
    say('Автоутверждение остановлено');
  }
}

function clearJournal() {
  const snap = [...journal.value];
  journal.value = []; persistJournal();
  say('Журнал очищен', () => { journal.value = snap; persistJournal(); say('Журнал восстановлен'); });
}

function exportCurrent() {
  if (tab.value === 'links') {
    let csv = 'Тип;ID;Поле «Продукт»;Товары;Менеджер;Дата;Сумма\n';
    filteredUnmatched.value.forEach(r => { csv += [entity.value === 'deal' ? 'Сделка' : 'Лид', r.id, r.product_field, formatShortList(r.products_list), r.manager_name, fmtDate(r.created_at), r.amount || ''].map(csvCell).join(';') + '\n'; });
    csv += '\nТип;ID;ИНН;Компания;Баз на ИНН\n';
    filteredAmbiguous.value.forEach(r => { csv += [r.entity_type, r.id, r.inn, r.company_title, r.bases_count].map(csvCell).join(';') + '\n'; });
    return download(csv, 'Связи_проблемы.csv');
  }
  if (tab.value === 'inn') {
    let csv = 'Тип;ID;Название в CRM;ИНН;Компания;Уверенность %;Основание\n';
    filteredInn.value.forEach(s => { csv += [s.entity_type, s.entity_id, s.entity_title, s.suggested_inn, s.company_name, Math.round(s.confidence * 100), s.reason].map(csvCell).join(';') + '\n'; });
    return download(csv, 'ИНН_по_названию.csv');
  }
  if (tab.value === 'issues') {
    let csv = 'Проверка;Запись\n';
    activeIssues.value.forEach(g => { (issues.value.details[g.key] || []).forEach((i: any) => { csv += [g.title, g.fmt(i)].map(csvCell).join(';') + '\n'; }); });
    return download(csv, 'Проблемы_данных.csv');
  }
  if (tab.value === 'auto') {
    let csv = 'Когда;Тип;Объект;Детали;Предпросмотр\n';
    journal.value.forEach(j => { csv += [fmtDate(j.ts), j.kind, j.target, j.detail, j.dry ? 'да' : 'нет'].map(csvCell).join(';') + '\n'; });
    return download(csv, 'Журнал_автоутверждения.csv');
  }
  let csv = 'Показатель;Значение;Всего;Доля %\n';
  coverage.value.forEach(b => { csv += [b.label, b.v, b.t, pctOf(b.v, b.t)].map(csvCell).join(';') + '\n'; });
  csv += '\nИсточник базы сделки;Сделок;Доля %\n';
  dealSources.value.forEach(s => { csv += [s.label, s.v, pctOf(s.v, s.t)].map(csvCell).join(';') + '\n'; });
  download(csv, 'Качество_данных.csv');
}

function setTab(t: TabKey) { tab.value = t; search.value = ''; }
function setEntity(e: 'deal' | 'lead') { entity.value = e; load(true); }

onMounted(() => {
  try { Object.assign(rules, JSON.parse(localStorage.getItem(RULES_KEY) || '{}')); } catch {}
  try { journal.value = JSON.parse(localStorage.getItem(JOURNAL_KEY) || '[]'); } catch { journal.value = []; }
  load();
});
onUnmounted(() => { clearInterval(autoTimer); clearTimeout(toastTimer); });
</script>

<template>
  <div class="dq" :class="density">
    <!-- ШАПКА -->
    <header class="dq-header">
      <div>
        <h2><i class="fas fa-shield-halved"></i> Качество данных</h2>
        <p>Обогащение из Dadata, заполненность связей «база / продукт» и разбор спорных карточек</p>
      </div>
      <div class="dq-actions">
        <span class="dq-stamp" :class="{ bad: error }">
          <span class="dot"></span>{{ error ? 'Нет данных' : 'Данные CRM' }}
          <template v-if="loadedAt"> · {{ loadedAt }}</template>
        </span>
        <button class="dq-btn" @click="density = density === 'cozy' ? 'compact' : 'cozy'">
          <i class="fas fa-layer-group"></i> {{ density === 'cozy' ? 'Плотно' : 'Обычно' }}
        </button>
        <button class="dq-btn" @click="load()" :disabled="loading">
          <i class="fas fa-rotate" :class="{ spin: loading }"></i> Обновить
        </button>
        <button class="dq-btn success" @click="exportCurrent">
          <i class="fas fa-file-export"></i> CSV
        </button>
      </div>
    </header>

    <!-- KPI СВОДКА -->
    <div class="dq-kpis">
      <div class="dq-kpi">
        <span>Лидов / с базой</span>
        <strong>{{ compact(L.total) }}</strong>
        <em class="c-blue">{{ pctOf(L.with_base, L.total) }}% · {{ money(L.with_base) }}</em>
      </div>
      <div class="dq-kpi">
        <span>Сделок / с базой</span>
        <strong>{{ compact(D.total) }}</strong>
        <em class="c-green">{{ pctOf(D.with_base, D.total) }}% · {{ money(D.with_base) }}</em>
      </div>
      <div class="dq-kpi">
        <span>Квота Dadata</span>
        <strong class="c-teal">{{ quotaPct }}%</strong>
        <em>{{ money(dd?.used_today) }} / {{ money(dd?.daily_limit) }}</em>
      </div>
      <div class="dq-kpi" :class="{ warn: (issues.total || 0) > 0 }">
        <span>Проблем данных</span>
        <strong class="c-red">{{ money(issues.total) }}</strong>
        <em>{{ activeIssues.length }} проверок сработало</em>
      </div>
      <div class="dq-kpi" :class="{ ok: autoRunning }">
        <span>Автоутверждение</span>
        <strong :class="autoRunning ? 'c-green' : 'c-muted'">{{ autoRunning ? 'ВКЛ' : 'ВЫКЛ' }}</strong>
        <em>{{ candidateTotal }} подходит под правила</em>
      </div>
    </div>

    <div v-if="error" class="dq-banner err">
      <i class="fas fa-circle-exclamation"></i><span>{{ error }}</span>
      <button class="dq-btn sm" @click="load()">Повторить</button>
    </div>

    <!-- ПАНЕЛЬ ДЕЙСТВИЙ -->
    <section class="dq-card dq-rail">
      <div class="dq-rail-left">
        <button class="dq-btn primary" @click="runLinks" :disabled="busy">
          <i class="fas fa-arrows-rotate" :class="{ spin: busy }"></i> Пересчитать связи
        </button>
        <button class="dq-btn" @click="recalc" :disabled="busy || !props.canControl">
          <i class="fas fa-calculator"></i> Пересчитать агрегаты
        </button>
        <span class="dq-muted">Автопересчёт связей идёт в фоне каждые 10 мин</span>
      </div>
      <label class="dq-limit">
        <span>Строк в списках</span>
        <select class="dq-input" v-model.number="limit" @change="load(true)">
          <option :value="50">50</option>
          <option :value="100">100</option>
          <option :value="300">300</option>
          <option :value="500">500</option>
        </select>
      </label>
    </section>

    <!-- ВКЛАДКИ -->
    <nav class="dq-tabs">
      <button v-for="t in TABS" :key="t.key" :class="{ active: tab === t.key }" @click="setTab(t.key)">
        <i class="fas" :class="t.icon"></i> {{ t.label }}
        <span v-if="t.key === 'links'" class="dq-cnt">{{ unmatched.length + ambiguous.length }}</span>
        <span v-if="t.key === 'inn'" class="dq-cnt">{{ innSug.length }}</span>
        <span v-if="t.key === 'issues'" class="dq-cnt">{{ issues.total }}</span>
        <span v-if="t.key === 'auto' && autoRunning" class="dq-cnt live">ON</span>
      </button>
    </nav>

    <!-- ОБЗОР -->
    <section v-if="tab === 'overview'" class="dq-grid2">
      <div class="dq-card">
        <h3><i class="fas fa-chart-simple"></i> Заполненность связей</h3>
        <div class="dq-bars">
          <div v-for="b in coverage" :key="b.label" class="dq-bar">
            <span class="bl">{{ b.label }}</span>
            <span class="bt"><i :style="{ width: pctOf(b.v, b.t) + '%', background: b.hue }"></i></span>
            <span class="bv">{{ money(b.v) }}</span>
            <span class="bp" :style="{ color: b.hue }">{{ pctOf(b.v, b.t) }}%</span>
          </div>
        </div>
        <p class="dq-note">Резолв идёт по всей базе автоматически — здесь показан фактический охват.</p>
      </div>

      <div class="dq-card">
        <h3><i class="fas fa-code-branch"></i> Откуда база у сделки</h3>
        <div class="dq-srcs">
          <div v-for="s in dealSources" :key="s.label" class="dq-src">
            <div class="src-top">
              <span class="src-name"><i :style="{ background: s.hue }"></i>{{ s.label }}</span>
              <strong>{{ money(s.v) }} <small class="dq-muted">({{ pctOf(s.v, s.t) }}%)</small></strong>
            </div>
            <div class="src-track"><i :style="{ width: pctOf(s.v, s.t) + '%', background: s.hue }"></i></div>
          </div>
        </div>
      </div>

      <div class="dq-card wide">
        <h3><i class="fas fa-robot"></i> Что идёт автоматом, а что требует решения</h3>
        <div class="dq-automap">
          <div class="am-col ok">
            <h4><i class="fas fa-circle-check"></i> Идёт само, утверждать не нужно</h4>
            <ul>
              <li>База лида из сегментации</li>
              <li>База сделки: своя сегментация → лид → звонки / ИНН (если база одна)</li>
              <li>Продукт из поля «Продукт» и массива «Продукт: Тариф»</li>
              <li>Фактический продукт по доминирующей товарной строке</li>
              <li>Имена ответственных и названия ОКВЭД</li>
              <li>Обогащение компаний из Dadata по ИНН</li>
            </ul>
          </div>
          <div class="am-col warn">
            <h4><i class="fas fa-toggle-on"></i> Можно автоматизировать по правилу</h4>
            <ul>
              <li>ИНН при точном совпадении названия и головной организации</li>
              <li>Основной продукт базы при доминировании выше порога</li>
              <li>Создание продукта из текстового значения поля</li>
              <li>Соответствие статуса при высокой уверенности</li>
            </ul>
            <button class="dq-btn primary sm" @click="setTab('auto')">Настроить правила <i class="fas fa-arrow-right"></i></button>
          </div>
          <div class="am-col bad">
            <h4><i class="fas fa-hand"></i> Только руками</h4>
            <ul>
              <li>Несколько баз на один ИНН — выручку нельзя приписать каждой</li>
              <li>Числовой Bitrix ID: какому продукту он соответствует</li>
              <li>Частичное совпадение названия компании</li>
              <li>Смена уже утверждённой формулы метрики</li>
            </ul>
          </div>
        </div>
      </div>
    </section>

    <!-- АВТОУТВЕРЖДЕНИЕ -->
    <section v-else-if="tab === 'auto'" class="dq-stack">
      <div class="dq-card">
        <div class="dq-card-head">
          <h3><i class="fas fa-wand-magic-sparkles"></i> Правила автоутверждения</h3>
          <div class="dq-head-acts">
            <label class="dq-chk"><input type="checkbox" v-model="dryRun" /><span>Предпросмотр (ничего не применять)</span></label>
            <button class="dq-btn sm" @click="runAuto(true)" :disabled="busy"><i class="fas fa-play"></i> Проход сейчас</button>
            <button :class="['dq-btn', 'sm', autoRunning ? 'danger' : 'success']" @click="toggleAuto" :disabled="!props.canControl">
              <i :class="autoRunning ? 'fas fa-stop' : 'fas fa-power-off'"></i> {{ autoRunning ? 'Остановить' : 'Включить' }}
            </button>
          </div>
        </div>
        <p class="dq-note">Автомат применяет только однозначные предложения выше заданного порога и фиксирует каждое действие в журнале ниже.</p>

        <div class="dq-rules">
          <div class="dq-rule" :class="{ on: rules.inn }">
            <label class="rule-head">
              <input type="checkbox" v-model="rules.inn" @change="persistRules" />
              <span class="rn">ИНН по названию компании</span>
              <span class="dq-tag blue">{{ candidates.inn.length }}</span>
            </label>
            <p class="rd">Точное совпадение названия, головная организация. Меняет связь продажи с компанией.</p>
            <label class="rslider">
              <span>Уверенность ≥ <strong>{{ Math.round(rules.innMin * 100) }}%</strong></span>
              <input type="range" min="0.6" max="1" step="0.05" v-model.number="rules.innMin" @change="persistRules" />
            </label>
          </div>

          <div class="dq-rule" :class="{ on: rules.baseProduct }">
            <label class="rule-head">
              <input type="checkbox" v-model="rules.baseProduct" @change="persistRules" />
              <span class="rn">Основной продукт базы</span>
              <span class="dq-tag blue">{{ candidates.baseProduct.length }}</span>
            </label>
            <p class="rd">Продукт доминирует по сумме товаров. Влияет на определение кросс-продаж.</p>
            <label class="rslider">
              <span>Доля суммы ≥ <strong>{{ Math.round(rules.baseMin * 100) }}%</strong></span>
              <input type="range" min="0.5" max="1" step="0.05" v-model.number="rules.baseMin" @change="persistRules" />
            </label>
          </div>

          <div class="dq-rule" :class="{ on: rules.productCreate }">
            <label class="rule-head">
              <input type="checkbox" v-model="rules.productCreate" @change="persistRules" />
              <span class="rn">Создавать продукт из поля</span>
              <span class="dq-tag blue">{{ candidates.productCreate.length }}</span>
            </label>
            <p class="rd">Только текстовые значения. Числовые ID остаются на ручное сопоставление.</p>
            <label class="rslider">
              <span>Мин. длина названия: <strong>{{ rules.productMinLen }}</strong></span>
              <input type="range" min="2" max="12" step="1" v-model.number="rules.productMinLen" @change="persistRules" />
            </label>
          </div>

          <div class="dq-rule danger" :class="{ on: rules.mapping }">
            <label class="rule-head">
              <input type="checkbox" v-model="rules.mapping" @change="persistRules" />
              <span class="rn">Соответствия статусов</span>
              <span class="dq-tag red">{{ candidates.mapping.length }}</span>
            </label>
            <p class="rd"><strong>Меняет формулу метрик в рейтингах.</strong> Включайте только при полной уверенности.</p>
            <label class="rslider">
              <span>Уверенность ≥ <strong>{{ Math.round(rules.mappingMin * 100) }}%</strong></span>
              <input type="range" min="0.8" max="1" step="0.05" v-model.number="rules.mappingMin" @change="persistRules" />
            </label>
          </div>
        </div>
      </div>

      <div class="dq-card">
        <div class="dq-card-head">
          <h3><i class="fas fa-clock-rotate-left"></i> Журнал автоутверждения ({{ journal.length }})</h3>
          <button class="dq-btn sm" @click="clearJournal" :disabled="!journal.length"><i class="fas fa-eraser"></i> Очистить</button>
        </div>
        <div class="dq-scroll short">
          <table class="dq-table">
            <thead><tr><th>Когда</th><th>Тип</th><th>Объект</th><th>Детали</th><th>Режим</th></tr></thead>
            <tbody>
              <tr v-if="!journal.length"><td colspan="5" class="dq-empty">Действий пока не было</td></tr>
              <tr v-for="(j, i) in journal" :key="i">
                <td class="dq-muted">{{ fmtDate(j.ts) }}</td>
                <td><span class="dq-tag blue">{{ j.kind }}</span></td>
                <td class="clip"><strong>{{ j.target }}</strong></td>
                <td class="dq-muted clip">{{ j.detail }}</td>
                <td><span class="dq-tag" :class="j.dry ? 'warn' : 'ok'">{{ j.dry ? 'предпросмотр' : 'применено' }}</span></td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- СВЯЗИ -->
    <section v-else-if="tab === 'links'" class="dq-stack">
      <div class="dq-card">
        <div class="dq-card-head">
          <h3><i class="fas fa-link-slash"></i> Поле «Продукт» не сопоставлено ({{ unmatched.length }})</h3>
          <div class="dq-seg">
            <button :class="{ active: entity === 'deal' }" @click="setEntity('deal')">Сделки</button>
            <button :class="{ active: entity === 'lead' }" @click="setEntity('lead')">Лиды</button>
          </div>
        </div>
        <div class="dq-search-box">
          <i class="fas fa-magnifying-glass"></i>
          <input v-model="search" type="text" placeholder="Поиск по ID, значению поля, менеджеру…" />
        </div>
        <div class="dq-scroll">
          <table class="dq-table">
            <thead>
              <tr>
                <th>ID</th>
                <th>Значение поля</th>
                <th v-if="entity === 'deal'">Товары</th>
                <th>Менеджер</th>
                <th v-if="entity === 'deal'" class="num">Сумма</th>
                <th style="width: 210px;">Действие</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!filteredUnmatched.length"><td :colspan="entity === 'deal' ? 6 : 4" class="dq-empty">Всё сопоставлено</td></tr>
              <tr v-for="r in filteredUnmatched" :key="r.id">
                <td>
                  <a v-if="b24(entity, r.id)" :href="b24(entity, r.id)" target="_blank" rel="noopener" class="dq-id">#{{ r.id }}</a>
                  <span v-else class="dq-id">#{{ r.id }}</span>
                </td>
                <td>
                  <code class="dq-code">{{ r.product_field }}</code>
                  <span v-if="numericField(r.product_field)" class="dq-tag blue" style="margin-left: 6px;">ID каталога</span>
                </td>
                <td v-if="entity === 'deal'" class="clip dq-muted" :title="r.products_list">{{ formatShortList(r.products_list) }}</td>
                <td class="dq-muted">{{ r.manager_name || '—' }}</td>
                <td v-if="entity === 'deal'" class="num c-green" style="font-weight: 700;">{{ r.amount ? money(r.amount) + ' ₽' : '—' }}</td>
                <td>
                  <div class="dq-row-acts">
                    <button class="dq-btn success sm" @click="createProduct(r)" :disabled="busy || numericField(r.product_field)">
                      <i class="fas fa-plus"></i> Создать
                    </button>
                    <button v-if="numericField(r.product_field)" class="dq-btn sm" @click="linkModal = { row: r, productId: '' }">
                      <i class="fas fa-link"></i> По ID
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="dq-card">
        <h3><i class="fas fa-code-branch"></i> Несколько баз на один ИНН ({{ ambiguous.length }})</h3>
        <p class="dq-note">База не проставляется автоматически, чтобы не дублировать выручку на разные базы одной компании.</p>
        <div class="dq-scroll">
          <table class="dq-table">
            <thead><tr><th>Тип</th><th>ID</th><th>ИНН</th><th>Компания</th><th class="num">Баз</th><th class="num">Сумма</th></tr></thead>
            <tbody>
              <tr v-if="!filteredAmbiguous.length"><td colspan="6" class="dq-empty">Неоднозначных связей нет</td></tr>
              <tr v-for="r in filteredAmbiguous" :key="r.entity_type + r.id">
                <td><span class="dq-tag" :class="r.entity_type === 'deal' ? 'ok' : 'purple'">{{ r.entity_type === 'deal' ? 'Сделка' : 'Лид' }}</span></td>
                <td>
                  <a v-if="b24(r.entity_type, r.id)" :href="b24(r.entity_type, r.id)" target="_blank" rel="noopener" class="dq-id">#{{ r.id }}</a>
                  <span v-else class="dq-id">#{{ r.id }}</span>
                </td>
                <td class="mono">{{ r.inn || '—' }}</td>
                <td class="clip">{{ r.company_title || '—' }}</td>
                <td class="num"><span class="dq-tag warn">{{ r.bases_count }}</span></td>
                <td class="num c-green" style="font-weight: 700;">{{ r.amount ? money(r.amount) + ' ₽' : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- ИНН ПО НАЗВАНИЮ -->
    <section v-else-if="tab === 'inn'" class="dq-card">
      <h3><i class="fas fa-magnifying-glass-location"></i> ИНН найден по названию ({{ innSug.length }})</h3>
      <p class="dq-note">Dadata ищет головную организацию по названию карточки. После подстановки обогащение подтянет ОКВЭД, регион, статус и ЛПР.</p>
      <div class="dq-search-box">
        <i class="fas fa-magnifying-glass"></i>
        <input v-model="search" type="text" placeholder="Поиск по названию, ИНН, ID…" />
      </div>
      <div class="dq-cards">
        <article v-for="s in filteredInn" :key="s.id" class="dq-sg">
          <div class="sg-top">
            <span class="dq-tag" :class="s.entity_type === 'deal' ? 'ok' : 'purple'">{{ s.entity_type === 'deal' ? 'Сделка' : 'Лид' }}</span>
            <a v-if="b24(s.entity_type, s.entity_id)" :href="b24(s.entity_type, s.entity_id)" target="_blank" rel="noopener" class="dq-id">#{{ s.entity_id }}</a>
            <span v-else class="dq-id">#{{ s.entity_id }}</span>
            <span v-if="rules.inn && s.confidence >= rules.innMin" class="dq-tag warn">под автоправило</span>
          </div>
          <div class="sg-title">{{ s.entity_title || '—' }}</div>
          <div class="sg-found">
            <code class="dq-code">{{ s.suggested_inn }}</code>
            <span>{{ s.company_name }}</span>
          </div>
          <div class="sg-conf">
            <span class="cbar"><i :style="{ width: Math.round(s.confidence * 100) + '%' }" :class="{ hi: s.confidence >= rules.innMin }"></i></span>
            <strong>{{ Math.round(s.confidence * 100) }}%</strong>
          </div>
          <p class="sg-why">{{ s.reason }}</p>
          <div class="sg-acts">
            <button class="dq-btn success sm" @click="decideInn(s.id, 'apply')" :disabled="busy || !props.canApprove">
              <i class="fas fa-check"></i> Подставить
            </button>
            <button class="dq-btn sm" @click="decideInn(s.id, 'dismiss')" :disabled="busy || !props.canApprove">Отклонить</button>
          </div>
        </article>
        <div v-if="!filteredInn.length" class="dq-empty"><i class="fas fa-circle-check c-green"></i> Предложений нет</div>
      </div>
    </section>

    <!-- ПРОБЛЕМЫ -->
    <section v-else class="dq-stack">
      <div v-if="!activeIssues.length" class="dq-card">
        <div class="dq-empty"><i class="fas fa-circle-check c-green"></i> Проблем не обнаружено</div>
      </div>
      <div v-for="g in activeIssues" :key="g.key" class="dq-card dq-issue-card">
        <h3><i class="fas fa-triangle-exclamation c-amber"></i> {{ g.title }} ({{ issues.details[g.key].length }})</h3>
        <p class="dq-note">{{ g.desc }}</p>
        <div class="dq-ichips">
          <template v-for="(i, k) in issues.details[g.key]" :key="k">
            <a v-if="g.type && b24(g.type, i.id)" :href="b24(g.type, i.id)" target="_blank" rel="noopener" class="dq-ichip link">{{ g.fmt(i) }}</a>
            <span v-else class="dq-ichip">{{ g.fmt(i) }}</span>
          </template>
        </div>
      </div>
      <p class="dq-note">Показаны первые 50 записей каждой проверки. Список «товары не загружены» уменьшается по мере синхронизации.</p>
    </section>

    <!-- МОДАЛКА ПРИВЯЗКИ BITRIX ID -->
    <transition name="pop">
      <div v-if="linkModal" class="dq-overlay" @click.self="linkModal = null">
        <div class="dq-modal">
          <h3>Связать Bitrix ID <code class="dq-code">{{ linkModal.row.product_field }}</code> с продуктом</h3>
          <p class="dq-note">ID запишется в справочник. Все карточки с этим значением поля сопоставятся при пересчёте.</p>
          <select class="dq-input" v-model="linkModal.productId">
            <option value="">— выберите продукт —</option>
            <option v-for="p in products" :key="p.id" :value="p.id">{{ p.name }}{{ p.bitrix_id ? ` (ID ${p.bitrix_id})` : '' }}</option>
          </select>
          <div class="dq-modal-acts">
            <button class="dq-btn success" @click="confirmLink" :disabled="!linkModal.productId || busy">Закрепить</button>
            <button class="dq-btn" @click="linkModal = null">Отмена</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="pop">
      <div v-if="toast" class="dq-toast">
        <i class="fas fa-circle-info"></i><span>{{ toast.text }}</span>
        <button v-if="toast.undo" class="dq-undo" @click="toast.undo(); toast = null"><i class="fas fa-rotate-left"></i> Отменить</button>
        <button class="dq-x" @click="toast = null"><i class="fas fa-xmark"></i></button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.dq { width: 100%; font-family: var(--font, Arial, sans-serif); color: var(--text, #182338); display: flex; flex-direction: column; gap: 16px; }
.spin { animation: sp 1s linear infinite; } @keyframes sp { to { transform: rotate(360deg); } }
.mono { font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; }

.c-blue { color: #3b66f5; } .c-green { color: #0fa968; } .c-teal { color: #0e9aa7; }
.c-red { color: #e5484d; } .c-amber { color: #d97706; } .c-muted { color: var(--text-muted, #68758c); }
.dq-muted { color: var(--text-muted, #68758c); font-size: 12px; }

.dq-header { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.dq-header h2 { display: flex; align-items: center; gap: 10px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.dq-header h2 i { color: var(--accent, #4c6fff); }
.dq-header p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); }
.dq-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }

.dq-stamp { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; padding: 7px 12px; border-radius: 999px; background: #e7f7ef; color: #0d7a4d; border: 1px solid #b8e6cf; }
.dq-stamp.bad { background: #fdecec; color: #c93a3f; border-color: #f8c9cb; }
.dq-stamp .dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; }

.dq-btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text, #182338); font: inherit; font-size: 13px; font-weight: 600; cursor: pointer; transition: .15s; white-space: nowrap; }
.dq-btn:hover:not(:disabled) { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); background: #eef2ff; }
.dq-btn:disabled { opacity: .5; cursor: not-allowed; }
.dq-btn.primary { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; }
.dq-btn.primary:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.dq-btn.success { background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; border-color: transparent; }
.dq-btn.success:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.dq-btn.danger { background: linear-gradient(135deg, #e5484d, #c93a3f); color: #fff; border-color: transparent; }
.dq-btn.danger:hover:not(:disabled) { filter: brightness(1.06); color: #fff; }
.dq-btn.sm { padding: 6px 11px; font-size: 12px; }

.dq-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; }
.dq-kpi { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 15px 18px; box-shadow: var(--shadow-card, 0 4px 20px rgba(24,35,56,.05)); display: flex; flex-direction: column; gap: 4px; }
.dq-kpi span { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted, #68758c); }
.dq-kpi strong { font-size: 24px; font-variant-numeric: tabular-nums; }
.dq-kpi em { font-style: normal; font-size: 12px; color: var(--text-muted, #68758c); }
.dq-kpi.warn { background: #fffbf2; border-color: #f7dcae; }
.dq-kpi.ok { background: #f2fbf7; border-color: #b8e6cf; }

.dq-banner { display: flex; align-items: center; gap: 10px; padding: 12px 16px; border-radius: 10px; font-size: 13px; }
.dq-banner.err { background: #fdecec; border: 1px solid #f8c9cb; color: #c93a3f; }
.dq-banner .dq-btn { margin-left: auto; }

.dq-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 18px 20px; box-shadow: var(--shadow-card, 0 4px 20px rgba(24,35,56,.05)); }
.dq-card h3 { display: flex; align-items: center; gap: 9px; margin: 0 0 12px; font-size: 16px; color: var(--text, #182338); }
.dq-card h3 i { color: var(--accent, #4c6fff); }
.dq-card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.dq-card-head h3 { margin: 0; }
.dq-head-acts { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }

.dq-rail { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; padding: 14px 18px; }
.dq-rail-left { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.dq-limit { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--text-muted, #68758c); }
.dq-limit .dq-input { width: 90px; }

.dq-input { height: 38px; padding: 0 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; background: #fff; color: var(--text, #182338); font: inherit; font-size: 13px; outline: none; width: 100%; box-sizing: border-box; }
.dq-input:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.14); }

.dq-tabs { display: flex; gap: 8px; flex-wrap: wrap; }
.dq-tabs button { display: inline-flex; align-items: center; gap: 8px; padding: 9px 15px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #fff; color: var(--text-muted, #68758c); font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; transition: .15s; }
.dq-tabs button:hover { background: #f4f6fb; color: var(--text, #182338); }
.dq-tabs button.active { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; box-shadow: 0 4px 12px rgba(76,111,255,.25); }
.dq-cnt { font-size: 11px; background: #eef1f6; color: var(--text, #182338); padding: 1px 7px; border-radius: 999px; }
.dq-tabs button.active .dq-cnt { background: rgba(255,255,255,.22); color: #fff; }
.dq-cnt.live { background: #0fa968; color: #fff; }

.dq-grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(340px, 1fr)); gap: 16px; }
.dq-grid2 .wide { grid-column: 1 / -1; }
.dq-stack { display: flex; flex-direction: column; gap: 16px; }
.dq-note { margin: 0 0 12px; font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; }

.dq-bars { display: flex; flex-direction: column; gap: 11px; margin-bottom: 10px; }
.dq-bar { display: grid; grid-template-columns: 155px 1fr 74px 44px; gap: 10px; align-items: center; font-size: 13px; }
.bl { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bt { height: 10px; background: #eef1f6; border-radius: 6px; overflow: hidden; }
.bt i { display: block; height: 100%; border-radius: 6px; }
.bv { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.bp { text-align: right; font-weight: 700; }

.dq-srcs { display: flex; flex-direction: column; gap: 11px; }
.src-top { display: flex; justify-content: space-between; align-items: baseline; font-size: 13px; margin-bottom: 5px; }
.src-name { display: inline-flex; align-items: center; gap: 8px; font-weight: 600; }
.src-name i { width: 9px; height: 9px; border-radius: 3px; }
.src-track { height: 8px; background: #eef1f6; border-radius: 4px; overflow: hidden; }
.src-track i { display: block; height: 100%; border-radius: 4px; }

.dq-automap { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 14px; }
.am-col { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px 16px; }
.am-col h4 { display: flex; align-items: center; gap: 8px; margin: 0 0 10px; font-size: 13px; }
.am-col ul { margin: 0 0 10px; padding-left: 18px; font-size: 12px; line-height: 1.75; color: #475569; }
.am-col.ok { border-left: 3px solid #0fa968; } .am-col.ok h4 i { color: #0fa968; }
.am-col.warn { border-left: 3px solid #d97706; } .am-col.warn h4 i { color: #d97706; }
.am-col.bad { border-left: 3px solid #e5484d; } .am-col.bad h4 i { color: #e5484d; }

.dq-chk { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; color: var(--text, #182338); cursor: pointer; }
.dq-chk input { accent-color: var(--accent, #4c6fff); }

.dq-rules { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
.dq-rule { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px 16px; transition: .15s; }
.dq-rule.on { background: #f2fbf7; border-color: #86d8b5; }
.dq-rule.danger.on { background: #fef6f6; border-color: #f4a9ac; }
.rule-head { display: flex; align-items: center; gap: 8px; cursor: pointer; }
.rule-head input { accent-color: #0fa968; width: 15px; height: 15px; }
.dq-rule.danger .rule-head input { accent-color: #e5484d; }
.rn { font-size: 13px; font-weight: 700; flex: 1; }
.rd { margin: 8px 0 10px; font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; }
.rd strong { color: #c93a3f; }
.rslider { display: flex; flex-direction: column; gap: 5px; font-size: 11px; color: var(--text-muted, #68758c); }
.rslider strong { color: var(--text, #182338); }
.rslider input[type=range] { width: 100%; accent-color: var(--accent, #4c6fff); cursor: pointer; }

.dq-seg { display: flex; gap: 4px; padding: 3px; border-radius: 9px; background: #f1f4f9; border: 1px solid var(--border, #e4e9f2); }
.dq-seg button { padding: 6px 13px; border: none; border-radius: 7px; background: transparent; color: var(--text-muted, #68758c); font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }
.dq-seg button.active { background: #fff; color: var(--accent, #4c6fff); box-shadow: 0 1px 4px rgba(24,35,56,.1); }

.dq-search-box { display: flex; align-items: center; gap: 8px; height: 38px; padding: 0 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; background: #fff; max-width: 420px; margin-bottom: 14px; }
.dq-search-box:focus-within { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.14); }
.dq-search-box i { color: #94a3b8; font-size: 12px; }
.dq-search-box input { border: none; outline: none; background: transparent; flex: 1; font: inherit; font-size: 13px; color: var(--text, #182338); }

.dq-scroll { width: 100%; overflow-x: auto; }
.dq-scroll.short { max-height: 320px; overflow-y: auto; }
.dq-table { width: 100%; border-collapse: collapse; min-width: 680px; }
.dq-table th, .dq-table td { padding: 10px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; white-space: nowrap; }
.compact .dq-table th, .compact .dq-table td { padding: 7px 10px; font-size: 12px; }
.dq-table th { position: sticky; top: 0; z-index: 2; background: #f6f8fc; color: var(--text-muted, #68758c); font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; }
.dq-table tbody tr:hover { background: #f8faff; }
.num { text-align: right; }
.clip { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.dq-row-acts { display: flex; gap: 6px; }
.dq-code { background: #f4f6fb; color: #182338; border: 1px solid #e4e9f2; padding: 2px 7px; border-radius: 5px; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; }
.dq-id { display: inline-block; padding: 3px 8px; border-radius: 6px; background: #eef2ff; color: #3a59e8; font-size: 12px; font-weight: 700; text-decoration: none; }
a.dq-id:hover { background: #3a59e8; color: #fff; }

.dq-tag { display: inline-block; padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.dq-tag.blue { background: #eef2ff; color: #3a59e8; }
.dq-tag.ok { background: #e7f7ef; color: #0d7a4d; }
.dq-tag.purple { background: #f4ecf7; color: #7d3c98; }
.dq-tag.warn { background: #fff4e5; color: #c05621; }
.dq-tag.red { background: #fdecec; color: #c93a3f; }

.dq-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 14px; }
.dq-sg { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; transition: .15s; }
.dq-sg:hover { border-color: var(--accent, #4c6fff); background: #fff; }
.sg-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
.sg-title { font-size: 13px; font-weight: 700; }
.sg-found { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #475569; align-items: flex-start; }
.sg-conf { display: flex; align-items: center; gap: 8px; font-size: 12px; }
.cbar { flex: 1; height: 7px; background: #e6eaf2; border-radius: 4px; overflow: hidden; }
.cbar i { display: block; height: 100%; background: #d97706; border-radius: 4px; }
.cbar i.hi { background: #0fa968; }
.sg-why { margin: 0; font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.45; flex: 1; }
.sg-acts { display: flex; gap: 7px; }

.dq-issue-card { border-left: 4px solid #f5a524; }
.dq-ichips { display: flex; flex-wrap: wrap; gap: 7px; }
.dq-ichip { background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); color: var(--text, #182338); padding: 4px 9px; border-radius: 6px; font-size: 12px; }
.dq-ichip.link { text-decoration: none; background: #eef2ff; border-color: #c7d4ff; color: #3a59e8; }
.dq-ichip.link:hover { background: #3a59e8; color: #fff; }

.dq-empty { text-align: center; color: var(--text-muted, #68758c); padding: 26px !important; font-size: 13px; grid-column: 1 / -1; }

.dq-overlay { position: fixed; inset: 0; background: rgba(15,23,42,.45); backdrop-filter: blur(2px); z-index: 1000; display: grid; place-items: center; padding: 20px; }
.dq-modal { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 16px; padding: 22px 24px; width: min(500px, 100%); box-shadow: 0 20px 50px rgba(15,23,42,.22); }
.dq-modal h3 { margin: 0 0 10px; font-size: 16px; }
.dq-modal-acts { display: flex; gap: 9px; margin-top: 16px; justify-content: flex-end; }

.dq-toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); z-index: 1200; display: flex; align-items: center; gap: 10px; background: #182338; color: #fff; padding: 11px 16px; border-radius: 12px; box-shadow: 0 12px 30px rgba(15,23,42,.25); font-size: 13px; max-width: min(600px, 92vw); }
.dq-toast > i { color: #60a5fa; }
.dq-undo { display: inline-flex; align-items: center; gap: 6px; background: rgba(255,255,255,.15); border: none; color: #fff; padding: 5px 10px; border-radius: 7px; font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; }
.dq-undo:hover { background: var(--accent, #4c6fff); }
.dq-x { background: none; border: none; color: #cbd5e1; cursor: pointer; }
.pop-enter-active, .pop-leave-active { transition: .2s ease; }
.pop-enter-from, .pop-leave-to { opacity: 0; }

@media (max-width: 768px) {
  .dq-bar { grid-template-columns: 120px 1fr 64px 40px; }
  .dq-grid2 { grid-template-columns: 1fr; }
}
</style>