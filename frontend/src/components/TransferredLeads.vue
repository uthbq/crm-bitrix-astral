<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue';
import { API } from '../api';
import { shortenProductName, shortenProductsList } from '../productFormat';

const toLocalYmd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftLocalDays = (ymd: string, delta: number) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return toLocalYmd(new Date(y, m - 1, d + delta));
};
const todayYmd = () => toLocalYmd(new Date());
const currentYm = () => todayYmd().slice(0, 7);
const monthBounds = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return { start: '', end: '' };
  const lastDay = new Date(y, m, 0).getDate();
  return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, '0')}` };
};

const loading = ref(false);
const summary = ref<any>({});
const items = ref<any[]>([]);
const departmentsList = ref<any[]>([]);
const basesList = ref<any[]>([]);
const sourcesList = ref<any[]>([]);

const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');
const showPortalBox = ref(false);

const filters = reactive({
  period: 'month',
  customMonth: currentYm(),
  department_id: 'TM_ALL' as string | number,
  base_id: '',
  source_id: '',
  stage_semantic: '',
  overdue_only: false,
  overdueDays: 3,
  search: ''
});

const showProducts = ref(false);
const productsLoading = ref(false);
const productDeal = ref<any>(null);
const productRows = ref<any[]>([]);

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const formatDate = (s: string) => {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d.getTime()) ? String(s).slice(0, 10) : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
};
const formatShortList = (raw: any) => {
  const arr = shortenProductsList(raw);
  return arr.length ? arr.join(', ') : '—';
};

const savePortal = () => {
  portalUrl.value = portalUrl.value.trim().replace(/\/+$/, '');
  localStorage.setItem('b24_portal_url', portalUrl.value);
  showPortalBox.value = false;
};
const b24Link = (type: 'deal' | 'lead', id: any) => {
  const base = portalUrl.value.trim().replace(/\/+$/, '');
  return base && id ? `${base}/crm/${type}/details/${id}/` : '';
};

const getDates = () => {
  const today = todayYmd();
  if (filters.period === 'all') return { start: '', end: '' };
  if (filters.period === 'today') return { start: today, end: today };
  if (filters.period === 'yesterday') { const y = shiftLocalDays(today, -1); return { start: y, end: y }; }
  if (filters.period === 'week') return { start: shiftLocalDays(today, -6), end: today };
  if (filters.period === 'month') return { start: shiftLocalDays(today, -29), end: today };
  if (filters.period === 'exact_month') return monthBounds(filters.customMonth || currentYm());
  return { start: '', end: '' };
};

const wonRate = computed(() => {
  const tot = summary.value?.total_transferred || 0;
  const won = summary.value?.won_deals || 0;
  return tot > 0 ? Math.round((won / tot) * 100) : 0;
});

const loadDictionaries = async () => {
  try {
    const [d, b, s] = await Promise.all([
      fetch(`${API}/departments`), fetch(`${API}/bases`), fetch(`${API}/sources`)
    ]);
    if (d.ok) departmentsList.value = await d.json();
    if (b.ok) basesList.value = await b.json();
    if (s.ok) sourcesList.value = await s.json();
  } catch {}
};

const loadData = async () => {
  loading.value = true;
  const { start, end } = getDates();
  const p = new URLSearchParams({ limit: '300', overdueDays: String(filters.overdueDays || 3) });
  if (start) p.append('startDate', start);
  if (end) p.append('endDate', end);
  if (filters.department_id) p.append('department_id', String(filters.department_id));
  if (filters.base_id) p.append('base_id', String(filters.base_id));
  if (filters.source_id) p.append('source_id', filters.source_id);
  if (filters.stage_semantic) p.append('stage_semantic', filters.stage_semantic);
  if (filters.overdue_only) p.append('overdue_only', 'true');
  if (filters.search.trim()) p.append('search', filters.search.trim());

  try {
    const res = await fetch(`${API}/analytics/transferred-leads?${p}`);
    if (res.ok) {
      const data = await res.json();
      summary.value = data.summary || {};
      items.value = data.items || [];
    }
  } catch (e) {
    console.error('Ошибка загрузки переданных лидов:', e);
  } finally {
    loading.value = false;
  }
};

const openProducts = async (dealId: number) => {
  showProducts.value = true;
  productsLoading.value = true;
  productDeal.value = null;
  productRows.value = [];
  try {
    const res = await fetch(`${API}/deals/${dealId}/products`);
    if (res.ok) {
      const data = await res.json();
      productDeal.value = data.deal;
      productRows.value = data.rows || [];
    }
  } catch {} finally { productsLoading.value = false; }
};

const csvCell = (v: any): string => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const exportCsv = () => {
  let csv = 'Менеджер ТМ;Дата передачи;База;ИНН;Компания;Ссылка Б24;ID сделки;ID лида;Ответственный ОП;Город / регион;Продукт;Стадия;Статус;Сумма ₽;Дней без активности\n';
  for (const r of items.value) {
    const statusText = r.stage_semantic === 'S' ? 'Оплачено' : (r.stage_semantic === 'F' ? 'Отказ' : 'В работе');
    csv += [
      r.tm_manager_name, formatDate(r.transferred_at), r.base_name, r.inn || '', r.company_name,
      b24Link('deal', r.deal_id) || `#${r.deal_id}`, r.deal_id, r.lead_id || '',
      r.sales_manager_name, r.city_region, r.product_name, r.stage_name, statusText,
      r.amount || 0, r.days_inactive ?? 0
    ].map(csvCell).join(';') + '\n';
  }
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url; link.download = `Переданные_лиды_${todayYmd()}.csv`;
  document.body.appendChild(link); link.click(); document.body.removeChild(link); URL.revokeObjectURL(url);
};

