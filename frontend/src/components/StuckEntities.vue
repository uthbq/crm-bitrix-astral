<template>
    <div class="stuck-entities">
        <div class="header-row">
            <div>
                <h2 style="margin: 0; color: #2c3e50;">⏳ Зависшие сделки и лиды</h2>
                <p class="subtitle">
                    Карточки в работе без движения дольше заданного срока. Тип карточки (Сделка / Лид) указан явно; клик по товару открывает позиции.
                </p>
            </div>
            <div class="header-actions">
                <div class="entity-toggle">
                    <button @click="setEntity('deals')" :class="['toggle-btn', { active: filters.entity === 'deals' }]">
                        💼 Сделки
                    </button>
                    <button @click="setEntity('leads')" :class="['toggle-btn', { active: filters.entity === 'leads' }]">
                        🎯 Лиды
                    </button>
                </div>
                <button @click="showSettings = !showSettings" :class="['btn-settings', { warn: !portalUrl }]">
                    ⚙️ {{ portalUrl ? 'Портал Б24' : 'Указать портал Б24' }}
                </button>
            </div>
        </div>

        <div v-if="showSettings" class="settings-card">
            <label class="settings-label">Адрес портала Битрикс24 для прямых ссылок на сделки и лиды</label>
            <div class="settings-row">
                <input v-model="portalUrl" placeholder="https://yourcompany.bitrix24.ru" class="filter-input" />
                <button @click="savePortal" class="btn-save">Сохранить</button>
            </div>
            <small class="settings-hint">
                Хранится в браузере. После сохранения каждый номер #ID становится прямой ссылкой на нужную карточку (сделку или лид) в Б24.
            </small>
        </div>

        <div class="filters-card">
            <div class="filter-group" style="max-width: 110px;">
                <label>От (дней)</label>
                <input type="number" v-model.number="filters.days" min="1" max="365" @change="loadStuck" class="filter-input" />
            </div>
            <div class="filter-group" style="max-width: 140px;">
                <label>Давность</label>
                <select v-model="filters.maxDays" @change="loadStuck" class="filter-input">
                    <option value="30">до 30 дней</option>
                    <option value="90">до 90 дней</option>
                    <option value="180">до 180 дней</option>
                    <option value="365">до 1 года</option>
                    <option value="">За всё время</option>
                </select>
            </div>
            <div class="filter-group" style="max-width: 165px;">
                <label>Сортировка</label>
                <select v-model="filters.sort" @change="loadStuck" class="filter-input">
                    <option v-if="filters.entity === 'deals'" value="amount_desc">Сначала с суммой</option>
                    <option value="days_asc">Сначала свежие</option>
                    <option value="days_desc">Сначала старые</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Отдел</label>
                <select v-model="filters.department_id" @change="loadStuck" class="filter-input">
                    <option value="TM_ALL">★ Весь ТМ (Корп + Масс)</option>
                    <option value="">Все отделы (вкл. ОП)</option>
                    <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Источник</label>
                <select v-model="filters.source_id" @change="loadStuck" class="filter-input">
                    <option value="">Все источники</option>
                    <option value="TM">★ Все источники ТМ</option>
                    <option v-for="s in sources" :key="s.id" :value="s.id">
                        {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
                    </option>
                </select>
            </div>
            <div class="filter-group">
                <label>Менеджер</label>
                <select v-model="filters.manager_id" @change="loadStuck" class="filter-input">
                    <option value="">Все менеджеры</option>
                    <option v-for="m in visibleManagers" :key="m.id" :value="m.bitrix_id">
                        {{ m.login }}<template v-if="m.department_name"> — {{ m.department_name }}</template>
                    </option>
                </select>
            </div>
            <div class="filter-group">
                <label>База</label>
                <select v-model="filters.base_id" @change="loadStuck" class="filter-input">
                    <option value="">Все базы</option>
                    <option v-for="b in bases" :key="b.id" :value="b.id">{{ b.name }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Продукт</label>
                <select v-model="filters.product_id" @change="loadStuck" class="filter-input">
                    <option value="">Все продукты</option>
                    <option v-for="p in products" :key="p.id" :value="p.id">{{ shortenProductName(p.name) }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>ОКВЭД</label>
                <select v-model="filters.okved" @change="loadStuck" class="filter-input">
                    <option value="">Все ОКВЭД</option>
                    <option v-for="o in okvedList" :key="o.code" :value="o.code">
                        {{ o.code }}{{ o.name ? ' — ' + o.name : '' }}
                    </option>
                </select>
            </div>
            <div class="filter-group" style="max-width: 92px;">
                <label>Строк</label>
                <select v-model.number="filters.limit" @change="loadStuck" class="filter-input">
                    <option :value="200">200</option>
                    <option :value="500">500</option>
                    <option :value="1000">1000</option>
                </select>
            </div>
            <div class="filter-group filter-actions">
                <div v-if="filters.entity === 'deals'" class="checks-row">
                    <label class="tm-checkbox">
                        <input type="checkbox" v-model="filters.onlyTm" @change="loadStuck" />
                        <span>Только ТМ</span>
                    </label>
                    <label class="cross-checkbox">
                        <input type="checkbox" v-model="filters.cross_only" @change="loadStuck" />
                        <span>Кросс</span>
                    </label>
                </div>
                <div class="export-buttons">
                    <button @click="exportCSV(true)" class="btn-export" :disabled="loading || filteredItems.length === 0">
                        📥 CSV ({{ filteredItems.length }})
                    </button>
                    <button @click="exportCSV(false)" class="btn-export-ids" :disabled="loading || filteredItems.length === 0">
                        ID
                    </button>
                </div>
            </div>
        </div>

        <div v-if="error" class="error-banner">{{ error }}</div>

        <div v-if="filters.entity === 'deals' && notLoadedIds.length > 0" class="warn-banner">
            <div>
                <strong>Детальные товарные строки не подгружены у {{ notLoadedIds.length }} из {{ items.length }} сделок на экране.</strong>
                <span class="warn-sub">
                    Кнопка ниже догрузит ровно эти {{ notLoadedIds.length }} сделок с экрана (а клик по любой сделке догружает её сразу).
                </span>
            </div>
            <button @click="triggerProductsSync" class="btn-warn" :disabled="syncLoading">
                {{ syncLoading ? syncBtnText : `Догрузить эти ${notLoadedIds.length} сделок` }}
            </button>
        </div>
        <div v-if="syncMessage" class="sync-message">{{ syncMessage }}</div>

        <div class="card">
            <div class="table-toolbar">
                <input v-model="search" placeholder="Поиск по ID, компании, ИНН, менеджеру, базе, товару…" class="filter-input search-input" />
                <div class="stats-line">
                    <span v-if="!portalUrl" class="portal-hint" @click="showSettings = true">
                        🔗 Укажите адрес портала Б24, чтобы ID открывались ссылками
                    </span>
                    <span>
                        {{ filters.entity === 'deals' ? 'Сделок' : 'Лидов' }}: <strong>{{ filteredItems.length }}</strong>
                        <span v-if="filters.entity === 'deals'"> · Кросс-продаж: <strong>{{ crossCount }}</strong></span>
                    </span>
                </div>
            </div>

            <div v-if="loading" class="empty">Поиск зависших карточек…</div>
            <div v-else class="table-responsive scroll-540">
                <table class="data-table">
                    <thead>
                        <tr>
                            <th class="sticky-col" style="width: 132px;">Карточка / Простой</th>
                            <th style="width: 17%;">База / Продукт</th>
                            <th style="width: 23%;">Товары / тарифы</th>
                            <th style="width: 19%;">Компания / ИНН</th>
                            <th style="width: 15%;">Ответственный</th>
                            <th style="width: 15%;">Стадия</th>
                            <th style="width: 96px; text-align: right;">{{ filters.entity === 'deals' ? 'Сумма' : 'Сделок' }}</th>
                        </tr>
                    </thead>
                    <tbody>
                        <tr v-if="filteredItems.length === 0">
                            <td colspan="7" class="empty">
                                Зависших карточек по выбранным фильтрам нет 🎉
                            </td>
                        </tr>
                        <tr v-for="item in filteredItems" :key="item.entity_type + '-' + item.id">
                            <td class="cell-id sticky-col">
                                <div class="id-line">
                                    <a v-if="b24Link(item)" :href="b24Link(item)" target="_blank" rel="noopener"
                                       :class="['id-badge', 'id-link', item.entity_type]"
                                       :title="`Открыть ${item.entity_type === 'deal' ? 'сделку' : 'лид'} #${item.id} в Битрикс24`">
                                        {{ item.entity_type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.id }}
                                    </a>
                                    <span v-else :class="['id-badge', item.entity_type]">
                                        {{ item.entity_type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.id }}
                                    </span>
                                </div>
                                <div class="stuck-meta">
                                    <span :class="['days-badge', getDaysSeverity(item.days_stuck)]">{{ item.days_stuck }} дн.</span>
                                    <span class="sub-line">{{ formatDate(item.last_contact_at) }}</span>
                                </div>
                            </td>

                            <td class="cell-wrap">
                                <div class="primary-text clamp-2" :title="item.base_name">{{ item.base_name }}</div>
                                <div class="sub-line clamp-2" :title="item.product_name">
                                    {{ shortenProductName(item.product_name) }}
                                </div>
                            </td>

                            <td class="cell-wrap">
                                <div v-if="item.entity_type === 'deal' && item.products_list !== 'Нет товаров'"
                                     class="goods-list"
                                     :title="item.products_list"
                                     @click="openProducts(item)">
                                    <div v-for="(p, idx) in compactProducts(item.products_list).visible" :key="idx"
                                         :class="['goods-item', { 'goods-muted': p === 'Не загружены' }]">
                                        {{ p }}
                                    </div>
                                    <span v-if="compactProducts(item.products_list).extra > 0" class="more-badge">
                                        +{{ compactProducts(item.products_list).extra }} ещё
                                    </span>
                                </div>
                                <span v-else class="muted" :title="item.products_list">{{ item.products_list || '—' }}</span>
                                <div v-if="item.products_from_tariffs || item.is_cross_sale" class="badges-row">
                                    <span v-if="item.products_from_tariffs" class="tariff-badge" title="Показано из поля «Продукт: Тариф» карточки">тариф</span>
                                    <span v-if="item.is_cross_sale" class="cross-badge">кросс</span>
                                </div>
                            </td>

                            <td class="cell-wrap">
                                <div class="primary-text clamp-2" :title="item.company_title">{{ item.company_title || '—' }}</div>
                                <div class="company-meta">
                                    <span class="inn">{{ item.inn || 'без ИНН' }}</span>
                                    <span v-if="item.okved" class="okved-badge" :title="item.okved_name">{{ item.okved }}</span>
                                </div>
                            </td>

                            <td class="cell-wrap">
                                <div class="primary-text">{{ item.manager_name }}</div>
                                <div v-if="item.tm_manager_name && item.tm_manager_name !== item.manager_name" class="tm-owner-line">
                                    ТМ: {{ item.tm_manager_name }}
                                </div>
                                <span class="dept-badge">{{ item.department_name }}</span>
                            </td>

                            <td class="cell-wrap">
                                <div class="clamp-2" :title="item.stage">{{ item.stage }}</div>
                                <div v-if="item.category_name" class="sub-line clamp-2" :title="item.category_name">{{ item.category_name }}</div>
                            </td>

                            <td v-if="filters.entity === 'deals'" style="text-align: right; font-weight: bold; color: #27ae60; white-space: nowrap;">
                                {{ item.amount ? item.amount.toLocaleString('ru-RU') + ' ₽' : '—' }}
                            </td>
                            <td v-else style="text-align: right; font-weight: bold; color: #2980b9; white-space: nowrap;">
                                {{ item.deals_count || 0 }}
                            </td>
                        </tr>
                    </tbody>
                </table>
            </div>

            <p class="note">
                Дата последнего контакта берётся из <code>lastActivityAt</code> карточки.
                По умолчанию показаны карточки отделов ТМ (Корп + Масс) давностью до 180 дней — при необходимости переключите фильтры выше.
            </p>
        </div>

        <div v-if="showProductsModal" class="modal-overlay" @click.self="showProductsModal = false">
            <div class="modal-content">
                <div class="modal-header">
                    <h3 style="margin: 0;">
                        Товары сделки <span style="color: #2980b9;">#{{ productDeal?.bitrix_deal_id }}</span>
                    </h3>
                    <button @click="showProductsModal = false" class="btn-close">✖</button>
                </div>
                <div class="modal-body">
                    <div v-if="productsLoading" class="empty">Загрузка товарных позиций…</div>
                    <template v-else>
                        <div class="deal-info">
                            <div><span class="info-label">Компания:</span> <strong>{{ productDeal?.company_title || '—' }}</strong></div>
                            <div><span class="info-label">ИНН:</span> {{ productDeal?.inn || '—' }}</div>
                            <div><span class="info-label">ОКВЭД:</span> {{ productDeal?.okved || 'не указан' }}</div>
                            <div><span class="info-label">База:</span> {{ productDeal?.base_name || 'Без базы' }}</div>
                            <div><span class="info-label">Осн. продукт базы:</span> {{ shortenProductName(productDeal?.main_product_name || 'не назначен') }}</div>
                            <div><span class="info-label">Стадия:</span> {{ productDeal?.stage_name || '—' }}</div>
                            <div><span class="info-label">Поле «Продукт» в CRM:</span> {{ shortenProductName(productDeal?.product_field || '—') }}</div>
                            <div><span class="info-label">Сумма сделки:</span>
                                <strong style="color: #27ae60;">{{ (productDeal?.amount || 0).toLocaleString('ru-RU') }} ₽</strong>
                            </div>
                        </div>

                        <div v-if="fieldMismatch" class="modal-warn">
                            ⚠️ Расхождение: поле «Продукт» в CRM не совпадает с фактическими товарами. Кросс-продажа определяется по товарам.
                        </div>
                        <div v-if="!productDeal?.main_product_name" class="modal-warn">
                            ⚠️ У базы не назначен основной продукт — кросс-продажи по этой сделке не определяются.
                        </div>

                        <div class="table-responsive">
                            <table class="data-table modal-table">
                                <thead>
                                    <tr>
                                        <th>Товар / тариф</th>
                                        <th>Группа</th>
                                        <th style="text-align: right;">Кол-во</th>
                                        <th style="text-align: right;">Цена</th>
                                        <th style="text-align: right;">Сумма</th>
                                        <th style="text-align: center;">Тип</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-if="productRows.length === 0">
                                        <td colspan="6" class="empty">В Битрикс24 у этой сделки нет товарных позиций (или они ещё готовятся в Chatium)</td>
                                    </tr>
                                    <tr v-for="(r, idx) in productRows" :key="r.bitrix_row_id || idx">
                                        <td class="cell-wrap">
                                            <strong>{{ shortenProductName(r.product_name) }}</strong>
                                            <div v-if="shortenProductName(r.product_name) !== r.product_name" class="full-legal-name">
                                                {{ r.product_name }}
                                            </div>
                                        </td>
                                        <td class="muted">{{ r.product_group || '—' }}</td>
                                        <td style="text-align: right; white-space: nowrap;">{{ r.quantity }}</td>
                                        <td style="text-align: right; white-space: nowrap;">{{ (r.price || 0).toLocaleString('ru-RU') }}</td>
                                        <td style="text-align: right; font-weight: bold; white-space: nowrap;">{{ (r.sum || 0).toLocaleString('ru-RU') }} {{ r.currency || 'RUB' }}</td>
                                        <td style="text-align: center;">
                                            <span v-if="r.is_cross_sale" class="cross-badge">кросс</span>
                                            <span v-else class="main-badge">основной</span>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>

                        <div class="totals">
                            <span>Сумма товарных строк: <strong>{{ rowsTotal.toLocaleString('ru-RU') }} ₽</strong></span>
                            <span v-if="Math.abs(amountDiff) > 1" class="diff-warn">
                                Расхождение с суммой сделки: {{ amountDiff.toLocaleString('ru-RU') }} ₽
                            </span>
                            <span v-else class="diff-ok">Суммы сходятся</span>
                        </div>
                    </template>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted, onUnmounted } from 'vue';
import { API } from '../api';
import { shortenProductName, shortenProductsList } from '../productFormat';

const isTmDept = (name: any) => /(^|[\s\-_(])(тм|tm|телемаркет)/i.test(String(name || ''));

const items = ref<any[]>([]);
const departments = ref<any[]>([]);
const managers = ref<any[]>([]);
const bases = ref<any[]>([]);
const products = ref<any[]>([]);
const okvedList = ref<any[]>([]);
const sources = ref<any[]>([]);
const loading = ref(false);
const error = ref('');
const search = ref('');
const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');
const showSettings = ref(false);
const syncLoading = ref(false);
const syncBtnText = ref('Догрузка…');
const syncMessage = ref('');
let pollTimer: any = null;

const filters = reactive({
    entity: 'deals' as 'deals' | 'leads',
    days: 7,
    maxDays: '180',
    sort: 'amount_desc',
    source_id: '',
    department_id: 'TM_ALL' as string | number,
    manager_id: '',
    base_id: '',
    product_id: '',
    okved: '',
    onlyTm: true,
    cross_only: false,
    limit: 200
});

const showProductsModal = ref(false);
const productsLoading = ref(false);
const productDeal = ref<any>(null);
const productRows = ref<any[]>([]);

const visibleManagers = computed(() => {
    const list = managers.value.filter(u => u.bitrix_id && !String(u.login || '').startsWith('system_bot_'));
    if (filters.department_id === 'TM_ALL') {
        const tm = list.filter(u => isTmDept(u.department_name));
        return tm.length ? tm : list;
    }
    if (filters.department_id) {
        return list.filter(u => String(u.department_id) === String(filters.department_id));
    }
    return list;
});

const compactProducts = (raw: any) => {
    const list = shortenProductsList(raw);
    return {
        visible: list.slice(0, 2),
        extra: Math.max(0, list.length - 2)
    };
};

const filteredItems = computed(() => {
    const q = search.value.trim().toLowerCase();
    if (!q) return items.value;
    return items.value.filter(i =>
        [
            i.id, i.company_title, i.inn, i.manager_name, i.tm_manager_name, i.base_name,
            i.products_list, shortenProductsList(i.products_list).join(' '),
            i.product_name, i.okved, i.stage
        ].some(v => String(v ?? '').toLowerCase().includes(q))
    );
});

const crossCount = computed(() => filteredItems.value.filter(i => i.is_cross_sale).length);
const notLoadedIds = computed(() =>
    items.value.filter(i => i.entity_type === 'deal' && i.products_loaded === 0).map(i => i.id)
);

const rowsTotal = computed(() => productRows.value.reduce((s, r) => s + (r.sum || 0), 0));
const amountDiff = computed(() =>
    productDeal.value ? Math.round(((productDeal.value.amount || 0) - rowsTotal.value) * 100) / 100 : 0
);
const normName = (s: string) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
const fieldMismatch = computed(() => {
    const d = productDeal.value;
    if (!d?.product_field || !d?.products_list) return false;
    return !normName(d.products_list).includes(normName(d.product_field));
});

const setEntity = (entity: 'deals' | 'leads') => {
    filters.entity = entity;
    if (entity === 'leads') {
        filters.cross_only = false;
        if (filters.sort === 'amount_desc') filters.sort = 'days_asc';
    }
    loadStuck();
};

const savePortal = () => {
    portalUrl.value = portalUrl.value.trim().replace(/\/+$/, '');
    localStorage.setItem('b24_portal_url', portalUrl.value);
    showSettings.value = false;
};

const b24Link = (item: any): string => {
    const base = portalUrl.value.trim().replace(/\/+$/, '');
    if (!base) return '';
    const type = item.entity_type === 'deal' ? 'deal' : 'lead';
    return `${base}/crm/${type}/details/${item.id}/`;
};

const loadDictionaries = async () => {
    try {
        const [resDepts, resUsers, resBases, resProducts, resOkved, resSources] = await Promise.all([
            fetch(`${API}/departments`),
            fetch(`${API}/users`),
            fetch(`${API}/bases`),
            fetch(`${API}/products`),
            fetch(`${API}/okved`),
            fetch(`${API}/sources`)
        ]);
        if (resDepts.ok) departments.value = await resDepts.json();
        if (resUsers.ok) managers.value = await resUsers.json();
        if (resBases.ok) bases.value = await resBases.json();
        if (resProducts.ok) products.value = await resProducts.json();
        if (resOkved.ok) okvedList.value = await resOkved.json();
        if (resSources.ok) sources.value = await resSources.json();
    } catch (e) {
        console.error('Ошибка загрузки справочников', e);
    }
};

const loadStuck = async () => {
    loading.value = true;
    error.value = '';
    const params = new URLSearchParams();
    params.append('entity', filters.entity);
    params.append('days', String(filters.days || 7));
    if (filters.maxDays) params.append('maxDays', String(filters.maxDays));
    params.append('sort', filters.sort);
    params.append('limit', String(filters.limit));
    if (filters.source_id) params.append('source_id', filters.source_id);
    if (filters.department_id) params.append('department_id', String(filters.department_id));
    if (filters.manager_id) params.append('manager_id', String(filters.manager_id));
    if (filters.base_id) params.append('base_id', String(filters.base_id));
    if (filters.product_id) params.append('product_id', String(filters.product_id));
    if (filters.okved) params.append('okved', filters.okved);
    if (filters.entity === 'deals' && filters.onlyTm) params.append('onlyTm', 'true');
    if (filters.cross_only) params.append('cross_only', 'true');
    try {
        const res = await fetch(`${API}/analytics/stuck?${params.toString()}`);
        if (res.ok) {
            items.value = await res.json();
        } else {
            const data = await res.json().catch(() => ({}));
            error.value = data.error || 'Ошибка загрузки зависших карточек';
            items.value = [];
        }
    } catch {
        error.value = 'Нет связи с сервером';
        items.value = [];
    } finally {
        loading.value = false;
    }
};

const stopPolling = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
};

const pollProductsStatus = () => {
    stopPolling();
    pollTimer = setInterval(async () => {
        try {
            const res = await fetch(`${API}/sync-products/status`);
            if (!res.ok) return;
            const st = await res.json();
            if (st.running) {
                syncBtnText.value = `Загружено ${st.done} / ${st.total}…`;
                syncMessage.value = `Догрузка сделок с экрана: ${st.done}/${st.total} (готово: ${st.complete}, ждут Chatium: ${st.waitingChatium})`;
            } else {
                stopPolling();
                syncLoading.value = false;
                syncMessage.value = `Готово: проверено ${st.total} сделок (загружено: ${st.complete}, ждут Chatium: ${st.waitingChatium}).`;
                await loadStuck();
            }
        } catch {  }
    }, 2000);
};

const triggerProductsSync = async () => {
    const ids = notLoadedIds.value;
    if (!ids.length) return;
    syncLoading.value = true;
    syncBtnText.value = `0 / ${ids.length}…`;
    syncMessage.value = `Запущена точечная догрузка ${ids.length} сделок с экрана…`;
    try {
        const res = await fetch(`${API}/sync-products`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids })
        });
        const data = await res.json();
        if (!res.ok) {
            syncMessage.value = data.error || 'Не удалось запустить догрузку';
            syncLoading.value = false;
            return;
        }
        pollProductsStatus();
    } catch {
        syncMessage.value = 'Не удалось запустить догрузку товаров';
        syncLoading.value = false;
    }
};

