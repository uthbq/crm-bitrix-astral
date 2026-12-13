<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { API } from '../api';
import { shortenProductName } from '../productFormat';

const props = defineProps<{
  userRole: string;
  managerId: string | number;
}>();

const canManage = computed(() => props.userRole === 'DIRECTOR' || props.userRole === 'HEAD_OF_DEPT');
const isTmDept = (name: any) => /(^|[\s\-_(])(тм|tm|телемаркет)/i.test(String(name || ''));

const toLocalYmd = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftLocalDays = (ymd: string, delta: number) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return toLocalYmd(new Date(y, m - 1, d + delta));
};
const todayYmd = () => toLocalYmd(new Date());
const yesterdayYmd = () => shiftLocalDays(todayYmd(), -1);
const currentYm = () => todayYmd().slice(0, 7);
const formatYmdRu = (ymd: string) => {
  if (!ymd) return '';
  const [y, m, d] = ymd.split('-');
  return `${d}.${m}.${y}`;
};
const monthBounds = (ym: string) => {
  const [y, m] = ym.split('-').map(Number);
  if (!y || !m) return { start: '', end: '' };
  const lastDay = new Date(y, m, 0).getDate();
  return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, '0')}` };
};
const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v}%`);
const conv = (a: number, b: number) => (!b ? 0 : Math.round((a / b) * 100));

async function safeJson(url: string): Promise<any | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

const activeTab = ref<'daily' | 'funnel' | 'payroll'>('daily');

const managersList = ref<any[]>([]);
const departmentsList = ref<any[]>([]);
const basesList = ref<any[]>([]);
const sourcesList = ref<any[]>([]);

const dailyFilters = reactive({
  manager_id: '' as string | number,
  period: 'yesterday',
  customDate: yesterdayYmd(),
  customMonth: currentYm(),
  source_id: '',
  onlyTmManagers: true
});
const dailyLoading = ref(false);
const dailyError = ref('');
const dailyReport = ref<any>(null);
const editableText = ref('');
const copied = ref(false);

const textEdited = computed(() =>
  dailyReport.value && editableText.value !== dailyReport.value.formatted_text
);

const dailyManagersSelect = computed(() => {
  const list = managersList.value;
  if (!dailyFilters.onlyTmManagers) return list;
  const tm = list.filter(u => isTmDept(u.department_name));
  return tm.length ? tm : list;
});

const funnelFilters = reactive({
  period: 'month',
  customDate: yesterdayYmd(),
  customMonth: currentYm(),
  base_id: '' as string | number,
  department_id: 'TM_ALL' as string | number,
  source_id: '',
  onlyTm: true
});
const funnelLoading = ref(false);
const funnelData = ref<any>({
  lpr_mapping_configured: false,
  dumping_mapping_configured: false,
  interested_mapping_configured: false,
  totals: {},
  selected_rule: null,
  byBase: [],
  byManager: []
});
const funnelRefusalsByProduct = ref<any[]>([]);
const funnelBaseSearch = ref('');
const basePickerQuery = ref('');
const showBasePicker = ref(false);

const payrollFilters = reactive({
  month: currentYm(),
  department_id: 'TM_ALL' as string | number,
  source_id: '',
  onlyTm: true
});
const payrollLoading = ref(false);
const payrollData = ref<any>({ month: currentYm(), startDate: '', endDate: '', rows: [] });

const vocab: Record<string, string> = {
  quality_leads: 'Кач. лиды', paid_deals: 'Оплаты', transfers: 'Передачи',
  unique_leads: 'Взято в работу', total_calls: 'Все наборы', valid_conversations: 'Разговоры'
};

const getDates = (period: string, customDate: string, customMonth: string) => {
  if (period === 'all') return { start: '', end: '' };
  const today = todayYmd();
  if (period === 'today') return { start: today, end: today };
  if (period === 'yesterday') { const y = shiftLocalDays(today, -1); return { start: y, end: y }; }
  if (period === 'day') { const d = customDate || today; return { start: d, end: d }; }
  if (period === 'week') return { start: shiftLocalDays(today, -6), end: today };
  if (period === 'month') return { start: shiftLocalDays(today, -29), end: today };
  if (period === 'exact_month') return monthBounds(customMonth || currentYm());
  return { start: today, end: today };
};

const dailyPeriodLabel = computed(() => {
  const { start, end } = getDates(dailyFilters.period, dailyFilters.customDate, dailyFilters.customMonth);
  return start === end ? formatYmdRu(start) : `${formatYmdRu(start)} — ${formatYmdRu(end)}`;
});

const funnelPeriodLabel = computed(() => {
  const { start, end } = getDates(funnelFilters.period, funnelFilters.customDate, funnelFilters.customMonth);
  if (!start && !end) return 'За всё время';
  return start === end ? formatYmdRu(start) : `${formatYmdRu(start)} — ${formatYmdRu(end)}`;
});

const mergedBases = computed(() => {
  const map = new Map<number, { id: number; name: string }>();
  for (const b of basesList.value) {
    if (b?.id) map.set(Number(b.id), { id: Number(b.id), name: String(b.name || `База #${b.id}`) });
  }
  for (const b of (funnelData.value?.byBase || [])) {
    if (b?.base_id && !map.has(Number(b.base_id))) {
      map.set(Number(b.base_id), { id: Number(b.base_id), name: String(b.base_name || `База #${b.base_id}`) });
    }
  }
  return Array.from(map.values()).sort((a, b) => a.name.localeCompare(b.name, 'ru'));
});

const pickerBases = computed(() => {
  const q = basePickerQuery.value.trim().toLowerCase();
  const list = q ? mergedBases.value.filter(b => b.name.toLowerCase().includes(q)) : mergedBases.value;
  return list.slice(0, 80);
});

const filteredFunnelBases = computed(() => {
  const rows = funnelData.value?.byBase || [];
  const q = funnelBaseSearch.value.trim().toLowerCase();
  return q ? rows.filter((b: any) => String(b.base_name || '').toLowerCase().includes(q)) : rows;
});

const visibleFunnelManagers = computed(() => {
  const rows = funnelData.value?.byManager || [];
  if (funnelFilters.department_id === 'TM_ALL') {
    const tm = rows.filter((m: any) => isTmDept(m.department_name));
    return tm.length ? tm : rows;
  }
  return rows;
});

const visiblePayrollRows = computed(() => {
  const rows = payrollData.value?.rows || [];
  if (payrollFilters.department_id === 'TM_ALL') {
    const tm = rows.filter((r: any) => isTmDept(r.department_name));
    return tm.length ? tm : rows;
  }
  return rows;
});

const selectedFunnelBaseName = computed(() => {
  if (!funnelFilters.base_id) return '';
  return mergedBases.value.find(b => String(b.id) === String(funnelFilters.base_id))?.name || `База #${funnelFilters.base_id}`;
});

const selectFunnelBase = (base: { id: number | ''; name: string }) => {
  funnelFilters.base_id = base.id;
  basePickerQuery.value = base.id ? base.name : '';
  showBasePicker.value = false;
  loadFunnel();
};

const handleBasePickerInput = () => {
  showBasePicker.value = true;
  if (!basePickerQuery.value.trim() && funnelFilters.base_id) {
    funnelFilters.base_id = '';
    loadFunnel();
  }
};

const hideBasePicker = () => {
  setTimeout(() => { showBasePicker.value = false; }, 160);
};

const payrollTotals = computed(() => {
  const rows = visiblePayrollRows.value;
  return rows.reduce((acc: any, r: any) => {
    acc.outbound += r.outbound_calls || 0;
    acc.valid += r.valid_conversations || 0;
    acc.unique += r.unique_leads || 0;
    acc.quality += r.quality_leads || 0;
    acc.transfers += r.transfers || 0;
    acc.deals += r.paid_deals || 0;
    acc.amount += r.paid_amount || 0;
    return acc;
  }, { outbound: 0, valid: 0, unique: 0, quality: 0, transfers: 0, deals: 0, amount: 0 });
});

