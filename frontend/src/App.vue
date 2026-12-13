<script setup lang="ts">
import { ref, computed, onMounted } from 'vue';
import { API } from './api';
import ManagerDashboard from './components/ManagerDashboard.vue';
import DictionariesManager from './components/DictionariesManager.vue';
import DirectorDashboard from './components/DirectorDashboard.vue';
import PlansManager from './components/PlansManager.vue';
import RatingsBoard from './components/RatingsBoard.vue';
import DepartmentsManager from './components/DepartmentsManager.vue';
import StuckEntities from './components/StuckEntities.vue';
import TeamsFunnel from './components/TeamsFunnel.vue';
import MappingsManager from './components/MappingsManager.vue';
import CompaniesBoard from './components/CompaniesBoard.vue';
import DataQuality from './components/DataQuality.vue';
import ReportsCenter from './components/ReportsCenter.vue';
import UsersManager from './components/UsersManager.vue';
import TransferredLeads from './components/TransferredLeads.vue';
import DepartmentPlans2027 from './components/DepartmentPlans2027.vue';

const token = ref('');
const authError = ref('');
const loginUser = ref('');
const loginPass = ref('');
const currentUserLogin = ref('');
const showLoginPass = ref(false);
const userRole = ref('');
const currentManagerId = ref('');
const activeTab = ref('dashboard');
const lastSync = ref<any>(null);

const canManage = computed(() => userRole.value === 'DIRECTOR' || userRole.value === 'HEAD_OF_DEPT');
const isDirector = computed(() => userRole.value === 'DIRECTOR');

const displayLogin = computed(() =>
  currentUserLogin.value || loginUser.value || (userRole.value === 'DIRECTOR' ? 'DIRECTOR' : 'Профиль')
);

const activeTabTitle = computed(() => {
  const map: Record<string, string> = {
    dashboard: 'Дашборд', 'dept-plans': 'Департамент ТМ · План / Факт',
    transferred: 'Переданные лиды', reports: 'Отчёты и конверсии', ratings: 'Доска почёта',
    teams: 'Команды и воронки', companies: 'Компании', quality: 'Качество данных',
    stuck: 'Зависшие карточки', users: 'Сотрудники', departments: 'Отделы',
    plans: 'Планы и нормативы', dictionaries: 'Справочники', mappings: 'Соответствия полей'
  };
  return map[activeTab.value] || 'CRM';
});

const lastSyncText = computed(() => {
  if (!lastSync.value) return '';
  const raw = lastSync.value.ts || lastSync.value.timestamp || lastSync.value.created_at || lastSync.value.time;
  if (!raw) return '';
  const d = new Date(String(raw).replace(' ', 'T') + 'Z');
  return isNaN(d.getTime()) ? '' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
});

const roleLabel = (r: string) =>
  ({ MANAGER: 'Менеджер', HEAD_OF_DEPT: 'Руководитель отдела', DIRECTOR: 'Директор' } as any)[r] || r;

const ensureFontAwesome = () => {
  if (document.getElementById('fa-cdn')) return;
  const link = document.createElement('link');
  link.id = 'fa-cdn'; link.rel = 'stylesheet';
  link.href = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css';
  document.head.appendChild(link);
};

const loadSyncStatus = async () => {
  try {
    const res = await fetch(`${API}/sync-log`);
    if (!res.ok) return;
    const data = await res.json();
    if (Array.isArray(data) && data.length) lastSync.value = data[0];
    else if (data && !Array.isArray(data)) lastSync.value = data;
  } catch {}
};

const loadCurrentProfile = async () => {
  try {
    const res = await fetch(`${API}/auth/me`);
    if (!res.ok) return;
    const me = await res.json();
    if (me.login) {
      currentUserLogin.value = me.login;
      localStorage.setItem('crm_login', me.login);
    }
    if (me.role) userRole.value = me.role;
    if (me.role === 'MANAGER' && me.bitrix_id) {
      currentManagerId.value = me.bitrix_id;
    }
  } catch {}
};

const decodeJwt = (t: string): any => {
  const part = t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(atob(part + '='.repeat((4 - (part.length % 4)) % 4)));
};

