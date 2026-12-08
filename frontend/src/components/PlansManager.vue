<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue';
import { API } from '../api';

const activeTab = ref<'plans' | 'absences' | 'holidays'>('plans');

const users = ref<any[]>([]);
const selectedManager = ref('');
const selectedMonth = ref(new Date().toISOString().slice(0, 7));

const plan = ref({
  working_days: 21,
  calls_norm: 0,
  leads_norm: 0,
  weekly_calls_norm: 0,
  weekly_leads_norm: 0
});
const calInfo = ref<any>(null);
const fact = ref({ calls: 0, conversations: 0, leads: 0, deals: 0, revenue: 0, days_active: 0 });

const loadingPlan = ref(false);
const loadingFact = ref(false);
const saving = ref(false);
const saveOk = ref(false);

const absences = ref<any[]>([]);
const absencesLoading = ref(false);
const absForm = reactive({
  manager_id: '' as string | number,
  start_date: new Date().toISOString().slice(0, 10),
  end_date: new Date().toISOString().slice(0, 10),
  type: 'vacation',
  note: ''
});
const savingAbs = ref(false);

const holidayYear = ref(String(new Date().getFullYear()));
const holidays = ref<any[]>([]);
const holidaysLoading = ref(false);
const holForm = reactive({
  start_date: new Date().toISOString().slice(0, 10),
  end_date: '',
  name: ''
});
const savingHol = ref(false);

const toast = ref<{ text: string; type: 'success' | 'error' } | null>(null);
let toastTimer: any = null;
const showToast = (text: string, type: 'success' | 'error' = 'success') => {
  toast.value = { text, type };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 4000);
};

const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
                'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
const ABS_LABELS: Record<string, { label: string; cls: string }> = {
  vacation: { label: 'Отпуск', cls: 'blue' },
  sick:     { label: 'Больничный', cls: 'red' },
  day_off:  { label: 'Отгул / без содержания', cls: 'amber' },
  other:    { label: 'Другое', cls: 'gray' }
};

const formatYmdRu = (ymd: string) => {
  if (!ymd) return '—';
  const [y, m, d] = ymd.split('-');
  return `${d}.${m}.${y}`;
};

const monthLabel = computed(() => {
  const [y, m] = selectedMonth.value.split('-').map(Number);
  if (!y || !m) return selectedMonth.value;
  return `${MONTHS[m - 1]} ${y}`;
});

const realUsers = computed(() =>
  users.value.filter(u => u.bitrix_id && !String(u.login || '').startsWith('system_bot_'))
);

const selectedUserObj = computed(() =>
  realUsers.value.find(u => String(u.bitrix_id) === String(selectedManager.value)) || null
);

const effectiveWorkingDays = computed(() =>
  plan.value.working_days > 0 ? plan.value.working_days : (calInfo.value?.workingDays ?? 21)
);
const weeksInMonth = computed(() => Math.max(1, effectiveWorkingDays.value / 5));

const effectiveMonthlyCalls = computed(() =>
  plan.value.calls_norm > 0 ? plan.value.calls_norm : (calInfo.value?.auto_monthly_calls ?? 0)
);
const effectiveMonthlyLeads = computed(() =>
  plan.value.leads_norm > 0 ? plan.value.leads_norm : (calInfo.value?.auto_monthly_leads ?? 0)
);

const dailyCallsNorm = computed(() =>
  effectiveWorkingDays.value > 0 ? Math.round(effectiveMonthlyCalls.value / effectiveWorkingDays.value) : 0
);
const dailyLeadsNorm = computed(() =>
  effectiveWorkingDays.value > 0 ? Math.round(effectiveMonthlyLeads.value / effectiveWorkingDays.value) : 0
);

const effectiveWeeklyCalls = computed(() =>
  plan.value.weekly_calls_norm > 0
    ? plan.value.weekly_calls_norm
    : (plan.value.calls_norm > 0
        ? Math.round(plan.value.calls_norm / weeksInMonth.value)
        : (calInfo.value?.auto_weekly_calls ?? 0))
);
const effectiveWeeklyLeads = computed(() =>
  plan.value.weekly_leads_norm > 0
    ? plan.value.weekly_leads_norm
    : (plan.value.leads_norm > 0
        ? Math.round(plan.value.leads_norm / weeksInMonth.value)
        : (calInfo.value?.auto_weekly_leads ?? 0))
);

const callsProgress = computed(() =>
  effectiveMonthlyCalls.value > 0 ? Math.round((fact.value.conversations / effectiveMonthlyCalls.value) * 100) : 0
);
const leadsProgress = computed(() =>
  effectiveMonthlyLeads.value > 0 ? Math.round((fact.value.leads / effectiveMonthlyLeads.value) * 100) : 0
);
const callsLeft = computed(() => Math.max(0, effectiveMonthlyCalls.value - fact.value.conversations));
const leadsLeft = computed(() => Math.max(0, effectiveMonthlyLeads.value - fact.value.leads));
const connectionRate = computed(() =>
  fact.value.calls > 0 ? Math.round((fact.value.conversations / fact.value.calls) * 100) : 0
);