const loadDictionaries = async () => {
  const [bases, sources, depts, users] = await Promise.all([
    safeJson(`${API}/bases`),
    safeJson(`${API}/sources`),
    safeJson(`${API}/departments`),
    canManage.value ? safeJson(`${API}/users`) : Promise.resolve(null)
  ]);

  if (Array.isArray(bases)) basesList.value = bases;
  if (Array.isArray(sources)) sourcesList.value = sources;
  if (Array.isArray(depts)) departmentsList.value = depts;
  if (Array.isArray(users)) {
    const list = users
      .filter((u: any) => u.bitrix_id && !String(u.login || '').startsWith('system_bot_'))
      .sort((a: any, b: any) => Number(isTmDept(b.department_name)) - Number(isTmDept(a.department_name)) || String(a.login).localeCompare(String(b.login), 'ru'));
    managersList.value = list;
    if (!dailyFilters.manager_id && list.length) {
      const preferred = list.find((u: any) => /ikonnikova|иконникова/i.test(u.login || ''))
        || list.find((u: any) => isTmDept(u.department_name))
        || list[0];
      dailyFilters.manager_id = preferred.bitrix_id;
    }
  }
};

const loadDailyReport = async () => {
  const mid = canManage.value ? dailyFilters.manager_id : props.managerId;
  if (!mid) {
    dailyReport.value = null;
    editableText.value = '';
    dailyError.value = canManage.value ? 'Выберите сотрудника для формирования отчёта.' : 'Профиль не привязан к сотруднику Битрикс24.';
    return;
  }
  dailyLoading.value = true;
  dailyError.value = '';
  const { start, end } = getDates(dailyFilters.period, dailyFilters.customDate, dailyFilters.customMonth);
  const params = new URLSearchParams({ manager_id: String(mid), startDate: start, endDate: end });
  if (dailyFilters.source_id) params.append('source_id', dailyFilters.source_id);

  try {
    const res = await fetch(`${API}/reports/manager?${params}`);
    const data = await res.json();
    if (res.ok) {
      dailyReport.value = data;
      editableText.value = data.formatted_text || '';
    } else {
      dailyReport.value = null;
      editableText.value = '';
      dailyError.value = data.error || 'Ошибка загрузки отчёта';
    }
  } catch {
    dailyError.value = 'Нет связи с сервером';
  } finally {
    dailyLoading.value = false;
  }
};

const resetReportText = () => {
  if (dailyReport.value) editableText.value = dailyReport.value.formatted_text || '';
};

const copyReportText = async () => {
  const text = editableText.value;
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
  copied.value = true;
  setTimeout(() => { copied.value = false; }, 2500);
};

const loadFunnel = async () => {
  funnelLoading.value = true;
  const { start, end } = getDates(funnelFilters.period, funnelFilters.customDate, funnelFilters.customMonth);
  const params = new URLSearchParams();
  if (start) params.append('startDate', start);
  if (end) params.append('endDate', end);
  if (funnelFilters.base_id) params.append('base_id', String(funnelFilters.base_id));
  if (funnelFilters.department_id) params.append('department_id', String(funnelFilters.department_id));
  if (funnelFilters.source_id) params.append('source_id', funnelFilters.source_id);
  if (funnelFilters.onlyTm) params.append('onlyTm', 'true');

  const refParams = new URLSearchParams();
  if (start) refParams.append('startDate', start);
  if (end) refParams.append('endDate', end);
  if (funnelFilters.base_id) refParams.append('base_id', String(funnelFilters.base_id));
  if (funnelFilters.department_id) refParams.append('department_id', String(funnelFilters.department_id));
  if (funnelFilters.source_id) refParams.append('source_id', funnelFilters.source_id);

  try {
    const [funnelRes, refByProd] = await Promise.all([
      safeJson(`${API}/analytics/conversions-funnel?${params}`),
      safeJson(`${API}/analytics/refusals/by-product?${refParams}`)
    ]);
    if (funnelRes) funnelData.value = funnelRes;
    funnelRefusalsByProduct.value = Array.isArray(refByProd) ? refByProd : [];
  } catch (e) {
    console.error('Ошибка воронки конверсий:', e);
  } finally {
    funnelLoading.value = false;
  }
};

const toggleBaseInFunnel = (base: any) => {
  if (!base?.base_id) return;
  if (String(funnelFilters.base_id) === String(base.base_id)) {
    funnelFilters.base_id = '';
    basePickerQuery.value = '';
  } else {
    funnelFilters.base_id = base.base_id;
    basePickerQuery.value = base.base_name || '';
  }
  loadFunnel();
};

const loadPayroll = async () => {
  payrollLoading.value = true;
  const params = new URLSearchParams({ month: payrollFilters.month || currentYm() });
  if (payrollFilters.department_id) params.append('department_id', String(payrollFilters.department_id));
  if (payrollFilters.source_id) params.append('source_id', payrollFilters.source_id);
  if (payrollFilters.onlyTm) params.append('onlyTm', 'true');

  try {
    const res = await fetch(`${API}/reports/monthly-payroll?${params}`);
    if (res.ok) payrollData.value = await res.json();
  } catch (e) {
    console.error('Ошибка месячного отчёта:', e);
  } finally {
    payrollLoading.value = false;
  }
};

const shiftPayrollMonth = (delta: number) => {
  const [y, m] = (payrollFilters.month || currentYm()).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  payrollFilters.month = d.toISOString().slice(0, 7);
  loadPayroll();
};

const csvCell = (v: any): string => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const download = (csv: string, filename: string) => {
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.setAttribute('href', url);
  link.setAttribute('download', filename);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
};

const exportFunnelCsv = () => {
  let csv = `Воронка конверсий;${funnelPeriodLabel.value}\n\n`;
  csv += 'ПО БАЗАМ\nБаза;Осн. продукт;Наборы;Разговоры;Дозвон %;Передано/Разговоры %;Взято в работу (уник.);Кач. лиды;Демпинг (вне конв.);Взято->Кач %;Оплаты;Кач->Оплата (уник. лиды) %;Оплаты/Кач %;Без лида;Выручка\n';
  for (const b of filteredFunnelBases.value) {
    csv += [
      b.base_name, shortenProductName(b.main_product_name), b.outbound_calls, b.valid_conversations, b.conv_calls_to_talk ?? '',
      b.conv_transfer_from_all_talks ?? '', b.taken_in_work, b.quality_leads, b.dumping_count ?? 0, b.conv_work_to_quality ?? '',
      b.paid_deals, b.conv_quality_to_sale ?? '', b.conv_quality_to_deals ?? '', b.deals_without_lead, b.paid_amount
    ].map(csvCell).join(';') + '\n';
  }
  csv += '\nПО МЕНЕДЖЕРАМ\nМенеджер;Отдел;Наборы;Разговоры;Дозвон %;Передано/Разговоры %;Взято в работу;Кач. лиды;Демпинг (вне конв.);Взято->Кач %;Оплаты;Кач->Оплата (уник. лиды) %;Оплаты/Кач %;Выручка\n';
  for (const m of visibleFunnelManagers.value) {
    csv += [
      m.manager_name, m.department_name, m.outbound_calls, m.valid_conversations, m.conv_calls_to_talk ?? '',
      m.conv_transfer_from_all_talks ?? '', m.taken_in_work, m.quality_leads, m.dumping_count ?? 0, m.conv_work_to_quality ?? '',
      m.paid_deals, m.conv_quality_to_sale ?? '', m.conv_quality_to_deals ?? '', m.paid_amount
    ].map(csvCell).join(';') + '\n';
  }
  csv += '\nОТКАЗЫ ПО КОНКУРЕНТАМ ПО ПРОДУКТАМ\nПродукт;Контур;СБИС;Другие конкуренты;Прочие причины;Всего отказов\n';
  for (const rp of funnelRefusalsByProduct.value) {
    csv += [rp.product_group, rp.kontur || 0, rp.sbis || 0, rp.other_competitors || 0, rp.other_reasons || 0, rp.total_refusals || 0].map(csvCell).join(';') + '\n';
  }
  download(csv, `Воронка_конверсий_${funnelPeriodLabel.value}.csv`);
};

