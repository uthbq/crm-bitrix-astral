<script setup lang="ts">
import { ref, computed, onMounted, onUnmounted } from 'vue';
const props = defineProps<{ canControl: boolean; canApprove: boolean }>();
const API = 'http://localhost:3000/api';

const auto = ref<any>(null);
const dd = ref<any>(null);
const sug = ref<any>({ mappings: [], base_products: [], decided: [], roles: [] });
const loading = ref(false);
const busy = ref(false);
const msg = ref<{ text: string; type: 'ok' | 'err' } | null>(null);
const minConfidence = ref(0.85);
let timer: any = null;

const say = (text: string, type: 'ok' | 'err' = 'ok') => {
  msg.value = { text, type };
  setTimeout(() => { if (msg.value?.text === text) msg.value = null; }, 6000);
};

const quotaPct = computed(() => {
  if (!dd.value?.daily_limit) return 0;
  return Math.min(100, Math.round((dd.value.used_today / dd.value.daily_limit) * 100));
});
const enrichPct = computed(() => {
  if (!dd.value?.total_inn) return 0;
  return Math.round((dd.value.enriched / dd.value.total_inn) * 100);
});
const phaseLabel = computed(() => ({
  idle: 'Ожидание', names: 'Названия ОКВЭД', enrich: 'Обогащение ИНН',
  waiting: 'Квота выбрана — ждём полночи МСК', no_token: 'Нет DADATA_TOKEN'
} as any)[auto.value?.phase] || '—');
const priorityLabel = (p: number) => ({
  1: 'Лиды в работе', 2: 'Сделки с деньгами', 3: 'Сделки в работе', 4: 'Остальная база'
} as any)[p] || `Приоритет ${p}`;
const roleLabel = (role: string) =>
  sug.value.roles?.find((r: any) => r.role === role)?.label || role;
const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const pct = (v: any) => Math.round((Number(v) || 0) * 100);
const fmt = (s: string | null) => {
  if (!s) return '—';
  const d = new Date(s);
  return isNaN(d.getTime()) ? '—' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
};

const load = async (silent = false) => {
  if (!silent) loading.value = true;
  try {
    const [a, s] = await Promise.all([fetch(`${API}/autopilot`), fetch(`${API}/suggestions`)]);
    if (a.ok) { const d = await a.json(); auto.value = d.autopilot; dd.value = d.dadata; }
    if (s.ok) sug.value = await s.json();
  } catch { if (!silent) say('Нет связи с сервером', 'err'); }
  finally { loading.value = false; }
};

const control = async (action: string) => {
  busy.value = true;
  const res = await fetch(`${API}/autopilot/${action}`, { method: 'POST' });
  const data = await res.json();
  busy.value = false;
  if (!res.ok) return say(data.error || 'Ошибка', 'err');
  auto.value = data;
  say(action === 'pause' ? 'Автопилот на паузе' : action === 'resume' ? 'Автопилот возобновлён' : 'Проход запущен');
  setTimeout(() => load(true), 2000);
};

const decide = async (kind: string, id: number, action: string) => {
  busy.value = true;
  const res = await fetch(`${API}/suggestions/${kind}/${id}/${action}`, { method: 'POST' });
  const data = await res.json();
  busy.value = false;
  if (!res.ok) return say(data.error || 'Ошибка', 'err');
  await load(true);
  say(data.message || 'Готово');
};

const applyConfident = async () => {
  if (!confirm(`Применить все соответствия с уверенностью ≥ ${pct(minConfidence.value)}%? Формулы метрик изменятся.`)) return;
  busy.value = true;
  const res = await fetch(`${API}/suggestions/apply-confident`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ min_confidence: minConfidence.value })
  });
  const data = await res.json();
  busy.value = false;
  if (!res.ok) return say(data.error || 'Ошибка', 'err');
  await load(true);
  say(data.message || 'Применено');
};

const recalc = async () => {
  busy.value = true;
  const res = await fetch(`${API}/calculate-daily-stats`);
  busy.value = false;
  say(res.ok ? 'Агрегаты пересчитаны по новым правилам' : 'Ошибка пересчёта', res.ok ? 'ok' : 'err');
};

onMounted(() => { load(); timer = setInterval(() => load(true), 15000); });
onUnmounted(() => clearInterval(timer));
</script>