const loadUsers = async () => {
  try {
    const res = await fetch(`${API}/users`);
    if (res.ok) users.value = await res.json();
  } catch (e) { console.error('Ошибка загрузки сотрудников', e); }
};

const monthRange = () => {
  const [y, m] = selectedMonth.value.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return {
    start: `${selectedMonth.value}-01`,
    end: `${selectedMonth.value}-${String(lastDay).padStart(2, '0')}`
  };
};

const loadCalendarInfo = async () => {
  if (!selectedMonth.value) return;
  try {
    const p = new URLSearchParams({ month: selectedMonth.value });
    if (selectedManager.value) p.append('manager_id', String(selectedManager.value));
    const res = await fetch(`${API}/calendar/working-days?${p}`);
    if (res.ok) calInfo.value = await res.json();
  } catch {}
};

const loadPlan = async () => {
  if (!selectedManager.value || !selectedMonth.value) return;
  loadingPlan.value = true;
  try {
    const res = await fetch(`${API}/plans?manager_id=${selectedManager.value}&month=${selectedMonth.value}`);
    if (res.ok) {
      const data = await res.json();
      plan.value.working_days = data.working_days ?? calInfo.value?.workingDays ?? 21;
      plan.value.calls_norm = data.calls_norm ?? 0;
      plan.value.leads_norm = data.leads_norm ?? 0;
      plan.value.weekly_calls_norm = data.weekly_calls_norm ?? 0;
      plan.value.weekly_leads_norm = data.weekly_leads_norm ?? 0;
    }
  } catch (e) { console.error('Ошибка загрузки плана', e); }
  finally { loadingPlan.value = false; }
};

const loadFact = async () => {
  if (!selectedManager.value || !selectedMonth.value) return;
  loadingFact.value = true;
  try {
    const { start, end } = monthRange();
    const res = await fetch(`${API}/dashboard?manager_id=${selectedManager.value}&startDate=${start}&endDate=${end}`);
    if (res.ok) {
      const rows = await res.json();
      fact.value = {
        calls: rows.reduce((s: number, d: any) => s + (d.total_outbound || 0), 0),
        conversations: rows.reduce((s: number, d: any) => s + (d.valid_conversations || 0), 0),
        leads: rows.reduce((s: number, d: any) => s + (d.quality_leads || 0), 0),
        deals: rows.reduce((s: number, d: any) => s + (d.paid_deals || 0), 0),
        revenue: rows.reduce((s: number, d: any) => s + (d.amount_sum || 0), 0),
        days_active: rows.length
      };
    }
  } catch (e) { console.error('Ошибка загрузки факта', e); }
  finally { loadingFact.value = false; }
};

const loadAll = async () => {
  await loadCalendarInfo();
  await Promise.all([loadPlan(), loadFact(), loadAbsences()]);
};

const fillAutoStandard = () => {
  if (!calInfo.value) return;
  plan.value.working_days = calInfo.value.workingDays || 21;
  plan.value.calls_norm = calInfo.value.auto_monthly_calls || 0;
  plan.value.leads_norm = calInfo.value.auto_monthly_leads || 0;
  plan.value.weekly_calls_norm = calInfo.value.auto_weekly_calls || 0;
  plan.value.weekly_leads_norm = calInfo.value.auto_weekly_leads || 0;
  showToast(`Подставлено по стандарту (${calInfo.value.daily_calls_default} зв. + ${calInfo.value.daily_leads_default} лида × ${calInfo.value.workingDays} раб. дн.)`);
};

const shiftMonth = (delta: number) => {
  const [y, m] = selectedMonth.value.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  selectedMonth.value = d.toISOString().slice(0, 7);
  loadAll();
};

const goToCurrentMonth = () => {
  selectedMonth.value = new Date().toISOString().slice(0, 7);
  loadAll();
};

const savePlan = async () => {
  if (!selectedManager.value || !selectedMonth.value) return;
  saving.value = true;
  saveOk.value = false;
  try {
    const res = await fetch(`${API}/plans`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manager_id: selectedManager.value,
        month: selectedMonth.value,
        working_days: plan.value.working_days,
        calls_norm: plan.value.calls_norm,
        leads_norm: plan.value.leads_norm,
        weekly_calls_norm: plan.value.weekly_calls_norm,
        weekly_leads_norm: plan.value.weekly_leads_norm
      })
    });
    const data = await res.json();
    if (res.ok) {
      saveOk.value = true;
      showToast('План сохранён');
      setTimeout(() => { saveOk.value = false; }, 3000);
    } else {
      showToast(data.error || 'Ошибка сохранения', 'error');
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
  } finally {
    saving.value = false;
  }
};

const loadAbsences = async () => {
  absencesLoading.value = true;
  try {
    const res = await fetch(`${API}/absences`);
    if (res.ok) absences.value = await res.json();
  } catch {}
  finally { absencesLoading.value = false; }
};

