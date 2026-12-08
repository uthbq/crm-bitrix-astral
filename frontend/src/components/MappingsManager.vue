<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { API } from '../api';

const props = defineProps<{ canSync: boolean }>();

const status = ref<any>({ roles: [], gaps: [], provisional: [] });
const rows = ref<any[]>([]);
const dict = ref<any>({ leadStatuses: [], dealStages: [], categories: [], sources: [] });
const fields = ref<Record<string, any[]>>({ lead: [], deal: [] });
const audit = ref<any[]>([]);
const showAudit = ref(false);
const activeRole = ref('lead_import');
const pick = ref({ code: '', match_value: '', note: '' });
const busy = ref(false);
const msg = ref<{ text: string; type: 'ok' | 'err' } | null>(null);

const role = computed(() => status.value.roles.find((r: any) => r.role === activeRole.value));
const roleRows = computed(() => rows.value.filter(r => r.role === activeRole.value));
const configuredCount = computed(() => status.value.roles.filter((r: any) => r.configured > 0).length);

const options = computed(() => {
  const r = role.value; if (!r) return [];
  if (r.kind === 'status') return (dict.value.leadStatuses || []).map((s: any) => ({
    code: s.id, title: `${s.name || s.id}${s.semantic ? ' · ' + s.semantic : ''}`
  }));
  if (r.kind === 'stage') return (dict.value.dealStages || []).map((s: any) => ({
    code: s.id, title: `${s.name || s.id} · воронка ${s.category_id}`
  }));
  if (r.kind === 'source') return (dict.value.sources || []).map((s: any) => ({
    code: s.id, title: `${s.name || s.id} · ${s.id}`
  }));
  return (fields.value[r.entity] || []).map((f: any) => ({
    code: f.code, title: `${f.title || f.code} · ${f.code}`
  }));
});

const fieldValueHints = computed<string[]>(() => {
  const r = role.value;
  if (!r || r.kind !== 'field' || !pick.value.code) return [];
  const f = (fields.value[r.entity] || []).find((x: any) => x.code === pick.value.code);
  if (!f?.values) return [];
  if (Array.isArray(f.values)) {
    return f.values.map((v: any) => (typeof v === 'string' ? v : (v?.value || v?.name || ''))).filter(Boolean);
  }
  if (typeof f.values === 'object') {
    return Object.values(f.values).map((v: any) => String(v || '')).filter(Boolean);
  }
  return [];
});

const say = (text: string, type: 'ok' | 'err' = 'ok') => { msg.value = { text, type }; };

const load = async () => {
  const [s, m, d, fl, fd] = await Promise.all([
    fetch(`${API}/mappings/status`), fetch(`${API}/mappings`), fetch(`${API}/b24/dictionaries`),
    fetch(`${API}/b24/fields?entity=lead`), fetch(`${API}/b24/fields?entity=deal`)
  ]);
  if (s.ok) status.value = await s.json();
  if (m.ok) rows.value = await m.json();
  if (d.ok) dict.value = await d.json();
  if (fl.ok) fields.value.lead = await fl.json();
  if (fd.ok) fields.value.deal = await fd.json();
};

const loadAudit = async () => {
  const res = await fetch(`${API}/audit-log`);
  if (res.ok) audit.value = await res.json();
  showAudit.value = true;
};

const save = async () => {
  if (!pick.value.code) return;
  busy.value = true; msg.value = null;
  const opt = options.value.find((o: any) => o.code === pick.value.code);
  const res = await fetch(`${API}/mappings`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      role: activeRole.value, source_code: pick.value.code,
      source_title: opt?.title || pick.value.code,
      match_value: pick.value.match_value, note: pick.value.note
    })
  });
  const data = await res.json();
  busy.value = false;
  if (!res.ok) return say(data.error || 'Ошибка сохранения', 'err');
  pick.value = { code: '', match_value: '', note: '' };
  await load();
  say('Соответствие сохранено. Нажмите «Пересчитать агрегаты», чтобы метрики обновились.');
};

