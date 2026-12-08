<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue';
import { API } from '../api';

const tab = ref<'list' | 'dims'>('list');
const loading = ref(false);
const error = ref('');
const rows = ref<any[]>([]);
const hasMore = ref(false);
const okvedList = ref<any[]>([]);
const dims = ref<any>(null);
const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');

const filters = reactive({
  q: '', region: '', status: '', ownership: '', okved: '', timezone: '',
  has_lpr: false, sort: 'amount', period: 'all'
});

const showCard = ref(false);
const cardLoading = ref(false);
const card = ref<any>(null);

const STATUS_LABELS: Record<string, string> = {
  ACTIVE: 'Действующая',
  LIQUIDATING: 'В ликвидации',
  LIQUIDATED: 'Ликвидирована',
  BANKRUPT: 'Банкрот',
  REORGANIZING: 'Реорганизация'
};
const statusLabel = (s: string) => STATUS_LABELS[s] || s || '—';
const statusClass = (s: string) =>
  s === 'ACTIVE' ? 'ok' : (s === 'LIQUIDATED' || s === 'BANKRUPT') ? 'bad' : 'warn';

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const formatDate = (s: string) => {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
};
const b24Link = (type: string, id: any) => {
  const base = portalUrl.value.trim().replace(/\/+$/, '');
  return base ? `${base}/crm/${type}/details/${id}/` : '';
};

const regions = computed(() => [...new Set(rows.value.map(r => r.region).filter(Boolean))].sort());
const timezones = computed(() => [...new Set(rows.value.map(r => r.timezone).filter(Boolean))].sort());
const deadCount = computed(() => rows.value.filter(r => r.status && r.status !== 'ACTIVE').length);

const periodDates = () => {
  if (filters.period === 'all') return { start: '', end: '' };
  const end = new Date().toISOString().slice(0, 10);
  const d = new Date();
  if (filters.period === 'week') d.setDate(d.getDate() - 7);
  else if (filters.period === 'month') d.setMonth(d.getMonth() - 1);
  else if (filters.period === 'year') d.setFullYear(d.getFullYear() - 1);
  return { start: d.toISOString().slice(0, 10), end };
};

const loadCompanies = async (append = false) => {
  loading.value = true; error.value = '';
  const p = new URLSearchParams();
  p.append('limit', '50');
  p.append('offset', append ? String(rows.value.length) : '0');
  if (filters.q.trim()) p.append('q', filters.q.trim());
  if (filters.region) p.append('region', filters.region);
  if (filters.status) p.append('status', filters.status);
  if (filters.ownership) p.append('ownership', filters.ownership);
  if (filters.okved) p.append('okved', filters.okved);
  if (filters.timezone) p.append('timezone', filters.timezone);
  if (filters.has_lpr) p.append('has_lpr', 'true');
  p.append('sort', filters.sort);
  try {
    const res = await fetch(`${API}/companies?${p}`);
    const data = await res.json();
    if (!res.ok) { error.value = data.error || 'Ошибка загрузки'; rows.value = []; hasMore.value = false; return; }
    rows.value = append ? [...rows.value, ...(data.rows || [])] : (data.rows || []);
    hasMore.value = !!data.has_more;
  } catch { error.value = 'Нет связи с сервером'; }
  finally { loading.value = false; }
};

const loadDims = async () => {
  loading.value = true; error.value = '';
  const { start, end } = periodDates();
  const p = new URLSearchParams();
  if (start) p.append('startDate', start);
  if (end) p.append('endDate', end);
  try {
    const res = await fetch(`${API}/analytics/company-dimensions?${p}`);
    const data = await res.json();
    if (res.ok) dims.value = data;
    else error.value = data.error || 'Ошибка загрузки разрезов';
  } catch { error.value = 'Нет связи с сервером'; }
  finally { loading.value = false; }
};

const loadOkved = async () => {
  try {
    const res = await fetch(`${API}/okved`);
    if (res.ok) okvedList.value = await res.json();
  } catch {}
};

