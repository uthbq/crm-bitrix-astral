<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';

const API = 'http://localhost:3000/api';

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
        ? `Роут ${path.split('?')[0]} не зарегистрирован — замените sync.ts и добавьте entity-links.ts`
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
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const fmtDate = (s: string) => {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }).format(d);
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
  { key: 'coverage', label: 'Покрытие', icon: 'fa-gauge-high' },
  { key: 'products', label: 'Продукты без связи', icon: 'fa-link-slash' },
  { key: 'ambiguous', label: 'Неоднозначные базы', icon: 'fa-code-branch' },
  { key: 'inn', label: 'ИНН по названию', icon: 'fa-magnifying-glass-location' }
] as const;
type TabKey = typeof TABS[number]['key'];

const tab = ref<TabKey>('coverage');
const status = ref<any>(null);
const unmatched = ref<any[]>([]);
const ambiguous = ref<any[]>([]);
const suggestions = ref<any[]>([]);
const products = ref<any[]>([]);
const loading = ref(false);
const busy = ref(false);
const error = ref('');
const loadedAt = ref('');
const search = ref('');
const density = ref<'cozy' | 'compact'>('cozy');
const autoRefresh = ref(false);

const f = reactive({ entity: 'deal' as 'deal' | 'lead', limit: 100, leadProducts: 300, nameMatch: 200, minConfidence: 0.85 });

const linkModal = ref<{ row: any; productId: number | '' } | null>(null);
const toast = ref<{ text: string; undo?: () => void } | null>(null);
let toastTimer: any = null;
let ticker: any = null;

function say(text: string, undo?: () => void) {
  toast.value = { text, undo };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, undo ? 7000 : 3500);
}

const L = computed(() => status.value?.leads || {});
const D = computed(() => status.value?.deals || {});
const S = computed(() => status.value?.inn_suggestions || {});

const coverageBars = computed(() => [
  { label: 'Лиды · база', v: L.value.with_base || 0, t: L.value.total || 0, hue: '#4D6BFF' },
  { label: 'Лиды · продукт', v: L.value.with_product || 0, t: L.value.total || 0, hue: '#B368FF' },
  { label: 'Лиды · факт. продукт', v: L.value.with_actual_product || 0, t: L.value.total || 0, hue: '#22D3EE' },
  { label: 'Сделки · база', v: D.value.with_base || 0, t: D.value.total || 0, hue: '#00E09A' },
  { label: 'Сделки · продукт', v: D.value.with_product || 0, t: D.value.total || 0, hue: '#FFC53D' },
  { label: 'Сделки · факт. продукт', v: D.value.with_actual_product || 0, t: D.value.total || 0, hue: '#FF4D93' }
]);

const dealSources = computed(() => {
  const t = D.value.total || 0;
  return [
    { label: 'Своя сегментация', v: D.value.base_own_segment || 0, t, hue: '#00E09A', hint: 'База взята из поля «Сегментация» самой сделки' },
    { label: 'Через исходный лид', v: D.value.base_via_lead || 0, t, hue: '#4D6BFF', hint: 'Прямая связь deals.leadId → база лида' },
    { label: 'Через ИНН', v: D.value.base_via_inn || 0, t, hue: '#22D3EE', hint: 'На ИНН ровно одна база — связь допустима' },
    { label: 'Неоднозначно', v: D.value.base_ambiguous || 0, t, hue: '#FFC53D', hint: 'Несколько баз на ИНН — база не проставляется' },
    { label: 'Без базы', v: D.value.without_base || 0, t, hue: '#FF5C78', hint: 'Нет ни сегментации, ни лида, ни однозначного ИНН' }
  ];
});

const filteredUnmatched = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return unmatched.value;
  return unmatched.value.filter(r => [r.id, r.product_field, r.manager_name, r.products_list]
    .some(v => String(v ?? '').toLowerCase().includes(q)));
});
const filteredAmbiguous = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return ambiguous.value;
  return ambiguous.value.filter(r => [r.id, r.inn, r.company_title]
    .some(v => String(v ?? '').toLowerCase().includes(q)));
});
const filteredSuggestions = computed(() => {
  const q = search.value.trim().toLowerCase();
  if (!q) return suggestions.value;
  return suggestions.value.filter(r => [r.entity_id, r.entity_title, r.suggested_inn, r.company_name]
    .some(v => String(v ?? '').toLowerCase().includes(q)));
});
const confidentCount = computed(() => suggestions.value.filter(s => s.confidence >= f.minConfidence).length);
const numericField = (v: any) => /^\d+$/.test(String(v ?? '').trim());

async function load(silent = false) {
  if (!silent) loading.value = true;
  const st = await api('/entity-links/status');
  if (!st.ok) { error.value = st.message; status.value = null; loading.value = false; return; }
  error.value = ''; status.value = st.data;
  loadedAt.value = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });

  const [u, a, s, p] = await Promise.all([
    api(`/entity-links/unmatched?entity=${f.entity}&limit=${f.limit}`),
    api(`/entity-links/ambiguous?limit=${f.limit}`),
    api(`/inn-suggestions?status=pending&limit=${f.limit}`),
    api('/products')
  ]);
  unmatched.value = u.ok && Array.isArray(u.data) ? u.data : [];
  ambiguous.value = a.ok && Array.isArray(a.data) ? a.data : [];
  suggestions.value = s.ok && Array.isArray(s.data) ? s.data : [];
  products.value = p.ok && Array.isArray(p.data) ? p.data : [];
  loading.value = false;
}