<template>
  <div class="ap">
    <div class="ap-head">
      <div>
        <h2><i class="fas fa-robot"></i> Обогащение и автоподбор</h2>
        <p>Автопилот сам добирает дневную квоту Dadata. Соответствия и продукты баз подбираются автоматически — утверждает человек.</p>
      </div>
      <div class="ap-actions">
        <button class="ap-btn" @click="load()" :disabled="loading"><i class="fas fa-rotate"></i> Обновить</button>
        <button class="ap-btn primary" @click="recalc" :disabled="busy || !props.canControl">
          <i class="fas fa-arrows-rotate"></i> Пересчитать агрегаты
        </button>
      </div>
    </div>

    <div v-if="msg" :class="['ap-msg', msg.type]">{{ msg.text }}</div>

    <div class="ap-card" v-if="auto && dd">
      <div class="ap-card-head">
        <h3><i class="fas fa-gauge-high"></i> Автопилот Dadata</h3>
        <span :class="['ap-phase', auto.paused ? 'paused' : (auto.phase === 'waiting' ? 'wait' : 'run')]">
          {{ auto.paused ? 'На паузе' : phaseLabel }}
        </span>
      </div>

      <div class="ap-quota">
        <div class="ap-quota-head">
          <span>Квота на {{ dd.day }}</span>
          <strong>{{ dd.used_today }} / {{ dd.daily_limit }}</strong>
        </div>
        <div class="ap-track"><div class="ap-fill" :style="{ width: quotaPct + '%' }"></div></div>
        <div class="ap-quota-foot">
          <span>Осталось сегодня: <strong>{{ dd.left_today }}</strong></span>
          <span v-if="auto.next_run_at">Следующий проход: {{ fmt(auto.next_run_at) }}</span>
        </div>
      </div>

      <div class="ap-kpis">
        <div class="ap-kpi">
          <span>Компаний обогащено</span>
          <strong>{{ dd.enriched }} / {{ dd.total_inn }}</strong>
          <div class="ap-mini"><div class="ap-mini-fill" :style="{ width: enrichPct + '%' }"></div></div>
          <small>{{ enrichPct }}% базы</small>
        </div>
        <div class="ap-kpi">
          <span>Осталось в очереди</span>
          <strong>{{ dd.pending }}</strong>
          <small>≈ {{ dd.days_to_finish }} дн. при текущей квоте</small>
        </div>
        <div class="ap-kpi">
          <span>Названия ОКВЭД</span>
          <strong>{{ dd.okved_named }} / {{ dd.okved_codes }}</strong>
          <small>1 запрос = 1 код, разово</small>
        </div>
        <div class="ap-kpi">
          <span>ЛПР известен</span>
          <strong>{{ dd.with_lpr }}</strong>
          <small>часовой пояс: {{ dd.with_timezone }}</small>
        </div>
      </div>

      <div class="ap-prio">
        <span class="ap-prio-title">Очередь по приоритетам:</span>
        <span v-for="p in dd.pending_by_priority" :key="p.priority" class="ap-chip">
          {{ priorityLabel(p.priority) }} — <strong>{{ p.cnt }}</strong>
        </span>
        <span v-if="dd.not_found" class="ap-chip muted">Не найдено в ЕГРЮЛ: {{ dd.not_found }} (не ретраим)</span>
      </div>

      <div class="ap-controls" v-if="props.canControl">
        <button class="ap-btn" @click="control('pause')" :disabled="busy || auto.paused">
          <i class="fas fa-pause"></i> Пауза
        </button>
        <button class="ap-btn" @click="control('resume')" :disabled="busy || !auto.paused">
          <i class="fas fa-play"></i> Возобновить
        </button>
        <button class="ap-btn" @click="control('run-now')" :disabled="busy">
          <i class="fas fa-bolt"></i> Проход сейчас
        </button>
        <span class="ap-muted">Пачка {{ auto.batch }} ИНН · пауза {{ auto.pause_ms }} мс · TTL {{ dd.ttl_active_days }}/{{ dd.ttl_idle_days }} дн.</span>
      </div>
      <div v-else class="ap-note">Управлять автопилотом может только директор.</div>

      <div v-if="auto.lastError" class="ap-err-line">Последняя ошибка: {{ auto.lastError }}</div>

      <div class="ap-unavail">
        <strong><i class="fas fa-circle-info"></i> Тариф не отдаёт:</strong>
        <span v-for="u in dd.unavailable" :key="u" class="ap-chip muted">{{ u }}</span>
      </div>
    </div>

    <div class="ap-card">
      <div class="ap-card-head">
        <h3><i class="fas fa-wand-magic-sparkles"></i> Предложения соответствий</h3>
        <div class="ap-bulk" v-if="props.canControl">
          <select v-model.number="minConfidence" class="ap-select">
            <option :value="0.9">≥ 90%</option>
            <option :value="0.85">≥ 85%</option>
            <option :value="0.8">≥ 80%</option>
            <option :value="0.7">≥ 70%</option>
          </select>
          <button class="ap-btn primary" @click="applyConfident" :disabled="busy || !sug.mappings.length">
            <i class="fas fa-check-double"></i> Применить уверенные
          </button>
        </div>
      </div>
      <p class="ap-note">
        Система находит кандидатов по названиям статусов, стадий и полей Битрикс24.
        Применение меняет формулы метрик, поэтому решает человек. Каждое решение пишется в журнал.
      </p>
      <div class="ap-scroll">
        <table class="ap-table">
          <thead>
            <tr><th>Что означает</th><th>Код в Битрикс24</th><th>Уверенность</th><th>Почему предложено</th><th style="width:150px;"></th></tr>
          </thead>
          <tbody>
            <tr v-if="!sug.mappings.length"><td colspan="5" class="ap-empty">Новых предложений нет — всё либо утверждено, либо отклонено</td></tr>
            <tr v-for="m in sug.mappings" :key="m.id">
              <td><strong>{{ roleLabel(m.role) }}</strong><br><span class="ap-muted">{{ m.entity }} · {{ m.source_kind }}</span></td>
              <td><code>{{ m.source_code }}</code><br><span class="ap-muted">{{ m.source_title }}</span></td>
              <td>
                <div class="ap-conf"><div class="ap-conf-fill" :style="{ width: pct(m.confidence) + '%' }"></div></div>
                <span class="ap-conf-num">{{ pct(m.confidence) }}%</span>
              </td>
              <td class="ap-reason">{{ m.reason }}</td>
              <td class="ap-row-actions">
                <button class="ap-ok" @click="decide('mapping', m.id, 'apply')" :disabled="busy || !props.canApprove">Применить</button>
                <button class="ap-no" @click="decide('mapping', m.id, 'dismiss')" :disabled="busy || !props.canApprove">Отклонить</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="ap-card">
      <h3><i class="fas fa-box"></i> Основной продукт баз — предложения</h3>
      <p class="ap-note">Продукт, доминирующий по сумме товаров базы. После применения кросс-продажи базы пересчитываются сразу.</p>
      <div class="ap-scroll">
        <table class="ap-table">
          <thead>
            <tr><th>База</th><th>Продукт</th><th>Доля суммы</th><th>Основание</th><th style="width:150px;"></th></tr>
          </thead>
          <tbody>
            <tr v-if="!sug.base_products.length"><td colspan="5" class="ap-empty">Предложений нет — у всех баз с продажами продукт назначен</td></tr>
            <tr v-for="b in sug.base_products" :key="b.id">
              <td><strong>{{ b.base_name }}</strong></td>
              <td>{{ b.product_name }}</td>
              <td><span class="ap-badge purple">{{ pct(b.share) }}%</span></td>
              <td class="ap-reason">{{ b.reason }} · сделок {{ b.deals_count }}</td>
              <td class="ap-row-actions">
                <button class="ap-ok" @click="decide('base-product', b.id, 'apply')" :disabled="busy || !props.canApprove">Назначить</button>
                <button class="ap-no" @click="decide('base-product', b.id, 'dismiss')" :disabled="busy || !props.canApprove">Отклонить</button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="ap-card" v-if="sug.decided?.length">
      <h3><i class="fas fa-clock-rotate-left"></i> Последние решения</h3>
      <div class="ap-scroll ap-scroll-260">
        <table class="ap-table">
          <thead><tr><th>Когда</th><th>Что</th><th>Код</th><th>Решение</th><th>Кто (ID)</th></tr></thead>
          <tbody>
            <tr v-for="d in sug.decided" :key="d.id">
              <td>{{ fmt(d.decided_at) }}</td>
              <td>{{ roleLabel(d.role) }}</td>
              <td><code>{{ d.source_code }}</code></td>
              <td><span :class="['ap-badge', d.status === 'applied' ? 'ok' : 'gray']">{{ d.status === 'applied' ? 'применено' : 'отклонено' }}</span></td>
              <td class="ap-muted">{{ d.decided_by ?? '—' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ap { width: 100%; font-family: var(--font, Arial, sans-serif); display: flex; flex-direction: column; gap: 18px; }
.ap-head { display: flex; justify-content: space-between; align-items: center; gap: 15px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 15px; }
.ap-head h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.ap-head h2 i { color: var(--accent, #4c6fff); }
.ap-head p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); max-width: 720px; line-height: 1.5; }
.ap-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.ap-btn { display: inline-flex; align-items: center; gap: 7px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600; color: var(--text, #182338); }
.ap-btn.primary { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; }
.ap-btn:disabled { opacity: .55; cursor: not-allowed; }
.ap-msg { padding: 11px 15px; border-radius: 10px; font-size: 13px; font-weight: 600; }
.ap-msg.ok { background: #e7f7ef; color: var(--success, #0fa968); border: 1px solid #b8e6cf; }
.ap-msg.err { background: #fdecec; color: var(--danger, #e5484d); border: 1px solid #f8c9cb; }
.ap-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 20px 22px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.07)); }
.ap-card h3 { display: flex; align-items: center; gap: 10px; margin: 0 0 12px; font-size: 16px; color: var(--text, #182338); }
.ap-card h3 i { color: var(--accent, #4c6fff); }
.ap-card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 12px; }
.ap-card-head h3 { margin: 0; }
.ap-phase { font-size: 12px; font-weight: 700; padding: 5px 11px; border-radius: 8px; }
.ap-phase.run { background: #e7f7ef; color: var(--success, #0fa968); }
.ap-phase.wait { background: #eef2ff; color: var(--accent, #4c6fff); }
.ap-phase.paused { background: #fff4e5; color: #c05621; }
.ap-quota { background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 14px 16px; margin-bottom: 14px; }
.ap-quota-head { display: flex; justify-content: space-between; font-size: 13px; margin-bottom: 8px; }
.ap-track { height: 12px; background: #e6eaf2; border-radius: 7px; overflow: hidden; }
.ap-fill { height: 100%; background: linear-gradient(90deg, var(--accent, #4c6fff), #7b93ff); border-radius: 7px; transition: width .4s; }
.ap-quota-foot { display: flex; justify-content: space-between; font-size: 12px; color: var(--text-muted, #68758c); margin-top: 7px; flex-wrap: wrap; gap: 8px; }
.ap-kpis { display: flex; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; }
.ap-kpi { flex: 1; min-width: 180px; background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; }
.ap-kpi span { font-size: 11px; text-transform: uppercase; font-weight: 700; color: var(--text-muted, #68758c); }
.ap-kpi strong { font-size: 20px; color: var(--text, #182338); }
.ap-kpi small { font-size: 11px; color: var(--text-muted, #68758c); }
.ap-mini { height: 6px; background: #e6eaf2; border-radius: 4px; overflow: hidden; }
.ap-mini-fill { height: 100%; background: var(--success, #0fa968); }
.ap-prio { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 14px; }
.ap-prio-title { font-size: 12px; font-weight: 700; color: var(--text-muted, #68758c); }
.ap-chip { font-size: 12px; padding: 5px 10px; border-radius: 7px; background: #f4f6fb; border: 1px solid var(--border, #e4e9f2); }
.ap-chip.muted { color: var(--text-muted, #68758c); }
.ap-controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.ap-muted { color: var(--text-muted, #68758c); font-size: 12px; }
.ap-note { font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; margin: 0 0 12px; }
.ap-err-line { margin-top: 10px; font-size: 12px; color: var(--danger, #e5484d); }
.ap-unavail { margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--border, #e4e9f2); display: flex; gap: 8px; flex-wrap: wrap; align-items: center; font-size: 12px; }
.ap-bulk { display: flex; gap: 8px; align-items: center; }
.ap-select { padding: 8px 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 9px; font: inherit; font-size: 13px; background: var(--surface, #fff); }
.ap-scroll { width: 100%; overflow-x: auto; }
.ap-scroll-260 { max-height: 260px; overflow-y: auto; }
.ap-table { width: 100%; border-collapse: collapse; min-width: 760px; }
.ap-table th, .ap-table td { padding: 10px 11px; border-bottom: 1px solid #eef1f6; font-size: 13px; text-align: left; vertical-align: top; }
.ap-table th { background: #f6f8fc; font-size: 11px; text-transform: uppercase; color: var(--text-muted, #68758c); position: sticky; top: 0; }
.ap-empty { text-align: center; color: var(--text-muted, #68758c); padding: 22px !important; }
.ap-reason { max-width: 320px; color: var(--text-muted, #68758c); font-size: 12px; }
.ap-conf { height: 7px; width: 90px; background: #e6eaf2; border-radius: 4px; overflow: hidden; display: inline-block; vertical-align: middle; }
.ap-conf-fill { height: 100%; background: linear-gradient(90deg, #f5a524, #0fa968); }
.ap-conf-num { font-size: 12px; font-weight: 700; margin-left: 7px; }
.ap-row-actions { display: flex; gap: 6px; }
.ap-ok { background: var(--success, #0fa968); color: #fff; border: none; border-radius: 8px; padding: 6px 10px; cursor: pointer; font-size: 12px; font-weight: 600; }
.ap-no { background: #f4f6fb; color: var(--text-muted, #68758c); border: 1px solid var(--border, #e4e9f2); border-radius: 8px; padding: 6px 10px; cursor: pointer; font-size: 12px; }
.ap-ok:disabled, .ap-no:disabled { opacity: .5; cursor: not-allowed; }
.ap-badge { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.ap-badge.ok { background: #e7f7ef; color: var(--success, #0fa968); }
.ap-badge.gray { background: #f4f6fb; color: var(--text-muted, #68758c); }
.ap-badge.purple { background: #f4ecf7; color: #7d3c98; }
code { background: #f4f6fb; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
</style>