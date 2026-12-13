<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { API } from '../api';

const MONTHS = ['янв', 'фев', 'мар', 'апр', 'май', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
const MONTHS_FULL = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];

const todayYm = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

const selectedMonth = ref(todayYm());
const deptLoading = ref(false);
const deptRows = ref<any[]>([]);

const selectedYear = ref(2027);
const plansLoading = ref(false);
const products = ref<any[]>([]);
const savingProd = ref('');
const dirtyProducts = ref<Record<string, boolean>>({});
const toast = ref<{ text: string; type: 'ok' | 'err' } | null>(null);
let toastTimer: any = null;

const showAddForm = ref(false);
const newProductName = ref('');

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const fmtPct = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${v}%`);
const fmtMoney = (v: number | null | undefined) => (v === null || v === undefined ? '—' : `${money(v)} ₽`);

const showToast = (text: string, type: 'ok' | 'err' = 'ok') => {
  toast.value = { text, type };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 3500);
};

const deptTotals = computed(() => {
  const acc = deptRows.value.reduce((s, d) => {
    s.managers_count += d.managers_count || 0;
    s.valid_conversations += d.valid_conversations || 0;
    s.calls_norm += d.calls_norm || 0;
    s.quality_leads += d.quality_leads || 0;
    s.leads_norm += d.leads_norm || 0;
    s.cross_deals += d.cross_deals || 0;
    s.paid_deals += d.paid_deals || 0;
    s.paid_amount += d.paid_amount || 0;
    return s;
  }, {
    managers_count: 0, valid_conversations: 0, calls_norm: 0,
    quality_leads: 0, leads_norm: 0, cross_deals: 0, paid_deals: 0, paid_amount: 0
  });
  return {
    ...acc,
    paid_amount: Math.round(acc.paid_amount * 100) / 100,
    calls_plan_pct: acc.calls_norm > 0 ? Math.round((acc.valid_conversations / acc.calls_norm) * 100) : null,
    leads_plan_pct: acc.leads_norm > 0 ? Math.round((acc.quality_leads / acc.leads_norm) * 100) : null
  };
});

const shiftMonth = (delta: number) => {
  const [y, m] = (selectedMonth.value || todayYm()).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  selectedMonth.value = d.toISOString().slice(0, 7);
  loadDeptSummary();
};

const loadDeptSummary = async () => {
  deptLoading.value = true;
  try {
    const p = new URLSearchParams({
      month: selectedMonth.value || todayYm(),
      department_id: 'TM_ALL',
      onlyTm: 'true'
    });
    const res = await fetch(`${API}/reports/monthly-payroll?${p}`);
    if (res.ok) {
      const data = await res.json();
      deptRows.value = Array.isArray(data.departments_summary) ? data.departments_summary : [];
    }
  } catch (e) {
    console.error('Ошибка сводки департамента:', e);
  } finally {
    deptLoading.value = false;
  }
};

const loadPlans = async () => {
  plansLoading.value = true;
  dirtyProducts.value = {};
  try {
    const res = await fetch(`${API}/plans-2027?year=${selectedYear.value}`);
    if (res.ok) {
      const data = await res.json();
      products.value = Array.isArray(data.products) ? data.products : [];
    }
  } catch (e) {
    console.error('Ошибка планов:', e);
  } finally {
    plansLoading.value = false;
  }
};

const recalcProductRow = (prod: any) => {
  dirtyProducts.value[prod.product_name] = true;
  let yEv = 0, yCl = 0, yFact = 0, yPaid = 0, yAmt = 0;
  for (const m of prod.months) {
    const ev = Math.max(0, Number(m.events_plan) || 0);
    const cl = Math.max(0, Number(m.cold_plan) || 0);
    m.events_plan = ev;
    m.cold_plan = cl;
    m.total_plan = ev + cl;
    m.plan_pct = m.total_plan > 0 ? Math.round((m.fact_leads / m.total_plan) * 1000) / 10 : null;
    yEv += ev; yCl += cl; yFact += m.fact_leads || 0; yPaid += m.paid_count || 0; yAmt += m.paid_amount || 0;
  }
  const yTot = yEv + yCl;
  prod.totals = {
    events_plan: yEv,
    cold_plan: yCl,
    total_plan: yTot,
    fact_leads: yFact,
    plan_pct: yTot > 0 ? Math.round((yFact / yTot) * 1000) / 10 : null,
    paid_count: yPaid,
    paid_amount: Math.round(yAmt * 100) / 100,
    lead_to_sale_pct: yFact > 0 ? Math.round((yPaid / yFact) * 1000) / 10 : null,
    avg_check: yPaid > 0 ? Math.round(yAmt / yPaid) : null
  };
};

const saveProductPlan = async (prod: any) => {
  savingProd.value = prod.product_name;
  try {
    const res = await fetch(`${API}/plans-2027`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        year: selectedYear.value,
        product_name: prod.product_name,
        sort_order: prod.sort_order || 100,
        months: prod.months.map((m: any) => ({
          month: m.month,
          events_plan: m.events_plan,
          cold_plan: m.cold_plan
        }))
      })
    });
    const data = await res.json();
    if (res.ok) {
      delete dirtyProducts.value[prod.product_name];
      showToast(data.message || 'План сохранён');
    } else {
      showToast(data.error || 'Ошибка сохранения', 'err');
    }
  } catch {
    showToast('Нет связи с сервером', 'err');
  } finally {
    savingProd.value = false as any;
    savingProd.value = '';
  }
};

const addProductBlock = async () => {
  const name = newProductName.value.trim();
  if (!name) return;
  if (products.value.some(p => p.product_name.toLowerCase() === name.toLowerCase())) {
    showToast('Такой продукт уже есть в таблице', 'err');
    return;
  }
  try {
    const res = await fetch(`${API}/plans-2027`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        year: selectedYear.value,
        product_name: name,
        sort_order: (products.value.length + 1) * 10,
        months: Array.from({ length: 12 }, (_, i) => ({ month: i + 1, events_plan: 0, cold_plan: 0 }))
      })
    });
    if (res.ok) {
      newProductName.value = '';
      showAddForm.value = false;
      await loadPlans();
      showToast(`Продукт «${name}» добавлен`);
    } else {
      const d = await res.json().catch(() => ({}));
      showToast(d.error || 'Ошибка добавления', 'err');
    }
  } catch {
    showToast('Нет связи с сервером', 'err');
  }
};

const deleteProductBlock = async (name: string) => {
  if (!confirm(`Удалить блок «${name}» из плана на ${selectedYear.value} год?`)) return;
  try {
    const res = await fetch(`${API}/plans-2027/${selectedYear.value}/${encodeURIComponent(name)}`, { method: 'DELETE' });
    if (res.ok) {
      await loadPlans();
      showToast(`Блок «${name}» удалён`);
    }
  } catch {
    showToast('Ошибка удаления', 'err');
  }
};

const csvCell = (v: any): string => {
  const s = v == null ? '' : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const exportCsv = () => {
  let csv = `Департамент ТМ — План / Факт;${selectedYear.value}\n\n`;
  for (const p of products.value) {
    csv += [`${selectedYear.value} ${p.product_name}`, ...MONTHS_FULL, 'ГОД'].map(csvCell).join(';') + '\n';
    csv += ['Ивенты ТМ', ...p.months.map((m: any) => m.events_plan), p.totals.events_plan].map(csvCell).join(';') + '\n';
    csv += ['Холод ТМ', ...p.months.map((m: any) => m.cold_plan), p.totals.cold_plan].map(csvCell).join(';') + '\n';
    csv += [`Итого план ${p.product_name}`, ...p.months.map((m: any) => m.total_plan), p.totals.total_plan].map(csvCell).join(';') + '\n';
    csv += [`Итого факт ${p.product_name}`, ...p.months.map((m: any) => m.fact_leads), p.totals.fact_leads].map(csvCell).join(';') + '\n';
    csv += ['% выполнения', ...p.months.map((m: any) => m.plan_pct ?? ''), p.totals.plan_pct ?? ''].map(csvCell).join(';') + '\n';
    csv += ['кол-во оплат', ...p.months.map((m: any) => m.paid_count), p.totals.paid_count].map(csvCell).join(';') + '\n';
    csv += ['сумма оплат', ...p.months.map((m: any) => m.paid_amount), p.totals.paid_amount].map(csvCell).join(';') + '\n';
    csv += ['из лида в продажу %', ...p.months.map((m: any) => m.lead_to_sale_pct ?? ''), p.totals.lead_to_sale_pct ?? ''].map(csvCell).join(';') + '\n';
    csv += ['ср. чек', ...p.months.map((m: any) => m.avg_check ?? ''), p.totals.avg_check ?? ''].map(csvCell).join(';') + '\n\n';
  }
  const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.href = url; link.download = `Департамент_ТМ_План_Факт_${selectedYear.value}.csv`;
  document.body.appendChild(link); link.click(); document.body.removeChild(link); URL.revokeObjectURL(url);
};

onMounted(() => {
  loadDeptSummary();
  loadPlans();
});
</script>

<template>
  <div class="dp">
    <div class="dp-head">
      <div>
        <h2><i class="fas fa-chart-line"></i> Департамент ТМ · План / Факт</h2>
        <p>Общая сводка руководителя департамента (Корп ТМ + Масс ТМ отдельно и вместе) и годовые таблицы по продуктам</p>
      </div>
      <div class="dp-actions">
        <span v-if="toast" :class="['dp-toast', toast.type]">{{ toast.text }}</span>
        <button @click="exportCsv" class="dp-btn-exp" :disabled="!products.length">
          <i class="fas fa-file-export"></i> Выгрузить CSV
        </button>
      </div>
    </div>

    <section class="dp-card">
      <div class="dp-card-head">
        <div>
          <h3><i class="fas fa-people-group"></i> Выполнение плана департамента ТМ (Корп + Масс)</h3>
          <span class="dp-sub">Отдельно по каждому отделу и суммарный итог по всему департаменту за месяц</span>
        </div>
        <div class="dp-month-bar">
          <button @click="shiftMonth(-1)" class="dp-mbtn"><i class="fas fa-chevron-left"></i></button>
          <input type="month" v-model="selectedMonth" @change="loadDeptSummary" class="dp-input picker" />
          <button @click="shiftMonth(1)" class="dp-mbtn"><i class="fas fa-chevron-right"></i></button>
        </div>
      </div>

      <div v-if="deptLoading" class="dp-empty">Расчёт сводки по отделам…</div>
      <template v-else>
        <div class="dp-dept-grid">
          <div v-for="d in deptRows" :key="d.department_name" class="dept-box">
            <div class="db-top">
              <strong>{{ d.department_name }}</strong>
              <span class="db-cnt">{{ d.managers_count }} сотр.</span>
            </div>
            <div class="db-row">
              <span>Лиды (факт / план)</span>
              <strong>{{ money(d.quality_leads) }} / {{ money(d.leads_norm) }}
                <span :class="['badge', (d.leads_plan_pct || 0) >= 100 ? 'ok' : 'blue']">{{ fmtPct(d.leads_plan_pct) }}</span>
              </strong>
            </div>
            <div class="db-track"><div class="db-fill" :class="{ done: (d.leads_plan_pct || 0) >= 100 }" :style="{ width: Math.min(d.leads_plan_pct || 0, 100) + '%' }"></div></div>
            <div class="db-row">
              <span>Разговоры (факт / план)</span>
              <strong>{{ money(d.valid_conversations) }} / {{ money(d.calls_norm) }}
                <span :class="['badge', (d.calls_plan_pct || 0) >= 100 ? 'ok' : 'teal']">{{ fmtPct(d.calls_plan_pct) }}</span>
              </strong>
            </div>
            <div class="db-track"><div class="db-fill teal" :style="{ width: Math.min(d.calls_plan_pct || 0, 100) + '%' }"></div></div>
            <div class="db-foot">
              <span>Бонус кросс: <strong>{{ d.cross_deals || 0 }}</strong></span>
              <span>Оплат: <strong class="c-green">{{ d.paid_deals || 0 }}</strong> ({{ money(d.paid_amount) }} ₽)</span>
            </div>
          </div>

          <div class="dept-box total-box">
            <div class="db-top">
              <strong>★ Весь департамент ТМ (совместно)</strong>
              <span class="db-cnt total">{{ deptTotals.managers_count }} сотр.</span>
            </div>
            <div class="db-row">
              <span>Лиды (факт / план)</span>
              <strong>{{ money(deptTotals.quality_leads) }} / {{ money(deptTotals.leads_norm) }}
                <span :class="['badge', (deptTotals.leads_plan_pct || 0) >= 100 ? 'ok' : 'blue']">{{ fmtPct(deptTotals.leads_plan_pct) }}</span>
              </strong>
            </div>
            <div class="db-track"><div class="db-fill" :class="{ done: (deptTotals.leads_plan_pct || 0) >= 100 }" :style="{ width: Math.min(deptTotals.leads_plan_pct || 0, 100) + '%' }"></div></div>
            <div class="db-row">
              <span>Разговоры (факт / план)</span>
              <strong>{{ money(deptTotals.valid_conversations) }} / {{ money(deptTotals.calls_norm) }}
                <span :class="['badge', (deptTotals.calls_plan_pct || 0) >= 100 ? 'ok' : 'teal']">{{ fmtPct(deptTotals.calls_plan_pct) }}</span>
              </strong>
            </div>
            <div class="db-track"><div class="db-fill teal" :style="{ width: Math.min(deptTotals.calls_plan_pct || 0, 100) + '%' }"></div></div>
            <div class="db-foot">
              <span>Бонус кросс: <strong>{{ deptTotals.cross_deals }}</strong></span>
              <span>Оплат: <strong class="c-green">{{ deptTotals.paid_deals }}</strong> ({{ money(deptTotals.paid_amount) }} ₽)</span>
            </div>
          </div>
        </div>
      </template>
    </section>

    <section class="dp-card">
      <div class="dp-card-head">
        <div>
          <h3><i class="fas fa-table"></i> Годовой План / Факт по продуктам ({{ selectedYear }})</h3>
          <span class="dp-sub">Формат таблицы департамента · строки «Ивенты ТМ» и «Холод ТМ» редактируются прямо в ячейках · при нулевом факте показывается «—» вместо #DIV/0!</span>
        </div>
        <div class="dp-year-tools">
          <div class="dp-seg">
            <button @click="selectedYear = 2027; loadPlans()" :class="{ active: selectedYear === 2027 }">2027 (план)</button>
            <button @click="selectedYear = 2026; loadPlans()" :class="{ active: selectedYear === 2026 }">2026 (живой факт)</button>
          </div>
          <button @click="showAddForm = !showAddForm" class="dp-btn-prim">
            <i class="fas fa-plus"></i> Добавить продукт
          </button>
        </div>
      </div>

      <div v-if="showAddForm" class="dp-add-row">
        <input v-model="newProductName" @keyup.enter="addProductBlock" placeholder="Название продукта (например: КЦР, Доки, КЭДО)" class="dp-input" />
        <button @click="addProductBlock" class="dp-btn-prim" :disabled="!newProductName.trim()">Создать таблицу</button>
        <button @click="showAddForm = false" class="dp-btn-sec">Отмена</button>
      </div>

      <div v-if="plansLoading" class="dp-empty">Загрузка годовых таблиц…</div>
      <div v-else-if="!products.length" class="dp-empty">Нет таблиц продуктов на {{ selectedYear }} год.</div>

      <div v-else class="dp-blocks">
        <div v-for="prod in products" :key="prod.product_name" class="prod-sheet">
          <div class="ps-toolbar">
            <div>
              <strong>{{ selectedYear }} {{ prod.product_name }}</strong>
              <span class="dp-sub-inline">привязка факта: «{{ prod.canonical_group }}»</span>
            </div>
            <div class="ps-btns">
              <button v-if="dirtyProducts[prod.product_name]" @click="saveProductPlan(prod)" class="dp-btn-save" :disabled="savingProd === prod.product_name">
                <i class="fas fa-floppy-disk"></i> {{ savingProd === prod.product_name ? 'Сохранение…' : 'Сохранить план' }}
              </button>
              <button @click="deleteProductBlock(prod.product_name)" class="dp-btn-del" title="Удалить блок">
                <i class="fas fa-trash"></i>
              </button>
            </div>
          </div>

          <div class="dp-scroll">
            <table class="ps-table">
              <thead>
                <tr>
                  <th class="sticky-col">{{ selectedYear }} {{ prod.product_name }}</th>
                  <th v-for="(mn, idx) in MONTHS" :key="idx" class="num">{{ mn }}</th>
                  <th class="num year-col">ГОД</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td class="sticky-col">Ивенты ТМ</td>
                  <td v-for="m in prod.months" :key="'ev' + m.month" class="num edit-cell">
                    <input type="number" min="0" v-model.number="m.events_plan" @input="recalcProductRow(prod)" class="cell-num" />
                  </td>
                  <td class="num year-col"><strong>{{ money(prod.totals.events_plan) }}</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">Холод ТМ</td>
                  <td v-for="m in prod.months" :key="'cl' + m.month" class="num edit-cell">
                    <input type="number" min="0" v-model.number="m.cold_plan" @input="recalcProductRow(prod)" class="cell-num" />
                  </td>
                  <td class="num year-col"><strong>{{ money(prod.totals.cold_plan) }}</strong></td>
                </tr>
                <tr class="row-plan">
                  <td class="sticky-col"><strong>Итого план {{ prod.product_name }}</strong></td>
                  <td v-for="m in prod.months" :key="'tp' + m.month" class="num"><strong>{{ money(m.total_plan) }}</strong></td>
                  <td class="num year-col"><strong>{{ money(prod.totals.total_plan) }}</strong></td>
                </tr>
                <tr class="row-fact">
                  <td class="sticky-col"><strong>Итого факт {{ prod.product_name }}</strong></td>
                  <td v-for="m in prod.months" :key="'fl' + m.month" class="num c-blue"><strong>{{ money(m.fact_leads) }}</strong></td>
                  <td class="num year-col c-blue"><strong>{{ money(prod.totals.fact_leads) }}</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">% выполнения</td>
                  <td v-for="m in prod.months" :key="'pp' + m.month" class="num">{{ fmtPct(m.plan_pct) }}</td>
                  <td class="num year-col"><strong>{{ fmtPct(prod.totals.plan_pct) }}</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">кол-во оплат</td>
                  <td v-for="m in prod.months" :key="'pc' + m.month" class="num c-green">{{ money(m.paid_count) }}</td>
                  <td class="num year-col c-green"><strong>{{ money(prod.totals.paid_count) }}</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">сумма оплат</td>
                  <td v-for="m in prod.months" :key="'pa' + m.month" class="num c-green">{{ m.paid_amount ? money(Math.round(m.paid_amount)) : '0' }}</td>
                  <td class="num year-col c-green"><strong>{{ money(Math.round(prod.totals.paid_amount)) }} ₽</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">из лида в продажу</td>
                  <td v-for="m in prod.months" :key="'ls' + m.month" class="num">{{ fmtPct(m.lead_to_sale_pct) }}</td>
                  <td class="num year-col"><strong>{{ fmtPct(prod.totals.lead_to_sale_pct) }}</strong></td>
                </tr>
                <tr>
                  <td class="sticky-col">ср. чек</td>
                  <td v-for="m in prod.months" :key="'ac' + m.month" class="num">{{ fmtMoney(m.avg_check) }}</td>
                  <td class="num year-col"><strong>{{ fmtMoney(prod.totals.avg_check) }}</strong></td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.dp { width: 100%; display: flex; flex-direction: column; gap: 18px; font-family: var(--font, Arial, sans-serif); }
.dp-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.dp-head h2 { margin: 0 0 4px; font-size: 23px; display: flex; align-items: center; gap: 10px; color: var(--text, #182338); }
.dp-head h2 i { color: var(--accent, #4c6fff); }
.dp-head p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); }
.dp-actions { display: flex; gap: 10px; align-items: center; }
.dp-toast { padding: 7px 12px; border-radius: 8px; font-size: 12.5px; font-weight: 700; }
.dp-toast.ok { background: #e7f7ef; color: #0d7a4d; }
.dp-toast.err { background: #fdecec; color: #c93a3f; }
.dp-btn-exp { background: var(--success, #0fa968); color: #fff; border: none; padding: 9px 15px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; }
.dp-btn-prim { background: var(--accent, #4c6fff); color: #fff; border: none; padding: 8px 14px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; }
.dp-btn-sec { background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); padding: 8px 14px; border-radius: 9px; font-weight: 700; font-size: 13px; cursor: pointer; }
.dp-btn-save { background: #0fa968; color: #fff; border: none; padding: 6px 12px; border-radius: 7px; font-weight: 700; font-size: 12px; cursor: pointer; }
.dp-btn-del { background: #fdecec; color: #c93a3f; border: 1px solid #f8c9cb; padding: 6px 9px; border-radius: 7px; cursor: pointer; font-size: 12px; }
.dp-card { background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 18px 20px; box-shadow: 0 4px 20px rgba(24,35,56,.05); }
.dp-card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; }
.dp-card-head h3 { margin: 0 0 3px; font-size: 16px; display: flex; align-items: center; gap: 9px; }
.dp-card-head h3 i { color: var(--accent, #4c6fff); }
.dp-sub { font-size: 12px; color: var(--text-muted, #68758c); }
.dp-sub-inline { font-size: 11.5px; color: var(--text-muted, #68758c); margin-left: 10px; }
.dp-month-bar { display: flex; gap: 6px; align-items: center; }
.dp-mbtn { width: 34px; height: 36px; border: 1px solid var(--border, #e4e9f2); background: #fff; border-radius: 8px; cursor: pointer; }
.dp-input { padding: 8px 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; font-size: 13px; background: #fff; }
.dp-input.picker { border-color: var(--accent, #4c6fff); background: #f5f8ff; font-weight: 700; }

.dp-dept-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: 14px; }
.dept-box { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 12px; padding: 14px 16px; display: flex; flex-direction: column; gap: 8px; }
.dept-box.total-box { background: #f3f7ff; border-color: #c7d4ff; border-left: 4px solid var(--accent, #4c6fff); }
.db-top { display: flex; justify-content: space-between; align-items: center; font-size: 14px; margin-bottom: 2px; }
.db-cnt { font-size: 11px; font-weight: 700; background: #e8ecf3; padding: 2px 8px; border-radius: 999px; color: #475569; }
.db-cnt.total { background: #dbe4ff; color: #3a59e8; }
.db-row { display: flex; justify-content: space-between; align-items: center; font-size: 12.5px; color: var(--text, #182338); }
.db-track { width: 100%; height: 8px; background: #e2e8f0; border-radius: 5px; overflow: hidden; }
.db-fill { height: 100%; background: linear-gradient(90deg, var(--accent, #4c6fff), #7b93ff); border-radius: 5px; }
.db-fill.done { background: linear-gradient(90deg, #12b376, #34d399); }
.db-fill.teal { background: linear-gradient(90deg, #0e9aa7, #2dd4bf); }
.db-foot { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-muted, #68758c); border-top: 1px dashed #d5dbe8; padding-top: 8px; margin-top: 4px; }

.dp-year-tools { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.dp-seg { display: inline-flex; gap: 4px; background: #f1f4f9; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; padding: 3px; }
.dp-seg button { border: none; background: transparent; padding: 6px 12px; border-radius: 7px; font-size: 12px; font-weight: 700; color: var(--text-muted, #68758c); cursor: pointer; }
.dp-seg button.active { background: #fff; color: var(--accent, #4c6fff); box-shadow: 0 1px 4px rgba(0,0,0,.08); }
.dp-add-row { display: flex; gap: 8px; margin-bottom: 14px; flex-wrap: wrap; }
.dp-add-row .dp-input { flex: 1; min-width: 240px; }

.dp-blocks { display: flex; flex-direction: column; gap: 22px; }
.prod-sheet { border: 1px solid #d5dbe8; border-radius: 12px; overflow: hidden; }
.ps-toolbar { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: #f8fafc; border-bottom: 1px solid #e2e8f0; gap: 10px; flex-wrap: wrap; }
.ps-btns { display: flex; gap: 8px; align-items: center; }
.dp-scroll { width: 100%; overflow-x: auto; }
.ps-table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 980px; }
.ps-table th, .ps-table td { padding: 7px 9px; border-bottom: 1px solid #eef1f6; font-size: 12.5px; white-space: nowrap; }
.ps-table thead th { background: #1e3a5f; color: #fff; font-weight: 700; font-size: 11.5px; text-transform: uppercase; }
.ps-table th.sticky-col { position: sticky; left: 0; z-index: 4; background: #1e3a5f; text-align: left; min-width: 175px; }
.ps-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #fff; font-weight: 500; box-shadow: 2px 0 5px -2px rgba(0,0,0,.08); }
.num { text-align: right; font-variant-numeric: tabular-nums; }
.year-col { background: #f4f7ff; font-weight: 700; border-left: 2px solid #cbd5e1; }
.ps-table thead th.year-col { background: #162d4c; color: #fff; border-left-color: #334e75; }
.row-plan td { background: #f8fafc; } .row-plan td.sticky-col { background: #f8fafc; }
.row-fact td { background: #f4f8ff; } .row-fact td.sticky-col { background: #f4f8ff; }
.edit-cell { padding: 4px 5px !important; }
.cell-num { width: 58px; padding: 4px 6px; border: 1px solid #dce3f0; border-radius: 5px; text-align: right; font-size: 12px; font-family: inherit; background: #fff; }
.cell-num:focus { outline: none; border-color: var(--accent, #4c6fff); background: #f5f8ff; }
.badge { display: inline-block; padding: 2px 6px; border-radius: 5px; font-size: 11px; font-weight: 700; margin-left: 5px; }
.badge.ok { background: #e7f7ef; color: #0d7a4d; } .badge.blue { background: #eef2ff; color: #3a59e8; } .badge.teal { background: #e8f8f5; color: #117a65; }
.c-blue { color: #3b66f5; } .c-green { color: #0fa968; }
.dp-empty { text-align: center; padding: 24px; color: var(--text-muted, #68758c); }
</style>