<script setup lang="ts">
import { ref, reactive, computed, onMounted, watch } from 'vue';
import { API } from '../api';

const props = defineProps<{
  isDirector: boolean;
}>();

const PAGE_SIZE = 50;

const users = ref<any[]>([]);
const departments = ref<any[]>([]);
const bitrixUsers = ref<any[]>([]);
const loading = ref(true);
const bitrixLoading = ref(false);

const search = ref('');
const deptFilter = ref('');
const qualFilter = ref<'all' | 'missing' | 'leading' | 'ordinary'>('all');
const hideBots = ref(true);
const visibleLimit = ref(PAGE_SIZE);

const showAddPanel = ref(false);
const searchBitrix = ref('');
const showBitrixDropdown = ref(false);
const showNewUserPass = ref(false);
const creating = ref(false);
const newUser = reactive({
  login: '',
  password: '',
  role: 'MANAGER',
  bitrix_id: '' as string | number,
  qualification: 'обычный',
  department_id: '' as string | number
});

const passwordModalUser = ref<any>(null);
const newPasswordValue = ref('');
const showResetPass = ref(false);
const savingPass = ref(false);

const toast = ref<{ text: string; type: 'success' | 'error' } | null>(null);
let toastTimer: any = null;
const showToast = (text: string, type: 'success' | 'error' = 'success') => {
  toast.value = { text, type };
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.value = null; }, 4000);
};

watch([search, deptFilter, qualFilter, hideBots], () => { visibleLimit.value = PAGE_SIZE; });

const isBot = (u: any) => String(u.login || '').startsWith('system_bot_');

const realUsers = computed(() => users.value.filter(u => !isBot(u)));
const missingQualCount = computed(() =>
  realUsers.value.filter(u => u.role === 'MANAGER' && !u.qualification_confirmed).length
);
const leadingCount = computed(() =>
  realUsers.value.filter(u => u.qualification_confirmed && u.qualification === 'ведущий').length
);
const ordinaryCount = computed(() =>
  realUsers.value.filter(u => u.qualification_confirmed && u.qualification === 'обычный').length
);