const addAbsence = async () => {
  const mid = absForm.manager_id || selectedManager.value;
  if (!mid) return showToast('Выберите сотрудника', 'error');
  if (!absForm.start_date || !absForm.end_date) return showToast('Укажите даты начала и окончания', 'error');
  savingAbs.value = true;
  try {
    const res = await fetch(`${API}/absences`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        manager_id: Number(mid),
        start_date: absForm.start_date,
        end_date: absForm.end_date,
        type: absForm.type,
        note: absForm.note
      })
    });
    const data = await res.json();
    if (res.ok) {
      absForm.note = '';
      showToast('Отсутствие добавлено — рабочие дни и планы пересчитаны');
      await Promise.all([loadAbsences(), loadCalendarInfo()]);
    } else {
      showToast(data.error || 'Ошибка сохранения', 'error');
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
  } finally {
    savingAbs.value = false;
  }
};

const deleteAbsence = async (id: number) => {
  if (!confirm('Удалить запись об отсутствии?')) return;
  try {
    const res = await fetch(`${API}/absences/${id}`, { method: 'DELETE' });
    if (res.ok) {
      showToast('Запись удалена');
      await Promise.all([loadAbsences(), loadCalendarInfo()]);
    }
  } catch { showToast('Нет связи с сервером', 'error'); }
};

const loadHolidays = async () => {
  holidaysLoading.value = true;
  try {
    const url = holidayYear.value ? `${API}/holidays?year=${holidayYear.value}` : `${API}/holidays`;
    const res = await fetch(url);
    if (res.ok) holidays.value = await res.json();
  } catch {}
  finally { holidaysLoading.value = false; }
};

const expandDateRange = (start: string, end: string): string[] => {
  const s = Date.parse(`${start}T00:00:00Z`);
  const e = Date.parse(`${(end || start)}T00:00:00Z`);
  if (Number.isNaN(s) || Number.isNaN(e) || s > e) return [];
  const out: string[] = [];
  const maxEnd = Math.min(e, s + 60 * 86400000);
  for (let ms = s; ms <= maxEnd; ms += 86400000) {
    out.push(new Date(ms).toISOString().slice(0, 10));
  }
  return out;
};

const onHolStartChange = () => {
  if (holForm.end_date && holForm.end_date < holForm.start_date) {
    holForm.end_date = holForm.start_date;
  }
};

const addHoliday = async () => {
  if (!holForm.start_date) return showToast('Выберите дату', 'error');
  const endDate = holForm.end_date || holForm.start_date;
  if (endDate < holForm.start_date) {
    return showToast('Дата окончания не может быть раньше даты начала', 'error');
  }
  const dates = expandDateRange(holForm.start_date, endDate);
  if (!dates.length) return showToast('Некорректный диапазон дат', 'error');

  const label = holForm.name.trim() || 'Праздничный день';
  savingHol.value = true;
  try {
    const res = await fetch(`${API}/holidays`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dates: dates.map(date => ({ date, name: label })) })
    });
    const data = await res.json();
    if (res.ok) {
      const addedYear = holForm.start_date.slice(0, 4);
      if (holidayYear.value && holidayYear.value !== addedYear) {
        holidayYear.value = addedYear;
      }
      holForm.end_date = '';
      holForm.name = '';
      showToast(dates.length > 1 ? `Добавлено нерабочих дней: ${dates.length}` : 'Праздничный день сохранён');
      await Promise.all([loadHolidays(), loadCalendarInfo()]);
    } else {
      showToast(data.error || 'Ошибка сохранения', 'error');
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
  } finally {
    savingHol.value = false;
  }
};

const deleteHoliday = async (date: string) => {
  try {
    const res = await fetch(`${API}/holidays/${encodeURIComponent(date)}`, { method: 'DELETE' });
    if (res.ok) {
      showToast('Праздник удалён');
      await Promise.all([loadHolidays(), loadCalendarInfo()]);
    }
  } catch { showToast('Нет связи с сервером', 'error'); }
};

onMounted(async () => {
  await Promise.all([loadUsers(), loadHolidays(), loadAbsences(), loadCalendarInfo()]);
});
</script>