async function runPass() {
  busy.value = true;
  const res = await api(`/sync-entity-links?leadProducts=${f.leadProducts}&nameMatch=${f.nameMatch}`);
  busy.value = false;
  if (!res.ok) return say(res.message);
  say('Пересчёт запущен. Обновляю через 12 секунд…');
  setTimeout(() => load(true), 12000);
}

async function createProduct(row: any) {
  const name = String(row.product_field || '').trim();
  if (!name) return;
  busy.value = true;
  const res = await api('/products', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name })
  });
  busy.value = false;
  if (!res.ok) return say(res.message);
  say(`Продукт «${name}» создан. Пересчитываю связи…`);
  await api(`/sync-entity-links?leadProducts=0&nameMatch=0`);
  setTimeout(() => load(true), 6000);
}

async function confirmLink() {
  const m = linkModal.value;
  if (!m || !m.productId) return;
  const bitrixId = Number(String(m.row.product_field).trim());
  busy.value = true;
  const res = await api(`/products/${m.productId}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ bitrix_id: bitrixId })
  });
  busy.value = false;
  if (!res.ok) return say(res.message);
  linkModal.value = null;
  say(`Bitrix ID ${bitrixId} закреплён за продуктом. Пересчитываю…`);
  await api(`/sync-entity-links?leadProducts=0&nameMatch=0`);
  setTimeout(() => load(true), 6000);
}

async function decide(id: number, action: 'apply' | 'dismiss') {
  const snapshot = [...suggestions.value];
  const res = await api(`/inn-suggestions/${id}/${action}`, { method: 'POST' });
  if (!res.ok) return say(res.message);
  suggestions.value = suggestions.value.filter(s => s.id !== id);
  say(res.data.message || 'Готово', action === 'dismiss'
    ? () => { suggestions.value = snapshot; say('Список восстановлен (решение на сервере осталось)'); }
    : undefined);
  setTimeout(() => load(true), 1500);
}

async function applyConfident() {
  const list = suggestions.value.filter(s => s.confidence >= f.minConfidence);
  if (!list.length) return say('Нет предложений с такой уверенностью');
  busy.value = true;
  let done = 0;
  for (const s of list) {
    const res = await api(`/inn-suggestions/${s.id}/apply`, { method: 'POST' });
    if (res.ok) done++;
  }
  busy.value = false;
  say(`Подставлено ИНН: ${done}. Обогащение Dadata подтянет реквизиты.`);
  await load(true);
}

function exportCurrent() {
  if (tab.value === 'products') {
    let csv = 'Тип;ID;Поле «Продукт»;Товары;Менеджер;Дата;Сумма\n';
    filteredUnmatched.value.forEach(r => {
      csv += [f.entity === 'deal' ? 'Сделка' : 'Лид', r.id, r.product_field, r.products_list || '',
        r.manager_name, fmtDate(r.created_at), r.amount || ''].map(csvCell).join(';') + '\n';
    });
    return download(csv, `Продукты_без_связи_${f.entity}.csv`);
  }
  if (tab.value === 'ambiguous') {
    let csv = 'Тип;ID;ИНН;Компания;Баз на ИНН;Сумма\n';
    filteredAmbiguous.value.forEach(r => {
      csv += [r.entity_type === 'deal' ? 'Сделка' : 'Лид', r.id, r.inn, r.company_title, r.bases_count, r.amount || ''].map(csvCell).join(';') + '\n';
    });
    return download(csv, 'Неоднозначные_базы.csv');
  }
  if (tab.value === 'inn') {
    let csv = 'Тип;ID;Название в CRM;Найденный ИНН;Компания;Уверенность %;Основание\n';
    filteredSuggestions.value.forEach(s => {
      csv += [s.entity_type === 'deal' ? 'Сделка' : 'Лид', s.entity_id, s.entity_title, s.suggested_inn,
        s.company_name, Math.round(s.confidence * 100), s.reason].map(csvCell).join(';') + '\n';
    });
    return download(csv, 'ИНН_по_названию.csv');
  }
  let csv = 'Показатель;Значение;Всего;Доля %\n';
  coverageBars.value.forEach(b => { csv += [b.label, b.v, b.t, pct(b.v, b.t)].map(csvCell).join(';') + '\n'; });
  csv += '\nИсточник базы сделки;Сделок;Доля %\n';
  dealSources.value.forEach(s => { csv += [s.label, s.v, pct(s.v, s.t)].map(csvCell).join(';') + '\n'; });
  download(csv, 'Покрытие_связей.csv');
}

function setTab(t: TabKey) { tab.value = t; search.value = ''; }
function setEntity(e: 'deal' | 'lead') { f.entity = e; load(true); }

onMounted(() => { load(); });
onUnmounted(() => { clearInterval(ticker); clearTimeout(toastTimer); });
</script>

<template>
  <div class="el" :class="density">
    <header class="cmd">
      <div class="mesh"></div><div class="grain"></div>
      <div class="inner">
        <div class="left">
          <div class="eyebrow"><span class="dot"></span> Целостность данных · базы и продукты</div>
          <h1><i class="fas fa-diagram-project"></i> Связи и покрытие</h1>
          <p>Откуда у каждого лида и каждой сделки взялась база и продукт. Что не сопоставилось со справочником и какие связи неоднозначны.</p>
        </div>
        <div class="right">
          <div class="stamp" :class="{ bad: error }">
            <span class="sdot"></span>{{ error ? 'Нет данных' : 'Данные CRM' }}<em v-if="loadedAt"> · {{ loadedAt }}</em>
          </div>
          <div class="btns">
            <button class="btn ghost" @click="density = density === 'cozy' ? 'compact' : 'cozy'">
              <i class="fas fa-layer-group"></i> {{ density === 'cozy' ? 'Плотно' : 'Свободно' }}
            </button>
            <button class="btn ghost" @click="load()" :disabled="loading">
              <i class="fas fa-rotate" :class="{ spin: loading }"></i> Обновить
            </button>
            <button class="btn gold" @click="exportCurrent"><i class="fas fa-file-arrow-down"></i> CSV</button>
          </div>
        </div>
      </div>
      <div class="kpis">
        <div class="k"><span>Лидов всего</span><b>{{ money(L.total) }}</b><i>без базы {{ money(L.without_base) }}</i></div>
        <div class="k"><span>Сделок всего</span><b>{{ money(D.total) }}</b><i>без базы {{ money(D.without_base) }}</i></div>
        <div class="k" :class="{ alarm: (D.product_field_unmatched || 0) + (L.product_field_unmatched || 0) > 0 }">
          <span>Продукт не сопоставлен</span><b class="am">{{ money((D.product_field_unmatched || 0) + (L.product_field_unmatched || 0)) }}</b><i>сделок + лидов</i>
        </div>
        <div class="k" :class="{ alarm: (D.base_ambiguous || 0) + (L.base_ambiguous || 0) > 0 }">
          <span>Неоднозначных связей</span><b class="rd">{{ money((D.base_ambiguous || 0) + (L.base_ambiguous || 0)) }}</b><i>несколько баз на ИНН</i>
        </div>
        <div class="k"><span>ИНН-предложений</span><b class="cy">{{ money(S.pending) }}</b><i>применено {{ money(S.applied) }}</i></div>
      </div>
    </header>

    <div v-if="error" class="banner err">
      <i class="fas fa-plug-circle-exclamation"></i><span>{{ error }}</span>
      <button class="btn tiny" @click="load()">Повторить</button>
    </div>

    <section class="rail">
      <div class="rail-head">
        <h3><i class="fas fa-sliders"></i> Пересчёт связей</h3>
        <span class="tag">базы и продукты резолвятся локально по всей базе; API тратится только на продукты лидов и подбор ИНН</span>
      </div>
      <div class="tools">
        <label class="tool"><span>Продукты лидов из API · <b>{{ f.leadProducts }}</b></span>
          <input type="range" min="0" max="2000" step="50" v-model.number="f.leadProducts" /></label>
        <label class="tool"><span>Подбор ИНН по названию · <b>{{ f.nameMatch }}</b></span>
          <input type="range" min="0" max="1000" step="25" v-model.number="f.nameMatch" /></label>
        <label class="tool"><span>Порог paketного применения · <b>{{ Math.round(f.minConfidence * 100) }}%</b></span>
          <input type="range" min="0.5" max="1" step="0.05" v-model.number="f.minConfidence" /></label>
        <label class="tool"><span>Строк в списках</span>
          <select class="well" v-model.number="f.limit" @change="load(true)">
            <option :value="50">50</option><option :value="100">100</option><option :value="300">300</option><option :value="500">500</option>
          </select></label>
        <div class="tool">
          <span>&nbsp;</span>
          <button class="btn ok wide" @click="runPass" :disabled="busy">
            <i class="fas fa-bolt" :class="{ spin: busy }"></i> Пересчитать сейчас
          </button>
        </div>
      </div>
    </section>

    <nav class="tabs">
      <button v-for="t in TABS" :key="t.key" :class="{ on: tab === t.key }" @click="setTab(t.key)">
        <i class="fas" :class="t.icon"></i> {{ t.label }}
        <span v-if="t.key === 'products'" class="cnt">{{ unmatched.length }}</span>
        <span v-if="t.key === 'ambiguous'" class="cnt">{{ ambiguous.length }}</span>
        <span v-if="t.key === 'inn'" class="cnt">{{ suggestions.length }}</span>
      </button>
    </nav>

    <!-- ПОКРЫТИЕ -->
    <section v-if="tab === 'coverage'" class="grid2">
      <div class="panel">
        <h3><i class="fas fa-chart-simple"></i> Заполненность связей</h3>
        <div class="bars">
          <div v-for="b in coverageBars" :key="b.label" class="bar">
            <span class="bl">{{ b.label }}</span>
            <span class="bt"><i :style="{ width: pct(b.v, b.t) + '%', background: b.hue }"></i></span>
            <span class="bv">{{ money(b.v) }}</span>
            <span class="bp" :style="{ color: b.hue }">{{ pct(b.v, b.t) }}%</span>
          </div>
        </div>
        <p class="note">Знаменатель — все загруженные лиды и сделки, включая импорт. Продукт «фактический» считается по доминирующей товарной строке.</p>
      </div>

      <div class="panel">
        <h3><i class="fas fa-code-branch"></i> Откуда база у сделки</h3>
        <div class="srcs">
          <div v-for="s in dealSources" :key="s.label" class="src" :style="{ '--h': s.hue }">
            <div class="src-top">
              <span class="src-name"><i></i>{{ s.label }}</span>
              <b>{{ money(s.v) }}</b>
            </div>
            <div class="src-bar"><u :style="{ width: pct(s.v, s.t) + '%' }"></u></div>
            <span class="src-hint">{{ s.hint }} · {{ pct(s.v, s.t) }}%</span>
          </div>
        </div>
      </div>

      <div class="panel wide">
        <h3><i class="fas fa-circle-info"></i> Правила и ограничения</h3>
        <ul class="notes">
          <li v-for="(n, i) in (status?.notes || [])" :key="i">{{ n }}</li>
          <li>Продукты лидов загружены у {{ money(L.products_synced) }} лидов — очередь догружается порциями, чтобы не тратить лимит API.</li>
          <li>Оплаченных сделок без ИНН: {{ money(D.without_inn) }}. Для них подбор ИНН по названию компании предлагает кандидатов на вкладке «ИНН по названию».</li>
        </ul>
      </div>
    </section>

    <!-- ПРОДУКТЫ БЕЗ СВЯЗИ -->
    <section v-else-if="tab === 'products'" class="panel wide">
      <div class="phead">
        <h3><i class="fas fa-link-slash"></i> Поле «Продукт» не сопоставлено со справочником</h3>
        <div class="seg">
          <button :class="{ on: f.entity === 'deal' }" @click="setEntity('deal')">Сделки</button>
          <button :class="{ on: f.entity === 'lead' }" @click="setEntity('lead')">Лиды</button>
        </div>
      </div>
      <p class="note">
        Значение поля может быть названием или ID элемента каталога. Создайте продукт с таким названием —
        либо, если это число, закрепите этот Bitrix ID за существующим продуктом. После пересчёта связь появится.
      </p>
      <div class="inp well search">
        <i class="fas fa-magnifying-glass"></i>
        <input v-model="search" type="text" placeholder="Поиск по ID, значению поля, менеджеру" />
      </div>
      <div class="scroll">
        <table>
          <thead>
            <tr>
              <th>ID</th><th>Значение поля «Продукт»</th>
              <th v-if="f.entity === 'deal'">Товары сделки</th>
              <th>Менеджер</th><th>Дата</th>
              <th v-if="f.entity === 'deal'" class="num">Сумма</th>
              <th style="width:230px">Действие</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!filteredUnmatched.length"><td :colspan="f.entity === 'deal' ? 7 : 5" class="empty sm">Всё сопоставлено 🎉</td></tr>
            <tr v-for="r in filteredUnmatched" :key="r.id">
              <td>
                <a v-if="b24(f.entity, r.id)" :href="b24(f.entity, r.id)" target="_blank" rel="noopener" class="idlink">#{{ r.id }}</a>
                <span v-else class="idlink">#{{ r.id }}</span>
              </td>
              <td><code class="fieldval">{{ r.product_field }}</code>
                <span v-if="numericField(r.product_field)" class="chip cy">ID каталога</span>
              </td>
              <td v-if="f.entity === 'deal'" class="clip" :title="r.products_list">{{ r.products_list || '—' }}</td>
              <td class="dim">{{ r.manager_name || '—' }}</td>
              <td class="dim">{{ fmtDate(r.created_at) }}</td>
              <td v-if="f.entity === 'deal'" class="num em">{{ r.amount ? money(r.amount) + ' ₽' : '—' }}</td>
              <td class="acts">
                <button class="btn ok sm" @click="createProduct(r)" :disabled="busy || numericField(r.product_field)">
                  <i class="fas fa-plus"></i> Создать продукт
                </button>
                <button v-if="numericField(r.product_field)" class="btn sm" @click="linkModal = { row: r, productId: '' }">
                  <i class="fas fa-link"></i> Связать по ID
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- НЕОДНОЗНАЧНЫЕ БАЗЫ -->
    <section v-else-if="tab === 'ambiguous'" class="panel wide">
      <h3><i class="fas fa-code-branch"></i> Несколько баз на один ИНН</h3>
      <p class="note">
        База таким сделкам не проставляется автоматически: выручка не должна приписываться каждой базе компании.
        Правило распределения согласуется по ТЗ — здесь список для разбора.
      </p>
      <div class="inp well search">
        <i class="fas fa-magnifying-glass"></i>
        <input v-model="search" type="text" placeholder="Поиск по ИНН, компании, ID" />
      </div>
      <div class="scroll">
        <table>
          <thead><tr><th>Тип</th><th>ID</th><th>ИНН</th><th>Компания</th><th class="num">Баз на ИНН</th><th class="num">Сумма</th></tr></thead>
          <tbody>
            <tr v-if="!filteredAmbiguous.length"><td colspan="6" class="empty sm">Неоднозначных связей нет</td></tr>
            <tr v-for="r in filteredAmbiguous" :key="r.entity_type + r.id">
              <td><span class="chip" :class="r.entity_type === 'deal' ? 'gr' : 'vi'">{{ r.entity_type === 'deal' ? 'Сделка' : 'Лид' }}</span></td>
              <td>
                <a v-if="b24(r.entity_type, r.id)" :href="b24(r.entity_type, r.id)" target="_blank" rel="noopener" class="idlink">#{{ r.id }}</a>
                <span v-else class="idlink">#{{ r.id }}</span>
              </td>
              <td class="mono">{{ r.inn || '—' }}</td>
              <td class="clip">{{ r.company_title || '—' }}</td>
              <td class="num"><span class="chip am">{{ r.bases_count }}</span></td>
              <td class="num em">{{ r.amount ? money(r.amount) + ' ₽' : '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- ИНН ПО НАЗВАНИЮ -->
    <section v-else class="panel wide">
      <div class="phead">
        <h3><i class="fas fa-magnifying-glass-location"></i> ИНН найден по названию компании</h3>
        <button class="btn ok" @click="applyConfident" :disabled="busy || !confidentCount">
          <i class="fas fa-check-double"></i> Применить уверенные · {{ confidentCount }}
        </button>
      </div>
      <p class="note">
        Dadata ищет головную организацию по названию карточки. Совпадение не подставляется молча — применяет человек.
        После применения обогащение подтянет ОКВЭД, регион, статус и ЛПР.
      </p>
      <div class="inp well search">
        <i class="fas fa-magnifying-glass"></i>
        <input v-model="search" type="text" placeholder="Поиск по названию, ИНН, ID" />
      </div>
      <div class="cards">
        <article v-for="s in filteredSuggestions" :key="s.id" class="sg">
          <div class="sg-top">
            <span class="chip" :class="s.entity_type === 'deal' ? 'gr' : 'vi'">{{ s.entity_type === 'deal' ? 'Сделка' : 'Лид' }}</span>
            <a v-if="b24(s.entity_type, s.entity_id)" :href="b24(s.entity_type, s.entity_id)" target="_blank" rel="noopener" class="idlink">#{{ s.entity_id }}</a>
            <span v-else class="idlink">#{{ s.entity_id }}</span>
          </div>
          <div class="sg-title">{{ s.entity_title || '—' }}</div>
          <div class="sg-found">
            <code class="mono">{{ s.suggested_inn }}</code>
            <span>{{ s.company_name }}</span>
          </div>
          <div class="conf">
            <span class="cbar"><u :style="{ width: Math.round(s.confidence * 100) + '%' }" :class="{ hi: s.confidence >= f.minConfidence }"></u></span>
            <b>{{ Math.round(s.confidence * 100) }}%</b>
          </div>
          <p class="why">{{ s.reason }}</p>
          <div class="sg-acts">
            <button class="btn ok sm" @click="decide(s.id, 'apply')" :disabled="busy"><i class="fas fa-check"></i> Подставить ИНН</button>
            <button class="btn sm" @click="decide(s.id, 'dismiss')" :disabled="busy">Отклонить</button>
          </div>
        </article>
        <div v-if="!filteredSuggestions.length" class="empty">
          <i class="fas fa-circle-check"></i> Предложений нет — очередь пуста или лимит Dadata на сегодня выбран
        </div>
      </div>
    </section>

    <!-- МОДАЛКА СВЯЗЫВАНИЯ -->
    <transition name="pop">
      <div v-if="linkModal" class="overlay" @click.self="linkModal = null">
        <div class="modal">
          <h3>Связать Bitrix ID <code>{{ linkModal.row.product_field }}</code> с продуктом</h3>
          <p class="note">ID будет записан в справочник продуктов. Все карточки с этим значением поля сопоставятся при пересчёте.</p>
          <select class="well full" v-model="linkModal.productId">
            <option value="">— выберите продукт —</option>
            <option v-for="p in products" :key="p.id" :value="p.id">
              {{ p.name }}{{ p.bitrix_id ? ` (сейчас ID ${p.bitrix_id})` : '' }}
            </option>
          </select>
          <div class="modal-acts">
            <button class="btn ok" @click="confirmLink" :disabled="!linkModal.productId || busy">Закрепить ID</button>
            <button class="btn" @click="linkModal = null">Отмена</button>
          </div>
        </div>
      </div>
    </transition>

    <transition name="pop">
      <div v-if="toast" class="toast">
        <i class="fas fa-circle-info"></i><span>{{ toast.text }}</span>
        <button v-if="toast.undo" class="undo" @click="toast.undo(); toast = null"><i class="fas fa-rotate-left"></i> Отменить</button>
        <button class="x" @click="toast = null"><i class="fas fa-xmark"></i></button>
      </div>
    </transition>
  </div>
</template>

<style scoped>
.el {
  --ink: #0B1024; --deep: #070B18; --surf: #171F45; --surf2: #212B5C; --sunken: #0E1430;
  --line: rgba(255,255,255,.13); --line2: rgba(255,255,255,.22);
  --text: #EEF2FF; --dim: #C3CDF0; --muted: #A5B2DA;
  --blue: #4D6BFF; --cyan: #22D3EE; --violet: #B368FF;
  --green: #00E09A; --amber: #FFC53D; --red: #FF5C78;
  --well-bg: #FFFFFF; --well-text: #0B1024; --well-border: #B9C6EE; --well-ph: #6B7794;
  width: 100%; box-sizing: border-box; padding: 20px; border-radius: 26px;
  background:
    radial-gradient(90% 60% at 10% 0%, rgba(77,107,255,.14), transparent 62%),
    radial-gradient(70% 50% at 92% 6%, rgba(0,224,154,.10), transparent 60%),
    var(--deep);
  border: 1px solid rgba(255,255,255,.08);
  color: var(--text); font-family: var(--font, "Inter", Arial, sans-serif);
  display: flex; flex-direction: column; gap: 16px;
  box-shadow: 0 26px 70px rgba(6,10,26,.35);
}
.spin { animation: sp 1s linear infinite; } @keyframes sp { to { transform: rotate(360deg); } }
.mono { font-family: ui-monospace, Menlo, monospace; }

.el .well, .el select.well, .el .well input, .el input[type="text"], .el select {
  background: var(--well-bg) !important; background-color: var(--well-bg) !important;
  color: var(--well-text) !important; -webkit-text-fill-color: var(--well-text) !important;
  caret-color: var(--blue); color-scheme: light;
  border: 1px solid var(--well-border); border-radius: 11px;
  font: inherit; font-size: 13px; outline: none; box-sizing: border-box; opacity: 1;
}
.el select.well, .el select { height: 42px; padding: 0 12px; cursor: pointer; width: 100%; }
.el select option { background: #fff !important; color: #0B1024 !important; -webkit-text-fill-color: #0B1024 !important; }
.el .well:focus-within, .el select.well:focus { border-color: var(--blue); box-shadow: 0 0 0 3px rgba(77,107,255,.38); }
.el .well input { border: none !important; background: transparent !important; height: 100%; padding: 0; flex: 1; min-width: 0; }
.el input::placeholder { color: var(--well-ph) !important; -webkit-text-fill-color: var(--well-ph) !important; opacity: 1; }
.el .full { width: 100%; }

.cmd { position: relative; overflow: hidden; border-radius: 20px; background: var(--ink); border: 1px solid var(--line); }
.mesh { position: absolute; inset: 0; background:
  radial-gradient(58% 92% at 6% 0%, rgba(77,107,255,.58), transparent 62%),
  radial-gradient(52% 86% at 94% 8%, rgba(0,224,154,.34), transparent 62%),
  radial-gradient(70% 96% at 52% 118%, rgba(179,104,255,.28), transparent 60%); }
.grain { position: absolute; inset: 0; opacity: .16; mix-blend-mode: overlay;
  background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='150' height='150'%3E%3Cfilter id='n'%3E%3CfeTurbulence baseFrequency='.85' numOctaves='3'/%3E%3C/filter%3E%3Crect width='150' height='150' filter='url(%23n)' opacity='.55'/%3E%3C/svg%3E"); }
.inner { position: relative; display: flex; justify-content: space-between; gap: 22px; flex-wrap: wrap; padding: 26px 28px 20px; }
.eyebrow { display: inline-flex; align-items: center; gap: 9px; font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: #C5D2FF; font-weight: 800; }
.dot { width: 7px; height: 7px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 4px rgba(0,224,154,.22); animation: pl 1.9s ease-in-out infinite; }
@keyframes pl { 0%,100% { opacity: 1; } 50% { opacity: .3; } }
.left h1 { display: flex; align-items: center; gap: 13px; margin: 10px 0 8px; font-size: 31px; letter-spacing: -.025em; }
.left h1 i { color: var(--cyan); }
.left p { margin: 0; max-width: 660px; font-size: 13px; line-height: 1.65; color: #D3DCFA; }
.right { display: flex; flex-direction: column; align-items: flex-end; gap: 12px; }
.btns { display: flex; gap: 8px; flex-wrap: wrap; }
.stamp { display: inline-flex; align-items: center; gap: 8px; font-size: 11px; font-weight: 800; letter-spacing: .07em; text-transform: uppercase; padding: 7px 13px; border-radius: 999px; background: #0C2A20; border: 1px solid rgba(0,224,154,.5); color: #7BF0C6; }
.stamp.bad { background: #2E1220; border-color: rgba(255,92,120,.5); color: #FFB0BE; }
.stamp em { font-style: normal; opacity: .8; }
.sdot { width: 6px; height: 6px; border-radius: 50%; background: currentColor; }

.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; padding: 10px 15px; border-radius: 11px; font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; transition: .18s; border: 1px solid var(--line2); background: #1B2450; color: var(--text); }
.btn:hover:not(:disabled) { background: #26316A; transform: translateY(-1px); }
.btn:disabled { opacity: .45; cursor: not-allowed; }
.btn.ghost { background: rgba(255,255,255,.1); border-color: rgba(255,255,255,.26); }
.btn.gold { background: linear-gradient(135deg, var(--amber), #FF9F1C); color: #2A1B00; border-color: transparent; }
.btn.ok { background: linear-gradient(135deg, var(--green), #00A578); color: #04231A; border-color: transparent; }
.btn.tiny { padding: 7px 12px; font-size: 12px; }
.btn.sm { padding: 7px 11px; font-size: 12px; }
.btn.wide { width: 100%; height: 42px; }

.kpis { position: relative; display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 1px; background: var(--line); border-top: 1px solid var(--line); }
.k { background: #080D1E; padding: 15px 20px; display: flex; flex-direction: column; gap: 4px; }
.k span { font-size: 10px; letter-spacing: .1em; text-transform: uppercase; color: #A9B6DE; font-weight: 800; }
.k b { font-size: 23px; } .k i { font-style: normal; font-size: 11px; color: #8494BE; }
.k .am { color: #FFD98A; } .k .rd { color: #FFA8B6; } .k .cy { color: #9DE9F7; }
.k.alarm { background: #2A1220; }

.banner { display: flex; align-items: center; gap: 12px; padding: 13px 17px; border-radius: 13px; font-size: 13px; }
.banner.err { background: #2E1220; border: 1px solid rgba(255,92,120,.55); color: #FFC2CC; }
.banner .btn { margin-left: auto; }

.rail { background: var(--surf); border: 1px solid var(--line); border-radius: 18px; padding: 17px 20px; }
.rail-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.rail-head h3 { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 15px; }
.rail-head h3 i { color: var(--blue); }
.tag { font-size: 11px; color: var(--muted); background: var(--sunken); border: 1px solid var(--line); padding: 5px 11px; border-radius: 999px; }
.tools { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px 18px; align-items: end; }
.tool { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.tool > span { font-size: 11px; font-weight: 800; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); }
.tool > span b { color: var(--amber); font-size: 12px; }
.tool input[type=range] { -webkit-appearance: none; appearance: none; width: 100%; height: 8px; border-radius: 5px; background: linear-gradient(90deg, #5566B8, #2B3468); outline: none; margin: 17px 0; }
.tool input[type=range]::-webkit-slider-thumb { -webkit-appearance: none; width: 20px; height: 20px; border-radius: 50%; background: linear-gradient(135deg, var(--amber), #FF9F1C); border: 3px solid var(--surf); box-shadow: 0 2px 10px rgba(255,197,61,.5); cursor: grab; }
.tool input[type=range]::-moz-range-thumb { width: 16px; height: 16px; border-radius: 50%; background: var(--amber); border: 3px solid var(--surf); cursor: grab; }

.tabs { display: flex; gap: 8px; flex-wrap: wrap; }
.tabs button { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border-radius: 12px; border: 1px solid var(--line2); background: var(--surf); color: var(--dim); font: inherit; font-size: 13px; font-weight: 700; cursor: pointer; }
.tabs button:hover { color: #fff; background: #212B5C; }
.tabs button.on { background: linear-gradient(135deg, var(--blue), var(--violet)); color: #fff; border-color: transparent; }
.cnt { font-size: 11px; background: rgba(0,0,0,.28); padding: 2px 8px; border-radius: 999px; }

.panel { background: var(--surf); border: 1px solid var(--line); border-radius: 18px; padding: 18px 20px; }
.panel.wide { width: 100%; }
.panel h3 { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; font-size: 15px; }
.panel h3 i { color: var(--blue); }
.phead { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 10px; }
.phead h3 { margin: 0; }
.grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(360px, 1fr)); gap: 16px; }
.grid2 .wide { grid-column: 1 / -1; }
.note { margin: 0 0 14px; font-size: 12px; color: var(--muted); line-height: 1.6; }
.notes { margin: 0; padding-left: 20px; font-size: 12px; color: var(--dim); line-height: 1.8; }

.bars { display: flex; flex-direction: column; gap: 11px; }
.bar { display: grid; grid-template-columns: 150px 1fr 76px 46px; gap: 11px; align-items: center; font-size: 12px; }
.bl { font-weight: 700; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bt { height: 12px; background: var(--sunken); border-radius: 7px; overflow: hidden; }
.bt i { display: block; height: 100%; border-radius: 7px; transition: width .6s cubic-bezier(.2,.8,.2,1); }
.bv { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.bp { text-align: right; font-weight: 800; }

.srcs { display: flex; flex-direction: column; gap: 12px; }
.src { --h: var(--blue); }
.src-top { display: flex; justify-content: space-between; align-items: baseline; font-size: 12px; margin-bottom: 5px; }
.src-name { display: inline-flex; align-items: center; gap: 7px; font-weight: 700; }
.src-name i { width: 9px; height: 9px; border-radius: 3px; background: var(--h); }
.src-top b { font-size: 15px; font-variant-numeric: tabular-nums; }
.src-bar { height: 9px; background: var(--sunken); border-radius: 5px; overflow: hidden; }
.src-bar u { display: block; height: 100%; background: var(--h); text-decoration: none; border-radius: 5px; transition: width .6s; }
.src-hint { display: block; margin-top: 4px; font-size: 10px; color: var(--muted); }

.seg { display: flex; gap: 4px; padding: 4px; border-radius: 11px; background: var(--sunken); border: 1px solid var(--line); }
.seg button { padding: 7px 14px; border: none; border-radius: 8px; background: transparent; color: var(--dim); font: inherit; font-size: 12px; font-weight: 800; cursor: pointer; }
.seg button.on { background: linear-gradient(135deg, var(--blue), var(--violet)); color: #fff; }
.search { display: flex; align-items: center; gap: 9px; padding: 0 12px; height: 42px; max-width: 420px; margin-bottom: 14px; }
.search > i { color: #5A6899; font-size: 12px; }

.scroll { width: 100%; overflow: auto; scrollbar-width: thin; scrollbar-color: #5566B8 #0E1430; }
.scroll::-webkit-scrollbar { width: 12px; height: 12px; }
.scroll::-webkit-scrollbar-track { background: #0E1430; border-radius: 8px; }
.scroll::-webkit-scrollbar-thumb { background: linear-gradient(180deg, #6B7BDA, #414C99); border-radius: 8px; border: 3px solid #0E1430; }
.scroll::-webkit-scrollbar-thumb:hover { background: linear-gradient(180deg, var(--amber), #FF9F1C); }
table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 860px; }
th, td { padding: 12px; text-align: left; font-size: 13px; border-bottom: 1px solid rgba(255,255,255,.08); white-space: nowrap; }
.compact th, .compact td { padding: 7px 10px; font-size: 12px; }
th { position: sticky; top: 0; z-index: 3; background: #0C1229; font-size: 10px; letter-spacing: .08em; text-transform: uppercase; color: var(--dim); font-weight: 800; border-bottom: 1px solid var(--line2); }
tbody tr:hover { background: #212B5C; }
.num { text-align: right; } .dim { color: var(--muted); } .em { color: #6FF0C0; font-weight: 700; }
.clip { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }
.acts { display: flex; gap: 6px; }
.fieldval { background: var(--sunken); color: #FFD98A; padding: 3px 8px; border-radius: 6px; font-size: 12px; }
.idlink { display: inline-block; padding: 3px 9px; border-radius: 6px; background: #232D63; color: #A9BEFF; font-size: 11px; font-weight: 800; text-decoration: none; font-family: ui-monospace, Menlo, monospace; }
a.idlink:hover { background: var(--blue); color: #fff; }
.chip { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 10px; font-weight: 800; margin-left: 6px; }
.chip.gr { background: #0D3540; color: #9DE9F7; margin-left: 0; }
.chip.vi { background: #33206B; color: #E0C4FF; margin-left: 0; }
.chip.cy { background: #0D3540; color: #9DE9F7; }
.chip.am { background: #3A2E10; color: #FFD98A; margin-left: 0; }
.empty { text-align: center; color: var(--dim); padding: 34px 20px; font-size: 13px; display: flex; flex-direction: column; align-items: center; gap: 10px; grid-column: 1/-1; }
.empty i { font-size: 20px; color: var(--green); }
.empty.sm { padding: 18px; }

.cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); gap: 14px; }
.sg { border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; background: linear-gradient(180deg, #1B2450, #171F45); display: flex; flex-direction: column; gap: 9px; transition: .18s; }
.sg:hover { border-color: var(--blue); transform: translateY(-2px); }
.sg-top { display: flex; align-items: center; gap: 8px; }
.sg-title { font-size: 13px; font-weight: 700; }
.sg-found { display: flex; flex-direction: column; gap: 3px; font-size: 12px; color: var(--dim); }
.sg-found code { background: var(--sunken); color: #6FF0C0; padding: 3px 8px; border-radius: 6px; align-self: flex-start; font-weight: 700; }
.conf { display: flex; align-items: center; gap: 9px; }
.cbar { flex: 1; height: 7px; background: var(--sunken); border-radius: 4px; overflow: hidden; }
.cbar u { display: block; height: 100%; text-decoration: none; background: linear-gradient(90deg, var(--amber), #F97316); }
.cbar u.hi { background: linear-gradient(90deg, var(--green), var(--cyan)); }
.conf b { font-size: 12px; font-variant-numeric: tabular-nums; }
.why { margin: 0; font-size: 11px; color: var(--muted); line-height: 1.5; flex: 1; }
.sg-acts { display: flex; gap: 7px; }

.overlay { position: fixed; inset: 0; background: rgba(4,7,18,.72); backdrop-filter: blur(5px); z-index: 1000; display: grid; place-items: center; padding: 20px; }
.modal { background: var(--surf); border: 1px solid var(--line2); border-radius: 18px; padding: 22px 24px; width: min(520px, 100%); }
.modal h3 { margin: 0 0 10px; font-size: 16px; }
.modal code { background: var(--sunken); color: #FFD98A; padding: 2px 7px; border-radius: 5px; }
.modal-acts { display: flex; gap: 9px; margin-top: 16px; }

.toast { position: fixed; left: 50%; bottom: 26px; transform: translateX(-50%); z-index: 1200; display: flex; align-items: center; gap: 12px; background: var(--ink); border: 1px solid var(--line2); color: var(--text); padding: 13px 17px; border-radius: 14px; box-shadow: 0 18px 44px rgba(3,6,16,.6); font-size: 13px; max-width: min(600px, 92vw); }
.toast > i { color: var(--cyan); }
.undo { display: inline-flex; align-items: center; gap: 6px; background: #1E2757; border: 1px solid var(--line2); color: #fff; padding: 7px 12px; border-radius: 9px; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer; }
.undo:hover { background: var(--blue); border-color: transparent; }
.x { background: none; border: none; color: var(--muted); cursor: pointer; }
.pop-enter-active, .pop-leave-active { transition: .22s cubic-bezier(.2,.8,.2,1); }
.pop-enter-from, .pop-leave-to { opacity: 0; }

@media (max-width: 1000px) {
  .el { padding: 14px; border-radius: 20px; }
  .inner { padding: 20px; }
  .right { align-items: flex-start; }
  .tools { grid-template-columns: 1fr 1fr; }
  .bar { grid-template-columns: 120px 1fr 66px 40px; }
}
@media (max-width: 560px) { .tools { grid-template-columns: 1fr; } .left h1 { font-size: 25px; } }
</style>