const openCard = async (inn: string) => {
  showCard.value = true; cardLoading.value = true; card.value = null;
  try {
    const res = await fetch(`${API}/companies/${inn}`);
    if (res.ok) card.value = await res.json();
  } catch {}
  finally { cardLoading.value = false; }
};

const reload = () => { tab.value === 'list' ? loadCompanies(false) : loadDims(); };
const switchTab = (t: 'list' | 'dims') => { tab.value = t; reload(); };

const csvCell = (v: any) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const download = (csv: string, filename: string) => {
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  const url = URL.createObjectURL(blob);
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  URL.revokeObjectURL(url);
};
const exportCompanies = () => {
  let csv = 'ИНН;Компания;Форма;Статус;Дата регистрации;Возраст;Регион;Город;Часовой пояс;Собственность;ОКВЭД;Название ОКВЭД;ЛПР;Должность;Лидов;Кач.лидов;Сделок;Оплачено;Наши оплаты\n';
  rows.value.forEach(r => {
    csv += [r.inn, r.company_name, r.opf_short, statusLabel(r.status), r.registration_date, r.age_years,
      r.region, r.city, r.timezone, r.ownership, r.okved, r.okved_name, r.lpr_name, r.lpr_post,
      r.leads_count, r.quality_leads, r.deals_count, r.won_deals, r.our_amount].map(csvCell).join(';') + '\n';
  });
  download(csv, 'Компании.csv');
};

onMounted(() => { loadOkved(); loadCompanies(); });
</script>