const exportPayrollCsv = () => {
  let csv = `Месячный отчёт для расчёта зарплаты;${payrollData.value.month}\n\n`;
  csv += 'Сотрудник;Отдел;Квалификация;Порог;Активных дней;Раб. дней;Отсутствий;Наборы;Разговоры;% дозвона;План звонков;Вып. звонков %;Взято лидов;Передано (ед.);Кач. лиды (шт);План лидов;Вып. лидов %;Оплаты;Кросс;Выручка\n';
  for (const r of visiblePayrollRows.value) {
    csv += [
      r.login, r.department_name, r.qualification, r.threshold, r.active_days, r.working_days, r.absences_days || 0,
      r.outbound_calls, r.valid_conversations, r.connection_rate, r.calls_norm, r.calls_plan_pct ?? '',
      r.unique_leads, r.quality_leads, r.quality_leads_raw ?? r.quality_leads, r.leads_norm, r.leads_plan_pct ?? '',
      r.paid_deals, r.cross_deals, r.paid_amount
    ].map(csvCell).join(';') + '\n';
  }
  download(csv, `Зарплатный_отчёт_${payrollData.value.month}.csv`);
};

watch(activeTab, async (tab) => {
  if (!basesList.value.length || !sourcesList.value.length) await loadDictionaries();
  if (tab === 'daily' && !dailyReport.value) loadDailyReport();
  if (tab === 'funnel' && !(funnelData.value?.byBase?.length)) loadFunnel();
  if (tab === 'payroll' && !(payrollData.value?.rows?.length)) loadPayroll();
});

onMounted(async () => {
  await loadDictionaries();
  if (!canManage.value && props.managerId) dailyFilters.manager_id = props.managerId;
  await loadDailyReport();
});
</script>