const filteredUsers = computed(() => {
  const q = search.value.trim().toLowerCase();
  return users.value.filter(u => {
    if (hideBots.value && isBot(u)) return false;
    if (deptFilter.value === 'none' && u.department_id) return false;
    if (deptFilter.value && deptFilter.value !== 'none' && String(u.department_id || '') !== String(deptFilter.value)) return false;
    if (qualFilter.value === 'missing' && (u.role !== 'MANAGER' || u.qualification_confirmed)) return false;
    if (qualFilter.value === 'leading' && !(u.qualification_confirmed && u.qualification === 'ведущий')) return false;
    if (qualFilter.value === 'ordinary' && !(u.qualification_confirmed && u.qualification === 'обычный')) return false;
    if (q) {
      const hay = `${u.login || ''} ${u.bitrix_id || ''} ${u.department_name || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
});

const visibleUsers = computed(() => filteredUsers.value.slice(0, visibleLimit.value));

const availableRoles = computed(() => {
  const roles = [{ value: 'MANAGER', label: 'Менеджер' }];
  if (props.isDirector) {
    roles.push({ value: 'HEAD_OF_DEPT', label: 'Руководитель отдела' });
    roles.push({ value: 'DIRECTOR', label: 'Директор' });
  }
  return roles;
});

const roleLabel = (r: string) =>
  ({ MANAGER: 'Менеджер', HEAD_OF_DEPT: 'Руководитель отдела', DIRECTOR: 'Директор' } as any)[r] || r;

const filteredBitrixUsers = computed(() => {
  const q = searchBitrix.value.trim().toLowerCase();
  const list = q ? bitrixUsers.value.filter(u => u.name && u.name.toLowerCase().includes(q)) : bitrixUsers.value;
  return list.slice(0, 60);
});

const selectedBitrixUser = computed(() =>
  bitrixUsers.value.find(u => String(u.id) === String(newUser.bitrix_id)) || null
);

const transliterate = (text: string) => {
  const ru = 'А-а-Б-б-В-в-Г-г-Д-д-Е-е-Ё-ё-Ж-ж-З-з-И-и-Й-й-К-к-Л-л-М-м-Н-н-О-о-П-п-Р-р-С-с-Т-т-У-у-Ф-ф-Х-х-Ц-ц-Ч-ч-Ш-ш-Щ-щ-Ъ-ъ-Ы-ы-Ь-ь-Э-э-Ю-ю-Я-я'.split('-');
  const en = 'A-a-B-b-V-v-G-g-D-d-E-e-E-e-Zh-zh-Z-z-I-i-Y-y-K-k-L-l-M-m-N-n-O-o-P-p-R-r-S-s-T-t-U-u-F-f-Kh-kh-Ts-ts-Ch-ch-Sh-sh-Sch-sch---Y-y---E-e-Yu-yu-Ya-ya'.split('-');
  let res = '';
  for (let i = 0; i < text.length; i++) {
    const s = text.charAt(i), n = ru.indexOf(s);
    res += n >= 0 ? en[n] : s;
  }
  return res.toLowerCase().replace(/[^a-z0-9]/g, '.').replace(/\.+/g, '.').replace(/(^\.|\.$)/g, '');
};

const makePassword = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let p = '';
  for (let i = 0; i < 10; i++) p += chars[Math.floor(Math.random() * chars.length)];
  return p;
};

const loadData = async () => {
  loading.value = true;
  try {
    const url = props.isDirector ? `${API}/users?includeDirectors=true` : `${API}/users`;
    const [rUsers, rDepts] = await Promise.all([fetch(url), fetch(`${API}/departments`)]);
    if (rUsers.ok) users.value = await rUsers.json();
    if (rDepts.ok) departments.value = await rDepts.json();
  } catch {
    showToast('Не удалось загрузить список сотрудников', 'error');
  } finally {
    loading.value = false;
  }
};

const loadBitrixUsers = async () => {
  if (bitrixUsers.value.length > 0 || bitrixLoading.value) return;
  bitrixLoading.value = true;
  try {
    const res = await fetch(`${API}/bitrix-users`);
    if (res.ok) bitrixUsers.value = await res.json();
  } catch {
    showToast('Не удалось загрузить сотрудников из Битрикс24', 'error');
  } finally {
    bitrixLoading.value = false;
  }
};

const toggleAddPanel = () => {
  showAddPanel.value = !showAddPanel.value;
  if (showAddPanel.value) loadBitrixUsers();
};

const selectBitrixUser = (u: any) => {
  newUser.bitrix_id = u.id;
  searchBitrix.value = u.name;
  showBitrixDropdown.value = false;
  if (u.name) newUser.login = transliterate(u.name);
};

const clearBitrixUser = () => {
  newUser.bitrix_id = '';
  searchBitrix.value = '';
};

const hideBitrixDropdown = () => {
  setTimeout(() => { showBitrixDropdown.value = false; }, 160);
};

const createUser = async () => {
  if (!newUser.bitrix_id) return showToast('Выберите сотрудника из Битрикс24', 'error');
  if (!newUser.login.trim()) return showToast('Укажите логин', 'error');
  if (!newUser.password) return showToast('Укажите или сгенерируйте пароль', 'error');

  creating.value = true;
  try {
    const res = await fetch(`${API}/users`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bitrix_id: Number(newUser.bitrix_id),
        login: newUser.login.trim(),
        password: newUser.password,
        role: newUser.role,
        qualification: newUser.role === 'MANAGER' ? newUser.qualification : null,
        department_id: newUser.department_id || null
      })
    });
    const data = await res.json();
    if (res.ok) {
      showToast(`Сотрудник «${newUser.login.trim()}» создан`);
      newUser.login = '';
      newUser.password = '';
      newUser.role = 'MANAGER';
      newUser.bitrix_id = '';
      newUser.qualification = 'обычный';
      newUser.department_id = '';
      searchBitrix.value = '';
      showNewUserPass.value = false;
      showAddPanel.value = false;
      await loadData();
    } else {
      showToast(data.error || 'Ошибка создания', 'error');
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
  } finally {
    creating.value = false;
  }
};

const updateUserField = async (user: any, patch: Record<string, any>, successMsg: string) => {
  try {
    const res = await fetch(`${API}/users/${user.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch)
    });
    const data = await res.json();
    if (res.ok) {
      showToast(successMsg);
      await loadData();
    } else {
      showToast(data.error || 'Ошибка обновления', 'error');
      await loadData();
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
    await loadData();
  }
};

const onQualificationChange = (user: any, ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value;
  const qual = val === '' ? null : val;
  const label = qual === 'ведущий' ? 'Ведущий (59с)' : (qual === 'обычный' ? 'Обычный (45с)' : 'Сброшена');
  updateUserField(user, { qualification: qual }, `${user.login}: квалификация → ${label}. Статистика пересчитана.`);
};

const onDepartmentChange = (user: any, ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value;
  updateUserField(user, { department_id: val ? Number(val) : null }, `${user.login}: отдел обновлён`);
};

const onRoleUpdate = (user: any, ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value;
  updateUserField(user, { role: val }, `${user.login}: роль → ${roleLabel(val)}`);
};

const openPasswordModal = (user: any) => {
  passwordModalUser.value = user;
  newPasswordValue.value = '';
  showResetPass.value = false;
};

const saveNewPassword = async () => {
  if (!passwordModalUser.value) return;
  if (newPasswordValue.value.length < 4) return showToast('Пароль должен быть не короче 4 символов', 'error');
  savingPass.value = true;
  try {
    const res = await fetch(`${API}/users/${passwordModalUser.value.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: newPasswordValue.value })
    });
    const data = await res.json();
    if (res.ok) {
      showToast(`Пароль для «${passwordModalUser.value.login}» обновлён`);
      passwordModalUser.value = null;
      newPasswordValue.value = '';
    } else {
      showToast(data.error || 'Ошибка смены пароля', 'error');
    }
  } catch {
    showToast('Нет связи с сервером', 'error');
  } finally {
    savingPass.value = false;
  }
};

onMounted(loadData);
</script>

<template>
  <div class="um">
    <div class="um-header">
      <div>
        <h2><i class="fas fa-users"></i> Управление сотрудниками</h2>
        <p>Настройка квалификации (порог разговора 45 / 59 сек), отделов, ролей доступа и добавление новых учётных записей</p>
      </div>
      <div class="um-header-actions">
        <div v-if="toast" :class="['um-toast', toast.type]">
          <i :class="toast.type === 'success' ? 'fas fa-circle-check' : 'fas fa-circle-exclamation'"></i>
          {{ toast.text }}
        </div>
        <button @click="toggleAddPanel" :class="showAddPanel ? 'um-btn-secondary' : 'um-btn-primary'">
          <i :class="showAddPanel ? 'fas fa-xmark' : 'fas fa-user-plus'"></i>
          {{ showAddPanel ? 'Скрыть форму' : 'Добавить из Битрикс24' }}
        </button>
      </div>
    </div>

    <div class="um-chips">
      <button @click="qualFilter = 'all'" :class="['um-chip', { active: qualFilter === 'all' }]">
        Всего сотрудников: <strong>{{ realUsers.length }}</strong>
      </button>
      <button v-if="missingQualCount > 0" @click="qualFilter = 'missing'" :class="['um-chip warn', { active: qualFilter === 'missing' }]">
        <i class="fas fa-triangle-exclamation"></i> Без квалификации: <strong>{{ missingQualCount }}</strong>
      </button>
      <button @click="qualFilter = 'leading'" :class="['um-chip purple', { active: qualFilter === 'leading' }]">
        Ведущие (59с): <strong>{{ leadingCount }}</strong>
      </button>
      <button @click="qualFilter = 'ordinary'" :class="['um-chip blue', { active: qualFilter === 'ordinary' }]">
        Обычные (45с): <strong>{{ ordinaryCount }}</strong>
      </button>
    </div>

    <div v-if="showAddPanel" class="um-card um-add-card">
      <h3><i class="fas fa-user-plus"></i> Добавление сотрудника из Битрикс24</h3>
      <div class="um-add-grid">
        <div class="um-fg um-autocomplete">
          <label>1. Сотрудник Битрикс24</label>
          <input
            v-model="searchBitrix"
            @focus="showBitrixDropdown = true; loadBitrixUsers()"
            @blur="hideBitrixDropdown"
            placeholder="Начните вводить ФИО…"
            class="um-input"
          />
          <div v-if="showBitrixDropdown" class="um-dropdown">
            <div v-if="bitrixLoading" class="um-dd-empty">Загрузка из Битрикс24…</div>
            <template v-else>
              <div v-for="u in filteredBitrixUsers" :key="u.id"
                   @mousedown.prevent="selectBitrixUser(u)" class="um-dd-item">
                <span>{{ u.name }}</span>
                <span class="um-muted">ID {{ u.id }}</span>
              </div>
              <div v-if="filteredBitrixUsers.length === 0" class="um-dd-empty">Сотрудник не найден</div>
            </template>
          </div>
          <div v-if="selectedBitrixUser" class="um-selected-badge">
            Выбран: <strong>{{ selectedBitrixUser.name }}</strong> (ID {{ selectedBitrixUser.id }})
            <button @click="clearBitrixUser" class="um-x"><i class="fas fa-xmark"></i></button>
          </div>
        </div>

        <div class="um-fg">
          <label>2. Системный логин</label>
          <input v-model="newUser.login" placeholder="ivan.petrov" class="um-input" />
        </div>

        <div class="um-fg">
          <label>3. Временный пароль</label>
          <div class="um-pass-row">
            <input v-model="newUser.password" :type="showNewUserPass ? 'text' : 'password'" placeholder="Минимум 6 символов" class="um-input" />
            <button type="button" @click="showNewUserPass = !showNewUserPass" class="um-icon-btn" title="Показать/скрыть">
              <i :class="showNewUserPass ? 'fas fa-eye-slash' : 'fas fa-eye'"></i>
            </button>
            <button type="button" @click="newUser.password = makePassword(); showNewUserPass = true" class="um-icon-btn" title="Сгенерировать">
              <i class="fas fa-dice"></i>
            </button>
          </div>
        </div>

        <div class="um-fg">
          <label>4. Роль доступа</label>
          <select v-model="newUser.role" class="um-input">
            <option v-for="r in availableRoles" :key="r.value" :value="r.value">{{ r.label }}</option>
          </select>
        </div>

        <div class="um-fg">
          <label>5. Квалификация</label>
          <select v-model="newUser.qualification" :disabled="newUser.role !== 'MANAGER'" class="um-input">
            <option value="обычный">Обычный (45 сек)</option>
            <option value="ведущий">Ведущий (59 сек)</option>
          </select>
        </div>

        <div class="um-fg">
          <label>6. Отдел</label>
          <select v-model="newUser.department_id" class="um-input">
            <option value="">Без отдела</option>
            <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
          </select>
        </div>
      </div>

      <div class="um-add-footer">
        <button @click="createUser" class="um-btn-save" :disabled="creating || !newUser.bitrix_id">
          <i :class="creating ? 'fas fa-spinner fa-spin' : 'fas fa-check'"></i>
          {{ creating ? 'Сохранение…' : 'Сохранить сотрудника' }}
        </button>
      </div>
    </div>

    <div class="um-card">
      <div class="um-toolbar">
        <input v-model="search" placeholder="Поиск по логину, Bitrix ID или отделу…" class="um-input um-search" />
        <select v-model="deptFilter" class="um-input" style="max-width: 220px;">
          <option value="">Все отделы</option>
          <option value="none">Без отдела</option>
          <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
        </select>
        <label class="um-check">
          <input type="checkbox" v-model="hideBots" />
          <span>Скрыть system_bot_*</span>
        </label>
        <span class="um-muted" style="font-size: 12px; margin-left: auto;">
          Показано {{ visibleUsers.length }} из {{ filteredUsers.length }}
        </span>
      </div>

      <div v-if="loading" class="um-empty">Загрузка сотрудников…</div>
      <div v-else class="um-scroll">
        <table class="um-table">
          <thead>
            <tr>
              <th>Логин</th>
              <th>Bitrix ID</th>
              <th>Отдел</th>
              <th>Квалификация (порог)</th>
              <th>Роль</th>
              <th style="width: 120px; text-align: right;">Пароль</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="visibleUsers.length === 0">
              <td colspan="6" class="um-empty">Сотрудники не найдены</td>
            </tr>
            <tr v-for="u in visibleUsers" :key="u.id">
              <td>
                <strong>{{ u.login }}</strong>
                <span v-if="isBot(u)" class="um-badge gray" style="margin-left: 6px;">бот</span>
              </td>
              <td class="um-muted">{{ u.bitrix_id || '—' }}</td>
              <td>
                <select
                  :value="u.department_id || ''"
                  @change="onDepartmentChange(u, $event)"
                  class="um-inline-select"
                >
                  <option value="">— Без отдела —</option>
                  <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
                </select>
              </td>
              <td>
                <select
                  v-if="u.role === 'MANAGER'"
                  :value="u.qualification_confirmed ? u.qualification : ''"
                  @change="onQualificationChange(u, $event)"
                  :class="['um-inline-select', !u.qualification_confirmed ? 'sel-warn' : (u.qualification === 'ведущий' ? 'sel-purple' : 'sel-ok')]"
                >
                  <option value="">⚠ Не задана (45с по умолч.)</option>
                  <option value="обычный">Обычный (45 сек)</option>
                  <option value="ведущий">Ведущий (59 сек)</option>
                </select>
                <span v-else class="um-muted">Не требуется</span>
              </td>
              <td>
                <select
                  v-if="isDirector && u.login !== 'DIRECTOR'"
                  :value="u.role"
                  @change="onRoleUpdate(u, $event)"
                  class="um-inline-select"
                >
                  <option value="MANAGER">Менеджер</option>
                  <option value="HEAD_OF_DEPT">Руководитель отдела</option>
                  <option value="DIRECTOR">Директор</option>
                </select>
                <span v-else class="um-badge blue">{{ roleLabel(u.role) }}</span>
              </td>
              <td style="text-align: right;">
                <button @click="openPasswordModal(u)" class="um-btn-pass">
                  <i class="fas fa-key"></i> Сменить
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="filteredUsers.length > visibleLimit" class="um-more">
        <button @click="visibleLimit += PAGE_SIZE" class="um-btn-secondary">
          Показать ещё {{ Math.min(PAGE_SIZE, filteredUsers.length - visibleLimit) }} (осталось {{ filteredUsers.length - visibleLimit }})
        </button>
      </div>
    </div>

    <div v-if="passwordModalUser" class="um-overlay" @click.self="passwordModalUser = null">
      <div class="um-modal">
        <div class="um-modal-head">
          <h3>Смена пароля: <span style="color: var(--accent, #4c6fff);">{{ passwordModalUser.login }}</span></h3>
          <button @click="passwordModalUser = null" class="um-close"><i class="fas fa-xmark"></i></button>
        </div>
        <div class="um-modal-body">
          <label class="um-modal-label">Новый пароль</label>
          <div class="um-pass-row">
            <input
              v-model="newPasswordValue"
              :type="showResetPass ? 'text' : 'password'"
              placeholder="Введите или сгенерируйте пароль"
              class="um-input"
              @keyup.enter="saveNewPassword"
            />
            <button type="button" @click="showResetPass = !showResetPass" class="um-icon-btn">
              <i :class="showResetPass ? 'fas fa-eye-slash' : 'fas fa-eye'"></i>
            </button>
            <button type="button" @click="newPasswordValue = makePassword(); showResetPass = true" class="um-icon-btn" title="Сгенерировать">
              <i class="fas fa-dice"></i>
            </button>
          </div>
          <div class="um-modal-actions">
            <button @click="passwordModalUser = null" class="um-btn-secondary">Отмена</button>
            <button @click="saveNewPassword" class="um-btn-save" :disabled="savingPass || newPasswordValue.length < 4">
              {{ savingPass ? 'Сохранение…' : 'Сохранить пароль' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.um { width: 100%; font-family: var(--font, Arial, sans-serif); display: flex; flex-direction: column; gap: 18px; }
.um-header { display: flex; justify-content: space-between; align-items: center; gap: 14px; flex-wrap: wrap; border-bottom: 2px solid #f0f2f8; padding-bottom: 14px; }
.um-header h2 { display: flex; align-items: center; gap: 11px; margin: 0 0 6px; font-size: 24px; color: var(--text, #182338); }
.um-header h2 i { color: var(--accent, #4c6fff); }
.um-header p { margin: 0; color: var(--text-muted, #68758c); font-size: 13px; }
.um-header-actions { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; }
.um-toast { display: inline-flex; align-items: center; gap: 8px; padding: 8px 14px; border-radius: 10px; font-size: 13px; font-weight: 600; }
.um-toast.success { background: #e7f7ef; color: #0d7a4d; border: 1px solid #b8e6cf; }
.um-toast.error { background: #fdecec; color: #e5484d; border: 1px solid #f8c9cb; }
.um-chips { display: flex; gap: 10px; flex-wrap: wrap; }
.um-chip { display: inline-flex; align-items: center; gap: 7px; padding: 8px 14px; border-radius: 10px; border: 1px solid var(--border, #e4e9f2); background: var(--surface, #fff); color: var(--text, #182338); font-size: 13px; cursor: pointer; font-family: inherit; transition: all .15s; }
.um-chip:hover { border-color: var(--accent, #4c6fff); }
.um-chip.active { background: #eef2ff; border-color: var(--accent, #4c6fff); color: #3a59e8; }
.um-chip.warn { background: #fff8ec; border-color: #f7dcae; color: #c05621; }
.um-chip.warn.active { background: #fde8c8; border-color: #d97706; }
.um-chip.purple { background: #f4ecf7; border-color: #d7bde2; color: #7d3c98; }
.um-chip.blue { background: #eef2ff; border-color: #c7d4ff; color: #3a59e8; }
.um-card { background: var(--surface, #fff); border: 1px solid var(--border, #e4e9f2); border-radius: 14px; padding: 20px; box-shadow: var(--shadow-card, 0 4px 24px rgba(24,35,56,.06)); }
.um-card h3 { display: flex; align-items: center; gap: 9px; margin: 0 0 16px; font-size: 16px; color: var(--text, #182338); }
.um-card h3 i { color: var(--accent, #4c6fff); }
.um-add-card { border-left: 4px solid var(--accent, #4c6fff); }
.um-add-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 14px; }
.um-fg { display: flex; flex-direction: column; gap: 6px; }
.um-fg label { font-size: 11px; font-weight: 700; text-transform: uppercase; color: var(--text-muted, #68758c); letter-spacing: .04em; }
.um-add-footer { margin-top: 16px; display: flex; justify-content: flex-end; }
.um-autocomplete { position: relative; }
.um-dropdown { position: absolute; top: calc(100% + 4px); left: 0; right: 0; z-index: 60; background: #fff; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; max-height: 240px; overflow-y: auto; box-shadow: 0 12px 28px rgba(15,23,42,.14); }
.um-dd-item { display: flex; justify-content: space-between; gap: 8px; padding: 9px 12px; font-size: 13px; cursor: pointer; border-bottom: 1px solid #f4f6fb; }
.um-dd-item:hover { background: #eef2ff; }
.um-dd-empty { padding: 12px; text-align: center; font-size: 12px; color: var(--text-muted, #68758c); }
.um-selected-badge { display: inline-flex; align-items: center; gap: 8px; font-size: 12px; background: #eef2ff; color: #3a59e8; padding: 5px 10px; border-radius: 6px; margin-top: 4px; }
.um-x { background: none; border: none; color: inherit; cursor: pointer; padding: 0 2px; }
.um-toolbar { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 14px; }
.um-input { padding: 9px 12px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; font-size: 13px; color: var(--text, #182338); background: #fff; outline: none; width: 100%; box-sizing: border-box; font-family: inherit; }
.um-input:focus { border-color: var(--accent, #4c6fff); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.um-search { max-width: 340px; }
.um-check { display: inline-flex; align-items: center; gap: 7px; font-size: 13px; color: var(--text, #182338); cursor: pointer; }
.um-pass-row { display: flex; gap: 6px; align-items: center; }
.um-btn-primary { padding: 10px 16px; border: none; border-radius: 10px; background: linear-gradient(135deg, var(--accent, #4c6fff), var(--accent-hover, #3a59e8)); color: #fff; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 8px; font-family: inherit; }
.um-btn-secondary { padding: 9px 14px; border: 1px solid var(--border, #e4e9f2); border-radius: 10px; background: #f4f6fb; color: var(--text, #182338); font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 8px; font-family: inherit; }
.um-btn-save { padding: 10px 18px; border: none; border-radius: 10px; background: linear-gradient(135deg, var(--success, #0fa968), #0d9460); color: #fff; font-weight: 700; font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 8px; font-family: inherit; }
.um-btn-save:disabled { background: #b9c0cc; cursor: not-allowed; }
.um-icon-btn { width: 38px; height: 37px; flex-shrink: 0; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; background: #f4f6fb; color: var(--text-muted, #68758c); cursor: pointer; }
.um-icon-btn:hover { color: var(--accent, #4c6fff); border-color: var(--accent, #4c6fff); }
.um-scroll { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.um-table { width: 100%; border-collapse: collapse; min-width: 720px; }
.um-table th, .um-table td { padding: 10px 12px; border-bottom: 1px solid #eef1f6; text-align: left; font-size: 13px; white-space: nowrap; color: var(--text, #182338); }
.um-table th { background: #f6f8fc; color: var(--text-muted, #68758c); font-weight: 700; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; }
.um-table tbody tr:hover { background: #f8faff; }
.um-inline-select { padding: 6px 10px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; font-size: 12px; font-weight: 600; background: #fff; color: var(--text, #182338); cursor: pointer; outline: none; font-family: inherit; }
.um-inline-select.sel-warn { background: #fff8ec; border-color: #f39c12; color: #c05621; }
.um-inline-select.sel-purple { background: #f4ecf7; border-color: #bb8fce; color: #6c3483; }
.um-inline-select.sel-ok { background: #e7f7ef; border-color: #a9dfbf; color: #0d7a4d; }
.um-btn-pass { padding: 6px 11px; border: 1px solid var(--border, #e4e9f2); border-radius: 8px; background: #f8f9fc; color: var(--text, #182338); font-size: 12px; font-weight: 600; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; font-family: inherit; }
.um-btn-pass:hover { border-color: var(--accent, #4c6fff); color: var(--accent, #4c6fff); background: #eef2ff; }
.um-badge { display: inline-block; padding: 3px 8px; border-radius: 6px; font-size: 11px; font-weight: 700; }
.um-badge.blue { background: #eef2ff; color: #3a59e8; }
.um-badge.gray { background: #f4f6fb; color: #64748b; }
.um-muted { color: var(--text-muted, #68758c); }
.um-empty { text-align: center; color: var(--text-muted, #68758c); padding: 24px !important; }
.um-more { display: flex; justify-content: center; margin-top: 14px; }
.um-overlay { position: fixed; inset: 0; background: rgba(12,18,34,.55); backdrop-filter: blur(3px); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.um-modal { background: #fff; border-radius: 16px; width: 100%; max-width: 440px; box-shadow: 0 24px 60px rgba(5,10,25,.35); overflow: hidden; }
.um-modal-head { display: flex; justify-content: space-between; align-items: center; padding: 16px 20px; border-bottom: 1px solid var(--border, #e4e9f2); }
.um-modal-head h3 { margin: 0; font-size: 16px; }
.um-close { background: none; border: none; font-size: 18px; cursor: pointer; color: var(--text-muted, #68758c); }
.um-modal-body { padding: 20px; display: flex; flex-direction: column; gap: 12px; }
.um-modal-label { font-size: 12px; font-weight: 700; color: var(--text-muted, #68758c); }
.um-modal-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 8px; }
</style>