const parseRoleAndId = (data: any) => {
  const savedLogin = localStorage.getItem('crm_login') || '';
  try {
    const p = decodeJwt(data.token);
    userRole.value = p.role;
    currentManagerId.value = (p.role === 'DIRECTOR' || p.role === 'HEAD_OF_DEPT') ? '' : (p.bitrix_id || p.id || '');
    const resolvedLogin = data.login || p.login || savedLogin || loginUser.value;
    if (resolvedLogin) {
      currentUserLogin.value = resolvedLogin;
      localStorage.setItem('crm_login', resolvedLogin);
    }
  } catch {
    userRole.value = data.role || 'MANAGER';
    currentManagerId.value = canManage.value ? '' : (data.bitrix_id || data.id || '');
    const resolvedLogin = data.login || savedLogin || loginUser.value;
    if (resolvedLogin) currentUserLogin.value = resolvedLogin;
  }
};

const afterAuth = async () => {
  activeTab.value = 'dashboard';
  await Promise.all([loadCurrentProfile(), loadSyncStatus()]);
};

const login = async () => {
  authError.value = '';
  if (!loginUser.value.trim() || !loginPass.value) { authError.value = 'Введите логин и пароль'; return; }
  try {
    const res = await fetch(`${API}/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ login: loginUser.value.trim(), password: loginPass.value })
    });
    const data = await res.json();
    if (!res.ok) { authError.value = data.error || 'Ошибка входа'; return; }
    token.value = data.token;
    localStorage.setItem('crm_token', data.token);
    const resolvedLogin = data.login || loginUser.value.trim();
    currentUserLogin.value = resolvedLogin;
    localStorage.setItem('crm_login', resolvedLogin);
    loginPass.value = '';
    parseRoleAndId(data);
    await afterAuth();
  } catch { authError.value = 'Нет связи с сервером'; }
};

const logout = () => {
  localStorage.removeItem('crm_token');
  localStorage.removeItem('crm_login');
  token.value = '';
  userRole.value = '';
  currentManagerId.value = '';
  currentUserLogin.value = '';
  loginPass.value = '';
  activeTab.value = 'dashboard';
  lastSync.value = null;
};

const restoreSession = async () => {
  const saved = localStorage.getItem('crm_token');
  if (!saved) return;
  try {
    const p = decodeJwt(saved);
    if (p.exp && p.exp * 1000 < Date.now()) { logout(); return; }
    token.value = saved;
    parseRoleAndId({ token: saved });
    await afterAuth();
  } catch { logout(); }
};

const navGroups = computed(() => [
  {
    title: 'Аналитика',
    items: [
      { key: 'dashboard', icon: 'fa-gauge-high', label: 'Дашборд', show: true },
      { key: 'dept-plans', icon: 'fa-chart-line', label: 'Департамент · 2027', show: canManage.value },
      { key: 'transferred', icon: 'fa-paper-plane', label: 'Переданные лиды', show: true },
      { key: 'reports', icon: 'fa-file-lines', label: 'Отчёты и конверсии', show: true },
      { key: 'ratings', icon: 'fa-trophy', label: 'Доска почёта', show: true },
      { key: 'teams', icon: 'fa-rocket', label: 'Команды и воронки', show: canManage.value },
      { key: 'companies', icon: 'fa-building', label: 'Компании', show: canManage.value },
      { key: 'stuck', icon: 'fa-hourglass-half', label: 'Зависшие', show: canManage.value }
    ].filter(i => i.show)
  },
  {
    title: 'Управление',
    items: [
      { key: 'users', icon: 'fa-users', label: 'Сотрудники', show: canManage.value },
      { key: 'departments', icon: 'fa-sitemap', label: 'Отделы', show: canManage.value },
      { key: 'plans', icon: 'fa-calendar-days', label: 'Планы и нормативы', show: canManage.value },
      { key: 'dictionaries', icon: 'fa-folder-open', label: 'Справочники', show: canManage.value },
      { key: 'mappings', icon: 'fa-diagram-project', label: 'Соответствия', show: canManage.value },
      { key: 'quality', icon: 'fa-shield-halved', label: 'Качество данных', show: canManage.value }
    ].filter(i => i.show)
  }
].filter(g => g.items.length));

onMounted(() => {
  ensureFontAwesome();
  window.addEventListener('crm:unauthorized', logout);
  restoreSession();
});
</script>

<template>
  <div class="app-layout">
    <aside v-if="token" class="sidebar">
      <div class="sidebar-brand">
        <span class="brand-icon"><i class="fas fa-chart-pie"></i></span>
        <span class="brand-text">CRM System</span>
      </div>
      <div class="user-profile">
        <div class="avatar">{{ displayLogin.charAt(0).toUpperCase() }}</div>
        <div class="user-meta">
          <div class="user-name" :title="displayLogin">{{ displayLogin }}</div>
          <div class="user-role">{{ roleLabel(userRole) }}</div>
        </div>
      </div>
      <nav class="nav-menu">
        <template v-for="group in navGroups" :key="group.title">
          <div class="nav-section-title">{{ group.title }}</div>
          <button v-for="item in group.items" :key="item.key" @click="activeTab = item.key"
                  :class="['nav-btn', { active: activeTab === item.key }]">
            <i :class="['fas', item.icon, 'nav-icon']"></i><span>{{ item.label }}</span>
          </button>
        </template>
      </nav>
      <div class="sidebar-footer">
        <div v-if="lastSyncText" class="sync-status">
          <i class="fas fa-arrows-rotate"></i><span>Синхронизация: {{ lastSyncText }}</span>
        </div>
        <button @click="logout" class="btn-logout"><i class="fas fa-right-from-bracket"></i> Выйти</button>
      </div>
    </aside>

    <div v-if="!token" class="login-screen">
      <div class="login-decor decor-1"></div>
      <div class="login-decor decor-2"></div>
      <div class="login-decor decor-3"></div>
      <div class="login-card">
        <div class="login-logo"><i class="fas fa-chart-pie"></i></div>
        <h1 class="login-title">Вход в систему</h1>
        <p class="login-subtitle">Дашборд телемаркетинга и продаж</p>
        <form @submit.prevent="login" class="login-form">
          <label class="field">
            <span class="field-label">Логин</span>
            <div class="field-input"><i class="fas fa-user"></i>
              <input v-model="loginUser" placeholder="Введите логин" autocomplete="username" /></div>
          </label>
          <label class="field">
            <span class="field-label">Пароль</span>
            <div class="field-input"><i class="fas fa-lock"></i>
              <input v-model="loginPass" :type="showLoginPass ? 'text' : 'password'"
                     placeholder="Введите пароль" autocomplete="current-password" @keyup.enter="login" />
              <button type="button" class="field-eye" @click="showLoginPass = !showLoginPass">
                <i :class="showLoginPass ? 'fas fa-eye-slash' : 'fas fa-eye'"></i>
              </button>
            </div>
          </label>
          <div v-if="authError" class="login-error"><i class="fas fa-circle-exclamation"></i> {{ authError }}</div>
          <button type="submit" class="login-btn"><i class="fas fa-arrow-right-to-bracket"></i> Войти в систему</button>
        </form>
        <p class="login-hint"><i class="fas fa-circle-info"></i> Данные обновляются из модуля интеграции Битрикс24</p>
      </div>
    </div>

    <div v-else class="main-content">
      <header class="topbar">
        <h1 class="topbar-title">{{ activeTabTitle }}</h1>
        <div v-if="lastSyncText" class="topbar-sync"><i class="fas fa-clock"></i> Обновлено: {{ lastSyncText }}</div>
      </header>

      <div class="content-wrapper">
        <div v-if="activeTab === 'users' && canManage" class="w-full centered-content">
          <UsersManager :isDirector="isDirector" />
        </div>
        <div v-if="activeTab === 'dept-plans' && canManage" class="w-full centered-content">
          <DepartmentPlans2027 />
        </div>
        <div v-if="activeTab === 'transferred'" class="w-full centered-content">
          <TransferredLeads />
        </div>
        <div v-if="activeTab === 'reports'" class="w-full centered-content">
          <ReportsCenter :userRole="userRole" :managerId="currentManagerId" />
        </div>
        <div v-if="activeTab === 'teams' && canManage" class="w-full centered-content"><TeamsFunnel /></div>
        <div v-if="activeTab === 'companies' && canManage" class="w-full centered-content"><CompaniesBoard /></div>
        <div v-if="activeTab === 'quality' && canManage" class="w-full centered-content">
          <DataQuality :can-control="isDirector" :can-approve="canManage" />
        </div>
        <div v-if="activeTab === 'stuck' && canManage" class="w-full centered-content"><StuckEntities /></div>
        <div v-if="activeTab === 'departments' && canManage" class="w-full centered-content"><DepartmentsManager /></div>
        <div v-if="activeTab === 'plans' && canManage" class="w-full centered-content"><PlansManager /></div>
        <div v-if="activeTab === 'dictionaries' && canManage" class="w-full centered-content"><DictionariesManager /></div>
        <div v-if="activeTab === 'mappings' && canManage" class="w-full centered-content">
          <MappingsManager :can-sync="isDirector" />
        </div>
        <div v-if="activeTab === 'dashboard'" class="w-full centered-content">
          <ManagerDashboard v-if="userRole === 'MANAGER'" :managerId="currentManagerId" />
          <DirectorDashboard v-else />
        </div>
        <div v-if="activeTab === 'ratings'" class="w-full centered-content"><RatingsBoard /></div>
      </div>
    </div>
  </div>
</template>

<style>
html, body { margin: 0; padding: 0; width: 100%; height: 100%; }
#app { width: 100%; max-width: none; margin: 0; padding: 0; }
</style>

<style scoped>
.app-layout { display: flex; min-height: 100vh; width: 100%; }
.sidebar { width: 260px; min-width: 260px; display: flex; flex-direction: column; padding: 20px 16px; box-sizing: border-box; position: sticky; top: 0; height: 100vh; overflow-y: auto; background: linear-gradient(180deg, var(--sidebar-from), var(--sidebar-to)); }
.sidebar-brand { display: flex; align-items: center; gap: 12px; padding: 4px 12px 20px; border-bottom: 1px solid rgba(255,255,255,.08); }
.brand-icon { width: 40px; height: 40px; border-radius: 12px; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, var(--accent), #7b93ff); color: #fff; font-size: 18px; box-shadow: 0 4px 14px rgba(76,111,255,.4); }
.brand-text { color: #fff; font-weight: 700; font-size: 18px; letter-spacing: -.01em; }
.user-profile { display: flex; align-items: center; gap: 12px; padding: 18px 12px; }
.avatar { width: 42px; height: 42px; border-radius: 50%; flex-shrink: 0; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, var(--accent), #7b93ff); color: #fff; font-weight: 700; }
.user-meta { min-width: 0; }
.user-name { color: #fff; font-weight: 600; font-size: 15px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.user-role { color: #9fb0cf; font-size: 12px; margin-top: 2px; }
.nav-menu { display: flex; flex-direction: column; gap: 4px; flex: 1; }
.nav-section-title { color: #7c8aa8; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: .08em; padding: 14px 12px 6px; }
.nav-btn { display: flex; align-items: center; gap: 12px; width: 100%; box-sizing: border-box; background: transparent; border: none; color: #c4d0e9; text-align: left; padding: 11px 14px; border-radius: 10px; cursor: pointer; font-size: 14px; font-family: inherit; transition: background .2s, color .2s; position: relative; }
.nav-btn:hover { background: rgba(255,255,255,.08); color: #fff; }
.nav-btn.active { background: linear-gradient(135deg, var(--accent), var(--accent-hover)); color: #fff; box-shadow: 0 4px 14px rgba(76,111,255,.4); }
.nav-btn.active::before { content: ''; position: absolute; left: -16px; top: 15%; bottom: 15%; width: 3px; background: var(--accent); border-radius: 0 3px 3px 0; }
.nav-icon { width: 20px; text-align: center; font-size: 15px; opacity: .9; }
.sidebar-footer { display: flex; flex-direction: column; gap: 12px; padding-top: 16px; }
.sync-status { display: flex; align-items: center; gap: 8px; color: #8b9ab8; font-size: 12px; background: rgba(255,255,255,.05); padding: 8px 12px; border-radius: 8px; }
.sync-status i { color: #5ce1a2; }
.btn-logout { display: flex; align-items: center; justify-content: center; gap: 8px; background: rgba(229,72,77,.15); color: #ff9a9e; border: 1px solid rgba(229,72,77,.3); border-radius: 10px; padding: 11px; cursor: pointer; font-weight: 600; font-family: inherit; }
.btn-logout:hover { background: var(--danger); color: #fff; }
.login-screen { flex: 1; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 40px 20px; box-sizing: border-box; position: relative; overflow: hidden; background: linear-gradient(135deg, #101d4a 0%, #1e3a8a 40%, #2f5ce0 75%, #4c6fff 100%); }
.login-decor { position: absolute; border-radius: 50%; background: rgba(255,255,255,0.06); pointer-events: none; }
.decor-1 { width: 560px; height: 560px; top: -180px; right: -140px; }
.decor-2 { width: 380px; height: 380px; bottom: -140px; left: -100px; background: rgba(255,255,255,0.05); }
.decor-3 { width: 180px; height: 180px; top: 30%; left: 12%; background: rgba(255,255,255,0.04); }
.login-card { position: relative; z-index: 2; width: 100%; max-width: 460px; background: var(--surface); border: 1px solid rgba(255,255,255,0.6); border-radius: 24px; box-shadow: 0 30px 70px rgba(5,12,40,.45); padding: 48px 44px; box-sizing: border-box; animation: loginFadeUp .5s ease both; }
@keyframes loginFadeUp { from { opacity: 0; transform: translateY(18px); } to { opacity: 1; transform: translateY(0); } }
.login-logo { width: 72px; height: 72px; margin: 0 auto 22px; border-radius: 20px; display: flex; align-items: center; justify-content: center; background: linear-gradient(135deg, var(--accent), #7b93ff); color: #fff; font-size: 32px; box-shadow: 0 10px 28px rgba(76,111,255,.35); }
.login-title { text-align: center; margin: 0; font-size: 26px; font-weight: 700; color: var(--text); }
.login-subtitle { text-align: center; color: var(--text-muted); margin: 8px 0 32px; font-size: 15px; }
.login-form { display: flex; flex-direction: column; gap: 20px; }
.login-error { display: flex; align-items: center; gap: 8px; background: #fdecec; color: var(--danger); border: 1px solid #f8c9cb; border-radius: 10px; padding: 11px 14px; font-size: 13px; font-weight: 600; }
.login-btn { display: flex; align-items: center; justify-content: center; gap: 10px; background: linear-gradient(135deg, var(--accent), var(--accent-hover)); color: #fff; border: none; border-radius: 12px; padding: 15px; font-size: 16px; font-weight: 700; cursor: pointer; font-family: inherit; box-shadow: 0 6px 18px rgba(76,111,255,.35); transition: transform .18s, box-shadow .18s; }
.login-btn:hover { transform: translateY(-1px); box-shadow: 0 9px 24px rgba(76,111,255,.4); }
.login-hint { display: flex; align-items: center; justify-content: center; gap: 7px; color: var(--text-muted); font-size: 12px; margin: 26px 0 0; }
.main-content { flex: 1; padding: 32px 40px; box-sizing: border-box; overflow-x: hidden; min-width: 0; background: var(--bg); }
.content-wrapper { width: 100%; }
.topbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 24px; flex-wrap: wrap; gap: 10px; }
.topbar-title { margin: 0; font-size: 26px; font-weight: 700; color: var(--text); letter-spacing: -.02em; }
.topbar-sync { display: flex; align-items: center; gap: 8px; color: var(--text-muted); font-size: 13px; }
.topbar-sync i { color: var(--accent); }
.centered-content { max-width: 1400px; margin: 0 auto; }
.w-full { width: 100%; }
.field { display: flex; flex-direction: column; gap: 7px; }
.field-label { font-size: 13px; font-weight: 600; color: var(--text-muted); }
.field-input { display: flex; align-items: center; gap: 11px; background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 0 14px; height: 48px; transition: border-color .18s, box-shadow .18s; }
.field-input:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(76,111,255,.15); }
.field-input > i { color: var(--text-muted); font-size: 15px; width: 18px; text-align: center; }
.field-input input, .field-input select { flex: 1; border: none; outline: none; background: transparent; font-size: 15px; color: var(--text); font-family: inherit; min-width: 0; padding: 0; }
.field-eye { background: none; border: none; color: var(--text-muted); cursor: pointer; font-size: 15px; padding: 6px; }
.field-eye:hover { color: var(--accent); }
@media (max-width: 768px) {
  .app-layout { flex-direction: column; }
  .sidebar { width: 100%; min-width: 100%; height: auto; position: static; }
  .main-content { padding: 20px 14px; }
  .login-card { padding: 32px 22px; }
  .login-screen { padding: 24px 14px; }
}
</style>