<template>
  <div class="rc">
    <div class="rc-header">
      <div>
        <h2><i class="fas fa-file-lines"></i> Отчёты и воронка конверсий</h2>
        <p>Редактируемый отчёт для Telegram, чистая воронка конверсий по уникальным компаниям, демпинг, отказы Контур/СБИС и месячная сводка ТМ</p>
      </div>
    </div>

    <div class="rc-tabs">
      <button @click="activeTab = 'daily'" :class="['rc-tab', { active: activeTab === 'daily' }]">
        <i class="fas fa-paper-plane"></i> Отчёт для чата
      </button>
      <button @click="activeTab = 'funnel'" :class="['rc-tab', { active: activeTab === 'funnel' }]">
        <i class="fas fa-filter"></i> Воронка конверсий
      </button>
      <button @click="activeTab = 'payroll'" :class="['rc-tab', { active: activeTab === 'payroll' }]">
        <i class="fas fa-wallet"></i> Месячный отчёт (зарплата)
      </button>
    </div>

    <div v-if="activeTab === 'daily'" class="rc-stack">
      <div class="rc-filters">
        <div v-if="canManage" class="rc-fg" style="min-width: 220px;">
          <label>Сотрудник</label>
          <select v-model="dailyFilters.manager_id" @change="loadDailyReport" class="rc-input">
            <option value="" disabled>Выберите сотрудника</option>
            <option v-for="m in dailyManagersSelect" :key="m.bitrix_id" :value="m.bitrix_id">
              {{ m.login }}<template v-if="m.department_name"> — {{ m.department_name }}</template>
            </option>
          </select>
        </div>

        <label v-if="canManage" class="rc-tm-check" title="Скрыть сотрудников продаж и без отдела">
          <input type="checkbox" v-model="dailyFilters.onlyTmManagers" />
          <span>Только ТМ</span>
        </label>

        <div class="rc-fg" style="max-width: 185px;">
          <label>Период</label>
          <select v-model="dailyFilters.period" @change="loadDailyReport" class="rc-input">
            <option value="today">Сегодня</option>
            <option value="yesterday">Вчера</option>
            <option value="day">Конкретный день</option>
            <option value="week">Последние 7 дней</option>
            <option value="exact_month">Выбрать месяц</option>
          </select>
        </div>

        <div v-if="dailyFilters.period === 'day'" class="rc-fg" style="max-width: 170px;">
          <label>Дата</label>
          <input type="date" v-model="dailyFilters.customDate" @change="loadDailyReport" class="rc-input picker-highlight" />
        </div>
        <div v-if="dailyFilters.period === 'exact_month'" class="rc-fg" style="max-width: 170px;">
          <label>Месяц</label>
          <input type="month" v-model="dailyFilters.customMonth" @change="loadDailyReport" class="rc-input picker-highlight" />
        </div>

        <div class="rc-fg" style="max-width: 230px;">
          <label>Источник</label>
          <select v-model="dailyFilters.source_id" @change="loadDailyReport" class="rc-input">
            <option value="">Все источники</option>
            <option value="TM">★ Все источники ТМ</option>
            <option v-for="s in sourcesList" :key="s.id" :value="s.id">
              {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
            </option>
          </select>
        </div>

        <button @click="loadDailyReport" class="rc-btn-secondary" :disabled="dailyLoading">
          <i class="fas fa-rotate"></i> Обновить
        </button>
      </div>

      <div v-if="dailyLoading" class="rc-card rc-empty">Формирование отчёта…</div>
      <div v-else-if="dailyError" class="rc-card rc-error">{{ dailyError }}</div>

      <template v-else-if="dailyReport">
        <div class="rc-split">
          <div class="rc-card rc-telegram-card">
            <div class="rc-card-head">
              <div>
                <h3><i class="fab fa-telegram"></i> Текст отчёта ({{ dailyPeriodLabel }})</h3>
                <span class="rc-sub">
                  {{ dailyReport.manager.short_name }} · {{ dailyReport.manager.applied_qualification }} (от {{ dailyReport.manager.threshold }} сек) · текст можно подправить перед копированием
                </span>
              </div>
              <div class="rc-copy-actions">
                <button v-if="textEdited" @click="resetReportText" class="rc-btn-secondary" title="Вернуть авторасчёт">
                  <i class="fas fa-rotate-left"></i> Сбросить
                </button>
                <button @click="copyReportText" :class="['rc-btn-copy', { copied }]">
                  <i :class="copied ? 'fas fa-check' : 'fas fa-copy'"></i>
                  {{ copied ? 'Скопировано!' : 'Скопировать для чата' }}
                </button>
              </div>
            </div>

            <textarea v-model="editableText" class="rc-textarea" rows="12"></textarea>

            <div class="rc-weekly-grid">
              <div class="rc-weekly-box">
                <div class="wb-head">
                  <span>Подключения (неделя {{ formatYmdRu(dailyReport.weekly_plan.week_start) }}–{{ formatYmdRu(dailyReport.weekly_plan.week_end) }})</span>
                  <strong>{{ dailyReport.weekly_plan.connections_fact }} / {{ dailyReport.weekly_plan.connections_target || '—' }}</strong>
                </div>
                <div class="rc-track">
                  <div class="rc-fill" :class="{ done: (dailyReport.weekly_plan.connections_pct || 0) >= 100 }"
                       :style="{ width: Math.min(dailyReport.weekly_plan.connections_pct || 0, 100) + '%' }"></div>
                </div>
                <div class="wb-foot">
                  <span>Выполнено: <strong>{{ fmtPct(dailyReport.weekly_plan.connections_pct) }}</strong> · раб. дн.: {{ dailyReport.weekly_plan.working_days }}</span>
                  <span v-if="dailyReport.weekly_plan.excluded_holidays || dailyReport.weekly_plan.excluded_absences" class="wb-excl">
                    (исключено: {{ (dailyReport.weekly_plan.excluded_holidays || 0) + (dailyReport.weekly_plan.excluded_absences || 0) }} дн.)
                  </span>
                </div>
              </div>

              <div class="rc-weekly-box">
                <div class="wb-head">
                  <span>Звонки ≥ {{ dailyReport.manager.threshold }}с (неделя)</span>
                  <strong>{{ dailyReport.weekly_plan.calls_fact }} / {{ dailyReport.weekly_plan.calls_target || '—' }}</strong>
                </div>
                <div class="rc-track">
                  <div class="rc-fill" :class="{ done: (dailyReport.weekly_plan.calls_pct || 0) >= 100 }"
                       :style="{ width: Math.min(dailyReport.weekly_plan.calls_pct || 0, 100) + '%' }"></div>
                </div>
                <div class="wb-foot">
                  <span>Выполнено: <strong>{{ fmtPct(dailyReport.weekly_plan.calls_pct) }}</strong> (наборов: {{ dailyReport.weekly_plan.outbound_fact }})</span>
                </div>
              </div>
            </div>

            <div v-if="dailyReport.notes?.length" class="rc-notes">
              <div v-for="(n, i) in dailyReport.notes" :key="i" class="rc-note-item">
                <i class="fas fa-circle-info"></i> {{ n }}
              </div>
            </div>
          </div>

          <div class="rc-card" style="flex: 1.3;">
            <div class="rc-card-head">
              <div>
                <h3><i class="fas fa-table"></i> Расшифровка по базам</h3>
                <span class="rc-sub">Компаний — уникальные охваченные организации; демпинг считается в поговоривших и исключается из конверсии</span>
              </div>
              <div class="rc-mini-kpis">
                <span class="mini-kpi">Наборы: <strong>{{ dailyReport.totals.outbound_calls }}</strong></span>
                <span class="mini-kpi green">Разговоры: <strong>{{ dailyReport.totals.valid_conversations }}</strong></span>
                <span class="mini-kpi blue">Передано: <strong>{{ dailyReport.totals.transferred }}</strong></span>
                <span v-if="dailyReport.totals.dumping > 0" class="mini-kpi warn">Демпинг: <strong>{{ dailyReport.totals.dumping }}</strong></span>
              </div>
            </div>
            <div class="rc-scroll">
              <table class="rc-table">
                <thead>
                  <tr>
                    <th class="sticky-col">База</th>
                    <th style="text-align: center;">Компаний</th>
                    <th style="text-align: center;">Поговорили</th>
                    <th style="text-align: center;">Демпинг</th>
                    <th style="text-align: center;">Передано</th>
                    <th>Продукт</th>
                    <th style="text-align: center;">Перезвонить</th>
                    <th style="text-align: center;">Конверсия</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-if="!dailyReport.bases?.length">
                    <td colspan="8" class="rc-empty">За этот период активности по базам не найдено</td>
                  </tr>
                  <tr v-for="b in dailyReport.bases" :key="b.base_id">
                    <td class="sticky-col"><strong>{{ b.base_name }}</strong></td>
                    <td style="text-align: center;">{{ b.contacts }}</td>
                    <td style="text-align: center; font-weight: bold; color: #16a085;">{{ b.talked }}</td>
                    <td style="text-align: center;">
                      <span v-if="b.dumping > 0" class="rc-badge warn" title="Вне конверсии">{{ b.dumping }}</span>
                      <span v-else class="rc-muted">0</span>
                    </td>
                    <td style="text-align: center; font-weight: bold; color: #4c6fff;">
                      {{ b.transferred }}
                      <span v-if="b.transferred > b.transferred_leads" class="rc-sub-inline" title="Мультипродукт (например, КЦР+МЧД = 2)">
                        ({{ b.transferred_leads }} л.)
                      </span>
                    </td>
                    <td class="rc-muted">{{ b.products?.length ? b.products.map((x: any) => shortenProductName(x)).join(' + ') : '—' }}</td>
                    <td style="text-align: center; color: #d35400; font-weight: bold;">{{ b.callbacks > 0 ? `+${b.callbacks}` : '0' }}</td>
                    <td style="text-align: center;">
                      <span :class="['rc-badge', b.conversion_pct >= 50 ? 'ok' : (b.conversion_pct > 0 ? 'blue' : 'gray')]">
                        {{ b.conversion_pct }}%
                      </span>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </template>
    </div>

    <div v-if="activeTab === 'funnel'" class="rc-stack">
      <div class="rc-filters">
        <div class="rc-fg" style="max-width: 185px;">
          <label>Период</label>
          <select v-model="funnelFilters.period" @change="loadFunnel" class="rc-input">
            <option value="all">За всё время</option>
            <option value="today">Сегодня</option>
            <option value="yesterday">Вчера</option>
            <option value="day">Конкретный день</option>
            <option value="week">Последние 7 дней</option>
            <option value="month">Последние 30 дней</option>
            <option value="exact_month">Выбрать месяц</option>
          </select>
        </div>
        <div v-if="funnelFilters.period === 'day'" class="rc-fg" style="max-width: 165px;">
          <label>Дата</label>
          <input type="date" v-model="funnelFilters.customDate" @change="loadFunnel" class="rc-input picker-highlight" />
        </div>
        <div v-if="funnelFilters.period === 'exact_month'" class="rc-fg" style="max-width: 165px;">
          <label>Месяц</label>
          <input type="month" v-model="funnelFilters.customMonth" @change="loadFunnel" class="rc-input picker-highlight" />
        </div>

        <div class="rc-fg rc-autocomplete" style="min-width: 220px;">
          <label>База (сегмент) · {{ mergedBases.length }}</label>
          <input
            v-model="basePickerQuery"
            @focus="showBasePicker = true"
            @blur="hideBasePicker"
            @input="handleBasePickerInput"
            placeholder="Все базы (начните вводить…)"
            class="rc-input"
          />
          <div v-if="showBasePicker" class="rc-dropdown">
            <div @mousedown.prevent="selectFunnelBase({ id: '', name: '' })"
                 :class="['rc-dd-item', { selected: !funnelFilters.base_id }]">
              <strong>Все базы</strong>
            </div>
            <div v-for="b in pickerBases" :key="b.id"
                 @mousedown.prevent="selectFunnelBase(b)"
                 :class="['rc-dd-item', { selected: String(funnelFilters.base_id) === String(b.id) }]">
              {{ b.name }}
            </div>
            <div v-if="pickerBases.length === 0" class="rc-dd-empty">Базы не найдены</div>
          </div>
        </div>

        <div v-if="canManage" class="rc-fg">
          <label>Отдел</label>
          <select v-model="funnelFilters.department_id" @change="loadFunnel" class="rc-input">
            <option value="TM_ALL">★ Весь ТМ (Корп + Масс)</option>
            <option value="">Все отделы (вкл. ОП)</option>
            <option v-for="d in departmentsList" :key="d.id" :value="d.id">{{ d.name }}</option>
          </select>
        </div>

        <div class="rc-fg">
          <label>Источник</label>
          <select v-model="funnelFilters.source_id" @change="loadFunnel" class="rc-input">
            <option value="">Все источники</option>
            <option value="TM">★ Все источники ТМ</option>
            <option v-for="s in sourcesList" :key="s.id" :value="s.id">
              {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
            </option>
          </select>
        </div>

        <label class="rc-tm-check">
          <input type="checkbox" v-model="funnelFilters.onlyTm" @change="loadFunnel" />
          <span>Только ТМ</span>
        </label>

        <button @click="exportFunnelCsv" class="rc-btn-export" :disabled="funnelLoading">
          <i class="fas fa-file-export"></i> CSV
        </button>
      </div>

      <div v-if="funnelLoading" class="rc-card rc-empty">Расчёт воронки конверсий…</div>
      <template v-else>
        <div class="rc-conv-grid">
          <div class="fs-card">
            <div class="fs-stage">1. Дозвоны / Всего попыток</div>
            <div class="fs-pct teal">{{ fmtPct(funnelData.totals?.conv_calls_to_talk) }}</div>
            <div class="fs-abs">{{ funnelData.totals?.valid_conversations || 0 }} разг. / {{ funnelData.totals?.outbound_calls || 0 }} наборов</div>
            <div class="fs-hint">Доля разговоров (≥ 45/59с) от попыток набора</div>
          </div>

          <div class="fs-card" style="border-left: 4px solid #4c6fff;">
            <div class="fs-stage">2. Чистая конверсия (Кач. / Взято уник. компаний)</div>
            <div class="fs-pct blue">{{ fmtPct(funnelData.totals?.conv_work_to_quality) }}</div>
            <div class="fs-abs">{{ funnelData.totals?.quality_leads || 0 }} кач. / {{ funnelData.totals?.taken_in_work || 0 }} уник. компаний</div>
            <div class="fs-hint">Итог касания с компанией (повторные наборы не раздувают знаменатель)</div>
          </div>

          <div class="fs-card" :class="{ pending: !funnelData.lpr_mapping_configured }">
            <div class="fs-stage">3. Передано / Поговорили с ЛПР</div>
            <div v-if="funnelData.lpr_mapping_configured" class="fs-pct purple">{{ fmtPct(funnelData.totals?.conv_transfer_from_lpr) }}</div>
            <div v-else class="fs-pending-badge"><i class="fas fa-clock"></i> Ожидает поля ЛПР в Б24</div>
            <div class="fs-abs">
              <template v-if="funnelData.lpr_mapping_configured">
                {{ funnelData.totals?.quality_leads || 0 }} / {{ Math.max(0, (funnelData.totals?.lpr_talks || 0) - (funnelData.totals?.dumping_count || 0)) }} ЛПР без демпинга
              </template>
              <template v-else>Заработает после настройки «Дожим на ТМ ЛПРа» в «Соответствиях»</template>
            </div>
          </div>

          <div class="fs-card" :class="{ pending: !funnelData.dumping_mapping_configured }" style="border-left: 4px solid #f59e0b;">
            <div class="fs-stage">4. Демпинг среди ЛПР (вне конверсии)</div>
            <div v-if="funnelData.dumping_mapping_configured" class="fs-pct amber">{{ funnelData.totals?.dumping_count || 0 }}</div>
            <div v-else class="fs-pending-badge"><i class="fas fa-clock"></i> Ожидает поле «Демпинг» в Б24</div>
            <div class="fs-abs">
              <template v-if="funnelData.dumping_mapping_configured">
                Доля от поговоривших с ЛПР: <strong>{{ funnelData.totals?.lpr_talks ? conv(funnelData.totals?.dumping_count || 0, funnelData.totals?.lpr_talks) + '%' : '—' }}</strong>
              </template>
              <template v-else>Учитывается в ЛПР, но исключается из знаменателя конверсии</template>
            </div>
          </div>

          <div class="fs-card">
            <div class="fs-stage">5. Передано / Все разговоры</div>
            <div class="fs-pct blue">{{ fmtPct(funnelData.totals?.conv_transfer_from_all_talks) }}</div>
            <div class="fs-abs">{{ funnelData.totals?.quality_leads || 0 }} передано / {{ funnelData.totals?.valid_conversations || 0 }} разг.</div>
            <div class="fs-hint">Передача от всех разговоров (ЛПР + не ЛПР)</div>
          </div>

          <div class="fs-card" style="border-left: 4px solid #0fa968;">
            <div class="fs-stage">6. Кач. лид → Оплата</div>
            <div class="fs-pct green">{{ fmtPct(funnelData.totals?.conv_quality_to_sale) }}</div>
            <div class="fs-abs">
              {{ funnelData.totals?.unique_paid_leads || 0 }} / {{ funnelData.totals?.quality_leads || 0 }} уник. кач. лидов ·
              <strong>{{ funnelData.totals?.paid_deals || 0 }}</strong> оплат ({{ money(funnelData.totals?.paid_amount) }} ₽)
            </div>
            <div v-if="funnelData.totals?.conv_quality_to_deals != null && funnelData.totals?.conv_quality_to_deals !== funnelData.totals?.conv_quality_to_sale" class="fs-hint">
              Все оплаты к кач. лидам (с учётом сделок без lead_id): <strong>{{ fmtPct(funnelData.totals?.conv_quality_to_deals) }}</strong>
            </div>
          </div>
        </div>

        <div v-if="funnelData.selected_rule" class="rc-rule-banner">
          <i class="fas fa-sliders"></i>
          Для базы «{{ selectedFunnelBaseName }}» задано правило в конструкторе (v.{{ funnelData.selected_rule.version }}):
          <strong>{{ vocab[funnelData.selected_rule.numerator] }} / {{ vocab[funnelData.selected_rule.denominator] }}</strong>
          ({{ funnelData.selected_rule.calc_type }}).
        </div>

        <div class="rc-card">
          <div class="rc-card-head">
            <div>
              <h3><i class="fas fa-folder-tree"></i> Конверсии по базам (сегментам) — {{ funnelPeriodLabel }}</h3>
              <span class="rc-sub">Колонка базы закреплена слева · Клик по строке отфильтрует менеджеров ниже по этой базе</span>
            </div>
            <input v-model="funnelBaseSearch" placeholder="Фильтр по названию базы…" class="rc-input" style="max-width: 260px;" />
          </div>
          <div class="rc-scroll rc-scroll-420">
            <table class="rc-table rc-clickable">
              <thead>
                <tr>
                  <th class="sticky-col">База (сегмент)</th>
                  <th>Осн. продукт</th>
                  <th style="text-align: right;">Взято уник.</th>
                  <th style="text-align: right;">Кач. лиды</th>
                  <th style="text-align: center;">Чистая конв. %</th>
                  <th style="text-align: right;">Наборы</th>
                  <th style="text-align: right;">Разг.</th>
                  <th style="text-align: center;">Дозвон %</th>
                  <th style="text-align: right;">Оплаты</th>
                  <th style="text-align: center;">Кач→Оплата %</th>
                  <th style="text-align: right;">Выручка</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!filteredFunnelBases.length"><td colspan="11" class="rc-empty">Нет данных за выбранный период</td></tr>
                <tr v-for="b in filteredFunnelBases" :key="b.base_id"
                    :class="{ selected: String(funnelFilters.base_id) === String(b.base_id) }"
                    @click="toggleBaseInFunnel(b)">
                  <td class="sticky-col">
                    <strong>{{ b.base_name }}</strong>
                    <span v-if="b.has_custom_rule" class="rc-badge purple" style="margin-left: 6px;">правило</span>
                    <span v-if="b.dumping_count > 0" class="rc-badge warn" style="margin-left: 5px;" title="Демпинг (вне конверсии)">демп: {{ b.dumping_count }}</span>
                  </td>
                  <td class="rc-muted rc-prod-col" :title="b.main_product_name">{{ shortenProductName(b.main_product_name) }}</td>
                  <td style="text-align: right;">{{ b.taken_in_work }}</td>
                  <td style="text-align: right; font-weight: bold; color: #4c6fff;">{{ b.quality_leads }}</td>
                  <td style="text-align: center;"><span class="rc-badge blue">{{ fmtPct(b.conv_work_to_quality) }}</span></td>
                  <td style="text-align: right;">{{ b.outbound_calls }}</td>
                  <td style="text-align: right;">{{ b.valid_conversations }}</td>
                  <td style="text-align: center;"><span class="rc-badge teal">{{ fmtPct(b.conv_calls_to_talk) }}</span></td>
                  <td style="text-align: right; font-weight: bold; color: #0fa968;">
                    {{ b.paid_deals }}
                    <span v-if="b.deals_without_lead > 0" class="rc-mini-tag" title="Создано продажами без лида">+{{ b.deals_without_lead }}</span>
                  </td>
                  <td style="text-align: center;">
                    <span class="rc-badge ok" :title="`По уникальным лидам: ${fmtPct(b.conv_quality_to_sale)}; все оплаты/кач.: ${fmtPct(b.conv_quality_to_deals)}`">
                      {{ fmtPct(b.conv_quality_to_sale) }}
                    </span>
                    <span v-if="b.conv_quality_to_deals != null && b.conv_quality_to_deals !== b.conv_quality_to_sale"
                          class="rc-sub-inline" title="Отношение всех оплат (включая сделки без lead_id) к кач. лидам">
                      ({{ fmtPct(b.conv_quality_to_deals) }})
                    </span>
                  </td>
                  <td style="text-align: right; font-weight: bold; color: #0fa968;">{{ money(b.paid_amount) }} ₽</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="rc-card" style="border-left: 4px solid #e5484d;">
          <div class="rc-card-head">
            <div>
              <h3><i class="fas fa-shield-halved" style="color: #e5484d;"></i> Отказы по конкурентам (Контур / СБИС / Другие)</h3>
              <span class="rc-sub">Разбивка отказов по продуктам за выбранный период и базу</span>
            </div>
          </div>
          <div class="rc-scroll rc-scroll-320">
            <table class="rc-table">
              <thead>
                <tr>
                  <th class="sticky-col">Продукт</th>
                  <th style="text-align: right;">Контур</th>
                  <th style="text-align: right;">СБИС</th>
                  <th style="text-align: right;">Другие конкуренты</th>
                  <th style="text-align: center;">Доля конкурентов</th>
                  <th style="text-align: right;">Прочие отказы</th>
                  <th style="text-align: right;">Всего отказов</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!funnelRefusalsByProduct.length"><td colspan="7" class="rc-empty">Нет отказов по выбранным фильтрам</td></tr>
                <tr v-for="rp in funnelRefusalsByProduct" :key="rp.product_group">
                  <td class="sticky-col"><strong>{{ rp.product_group }}</strong></td>
                  <td style="text-align: right; font-weight: bold; color: #e5484d;">{{ rp.kontur || 0 }}</td>
                  <td style="text-align: right; font-weight: bold; color: #d35400;">{{ rp.sbis || 0 }}</td>
                  <td style="text-align: right; font-weight: bold; color: #7d3c98;">{{ rp.other_competitors || 0 }}</td>
                  <td style="text-align: center;">
                    <span class="rc-badge warn">{{ conv((rp.kontur || 0) + (rp.sbis || 0) + (rp.other_competitors || 0), rp.total_refusals) }}%</span>
                  </td>
                  <td style="text-align: right;" class="rc-muted">{{ rp.other_reasons || 0 }}</td>
                  <td style="text-align: right; font-weight: bold;">{{ rp.total_refusals || 0 }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        <div class="rc-card">
          <div class="rc-card-head">
            <div>
              <h3>
                <i class="fas fa-users"></i> Разбивка по менеджерам
                <span v-if="funnelFilters.department_id === 'TM_ALL'" class="rc-badge ok" style="margin-left: 8px;">Весь ТМ (Корп + Масс)</span>
                <span v-if="selectedFunnelBaseName" class="rc-badge purple" style="margin-left: 8px;">База: {{ selectedFunnelBaseName }}</span>
              </h3>
            </div>
            <button v-if="funnelFilters.base_id" @click="selectFunnelBase({ id: '', name: '' })" class="rc-btn-secondary">
              Сбросить фильтр базы
            </button>
          </div>
          <div class="rc-scroll rc-scroll-420">
            <table class="rc-table">
              <thead>
                <tr>
                  <th class="sticky-col">Менеджер</th>
                  <th>Отдел</th>
                  <th style="text-align: right;">Взято уник.</th>
                  <th style="text-align: right;">Кач. лиды</th>
                  <th style="text-align: center;">Чистая конв. %</th>
                  <th style="text-align: right;">Наборы</th>
                  <th style="text-align: right;">Разг.</th>
                  <th style="text-align: center;">Дозвон %</th>
                  <th style="text-align: right;">Оплаты</th>
                  <th style="text-align: center;">Кач→Оплата %</th>
                  <th style="text-align: right;">Выручка</th>
                </tr>
              </thead>
              <tbody>
                <tr v-if="!visibleFunnelManagers.length"><td colspan="11" class="rc-empty">Нет данных по менеджерам</td></tr>
                <tr v-for="m in visibleFunnelManagers" :key="m.manager_id">
                  <td class="sticky-col">
                    <strong>{{ m.manager_name }}</strong>
                    <span v-if="m.dumping_count > 0" class="rc-badge warn" style="margin-left: 5px;" title="Демпинг (вне конверсии)">демп: {{ m.dumping_count }}</span>
                  </td>
                  <td><span class="rc-badge gray">{{ m.department_name }}</span></td>
                  <td style="text-align: right;">{{ m.taken_in_work }}</td>
                  <td style="text-align: right; font-weight: bold; color: #4c6fff;">{{ m.quality_leads }}</td>
                  <td style="text-align: center;"><span class="rc-badge blue">{{ fmtPct(m.conv_work_to_quality) }}</span></td>
                  <td style="text-align: right;">{{ m.outbound_calls }}</td>
                  <td style="text-align: right;">{{ m.valid_conversations }}</td>
                  <td style="text-align: center;"><span class="rc-badge teal">{{ fmtPct(m.conv_calls_to_talk) }}</span></td>
                  <td style="text-align: right; font-weight: bold; color: #0fa968;">{{ m.paid_deals }}</td>
                  <td style="text-align: center;">
                    <span class="rc-badge ok" :title="`По уникальным лидам: ${fmtPct(m.conv_quality_to_sale)}; все оплаты/кач.: ${fmtPct(m.conv_quality_to_deals)}`">
                      {{ fmtPct(m.conv_quality_to_sale) }}
                    </span>
                    <span v-if="m.conv_quality_to_deals != null && m.conv_quality_to_deals !== m.conv_quality_to_sale"
                          class="rc-sub-inline" title="Отношение всех оплат к кач. лидам">
                      ({{ fmtPct(m.conv_quality_to_deals) }})
                    </span>
                  </td>
                  <td style="text-align: right; font-weight: bold; color: #0fa968;">{{ money(m.paid_amount) }} ₽</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </template>
    </div>

    <div v-if="activeTab === 'payroll'" class="rc-stack">
      <div class="rc-filters">
        <div class="rc-fg" style="max-width: 260px;">
          <label>Месяц расчёта</label>
          <div class="rc-month-row">
            <button @click="shiftPayrollMonth(-1)" class="rc-month-btn"><i class="fas fa-chevron-left"></i></button>
            <input type="month" v-model="payrollFilters.month" @change="loadPayroll" class="rc-input picker-highlight" />
            <button @click="shiftPayrollMonth(1)" class="rc-month-btn"><i class="fas fa-chevron-right"></i></button>
          </div>
        </div>

        <div v-if="canManage" class="rc-fg">
          <label>Отдел</label>
          <select v-model="payrollFilters.department_id" @change="loadPayroll" class="rc-input">
            <option value="TM_ALL">★ Весь ТМ (Корп + Масс)</option>
            <option value="">Все отделы (вкл. ОП)</option>
            <option v-for="d in departmentsList" :key="d.id" :value="d.id">{{ d.name }}</option>
          </select>
        </div>

        <div class="rc-fg">
          <label>Источник</label>
          <select v-model="payrollFilters.source_id" @change="loadPayroll" class="rc-input">
            <option value="">Все источники</option>
            <option value="TM">★ Все источники ТМ</option>
            <option v-for="s in sourcesList" :key="s.id" :value="s.id">
              {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
            </option>
          </select>
        </div>

        <label class="rc-tm-check">
          <input type="checkbox" v-model="payrollFilters.onlyTm" @change="loadPayroll" />
          <span>Оплаты только ТМ</span>
        </label>

        <button @click="exportPayrollCsv" class="rc-btn-export" :disabled="payrollLoading || !visiblePayrollRows.length">
          <i class="fas fa-file-export"></i> Выгрузить в CSV
        </button>
      </div>

      <div v-if="payrollLoading" class="rc-card rc-empty">Подготовка сводки за {{ payrollFilters.month }}…</div>
      <div v-else class="rc-card">
        <div class="rc-card-head">
          <div>
            <h3><i class="fas fa-wallet"></i> Сводка за {{ payrollData.month }}</h3>
            <span class="rc-sub">Период: {{ formatYmdRu(payrollData.startDate) }} — {{ formatYmdRu(payrollData.endDate) }} · Сотрудников: {{ visiblePayrollRows.length }} · Передачи учитывают мультипродукт (КЦР+МЧД = 2)</span>
          </div>
          <div class="rc-mini-kpis">
            <span class="mini-kpi">Разговоры: <strong>{{ money(payrollTotals.valid) }}</strong></span>
            <span class="mini-kpi blue">Передано (ед.): <strong>{{ money(payrollTotals.quality) }}</strong></span>
            <span class="mini-kpi green">Выручка: <strong>{{ money(payrollTotals.amount) }} ₽</strong></span>
          </div>
        </div>

        <div class="rc-scroll rc-scroll-460">
          <table class="rc-table">
            <thead>
              <tr>
                <th class="sticky-col">Сотрудник</th>
                <th>Отдел</th>
                <th>Квалиф.</th>
                <th style="text-align: center;">Раб. дней</th>
                <th style="text-align: right;">Наборы</th>
                <th style="text-align: right;">Разговоры</th>
                <th style="text-align: center;">План зв.</th>
                <th style="text-align: right;">Взято лидов</th>
                <th style="text-align: right;">Передано (ед.)</th>
                <th style="text-align: center;">План лид.</th>
                <th style="text-align: right;">Оплаты</th>
                <th style="text-align: right;">Выручка</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!visiblePayrollRows.length"><td colspan="12" class="rc-empty">За выбранный месяц нет данных</td></tr>
              <tr v-for="r in visiblePayrollRows" :key="r.manager_id">
                <td class="sticky-col"><strong>{{ r.login }}</strong></td>
                <td><span class="rc-badge gray">{{ r.department_name }}</span></td>
                <td>
                  <span :class="['rc-badge', r.qualification === 'ведущий' ? 'purple' : (r.qualification === 'обычный' ? 'blue' : 'warn')]">
                    {{ r.qualification }} ({{ r.threshold }}с)
                  </span>
                </td>
                <td style="text-align: center;">
                  {{ r.active_days }} / <strong>{{ r.working_days }}</strong>
                  <span v-if="r.absences_days > 0" class="rc-badge warn" style="margin-left: 4px;" title="Отпуск / больничный">
                    −{{ r.absences_days }}д
                  </span>
                </td>
                <td style="text-align: right;">{{ r.outbound_calls }}</td>
                <td style="text-align: right; font-weight: bold; color: #16a085;">
                  {{ r.valid_conversations }}
                  <span class="rc-sub-inline">({{ r.connection_rate }}%)</span>
                </td>
                <td style="text-align: center;">
                  <span v-if="r.calls_plan_pct !== null" :class="['rc-badge', r.calls_plan_pct >= 100 ? 'ok' : 'blue']" :title="`Норма: ${r.calls_norm}`">
                    {{ r.calls_plan_pct }}%
                  </span>
                  <span v-else class="rc-muted">—</span>
                </td>
                <td style="text-align: right;">{{ r.unique_leads }}</td>
                <td style="text-align: right; font-weight: bold; color: #4c6fff;">
                  {{ r.quality_leads }}
                  <span v-if="r.quality_leads_raw != null && r.quality_leads > r.quality_leads_raw"
                        class="rc-sub-inline" title="Мультипродукт (КЦР+МЧД = 2)">
                    ({{ r.quality_leads_raw }} л.)
                  </span>
                </td>
                <td style="text-align: center;">
                  <span v-if="r.leads_plan_pct !== null" :class="['rc-badge', r.leads_plan_pct >= 100 ? 'ok' : 'blue']" :title="`Норма: ${r.leads_norm}`">
                    {{ r.leads_plan_pct }}%
                  </span>
                  <span v-else class="rc-muted">—</span>
                </td>
                <td style="text-align: right; font-weight: bold; color: #0fa968;">{{ r.paid_deals }}</td>
                <td style="text-align: right; font-weight: bold; color: #0fa968;">{{ money(r.paid_amount) }} ₽</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rc { width: 100%; font-family: var(--font, Arial, sans-serif); display: flex; flex-direction: column; gap: 18px; }
.rc-header { border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.rc-header h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 6px; font-size: 24px; color: var(--text, #182338); }
.rc-header h2 i { color: var(--accent, #4c6fff); }
.rc-header p { margin: 0; color: var(--text-muted, #68758c); font-size: 13px; }
.rc-tabs { display: flex; gap: 10px; flex-wrap: wrap; }
.rc-tab { display: inline-flex; align-items: center; gap: 8px; padding: 10px 18px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: var(--surface, #fff); color: var(--text-muted, #68758c); font-weight: 700; font-size: 13px; cursor: pointer; font-family: inherit; transition: all .18s; }
.rc-tab:hover { background: #f4f6fb; color: var(--text, #182338); }
.rc-tab.active { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; box-shadow: 0 4px 12px rgba(76,111,255,.3); }
.rc-stack { display: flex; flex-direction: column; gap: 18px; }
.rc-filters { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 16px 20px; display: flex; gap: 14px; flex-wrap: wrap; align-items: flex-end; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.06)); }
.rc-fg { flex: 1; min-width: 160px; display: flex; flex-direction: column; gap: 6px; }
.rc-fg label { font-size: 11px; font-weight: 700; color: var(--text-muted, #68758c); text-transform: uppercase; letter-spacing: .04em; }
.rc-input { padding: 9px 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; font-size: 13px; color: var(--text, #182338); background: #fff; outline: none; width: 100%; box-sizing: border-box; font-family: inherit; }
.rc-input:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.picker-highlight { border-color: var(--accent, #4c6fff) !important; background: #f5f8ff !important; font-weight: 700; }
.rc-autocomplete { position: relative; }
.rc-dropdown { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 60; background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; max-height: 280px; overflow-y: auto; box-shadow: 0 12px 28px rgba(15,23,42,.14); }
.rc-dd-item { padding: 9px 12px; font-size: 13px; cursor: pointer; border-bottom: 1px solid #f4f6fb; color: var(--text, #182338); }
.rc-dd-item:last-child { border-bottom: none; }
.rc-dd-item:hover { background: #eef2ff; }
.rc-dd-item.selected { background: #e7f7ef; color: #0d7a4d; font-weight: 700; }
.rc-dd-empty { padding: 12px; text-align: center; font-size: 12px; color: var(--text-muted, #68758c); }
.rc-month-row { display: flex; gap: 6px; align-items: center; }
.rc-month-btn { width: 36px; height: 37px; flex-shrink: 0; border: 1px solid var(--border, #e4e9f2); background: #fff; border-radius: 8px; cursor: pointer; color: var(--text-muted, #68758c); }
.rc-month-btn:hover { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); }
.rc-tm-check { display: inline-flex; align-items: center; gap: 7px; height: 37px; padding: 0 12px; background: #e7f7ef; border: 1px solid #b8e6cf; border-radius: 8px; color: #0d7a4d; font-size: 12px; font-weight: 700; cursor: pointer; box-sizing: border-box; }
.rc-btn-secondary { height: 37px; padding: 0 14px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; color: var(--text, #182338); border-radius: 8px; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 7px; font-family: inherit; white-space: nowrap; }
.rc-btn-secondary:hover { background: #e8ecf3; }
.rc-btn-export { height: 37px; padding: 0 16px; border: none; background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; border-radius: 8px; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 7px; font-family: inherit; white-space: nowrap; }
.rc-btn-export:disabled { background: #b9c0cc; cursor: not-allowed; }
.rc-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 20px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.06)); min-width: 300px; }
.rc-card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.rc-card-head h3 { display: flex; align-items: center; gap: 9px; margin: 0; font-size: 16px; color: var(--text, #182338); flex-wrap: wrap; }
.rc-card-head h3 i { color: var(--accent, #4c6fff); }
.rc-sub { font-size: 12px; color: var(--text-muted, #68758c); display: block; margin-top: 3px; }
.rc-split { display: flex; gap: 20px; flex-wrap: wrap; align-items: flex-start; }
.rc-telegram-card { flex: 1; min-width: 350px; border-left: 4px solid #229ED9; }
.rc-copy-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.rc-btn-copy { padding: 9px 15px; border: none; border-radius: 8px; background: #229ED9; color: #fff; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 7px; font-family: inherit; transition: background .2s; }
.rc-btn-copy:hover { background: #1c88be; }
.rc-btn-copy.copied { background: var(--success, #0fa968); }
.rc-textarea { width: 100%; box-sizing: border-box; margin: 0 0 16px; padding: 14px 16px; background: #f6f8fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; font-family: 'Consolas', 'Courier New', monospace; font-size: 13px; line-height: 1.6; color: var(--text, #182338); resize: vertical; outline: none; }
.rc-textarea:focus { border-color: #229ED9; background: #fff; box-shadow: 0 0 0 3px rgba(34,158,217,.15); }
.rc-weekly-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 640px) { .rc-weekly-grid { grid-template-columns: 1fr; } }
.rc-weekly-box { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 12px 14px; }
.wb-head { display: flex; justify-content: space-between; gap: 8px; font-size: 12px; color: var(--text, #182338); margin-bottom: 8px; }
.wb-foot { font-size: 11px; color: var(--text-muted, #68758c); margin-top: 6px; display: flex; justify-content: space-between; gap: 6px; flex-wrap: wrap; }
.wb-excl { color: #c05621; font-weight: 700; }
.rc-track { width: 100%; height: 10px; background: #e6eaf2; border-radius: 6px; overflow: hidden; }
.rc-fill { height: 100%; background: linear-gradient(90deg, var(--accent, #4c6fff), #7b93ff); border-radius: 6px; transition: width .3s; }
.rc-fill.done { background: linear-gradient(90deg, #12b376, #34d399); }
.rc-notes { margin-top: 14px; display: flex; flex-direction: column; gap: 6px; }
.rc-note-item { font-size: 12px; color: #c05621; background: #fff8ec; border: 1px solid #f7dcae; border-radius: 8px; padding: 7px 11px; display: flex; align-items: center; gap: 8px; }
.rc-mini-kpis { display: flex; gap: 8px; flex-wrap: wrap; }
.mini-kpi { font-size: 12px; padding: 5px 10px; border-radius: 8px; background: #f4f6fb; color: var(--text, #182338); }
.mini-kpi.green { background: #e7f7ef; color: #0d7a4d; }
.mini-kpi.blue { background: #eef2ff; color: #3a59e8; }
.mini-kpi.warn { background: #fff4e5; color: #c05621; }
.rc-conv-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
.fs-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 16px 18px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.06)); display: flex; flex-direction: column; gap: 5px; }
.fs-card.pending { background: #fcfcfe; border-style: dashed; border-color: #d5dbe8; }
.fs-stage { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); letter-spacing: .03em; }
.fs-pct { font-size: 28px; font-weight: 800; line-height: 1.15; }
.fs-pct.teal { color: #16a085; }
.fs-pct.blue { color: var(--accent, #4c6fff); }
.fs-pct.purple { color: #7d3c98; }
.fs-pct.amber { color: #d97706; }
.fs-pct.green { color: var(--success, #0fa968); }
.fs-pending-badge { display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; padding: 5px 10px; border-radius: 8px; background: #fff8ec; border: 1px solid #f7dcae; color: #c05621; font-size: 12px; font-weight: 700; margin: 4px 0; }
.fs-abs { font-size: 12px; color: var(--text, #182338); }
.fs-hint { font-size: 11px; color: var(--text-muted, #68758c); }
.rc-rule-banner { background: #f4ecf7; border: 1px solid #d7bde2; color: #6c3483; padding: 11px 16px; border-radius: 10px; font-size: 13px; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }

.rc-scroll { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.rc-scroll-320 { max-height: 320px; overflow: auto; }
.rc-scroll-420 { max-height: 420px; overflow: auto; }
.rc-scroll-460 { max-height: 460px; overflow: auto; }
.rc-table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 720px; }
.rc-table th, .rc-table td { padding: 10px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; white-space: nowrap; color: var(--text, #182338); }
.rc-table th { background: #f6f8fc; color: var(--text-muted, #68758c); font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; position: sticky; top: 0; z-index: 3; }
.rc-table th.sticky-col { position: sticky; left: 0; z-index: 5; background: #f6f8fc; box-shadow: 2px 0 6px -2px rgba(0, 0, 0, 0.1); }
.rc-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #ffffff; box-shadow: 2px 0 6px -2px rgba(0, 0, 0, 0.08); max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.rc-clickable tbody tr { cursor: pointer; transition: background .15s; }
.rc-clickable tbody tr:hover, .rc-clickable tbody tr:hover td.sticky-col { background: #f4f7ff; }
.rc-clickable tbody tr.selected, .rc-clickable tbody tr.selected td.sticky-col { background: #e8eeff; }
.rc-prod-col { max-width: 190px; overflow: hidden; text-overflow: ellipsis; }

.rc-badge { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.rc-badge.ok { background: #e7f7ef; color: #0d7a4d; }
.rc-badge.blue { background: #eef2ff; color: #3a59e8; }
.rc-badge.teal { background: #e8f8f5; color: #117a65; }
.rc-badge.purple { background: #f4ecf7; color: #7d3c98; }
.rc-badge.warn { background: #fff4e5; color: #c05621; }
.rc-badge.gray { background: #f4f6fb; color: #475569; }
.rc-mini-tag { font-size: 10px; background: #e8f8f5; color: #117a65; padding: 1px 5px; border-radius: 4px; margin-left: 4px; }
.rc-sub-inline { font-size: 11px; color: var(--text-muted, #68758c); font-weight: 400; margin-left: 4px; }
.rc-muted { color: var(--text-muted, #68758c); }
.rc-empty { text-align: center; color: var(--text-muted, #68758c); padding: 24px !important; }
.rc-error { color: var(--danger, #e5484d); background: #fdecec; border-color: #f8c9cb; font-weight: 600; }
</style>