<template>
  <div class="cb">
    <div class="cb-head">
      <div>
        <h2><i class="fas fa-building"></i> Компании</h2>
        <p>Данные ЕГРЮЛ/ЕГРИП из Dadata: статус, возраст, регион, часовой пояс и руководитель. Рядом — наши лиды, сделки и оплаты.</p>
      </div>
      <div class="cb-actions">
        <button class="cb-btn" @click="reload" :disabled="loading"><i class="fas fa-rotate"></i> Обновить</button>
        <button class="cb-btn primary" @click="exportCompanies" :disabled="!rows.length"><i class="fas fa-file-export"></i> CSV</button>
      </div>
    </div>

    <div class="cb-tabs">
      <button :class="['cb-tab', { active: tab === 'list' }]" @click="switchTab('list')">
        <i class="fas fa-list"></i> Список компаний
      </button>
      <button :class="['cb-tab', { active: tab === 'dims' }]" @click="switchTab('dims')">
        <i class="fas fa-chart-pie"></i> Разрезы
      </button>
    </div>

    <div v-if="error" class="cb-error">{{ error }}</div>

    
    <template v-if="tab === 'list'">
      <div class="cb-filters">
        <div class="cb-f wide">
          <label>Поиск</label>
          <input v-model="filters.q" placeholder="Название или ИНН" @keyup.enter="loadCompanies(false)" />
        </div>
        <div class="cb-f">
          <label>Статус</label>
          <select v-model="filters.status" @change="loadCompanies(false)">
            <option value="">Любой</option>
            <option v-for="(l, k) in STATUS_LABELS" :key="k" :value="k">{{ l }}</option>
          </select>
        </div>
        <div class="cb-f">
          <label>Регион</label>
          <select v-model="filters.region" @change="loadCompanies(false)">
            <option value="">Любой</option>
            <option v-for="r in regions" :key="r" :value="r">{{ r }}</option>
          </select>
        </div>
        <div class="cb-f">
          <label>Часовой пояс</label>
          <select v-model="filters.timezone" @change="loadCompanies(false)">
            <option value="">Любой</option>
            <option v-for="t in timezones" :key="t" :value="t">{{ t }}</option>
          </select>
        </div>
        <div class="cb-f">
          <label>Собственность</label>
          <select v-model="filters.ownership" @change="loadCompanies(false)">
            <option value="">Любая</option>
            <option value="Частная">Частная</option>
            <option value="Государственная">Государственная</option>
            <option value="Муниципальная">Муниципальная</option>
          </select>
        </div>
        <div class="cb-f">
          <label>ОКВЭД</label>
          <select v-model="filters.okved" @change="loadCompanies(false)">
            <option value="">Любой</option>
            <option v-for="o in okvedList" :key="o.code" :value="o.code">{{ o.code }}{{ o.name ? ' — ' + o.name : '' }}</option>
          </select>
        </div>
        <div class="cb-f">
          <label>Сортировка</label>
          <select v-model="filters.sort" @change="loadCompanies(false)">
            <option value="amount">По нашим оплатам</option>
            <option value="leads">По числу лидов</option>
            <option value="age">Сначала молодые</option>
            <option value="name">По названию</option>
          </select>
        </div>
        <label class="cb-check">
          <input type="checkbox" v-model="filters.has_lpr" @change="loadCompanies(false)" />
          <span>Только с известным ЛПР</span>
        </label>
      </div>

      <div class="cb-chips">
        <span class="cb-chip">Загружено: <strong>{{ rows.length }}</strong></span>
        <span v-if="deadCount" class="cb-chip warn">
          <i class="fas fa-triangle-exclamation"></i> Не действующие: <strong>{{ deadCount }}</strong>
        </span>
        <span class="cb-chip muted">Нажми на строку — карточка компании с лидами и сделками</span>
      </div>

      <div class="cb-card">
        <div v-if="loading && !rows.length" class="cb-empty">Загрузка компаний…</div>
        <div v-else-if="!rows.length" class="cb-empty">
          Компании не найдены. Данные появляются по мере обогащения ИНН из Dadata.
        </div>
        <div v-else class="cb-scroll">
          <table class="cb-table">
            <thead>
              <tr>
                <th>Компания</th><th>ИНН</th><th>Статус</th><th>Возраст</th>
                <th>Регион</th><th>Пояс</th><th>ОКВЭД</th><th>ЛПР</th>
                <th style="text-align:right;">Лидов</th><th style="text-align:right;">Кач.</th>
                <th style="text-align:right;">Сделок</th><th style="text-align:right;">Наши оплаты</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rows" :key="r.inn" @click="openCard(r.inn)">
                <td class="cb-name">
                  <strong>{{ r.short_name || r.company_name || '—' }}</strong>
                  <span v-if="r.opf_short" class="cb-tag">{{ r.opf_short }}</span>
                </td>
                <td class="cb-muted">{{ r.inn }}</td>
                <td><span :class="['cb-badge', statusClass(r.status)]">{{ statusLabel(r.status) }}</span></td>
                <td>{{ r.age_years ? r.age_years + ' г.' : '—' }}</td>
                <td class="cb-muted">{{ r.region || '—' }}</td>
                <td><span v-if="r.timezone" class="cb-tag tz">{{ r.timezone }}</span><span v-else class="cb-muted">—</span></td>
                <td class="cb-okved" :title="r.okved_name">
                  <span v-if="r.okved" class="cb-badge purple">{{ r.okved }}</span>
                  <span v-else class="cb-muted">—</span>
                </td>
                <td class="cb-lpr" :title="r.lpr_post">{{ r.lpr_name || '—' }}</td>
                <td style="text-align:right;">{{ r.leads_count }}</td>
                <td style="text-align:right; color:#4c6fff; font-weight:700;">{{ r.quality_leads }}</td>
                <td style="text-align:right;">{{ r.deals_count }}</td>
                <td style="text-align:right; color:#0fa968; font-weight:700;">{{ money(r.our_amount) }} ₽</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="hasMore" class="cb-more">
          <button class="cb-btn" @click="loadCompanies(true)" :disabled="loading">
            <i :class="loading ? 'fas fa-spinner fa-spin' : 'fas fa-angles-down'"></i> Показать ещё 50
          </button>
        </div>
      </div>
      <p class="cb-note">
        «Наши оплаты» — сумма успешных сделок по этой компании в нашей CRM. Выручка компании из ФНС
        на текущем тарифе Dadata не отдаётся, поэтому сегменты считаются по нашим оплатам.
      </p>
    </template>

    
    <template v-else>
      <div class="cb-filters">
        <div class="cb-f">
          <label>Период</label>
          <select v-model="filters.period" @change="loadDims">
            <option value="all">За всё время</option>
            <option value="week">Последние 7 дней</option>
            <option value="month">Последние 30 дней</option>
            <option value="year">Последний год</option>
          </select>
        </div>
      </div>

      <div v-if="loading" class="cb-empty">Считаем разрезы…</div>
      <template v-else-if="dims">
        <div v-if="dims.offHours?.total_calls" class="cb-card cb-offhours">
          <h3><i class="fas fa-clock"></i> Звонки в местном времени компании</h3>
          <div class="cb-off-grid">
            <div class="cb-off-kpi">
              <span>Всего исходящих</span>
              <strong>{{ dims.offHours.total_calls }}</strong>
            </div>
            <div class="cb-off-kpi warn">
              <span>Вне рабочего окна</span>
              <strong>{{ dims.offHours.off_hours_calls }}</strong>
            </div>
            <div class="cb-off-kpi warn">
              <span>Доля</span>
              <strong>{{ dims.offHours.off_hours_share ?? '—' }}%</strong>
            </div>
          </div>
          <p class="cb-note">Окно: {{ dims.offHours.work_window }}. Часовой пояс берётся из адреса компании в Dadata.</p>
          <div class="cb-scroll">
            <table class="cb-table">
              <thead><tr><th>Пояс компании</th><th style="text-align:right;">Звонков</th><th style="text-align:right;">Вне окна</th><th style="text-align:right;">Средний час</th></tr></thead>
              <tbody>
                <tr v-for="t in dims.offHours.by_timezone" :key="t.tz">
                  <td><span class="cb-tag tz">{{ t.tz }}</span></td>
                  <td style="text-align:right;">{{ t.calls_count }}</td>
                  <td style="text-align:right; color:#c05621; font-weight:700;">{{ t.off_hours }}</td>
                  <td style="text-align:right;">{{ t.avg_local_hour }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="cb-card">
          <h3><i class="fas fa-sack-dollar"></i> Сегменты компаний по нашим оплатам</h3>
          <div class="cb-scroll">
            <table class="cb-table">
              <thead><tr><th>Сегмент</th><th style="text-align:right;">Компаний</th><th style="text-align:right;">Сделок</th><th style="text-align:right;">Оплачено</th><th style="text-align:right;">Сумма</th></tr></thead>
              <tbody>
                <tr v-for="s in dims.segments" :key="s.label">
                  <td><strong>{{ s.label }}</strong></td>
                  <td style="text-align:right;">{{ s.companies }}</td>
                  <td style="text-align:right;">{{ s.deals_count }}</td>
                  <td style="text-align:right;">{{ s.won_deals }}</td>
                  <td style="text-align:right; color:#0fa968; font-weight:700;">{{ money(s.amount) }} ₽</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div v-for="block in [
          { key: 'statuses', title: 'Статус компании', icon: 'fa-heart-pulse' },
          { key: 'regions', title: 'Регион', icon: 'fa-map-location-dot' },
          { key: 'timezones', title: 'Часовой пояс', icon: 'fa-clock' },
          { key: 'ownership', title: 'Форма собственности', icon: 'fa-landmark' }
        ]" :key="block.key" class="cb-card">
          <h3><i :class="['fas', block.icon]"></i> {{ block.title }}</h3>
          <div class="cb-scroll cb-scroll-360">
            <table class="cb-table">
              <thead>
                <tr>
                  <th>{{ block.title }}</th><th style="text-align:right;">Лидов</th>
                  <th style="text-align:right;">Кач. лидов</th><th style="text-align:right;">Конверсия</th>
                  <th style="text-align:right;">Отказы</th><th style="text-align:right;">Сделок</th>
                  <th style="text-align:right;">Оплачено</th><th style="text-align:right;">Сумма</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!dims[block.key]?.length"><td colspan="8" class="cb-empty">Нет данных</td></tr>
                <tr v-for="r in dims[block.key]" :key="r.key">
                  <td>
                    <strong v-if="block.key === 'statuses'">
                      <span :class="['cb-badge', statusClass(r.key)]">{{ statusLabel(r.key) }}</span>
                    </strong>
                    <strong v-else>{{ r.key }}</strong>
                  </td>
                  <td style="text-align:right;">{{ r.leads_count }}</td>
                  <td style="text-align:right; color:#4c6fff; font-weight:700;">{{ r.quality_leads }}</td>
                  <td style="text-align:right;">{{ r.quality_rate !== null ? r.quality_rate + '%' : '—' }}</td>
                  <td style="text-align:right; color:#e5484d;">{{ r.refusals }}</td>
                  <td style="text-align:right;">{{ r.deals_count }}</td>
                  <td style="text-align:right;">{{ r.won_deals }}</td>
                  <td style="text-align:right; color:#0fa968; font-weight:700;">{{ money(r.won_amount) }} ₽</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div v-if="dims.notes?.length" class="cb-notes">
          <strong><i class="fas fa-circle-info"></i> Ограничения данных</strong>
          <ul><li v-for="(n, i) in dims.notes" :key="i">{{ n }}</li></ul>
        </div>
      </template>
    </template>

    
    <div v-if="showCard" class="cb-overlay" @click.self="showCard = false">
      <div class="cb-modal">
        <div class="cb-modal-head">
          <h3>{{ card?.company?.company_name || 'Карточка компании' }}</h3>
          <button class="cb-close" @click="showCard = false"><i class="fas fa-xmark"></i></button>
        </div>
        <div class="cb-modal-body">
          <div v-if="cardLoading" class="cb-empty">Загрузка…</div>
          <template v-else-if="card">
            <div class="cb-info">
              <div><span>ИНН:</span> <strong>{{ card.company.inn }}</strong></div>
              <div><span>Статус:</span> <span :class="['cb-badge', statusClass(card.company.status)]">{{ statusLabel(card.company.status) }}</span></div>
              <div><span>Регистрация:</span> {{ formatDate(card.company.registration_date) }} ({{ card.company.age_years }} г.)</div>
              <div v-if="card.company.liquidation_date"><span>Ликвидация:</span> {{ formatDate(card.company.liquidation_date) }}</div>
              <div><span>Форма:</span> {{ card.company.opf_short || '—' }}</div>
              <div><span>Собственность:</span> {{ card.company.ownership || '—' }}</div>
              <div><span>ОКВЭД:</span> {{ card.company.okved || '—' }} {{ card.company.okved_name_full || '' }}</div>
              <div><span>Регион:</span> {{ card.company.region || '—' }}{{ card.company.city ? ', ' + card.company.city : '' }}</div>
              <div><span>Часовой пояс:</span> {{ card.company.timezone || '—' }}</div>
              <div><span>Адрес:</span> {{ card.company.address || '—' }}</div>
              <div><span>ЛПР:</span> <strong>{{ card.company.lpr_name || 'неизвестен' }}</strong></div>
              <div><span>Должность:</span> {{ card.company.lpr_post || '—' }}</div>
              <div><span>Филиалов:</span> {{ card.company.branch_count ?? '—' }}</div>
              <div><span>ОГРН:</span> {{ card.company.ogrn || '—' }}</div>
              <div><span>Обогащено:</span> {{ formatDate(card.company.enriched_at) }}</div>
            </div>

            <h4>Лиды ({{ card.leads.length }})</h4>
            <div class="cb-scroll cb-scroll-360">
              <table class="cb-table">
                <thead><tr><th>ID</th><th>Дата</th><th>База</th><th>Статус</th><th>Менеджер</th><th style="text-align:right;">Звонков</th><th style="text-align:center;">Кач.</th></tr></thead>
                <tbody>
                  <tr v-if="!card.leads.length"><td colspan="7" class="cb-empty">Лидов нет</td></tr>
                  <tr v-for="l in card.leads" :key="l.bitrix_lead_id">
                    <td>
                      <a v-if="b24Link('lead', l.bitrix_lead_id)" :href="b24Link('lead', l.bitrix_lead_id)" target="_blank" rel="noopener" class="cb-id">#{{ l.bitrix_lead_id }}</a>
                      <span v-else class="cb-id">#{{ l.bitrix_lead_id }}</span>
                    </td>
                    <td>{{ formatDate(l.created_at) }}</td>
                    <td>{{ l.base_name }}</td>
                    <td class="cb-muted">{{ l.status_id || '—' }}</td>
                    <td>{{ l.manager_name }}</td>
                    <td style="text-align:right;">{{ l.calls_count }}</td>
                    <td style="text-align:center;"><span v-if="l.is_quality" class="cb-badge ok">да</span><span v-else class="cb-muted">—</span></td>
                  </tr>
                </tbody>
              </table>
            </div>

            <h4>Сделки ({{ card.deals.length }})</h4>
            <div class="cb-scroll cb-scroll-360">
              <table class="cb-table">
                <thead><tr><th>ID</th><th>Дата</th><th>Стадия</th><th>Воронка</th><th>Товары</th><th>Менеджер</th><th style="text-align:right;">Сумма</th></tr></thead>
                <tbody>
                  <tr v-if="!card.deals.length"><td colspan="7" class="cb-empty">Сделок нет</td></tr>
                  <tr v-for="d in card.deals" :key="d.bitrix_deal_id">
                    <td>
                      <a v-if="b24Link('deal', d.bitrix_deal_id)" :href="b24Link('deal', d.bitrix_deal_id)" target="_blank" rel="noopener" class="cb-id">#{{ d.bitrix_deal_id }}</a>
                      <span v-else class="cb-id">#{{ d.bitrix_deal_id }}</span>
                    </td>
                    <td>{{ formatDate(d.created_at) }}</td>
                    <td>{{ d.stage_name || '—' }}</td>
                    <td class="cb-muted">{{ d.category_name || '—' }}</td>
                    <td class="cb-okved" :title="d.products_list">{{ d.products_list }}</td>
                    <td>{{ d.manager_name }}</td>
                    <td style="text-align:right; font-weight:700; color:#0fa968;">{{ money(d.amount) }} ₽</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cb { width: 100%; font-family: var(--font, Arial, sans-serif); }