const remove = async (id: number) => {
  if (!confirm('Удалить соответствие? Метрика вернётся к эвристике или станет недоступной.')) return;
  const res = await fetch(`${API}/mappings/${id}`, { method: 'DELETE' });
  if (res.ok) { await load(); say('Соответствие удалено'); }
  else say((await res.json()).error || 'Ошибка удаления', 'err');
};

const refreshDict = async () => {
  busy.value = true; say('Обновляю справочники из Битрикс24…');
  const res = await fetch(`${API}/sync-dictionaries`);
  const data = await res.json();
  await load(); busy.value = false;
  if (res.ok) say(`Загружено: ${data.dictionaries} записей справочников, ${data.fields} описаний полей`);
  else say(data.error || 'Ошибка обновления', 'err');
};

const recalc = async () => {
  busy.value = true; say('Пересчёт агрегатов…');
  const res = await fetch(`${API}/calculate-daily-stats`);
  busy.value = false;
  if (res.ok) { await load(); say('Агрегаты пересчитаны по новым соответствиям'); }
  else say((await res.json()).error || 'Ошибка пересчёта', 'err');
};

const actionLabel = (a: string) =>
  ({ create: 'создано', update: 'изменено', delete: 'удалено', upsert: 'сохранено' } as any)[a] || a;

onMounted(load);
</script>