const openProducts = async (item: any) => {
    showProductsModal.value = true;
    productsLoading.value = true;
    productDeal.value = null;
    productRows.value = [];
    const wasUnloaded = item.products_loaded === 0;
    try {
        const res = await fetch(`${API}/deals/${item.id}/products`);
        if (res.ok) {
            const data = await res.json();
            productDeal.value = data.deal;
            productRows.value = data.rows || [];
            if (wasUnloaded && data.deal?.products_list !== null) loadStuck();
        }
    } catch (e) {
        console.error('Ошибка загрузки товаров сделки', e);
    } finally {
        productsLoading.value = false;
    }
};

const formatDate = (dateStr: string) => {
    if (!dateStr) return '—';
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return '—';
    return new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }).format(d);
};

const getDaysSeverity = (days: number) => {
    if (days >= 30) return 'severity-high';
    if (days >= 14) return 'severity-medium';
    return 'severity-low';
};

const csvCell = (v: any): string => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const exportCSV = (full: boolean) => {
    if (filteredItems.value.length === 0) return;
    let csv: string;
    if (full) {
        csv = 'ID;Сущность;Ссылка;База;Продукт;Товары (кратко);Товары (полное);Кросс;ОКВЭД;Компания;ИНН;Ответственный;Менеджер ТМ;Отдел;Стадия;Воронка;Последний контакт;Дней без движения;Сумма;Связанных сделок\n';
        filteredItems.value.forEach(i => {
            csv += [
                i.id, i.entity_type === 'deal' ? 'Сделка' : 'Лид', b24Link(i),
                i.base_name, shortenProductName(i.product_name),
                shortenProductsList(i.products_list).join(', '), i.products_list,
                i.is_cross_sale ? 'да' : 'нет', i.okved, i.company_title, i.inn,
                i.manager_name, i.tm_manager_name || '', i.department_name, i.stage,
                i.category_name, formatDate(i.last_contact_at), i.days_stuck, i.amount || 0, i.deals_count ?? ''
            ].map(csvCell).join(';') + '\n';
        });
    } else {
        csv = 'ID;Сущность;Дней без движения\n';
        filteredItems.value.forEach(i => {
            csv += [i.id, i.entity_type === 'deal' ? 'Сделка' : 'Лид', i.days_stuck].map(csvCell).join(';') + '\n';
        });
    }
    const blob = new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    const url = URL.createObjectURL(blob);
    link.setAttribute('href', url);
    link.setAttribute('download', `Зависшие_${filters.entity}_от_${filters.days}_дней${full ? '' : '_только_ID'}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
};

onMounted(() => {
    loadDictionaries();
    loadStuck();
});
onUnmounted(stopPolling);
</script>

<style scoped>
.stuck-entities { width: 100%; font-family: Arial, sans-serif; }
.header-row { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #f5f6fa; padding-bottom: 12px; margin-bottom: 14px; flex-wrap: wrap; gap: 12px; }
.subtitle { color: #7f8c8d; font-size: 13px; margin: 4px 0 0; max-width: 720px; }
.header-actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.entity-toggle { display: flex; gap: 8px; }
.toggle-btn { background: #ecf0f1; border: none; padding: 9px 16px; border-radius: 6px; cursor: pointer; font-weight: bold; color: #34495e; font-size: 13px; transition: 0.2s; }
.toggle-btn.active { background: #3498db; color: white; }
.btn-settings { background: #f4f6f7; border: 1px solid #ddd; padding: 8px 13px; border-radius: 6px; cursor: pointer; color: #34495e; font-size: 13px; font-weight: bold; }
.btn-settings.warn { background: #fff8ec; border-color: #f39c12; color: #d35400; }
.btn-settings:hover { background: #e8ecee; }
.settings-card { background: white; border: 1px solid #eee; border-left: 4px solid #3498db; border-radius: 10px; padding: 14px 18px; margin-bottom: 14px; }
.settings-label { display: block; font-size: 11px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; letter-spacing: 0.4px; margin-bottom: 8px; }
.settings-row { display: flex; gap: 10px; flex-wrap: wrap; }
.settings-row .filter-input { flex: 1; min-width: 240px; }
.settings-hint { display: block; margin-top: 8px; color: #95a5a6; font-size: 12px; }
.btn-save { background: #3498db; color: white; border: none; padding: 9px 18px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }
.btn-save:hover { background: #2980b9; }

.filters-card { background: white; padding: 14px 16px; border-radius: 10px; border: 1px solid #eee; margin-bottom: 14px; display: flex; gap: 10px 12px; flex-wrap: wrap; align-items: flex-end; box-shadow: 0 2px 10px rgba(0,0,0,0.02); }
.filter-group { flex: 1; min-width: 130px; display: flex; flex-direction: column; gap: 5px; }
.filter-group label { font-size: 10px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; letter-spacing: 0.4px; }
.filter-input { padding: 8px 10px; border: 1px solid #ddd; border-radius: 6px; font-size: 13px; background: white; color: #2c3e50; outline: none; width: 100%; box-sizing: border-box; }
.filter-actions { min-width: 210px; }
.checks-row { display: flex; gap: 6px; flex-wrap: wrap; }
.tm-checkbox, .cross-checkbox { display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: bold; padding: 5px 9px; border-radius: 6px; cursor: pointer; text-transform: none !important; letter-spacing: 0 !important; }
.tm-checkbox { color: #1e8449; background: #eafaf1; border: 1px solid #a9dfbf; }
.cross-checkbox { color: #d35400; background: #fef5e7; border: 1px solid #fad7a0; }
.export-buttons { display: flex; gap: 6px; }
.btn-export { padding: 8px 12px; background: #27ae60; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 12px; white-space: nowrap; }
.btn-export:hover:not(:disabled) { background: #2ecc71; }
.btn-export-ids { padding: 8px 10px; background: #f4f6f7; color: #34495e; border: 1px solid #ddd; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 12px; white-space: nowrap; }
.btn-export:disabled, .btn-export-ids:disabled { background: #bdc3c7; color: white; cursor: not-allowed; border-color: #bdc3c7; }

.error-banner { background: #fdedec; border: 1px solid #e74c3c; color: #c0392b; padding: 12px 16px; border-radius: 8px; margin-bottom: 12px; font-size: 13px; }
.warn-banner { background: #fffcf5; border: 1px solid #f39c12; padding: 12px 16px; border-radius: 8px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; font-size: 13px; color: #d35400; }
.warn-sub { display: block; color: #a04000; font-size: 12px; margin-top: 3px; font-weight: normal; }
.btn-warn { background: #f39c12; color: white; border: none; padding: 8px 14px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 12px; white-space: nowrap; }
.btn-warn:disabled { background: #bdc3c7; cursor: not-allowed; }
.sync-message { font-size: 13px; color: #27ae60; margin-bottom: 12px; font-weight: bold; }

.card { background: white; padding: 16px 18px; border-radius: 10px; border: 1px solid #eee; box-shadow: 0 2px 10px rgba(0,0,0,0.02); }
.table-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.search-input { max-width: 400px; }
.stats-line { font-size: 13px; color: #7f8c8d; display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.portal-hint { font-size: 12px; color: #d35400; background: #fff8ec; border: 1px solid #fad7a0; padding: 4px 10px; border-radius: 6px; cursor: pointer; font-weight: bold; }
.table-responsive { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.scroll-540 { max-height: 540px; overflow: auto; }

.data-table { width: 100%; border-collapse: separate; border-spacing: 0; table-layout: fixed; min-width: 860px; }
.modal-table { table-layout: auto; min-width: 580px; }
.data-table th, .data-table td { padding: 9px 10px; border-bottom: 1px solid #f0f0f0; text-align: left; font-size: 12.5px; vertical-align: top; }
.data-table th { background: #f5f6fa; color: #7f8c8d; font-weight: bold; font-size: 11px; text-transform: uppercase; letter-spacing: 0.3px; position: sticky; top: 0; z-index: 3; }
.data-table th.sticky-col { position: sticky; left: 0; z-index: 5; background: #f5f6fa; box-shadow: 2px 0 6px -2px rgba(0,0,0,.1); }
.data-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #ffffff; box-shadow: 2px 0 6px -2px rgba(0,0,0,.08); }
.data-table tbody tr:hover td { background: #fafcff; }
.cell-wrap { white-space: normal; word-break: break-word; line-height: 1.35; }
.cell-id { white-space: nowrap; }
.primary-text { font-weight: bold; color: #2c3e50; }
.tm-owner-line { font-size: 11px; color: #1e8449; font-weight: bold; margin-top: 2px; }
.sub-line { font-size: 11px; color: #7f8c8d; margin-top: 3px; }
.clamp-2 { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }

.id-line { margin-bottom: 5px; }
.stuck-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.id-badge { padding: 3px 7px; border-radius: 4px; font-weight: bold; font-size: 11.5px; display: inline-block; }
.id-badge.deal { background: #e3f2fd; color: #1d6fa5; border: 1px solid #bbdefb; }
.id-badge.lead { background: #f4ecf7; color: #7d3c98; border: 1px solid #d7bde2; }
.id-link { text-decoration: none; cursor: pointer; }
.id-link.deal:hover { background: #2980b9; color: white; }
.id-link.lead:hover { background: #7d3c98; color: white; }

.goods-list { display: flex; flex-direction: column; gap: 3px; cursor: pointer; }
.goods-item { color: #2c3e50; font-size: 12px; line-height: 1.3; padding: 2px 6px; background: #f6f8fc; border-radius: 4px; border-left: 2px solid #4c6fff; }
.goods-list:hover .goods-item { background: #eef2ff; color: #2980b9; }
.goods-muted { color: #95a5a6 !important; border-left-color: #d5dbe8 !important; background: #fafafa !important; }
.more-badge { font-size: 10px; font-weight: bold; color: #4c6fff; align-self: flex-start; padding-left: 4px; }
.badges-row { display: flex; gap: 4px; flex-wrap: wrap; margin-top: 4px; }

.tariff-badge { background: #eef2ff; color: #3a59e8; border: 1px solid #c7d4ff; padding: 1px 5px; border-radius: 4px; font-size: 10px; font-weight: bold; }
.cross-badge { background: #fef5e7; color: #d35400; border: 1px solid #fad7a0; padding: 1px 5px; border-radius: 4px; font-size: 10px; font-weight: bold; }
.main-badge { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; }

.company-meta { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; margin-top: 4px; }
.inn { font-size: 11px; color: #95a5a6; }
.okved-badge { background: #f4ecf7; color: #7d3c98; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; }
.dept-badge { display: inline-block; margin-top: 4px; background: #f4f6f7; color: #34495e; padding: 2px 6px; border-radius: 4px; font-size: 11px; }
.days-badge { padding: 2px 7px; border-radius: 10px; font-weight: bold; font-size: 11px; display: inline-block; }
.severity-low { background: #fef9e7; color: #d68910; }
.severity-medium { background: #fbeee6; color: #d35400; }
.severity-high { background: #fdedec; color: #c0392b; }

.empty { text-align: center; color: #7f8c8d; padding: 25px !important; }
.muted { color: #95a5a6; font-size: 12px; }
.note { margin: 14px 0 0; font-size: 12px; color: #95a5a6; line-height: 1.5; }
.note code { background: #f5f6fa; padding: 1px 5px; border-radius: 3px; }
.full-legal-name { font-size: 11px; color: #95a5a6; margin-top: 4px; line-height: 1.35; }

.modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.modal-content { background: white; border-radius: 12px; width: 100%; max-width: 950px; max-height: 90vh; display: flex; flex-direction: column; box-shadow: 0 10px 30px rgba(0,0,0,0.2); }
.modal-header { display: flex; justify-content: space-between; align-items: center; padding: 18px 20px; border-bottom: 1px solid #eee; }
.btn-close { background: none; border: none; font-size: 20px; cursor: pointer; color: #7f8c8d; }
.btn-close:hover { color: #e74c3c; }
.modal-body { padding: 20px; overflow-y: auto; }
.deal-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 8px 18px; background: #f8f9fa; padding: 14px; border-radius: 8px; margin-bottom: 14px; font-size: 13px; color: #2c3e50; }
.info-label { color: #7f8c8d; }
.modal-warn { background: #fffcf5; border: 1px solid #f39c12; color: #d35400; padding: 10px 14px; border-radius: 6px; font-size: 13px; margin-bottom: 12px; }
.totals { display: flex; justify-content: space-between; align-items: center; gap: 15px; flex-wrap: wrap; margin-top: 14px; padding-top: 12px; border-top: 1px solid #eee; font-size: 13px; color: #34495e; }
.diff-warn { color: #c0392b; font-weight: bold; }
.diff-ok { color: #27ae60; font-weight: bold; }
@media (max-width: 768px) {
    .filter-group { min-width: 100%; }
    .search-input { max-width: 100%; }
}
</style>