<template>
  <div class="plans-manager">
    <div class="page-header">
      <div>
        <h2><i class="fas fa-calendar-days"></i> Планы, праздники и отсутствия</h2>
        <p>Стандарт: <strong>50 звонков/день (от 45с) + 2 лида</strong> для менеджеров и <strong>30 звонков/день (от 59с) + 2 лида</strong> для ведущих. Праздники, отпуска и больничные вычитаются автоматически.</p>
      </div>
      <div v-if="toast" :class="['pm-toast', toast.type]">
        <i :class="toast.type === 'success' ? 'fas fa-circle-check' : 'fas fa-circle-exclamation'"></i>
        {{ toast.text }}
      </div>
    </div>

    <div class="pm-tabs">
      <button @click="activeTab = 'plans'" :class="['pm-tab', { active: activeTab === 'plans' }]">
        <i class="fas fa-sliders"></i> Планы сотрудника
      </button>
      <button @click="activeTab = 'absences'" :class="['pm-tab', { active: activeTab === 'absences' }]">
        <i class="fas fa-briefcase-medical"></i> Отпуска и больничные
        <span class="tab-cnt">{{ absences.length }}</span>
      </button>
      <button @click="activeTab = 'holidays'" :class="['pm-tab', { active: activeTab === 'holidays' }]">
        <i class="fas fa-champagne-glasses"></i> Праздники компании
        <span class="tab-cnt">{{ holidays.length }}</span>
      </button>
    </div>

    <template v-if="activeTab === 'plans'">
      <section class="pm-card selector-card">
        <div class="selector-grid">
          <label class="field">
            <span class="field-label">Менеджер</span>
            <div class="field-input">
              <i class="fas fa-user"></i>
              <select v-model="selectedManager" @change="loadAll">
                <option value="" disabled>Выберите сотрудника</option>
                <option v-for="u in realUsers" :key="u.bitrix_id" :value="u.bitrix_id">
                  {{ u.login }}
                  <template v-if="u.qualification === 'ведущий' && u.qualification_confirmed"> ★ ведущий</template>
                  <template v-if="u.department_name"> — {{ u.department_name }}</template>
                </option>
              </select>
            </div>
          </label>

          <label class="field">
            <span class="field-label">Месяц</span>
            <div class="month-picker">
              <button type="button" class="month-arrow" @click="shiftMonth(-1)" title="Предыдущий месяц">
                <i class="fas fa-chevron-left"></i>
              </button>
              <input type="month" v-model="selectedMonth" @change="loadAll" class="month-input" />
              <button type="button" class="month-arrow" @click="shiftMonth(1)" title="Следующий месяц">
                <i class="fas fa-chevron-right"></i>
              </button>
              <button type="button" class="month-today" @click="goToCurrentMonth">
                <i class="fas fa-calendar-check"></i> Текущий
              </button>
            </div>
          </label>
        </div>
      </section>

      <div v-if="!selectedManager" class="empty-state">
        <i class="fas fa-hand-pointer"></i>
        Выберите сотрудника, чтобы посмотреть рабочие дни с учётом отпусков/праздников и настроить нормы.
      </div>

      <template v-else>
        <div v-if="calInfo" class="cal-banner">
          <div class="cal-banner-info">
            <span><i class="fas fa-calendar-check"></i> <strong>{{ monthLabel }}</strong> для {{ selectedUserObj?.login }}:</span>
            <span class="cal-pill ok">Рабочих дней: <strong>{{ calInfo.workingDays }}</strong></span>
            <span class="cal-pill gray">Выходных: {{ calInfo.weekends }}</span>
            <span v-if="calInfo.holidays > 0" class="cal-pill purple">Праздников: −{{ calInfo.holidays }}</span>
            <span v-if="calInfo.absences > 0" class="cal-pill warn">Отпуск/больничный: −{{ calInfo.absences }}</span>
            <span class="cal-pill blue">
              Автонорма: <strong>{{ calInfo.auto_monthly_calls }}</strong> зв. / <strong>{{ calInfo.auto_monthly_leads }}</strong> лид.
            </span>
          </div>
          <button type="button" class="btn-autofill" @click="fillAutoStandard">
            <i class="fas fa-wand-magic-sparkles"></i> Заполнить по стандарту
          </button>
        </div>

        <div class="pm-grid">
          <section class="pm-card">
            <div class="card-head">
              <h3><i class="fas fa-sliders"></i> Нормативы на {{ monthLabel }}</h3>
              <span v-if="loadingPlan" class="loading-chip"><i class="fas fa-spinner fa-spin"></i> Загрузка…</span>
            </div>

            <div class="norm-grid">
              <label class="field">
                <span class="field-label">Рабочих дней в месяце</span>
                <div class="field-input">
                  <i class="fas fa-calendar"></i>
                  <input type="number" v-model.number="plan.working_days" min="1" max="31" />
                </div>
                <span class="field-hint">По календарю с учётом праздников и отсутствий: {{ calInfo?.workingDays ?? '—' }} дн.</span>
              </label>

              <div class="norm-pair">
                <label class="field">
                  <span class="field-label">План разговоров (месяц)</span>
                  <div class="field-input">
                    <i class="fas fa-phone"></i>
                    <input type="number" v-model.number="plan.calls_norm" min="0" />
                  </div>
                  <span class="field-hint">0 = авто ({{ calInfo?.auto_monthly_calls ?? 0 }} шт)</span>
                </label>

                <label class="field">
                  <span class="field-label">План передач / лидов (месяц)</span>
                  <div class="field-input">
                    <i class="fas fa-gem"></i>
                    <input type="number" v-model.number="plan.leads_norm" min="0" />
                  </div>
                  <span class="field-hint">0 = авто ({{ calInfo?.auto_monthly_leads ?? 0 }} шт)</span>
                </label>
              </div>

              <div class="weekly-divider">Еженедельные планы (переопределение; 0 = авто по рабочим дням недели)</div>

              <div class="norm-pair">
                <label class="field">
                  <span class="field-label">План звонков (неделя)</span>
                  <div class="field-input">
                    <i class="fas fa-phone-volume"></i>
                    <input type="number" v-model.number="plan.weekly_calls_norm" min="0" />
                  </div>
                  <span class="field-hint">0 = {{ calInfo?.daily_calls_default ?? 50 }} × раб. дн. недели</span>
                </label>

                <label class="field">
                  <span class="field-label">План подключений (неделя)</span>
                  <div class="field-input">
                    <i class="fas fa-plug"></i>
                    <input type="number" v-model.number="plan.weekly_leads_norm" min="0" />
                  </div>
                  <span class="field-hint">0 = 2 × раб. дн. недели (КЦР+МЧД = 2)</span>
                </label>
              </div>
            </div>

            <div class="daily-norms">
              <div class="daily-chip">
                <i class="fas fa-phone"></i>
                <span>День (звонки):</span>
                <strong>{{ dailyCallsNorm }} шт</strong>
              </div>
              <div class="daily-chip">
                <i class="fas fa-gem"></i>
                <span>День (лиды):</span>
                <strong>{{ dailyLeadsNorm }} шт</strong>
              </div>
              <div class="daily-chip purple">
                <i class="fas fa-calendar-week"></i>
                <span>Базовая неделя (5 дн.):</span>
                <strong>{{ effectiveWeeklyCalls }} зв. / {{ effectiveWeeklyLeads }} подкл.</strong>
              </div>
            </div>

            <div class="save-row">
              <button class="save-btn" @click="savePlan" :disabled="saving || plan.working_days <= 0">
                <i v-if="!saving" class="fas fa-floppy-disk"></i>
                <i v-else class="fas fa-spinner fa-spin"></i>
                {{ saving ? 'Сохранение…' : 'Сохранить план' }}
              </button>
              <span v-if="saveOk" class="save-ok"><i class="fas fa-circle-check"></i> План сохранён</span>
            </div>
          </section>

          <section class="pm-card">
            <div class="card-head">
              <h3><i class="fas fa-chart-line"></i> Выполнение за {{ monthLabel }}</h3>
              <span v-if="loadingFact" class="loading-chip"><i class="fas fa-spinner fa-spin"></i> Загрузка…</span>
            </div>

            <div class="progress-block">
              <div class="progress-head">
                <span><i class="fas fa-phone"></i> Разговоры (≥ {{ selectedUserObj?.threshold || 45 }} сек)</span>
                <strong>{{ fact.conversations.toLocaleString('ru-RU') }} / {{ effectiveMonthlyCalls.toLocaleString('ru-RU') }}</strong>
              </div>
              <div class="progress-track">
                <div class="progress-fill" :class="{ done: callsProgress >= 100 }"
                     :style="{ width: Math.min(callsProgress, 100) + '%' }"></div>
              </div>
              <div class="progress-meta">
                <span>{{ callsProgress }}% месячной нормы</span>
                <span v-if="callsLeft > 0">осталось <strong>{{ callsLeft.toLocaleString('ru-RU') }}</strong></span>
                <span v-else class="done-text"><i class="fas fa-circle-check"></i> выполнено</span>
              </div>
            </div>

            <div class="progress-block">
              <div class="progress-head">
                <span><i class="fas fa-gem"></i> Качественные лиды / передачи</span>
                <strong>{{ fact.leads.toLocaleString('ru-RU') }} / {{ effectiveMonthlyLeads.toLocaleString('ru-RU') }}</strong>
              </div>
              <div class="progress-track">
                <div class="progress-fill" :class="{ done: leadsProgress >= 100 }"
                     :style="{ width: Math.min(leadsProgress, 100) + '%' }"></div>
              </div>
              <div class="progress-meta">
                <span>{{ leadsProgress }}% месячной нормы</span>
                <span v-if="leadsLeft > 0">осталось <strong>{{ leadsLeft.toLocaleString('ru-RU') }}</strong></span>
                <span v-else class="done-text"><i class="fas fa-circle-check"></i> выполнено</span>
              </div>
            </div>

            <div class="fact-extra">
              <div class="fact-item">
                <span class="fact-label">Всего наборов</span>
                <span class="fact-value">{{ fact.calls.toLocaleString('ru-RU') }}</span>
                <span class="fact-sub">% дозвона: {{ connectionRate }}%</span>
              </div>
              <div class="fact-item">
                <span class="fact-label">Оплаты</span>
                <span class="fact-value">{{ fact.deals.toLocaleString('ru-RU') }}</span>
                <span class="fact-sub">активных дней: {{ fact.days_active }}</span>
              </div>
              <div class="fact-item">
                <span class="fact-label">Выручка</span>
                <span class="fact-value money">{{ fact.revenue.toLocaleString('ru-RU') }} ₽</span>
                <span class="fact-sub">за выбранный месяц</span>
              </div>
            </div>
          </section>
        </div>
      </template>
    </template>

    <template v-if="activeTab === 'absences'">
      <section class="pm-card">
        <div class="card-head">
          <h3><i class="fas fa-user-clock"></i> Добавить отпуск, больничный или отгул</h3>
        </div>
        <div class="abs-form-grid">
          <label class="field">
            <span class="field-label">Сотрудник</span>
            <div class="field-input">
              <i class="fas fa-user"></i>
              <select v-model="absForm.manager_id">
                <option value="" disabled>Выберите сотрудника</option>
                <option v-for="u in realUsers" :key="u.bitrix_id" :value="u.bitrix_id">{{ u.login }}</option>
              </select>
            </div>
          </label>
          <label class="field">
            <span class="field-label">Тип отсутствия</span>
            <div class="field-input">
              <i class="fas fa-tag"></i>
              <select v-model="absForm.type">
                <option value="vacation">Отпуск</option>
                <option value="sick">Больничный</option>
                <option value="day_off">Отгул / без содержания</option>
                <option value="other">Другое</option>
              </select>
            </div>
          </label>
          <label class="field">
            <span class="field-label">Дата с</span>
            <input type="date" v-model="absForm.start_date" class="month-input" />
          </label>
          <label class="field">
            <span class="field-label">Дата по (включительно)</span>
            <input type="date" v-model="absForm.end_date" class="month-input" />
          </label>
          <label class="field">
            <span class="field-label">Комментарий</span>
            <div class="field-input">
              <i class="fas fa-comment"></i>
              <input v-model="absForm.note" placeholder="Необязательно" />
            </div>
          </label>
        </div>
        <div class="save-row" style="margin-top: 16px;">
          <button @click="addAbsence" class="save-btn" :disabled="savingAbs">
            <i :class="savingAbs ? 'fas fa-spinner fa-spin' : 'fas fa-plus'"></i>
            Добавить отсутствие
          </button>
        </div>
      </section>

      <section class="pm-card">
        <div class="card-head">
          <h3><i class="fas fa-list"></i> Зарегистрированные отсутствия</h3>
        </div>
        <div v-if="absencesLoading" class="pm-empty">Загрузка…</div>
        <div v-else class="pm-scroll">
          <table class="pm-table">
            <thead>
              <tr>
                <th>Сотрудник</th>
                <th>Тип</th>
                <th>Период</th>
                <th>Комментарий</th>
                <th style="width: 60px;"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!absences.length"><td colspan="5" class="pm-empty">Записей об отсутствиях пока нет</td></tr>
              <tr v-for="a in absences" :key="a.id">
                <td><strong>{{ a.manager_name }}</strong></td>
                <td>
                  <span :class="['pm-badge', ABS_LABELS[a.type]?.cls || 'gray']">
                    {{ ABS_LABELS[a.type]?.label || a.type }}
                  </span>
                </td>
                <td>{{ formatYmdRu(a.start_date) }} — {{ formatYmdRu(a.end_date) }}</td>
                <td class="pm-muted">{{ a.note || '—' }}</td>
                <td style="text-align: center;">
                  <button @click="deleteAbsence(a.id)" class="pm-del-btn" title="Удалить">
                    <i class="fas fa-trash"></i>
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>

    <template v-if="activeTab === 'holidays'">
      <section class="pm-card">
        <div class="card-head">
          <div>
            <h3><i class="fas fa-champagne-glasses"></i> Праздничные и нерабочие дни компании</h3>
            <span class="field-hint">Задаются вручную под актуальный производственный календарь — можно добавить один день или сразу диапазон (например, новогодние каникулы).</span>
          </div>
          <div class="hol-year-bar">
            <select v-model="holidayYear" @change="loadHolidays" class="hol-select">
              <option value="">Все годы</option>
              <option value="2025">2025 год</option>
              <option value="2026">2026 год</option>
              <option value="2027">2027 год</option>
              <option value="2028">2028 год</option>
            </select>
          </div>
        </div>

        <div class="hol-form-grid">
          <label class="field">
            <span class="field-label">Дата с</span>
            <input type="date" v-model="holForm.start_date" @change="onHolStartChange" class="month-input" />
          </label>
          <label class="field">
            <span class="field-label">Дата по (если период)</span>
            <input type="date" v-model="holForm.end_date" :min="holForm.start_date" class="month-input" />
          </label>
          <label class="field" style="grid-column: span 2;">
            <span class="field-label">Название</span>
            <div class="field-input">
              <i class="fas fa-tag"></i>
              <input v-model="holForm.name" placeholder="Например: Новогодние каникулы или День народного единства" @keyup.enter="addHoliday" />
            </div>
          </label>
        </div>

        <div class="save-row" style="margin-top: 14px;">
          <button @click="addHoliday" class="save-btn" :disabled="savingHol || !holForm.start_date">
            <i :class="savingHol ? 'fas fa-spinner fa-spin' : 'fas fa-plus'"></i>
            {{ holForm.end_date && holForm.end_date > holForm.start_date ? 'Добавить период' : 'Добавить день' }}
          </button>
        </div>

        <div v-if="holidaysLoading" class="pm-empty">Загрузка…</div>
        <div v-else class="pm-scroll" style="margin-top: 18px;">
          <table class="pm-table">
            <thead>
              <tr>
                <th style="width: 160px;">Дата</th>
                <th>Название</th>
                <th style="width: 60px;"></th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="!holidays.length">
                <td colspan="3" class="pm-empty">
                  Нерабочие дни{{ holidayYear ? ` на ${holidayYear} год` : '' }} не заданы — добавьте нужную дату или диапазон выше
                </td>
              </tr>
              <tr v-for="h in holidays" :key="h.date">
                <td><span class="pm-badge purple">{{ formatYmdRu(h.date) }}</span></td>
                <td><strong>{{ h.name }}</strong></td>
                <td style="text-align: center;">
                  <button @click="deleteHoliday(h.date)" class="pm-del-btn" title="Удалить">
                    <i class="fas fa-trash"></i>
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped>
.plans-manager { width: 100%; font-family: var(--font, Arial, sans-serif); max-width: 1120px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }

