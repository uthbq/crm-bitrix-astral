<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { API } from '../api';
import { shortenProductName, shortenProductsList } from '../productFormat';

const props = defineProps<{ managerId: string | number }>();

const toLocalYmd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftLocalDays = (ymd: string, delta: number) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return toLocalYmd(new Date(y, m - 1, d + delta));
};
const todayYmd = () => toLocalYmd(new Date());
const yesterdayYmd = () => shiftLocalDays(todayYmd(), -1);
const currentYm = () => todayYmd().slice(0, 7);
const calendarWeekBounds = (ymd: string) => {
    const [y, m, d] = ymd.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = (dt.getUTCDay() + 6) % 7;
    const mon = new Date(dt.getTime() - dow * 86400000);
    const sun = new Date(mon.getTime() + 6 * 86400000);
    return { start: mon.toISOString().slice(0, 10), end: sun.toISOString().slice(0, 10) };
};
const monthBounds = (ym: string) => {
    const [y, m] = ym.split('-').map(Number);
    if (!y || !m) return { start: '', end: '' };
    const lastDay = new Date(y, m, 0).getDate();
    return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, '0')}` };
};

const stats = ref<any[]>([]);
const weekStats = ref<any[]>([]);
const monthStats = ref<any[]>([]);
const basesStats = ref<any[]>([]);
const weekBasesStats = ref<any[]>([]);
const monthBasesStats = ref<any[]>([]);
const sourcesList = ref<any[]>([]);
const baseCallsMap = ref<Record<number, { calls: number; conversations: number }>>({});
const rules = ref<any[]>([]);
const refusals = ref<any[]>([]);
const remainder = ref<any>({});
const workLists = ref<any>({ retries: [], returns: [], new_in_work: [] });
const plan = ref<any>({ working_days: 0, calls_norm: 0, leads_norm: 0 });
const calInfo = ref<any>(null);
const holidays = ref<any[]>([]);
const absences = ref<any[]>([]);
const managerInfo = ref<any>({ qualification: 'обычный', threshold: 45, qualification_missing: false });
const syncStatus = ref<any>(null);

const loading = ref(false);
const error = ref('');
const planTab = ref<'day' | 'week' | 'month'>('day');
const activeListTab = ref<'retries' | 'returns' | 'new_in_work'>('retries');
const filters = reactive({
    period: 'today',
    customDate: yesterdayYmd(),
    customMonth: currentYm(),
    source_id: ''
});
const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');
const showSettings = ref(false);

const showAbsenceForm = ref(false);
const savingAbs = ref(false);
const absToast = ref<{ text: string; type: 'ok' | 'err' } | null>(null);
let absToastTimer: any = null;
const absForm = reactive({ type: 'vacation', start_date: todayYmd(), end_date: todayYmd(), note: '' });

const showDrilldown = ref(false);
const drilldownLoading = ref(false);
const drilldownTitle = ref('');
const drilldownRows = ref<any[]>([]);
const showProducts = ref(false);
const productsLoading = ref(false);
const productDeal = ref<any>(null);
const productRows = ref<any[]>([]);
const showReason = ref(false);
const reasonLoading = ref(false);
const reasonName = ref('');
const reasonRows = ref<any[]>([]);

const vocab: Record<string, string> = {
    quality_leads: 'Кач. лиды', paid_deals: 'Оплаты', transfers: 'Передачи',
    unique_leads: 'Взято в работу', total_calls: 'Все наборы', valid_conversations: 'Разговоры'
};

const ABS_META: Record<string, { label: string; icon: string; cls: string }> = {
    vacation: { label: 'Отпуск', icon: 'fa-umbrella-beach', cls: 'blue' },
    sick:     { label: 'Больничный', icon: 'fa-notes-medical', cls: 'red' },
    day_off:  { label: 'Отгул / выходной', icon: 'fa-mug-hot', cls: 'amber' },
    other:    { label: 'Отсутствие', icon: 'fa-calendar-xmark', cls: 'gray' }
};

const showAbsToast = (text: string, type: 'ok' | 'err' = 'ok') => {
    absToast.value = { text, type };
    clearTimeout(absToastTimer);
    absToastTimer = setTimeout(() => { absToast.value = null; }, 4000);
};

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const numOrNull = (v: any): number | null => (v === null || v === undefined ? null : Number(v));
const translateFilter = (v: string) =>
    ({ main: 'Основной', cross: 'Кросс', primary: 'Первичный', return: 'Возврат' } as any)[v] || 'Любой';
const parseExcluded = (s: string) => { try { return JSON.parse(s).join(', '); } catch { return 'IMPORT'; } };
const formatShortList = (raw: any) => { const arr = shortenProductsList(raw); return arr.length ? arr.join(', ') : '—'; };
const formatYmdRu = (ymd: string) => { if (!ymd) return ''; const [y, m, d] = ymd.split('-'); return `${d}.${m}.${y}`; };
const formatDate = (s: string) => !s ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' }).format(new Date(s));
const formatDateTime = (s: string) => {
    if (!s) return '—';
    const d = new Date(s);
    return isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d);
};
const formatTs = (ts: string | null) => {
    if (!ts) return 'ещё не выполнялась';
    const d = new Date(String(ts).replace(' ', 'T') + 'Z');
    return isNaN(d.getTime()) ? String(ts) : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d);
};
const baseLabel = (v: any) => {
    if (!v) return 'Без базы';
    try { const p = JSON.parse(v); return Array.isArray(p) ? p.join(', ') : String(v); } catch { return String(v); }
};
const dealsSyncTs = computed(() => syncStatus.value?.items?.find((i: any) => i.entity === 'deals')?.last_success_ts || null);

const savePortal = () => {
    portalUrl.value = portalUrl.value.trim().replace(/\/+$/, '');
    localStorage.setItem('b24_portal_url', portalUrl.value);
    showSettings.value = false;
};
const b24Link = (type: string, id: any): string => {
    const base = portalUrl.value.trim().replace(/\/+$/, '');
    return base ? `${base}/crm/${type === 'deal' ? 'deal' : 'lead'}/details/${id}/` : '';
};

const getDatesForPeriod = (period: string) => {
    const today = todayYmd();
    if (period === 'today') return { start: today, end: today };
    if (period === 'yesterday') { const y = shiftLocalDays(today, -1); return { start: y, end: y }; }
    if (period === 'day') { const d = filters.customDate || today; return { start: d, end: d }; }
    if (period === 'week') return { start: shiftLocalDays(today, -6), end: today };
    if (period === 'month') return { start: shiftLocalDays(today, -29), end: today };
    if (period === 'exact_month') return monthBounds(filters.customMonth || currentYm());
    return { start: today, end: today };
};

const isSingleDay = computed(() => ['today', 'yesterday', 'day'].includes(filters.period));
const refDayYmd = computed(() => isSingleDay.value ? getDatesForPeriod(filters.period).start : todayYmd());
const activePeriodLabel = computed(() => {
    const { start, end } = getDatesForPeriod(filters.period);
    return start === end ? formatYmdRu(start) : `${formatYmdRu(start)} — ${formatYmdRu(end)}`;
});

const holidayByDate = computed(() => {
    const map: Record<string, string> = {};
    for (const h of holidays.value) if (h?.date) map[String(h.date)] = String(h.name || 'Праздничный день');
    return map;
});

const getDayOffInfo = (ymd: string) => {
    if (!ymd || !/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return { isOff: false, kind: 'work', label: 'Рабочий день', detail: '', icon: 'fa-briefcase', cls: '' };
    const abs = absences.value.find(a => ymd >= a.start_date && ymd <= a.end_date);
    if (abs) {
        const meta = ABS_META[abs.type] || ABS_META.other;
        const range = abs.start_date === abs.end_date ? formatYmdRu(abs.start_date) : `${formatYmdRu(abs.start_date)} — ${formatYmdRu(abs.end_date)}`;
        return { isOff: true, kind: abs.type, label: meta.label, detail: abs.note ? `${range} · ${abs.note}` : range, icon: meta.icon, cls: meta.cls };
    }
    if (holidayByDate.value[ymd]) return { isOff: true, kind: 'holiday', label: 'Праздничный день', detail: holidayByDate.value[ymd], icon: 'fa-champagne-glasses', cls: 'purple' };
    const [y, m, d] = ymd.split('-').map(Number);
    const dow = new Date(y, m - 1, d).getDay();
    if (dow === 0 || dow === 6) return { isOff: true, kind: 'weekend', label: 'Выходной день', detail: dow === 0 ? 'Воскресенье' : 'Суббота', icon: 'fa-mug-hot', cls: 'gray' };
    return { isOff: false, kind: 'work', label: 'Рабочий день', detail: '', icon: 'fa-briefcase', cls: '' };
};

const selectedDayOff = computed(() => getDayOffInfo(refDayYmd.value));
const countWorkingDaysInRange = (start: string, end: string) => {
    let cur = start, cnt = 0;
    for (let i = 0; i < 40 && cur <= end; i++) {
        if (!getDayOffInfo(cur).isOff) cnt++;
        cur = shiftLocalDays(cur, 1);
    }
    return cnt;
};

const currentMonthHolidays = computed(() => {
    const ym = refDayYmd.value.slice(0, 7);
    return holidays.value.filter(h => String(h.date || '').startsWith(ym));
});

const sumRows = (rows: any[], bRows: any[]) => ({
    calls: rows.reduce((s, d) => s + (d.total_outbound || 0), 0),
    conversations: rows.reduce((s, d) => s + (d.valid_conversations || 0), 0),
    unique: rows.reduce((s, d) => s + (d.unique_leads || 0), 0),
    leads: rows.reduce((s, d) => s + (d.quality_leads || 0), 0),
    transfers: rows.reduce((s, d) => s + (d.transfers || 0), 0),
    deals: rows.reduce((s, d) => s + (d.paid_deals || 0), 0),
    crossDeals: bRows.reduce((s, b) => s + (b.cross_deals || 0), 0),
    revenue: rows.reduce((s, d) => s + (d.amount_sum || 0), 0)
});

const aggregatedStats = computed(() => sumRows(stats.value, basesStats.value));
const activeBases = computed(() =>
    basesStats.value.filter(b =>
        (b.total_leads || 0) > 0 || (b.quality_leads || 0) > 0 || (b.paid_deals || 0) > 0 || (b.amount_sum || 0) > 0
    )
);
const connectionRate = computed(() => pct(aggregatedStats.value.conversations, aggregatedStats.value.calls));
const qualityRate = computed(() => pct(aggregatedStats.value.leads, aggregatedStats.value.unique));

const isLeading = computed(() => managerInfo.value.qualification === 'ведущий' && !managerInfo.value.qualification_missing);
const effectiveWorkingDays = computed(() => plan.value.working_days > 0 ? plan.value.working_days : (calInfo.value?.workingDays || 21));
const baseDailyCallsNorm = computed(() =>
    plan.value.calls_norm > 0 && effectiveWorkingDays.value > 0
        ? Math.round(plan.value.calls_norm / effectiveWorkingDays.value)
        : (isLeading.value ? 30 : 50)
);
const baseDailyLeadsNorm = computed(() =>
    plan.value.leads_norm > 0 && effectiveWorkingDays.value > 0
        ? Math.round(plan.value.leads_norm / effectiveWorkingDays.value)
        : 2
);

const unifiedPlan = computed(() => {
    const wk = calendarWeekBounds(refDayYmd.value);
    const ym = refDayYmd.value.slice(0, 7);
    const dayFact = isSingleDay.value
        ? aggregatedStats.value
        : sumRows(stats.value.filter(d => d.date === refDayYmd.value), []);
    const weekFact = sumRows(weekStats.value, weekBasesStats.value);
    const monthFact = sumRows(monthStats.value, monthBasesStats.value);

    const dayOff = selectedDayOff.value.isOff;
    const wkWorkDays = countWorkingDaysInRange(wk.start, wk.end);
    const mWorkDays = effectiveWorkingDays.value;

    const buildScope = (
        label: string, subtitle: string, workDays: number, isOff: boolean,
        callsPlan: number, leadsPlan: number, crossGoal: number,
        fact: ReturnType<typeof sumRows>
    ) => ({
        label, subtitle, workDays, isOff,
        callsPlan, leadsPlan, crossGoal,
        fact,
        callsPct: callsPlan > 0 ? Math.round((fact.conversations / callsPlan) * 100) : 0,
        leadsPct: leadsPlan > 0 ? Math.round((fact.leads / leadsPlan) * 100) : 0,
        crossPct: crossGoal > 0 ? Math.round((fact.crossDeals / crossGoal) * 100) : 0,
        connRate: pct(fact.conversations, fact.calls),
        cleanConv: pct(fact.leads, fact.unique),
        talkToLead: pct(fact.leads, fact.conversations),
        leadToPaid: pct(fact.deals, fact.leads)
    });

    return {
        day: buildScope(
            `День (${formatYmdRu(refDayYmd.value)})`,
            dayOff ? selectedDayOff.value.label : 'Обязательный план: 2 лида + 1 бонусный кросс',
            dayOff ? 0 : 1, dayOff,
            dayOff ? 0 : baseDailyCallsNorm.value,
            dayOff ? 0 : baseDailyLeadsNorm.value,
            dayOff ? 0 : 1,
            dayFact
        ),
        week: buildScope(
            `Неделя (${formatYmdRu(wk.start)} — ${formatYmdRu(wk.end)})`,
            `Рабочих дней на неделе: ${wkWorkDays} (с учётом праздников и отпусков)`,
            wkWorkDays, wkWorkDays === 0,
            baseDailyCallsNorm.value * wkWorkDays,
            baseDailyLeadsNorm.value * wkWorkDays,
            wkWorkDays,
            weekFact
        ),
        month: buildScope(
            `Месяц (${ym})`,
            `Рабочих дней в месяце: ${mWorkDays}`,
            mWorkDays, mWorkDays === 0,
            plan.value.calls_norm > 0 ? plan.value.calls_norm : baseDailyCallsNorm.value * mWorkDays,
            plan.value.leads_norm > 0 ? plan.value.leads_norm : baseDailyLeadsNorm.value * mWorkDays,
            mWorkDays,
            monthFact
        )
    };
});

const activePlanCard = computed(() => unifiedPlan.value[planTab.value]);

const currentWorkList = computed(() => workLists.value[activeListTab.value] || []);
const totalRefusals = computed(() => refusals.value.reduce((s, r) => s + r.count, 0));
const refusalShare = (c: number) => pct(c, totalRefusals.value);
const rowsTotal = computed(() => productRows.value.reduce((s, r) => s + (r.sum || 0), 0));
const amountDiff = computed(() => productDeal.value ? Math.round(((productDeal.value.amount || 0) - rowsTotal.value) * 100) / 100 : 0);

const weakSpots = computed(() => {
    if (selectedDayOff.value.isOff) return [];
    const out: string[] = [];
    const s = aggregatedStats.value;
    if (s.calls > 10 && connectionRate.value < 30) out.push(`Низкий % дозвона (${connectionRate.value}% при ${s.calls} наборах).`);
    if (s.conversations > 5 && qualityRate.value < 10) out.push(`Мало качественных лидов при ${s.conversations} разговорах — стоит отработать скрипт.`);
    if (s.leads >= 3 && s.transfers === 0) out.push(`Есть ${s.leads} качественных лидов, но нет передач в ОП.`);
    if ((remainder.value.no_answer_count || 0) > 0) out.push(`Недозвонов на повторную попытку: ${remainder.value.no_answer_count}.`);
    return out;
});

const metricValue = (rule: any, key: string, isNumerator: boolean): number | null => {
    if (key === 'total_calls') return baseCallsMap.value[rule.base_id]?.calls ?? null;
    if (key === 'valid_conversations') return baseCallsMap.value[rule.base_id]?.conversations ?? null;
    const b = basesStats.value.find(x => x.base_id === rule.base_id);
    if (!b) return null;
    if (key === 'unique_leads') {
        const total = numOrNull(b.total_leads);
        return total === null ? null : Math.max(0, total - (numOrNull(b.import_leads) || 0));
    }
    if (key === 'quality_leads') return numOrNull(b.quality_leads);
    if (key === 'transfers') return numOrNull(b.transfers);
    if (key === 'paid_deals') {
        const paid = numOrNull(b.paid_deals), cross = numOrNull(b.cross_deals);
        if (isNumerator && rule.product_type === 'cross') return cross;
        if (isNumerator && rule.product_type === 'main') return paid === null || cross === null ? null : Math.max(0, paid - cross);
        return paid;
    }
    return null;
};

const conversionCards = computed(() => rules.value.map(rule => {
    const b = basesStats.value.find(x => x.base_id === rule.base_id);
    const notes: string[] = [];
    let num = metricValue(rule, rule.numerator, true);
    let den = metricValue(rule, rule.denominator, false);
    if (rule.cycle_type === 'return') { num = null; den = null; notes.push('История возвратов ещё настраивается.'); }
    if (rule.product_type !== 'all' && rule.numerator !== 'paid_deals') { num = null; notes.push('Разрез «основной / кросс» применим к оплатам.'); }
    if (rule.product_type !== 'all' && (numOrNull(b?.unknown_amount) || 0) > 0) notes.push(`Не загружены товары у сделок на ${money(b.unknown_amount)} ₽.`);
    const value = (num !== null && den !== null && den > 0) ? Math.round((num / den) * 100) : null;
    return { rule, num, den, value, notes };
}));

const canDrill = (m: string) => ['quality_leads', 'transfers', 'paid_deals'].includes(m);
const numeratorMetric = (rule: any) => rule.numerator === 'paid_deals' && rule.product_type === 'cross' ? 'cross_deals' : rule.numerator;

const buildQuery = (extra: Record<string, any> = {}, customRange?: { start: string; end: string }) => {
    const { start, end } = customRange || getDatesForPeriod(filters.period);
    const p = new URLSearchParams({ manager_id: String(props.managerId), startDate: start, endDate: end });
    if (filters.source_id) p.append('source_id', filters.source_id);
    for (const [k, v] of Object.entries(extra)) if (v !== null && v !== undefined && v !== '') p.append(k, String(v));
    return p.toString();
};

const loadBaseCalls = async () => {
    const need = rules.value.filter(r => ['total_calls', 'valid_conversations'].includes(r.denominator));
    const ids = [...new Set(need.map(r => r.base_id))];
    await Promise.all(ids.map(async (id) => {
        try {
            const res = await fetch(`${API}/dashboard?${buildQuery({ base_id: id })}`);
            if (res.ok) {
                const rows = await res.json();
                baseCallsMap.value[id] = {
                    calls: rows.reduce((s: number, d: any) => s + (d.total_outbound || 0), 0),
                    conversations: rows.reduce((s: number, d: any) => s + (d.valid_conversations || 0), 0)
                };
            }
        } catch {}
    }));
};

const loadSources = async () => {
    try { const res = await fetch(`${API}/sources`); if (res.ok) sourcesList.value = await res.json(); } catch {}
};

const loadCalendarOnly = async () => {
    const ym = refDayYmd.value.slice(0, 7);
    const [rCal, rHol, rAbs] = await Promise.all([
        fetch(`${API}/calendar/working-days?manager_id=${props.managerId}&month=${ym}`),
        fetch(`${API}/holidays`),
        fetch(`${API}/absences?manager_id=${props.managerId}`)
    ]);
    if (rCal.ok) calInfo.value = await rCal.json();
    if (rHol.ok) holidays.value = await rHol.json();
    if (rAbs.ok) absences.value = await rAbs.json();
};

const onAbsStartChange = () => { if (absForm.end_date < absForm.start_date) absForm.end_date = absForm.start_date; };

const addMyAbsence = async () => {
    if (!absForm.start_date || !absForm.end_date) return showAbsToast('Укажите даты', 'err');
    if (absForm.end_date < absForm.start_date) return showAbsToast('Дата окончания раньше даты начала', 'err');
    savingAbs.value = true;
    try {
        const res = await fetch(`${API}/absences`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ manager_id: Number(props.managerId), ...absForm })
        });
        const data = await res.json();
        if (res.ok) {
            absForm.note = ''; showAbsenceForm.value = false;
            await loadCalendarOnly();
            showAbsToast('Отмечено — нерабочие дни вычтены из плана');
        } else showAbsToast(data.error || 'Не удалось сохранить', 'err');
    } catch { showAbsToast('Нет связи с сервером', 'err'); } finally { savingAbs.value = false; }
};

const deleteMyAbsence = async (id: number) => {
    if (!confirm('Удалить запись об отсутствии?')) return;
    try {
        const res = await fetch(`${API}/absences/${id}`, { method: 'DELETE' });
        if (res.ok) { await loadCalendarOnly(); showAbsToast('Запись удалена'); }
    } catch { showAbsToast('Нет связи с сервером', 'err'); }
};

const loadAll = async () => {
    if (!props.managerId) {
        error.value = 'Профиль не сопоставлен сотруднику Битрикс24 — личные метрики недоступны.';
        return;
    }
    loading.value = true; error.value = ''; baseCallsMap.value = {};
    const ym = refDayYmd.value.slice(0, 7);
    const wk = calendarWeekBounds(refDayYmd.value);
    const mb = monthBounds(ym);
    const q = buildQuery();
    const qWk = buildQuery({}, wk);
    const qMo = buildQuery({}, mb);
    const mid = props.managerId;

    try {
        const [rStats, rWk, rMo, rPlan, rCal, rHol, rAbs, rInfo, rRem, rWork, rRules, rBases, rWkBases, rMoBases, rRef, rSync] = await Promise.all([
            fetch(`${API}/dashboard?${q}`),
            fetch(`${API}/dashboard?${qWk}`),
            fetch(`${API}/dashboard?${qMo}`),
            fetch(`${API}/plans?manager_id=${mid}&month=${ym}`),
            fetch(`${API}/calendar/working-days?manager_id=${mid}&month=${ym}`),
            fetch(`${API}/holidays`),
            fetch(`${API}/absences?manager_id=${mid}`),
            fetch(`${API}/users/${mid}/info`),
            fetch(`${API}/manager/${mid}/remainder`),
            fetch(`${API}/manager/${mid}/work-list`),
            fetch(`${API}/conversions`),
            fetch(`${API}/analytics/bases?${q}`),
            fetch(`${API}/analytics/bases?${qWk}`),
            fetch(`${API}/analytics/bases?${qMo}`),
            fetch(`${API}/analytics/refusals?${q}`),
            fetch(`${API}/sync-status`)
        ]);
        if (rStats.ok) stats.value = await rStats.json();
        if (rWk.ok) weekStats.value = await rWk.json();
        if (rMo.ok) monthStats.value = await rMo.json();
        if (rPlan.ok) plan.value = await rPlan.json();
        if (rCal.ok) calInfo.value = await rCal.json();
        if (rHol.ok) holidays.value = await rHol.json();
        if (rAbs.ok) absences.value = await rAbs.json();
        if (rInfo.ok) {
            const info = await rInfo.json();
            managerInfo.value = {
                qualification: info.qualification || 'обычный',
                threshold: info.threshold || (info.qualification === 'ведущий' ? 59 : 45),
                qualification_missing: !!info.qualification_missing
            };
        }
        if (rRem.ok) remainder.value = await rRem.json();
        if (rWork.ok) workLists.value = await rWork.json();
        if (rRules.ok) rules.value = await rRules.json();
        if (rBases.ok) basesStats.value = await rBases.json();
        if (rWkBases.ok) weekBasesStats.value = await rWkBases.json();
        if (rMoBases.ok) monthBasesStats.value = await rMoBases.json();
        if (rRef.ok) refusals.value = await rRef.json();
        if (rSync.ok) syncStatus.value = await rSync.json();
        await loadBaseCalls();
    } catch { error.value = 'Не удалось подключиться к серверу'; } finally { loading.value = false; }
};

const openDrilldown = async (metric: string, title: string, baseId: any = null) => {
    drilldownTitle.value = title; drilldownRows.value = []; showDrilldown.value = true; drilldownLoading.value = true;
    try {
        const res = await fetch(`${API}/analytics/drilldown?${buildQuery({ metric, base_id: baseId })}`);
        if (res.ok) drilldownRows.value = await res.json();
    } catch (e) { console.error(e); } finally { drilldownLoading.value = false; }
};

const openProducts = async (dealId: any) => {
    showProducts.value = true; productsLoading.value = true; productDeal.value = null; productRows.value = [];
    try {
        const res = await fetch(`${API}/deals/${dealId}/products`);
        if (res.ok) { const data = await res.json(); productDeal.value = data.deal; productRows.value = data.rows || []; }
    } catch (e) { console.error(e); } finally { productsLoading.value = false; }
};

const openReason = async (reason: any) => {
    reasonName.value = reason.reason_name; reasonRows.value = []; showReason.value = true; reasonLoading.value = true;
    try {
        const res = await fetch(`${API}/analytics/refusals/${reason.id}/details?${buildQuery()}`);
        if (res.ok) reasonRows.value = await res.json();
    } catch (e) { console.error(e); } finally { reasonLoading.value = false; }
};

const csvCell = (v: any): string => { const s = v == null ? '' : String(v); return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const download = (csv: string, filename: string) => {
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.href = url; link.download = filename;
    document.body.appendChild(link); link.click(); document.body.removeChild(link); URL.revokeObjectURL(url);
};

const exportDrilldown = () => {
    let csv = 'ID;Тип;Ссылка;Дата;База;Источник;Продукт;Товары;Кросс;ОКВЭД;Компания;ИНН;Стадия;Сумма\n';
    drilldownRows.value.forEach(i => {
        csv += [i.b24_id, i.type === 'deal' ? 'Сделка' : 'Лид', b24Link(i.type, i.b24_id), formatDateTime(i.created_at),
            i.base_name, i.source_name || '', i.product_name || '', formatShortList(i.products_list),
            i.is_cross_sale ? 'да' : 'нет', i.okved, i.company_title, i.inn, i.stage, i.amount || 0].map(csvCell).join(';') + '\n';
    });
    download(csv, `Мои_карточки_${activePeriodLabel.value}.csv`);
};

const exportReport = () => {
    const s = aggregatedStats.value;
    let csv = `Мой отчёт\nПериод;${activePeriodLabel.value}\nКвалификация;${managerInfo.value.qualification}\n\n`;
    csv += 'ИТОГО\nНаборы;Разговоры;% дозвона;Взято уник.;Кач. лиды;Кросс (бонус);Передано;Оплаты;Сумма\n';
    csv += [s.calls, s.conversations, connectionRate.value, s.unique, s.leads, s.crossDeals, s.transfers, s.deals, s.revenue].map(csvCell).join(';') + '\n';
    download(csv, `Мой_отчёт_${activePeriodLabel.value}.csv`);
};

watch(() => filters.period, (p) => {
    if (['today', 'yesterday', 'day'].includes(p)) planTab.value = 'day';
    else if (p === 'week') planTab.value = 'week';
    else planTab.value = 'month';
});

onMounted(() => { loadSources(); loadAll(); });
watch(() => props.managerId, loadAll);
</script>

<template>
    <div class="md">
        <div class="md-header">
            <div>
                <h2><i class="fas fa-gauge-high"></i> Мой день</h2>
                <p>Единая карточка плана/факта и конверсий (день · неделя · месяц), 2 обязательных лида + 1 бонусный кросс, базы и рабочие списки</p>
            </div>
            <div class="md-actions">
                <select v-model="filters.period" @change="loadAll" class="md-select">
                    <option value="today">Сегодня</option>
                    <option value="yesterday">Вчера</option>
                    <option value="day">Конкретный день</option>
                    <option value="week">Последние 7 дней</option>
                    <option value="month">Последние 30 дней</option>
                    <option value="exact_month">Выбрать месяц</option>
                </select>
                <input v-if="filters.period === 'day'" type="date" v-model="filters.customDate" @change="loadAll" class="md-select picker-highlight" />
                <input v-if="filters.period === 'exact_month'" type="month" v-model="filters.customMonth" @change="loadAll" class="md-select picker-highlight" />
                <select v-model="filters.source_id" @change="loadAll" class="md-select">
                    <option value="">Все источники</option>
                    <option value="TM">★ Все источники ТМ</option>
                    <option v-for="s in sourcesList" :key="s.id" :value="s.id">{{ s.is_tm ? '★ ' : '' }}{{ s.name }}</option>
                </select>
                <button @click="loadAll" class="md-icon-btn" title="Обновить"><i class="fas fa-rotate"></i></button>
                <button @click="showSettings = !showSettings" class="md-icon-btn" title="Адрес портала Б24"><i class="fas fa-gear"></i></button>
                <button @click="exportReport" class="md-export" :disabled="loading"><i class="fas fa-file-export"></i> Экспорт</button>
            </div>
        </div>

        <div v-if="showSettings" class="md-settings">
            <label class="md-label">Адрес портала Битрикс24 для ссылок на карточки</label>
            <div class="md-settings-row">
                <input v-model="portalUrl" placeholder="https://yourcompany.bitrix24.ru" class="md-input" />
                <button @click="savePortal" class="md-save-sm">Сохранить</button>
            </div>
        </div>

        <div class="md-status">
            <span class="md-chip period-chip"><i class="fas fa-calendar-day"></i> Период: <strong>{{ activePeriodLabel }}</strong></span>
            <span v-if="selectedDayOff.isOff" :class="['md-chip', 'dayoff-chip', selectedDayOff.cls]">
                <i :class="['fas', selectedDayOff.icon]"></i> <strong>{{ selectedDayOff.label }}</strong>
                <template v-if="selectedDayOff.detail"> · {{ selectedDayOff.detail }}</template>
            </span>
            <span v-else-if="calInfo" class="md-chip">
                <i class="fas fa-calendar-check"></i> Раб. дней в месяце: <strong>{{ calInfo.workingDays }}</strong>
                <template v-if="calInfo.absences > 0"> · отсутствий: −{{ calInfo.absences }}</template>
            </span>
            <span class="md-chip" :class="{ warn: managerInfo.qualification_missing }">
                <i class="fas fa-medal"></i> {{ managerInfo.qualification }} · порог {{ managerInfo.threshold }} сек
            </span>
            <span v-if="syncStatus" class="md-chip">
                <i class="fas fa-arrows-rotate"></i> Синхронизация: {{ formatTs(dealsSyncTs) }}
            </span>
        </div>

        <div v-if="loading" class="md-empty">Загрузка данных…</div>
        <div v-else-if="error" class="md-error">{{ error }}</div>

        <div v-else class="md-content">
            <div class="md-card md-unified-card">
                <div class="uni-head">
                    <div>
                        <h3 style="margin: 0;"><i class="fas fa-bullseye"></i> План / Факт и конверсии — {{ activePlanCard.label }}</h3>
                        <span class="md-hint">{{ activePlanCard.subtitle }}</span>
                    </div>
                    <div class="uni-seg">
                        <button @click="planTab = 'day'" :class="{ active: planTab === 'day' }">День</button>
                        <button @click="planTab = 'week'" :class="{ active: planTab === 'week' }">Неделя</button>
                        <button @click="planTab = 'month'" :class="{ active: planTab === 'month' }">Месяц</button>
                    </div>
                </div>

                <div v-if="activePlanCard.isOff" class="dayoff-banner">
                    <div :class="['dayoff-icon', selectedDayOff.cls || 'blue']"><i :class="['fas', selectedDayOff.icon || 'fa-mug-hot']"></i></div>
                    <div>
                        <div class="dayoff-title">{{ activePlanCard.subtitle }}</div>
                        <div class="dayoff-sub">Норма на этот день <strong>0</strong> — отсутствие звонков не считается отставанием.</div>
                    </div>
                </div>

                <div v-else class="uni-grid">
                    <div class="uni-col">
                        <div class="uni-plan-box">
                            <div class="plan-head">
                                <span><i class="fas fa-gem"></i> Обязательный план: Кач. лиды</span>
                                <strong>{{ activePlanCard.fact.leads }} / {{ activePlanCard.leadsPlan }}</strong>
                            </div>
                            <div class="md-track"><div class="md-fill" :class="{ done: activePlanCard.leadsPct >= 100 }" :style="{ width: Math.min(activePlanCard.leadsPct, 100) + '%' }"></div></div>
                            <div class="plan-foot">
                                <span>Выполнено: <strong>{{ activePlanCard.leadsPct }}%</strong> (2 лида × {{ activePlanCard.workDays }} р.д.)</span>
                                <span :class="activePlanCard.fact.leads >= activePlanCard.leadsPlan ? 'dev-plus' : 'dev-neutral'">
                                    {{ activePlanCard.fact.leads >= activePlanCard.leadsPlan ? '+' + (activePlanCard.fact.leads - activePlanCard.leadsPlan) : 'осталось ' + (activePlanCard.leadsPlan - activePlanCard.fact.leads) }}
                                </span>
                            </div>
                        </div>

                        <div class="uni-plan-box bonus">
                            <div class="plan-head">
                                <span><i class="fas fa-star" style="color: #d97706;"></i> Бонусный кросс (+1/день · вне общего плана)</span>
                                <strong>{{ activePlanCard.fact.crossDeals }} / {{ activePlanCard.crossGoal }}</strong>
                            </div>
                            <div class="md-track"><div class="md-fill bonus" :style="{ width: Math.min(activePlanCard.crossPct, 100) + '%' }"></div></div>
                            <div class="plan-foot">
                                <span>Не влияет на обязательный план — даёт преимущество</span>
                                <strong style="color: #c05621;">{{ activePlanCard.crossPct }}%</strong>
                            </div>
                        </div>

                        <div class="uni-plan-box">
                            <div class="plan-head">
                                <span><i class="fas fa-phone-volume"></i> Разговоры (≥ {{ managerInfo.threshold }} сек)</span>
                                <strong>{{ activePlanCard.fact.conversations }} / {{ activePlanCard.callsPlan }}</strong>
                            </div>
                            <div class="md-track"><div class="md-fill" :class="{ done: activePlanCard.callsPct >= 100 }" :style="{ width: Math.min(activePlanCard.callsPct, 100) + '%' }"></div></div>
                            <div class="plan-foot">
                                <span>Наборов всего: <strong>{{ activePlanCard.fact.calls }}</strong> · выполнено <strong>{{ activePlanCard.callsPct }}%</strong></span>
                                <span :class="activePlanCard.fact.conversations >= activePlanCard.callsPlan ? 'dev-plus' : 'dev-neutral'">
                                    {{ activePlanCard.fact.conversations >= activePlanCard.callsPlan ? '+' + (activePlanCard.fact.conversations - activePlanCard.callsPlan) : 'осталось ' + (activePlanCard.callsPlan - activePlanCard.fact.conversations) }}
                                </span>
                            </div>
                        </div>
                    </div>

                    <div class="uni-col uni-conv-panel">
                        <div class="uni-mini-kpis">
                            <div class="ukpi"><span>Взято уник.</span><strong>{{ activePlanCard.fact.unique }}</strong></div>
                            <div class="ukpi"><span>Передано</span><strong class="purple">{{ activePlanCard.fact.transfers }}</strong></div>
                            <div class="ukpi">
                                <span>Оплаты (шт)</span>
                                <strong class="green md-link" @click="openDrilldown('paid_deals', 'Мои сделки с оплатой')">{{ activePlanCard.fact.deals }}</strong>
                            </div>
                            <div class="ukpi"><span>Выручка</span><strong class="green">{{ money(activePlanCard.fact.revenue) }} ₽</strong></div>
                        </div>
                        <div class="uni-convs">
                            <div class="uconv">
                                <span class="uconv-l">% дозвона (разг. / наборы)</span>
                                <strong class="teal">{{ activePlanCard.connRate }}%</strong>
                            </div>
                            <div class="uconv">
                                <span class="uconv-l">Чистая конверсия (кач. / уник. компании)</span>
                                <strong class="blue">{{ activePlanCard.cleanConv }}%</strong>
                            </div>
                            <div class="uconv">
                                <span class="uconv-l">Передано / Разговоры</span>
                                <strong class="purple">{{ activePlanCard.talkToLead }}%</strong>
                            </div>
                            <div class="uconv">
                                <span class="uconv-l">Кач. лид → Оплата</span>
                                <strong class="green">{{ activePlanCard.leadToPaid }}%</strong>
                            </div>
                        </div>
                    </div>
                </div>
            </div>

            <div class="md-card md-abs-card">
                <div class="abs-head">
                    <div>
                        <h3 style="margin: 0;"><i class="fas fa-calendar-minus"></i> Мои отпуска, больничные и выходные</h3>
                        <span class="md-hint">Отмеченные дни автоматически исключаются из дневного, недельного и месячного планов</span>
                    </div>
                    <div class="abs-head-actions">
                        <span v-if="absToast" :class="['abs-toast', absToast.type]">{{ absToast.text }}</span>
                        <button @click="showAbsenceForm = !showAbsenceForm" :class="showAbsenceForm ? 'abs-btn-cancel' : 'abs-btn-add'">
                            <i :class="showAbsenceForm ? 'fas fa-xmark' : 'fas fa-plus'"></i>
                            {{ showAbsenceForm ? 'Скрыть форму' : 'Отметить отпуск / больничный' }}
                        </button>
                    </div>
                </div>

                <div v-if="showAbsenceForm" class="abs-form">
                    <div class="abs-fg">
                        <label>Тип</label>
                        <select v-model="absForm.type" class="md-select">
                            <option value="vacation">Отпуск</option>
                            <option value="sick">Больничный</option>
                            <option value="day_off">Отгул / выходной</option>
                            <option value="other">Другое</option>
                        </select>
                    </div>
                    <div class="abs-fg"><label>Дата с</label><input type="date" v-model="absForm.start_date" @change="onAbsStartChange" class="md-select" /></div>
                    <div class="abs-fg"><label>Дата по</label><input type="date" v-model="absForm.end_date" :min="absForm.start_date" class="md-select" /></div>
                    <div class="abs-fg" style="flex: 1.4;"><label>Комментарий</label><input v-model="absForm.note" placeholder="Необязательно" class="md-select" @keyup.enter="addMyAbsence" /></div>
                    <button @click="addMyAbsence" class="md-export" :disabled="savingAbs" style="height: 39px;"><i class="fas fa-check"></i> Сохранить</button>
                </div>

                <div v-if="absences.length === 0 && currentMonthHolidays.length === 0" class="md-muted" style="font-size: 13px;">
                    Отпусков, больничных и праздников за текущий месяц не отмечено.
                </div>
                <div v-if="absences.length > 0" class="abs-chips">
                    <div v-for="a in absences.slice(0, 8)" :key="a.id" :class="['abs-pill', ABS_META[a.type]?.cls || 'gray']">
                        <i :class="['fas', ABS_META[a.type]?.icon || 'fa-calendar']"></i>
                        <strong>{{ ABS_META[a.type]?.label || a.type }}:</strong>
                        <span>{{ formatYmdRu(a.start_date) }}<template v-if="a.end_date !== a.start_date"> — {{ formatYmdRu(a.end_date) }}</template></span>
                        <button @click="deleteMyAbsence(a.id)" class="abs-del" title="Удалить"><i class="fas fa-xmark"></i></button>
                    </div>
                </div>
                <div v-if="currentMonthHolidays.length > 0" class="abs-chips" style="margin-top: 8px;">
                    <div v-for="h in currentMonthHolidays" :key="h.date" class="abs-pill purple">
                        <i class="fas fa-champagne-glasses"></i> <strong>{{ formatYmdRu(h.date) }}:</strong> <span>{{ h.name }}</span>
                    </div>
                </div>
            </div>

            <div class="md-card" v-if="activeBases.length > 0">
                <h3><i class="fas fa-folder-tree"></i> Мои базы за период ({{ activePeriodLabel }})</h3>
                <div class="md-scroll md-scroll-360">
                    <table class="md-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">База</th><th>Осн. продукт</th><th>Взято уник.</th>
                                <th>Кач. лиды</th><th>Передано</th><th>Оплаты</th><th>Кросс</th>
                                <th style="text-align: right;">Выручка</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-for="b in activeBases" :key="b.base_id">
                                <td class="sticky-col"><strong>{{ b.base_name }}</strong></td>
                                <td class="md-muted" :title="b.main_product_name">{{ shortenProductName(b.main_product_name) }}</td>
                                <td>{{ Math.max(0, (b.total_leads || 0) - (b.import_leads || 0)) }}</td>
                                <td class="blue" style="font-weight: bold;">
                                    <span class="md-link" @click="openDrilldown('quality_leads', `Кач. лиды: ${b.base_name}`, b.base_id)">{{ b.quality_leads }}</span>
                                </td>
                                <td class="purple" style="font-weight: bold;">{{ b.transfers }}</td>
                                <td class="green" style="font-weight: bold;">
                                    <span class="md-link" @click="openDrilldown('paid_deals', `Сделки: ${b.base_name}`, b.base_id)">{{ b.paid_deals }}</span>
                                </td>
                                <td class="orange" style="font-weight: bold;">{{ b.cross_deals || 0 }}</td>
                                <td style="text-align: right; font-weight: bold;" class="green">{{ money(b.amount_sum) }} ₽</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="md-card" v-if="conversionCards.length > 0">
                <h3><i class="fas fa-percent"></i> Конверсии по правилам баз</h3>
                <div class="md-convs">
                    <div v-for="c in conversionCards" :key="c.rule.id" class="md-conv">
                        <div class="conv-title">{{ c.rule.base_name }}</div>
                        <div v-if="c.value === null" class="conv-nodata">Нет данных</div>
                        <div v-else class="conv-value">{{ c.value }}%</div>
                        <div class="conv-formula">{{ vocab[c.rule.numerator] }} / {{ vocab[c.rule.denominator] }} × 100%</div>
                        <div class="conv-abs">
                            <span v-if="c.num !== null && canDrill(c.rule.numerator)" class="md-link"
                                  @click="openDrilldown(numeratorMetric(c.rule), `${c.rule.base_name}: ${vocab[c.rule.numerator]}`, c.rule.base_id)">{{ c.num }}</span>
                            <span v-else>{{ c.num ?? '—' }}</span>
                            <span class="conv-slash">/</span>
                            <span>{{ c.den ?? '—' }}</span>
                        </div>
                        <div class="conv-meta">
                            <span>{{ c.rule.calc_type }}</span><span>{{ translateFilter(c.rule.product_type) }}</span>
                            <span class="conv-ver">v.{{ c.rule.version }}</span>
                        </div>
                        <div class="conv-excl">Исключено: {{ parseExcluded(c.rule.excluded_statuses) }}</div>
                    </div>
                </div>
            </div>

            <div v-if="weakSpots.length > 0 && isSingleDay" class="md-card md-weak">
                <h3><i class="fas fa-lightbulb"></i> Зоны роста</h3>
                <ul class="weak-list"><li v-for="(s, i) in weakSpots" :key="i">{{ s }}</li></ul>
            </div>

            <div class="md-split">
                <div class="md-card" style="flex: 1;">
                    <h3><i class="fas fa-boxes-stacked"></i> Остаток вашей базы</h3>
                    <div class="md-rem">
                        <div class="rem-row"><span>Импорт / Поступило (нетронутые):</span><strong class="blue">{{ remainder.import_count || 0 }}</strong></div>
                        <div class="rem-row"><span>Взято в работу (в процессе):</span><strong class="amber">{{ remainder.in_progress_count || 0 }}</strong></div>
                        <div class="rem-row"><span>Недозвоны на повторную попытку:</span><strong class="orange">{{ remainder.no_answer_count || 0 }}</strong></div>
                        <div class="rem-row"><span>Качественные:</span><strong class="green">{{ remainder.quality_count || 0 }}</strong></div>
                        <div class="rem-row"><span>Отказы / слиты:</span><strong class="red">{{ remainder.refusal_count || 0 }}</strong></div>
                        <div class="rem-row rem-total"><span>Всего закреплено:</span><strong>{{ remainder.total || 0 }}</strong></div>
                    </div>
                </div>

                <div class="md-card" style="flex: 1.6; border-left: 4px solid var(--warning, #f5a524);">
                    <div class="md-tabs">
                        <button @click="activeListTab = 'retries'" :class="['md-tab', { active: activeListTab === 'retries' }]">Недозвоны ({{ workLists.retries?.length || 0 }})</button>
                        <button @click="activeListTab = 'returns'" :class="['md-tab', { active: activeListTab === 'returns' }]">Догрев / кросс ({{ workLists.returns?.length || 0 }})</button>
                        <button @click="activeListTab = 'new_in_work'" :class="['md-tab', { active: activeListTab === 'new_in_work' }]">Свежие в работе ({{ workLists.new_in_work?.length || 0 }})</button>
                    </div>
                    <div class="md-scroll md-scroll-280">
                        <table class="md-table">
                            <thead><tr><th>ID лида</th><th>База</th><th>Продукт</th><th style="text-align: right;">Звонков</th><th>Последний</th></tr></thead>
                            <tbody>
                                <tr v-if="currentWorkList.length === 0"><td colspan="5" class="md-empty">В этом списке лидов нет</td></tr>
                                <tr v-for="lead in currentWorkList" :key="lead.bitrix_lead_id">
                                    <td>
                                        <a v-if="b24Link('lead', lead.bitrix_lead_id)" :href="b24Link('lead', lead.bitrix_lead_id)" target="_blank" rel="noopener" class="md-id md-id-link">#{{ lead.bitrix_lead_id }}</a>
                                        <span v-else class="md-id">#{{ lead.bitrix_lead_id }}</span>
                                    </td>
                                    <td><strong>{{ baseLabel(lead.base_name) }}</strong></td>
                                    <td class="md-muted">{{ shortenProductName(lead.product_name || '—') }}</td>
                                    <td style="text-align: right; font-weight: bold;">{{ lead.calls_count }}</td>
                                    <td class="md-muted">{{ formatDateTime(lead.last_call_at) }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="md-split">
                <div class="md-card" style="flex: 1; border-left: 4px solid var(--danger, #e5484d);">
                    <h3><i class="fas fa-ban"></i> Мои отказы <span class="md-hint">клик — лиды причины</span></h3>
                    <div class="md-scroll md-scroll-280">
                        <table class="md-table md-interactive">
                            <thead><tr><th>Причина</th><th style="text-align: center;">Лидов</th><th style="text-align: center;">Доля</th></tr></thead>
                            <tbody>
                                <tr v-if="refusals.length === 0"><td colspan="3" class="md-empty">Отказов за период нет</td></tr>
                                <tr v-for="r in refusals" :key="r.id" @click="openReason(r)">
                                    <td><strong>{{ r.reason_name }}</strong></td>
                                    <td style="text-align: center; color: var(--danger, #e5484d); font-weight: bold;">{{ r.count }}</td>
                                    <td style="text-align: center;" class="md-muted">{{ refusalShare(r.count) }}%</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>

                <div class="md-card" style="flex: 1.6;">
                    <h3><i class="fas fa-calendar-days"></i> Динамика по дням</h3>
                    <div v-if="stats.length === 0" class="md-empty">Активности за выбранный период нет</div>
                    <div v-else class="md-scroll md-scroll-280">
                        <table class="md-table">
                            <thead>
                                <tr>
                                    <th class="sticky-col">Дата</th><th>Наборы</th><th>Разг.</th>
                                    <th>Взято</th><th>Кач. лиды</th><th>Оплаты</th><th style="text-align: right;">Сумма</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="day in stats" :key="day.date" :class="{ 'row-dayoff': getDayOffInfo(day.date).isOff }">
                                    <td class="sticky-col">
                                        <strong>{{ formatDate(day.date) }}</strong>
                                        <span v-if="getDayOffInfo(day.date).isOff" :class="['day-tag', getDayOffInfo(day.date).cls]">{{ getDayOffInfo(day.date).label }}</span>
                                    </td>
                                    <td>{{ day.total_outbound }}</td>
                                    <td class="teal" style="font-weight: bold;">{{ day.valid_conversations }}</td>
                                    <td>{{ day.unique_leads }}</td>
                                    <td class="blue" style="font-weight: bold;">{{ day.quality_leads }}</td>
                                    <td class="green">{{ day.paid_deals }}</td>
                                    <td style="text-align: right; font-weight: bold;">{{ money(day.amount_sum) }} ₽</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>

        <div v-if="showDrilldown" class="md-overlay" @click.self="showDrilldown = false">
            <div class="md-modal">
                <div class="md-modal-head">
                    <h3>Детализация: <span class="blue">{{ drilldownTitle }}</span></h3>
                    <button class="md-close" @click="showDrilldown = false"><i class="fas fa-xmark"></i></button>
                </div>
                <div class="md-modal-body">
                    <div v-if="drilldownLoading" class="md-empty">Поиск в локальной базе…</div>
                    <template v-else>
                        <div class="md-modal-tools">
                            <span class="md-muted">Найдено: <strong>{{ drilldownRows.length }}</strong> (до 200)</span>
                            <button @click="exportDrilldown" class="md-export-sm" :disabled="drilldownRows.length === 0"><i class="fas fa-file-export"></i> CSV</button>
                        </div>
                        <div class="md-scroll">
                            <table class="md-table">
                                <thead>
                                    <tr><th>ID</th><th>Дата</th><th>База</th><th>Продукт / тарифы</th><th>ОКВЭД</th><th>Компания / ИНН</th><th>Стадия</th><th style="text-align: right;">Сумма</th></tr>
                                </thead>
                                <tbody>
                                    <tr v-if="drilldownRows.length === 0"><td colspan="8" class="md-empty">Карточки не найдены</td></tr>
                                    <tr v-for="item in drilldownRows" :key="item.type + '-' + item.b24_id">
                                        <td>
                                            <a v-if="b24Link(item.type, item.b24_id)" :href="b24Link(item.type, item.b24_id)" target="_blank" rel="noopener" class="md-id md-id-link">{{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}</a>
                                            <span v-else class="md-id">{{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}</span>
                                        </td>
                                        <td>{{ formatDateTime(item.created_at) }}</td>
                                        <td>{{ baseLabel(item.base_name) }}</td>
                                        <td class="md-goods">
                                            <span v-if="item.type === 'deal'" class="md-link" @click="openProducts(item.b24_id)"><strong>{{ item.product_name }}</strong> · {{ formatShortList(item.products_list) }}</span>
                                            <span v-else>{{ formatShortList(item.products_list) }}</span>
                                            <span v-if="item.is_cross_sale" class="md-cross">кросс</span>
                                        </td>
                                        <td><span v-if="item.okved" class="md-okved">{{ item.okved }}</span><span v-else class="md-muted">—</span></td>
                                        <td><strong>{{ item.company_title || '—' }}</strong><div class="md-muted" style="font-size: 11px;">{{ item.inn || 'без ИНН' }}</div></td>
                                        <td>{{ item.stage || '—' }}</td>
                                        <td style="text-align: right; font-weight: bold;" class="green">{{ item.amount ? money(item.amount) + ' ₽' : '—' }}</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </template>
                </div>
            </div>
        </div>

        <div v-if="showProducts" class="md-overlay md-overlay-top" @click.self="showProducts = false">
            <div class="md-modal" style="max-width: 900px;">
                <div class="md-modal-head">
                    <h3>Товары сделки <span class="blue">#{{ productDeal?.bitrix_deal_id }}</span></h3>
                    <button class="md-close" @click="showProducts = false"><i class="fas fa-xmark"></i></button>
                </div>
                <div class="md-modal-body">
                    <div v-if="productsLoading" class="md-empty">Загрузка товарных позиций…</div>
                    <template v-else>
                        <div class="md-deal-info">
                            <div><span class="md-muted">Компания:</span> <strong>{{ productDeal?.company_title || '—' }}</strong></div>
                            <div><span class="md-muted">ИНН:</span> {{ productDeal?.inn || '—' }}</div>
                            <div><span class="md-muted">База:</span> {{ productDeal?.base_name || 'Без базы' }}</div>
                            <div><span class="md-muted">Сумма:</span> <strong class="green">{{ money(productDeal?.amount) }} ₽</strong></div>
                        </div>
                        <div class="md-scroll">
                            <table class="md-table">
                                <thead><tr><th>Товар / тариф</th><th>Группа</th><th style="text-align: right;">Кол-во</th><th style="text-align: right;">Сумма</th><th style="text-align: center;">Тип</th></tr></thead>
                                <tbody>
                                    <tr v-if="productRows.length === 0"><td colspan="5" class="md-empty">Позиции не загружены</td></tr>
                                    <tr v-for="(r, i) in productRows" :key="r.bitrix_row_id || i">
                                        <td style="white-space: normal; max-width: 360px;"><strong>{{ shortenProductName(r.product_name) }}</strong></td>
                                        <td class="md-muted">{{ r.product_group || '—' }}</td>
                                        <td style="text-align: right;">{{ r.quantity }}</td>
                                        <td style="text-align: right; font-weight: bold;">{{ money(r.sum) }} ₽</td>
                                        <td style="text-align: center;"><span :class="r.is_cross_sale ? 'md-cross' : 'md-main'">{{ r.is_cross_sale ? 'кросс' : 'основной' }}</span></td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <div class="md-totals">
                            <span>Сумма строк: <strong>{{ money(rowsTotal) }} ₽</strong></span>
                            <span :class="Math.abs(amountDiff) > 1 ? 'red' : 'green'">{{ Math.abs(amountDiff) > 1 ? 'Расхождение: ' + money(amountDiff) + ' ₽' : 'Суммы сходятся' }}</span>
                        </div>
                    </template>
                </div>
            </div>
        </div>

        <div v-if="showReason" class="md-overlay" @click.self="showReason = false">
            <div class="md-modal" style="max-width: 900px;">
                <div class="md-modal-head">
                    <h3>Причина: <span class="red">{{ reasonName }}</span></h3>
                    <button class="md-close" @click="showReason = false"><i class="fas fa-xmark"></i></button>
                </div>
                <div class="md-modal-body">
                    <div v-if="reasonLoading" class="md-empty">Загрузка лидов…</div>
                    <div v-else class="md-scroll">
                        <table class="md-table">
                            <thead><tr><th>ID</th><th>Дата</th><th>База</th><th>Продукт</th><th>ОКВЭД</th><th>Статус</th></tr></thead>
                            <tbody>
                                <tr v-if="reasonRows.length === 0"><td colspan="6" class="md-empty">Лиды не найдены</td></tr>
                                <tr v-for="l in reasonRows" :key="l.bitrix_lead_id">
                                    <td>
                                        <a v-if="b24Link('lead', l.bitrix_lead_id)" :href="b24Link('lead', l.bitrix_lead_id)" target="_blank" rel="noopener" class="md-id md-id-link">#{{ l.bitrix_lead_id }}</a>
                                        <span v-else class="md-id">#{{ l.bitrix_lead_id }}</span>
                                    </td>
                                    <td>{{ formatDateTime(l.created_at) }}</td>
                                    <td>{{ baseLabel(l.base_name) }}</td>
                                    <td class="md-muted">{{ shortenProductName(l.product_name || '—') }}</td>
                                    <td><span v-if="l.okved" class="md-okved">{{ l.okved }}</span><span v-else class="md-muted">—</span></td>
                                    <td class="md-muted">{{ l.status_id }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<style scoped>
.md { width: 100%; font-family: var(--font, Arial, sans-serif); }
.md-header { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 15px; margin-bottom: 15px; }
.md-header h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.md-header h2 i { color: var(--accent, #4c6fff); }
.md-header p { margin: 0; color: var(--text-muted, #68758c); font-size: 13px; }
.md-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.md-select, .md-input { padding: 9px 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; outline: none; background: #fff; color: var(--text, #182338); font-size: 13px; font-family: inherit; box-sizing: border-box; }
.md-input { flex: 1; min-width: 240px; }
.picker-highlight { border-color: var(--accent, #4c6fff) !important; background: #f5f8ff !important; font-weight: 700; }
.md-icon-btn { background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); padding: 9px 12px; border-radius: 10px; cursor: pointer; color: var(--text-muted, #68758c); }
.md-export { display: inline-flex; align-items: center; gap: 8px; padding: 9px 15px; background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; border: none; border-radius: 10px; cursor: pointer; font-weight: 700; font-size: 13px; font-family: inherit; }
.md-export-sm { padding: 6px 12px; background: var(--success, #0fa968); color: #fff; border: none; border-radius: 8px; cursor: pointer; font-weight: 700; font-size: 12px; }
.md-settings { background: #fff; border: 1px solid var(--border, #e4e9f2); border-left: 4px solid var(--accent, #4c6fff); border-radius: 12px; padding: 15px 20px; margin-bottom: 15px; }
.md-label { display: block; font-size: 11px; font-weight: 700; color: var(--text-muted, #68758c); text-transform: uppercase; margin-bottom: 8px; }
.md-settings-row { display: flex; gap: 10px; flex-wrap: wrap; }
.md-save-sm { background: var(--accent, #4c6fff); color: #fff; border: none; padding: 9px 18px; border-radius: 10px; cursor: pointer; font-weight: 700; font-size: 13px; }
.md-status { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 16px; }
.md-chip { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; padding: 7px 12px; border-radius: 8px; background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); }
.md-chip.period-chip { background: #eef2ff; border-color: #c7d4ff; color: #3a59e8; }
.md-chip.warn { background: #fff8ec; border-color: #f7dcae; color: #c05621; }
.dayoff-chip.blue { background: #eef2ff; color: #3a59e8; } .dayoff-chip.red { background: #fdecec; color: #c93a3f; }
.dayoff-chip.amber { background: #fff4e5; color: #c05621; } .dayoff-chip.purple { background: #f4ecf7; color: #7d3c98; }
.md-error { background: #fdecec; color: var(--danger, #e5484d); padding: 14px 18px; border-radius: 10px; }
.md-content { display: flex; flex-direction: column; gap: 20px; }
.md-card { background: #fff; padding: 20px; border-radius: 14px; border: 1px solid var(--border, #e4e9f2); box-shadow: 0 4px 20px rgba(24,35,56,.06); min-width: 300px; }
.md-card h3 { display: flex; align-items: center; gap: 10px; margin: 0 0 14px; color: var(--text, #182338); font-size: 16px; flex-wrap: wrap; }
.md-card h3 i { color: var(--accent, #4c6fff); }
.md-hint { font-size: 12px; font-weight: 400; color: var(--text-muted, #68758c); }

.md-unified-card { border-left: 4px solid var(--accent, #4c6fff); }
.uni-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.uni-seg { display: inline-flex; gap: 4px; background: #f1f4f9; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 3px; }
.uni-seg button { border: none; background: transparent; color: var(--text-muted, #68758c); padding: 7px 14px; border-radius: 8px; font-weight: 700; font-size: 12.5px; cursor: pointer; font-family: inherit; }
.uni-seg button.active { background: #fff; color: var(--accent, #4c6fff); box-shadow: 0 2px 6px rgba(24,35,56,.1); }
.uni-grid { display: grid; grid-template-columns: 1.35fr 1fr; gap: 18px; }
.uni-col { display: flex; flex-direction: column; gap: 12px; }
.uni-plan-box { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 11px; padding: 13px 15px; }
.uni-plan-box.bonus { background: #fffdf5; border-color: #f7dcae; }
.plan-head { display: flex; justify-content: space-between; margin-bottom: 8px; font-size: 13.5px; color: var(--text, #182338); }
.plan-head span { display: inline-flex; align-items: center; gap: 7px; font-weight: 600; }
.md-track { width: 100%; height: 11px; background: #e6eaf2; border-radius: 6px; overflow: hidden; margin-bottom: 7px; }
.md-fill { height: 100%; background: linear-gradient(90deg, var(--accent, #4c6fff), #7b93ff); border-radius: 6px; transition: width .35s; }
.md-fill.done { background: linear-gradient(90deg, #12b376, #34d399); }
.md-fill.bonus { background: linear-gradient(90deg, #f59e0b, #fbbf24); }
.plan-foot { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-muted, #68758c); }
.dev-plus { color: var(--success, #0fa968); font-weight: 700; }
.dev-neutral { color: #c05621; font-weight: 700; }

.uni-conv-panel { background: #f8faff; border: 1px solid #dfe6fb; border-radius: 12px; padding: 14px 16px; justify-content: space-between; }
.uni-mini-kpis { display: grid; grid-template-columns: repeat(2, 1fr); gap: 10px; }
.ukpi { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; padding: 10px 12px; display: flex; flex-direction: column; gap: 4px; }
.ukpi span { font-size: 11px; text-transform: uppercase; color: var(--text-muted, #68758c); font-weight: 700; }
.ukpi strong { font-size: 18px; }
.uni-convs { display: flex; flex-direction: column; gap: 8px; margin-top: 8px; border-top: 1px dashed #d5ddf5; padding-top: 10px; }
.uconv { display: flex; justify-content: space-between; align-items: center; font-size: 13px; }
.uconv-l { color: var(--text-muted, #68758c); }
.uconv strong { font-size: 16px; }

.dayoff-banner { display: flex; gap: 14px; align-items: center; padding: 12px; background: #f5f8ff; border-radius: 10px; }
.dayoff-icon { width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center; font-size: 18px; background: #eef2ff; color: #3a59e8; }
.dayoff-title { font-size: 15px; font-weight: 700; }
.dayoff-sub { font-size: 13px; color: var(--text-muted, #68758c); }

.md-abs-card { border-left: 4px solid #7d3c98; }
.abs-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.abs-head-actions { display: flex; gap: 10px; align-items: center; }
.abs-btn-add { display: inline-flex; align-items: center; gap: 7px; padding: 8px 14px; border: none; border-radius: 10px; background: var(--accent, #4c6fff); color: #fff; font-weight: 700; font-size: 12px; cursor: pointer; }
.abs-btn-cancel { display: inline-flex; align-items: center; gap: 7px; padding: 8px 14px; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; background: #f4f6fb; font-weight: 700; font-size: 12px; cursor: pointer; }
.abs-toast { font-size: 12px; font-weight: 700; padding: 6px 11px; border-radius: 8px; }
.abs-toast.ok { background: #e7f7ef; color: #0d7a4d; } .abs-toast.err { background: #fdecec; color: #c93a3f; }
.abs-form { display: flex; gap: 10px; flex-wrap: wrap; align-items: flex-end; background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px; margin-bottom: 14px; }
.abs-fg { flex: 1; min-width: 140px; display: flex; flex-direction: column; gap: 5px; }
.abs-fg label { font-size: 11px; font-weight: 700; color: var(--text-muted, #68758c); text-transform: uppercase; }
.abs-chips { display: flex; gap: 8px; flex-wrap: wrap; }
.abs-pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 8px; font-size: 12px; background: #eef2ff; color: #3a59e8; }
.abs-pill.red { background: #fdecec; color: #c93a3f; } .abs-pill.amber { background: #fff4e5; color: #c05621; } .abs-pill.purple { background: #f4ecf7; color: #7d3c98; }
.abs-del { background: none; border: none; color: inherit; cursor: pointer; }

.md-convs { display: flex; gap: 14px; flex-wrap: wrap; }
.md-conv { flex: 1; min-width: 220px; padding: 14px; background: #fdfdff; border: 1px solid var(--border, #e4e9f2); border-left: 4px solid var(--accent, #4c6fff); border-radius: 10px; }
.conv-title { font-size: 13px; font-weight: 700; margin-bottom: 5px; }
.conv-value { font-size: 26px; font-weight: 800; color: var(--accent, #4c6fff); }
.conv-nodata { font-size: 13px; color: var(--text-muted, #68758c); font-weight: 700; margin: 6px 0; }
.conv-formula { font-size: 11px; color: var(--text-muted, #68758c); }
.conv-abs { font-size: 15px; font-weight: 700; margin: 6px 0; display: flex; gap: 6px; }
.conv-slash { color: #b9c0cc; }
.conv-meta { display: flex; gap: 6px; font-size: 10px; color: var(--text-muted, #68758c); }
.conv-meta span { background: #f4f6fb; padding: 2px 6px; border-radius: 4px; }
.conv-ver { background: #f4ecf7 !important; color: #7d3c98 !important; font-weight: 700; }
.conv-excl { font-size: 10px; color: #c05621; margin-top: 6px; }

.md-weak { border-left: 4px solid var(--warning, #f5a524); background: #fff8ec; }
.weak-list { margin: 0; padding-left: 20px; color: #c05621; font-size: 13px; line-height: 1.7; }
.md-split { display: flex; gap: 18px; flex-wrap: wrap; }
.md-rem { display: flex; flex-direction: column; gap: 9px; }
.rem-row { display: flex; justify-content: space-between; font-size: 13px; }
.rem-total { border-top: 1px solid var(--border, #e4e9f2); padding-top: 10px; font-size: 14px; }
.md-tabs { display: flex; gap: 8px; margin-bottom: 12px; flex-wrap: wrap; }
.md-tab { background: #eef1f7; border: 1px solid var(--border, #e4e9f2); padding: 7px 12px; border-radius: 9px; cursor: pointer; font-size: 12px; font-weight: 700; color: var(--text-muted, #68758c); }
.md-tab.active { background: var(--accent, #4c6fff); color: #fff; border-color: transparent; }

.md-scroll { width: 100%; overflow: auto; }
.md-scroll-280 { max-height: 280px; } .md-scroll-360 { max-height: 360px; }
.md-table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 520px; }
.md-table th, .md-table td { padding: 9px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; white-space: nowrap; }
.md-table th { background: #f6f8fc; color: var(--text-muted, #68758c); font-weight: 700; text-transform: uppercase; font-size: 11px; position: sticky; top: 0; z-index: 3; }
.md-table th.sticky-col { position: sticky; left: 0; z-index: 5; background: #f6f8fc; box-shadow: 2px 0 6px -2px rgba(0,0,0,.08); }
.md-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #fff; box-shadow: 2px 0 6px -2px rgba(0,0,0,.08); }
.md-interactive tbody tr { cursor: pointer; } .md-interactive tbody tr:hover { background: #f6f8fd; }
.row-dayoff td { background: #f9fafd; }
.day-tag { display: inline-block; margin-left: 6px; padding: 2px 6px; border-radius: 5px; font-size: 10px; font-weight: 700; background: #eef2ff; color: #3a59e8; }
.blue { color: var(--accent, #4c6fff); } .green { color: var(--success, #0fa968); } .red { color: var(--danger, #e5484d); }
.amber { color: var(--warning, #f5a524); } .orange { color: #c05621; } .teal { color: #16a085; } .purple { color: #8e44ad; }
.md-empty { text-align: center; color: var(--text-muted, #68758c); padding: 22px !important; }
.md-muted { color: var(--text-muted, #68758c); }
.md-link { cursor: pointer; text-decoration: underline dashed rgba(76,111,255,.5); text-underline-offset: 3px; }
.md-id { background: #eef2ff; color: var(--accent, #4c6fff); padding: 3px 8px; border-radius: 6px; font-weight: 700; font-size: 12px; display: inline-block; }
.md-id-link { text-decoration: none; border: 1px solid #dfe5ff; }
.md-okved { background: #f4ecf7; color: #7d3c98; padding: 2px 7px; border-radius: 6px; font-size: 12px; font-weight: 700; }
.md-cross { background: #fff4e5; color: #c05621; padding: 2px 6px; border-radius: 6px; font-size: 11px; font-weight: 700; margin-left: 5px; }
.md-main { background: #e7f7ef; color: #0fa968; padding: 2px 6px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.md-goods { max-width: 260px; overflow: hidden; text-overflow: ellipsis; }

.md-overlay { position: fixed; inset: 0; background: rgba(12,18,34,.55); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.md-overlay-top { z-index: 1100; }
.md-modal { background: #fff; border-radius: 16px; width: 100%; max-width: 1100px; max-height: 90vh; display: flex; flex-direction: column; }
.md-modal-head { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid var(--border, #e4e9f2); }
.md-modal-head h3 { margin: 0; font-size: 17px; }
.md-close { background: none; border: none; font-size: 18px; cursor: pointer; color: var(--text-muted, #68758c); }
.md-modal-body { padding: 18px 20px; overflow-y: auto; }
.md-modal-tools { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-size: 13px; }
.md-deal-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 18px; background: #f8f9fc; padding: 14px; border-radius: 10px; margin-bottom: 14px; font-size: 13px; }
.md-totals { display: flex; justify-content: space-between; margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--border, #e4e9f2); font-size: 13px; }
@media (max-width: 900px) { .uni-grid { grid-template-columns: 1fr; } }
</style>