<template>
  <div class="mp">
    <div class="mp-head">
      <div>
        <h2><i class="fas fa-diagram-project"></i> Соответствия полей и статусов</h2>
        <p>
          Что в Битрикс24 означает «импорт», «качественный лид», «передача», источники ТМ, метка ТМ и поля ЛПР.
          Настраивается здесь, без правки кода.
        </p>
      </div>
      <div class="mp-actions">
        <button class="mp-btn" @click="loadAudit"><i class="fas fa-clock-rotate-left"></i> Журнал изменений</button>
        <button class="mp-btn" @click="refreshDict" :disabled="busy || !props.canSync">
          <i class="fas fa-cloud-arrow-down"></i> Обновить справочники
        </button>
        <button class="mp-btn primary" @click="recalc" :disabled="busy || !props.canSync">
          <i class="fas fa-arrows-rotate"></i> Пересчитать агрегаты
        </button>
      </div>
    </div>

    <div v-if="!props.canSync" class="mp-note">
      Обновление справочников и пересчёт доступны только директору. Просмотр и настройка соответствий — вам тоже.
    </div>

    <div v-if="msg" :class="['mp-msg', msg.type]">{{ msg.text }}</div>

    <div class="mp-summary">
      <span class="mp-chip ok"><i class="fas fa-circle-check"></i> Настроено ролей: {{ configuredCount }} из {{ status.roles.length }}</span>
      <span v-if="status.gaps?.length" class="mp-chip warn">
        <i class="fas fa-triangle-exclamation"></i> Не заданы обязательные: {{ status.gaps.length }}
      </span>
      <span class="mp-chip gray">
        <i class="fas fa-database"></i> Статусов: {{ dict.leadStatuses?.length || 0 }} · Стадий: {{ dict.dealStages?.length || 0 }}
        · Источников: {{ dict.sources?.length || 0 }} · Полей: {{ (fields.lead?.length || 0) + (fields.deal?.length || 0) }}
      </span>
    </div>

    <div v-if="status.provisional?.length" class="mp-warn">
      <strong><i class="fas fa-circle-exclamation"></i> Метрики, которые пока НЕ считаются согласованными:</strong>
      <ul>
        <li v-for="p in status.provisional" :key="p.metric"><b>{{ p.metric }}</b> — {{ p.reason }}</li>
      </ul>
      <span class="mp-warn-foot">
        По ТЗ недоступные данные не подменяются нулями. После настройки соответствий часть предупреждений уйдёт.
      </span>
    </div>

    <div class="mp-body">
      <aside class="mp-roles">
        <button v-for="r in status.roles" :key="r.role"
                :class="['mp-role', { active: r.role === activeRole }]"
                @click="activeRole = r.role; pick.code = ''; pick.match_value = ''">
          <span class="mp-role-label">{{ r.label }}</span>
          <span :class="['tag', r.mode]">
            {{ r.mode === 'mapping' ? r.configured : (r.mode === 'heuristic' ? 'эвристика' : 'нет') }}
          </span>
        </button>
      </aside>

      <section class="mp-panel" v-if="role">
        <h3>{{ role.label }}</h3>
        <p class="hint">{{ role.hint }}</p>
        <p class="hint">Сущность: <b>{{ role.entity }}</b> · тип: <b>{{ role.kind }}</b>
          <span v-if="role.required" class="req">обязательное</span>
        </p>

        <div class="mp-form">
          <select v-model="pick.code">
            <option value="">— выберите код из Битрикс24 —</option>
            <option v-for="o in options" :key="o.code" :value="o.code">{{ o.title }}</option>
          </select>
          <input
            v-if="role.kind === 'field'"
            v-model="pick.match_value"
            list="mp-field-values"
            placeholder="Значение списка (напр. Да) — необязательно"
          />
          <datalist id="mp-field-values">
            <option v-for="v in fieldValueHints" :key="v" :value="v" />
          </datalist>
          <input v-model="pick.note" placeholder="Комментарий" />
          <button class="mp-btn primary" @click="save" :disabled="busy || !pick.code">
            <i class="fas fa-plus"></i> Добавить
          </button>
        </div>
        <p v-if="!options.length" class="hint">Справочник пуст — нажмите «Обновить справочники».</p>

        <table class="mp-table">
          <thead><tr><th>Код</th><th>Название</th><th>Значение</th><th>Версия</th><th></th></tr></thead>
          <tbody>
            <tr v-if="!roleRows.length"><td colspan="5" class="empty">Соответствия не заданы</td></tr>
            <tr v-for="m in roleRows" :key="m.id">
              <td><code>{{ m.source_code }}</code></td>
              <td>{{ m.source_title || '—' }}</td>
              <td>{{ m.match_value || '—' }}</td>
              <td><span class="ver">v.{{ m.rule_version }}</span></td>
              <td><button class="del" @click="remove(m.id)"><i class="fas fa-trash"></i></button></td>
            </tr>
          </tbody>
        </table>
      </section>
    </div>

    <div v-if="showAudit" class="mp-audit">
      <div class="mp-audit-head">
        <h3><i class="fas fa-clock-rotate-left"></i> Журнал изменений справочников и правил</h3>
        <button class="mp-btn" @click="showAudit = false">Скрыть</button>
      </div>
      <table class="mp-table">
        <thead><tr><th>Когда (UTC)</th><th>Кто (ID)</th><th>Что</th><th>Объект</th><th>Запись</th></tr></thead>
        <tbody>
          <tr v-if="!audit.length"><td colspan="5" class="empty">Изменений пока нет</td></tr>
          <tr v-for="a in audit.slice(0, 30)" :key="a.id">
            <td>{{ a.ts }}</td><td>{{ a.user_id ?? '—' }}</td>
            <td>{{ actionLabel(a.action) }}</td><td>{{ a.entity }}</td><td>{{ a.entity_id }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style scoped>
.mp { width: 100%; font-family: var(--font, Arial, sans-serif); }
.mp-head { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; align-items: center; border-bottom: 2px solid #f0f2f8; padding-bottom: 15px; margin-bottom: 15px; }
.mp-head h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 5px; font-size: 24px; color: var(--text, #182338); }
.mp-head h2 i { color: var(--accent, #4c6fff); }
.mp-head p { margin: 0; font-size: 13px; color: var(--text-muted, #68758c); max-width: 640px; line-height: 1.5; }
.mp-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.mp-btn { display: inline-flex; align-items: center; gap: 7px; padding: 9px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: #f4f6fb; cursor: pointer; font: inherit; font-size: 13px; font-weight: 600; color: var(--text, #182338); }
.mp-btn.primary { background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; border-color: transparent; }
.mp-btn:disabled { opacity: .55; cursor: not-allowed; }
.mp-note { font-size: 12px; color: var(--text-muted, #68758c); background: #f8f9fc; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 10px 14px; margin-bottom: 12px; }
.mp-msg { padding: 11px 15px; border-radius: 10px; font-size: 13px; font-weight: 600; margin-bottom: 12px; }
.mp-msg.ok { background: #e7f7ef; color: var(--success, #0fa968); border: 1px solid #b8e6cf; }
.mp-msg.err { background: #fdecec; color: var(--danger, #e5484d); border: 1px solid #f8c9cb; }
.mp-summary { display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 14px; }
.mp-chip { display: inline-flex; align-items: center; gap: 7px; font-size: 12px; font-weight: 600; padding: 7px 12px; border-radius: 8px; }
.mp-chip.ok { background: #e7f7ef; color: var(--success, #0fa968); border: 1px solid #b8e6cf; }
.mp-chip.warn { background: #fff8ec; color: #c05621; border: 1px solid #f7dcae; }
.mp-chip.gray { background: #f4f6fb; color: var(--text-muted, #68758c); border: 1px solid var(--border, #e4e9f2); }
.mp-warn { background: #fff8ec; border: 1px solid #f7dcae; color: #c05621; padding: 14px 18px; border-radius: 12px; font-size: 13px; margin-bottom: 18px; }
.mp-warn ul { margin: 8px 0 6px; padding-left: 20px; line-height: 1.7; }
.mp-warn-foot { font-size: 12px; opacity: .85; }
.mp-body { display: flex; gap: 18px; flex-wrap: wrap; align-items: flex-start; }
.mp-roles { width: 290px; display: flex; flex-direction: column; gap: 6px; }
.mp-role { display: flex; justify-content: space-between; align-items: center; gap: 8px; text-align: left; background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 10px; padding: 11px 13px; cursor: pointer; font: inherit; font-size: 13px; color: var(--text, #182338); }
.mp-role.active { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.12); }
.mp-role-label { font-weight: 600; }
.tag { font-size: 11px; padding: 2px 8px; border-radius: 6px; background: #f4f6fb; white-space: nowrap; }
.tag.mapping { background: #e7f7ef; color: var(--success, #0fa968); }
.tag.heuristic { background: #fff4e5; color: #c05621; }
.tag.none { background: #fdecec; color: var(--danger, #e5484d); }
.mp-panel { flex: 1; min-width: 340px; background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 20px 22px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.07)); }
.mp-panel h3 { margin: 0 0 6px; font-size: 17px; color: var(--text, #182338); }
.hint { margin: 0 0 8px; font-size: 12px; color: var(--text-muted, #68758c); line-height: 1.5; }
.req { background: #fdecec; color: var(--danger, #e5484d); padding: 2px 7px; border-radius: 5px; font-size: 10px; font-weight: 700; margin-left: 6px; }
.mp-form { display: flex; gap: 8px; flex-wrap: wrap; margin: 14px 0; }
.mp-form select, .mp-form input { flex: 1; min-width: 180px; padding: 10px 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; font: inherit; font-size: 13px; outline: none; background: var(--surface, #fff); color: var(--text, #182338); }
.mp-form select:focus, .mp-form input:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.mp-table { width: 100%; border-collapse: collapse; }
.mp-table th, .mp-table td { padding: 10px 11px; border-bottom: 1px solid #eef1f6; font-size: 13px; text-align: left; color: var(--text, #182338); }
.mp-table th { background: #f6f8fc; font-size: 11px; text-transform: uppercase; color: var(--text-muted, #68758c); letter-spacing: .04em; }
.empty { text-align: center; color: var(--text-muted, #68758c); padding: 20px; }
.del { background: #fdecec; color: var(--danger, #e5484d); border: 1px solid #f8c9cb; border-radius: 8px; padding: 5px 9px; cursor: pointer; font-size: 12px; }
.ver { background: #f4ecf7; color: #7d3c98; padding: 2px 7px; border-radius: 5px; font-size: 11px; font-weight: 700; }
code { background: #f4f6fb; padding: 2px 6px; border-radius: 4px; font-size: 12px; }
.mp-audit { margin-top: 20px; background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 18px 20px; }
.mp-audit-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; }
.mp-audit-head h3 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 9px; }
@media (max-width: 768px) { .mp-roles { width: 100%; } .mp-panel { min-width: 100%; } }
</style>