.page-header { display: flex; justify-content: space-between; align-items: flex-start; gap: 14px; flex-wrap: wrap; }
.page-header h2 { display: flex; align-items: center; gap: 12px; margin: 0 0 6px; font-size: 24px; color: var(--text); }
.page-header h2 i { color: var(--accent); }
.page-header p { margin: 0; color: var(--text-muted); font-size: 13px; line-height: 1.5; max-width: 780px; }

.pm-toast { display: inline-flex; align-items: center; gap: 8px; padding: 9px 14px; border-radius: 10px; font-size: 13px; font-weight: 600; }
.pm-toast.success { background: #e7f7ef; color: #0d7a4d; border: 1px solid #b8e6cf; }
.pm-toast.error { background: #fdecec; color: #e5484d; border: 1px solid #f8c9cb; }

.pm-tabs { display: flex; gap: 10px; flex-wrap: wrap; }
.pm-tab { display: inline-flex; align-items: center; gap: 8px; padding: 10px 16px; border-radius: 10px; border: 1px solid var(--border); background: var(--surface); color: var(--text-muted); font-weight: 700; font-size: 13px; cursor: pointer; font-family: inherit; transition: all .18s; }
.pm-tab:hover { background: #f4f6fb; color: var(--text); }
.pm-tab.active { background: linear-gradient(135deg, var(--accent), var(--accent-hover)); color: #fff; border-color: transparent; box-shadow: 0 4px 12px rgba(76,111,255,.3); }
.tab-cnt { background: rgba(0,0,0,.08); padding: 2px 7px; border-radius: 8px; font-size: 11px; }
.pm-tab.active .tab-cnt { background: rgba(255,255,255,.25); }

.pm-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius, 16px); padding: 22px 24px; box-shadow: var(--shadow-card); box-sizing: border-box; }
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.card-head h3 { display: flex; align-items: center; gap: 10px; margin: 0; font-size: 16px; color: var(--text); }
.card-head h3 i { color: var(--accent); }
.loading-chip { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; color: var(--text-muted); }

.selector-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; }
@media (max-width: 700px) { .selector-grid { grid-template-columns: 1fr; } }

.cal-banner { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; background: #f8faff; border: 1px solid #d5e0ff; border-radius: 14px; padding: 14px 18px; font-size: 13px; color: var(--text); }
.cal-banner-info { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.cal-pill { padding: 4px 10px; border-radius: 8px; font-size: 12px; font-weight: 600; }
.cal-pill.ok { background: #e7f7ef; color: #0d7a4d; }
.cal-pill.gray { background: #eef1f7; color: #64748b; }
.cal-pill.purple { background: #f4ecf7; color: #7d3c98; }
.cal-pill.warn { background: #fff4e5; color: #c05621; }
.cal-pill.blue { background: #eef2ff; color: #3a59e8; }
.btn-autofill { display: inline-flex; align-items: center; gap: 7px; padding: 9px 14px; border: none; border-radius: 10px; background: linear-gradient(135deg, #8e44ad, #6c3483); color: #fff; font-weight: 700; font-size: 12px; cursor: pointer; font-family: inherit; white-space: nowrap; }
.btn-autofill:hover:not(:disabled) { filter: brightness(1.08); }
.btn-autofill:disabled { background: #b9c0cc; cursor: not-allowed; }

.field { display: flex; flex-direction: column; gap: 6px; }
.field-label { font-size: 12px; font-weight: 700; color: var(--text-muted); }
.field-input { display: flex; align-items: center; gap: 11px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 0 14px; height: 46px; transition: border-color .18s, box-shadow .18s; }
.field-input:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.field-input > i { color: var(--text-muted); font-size: 14px; width: 18px; text-align: center; }
.field-input input, .field-input select { flex: 1; border: none; outline: none; background: transparent; font-size: 14px; color: var(--text); font-family: inherit; min-width: 0; padding: 0; width: 100%; }
.field-hint { font-size: 11px; color: var(--text-muted); display: block; margin-top: 3px; }

.month-picker { display: flex; align-items: center; gap: 8px; }
.month-input { flex: 1; height: 46px; padding: 0 14px; border: 1px solid var(--border); border-radius: 12px; font-size: 14px; color: var(--text); font-family: inherit; background: var(--surface); outline: none; min-width: 0; box-sizing: border-box; width: 100%; }
.month-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.month-arrow { width: 42px; height: 46px; flex-shrink: 0; border: 1px solid var(--border); background: var(--surface); border-radius: 12px; cursor: pointer; color: var(--text-muted); font-size: 14px; }
.month-arrow:hover { border-color: var(--accent); color: var(--accent); background: var(--accent-soft); }
.month-today { height: 46px; padding: 0 15px; border: none; border-radius: 12px; cursor: pointer; font-weight: 600; background: linear-gradient(135deg, var(--accent), var(--accent-hover)); color: #fff; white-space: nowrap; display: inline-flex; align-items: center; gap: 8px; }

.pm-grid { display: grid; grid-template-columns: 1.15fr 1fr; gap: 20px; align-items: start; }
@media (max-width: 900px) { .pm-grid { grid-template-columns: 1fr; } }

.norm-grid { display: flex; flex-direction: column; gap: 14px; }
.norm-pair { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 560px) { .norm-pair { grid-template-columns: 1fr; } }
.weekly-divider { font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: #7d3c98; padding-top: 8px; border-top: 1px dashed var(--border); }

.daily-norms { display: flex; gap: 10px; flex-wrap: wrap; margin: 16px 0; }
.daily-chip { display: inline-flex; align-items: center; gap: 7px; background: var(--accent-soft); border: 1px solid #dfe5ff; border-radius: 10px; padding: 8px 12px; font-size: 12px; color: var(--text); }
.daily-chip i, .daily-chip strong { color: var(--accent); }
.daily-chip.purple { background: #f4ecf7; border-color: #d7bde2; }
.daily-chip.purple i, .daily-chip.purple strong { color: #7d3c98; }

.save-row { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.save-btn { display: inline-flex; align-items: center; gap: 9px; background: linear-gradient(135deg, var(--success), #0d9460); color: #fff; border: none; border-radius: 11px; padding: 12px 22px; font-size: 14px; font-weight: 700; cursor: pointer; font-family: inherit; box-shadow: 0 5px 15px rgba(15,169,104,.28); }
.save-btn:hover:not(:disabled) { filter: brightness(1.06); }
.save-btn:disabled { background: #b9c0cc; box-shadow: none; cursor: not-allowed; }
.save-ok { display: inline-flex; align-items: center; gap: 7px; color: var(--success); font-weight: 600; font-size: 14px; }

.progress-block { margin-bottom: 20px; }
.progress-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 14px; color: var(--text); }
.progress-head span { display: inline-flex; align-items: center; gap: 8px; }
.progress-head i { color: var(--accent); }
.progress-track { width: 100%; height: 14px; background: #e6eaf2; border-radius: 8px; overflow: hidden; }
.progress-fill { height: 100%; background: linear-gradient(90deg, var(--accent), #7b93ff); border-radius: 8px; transition: width .4s ease; }
.progress-fill.done { background: linear-gradient(90deg, #12b376, #34d399); }
.progress-meta { display: flex; justify-content: space-between; margin-top: 7px; font-size: 12px; color: var(--text-muted); }
.done-text { color: var(--success); font-weight: 700; display: inline-flex; align-items: center; gap: 5px; }

.fact-extra { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-top: 8px; padding-top: 16px; border-top: 1px solid var(--border); }
@media (max-width: 560px) { .fact-extra { grid-template-columns: 1fr; } }
.fact-item { display: flex; flex-direction: column; gap: 3px; background: #f8f9fc; border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; }
.fact-label { font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: var(--text-muted); font-weight: 700; }
.fact-value { font-size: 18px; font-weight: 700; color: var(--text); }
.fact-value.money { color: var(--success); }
.fact-sub { font-size: 11px; color: var(--text-muted); }

.abs-form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; align-items: end; }
.hol-form-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; align-items: end; }
@media (max-width: 780px) {
  .hol-form-grid { grid-template-columns: 1fr; }
  .hol-form-grid .field { grid-column: span 1 !important; }
}
.hol-year-bar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.hol-select { height: 38px; padding: 0 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; background: #fff; color: var(--text); font-family: inherit; }

.pm-scroll { width: 100%; overflow-x: auto; }
.pm-table { width: 100%; border-collapse: collapse; min-width: 500px; }
.pm-table th, .pm-table td { padding: 11px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; color: var(--text); white-space: nowrap; }
.pm-table th { background: #f6f8fc; color: var(--text-muted); font-weight: 700; font-size: 11px; text-transform: uppercase; }
.pm-badge { display: inline-block; padding: 3px 9px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.pm-badge.blue { background: #eef2ff; color: #3a59e8; }
.pm-badge.red { background: #fdecec; color: #d63031; }
.pm-badge.amber { background: #fff4e5; color: #c05621; }
.pm-badge.purple { background: #f4ecf7; color: #7d3c98; }
.pm-badge.gray { background: #f4f6fb; color: #64748b; }
.pm-del-btn { background: var(--danger, #e5484d); color: #fff; border: none; border-radius: 8px; padding: 6px 9px; cursor: pointer; font-size: 12px; }
.pm-del-btn:hover { background: #c93a3f; }
.pm-muted { color: var(--text-muted); }
.pm-empty { text-align: center; color: var(--text-muted); padding: 22px !important; }

.empty-state { display: flex; flex-direction: column; align-items: center; gap: 12px; text-align: center; background: var(--surface); border: 1px dashed var(--border); border-radius: var(--radius, 16px); padding: 44px 24px; color: var(--text-muted); font-size: 15px; }
.empty-state i { font-size: 26px; color: var(--accent); }
</style>