.cb-head { display: flex; justify-content: space-between; align-items: center; gap: 15px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 15px; margin-bottom: 15px; }
.cb-head h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.cb-head h2 i { color: var(--accent, #4c6fff); }
.cb-head p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); max-width: 720px; line-height: 1.5; }
.cb-actions { display: flex; gap: 8px; }
.cb-btn { display: inline-flex; align-items: center; gap: 7px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600; color: var(--text, #182338); }
.cb-btn.primary { background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; border-color: transparent; }
.cb-btn:disabled { opacity: .55; cursor: not-allowed; }
.cb-tabs { display: flex; gap: 8px; margin-bottom: 16px; flex-wrap: wrap; }
.cb-tab { display: inline-flex; align-items: center; gap: 8px; background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); padding: 10px 16px; border-radius: 10px; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600; color: var(--text-muted, #68758c); }
.cb-tab.active { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; }
.cb-error { background: #fdecec; border: 1px solid #f8c9cb; color: var(--danger, #e5484d); padding: 12px 16px; border-radius: 10px; font-size: 13px; margin-bottom: 14px; }
.cb-filters { display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 16px 18px; margin-bottom: 14px; }
.cb-f { flex: 1; min-width: 150px; display: flex; flex-direction: column; gap: 6px; }
.cb-f.wide { min-width: 230px; }
.cb-f label { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted, #68758c); }
.cb-f input, .cb-f select { padding: 9px 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; font: inherit; font-size: 13px; outline: none; background: var(--surface, #fff); color: var(--text, #182338); }
.cb-f input:focus, .cb-f select:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.cb-check { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; color: var(--text, #182338); background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); padding: 9px 12px; border-radius: 9px; cursor: pointer; }
.cb-chips { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.cb-chip { font-size: 12px; padding: 6px 11px; border-radius: 8px; background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); color: var(--text, #182338); }
.cb-chip.warn { background: #fff8ec; border-color: #f7dcae; color: #c05621; }
.cb-chip.muted { color: var(--text-muted, #68758c); }
.cb-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 18px 20px; margin-bottom: 18px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.07)); }
.cb-card h3 { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; font-size: 16px; color: var(--text, #182338); }
.cb-card h3 i { color: var(--accent, #4c6fff); }
.cb-scroll { width: 100%; overflow-x: auto; }
.cb-scroll-360 { max-height: 360px; overflow-y: auto; }
.cb-table { width: 100%; border-collapse: collapse; min-width: 900px; }
.cb-table th, .cb-table td { padding: 10px 11px; border-bottom: 1px solid #eef1f6; font-size: 13px; text-align: left; white-space: nowrap; color: var(--text, #182338); }
.cb-table th { background: #f6f8fc; font-size: 11px; text-transform: uppercase; color: var(--text-muted, #68758c); position: sticky; top: 0; z-index: 2; }
.cb-table tbody tr { cursor: pointer; }
.cb-table tbody tr:hover { background: #f6f8fd; }
.cb-name { max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
.cb-lpr, .cb-okved { max-width: 200px; overflow: hidden; text-overflow: ellipsis; }
.cb-muted { color: var(--text-muted, #68758c); }
.cb-empty { text-align: center; color: var(--text-muted, #68758c); padding: 26px !important; font-size: 14px; }
.cb-badge { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.cb-badge.ok { background: #e7f7ef; color: var(--success, #0fa968); }
.cb-badge.warn { background: #fff4e5; color: #c05621; }
.cb-badge.bad { background: #fdecec; color: var(--danger, #e5484d); }
.cb-badge.purple { background: #f4ecf7; color: #7d3c98; }
.cb-tag { background: #f4f6fb; color: var(--text-muted, #68758c); padding: 2px 7px; border-radius: 5px; font-size: 11px; margin-left: 6px; }
.cb-tag.tz { background: #eef2ff; color: var(--accent, #4c6fff); font-weight: 700; margin-left: 0; }
.cb-more { display: flex; justify-content: center; margin-top: 14px; }
.cb-note { font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; margin: 10px 0 0; }
.cb-offhours { border-left: 4px solid var(--warning, #f5a524); }
.cb-off-grid { display: flex; gap: 14px; flex-wrap: wrap; margin-bottom: 12px; }
.cb-off-kpi { flex: 1; min-width: 150px; background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; }
.cb-off-kpi span { font-size: 11px; text-transform: uppercase; color: var(--text-muted, #68758c); font-weight: 700; }
.cb-off-kpi strong { font-size: 22px; color: var(--text, #182338); }
.cb-off-kpi.warn strong { color: #c05621; }
.cb-notes { background: #fff8ec; border: 1px solid #f7dcae; color: #c05621; border-radius: 12px; padding: 14px 18px; font-size: 13px; }
.cb-notes ul { margin: 8px 0 0; padding-left: 20px; line-height: 1.7; }
.cb-overlay { position: fixed; inset: 0; background: rgba(12,18,34,.55); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.cb-modal { background: var(--surface, #fff); border-radius: 18px; width: 100%; max-width: 1100px; max-height: 90vh; display: flex; flex-direction: column; }
.cb-modal-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 18px 20px; border-bottom: 1px solid var(--border, #e4e9f2); }
.cb-modal-head h3 { margin: 0; font-size: 17px; }
.cb-close { background: none; border: none; font-size: 18px; cursor: pointer; color: var(--text-muted, #68758c); }
.cb-modal-body { padding: 20px; overflow-y: auto; }
.cb-modal-body h4 { margin: 20px 0 10px; font-size: 14px; color: var(--text, #182338); }
.cb-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 8px 20px; background: #f8f9fc; padding: 15px; border-radius: 10px; font-size: 13px; }
.cb-info span { color: var(--text-muted, #68758c); }
.cb-id { background: var(--accent-soft, #eef2ff); color: var(--accent, #4c6fff); padding: 3px 8px; border-radius: 6px; font-size: 12px; font-weight: 700; text-decoration: none; display: inline-block; }
a.cb-id:hover { background: var(--accent, #4c6fff); color: #fff; }
@media (max-width: 768px) { .cb-f, .cb-f.wide { min-width: 100%; } }
</style>