onMounted(() => { loadDictionaries(); loadData(); });
</script>

<template>
  <div class="tl">
    <div class="tl-head">
      <div>
        <h2><i class="fas fa-paper-plane"></i> Переданные лиды (реестр и судьба сделок)</h2>
        <p>Автоматическая сводка в формате реестра: сколько ушло в рубли, стадии в ОП и подсветка просрочек без активности</p>
      </div>
      <div class="tl-actions">
        <button @click="showPortalBox = !showPortalBox" class="tl-btn-sec"><i class="fas fa-link"></i> Портал Б24</button>
        <button @click="exportCsv" class="tl-btn-exp" :disabled="!items.length"><i class="fas fa-file-export"></i> Выгрузить CSV</button>
      </div>
    </div>

    <div v-if="showPortalBox" class="tl-portal-box">
      <label>Адрес корпоративного портала Битрикс24 (для прямых ссылок в таблице)</label>
      <div class="tl-portal-row">
        <input v-model="portalUrl" placeholder="https://yourcompany.bitrix24.ru" class="tl-input" />
        <button @click="savePortal" class="tl-btn-prim">Сохранить</button>
      </div>
    </div>

    <div class="tl-filters">
      <div class="tl-fg" style="max-width: 175px;">
        <label>Период передачи</label>
        <select v-model="filters.period" @change="loadData" class="tl-input">
          <option value="today">Сегодня</option>
          <option value="yesterday">Вчера</option>
          <option value="week">Последние 7 дней</option>
          <option value="month">Последние 30 дней</option>
          <option value="exact_month">Выбрать месяц</option>
          <option value="all">За всё время</option>
        </select>
      </div>
      <div v-if="filters.period === 'exact_month'" class="tl-fg" style="max-width: 165px;">
        <label>Месяц</label>
        <input type="month" v-model="filters.customMonth" @change="loadData" class="tl-input picker" />
      </div>
      <div class="tl-fg">
        <label>Отдел ТМ</label>
        <select v-model="filters.department_id" @change="loadData" class="tl-input">
          <option value="TM_ALL">★ Весь ТМ (Корп + Масс)</option>
          <option value="">Все отделы</option>
          <option v-for="d in departmentsList" :key="d.id" :value="d.id">{{ d.name }}</option>
        </select>
      </div>
      <div class="tl-fg">
        <label>База</label>
        <select v-model="filters.base_id" @change="loadData" class="tl-input">
          <option value="">Все базы</option>
          <option v-for="b in basesList" :key="b.id" :value="b.id">{{ b.name }}</option>
        </select>
      </div>
      <div class="tl-fg" style="max-width: 165px;">
        <label>Статус сделки</label>
        <select v-model="filters.stage_semantic" @change="loadData" class="tl-input">
          <option value="">Все статусы</option>
          <option value="P">В работе (ОП)</option>
          <option value="S">Оплачено (ушло в ₽)</option>
          <option value="F">Отказ / проиграно</option>
        </select>
      </div>
      <div class="tl-fg" style="min-width: 200px;">
        <label>Поиск (компания, ИНН, ID)</label>
        <input v-model="filters.search" @keyup.enter="loadData" placeholder="ИНН, название или #ID…" class="tl-input" />
      </div>
      <label class="tl-overdue-chk">
        <input type="checkbox" v-model="filters.overdue_only" @change="loadData" />
        <span>⚠️ Просрочка ≥ {{ filters.overdueDays }} дн.</span>
      </label>
      <button @click="loadData" class="tl-btn-prim" :disabled="loading"><i class="fas fa-search"></i> Показать</button>
    </div>

    <div class="tl-kpis">
      <div class="tl-kpi">
        <span class="t">Всего передано</span>
        <strong class="v">{{ money(summary.total_transferred) }}</strong>
        <span class="s">В работе у ОП: <strong>{{ money(summary.in_work) }}</strong></span>
      </div>
      <div class="tl-kpi green">
        <span class="t">Ушло в рубли (оплачено)</span>
        <strong class="v">{{ money(summary.won_amount) }} ₽</strong>
        <span class="s">Оплат: <strong>{{ money(summary.won_deals) }}</strong> (конв. {{ wonRate }}%)</span>
      </div>
      <div class="tl-kpi blue">
        <span class="t">В воронке (в работе)</span>
        <strong class="v">{{ money(summary.pipeline_amount) }} ₽</strong>
        <span class="s">Отказов ОП: <strong>{{ money(summary.lost_deals) }}</strong></span>
      </div>
      <div class="tl-kpi red">
        <span class="t">Просрочено (≥ {{ filters.overdueDays }} дн. тишины)</span>
        <strong class="v">{{ money(summary.overdue_count) }}</strong>
        <span class="s">В работе без активности и звонков</span>
      </div>
    </div>

    <div class="tl-card">
      <div class="tl-card-head">
        <h3><i class="fas fa-table"></i> Реестр переданных лидов ({{ items.length }})</h3>
        <span class="tl-hint">Менеджер ТМ закреплён слева · клик по продукту открывает позиции сделки</span>
      </div>
      <div v-if="loading" class="tl-empty">Загрузка реестра…</div>
      <div v-else class="tl-scroll">
        <table class="tl-table">
          <thead>
            <tr>
              <th class="sticky-col">Менеджер ТМ</th>
              <th>Дата</th>
              <th>База (сегмент)</th>
              <th>ИНН</th>
              <th>Компания</th>
              <th>Ссылка Б24</th>
              <th>Ответственный ОП</th>
              <th>Город / филиал</th>
              <th>Продукт</th>
              <th>Стадия в ОП</th>
              <th style="text-align: right;">Сумма ₽</th>
              <th>Активность</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="!items.length"><td colspan="12" class="tl-empty">Переданных лидов по фильтрам не найдено</td></tr>
            <tr v-for="r in items" :key="r.deal_id" :class="{ 'row-overdue': r.is_overdue }">
              <td class="sticky-col">
                <strong>{{ r.tm_manager_name }}</strong>
                <div class="tl-sub">{{ r.tm_department }}</div>
              </td>
              <td>{{ formatDate(r.transferred_at) }}</td>
              <td><strong>{{ r.base_name }}</strong></td>
              <td class="tl-mono">{{ r.inn || '—' }}</td>
              <td class="tl-wrap"><strong>{{ r.company_name }}</strong></td>
              <td>
                <a v-if="b24Link('deal', r.deal_id)" :href="b24Link('deal', r.deal_id)" target="_blank" rel="noopener" class="b24-chip link">
                  Сделка #{{ r.deal_id }}
                </a>
                <span v-else class="b24-chip">Сделка #{{ r.deal_id }}</span>
                <div v-if="r.lead_id" style="margin-top: 3px;">
                  <a v-if="b24Link('lead', r.lead_id)" :href="b24Link('lead', r.lead_id)" target="_blank" rel="noopener" class="b24-sub-link">
                    Лид #{{ r.lead_id }}
                  </a>
                  <span v-else class="tl-sub">Лид #{{ r.lead_id }}</span>
                </div>
              </td>
              <td>{{ r.sales_manager_name }}</td>
              <td class="tl-muted">{{ r.city_region }}</td>
              <td class="tl-wrap">
                <span class="tl-link" @click="openProducts(r.deal_id)" :title="r.products_list">
                  <strong>{{ r.product_name }}</strong>
                </span>
                <span v-if="r.is_cross_sale" class="badge amber">кросс</span>
              </td>
              <td class="tl-wrap">
                <span :class="['badge', r.stage_semantic === 'S' ? 'green' : (r.stage_semantic === 'F' ? 'red' : 'blue')]">
                  {{ r.stage_name }}
                </span>
                <div class="tl-sub">{{ r.category_name }}</div>
              </td>
              <td style="text-align: right; font-weight: 700;" :class="r.stage_semantic === 'S' ? 'c-green' : ''">
                {{ r.amount ? money(r.amount) + ' ₽' : '—' }}
              </td>
              <td>
                <span v-if="r.is_overdue" class="badge red" :title="`Последняя активность: ${formatDate(r.last_activity_at)}`">
                  ⚠️ {{ r.days_inactive }} дн. тишины
                </span>
                <span v-else-if="r.stage_semantic === 'S'" class="badge green">Оплачено</span>
                <span v-else-if="r.stage_semantic === 'F'" class="badge gray">Закрыто</span>
                <span v-else class="tl-sub">{{ formatDate(r.last_activity_at) }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="showProducts" class="tl-overlay" @click.self="showProducts = false">
      <div class="tl-modal">
        <div class="tl-modal-h">
          <h3>Товары сделки #{{ productDeal?.bitrix_deal_id }}</h3>
          <button @click="showProducts = false" class="tl-x">✖</button>
        </div>
        <div class="tl-modal-b">
          <div v-if="productsLoading" class="tl-empty">Загрузка позиций…</div>
          <template v-else>
            <div class="tl-deal-meta">
              <div><span>Компания:</span> <strong>{{ productDeal?.company_title || '—' }}</strong></div>
              <div><span>ИНН:</span> {{ productDeal?.inn || '—' }}</div>
              <div><span>База:</span> {{ productDeal?.base_name || 'Без базы' }}</div>
              <div><span>Сумма:</span> <strong class="c-green">{{ money(productDeal?.amount) }} ₽</strong></div>
            </div>
            <table class="tl-table" style="min-width: 520px;">
              <thead><tr><th>Товар / тариф</th><th>Группа</th><th style="text-align: right;">Кол-во</th><th style="text-align: right;">Сумма</th></tr></thead>
              <tbody>
                <tr v-if="!productRows.length"><td colspan="4" class="tl-empty">Детальные строки не загружены ({{ formatShortList(productDeal?.product_field) }})</td></tr>
                <tr v-for="(p, i) in productRows" :key="i">
                  <td class="tl-wrap"><strong>{{ shortenProductName(p.product_name) }}</strong></td>
                  <td class="tl-muted">{{ p.product_group || '—' }}</td>
                  <td style="text-align: right;">{{ p.quantity }}</td>
                  <td style="text-align: right; font-weight: 700;">{{ money(p.sum) }} ₽</td>
                </tr>
              </tbody>
            </table>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.tl { width: 100%; display: flex; flex-direction: column; gap: 16px; font-family: var(--font, Arial, sans-serif); }
.tl-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.tl-head h2 { margin: 0 0 4px; font-size: 22px; display: flex; align-items: center; gap: 10px; color: var(--text, #182338); }
.tl-head h2 i { color: var(--accent, #4c6fff); }
.tl-head p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); }
.tl-actions { display: flex; gap: 8px; }
.tl-btn-sec { background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); padding: 9px 14px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; }
.tl-btn-prim { background: var(--accent, #4c6fff); color: #fff; border: none; padding: 9px 15px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; height: 38px; }
.tl-btn-exp { background: var(--success, #0fa968); color: #fff; border: none; padding: 9px 15px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; }
.tl-btn-exp:disabled { background: #b9c0cc; cursor: not-allowed; }
.tl-portal-box { background: #fff; border: 1px solid var(--border, #e4e9f2); border-left: 4px solid var(--accent, #4c6fff); border-radius: 12px; padding: 14px 18px; }
.tl-portal-box label { display: block; font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); margin-bottom: 8px; }
.tl-portal-row { display: flex; gap: 10px; }
.tl-filters { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px 18px; display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.tl-fg { flex: 1; min-width: 150px; display: flex; flex-direction: column; gap: 5px; }
.tl-fg label { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); }
.tl-input { padding: 9px 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; font-size: 13px; width: 100%; box-sizing: border-box; background: #fff; outline: none; }
.tl-input.picker { border-color: var(--accent, #4c6fff); background: #f5f8ff; font-weight: 700; }
.tl-overdue-chk { display: inline-flex; align-items: center; gap: 7px; height: 38px; padding: 0 12px; border-radius: 8px; background: #fdecec; border: 1px solid #f8c9cb; color: #c93a3f; font-size: 12px; font-weight: 700; cursor: pointer; }
.tl-kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 14px; }
.tl-kpi { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 15px 18px; display: flex; flex-direction: column; gap: 4px; }
.tl-kpi.green { border-left: 4px solid #0fa968; } .tl-kpi.blue { border-left: 4px solid #4c6fff; } .tl-kpi.red { border-left: 4px solid #e5484d; }
.tl-kpi .t { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); }
.tl-kpi .v { font-size: 24px; font-weight: 800; color: var(--text, #182338); }
.tl-kpi.green .v { color: #0fa968; } .tl-kpi.blue .v { color: #4c6fff; } .tl-kpi.red .v { color: #e5484d; }
.tl-kpi .s { font-size: 12px; color: var(--text-muted, #68758c); }
.tl-card { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 18px; }
.tl-card-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.tl-card-head h3 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 8px; }
.tl-hint { font-size: 12px; color: var(--text-muted, #68758c); }
.tl-scroll { width: 100%; max-height: 540px; overflow: auto; }
.tl-table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 1120px; }
.tl-table th, .tl-table td { padding: 9px 11px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 12.5px; white-space: nowrap; }
.tl-table th { background: #f6f8fc; color: var(--text-muted, #68758c); font-size: 11px; text-transform: uppercase; font-weight: 700; position: sticky; top: 0; z-index: 3; }
.tl-table th.sticky-col { position: sticky; left: 0; z-index: 5; background: #f6f8fc; box-shadow: 2px 0 6px -2px rgba(0,0,0,.1); }
.tl-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #fff; box-shadow: 2px 0 6px -2px rgba(0,0,0,.08); }
.row-overdue td { background: #fff7f7; } .row-overdue td.sticky-col { background: #fff7f7; }
.tl-wrap { white-space: normal !important; max-width: 240px; line-height: 1.35; }
.tl-mono { font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
.tl-sub { font-size: 11px; color: var(--text-muted, #68758c); }
.tl-muted { color: var(--text-muted, #68758c); }
.tl-empty { text-align: center; color: var(--text-muted, #68758c); padding: 26px !important; }
.tl-link { cursor: pointer; text-decoration: underline dashed #94a3b8; }
.tl-link:hover { color: var(--accent, #4c6fff); }
.b24-chip { background: #eef2ff; color: #3a59e8; padding: 3px 8px; border-radius: 6px; font-weight: 700; font-size: 11.5px; display: inline-block; text-decoration: none; }
.b24-chip.link:hover { background: #3a59e8; color: #fff; }
.b24-sub-link { font-size: 11px; color: #3a59e8; text-decoration: none; }
.badge { display: inline-block; padding: 3px 7px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.badge.green { background: #e7f7ef; color: #0d7a4d; } .badge.red { background: #fdecec; color: #c93a3f; }
.badge.blue { background: #eef2ff; color: #3a59e8; } .badge.amber { background: #fff4e5; color: #c05621; margin-left: 5px; }
.badge.gray { background: #f1f5f9; color: #475569; }
.c-green { color: #0fa968; }
.tl-overlay { position: fixed; inset: 0; background: rgba(15,23,42,.5); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.tl-modal { background: #fff; border-radius: 14px; width: 100%; max-width: 820px; max-height: 86vh; display: flex; flex-direction: column; }
.tl-modal-h { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid var(--border, #e4e9f2); }
.tl-modal-h h3 { margin: 0; font-size: 16px; }
.tl-x { background: none; border: none; font-size: 18px; cursor: pointer; }
.tl-modal-b { padding: 18px 20px; overflow-y: auto; }
.tl-deal-meta { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; background: #f8f9fc; padding: 12px; border-radius: 8px; margin-bottom: 14px; font-size: 13px; }
</style>