<template>
    <div class="director-dashboard">
        <div class="header-row">
            <div>
                <h2 style="margin: 0; color: #2c3e50;">Сводка по компании</h2>
                <p class="subtitle">Звонки, лиды, оплаты, базы, источники ТМ, продукты и тарифы, ОКВЭД, отказы по конкурентам и качество данных</p>
            </div>
            <div class="header-actions">
                <button @click="showSettings = !showSettings" class="btn-settings">⚙️ Портал</button>
                <button @click="recalcStats" class="btn-recalc" :disabled="recalcLoading || martRefreshing">
                    {{ recalcLoading ? 'Пересчёт…' : '🔄 Пересчитать агрегаты' }}
                </button>
                <button @click="exportReport" class="btn-export" :disabled="loading">📥 Экспорт отчёта</button>
            </div>
        </div>

        <div v-if="showSettings" class="settings-card">
            <label class="settings-label">Адрес портала Битрикс24 для ссылок на карточки</label>
            <div class="settings-row">
                <input v-model="portalUrl" placeholder="https://yourcompany.bitrix24.ru" class="filter-input" />
                <button @click="savePortal" class="btn-save">Сохранить</button>
            </div>
            <small class="settings-hint">Хранится в браузере, отдельно от адреса Chatium API.</small>
        </div>

        <div class="status-stack">
            <div v-if="syncStatus" class="sync-bar" :class="{ warn: syncStatus.incomplete }">
                <span>Синхронизация сделок: <strong>{{ formatTs(dealsSyncTs) }}</strong></span>
                <span v-if="syncStatus.products_pending > 0" class="sync-warn-text">
                    Товары не загружены у {{ syncStatus.products_pending }} сделок
                </span>
                <span v-else class="sync-ok-text">Данные полные</span>
                <span v-if="recalcMsg" class="sync-ok-text">{{ recalcMsg }}</span>
            </div>

            <div v-if="datamartStatus" class="dm-bar" :class="{ running: datamartStatus.running || martRefreshing }">
                <div class="dm-bar-main">
                    <div class="dm-info">
                        <span class="dm-badge">🏛️ Витрина v{{ datamartStatus.version }}</span>
                        <span>Обновлена: <strong>{{ formatTs(datamartStatus.lastRunAt) }}</strong></span>
                        <span v-if="datamartStatus.lastDurationMs > 0" class="dm-meta">
                            сборка: <strong>{{ datamartStatus.lastDurationMs }} мс</strong>
                        </span>
                        <span class="dm-meta">
                            строк: <strong>{{ money(datamartStatus.total_rows) }}</strong>
                        </span>
                        <span v-if="lastServerMs !== null" class="dm-speed" title="Время ответа /api/analytics/director-bundle">
                            ⚡ {{ lastServerMs }} мс
                        </span>
                        <span class="dm-meta">авто каждые {{ datamartStatus.intervalMinutes || 5 }} мин</span>
                        <span v-if="martMsg" class="sync-ok-text">{{ martMsg }}</span>
                    </div>
                    <div class="dm-actions">
                        <button @click="showDatamartDetails = !showDatamartDetails" class="btn-dm-toggle">
                            {{ showDatamartDetails ? 'Скрыть таблицы ▲' : `Таблицы (${datamartStatus.marts?.length || 0}) ▼` }}
                        </button>
                        <button @click="refreshDatamartNow" class="btn-dm-refresh" :disabled="martRefreshing || datamartStatus.running">
                            {{ martRefreshing || datamartStatus.running ? 'Обновление…' : '⚡ Обновить витрину' }}
                        </button>
                    </div>
                </div>

                <div v-if="showDatamartDetails && datamartStatus.marts?.length" class="dm-details">
                    <div class="dm-table-wrap">
                        <table class="dm-mini-table">
                            <thead>
                                <tr>
                                    <th>Таблица витрины</th>
                                    <th>Назначение</th>
                                    <th style="text-align: right;">Строк</th>
                                    <th style="text-align: right;">Сборка</th>
                                    <th>Обновлена</th>
                                    <th>Статус</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-for="m in datamartStatus.marts" :key="m.mart_name">
                                    <td><code>{{ m.mart_name }}</code></td>
                                    <td class="muted">{{ martLabel(m.mart_name) }}</td>
                                    <td style="text-align: right; font-weight: bold;">{{ money(m.rows_count) }}</td>
                                    <td style="text-align: right;" class="muted">{{ m.duration_ms }} мс</td>
                                    <td class="muted">{{ formatTs(m.updated_at) }}</td>
                                    <td>
                                        <span :class="['dm-st', m.status === 'ready' ? 'ok' : 'err']">
                                            {{ m.status === 'ready' ? 'готова' : (m.last_error || m.status) }}
                                        </span>
                                    </td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>

        <div class="filters-card">
            <div class="filter-group" style="max-width: 185px;">
                <label>Период</label>
                <select v-model="filters.period" @change="loadAnalytics" class="filter-input">
                    <option value="all">За всё время</option>
                    <option value="today">Сегодня</option>
                    <option value="yesterday">Вчера</option>
                    <option value="day">Конкретный день</option>
                    <option value="week">Последние 7 дней</option>
                    <option value="month">Последние 30 дней</option>
                    <option value="exact_month">Выбрать месяц</option>
                </select>
            </div>
            <div v-if="filters.period === 'day'" class="filter-group" style="max-width: 165px;">
                <label>Дата</label>
                <input type="date" v-model="filters.customDate" @change="loadAnalytics" class="filter-input picker-highlight" />
            </div>
            <div v-if="filters.period === 'exact_month'" class="filter-group" style="max-width: 165px;">
                <label>Месяц</label>
                <input type="month" v-model="filters.customMonth" @change="loadAnalytics" class="filter-input picker-highlight" />
            </div>
            <div class="filter-group">
                <label>Отдел</label>
                <select v-model="filters.department_id" @change="loadAnalytics" class="filter-input">
                    <option value="TM_ALL">★ Весь ТМ (Корп + Масс)</option>
                    <option value="">Все отделы (вкл. ОП)</option>
                    <option v-for="d in departmentsList" :key="d.id" :value="d.id">{{ d.name }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Источник</label>
                <select v-model="filters.source_id" @change="loadAnalytics" class="filter-input">
                    <option value="">Все источники</option>
                    <option value="TM">★ Все источники ТМ (Холод / Ивент)</option>
                    <option v-for="s in sourcesList" :key="s.id" :value="s.id">
                        {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
                    </option>
                </select>
            </div>
            <div class="filter-group autocomplete-wrapper">
                <label>База</label>
                <input v-model="searchBaseQuery" @focus="showBaseDropdown = true"
                       @blur="hideBaseDropdown" @input="handleBaseInput"
                       placeholder="Поиск по базам…" class="filter-input" />
                <div v-if="showBaseDropdown && filteredBasesList.length" class="dropdown-list">
                    <div v-for="b in filteredBasesList" :key="b.id" @mousedown.prevent="selectBaseFilter(b)" class="dropdown-item">
                        {{ b.name }}
                    </div>
                </div>
            </div>
            <div class="filter-group">
                <label>Менеджер</label>
                <select v-model="filters.manager_id" @change="loadAnalytics" class="filter-input">
                    <option value="">Все менеджеры</option>
                    <option v-for="m in visibleManagersSelect" :key="m.id" :value="m.bitrix_id">
                        {{ m.login }}<template v-if="m.department_name"> — {{ m.department_name }}</template>
                    </option>
                </select>
            </div>
            <div class="filter-group">
                <label>Продукт</label>
                <select v-model="filters.product_id" @change="loadAnalytics" class="filter-input">
                    <option value="">Все продукты</option>
                    <option v-for="p in productsList" :key="p.id" :value="p.id">{{ shortenProductName(p.name) }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>ОКВЭД</label>
                <select v-model="filters.okved" @change="loadAnalytics" class="filter-input">
                    <option value="">Все ОКВЭД</option>
                    <option v-for="o in okvedList" :key="o.code" :value="o.code">
                        {{ o.code }}{{ o.name ? ' — ' + o.name : '' }}
                    </option>
                </select>
            </div>
            <div class="filter-group" style="max-width: 170px;">
                <label> </label>
                <label class="tm-checkbox">
                    <input type="checkbox" v-model="filters.onlyTm" @change="loadAnalytics" />
                    <span>Только от ТМ</span>
                </label>
            </div>
        </div>
        <p v-if="filters.okved" class="filter-hint">
            ОКВЭД фильтрует сделки, базы, отказы и продукты. Звонки и дневная динамика считаются без разреза ОКВЭД —
            недоступный разрез не подменяется нулём.
        </p>

        <div v-if="loading && !hasLoadedOnce" class="empty">Загрузка аналитики…</div>
        <div v-else class="dashboard-grid" :class="{ 'is-refreshing': loading }">

            <div v-if="dataIssues.total > 0" class="data-issues-banner">
                <div class="issues-left">
                    <span style="font-size: 24px;">⚠️</span>
                    <div>
                        <h4 style="margin: 0; color: #c0392b;">Проблемы качества данных ({{ dataIssues.total }})</h4>
                        <p class="issues-sub">Сделки без продукта, ИНН, ОКВЭД, база, ответственный, расхождение продукта и товаров, неоднозначные связи, звонки без карточки, квалификация.</p>
                    </div>
                </div>
                <button @click="showIssuesModal = true" class="btn-issues">Посмотреть детали</button>
            </div>

            <div class="kpi-grid">
                <div class="kpi-card">
                    <div class="kpi-title">📞 Наборы</div>
                    <div class="kpi-value">{{ kpiCurrent.calls }}</div>
                    <div v-if="filters.period !== 'all'" class="kpi-trend" :class="trendClass(kpiCurrent.calls, kpiPrev.calls)">
                        {{ trendArrow(kpiCurrent.calls, kpiPrev.calls) }} {{ Math.abs(kpiCurrent.calls - kpiPrev.calls) }}
                        ({{ trendPct(kpiCurrent.calls, kpiPrev.calls) }}%) <span class="trend-sub">к прошлому периоду</span>
                    </div>
                </div>
                <div class="kpi-card">
                    <div class="kpi-title">🗣 Разговоры</div>
                    <div class="kpi-value" style="color: #16a085;">{{ kpiCurrent.conversations }}</div>
                    <div class="kpi-sub">% дозвона: <strong>{{ connectionRate }}%</strong> (порог 45/59 по квалификации)</div>
                </div>
                <div class="kpi-card">
                    <div class="kpi-title">💎 Кач. лиды</div>
                    <div class="kpi-value" style="color: #3498db;">{{ kpiCurrent.leads }}</div>
                    <div v-if="filters.period !== 'all'" class="kpi-trend" :class="trendClass(kpiCurrent.leads, kpiPrev.leads)">
                        {{ trendArrow(kpiCurrent.leads, kpiPrev.leads) }} {{ Math.abs(kpiCurrent.leads - kpiPrev.leads) }}
                        ({{ trendPct(kpiCurrent.leads, kpiPrev.leads) }}%) <span class="trend-sub">к прошлому периоду</span>
                    </div>
                </div>
                <div class="kpi-card">
                    <div class="kpi-title">💳 Оплаты (шт)</div>
                    <div class="kpi-value" style="color: #27ae60;">{{ kpiCurrent.deals }}</div>
                    <div v-if="filters.period !== 'all'" class="kpi-trend" :class="trendClass(kpiCurrent.deals, kpiPrev.deals)">
                        {{ trendArrow(kpiCurrent.deals, kpiPrev.deals) }} {{ Math.abs(kpiCurrent.deals - kpiPrev.deals) }}
                        ({{ trendPct(kpiCurrent.deals, kpiPrev.deals) }}%) <span class="trend-sub">к прошлому периоду</span>
                    </div>
                </div>
                <div class="kpi-card">
                    <div class="kpi-title">💰 Выручка (₽)</div>
                    <div class="kpi-value" style="color: #27ae60;">{{ money(kpiCurrent.revenue) }}</div>
                    <div v-if="filters.period !== 'all'" class="kpi-trend" :class="trendClass(kpiCurrent.revenue, kpiPrev.revenue)">
                        {{ trendArrow(kpiCurrent.revenue, kpiPrev.revenue) }} {{ money(Math.abs(kpiCurrent.revenue - kpiPrev.revenue)) }}
                        ({{ trendPct(kpiCurrent.revenue, kpiPrev.revenue) }}%) <span class="trend-sub">к прошлому периоду</span>
                    </div>
                </div>
            </div>

            <div class="card" v-if="filters.base_id" style="border-left: 4px solid #9b59b6;">
                <div class="card-head">
                    <h3 style="margin: 0;">📊 Отработка базы «{{ selectedBaseName }}» по менеджерам</h3>
                    <div class="metric-toggle">
                        <button @click="baseChartMetric = 'calls'" :class="['metric-btn', { active: baseChartMetric === 'calls' }]">Звонки и разговоры</button>
                        <button @click="baseChartMetric = 'leads'" :class="['metric-btn', { active: baseChartMetric === 'leads' }]">Кач. лиды и оплаты</button>
                        <button @click="baseChartMetric = 'revenue'" :class="['metric-btn', { active: baseChartMetric === 'revenue' }]">Выручка</button>
                    </div>
                </div>
                <div v-if="managers.length === 0" class="empty">По этой базе нет активности за период.</div>
                <div v-else class="chart-container" style="height: 300px;"><Bar :data="baseManagersChartData" :options="chartOptions" /></div>
            </div>

            <div class="card" v-if="dailyStats.length > 0">
                <h3>📈 Динамика звонков</h3>
                <div class="chart-container" style="height: 250px;"><Bar :data="chartData" :options="chartOptions" /></div>
            </div>

            <div class="split-row">
                <div class="card" style="flex: 1; border-left: 4px solid #3498db;">
                    <h3>💎 Кач. лиды по продуктам баз</h3>
                    <div class="table-responsive scroll-320">
                        <table class="data-table">
                            <thead><tr><th>Продукт</th><th style="text-align: right;">Кач. лидов</th></tr></thead>
                            <tbody>
                                <tr v-if="productsStats.length === 0"><td colspan="2" class="empty">Нет качественных лидов</td></tr>
                                <tr v-for="p in productsStats" :key="p.product_name">
                                    <td :title="p.product_name">{{ shortenProductName(p.product_name) }}</td>
                                    <td style="text-align: right; font-weight: bold; color: #3498db;">{{ p.quality_leads }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
                <div class="card" style="flex: 1; border-left: 4px solid #f39c12;">
                    <h3>📞 Связь звонков с карточками Б24</h3>
                    <div class="conn-row"><span>Звонки с привязкой к лиду / сделке / базе:</span><strong style="color:#27ae60;">{{ callsConnectionStats.assigned_calls || 0 }}</strong></div>
                    <div class="conn-row">
                        <span>Звонки без привязанной карточки (лида / сделки):</span>
                        <strong style="color:#e74c3c;">
                            <span class="drilldown-link" @click="showIssuesModal = true" title="Открыть примеры в проверке качества данных">
                                {{ callsConnectionStats.unassigned_calls || 0 }}
                            </span>
                        </strong>
                    </div>
                    <div class="conn-row"><span>Исходящие наборы:</span><strong>{{ callsConnectionStats.outgoing_calls || 0 }}</strong></div>
                    <div class="conn-total">Всего загружено звонков за период: {{ callsConnectionStats.total_calls || 0 }}</div>
                </div>
            </div>

            <div class="card" style="border-left: 4px solid #16a085;">
                <div class="card-head">
                    <div>
                        <h3 style="margin: 0;">📦 Продажи по продуктам и тарифам</h3>
                        <span class="hint" style="margin-left: 0;">верхний уровень свёрнут по продуктам (КЦР, Доки, ЭПД и др.); клик раскрывает тарифы</span>
                    </div>
                    <div class="prod-controls">
                        <select v-model="filters.prod_tm_mode" @change="loadAnalytics" class="filter-input prod-mode-sel">
                            <option value="all">Срез: общие фильтры</option>
                            <option value="source">Срез: только источник ТМ</option>
                            <option value="segment">Срез: по сегментации ТМ</option>
                            <option value="both">Срез: источник или сегмент ТМ</option>
                        </select>
                        <input v-model="productSearch" placeholder="Поиск продукта или тарифа…" class="filter-input prod-search" />
                        <div class="metric-toggle">
                            <button @click="productViewMode = 'grouped'" :class="['metric-btn teal', { active: productViewMode === 'grouped' }]">
                                Продукты ({{ filteredGroups.length }})
                            </button>
                            <button @click="productViewMode = 'flat'" :class="['metric-btn teal', { active: productViewMode === 'flat' }]">
                                Все тарифы ({{ filteredFlatProducts.length }})
                            </button>
                        </div>
                        <button v-if="productViewMode === 'grouped' && filteredGroups.length > 0"
                                @click="toggleAllGroups" class="btn-expand-all">
                            {{ allGroupsExpanded ? 'Свернуть все' : 'Развернуть все' }}
                        </button>
                    </div>
                </div>

                <div v-if="productViewMode === 'grouped'" class="table-responsive scroll-460">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">Продукт / Тариф</th>
                                <th style="text-align: center;">Тарифов</th>
                                <th style="text-align: right;">Сделок</th>
                                <th style="text-align: right;">Кол-во</th>
                                <th style="text-align: right;">Сумма строк</th>
                                <th style="text-align: right;">Оплачено (S)</th>
                                <th style="text-align: right;">Кросс ₽</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="filteredGroups.length === 0">
                                <td colspan="7" class="empty">Данные по продуктам и тарифам не найдены</td>
                            </tr>
                            <template v-for="g in filteredGroups" :key="g.product_group">
                                <tr class="group-row" :class="{ expanded: isGroupExpanded(g.product_group) }" @click="toggleGroup(g.product_group)">
                                    <td class="wrap-cell sticky-col">
                                        <span class="chevron">{{ isGroupExpanded(g.product_group) ? '▼' : '▶' }}</span>
                                        <strong>{{ g.product_group }}</strong>
                                        <span v-if="g.quality_leads > 0" class="lead-mini-badge" :title="`Качественных лидов по продукту: ${g.quality_leads}`">
                                            {{ g.quality_leads }} кач. лид.
                                        </span>
                                    </td>
                                    <td style="text-align: center;">
                                        <span class="tariff-count-badge">{{ g.tariffs_count }}</span>
                                    </td>
                                    <td style="text-align: right;">
                                        <span class="drilldown-link" @click.stop="openDrilldown(null, null, 'all_deals', `Сделки продукта: ${g.product_group}`, { product_group: g.product_group })">
                                            <strong>{{ g.deals_count }}</strong>
                                        </span>
                                    </td>
                                    <td style="text-align: right;">{{ g.quantity }}</td>
                                    <td style="text-align: right; font-weight: bold;">{{ money(g.rows_amount) }} ₽</td>
                                    <td style="text-align: right; color: #27ae60; font-weight: bold;">
                                        <span class="drilldown-link" @click.stop="openDrilldown(null, null, 'paid_deals', `Оплаты продукта: ${g.product_group}`, { product_group: g.product_group })">
                                            {{ money(g.won_amount) }} ₽
                                        </span>
                                    </td>
                                    <td style="text-align: right; color: #d35400; font-weight: bold;">{{ money(g.cross_amount) }} ₽</td>
                                </tr>
                                <tr v-for="(t, tidx) in (isGroupExpanded(g.product_group) ? g.tariffs : [])"
                                    :key="`${g.product_group}-${tidx}`" class="tariff-row">
                                    <td class="tariff-name-cell wrap-cell sticky-col" :title="t.product_name">
                                        <span class="tariff-tree-line">↳</span>
                                        <span>{{ shortenProductName(t.product_name) }}</span>
                                    </td>
                                    <td style="text-align: center;" class="muted">—</td>
                                    <td style="text-align: right;">
                                        <span class="drilldown-link" @click="openDrilldown(null, null, 'all_deals', `Сделки тарифа: ${shortenProductName(t.product_name)}`, { product_name: t.product_name })">
                                            {{ t.deals_count }}
                                        </span>
                                    </td>
                                    <td style="text-align: right;" class="muted">{{ t.quantity }}</td>
                                    <td style="text-align: right;">{{ money(t.rows_amount) }} ₽</td>
                                    <td style="text-align: right; color: #27ae60;">
                                        <span class="drilldown-link" @click="openDrilldown(null, null, 'paid_deals', `Оплаты тарифа: ${shortenProductName(t.product_name)}`, { product_name: t.product_name })">
                                            {{ money(t.won_amount) }} ₽
                                        </span>
                                    </td>
                                    <td style="text-align: right; color: #d35400;">{{ money(t.cross_amount) }} ₽</td>
                                </tr>
                            </template>
                        </tbody>
                    </table>
                </div>

                <div v-else class="table-responsive scroll-460">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">Тариф / товар</th><th>Продукт</th><th style="text-align: right;">Сделок</th>
                                <th style="text-align: right;">Кол-во</th>
                                <th style="text-align: right;">Сумма строк</th>
                                <th style="text-align: right;">Оплачено (S)</th>
                                <th style="text-align: right;">Кросс ₽</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="filteredFlatProducts.length === 0"><td colspan="7" class="empty">Товарные позиции не загружены</td></tr>
                            <tr v-for="(p, idx) in filteredFlatProducts" :key="idx">
                                <td class="wrap-cell sticky-col" :title="p.product_name">
                                    <span class="drilldown-link"
                                          @click="openDrilldown(null, null, 'paid_deals', `Сделки тарифа: ${shortenProductName(p.product_name)}`, { product_name: p.product_name })">
                                        <strong>{{ shortenProductName(p.product_name) }}</strong>
                                    </span>
                                </td>
                                <td><span class="group-pill">{{ p.product_group }}</span></td>
                                <td style="text-align: right;">{{ p.deals_count }}</td>
                                <td style="text-align: right;">{{ p.quantity }}</td>
                                <td style="text-align: right; font-weight: bold;">{{ money(p.rows_amount) }} ₽</td>
                                <td style="text-align: right; color: #27ae60;">{{ money(p.won_amount) }} ₽</td>
                                <td style="text-align: right; color: #d35400; font-weight: bold;">{{ money(p.cross_amount) }} ₽</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card" style="border-left: 4px solid #7d3c98;">
                <h3>🏭 Срез по ОКВЭД <span class="hint">клик по оплатам — детализация</span></h3>
                <div class="table-responsive scroll-320">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">ОКВЭД</th><th>Название</th><th>Лидов передано</th><th>Сделок</th>
                                <th>Оплачено</th><th>Конверсия</th>
                                <th style="text-align: right;">Ср. чек</th>
                                <th style="text-align: right;">Сумма оплат</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="okvedStats.length === 0"><td colspan="8" class="empty">Нет данных по ОКВЭД</td></tr>
                            <tr v-for="o in okvedStats" :key="o.okved_code">
                                <td class="sticky-col"><span class="okved-badge">{{ o.okved_code }}</span></td>
                                <td class="goods-cell muted" :title="o.okved_name">{{ o.okved_name || '—' }}</td>
                                <td>{{ o.leads_transferred || 0 }}</td>
                                <td>{{ o.deals_count }}</td>
                                <td style="color: #27ae60; font-weight: bold;">
                                    <span class="drilldown-link" @click="openDrilldown(null, null, 'won_deals', `Оплаченные сделки ОКВЭД ${o.okved_code}`, { okved: o.okved_code })">
                                        {{ o.won_deals }}
                                    </span>
                                </td>
                                <td><strong>{{ conv(o.won_deals, o.deals_count) }}%</strong></td>
                                <td style="text-align: right;">{{ money(o.avg_check) }} ₽</td>
                                <td style="text-align: right; font-weight: bold; color: #27ae60;">{{ money(o.won_amount) }} ₽</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="split-row">
                <div class="card" style="flex: 2; border-left: 4px solid #e74c3c;">
                    <h3>🛑 Топ причин отказов <span class="hint">клик по строке — лиды причины</span></h3>
                    <div class="table-responsive scroll-320">
                        <table class="data-table interactive-table">
                            <thead>
                                <tr>
                                    <th>Причина</th>
                                    <th style="text-align: center;">Лидов (к прошлому периоду)</th>
                                    <th style="text-align: center;">Доля</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-if="refusals.length === 0"><td colspan="3" class="empty">Нет отказов за период</td></tr>
                                <tr v-for="r in refusals" :key="r.id" @click="openReasonDetails(r)">
                                    <td><strong>{{ r.reason_name }}</strong></td>
                                    <td style="text-align: center; color: #e74c3c; font-weight: bold;">
                                        {{ r.count }}
                                        <span v-html="trendHTML(r.count, prevValue(refusalsPrev, 'id', r.id, 'count'))"></span>
                                    </td>
                                    <td style="text-align: center; color: #7f8c8d;">{{ refusalShare(r.count) }}%</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
                <div class="card" style="flex: 1; border-left: 4px solid #95a5a6;">
                    <h3>🤐 Топ «молчунов»</h3>
                    <p class="card-note" style="margin: -8px 0 12px;">Слили лид, не указав причину</p>
                    <div class="table-responsive scroll-320">
                        <table class="data-table">
                            <thead><tr><th>Менеджер</th><th style="text-align: center;">Кол-во</th></tr></thead>
                            <tbody>
                                <tr v-if="silentManagers.length === 0"><td colspan="2" class="empty">Молчунов нет 🎉</td></tr>
                                <tr v-for="sm in silentManagers" :key="sm.manager_id">
                                    <td>{{ sm.manager_name }}</td>
                                    <td style="text-align: center; font-weight: bold; color: #e74c3c;">{{ sm.silent_count }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="card" style="border-left: 4px solid #c0392b;">
                <h3>⚔️ Отказы по конкурентам (Контур / СБИС / Другие) в разрезе продуктов</h3>
                <div class="table-responsive scroll-320">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">Продукт</th>
                                <th style="text-align: right;">Контур</th>
                                <th style="text-align: right;">СБИС</th>
                                <th style="text-align: right;">Другие конкуренты</th>
                                <th style="text-align: right;">Доля конкурентов</th>
                                <th style="text-align: right;">Прочие причины</th>
                                <th style="text-align: right;">Всего отказов</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="refusalsByProduct.length === 0"><td colspan="7" class="empty">Нет отказов по продуктам за выбранный период</td></tr>
                            <tr v-for="rp in refusalsByProduct" :key="rp.product_group">
                                <td class="sticky-col"><strong>{{ rp.product_group }}</strong></td>
                                <td style="text-align: right; color: #c0392b; font-weight: bold;">{{ rp.kontur || 0 }}</td>
                                <td style="text-align: right; color: #d35400; font-weight: bold;">{{ rp.sbis || 0 }}</td>
                                <td style="text-align: right; color: #7d3c98; font-weight: bold;">{{ rp.other_competitors || 0 }}</td>
                                <td style="text-align: right;">
                                    <span class="comp-share-badge">
                                        {{ conv((rp.kontur || 0) + (rp.sbis || 0) + (rp.other_competitors || 0), rp.total_refusals) }}%
                                    </span>
                                </td>
                                <td style="text-align: right;" class="muted">{{ rp.other_reasons || 0 }}</td>
                                <td style="text-align: right; font-weight: bold;">{{ rp.total_refusals || 0 }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3>🏆 Рейтинг менеджеров <span class="hint">шапка и сотрудник закреплены при прокрутке; подчёркнутые цифры открывают детализацию</span></h3>
                <div class="table-responsive scroll-460">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">Сотрудник</th><th>Звонки</th><th>Разговоры</th><th>Кач. лиды</th>
                                <th>Передано</th><th>Оплаты</th><th style="text-align: right;">Сумма (₽)</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="managers.length === 0"><td colspan="7" class="empty">Нет данных за период</td></tr>
                            <tr v-for="(m, index) in managers" :key="m.manager_id">
                                <td class="sticky-col">
                                    <div class="manager-cell">
                                        <span v-if="index < 3">{{ ['🥇','🥈','🥉'][index] }}</span>
                                        <strong>{{ m.manager_name }}</strong>
                                        <span class="dept-badge" :title="`Порог разговора: ${m.threshold} сек`">{{ m.department_name }}</span>
                                    </div>
                                </td>
                                <td>{{ m.total_calls }} <span v-html="trendHTML(m.total_calls, prevValue(managersPrev, 'manager_id', m.manager_id, 'total_calls'))"></span></td>
                                <td>{{ m.valid_conversations }} <span v-html="trendHTML(m.valid_conversations, prevValue(managersPrev, 'manager_id', m.manager_id, 'valid_conversations'))"></span></td>
                                <td>
                                    <span class="drilldown-link" @click="openDrilldown(m.manager_id, filters.base_id || null, 'quality_leads', `Кач. лиды: ${m.manager_name}`)">{{ m.quality_leads }}</span>
                                    <span v-html="trendHTML(m.quality_leads, prevValue(managersPrev, 'manager_id', m.manager_id, 'quality_leads'))"></span>
                                </td>
                                <td style="color: #8e44ad; font-weight: bold;">{{ m.transfers }} <span v-html="trendHTML(m.transfers, prevValue(managersPrev, 'manager_id', m.manager_id, 'transfers'))"></span></td>
                                <td>
                                    <span class="drilldown-link" @click="openDrilldown(m.manager_id, filters.base_id || null, 'paid_deals', `Сделки: ${m.manager_name}`)">{{ m.paid_deals }}</span>
                                    <span v-html="trendHTML(m.paid_deals, prevValue(managersPrev, 'manager_id', m.manager_id, 'paid_deals'))"></span>
                                </td>
                                <td class="money" style="text-align: right;">
                                    <span class="drilldown-link" @click="openDrilldown(m.manager_id, filters.base_id || null, 'paid_deals', `Выручка: ${m.manager_name}`)">{{ money(m.amount_sum) }}</span>
                                    <span v-html="trendHTML(m.amount_sum, prevValue(managersPrev, 'manager_id', m.manager_id, 'amount_sum'))"></span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3>📁 Эффективность баз <span class="hint">название базы закреплено слева; оплаты привязаны по дате закрытия и сегменту сделки/лида</span></h3>
                <div class="table-responsive scroll-460">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th class="sticky-col">База</th><th>Осн. продукт</th><th>Кач. лиды</th><th>Оплаты</th>
                                <th style="text-align: right;">Осн. продукт ₽</th>
                                <th style="text-align: right;">Кросс ₽</th>
                                <th style="text-align: right;" title="Сумма сделок, у которых товарные позиции ещё не загружены">Не определён ₽</th>
                                <th style="text-align: right;">Итого ₽</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="bases.length === 0"><td colspan="8" class="empty">Нет данных за период</td></tr>
                            <tr v-for="b in bases" :key="b.base_id">
                                <td class="sticky-col"><strong>{{ b.base_name }}</strong></td>
                                <td class="muted prod-short-cell" :title="b.main_product_name">{{ shortenProductName(b.main_product_name) }}</td>
                                <td>
                                    <span class="drilldown-link" @click="openDrilldown(filters.manager_id || null, b.base_id, 'quality_leads', `Кач. лиды базы: ${b.base_name}`)">{{ b.quality_leads }}</span>
                                    <span v-html="trendHTML(b.quality_leads, prevValue(basesPrev, 'base_id', b.base_id, 'quality_leads'))"></span>
                                </td>
                                <td>
                                    <span class="drilldown-link" @click="openDrilldown(filters.manager_id || null, b.base_id, 'paid_deals', `Сделки базы: ${b.base_name}`)">{{ b.paid_deals }}</span>
                                    <span v-if="b.deals_without_lead > 0" class="no-lead-badge" title="Сделки, созданные продажами напрямую с сегментом/источником ТМ (без исходного лида)">+{{ b.deals_without_lead }} без лида</span>
                                    <span v-html="trendHTML(b.paid_deals, prevValue(basesPrev, 'base_id', b.base_id, 'paid_deals'))"></span>
                                </td>
                                <td style="text-align: right; color: #2980b9; font-weight: bold;">{{ money(b.main_amount) }}</td>
                                <td style="text-align: right; color: #d35400; font-weight: bold;">
                                    <span v-if="b.cross_amount > 0" class="drilldown-link" @click="openDrilldown(filters.manager_id || null, b.base_id, 'cross_deals', `Кросс-продажи базы: ${b.base_name}`)">{{ money(b.cross_amount) }}</span>
                                    <span v-else>{{ money(b.cross_amount) }}</span>
                                </td>
                                <td style="text-align: right;" :class="{ 'unknown-amount': b.unknown_amount > 0 }">{{ money(b.unknown_amount) }}</td>
                                <td class="money" style="text-align: right;">
                                    <span class="drilldown-link" @click="openDrilldown(filters.manager_id || null, b.base_id, 'paid_deals', `Выручка базы: ${b.base_name}`)">{{ money(b.amount_sum) }}</span>
                                    <span v-html="trendHTML(b.amount_sum, prevValue(basesPrev, 'base_id', b.base_id, 'amount_sum'))"></span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>
        </div>

        <div v-if="showDrilldownModal" class="modal-overlay" @click.self="showDrilldownModal = false">
            <div class="modal-content">
                <div class="modal-header">
                    <h3 style="margin: 0;">Детализация: <span style="color: #3498db;">{{ drilldownTitle }}</span></h3>
                    <button @click="showDrilldownModal = false" class="btn-close">✖</button>
                </div>
                <div class="modal-body">
                    <div v-if="drilldownLoading" class="empty">Поиск в локальной базе…</div>
                    <template v-else>
                        <div class="modal-toolbar">
                            <span class="muted">Найдено: <strong>{{ drilldownData.length }}</strong> (до 200)</span>
                            <button @click="exportDrilldown" class="btn-export-sm" :disabled="drilldownData.length === 0">📥 CSV</button>
                        </div>
                        <div class="table-responsive">
                            <table class="data-table">
                                <thead>
                                    <tr>
                                        <th>ID</th><th>Дата</th><th>Менеджер</th><th>База</th><th>Источник</th><th>Продукт / тарифы</th>
                                        <th>ОКВЭД</th><th>Компания / ИНН</th><th>Стадия</th>
                                        <th style="text-align: right;">Сумма</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-if="drilldownData.length === 0"><td colspan="10" class="empty">Карточки не найдены</td></tr>
                                    <tr v-for="item in drilldownData" :key="item.type + '-' + item.b24_id">
                                        <td>
                                            <a v-if="b24Link(item.type, item.b24_id)" :href="b24Link(item.type, item.b24_id)" target="_blank" rel="noopener" class="b24-id-badge b24-link">
                                                {{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}
                                            </a>
                                            <span v-else class="b24-id-badge">{{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}</span>
                                        </td>
                                        <td>{{ formatDateTime(item.created_at) }}</td>
                                        <td>{{ item.manager_name }}</td>
                                        <td>{{ item.base_name || '—' }}</td>
                                        <td>
                                            <span>{{ item.source_name || '—' }}</span>
                                            <span v-if="item.type === 'deal' && item.tm_reason && item.tm_reason !== 'other'" class="tm-reason-badge">
                                                {{ tmReasonLabel(item.tm_reason) }}
                                            </span>
                                        </td>
                                        <td class="goods-cell">
                                            <span v-if="item.type === 'deal'" class="drilldown-link" :title="item.products_list" @click="openProducts(item.b24_id)">
                                                <strong>{{ item.product_name }}</strong>
                                                <template v-if="item.products_list && item.products_list !== 'Не загружены'"> · {{ formatShortList(item.products_list) }}</template>
                                            </span>
                                            <span v-else :title="item.products_list">{{ formatShortList(item.products_list) }}</span>
                                            <span v-if="item.is_cross_sale" class="cross-badge">кросс</span>
                                        </td>
                                        <td><span v-if="item.okved" class="okved-badge">{{ item.okved }}</span><span v-else class="muted">—</span></td>
                                        <td class="company-cell">
                                            <div class="company-name">{{ item.company_title || '—' }}</div>
                                            <div class="muted" style="font-size: 11px;">{{ item.inn || 'ИНН не указан' }}</div>
                                        </td>
                                        <td>{{ item.stage || '—' }}</td>
                                        <td style="text-align: right; font-weight: bold; color: #27ae60;">{{ item.amount ? money(item.amount) + ' ₽' : '—' }}</td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                    </template>
                </div>
            </div>
        </div>

        <div v-if="showProducts" class="modal-overlay modal-top" @click.self="showProducts = false">
            <div class="modal-content" style="max-width: 900px;">
                <div class="modal-header">
                    <h3 style="margin: 0;">Товары сделки <span style="color: #2980b9;">#{{ productDeal?.bitrix_deal_id }}</span></h3>
                    <button @click="showProducts = false" class="btn-close">✖</button>
                </div>
                <div class="modal-body">
                    <div v-if="productsLoading" class="empty">Загрузка товарных позиций…</div>
                    <template v-else>
                        <div class="deal-info">
                            <div><span class="muted">Компания:</span> <strong>{{ productDeal?.company_title || '—' }}</strong></div>
                            <div><span class="muted">ИНН:</span> {{ productDeal?.inn || '—' }}</div>
                            <div><span class="muted">ОКВЭД:</span> {{ productDeal?.okved || 'не указан' }}</div>
                            <div><span class="muted">База:</span> {{ productDeal?.base_name || 'Без базы' }}</div>
                            <div><span class="muted">Источник:</span> {{ productDeal?.source_name || '—' }}</div>
                            <div><span class="muted">Осн. продукт базы:</span> {{ shortenProductName(productDeal?.main_product_name || 'не назначен') }}</div>
                            <div><span class="muted">Поле «Продукт» в CRM:</span> {{ shortenProductName(productDeal?.product_field || '—') }}</div>
                            <div><span class="muted">Сумма сделки:</span> <strong style="color:#27ae60;">{{ money(productDeal?.amount) }} ₽</strong></div>
                        </div>
                        <div v-if="fieldMismatch" class="modal-warn">⚠️ Поле «Продукт» в CRM расходится с фактическими товарами. Кросс определяется по товарам.</div>
                        <div v-if="!productDeal?.main_product_name" class="modal-warn">⚠️ У базы не назначен основной продукт — кросс по сделке не определяется.</div>
                        <div class="table-responsive">
                            <table class="data-table">
                                <thead>
                                    <tr>
                                        <th>Товар / тариф</th><th>Группа</th>
                                        <th style="text-align: right;">Кол-во</th>
                                        <th style="text-align: right;">Цена</th>
                                        <th style="text-align: right;">Сумма</th>
                                        <th style="text-align: center;">Тип</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-if="productRows.length === 0"><td colspan="6" class="empty">Позиции не загружены</td></tr>
                                    <tr v-for="(r, idx) in productRows" :key="r.bitrix_row_id || idx">
                                        <td class="wrap-cell">
                                            <strong>{{ shortenProductName(r.product_name) }}</strong>
                                            <div v-if="shortenProductName(r.product_name) !== r.product_name" class="full-legal-name">
                                                {{ r.product_name }}
                                            </div>
                                        </td>
                                        <td class="muted">{{ r.product_group || '—' }}</td>
                                        <td style="text-align: right;">{{ r.quantity }}</td>
                                        <td style="text-align: right;">{{ money(r.price) }}</td>
                                        <td style="text-align: right; font-weight: bold;">{{ money(r.sum) }} {{ r.currency || 'RUB' }}</td>
                                        <td style="text-align: center;">
                                            <span v-if="r.is_cross_sale" class="cross-badge">кросс</span>
                                            <span v-else class="main-badge">основной</span>
                                        </td>
                                    </tr>
                                </tbody>
                            </table>
                        </div>
                        <div class="totals">
                            <span>Сумма строк: <strong>{{ money(rowsTotal) }} ₽</strong></span>
                            <span v-if="Math.abs(amountDiff) > 1" style="color:#c0392b; font-weight:bold;">Расхождение с суммой сделки: {{ money(amountDiff) }} ₽</span>
                            <span v-else style="color:#27ae60; font-weight:bold;">Суммы сходятся</span>
                        </div>
                    </template>
                </div>
            </div>
        </div>

        <div v-if="showIssuesModal" class="modal-overlay" @click.self="showIssuesModal = false">
            <div class="modal-content">
                <div class="modal-header">
                    <h3 style="margin: 0; color: #c0392b;">Отчёт: проблемы качества данных ({{ dataIssues.total }})</h3>
                    <div style="display: flex; gap: 10px; align-items: center;">
                        <button @click="exportIssues" class="btn-export-sm">📥 CSV</button>
                        <button @click="showIssuesModal = false" class="btn-close">✖</button>
                    </div>
                </div>
                <div class="modal-body">
                    <template v-for="g in issueGroups" :key="g.key">
                        <div v-if="dataIssues.details[g.key]?.length" class="issue-block">
                            <h4>{{ g.title }} ({{ dataIssues.details[g.key].length }})</h4>
                            <p class="issue-desc">{{ g.desc }}</p>
                            <div class="issue-list">
                                <template v-for="(item, i) in dataIssues.details[g.key]" :key="i">
                                    <a v-if="g.type && b24Link(g.type, item.id)" :href="b24Link(g.type, item.id)" target="_blank" rel="noopener" class="issue-chip issue-link">{{ g.fmt(item) }}</a>
                                    <span v-else class="issue-chip">{{ g.fmt(item) }}</span>
                                </template>
                            </div>
                        </div>
                    </template>
                    <div v-if="dataIssues.total === 0" class="empty">Проблем не обнаружено 🎉</div>
                    <p class="card-note">Показаны первые 50 записей каждой проверки. Задайте адрес портала Б24 через кнопку «⚙️ Портал», чтобы чипы открывались прямыми ссылками.</p>
                </div>
            </div>
        </div>

        <div v-if="showReasonModal" class="modal-overlay" @click.self="showReasonModal = false">
            <div class="modal-content">
                <div class="modal-header">
                    <h3 style="margin: 0;">Причина: <span style="color: #e74c3c;">{{ selectedReasonName }}</span></h3>
                    <button @click="showReasonModal = false" class="btn-close">✖</button>
                </div>
                <div class="modal-body">
                    <div v-if="reasonLoading" class="empty">Загрузка лидов…</div>
                    <div v-else class="table-responsive">
                        <table class="data-table">
                            <thead>
                                <tr>
                                    <th>ID</th><th>Дата</th><th>Менеджер</th><th>База</th><th>Источник</th>
                                    <th>Продукт</th><th>ОКВЭД</th><th>Статус</th><th>Товары связанных сделок</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-if="detailedLeads.length === 0"><td colspan="9" class="empty">Лиды не найдены</td></tr>
                                <tr v-for="lead in detailedLeads" :key="lead.bitrix_lead_id">
                                    <td>
                                        <a v-if="b24Link('lead', lead.bitrix_lead_id)" :href="b24Link('lead', lead.bitrix_lead_id)" target="_blank" rel="noopener" class="b24-id-badge b24-link">#{{ lead.bitrix_lead_id }}</a>
                                        <span v-else class="b24-id-badge">#{{ lead.bitrix_lead_id }}</span>
                                    </td>
                                    <td>{{ formatDateTime(lead.created_at) }}</td>
                                    <td>{{ lead.manager_name }}</td>
                                    <td>{{ lead.base_name }}</td>
                                    <td class="muted">{{ lead.source_name || '—' }}</td>
                                    <td>{{ shortenProductName(lead.product_name) }}</td>
                                    <td><span v-if="lead.okved" class="okved-badge">{{ lead.okved }}</span><span v-else class="muted">—</span></td>
                                    <td class="muted">{{ lead.status_id }}</td>
                                    <td class="goods-cell" :title="lead.products_list">{{ formatShortList(lead.products_list) }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, onMounted, computed, reactive } from 'vue';
import { Bar } from 'vue-chartjs';
import { Chart as ChartJS, Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale } from 'chart.js';
import { API } from '../api';
import { shortenProductName, shortenProductsList } from '../productFormat';

ChartJS.register(Title, Tooltip, Legend, BarElement, CategoryScale, LinearScale);

const MART_LABELS: Record<string, string> = {
    dm_daily_kpi: 'Дневные KPI (звонки, лиды, оплаты)',
    dm_deals_funnel: 'Воронка сделок и срез ОКВЭД',
    dm_loss_stages: 'Стадии потерь',
    dm_products_mart: 'Продукты и тарифы (сделки)',
    dm_lead_products_mart: 'Продукты и тарифы (лиды)',
    dm_refusals: 'Причины отказов и конкуренты',
    dm_calls_coverage: 'Связь звонков с карточками',
    dm_sources: 'Справочник источников',
    dm_company_profile: 'Профили компаний',
    dm_company_deals_fact: 'Факты сделок по компаниям',
    dm_issues_cache: 'Кэш проверок качества данных'
};

const toLocalYmd = (d: Date) =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const shiftLocalDays = (ymd: string, delta: number) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return toLocalYmd(new Date(y, m - 1, d + delta));
};
const todayYmd = () => toLocalYmd(new Date());
const yesterdayYmd = () => shiftLocalDays(todayYmd(), -1);
const currentYm = () => todayYmd().slice(0, 7);
const isTmDept = (name: any) => /(^|[\s\-_(])(тм|tm|телемаркет)/i.test(String(name || ''));

const managers = ref<any[]>([]);
const bases = ref<any[]>([]);
const dailyStats = ref<any[]>([]);
const refusals = ref<any[]>([]);
const refusalsByProduct = ref<any[]>([]);
const silentManagers = ref<any[]>([]);
const productsStats = ref<any[]>([]);
const salesByGroup = ref<any[]>([]);
const salesByProduct = ref<any[]>([]);
const okvedStats = ref<any[]>([]);
const callsConnectionStats = ref<any>({});
const managersPrev = ref<any[]>([]);
const basesPrev = ref<any[]>([]);
const refusalsPrev = ref<any[]>([]);
const basesList = ref<any[]>([]);
const managersList = ref<any[]>([]);
const departmentsList = ref<any[]>([]);
const productsList = ref<any[]>([]);
const okvedList = ref<any[]>([]);
const sourcesList = ref<any[]>([]);

const loading = ref(true);
const hasLoadedOnce = ref(false);
const syncStatus = ref<any>(null);
const datamartStatus = ref<any>(null);
const showDatamartDetails = ref(false);
const martRefreshing = ref(false);
const martMsg = ref('');
const lastServerMs = ref<number | null>(null);
const recalcLoading = ref(false);
const recalcMsg = ref('');
const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');
const showSettings = ref(false);

const productViewMode = ref<'grouped' | 'flat'>('grouped');
const productSearch = ref('');
const expandedGroups = ref<string[]>([]);

const filters = reactive({
    period: 'week',
    customDate: yesterdayYmd(),
    customMonth: currentYm(),
    department_id: 'TM_ALL' as string | number,
    source_id: '',
    onlyTm: true,
    prod_tm_mode: 'all',
    base_id: '' as any,
    manager_id: '',
    product_id: '',
    okved: ''
});
const baseChartMetric = ref<'calls' | 'leads' | 'revenue'>('calls');
const searchBaseQuery = ref('');
const showBaseDropdown = ref(false);

const kpiCurrent = reactive({ calls: 0, conversations: 0, leads: 0, deals: 0, revenue: 0 });
const kpiPrev = reactive({ calls: 0, conversations: 0, leads: 0, deals: 0, revenue: 0 });

const showDrilldownModal = ref(false);
const drilldownLoading = ref(false);
const drilldownTitle = ref('');
const drilldownData = ref<any[]>([]);
const showProducts = ref(false);
const productsLoading = ref(false);
const productDeal = ref<any>(null);
const productRows = ref<any[]>([]);
const showIssuesModal = ref(false);
const dataIssues = ref<{ total: number; details: any }>({ total: 0, details: {} });
const showReasonModal = ref(false);
const reasonLoading = ref(false);
const selectedReasonName = ref('');
const detailedLeads = ref<any[]>([]);

let loadSeq = 0;

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const conv = (won: number, total: number) => (!total ? 0 : Math.round((won / total) * 100));
const normName = (s: string) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/gi, ' ').trim();
const martLabel = (name: string) => MART_LABELS[name] || name;
const tmReasonLabel = (r: string) =>
    ({ lead: 'лид', tm_mark: 'метка ТМ', tm_source: 'источник ТМ', tm_segment: 'сегмент ТМ', inn: 'ИНН' } as any)[r] || r;
const formatShortList = (raw: any) => {
    const arr = shortenProductsList(raw);
    return arr.length ? arr.join(', ') : '—';
};

const visibleManagersSelect = computed(() => {
    const list = managersList.value.filter(u => u.bitrix_id && !String(u.login || '').startsWith('system_bot_'));
    if (filters.department_id === 'TM_ALL') {
        const tm = list.filter(u => isTmDept(u.department_name));
        return tm.length ? tm : list;
    }
    if (filters.department_id) {
        return list.filter(u => String(u.department_id) === String(filters.department_id));
    }
    return list;
});

const isGroupExpanded = (name: string) => expandedGroups.value.includes(name);
const toggleGroup = (name: string) => {
    const i = expandedGroups.value.indexOf(name);
    if (i >= 0) expandedGroups.value.splice(i, 1);
    else expandedGroups.value.push(name);
};

const filteredGroups = computed(() => {
    const q = productSearch.value.trim().toLowerCase();
    if (!q) return salesByGroup.value;
    return salesByGroup.value
        .map(g => {
            const grpHit = String(g.product_group || '').toLowerCase().includes(q);
            if (grpHit) return g;
            const matchedTariffs = (g.tariffs || []).filter((t: any) =>
                String(t.product_name || '').toLowerCase().includes(q)
                || shortenProductName(t.product_name).toLowerCase().includes(q)
            );
            if (!matchedTariffs.length) return null;
            return { ...g, tariffs: matchedTariffs, tariffs_count: matchedTariffs.length };
        })
        .filter(Boolean);
});

const filteredFlatProducts = computed(() => {
    const q = productSearch.value.trim().toLowerCase();
    if (!q) return salesByProduct.value;
    return salesByProduct.value.filter(p =>
        String(p.product_name || '').toLowerCase().includes(q)
        || shortenProductName(p.product_name).toLowerCase().includes(q)
        || String(p.product_group || '').toLowerCase().includes(q)
    );
});

const allGroupsExpanded = computed(() =>
    filteredGroups.value.length > 0 && filteredGroups.value.every(g => isGroupExpanded(g.product_group))
);
const toggleAllGroups = () => {
    if (allGroupsExpanded.value) expandedGroups.value = [];
    else expandedGroups.value = filteredGroups.value.map(g => g.product_group);
};

const connectionRate = computed(() => (kpiCurrent.calls ? Math.round((kpiCurrent.conversations / kpiCurrent.calls) * 100) : 0));
const totalRefusals = computed(() => refusals.value.reduce((s, r) => s + r.count, 0));
const refusalShare = (count: number) => (totalRefusals.value ? Math.round((count / totalRefusals.value) * 100) : 0);
const dealsSyncTs = computed(() => syncStatus.value?.items?.find((i: any) => i.entity === 'deals')?.last_success_ts || null);
const selectedBaseName = computed(() => basesList.value.find(b => b.id === filters.base_id)?.name || searchBaseQuery.value);
const filteredBasesList = computed(() => {
    const q = searchBaseQuery.value.toLowerCase();
    return q ? basesList.value.filter(b => b.name.toLowerCase().includes(q)) : basesList.value;
});
const rowsTotal = computed(() => productRows.value.reduce((s, r) => s + (r.sum || 0), 0));
const amountDiff = computed(() => productDeal.value ? Math.round(((productDeal.value.amount || 0) - rowsTotal.value) * 100) / 100 : 0);
const fieldMismatch = computed(() => {
    const d = productDeal.value;
    if (!d?.product_field || !d?.products_list) return false;
    return !normName(d.products_list).includes(normName(d.product_field));
});

const issueGroups = [
    { key: 'dealsNoProduct', type: 'deal', title: 'Сделки с суммой вообще без продукта', desc: 'Пусты и поле «Продукт», и тарифы, и товарные строки. Клик открывает сделку в Б24.', fmt: (d: any) => `Сделка #${d.id} (${money(d.amount)} ₽)` },
    { key: 'dealsNoInn', type: 'deal', title: 'Оплаченные сделки без ИНН', desc: 'Невозможно связать продажу с лидами ТМ и обогатить ОКВЭД.', fmt: (d: any) => `Сделка #${d.id} (${money(d.amount)} ₽)` },
    { key: 'dealsNoOkved', type: 'deal', title: 'Оплаченные сделки без ОКВЭД', desc: 'ИНН есть, но Dadata ещё не обогатил сделку или код не найден.', fmt: (d: any) => `Сделка #${d.id} (ИНН ${d.inn || '—'})` },
    { key: 'noBase', type: 'lead', title: 'Лиды в работе без базы', desc: 'Не заполнена сегментация — лид не попадает в конверсию баз.', fmt: (l: any) => `Лид #${l.id}` },
    { key: 'noManager', type: 'lead', title: 'Лиды без ответственного', desc: 'Некому атрибутировать активность.', fmt: (l: any) => `Лид #${l.id}` },
    { key: 'productMismatch', type: 'deal', title: 'Расхождение поля «Продукт» и товаров', desc: 'Кросс определяется по товарам; поле в карточке не обновили.', fmt: (d: any) => `#${d.id}: «${d.product_field}» ≠ ${formatShortList(d.products_list)}` },
    { key: 'ambiguousInn', type: '', title: 'Неоднозначная связь по ИНН', desc: 'Сделка без прямой связи с лидом, а на ИНН несколько лидов. Выручка не распределяется автоматически.', fmt: (d: any) => `ИНН ${d.inn}: ${d.deals_count} сделок / ${d.leads_count} лидов (${money(d.amount)} ₽)` },
    { key: 'callsNoOwner', type: '', title: 'Звонки без привязанной карточки (лида / сделки)', desc: 'Владелец — контакт, компания или не указан. В общих наборах учтены, в конверсии баз — нет.', fmt: (c: any) => `Звонок #${c.id} (${c.owner_type || 'без карточки'})` },
    { key: 'unknownQualification', type: '', title: 'Неизвестная квалификация менеджера', desc: 'Порог разговора применён по умолчанию (45 сек) — расчёт помечается как неполный.', fmt: (u: any) => u.login },
    { key: 'dealsNoProducts', type: 'deal', title: 'Сделки с незагруженными товарными строками', desc: 'Детальные позиции догружаются со шлюза; пока берётся продукт из поля карточки.', fmt: (d: any) => `Сделка #${d.id} (${money(d.amount)} ₽)` }
];

const savePortal = () => {
    portalUrl.value = portalUrl.value.trim().replace(/\/+$/, '');
    localStorage.setItem('b24_portal_url', portalUrl.value);
    showSettings.value = false;
};
const b24Link = (type: string, id: any): string => {
    const base = portalUrl.value.trim().replace(/\/+$/, '');
    if (!base || !type) return '';
    return `${base}/crm/${type === 'deal' ? 'deal' : 'lead'}/details/${id}/`;
};

const formatDate = (s: string) => !s ? '' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit' }).format(new Date(s));
const formatDateTime = (s: string) => {
    if (!s) return '—';
    const d = new Date(s);
    return isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d);
};
const formatTs = (ts: string | null) => {
    if (!ts) return 'ещё не выполнялась';
    const raw = String(ts);
    const d = new Date(raw.includes('T') ? raw : raw.replace(' ', 'T') + 'Z');
    return isNaN(d.getTime()) ? raw : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).format(d);
};

const monthBounds = (ym: string) => {
    const [y, m] = ym.split('-').map(Number);
    if (!y || !m) return { start: '', end: '' };
    const lastDay = new Date(y, m, 0).getDate();
    return { start: `${ym}-01`, end: `${ym}-${String(lastDay).padStart(2, '0')}` };
};

const getDatesForPeriod = (period: string) => {
    if (period === 'all') return { start: '', end: '' };
    const today = todayYmd();
    if (period === 'today') return { start: today, end: today };
    if (period === 'yesterday') { const y = shiftLocalDays(today, -1); return { start: y, end: y }; }
    if (period === 'day') { const d = filters.customDate || today; return { start: d, end: d }; }
    if (period === 'week') return { start: shiftLocalDays(today, -6), end: today };
    if (period === 'month') return { start: shiftLocalDays(today, -29), end: today };
    if (period === 'exact_month') return monthBounds(filters.customMonth || currentYm());
    return { start: today, end: today };
};

const getPrevDates = (period: string) => {
    if (period === 'all') return { start: '', end: '' };
    const today = todayYmd();
    if (period === 'today') { const p = shiftLocalDays(today, -1); return { start: p, end: p }; }
    if (period === 'yesterday') { const p = shiftLocalDays(today, -2); return { start: p, end: p }; }
    if (period === 'day') { const p = shiftLocalDays(filters.customDate || today, -1); return { start: p, end: p }; }
    if (period === 'week') return { start: shiftLocalDays(today, -13), end: shiftLocalDays(today, -7) };
    if (period === 'month') return { start: shiftLocalDays(today, -59), end: shiftLocalDays(today, -30) };
    if (period === 'exact_month') {
        const [y, m] = (filters.customMonth || currentYm()).split('-').map(Number);
        const prev = new Date(y, m - 2, 1);
        return monthBounds(`${prev.getFullYear()}-${String(prev.getMonth() + 1).padStart(2, '0')}`);
    }
    return { start: '', end: '' };
};

const buildBundleParams = () => {
    const cur = getDatesForPeriod(filters.period);
    const prev = getPrevDates(filters.period);
    const p = new URLSearchParams();
    if (cur.start) p.append('startDate', cur.start);
    if (cur.end) p.append('endDate', cur.end);
    if (prev.start) p.append('prevStartDate', prev.start);
    if (prev.end) p.append('prevEndDate', prev.end);
    if (filters.department_id) p.append('department_id', String(filters.department_id));
    if (filters.base_id) p.append('base_id', String(filters.base_id));
    if (filters.manager_id) p.append('manager_id', String(filters.manager_id));
    if (filters.product_id) p.append('product_id', String(filters.product_id));
    if (filters.okved) p.append('okved', filters.okved);
    if (filters.source_id) p.append('source_id', filters.source_id);
    if (filters.onlyTm) p.append('onlyTm', 'true');
    if (filters.prod_tm_mode && filters.prod_tm_mode !== 'all') p.append('prod_tm_mode', filters.prod_tm_mode);
    return p;
};

const prevValue = (arr: any[], idKey: string, idVal: any, valKey: string) => {
    const item = arr.find(i => i[idKey] === idVal);
    return item ? (item[valKey] || 0) : 0;
};
const trendHTML = (current: number, previous: number) => {
    if (filters.period === 'all') return '';
    const diff = current - previous;
    const pct = previous === 0 ? (current > 0 ? 100 : 0) : Math.round((Math.abs(diff) / previous) * 100);
    if (diff > 0) return `<span style="color:#27ae60;font-size:11px;margin-left:5px;">↑${money(diff)} (+${pct}%)</span>`;
    if (diff < 0) return `<span style="color:#e74c3c;font-size:11px;margin-left:5px;">↓${money(Math.abs(diff))} (-${pct}%)</span>`;
    return `<span style="color:#95a5a6;font-size:11px;margin-left:5px;">—</span>`;
};
const trendClass = (c: number, p: number) => c > p ? 'trend-up' : (c < p ? 'trend-down' : 'trend-neutral');
const trendArrow = (c: number, p: number) => c > p ? '↑' : (c < p ? '↓' : '—');
const trendPct = (c: number, p: number) => p === 0 ? (c > 0 ? 100 : 0) : Math.round((Math.abs(c - p) / p) * 100);

const selectBaseFilter = (base: any) => {
    filters.base_id = base.id;
    searchBaseQuery.value = base.name;
    showBaseDropdown.value = false;
    loadAnalytics();
};
const hideBaseDropdown = () => { setTimeout(() => { showBaseDropdown.value = false; }, 150); };
const handleBaseInput = () => {
    if (searchBaseQuery.value === '') { filters.base_id = ''; loadAnalytics(); }
};

const chartData = computed(() => {
    const rows = [...dailyStats.value].reverse();
    return {
        labels: rows.map(d => formatDate(d.date)),
        datasets: [
            { label: 'Исходящие наборы', backgroundColor: '#3498db', data: rows.map(d => d.total_outbound) },
            { label: 'Разговоры', backgroundColor: '#2ecc71', data: rows.map(d => d.valid_conversations) }
        ]
    };
});
const baseManagersChartData = computed(() => {
    const top = managers.value.slice(0, 15);
    const labels = top.map(m => m.manager_name);
    if (baseChartMetric.value === 'calls') return { labels, datasets: [
        { label: 'Звонки', backgroundColor: '#3498db', data: top.map(m => m.total_calls) },
        { label: 'Разговоры', backgroundColor: '#2ecc71', data: top.map(m => m.valid_conversations) }
    ] };
    if (baseChartMetric.value === 'leads') return { labels, datasets: [
        { label: 'Кач. лиды', backgroundColor: '#9b59b6', data: top.map(m => m.quality_leads) },
        { label: 'Оплаты', backgroundColor: '#f39c12', data: top.map(m => m.paid_deals) }
    ] };
    return { labels, datasets: [{ label: 'Выручка (₽)', backgroundColor: '#27ae60', data: top.map(m => m.amount_sum) }] };
});
const chartOptions = {
    responsive: true, maintainAspectRatio: false,
    plugins: { legend: { position: 'top' as const } },
    scales: { y: { beginAtZero: true, ticks: { precision: 0 } } }
};

const loadLists = async () => {
    try {
        const [b, u, p, o, s, d] = await Promise.all([
            fetch(`${API}/bases`), fetch(`${API}/users`), fetch(`${API}/products`),
            fetch(`${API}/okved`), fetch(`${API}/sources`), fetch(`${API}/departments`)
        ]);
        if (b.ok) basesList.value = await b.json();
        if (u.ok) managersList.value = await u.json();
        if (p.ok) productsList.value = await p.json();
        if (o.ok) okvedList.value = await o.json();
        if (s.ok) sourcesList.value = await s.json();
        if (d.ok) departmentsList.value = await d.json();
    } catch (e) { console.error('Ошибка справочников', e); }
};

const loadSyncStatus = async () => {
    try {
        const res = await fetch(`${API}/sync-status`);
        if (res.ok) syncStatus.value = await res.json();
    } catch {}
};

const sumKpi = (rows: any[], target: any) => {
    target.calls = rows.reduce((s, d) => s + (d.total_outbound || 0), 0);
    target.conversations = rows.reduce((s, d) => s + (d.valid_conversations || 0), 0);
    target.leads = rows.reduce((s, d) => s + (d.quality_leads || 0), 0);
    target.deals = rows.reduce((s, d) => s + (d.paid_deals || 0), 0);
    target.revenue = rows.reduce((s, d) => s + (d.amount_sum || 0), 0);
};

const loadAnalytics = async () => {
    const seq = ++loadSeq;
    loading.value = true;
    try {
        const params = buildBundleParams();
        const res = await fetch(`${API}/analytics/director-bundle?${params}`);
        if (!res.ok || seq !== loadSeq) return;
        const data = await res.json();
        if (seq !== loadSeq) return;

        managers.value = data.managers || [];
        bases.value = data.bases || [];
        dailyStats.value = data.dailyStats || [];
        refusals.value = data.refusals || [];
        refusalsByProduct.value = data.refusalsByProduct || [];
        silentManagers.value = data.silentManagers || [];
        productsStats.value = data.productsAndCalls?.leadsByProduct || [];
        callsConnectionStats.value = data.productsAndCalls?.callsStats || {};
        salesByGroup.value = data.products?.salesByGroup || [];
        salesByProduct.value = data.products?.salesByProduct || [];
        okvedStats.value = data.okved || [];
        if (data.dataIssues) dataIssues.value = data.dataIssues;
        if (data.datamart) datamartStatus.value = data.datamart;
        lastServerMs.value = typeof data.server_ms === 'number' ? data.server_ms : null;

        sumKpi(dailyStats.value, kpiCurrent);

        if (data.prev) {
            managersPrev.value = data.prev.managers || [];
            basesPrev.value = data.prev.bases || [];
            refusalsPrev.value = data.prev.refusals || [];
            sumKpi(data.prev.dailyStats || [], kpiPrev);
        } else {
            managersPrev.value = []; basesPrev.value = []; refusalsPrev.value = [];
            kpiPrev.calls = 0; kpiPrev.conversations = 0; kpiPrev.leads = 0; kpiPrev.deals = 0; kpiPrev.revenue = 0;
        }
        hasLoadedOnce.value = true;
    } catch (e) {
        console.error('Ошибка загрузки дашборда', e);
    } finally {
        if (seq === loadSeq) loading.value = false;
    }
};

const refreshDatamartNow = async () => {
    martRefreshing.value = true;
    martMsg.value = '';
    try {
        const res = await fetch(`${API}/datamart/refresh`, { method: 'POST' });
        const data = await res.json();
        if (data.status) datamartStatus.value = data.status;
        martMsg.value = data.message || (res.ok ? 'Витрина обновлена' : 'Ошибка обновления');
        if (res.ok) await loadAnalytics();
        setTimeout(() => { martMsg.value = ''; }, 6000);
    } catch {
        martMsg.value = 'Нет связи с сервером';
    } finally {
        martRefreshing.value = false;
    }
};

const recalcStats = async () => {
    recalcLoading.value = true;
    recalcMsg.value = '';
    try {
        const res = await fetch(`${API}/calculate-daily-stats`);
        if (res.ok) {
            await fetch(`${API}/datamart/refresh`, { method: 'POST' }).catch(() => {});
            recalcMsg.value = 'Агрегаты и витрина пересчитаны';
            await Promise.all([loadAnalytics(), loadSyncStatus()]);
            setTimeout(() => { recalcMsg.value = ''; }, 5000);
        }
    } catch {
        recalcMsg.value = 'Ошибка пересчёта';
    } finally {
        recalcLoading.value = false;
    }
};

const openDrilldown = async (managerId: any, baseId: any, metric: string, title: string, extra: Record<string, any> = {}) => {
    drilldownTitle.value = title;
    drilldownData.value = [];
    showDrilldownModal.value = true;
    drilldownLoading.value = true;
    const { start, end } = getDatesForPeriod(filters.period);
    const params = new URLSearchParams();
    if (start) params.append('startDate', start);
    if (end) params.append('endDate', end);
    params.append('metric', metric);
    if (filters.department_id) params.append('department_id', String(filters.department_id));
    if (managerId) params.append('manager_id', String(managerId));
    if (baseId) params.append('base_id', String(baseId));
    if (filters.okved && !extra.okved) params.append('okved', filters.okved);
    if (filters.product_id && !extra.product_id && !extra.product_name && !extra.product_group) {
        params.append('product_id', String(filters.product_id));
    }
    if (filters.source_id && !extra.source_id) params.append('source_id', filters.source_id);
    if (filters.onlyTm) params.append('onlyTm', 'true');
    for (const [k, v] of Object.entries(extra)) {
        if (v !== null && v !== undefined && v !== '') params.append(k, String(v));
    }
    try {
        const res = await fetch(`${API}/analytics/drilldown?${params}`);
        if (res.ok) drilldownData.value = await res.json();
    } catch (e) { console.error(e); } finally { drilldownLoading.value = false; }
};

const openProducts = async (dealId: any) => {
    showProducts.value = true;
    productsLoading.value = true;
    productDeal.value = null;
    productRows.value = [];
    try {
        const res = await fetch(`${API}/deals/${dealId}/products`);
        if (res.ok) {
            const data = await res.json();
            productDeal.value = data.deal;
            productRows.value = data.rows || [];
        }
    } catch (e) { console.error(e); } finally { productsLoading.value = false; }
};

const openReasonDetails = async (reason: any) => {
    selectedReasonName.value = reason.reason_name;
    showReasonModal.value = true;
    reasonLoading.value = true;
    detailedLeads.value = [];
    const { start, end } = getDatesForPeriod(filters.period);
    const params = new URLSearchParams();
    if (start) params.append('startDate', start);
    if (end) params.append('endDate', end);
    if (filters.department_id) params.append('department_id', String(filters.department_id));
    if (filters.base_id) params.append('base_id', String(filters.base_id));
    if (filters.manager_id) params.append('manager_id', String(filters.manager_id));
    if (filters.source_id) params.append('source_id', filters.source_id);
    try {
        const res = await fetch(`${API}/analytics/refusals/${reason.id}/details?${params}`);
        if (res.ok) detailedLeads.value = await res.json();
    } catch (e) { console.error(e); } finally { reasonLoading.value = false; }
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

const exportDrilldown = () => {
    let csv = 'ID;Тип;Ссылка;Дата;Менеджер;База;Источник;Привязка ТМ;Продукт;Товары (кратко);Кросс;ОКВЭД;Компания;ИНН;Стадия;Сумма\n';
    drilldownData.value.forEach(i => {
        csv += [i.b24_id, i.type === 'deal' ? 'Сделка' : 'Лид', b24Link(i.type, i.b24_id),
            formatDateTime(i.created_at), i.manager_name, i.base_name, i.source_name || '',
            i.tm_reason ? tmReasonLabel(i.tm_reason) : '', i.product_name || '', formatShortList(i.products_list),
            i.is_cross_sale ? 'да' : 'нет', i.okved, i.company_title, i.inn, i.stage, i.amount || 0
        ].map(csvCell).join(';') + '\n';
    });
    download(csv, `Детализация_${drilldownTitle.value.replace(/[^\wа-яА-ЯёЁ -]/g, '')}.csv`);
};

const exportIssues = () => {
    let csv = 'Проверка;Запись\n';
    issueGroups.forEach(g => {
        (dataIssues.value.details[g.key] || []).forEach((item: any) => {
            csv += [g.title, g.fmt(item)].map(csvCell).join(';') + '\n';
        });
    });
    download(csv, 'Проблемы_данных.csv');
};

const exportReport = () => {
    const { start, end } = getDatesForPeriod(filters.period);
    const deptLabel = filters.department_id === 'TM_ALL'
        ? 'Весь ТМ (Корп + Масс)'
        : (departmentsList.value.find(d => String(d.id) === String(filters.department_id))?.name || 'Все отделы');
    let csv = `Сводка по компании\nПериод;${start || 'всё время'};${end || ''}\nОтдел;${deptLabel}\nТолько ТМ;${filters.onlyTm ? 'да' : 'нет'}\n\n`;
    csv += 'KPI\nНаборы;Разговоры;% дозвона;Кач. лиды;Оплаты;Выручка\n';
    csv += [kpiCurrent.calls, kpiCurrent.conversations, connectionRate.value, kpiCurrent.leads, kpiCurrent.deals, kpiCurrent.revenue].map(csvCell).join(';') + '\n\n';
    csv += 'МЕНЕДЖЕРЫ\nСотрудник;Отдел;Звонки;Разговоры;Кач. лиды;Передано;Оплаты;Сумма\n';
    managers.value.forEach(m => {
        csv += [m.manager_name, m.department_name, m.total_calls, m.valid_conversations, m.quality_leads, m.transfers, m.paid_deals, m.amount_sum].map(csvCell).join(';') + '\n';
    });
    csv += '\nБАЗЫ\nБаза;Осн. продукт;Кач. лиды;Оплаты;Без лида;Осн. продукт ₽;Кросс ₽;Не определён ₽;Итого ₽\n';
    bases.value.forEach(b => {
        csv += [b.base_name, shortenProductName(b.main_product_name), b.quality_leads, b.paid_deals, b.deals_without_lead || 0, b.main_amount, b.cross_amount, b.unknown_amount, b.amount_sum].map(csvCell).join(';') + '\n';
    });
    csv += '\nПРОДУКТЫ И ТАРИФЫ\nПродукт;Тариф;Сделок;Кол-во;Сумма строк;Оплачено S;Кросс ₽\n';
    salesByGroup.value.forEach(g => {
        csv += [g.product_group, 'ИТОГО ПО ПРОДУКТУ', g.deals_count, g.quantity, g.rows_amount, g.won_amount, g.cross_amount].map(csvCell).join(';') + '\n';
        (g.tariffs || []).forEach((t: any) => {
            csv += [g.product_group, shortenProductName(t.product_name), t.deals_count, t.quantity, t.rows_amount, t.won_amount, t.cross_amount].map(csvCell).join(';') + '\n';
        });
    });
    csv += '\nОТКАЗЫ ПО КОНКУРЕНТАМ ПО ПРОДУКТАМ\nПродукт;Контур;СБИС;Другие конкуренты;Прочие причины;Всего отказов\n';
    refusalsByProduct.value.forEach(rp => {
        csv += [rp.product_group, rp.kontur || 0, rp.sbis || 0, rp.other_competitors || 0, rp.other_reasons || 0, rp.total_refusals || 0].map(csvCell).join(';') + '\n';
    });
    download(csv, `Сводка_компании_${start || 'all'}.csv`);
};

onMounted(() => {
    loadLists();
    loadAnalytics();
    loadSyncStatus();
});
</script>

<style scoped>
.director-dashboard { width: 100%; font-family: Arial, sans-serif; }
.header-row { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #f5f6fa; padding-bottom: 15px; margin-bottom: 15px; flex-wrap: wrap; gap: 10px; }
.subtitle { color: #7f8c8d; font-size: 13px; margin: 5px 0 0; }
.header-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.btn-settings { background: #f4f6f7; border: 1px solid #ddd; padding: 8px 14px; border-radius: 6px; cursor: pointer; color: #34495e; font-size: 13px; font-weight: bold; }
.btn-recalc { background: #8e44ad; color: white; border: none; padding: 8px 14px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }
.btn-recalc:hover:not(:disabled) { background: #7d3c98; }
.btn-recalc:disabled { background: #bdc3c7; cursor: not-allowed; }
.btn-export { padding: 8px 15px; background: #27ae60; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }
.btn-export:hover:not(:disabled) { background: #2ecc71; }
.btn-export:disabled { background: #95a5a6; cursor: not-allowed; }
.btn-export-sm { padding: 6px 12px; background: #27ae60; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 12px; }
.btn-export-sm:disabled { background: #bdc3c7; }
.settings-card { background: white; border: 1px solid #eee; border-left: 4px solid #3498db; border-radius: 10px; padding: 15px 20px; margin-bottom: 15px; }
.settings-label { display: block; font-size: 11px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; margin-bottom: 8px; }
.settings-row { display: flex; gap: 10px; flex-wrap: wrap; }
.settings-row .filter-input { flex: 1; min-width: 260px; }
.settings-hint { display: block; margin-top: 8px; color: #95a5a6; font-size: 12px; }
.btn-save { background: #3498db; color: white; border: none; padding: 9px 18px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }

.status-stack { display: flex; flex-direction: column; gap: 8px; margin-bottom: 15px; }
.sync-bar { display: flex; gap: 20px; flex-wrap: wrap; align-items: center; background: #f8f9fa; border: 1px solid #eee; border-radius: 8px; padding: 9px 15px; font-size: 12px; color: #34495e; }
.sync-bar.warn { background: #fffcf5; border-color: #f39c12; }
.sync-warn-text { color: #d35400; font-weight: bold; }
.sync-ok-text { color: #27ae60; font-weight: bold; }

.dm-bar { background: #f4f8ff; border: 1px solid #d6e4ff; border-radius: 8px; padding: 9px 14px; font-size: 12px; color: #2c3e50; }
.dm-bar.running { background: #fffcf5; border-color: #fad7a0; }
.dm-bar-main { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; }
.dm-info { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; }
.dm-badge { background: #e8f0fe; color: #1d4ed8; border: 1px solid #bfdbfe; padding: 2px 8px; border-radius: 5px; font-weight: bold; }
.dm-meta { color: #5d6d7e; }
.dm-speed { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 2px 7px; border-radius: 5px; font-weight: bold; }
.dm-actions { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.btn-dm-toggle { background: white; border: 1px solid #cbd5e1; color: #34495e; padding: 5px 10px; border-radius: 6px; cursor: pointer; font-size: 11.5px; font-weight: bold; }
.btn-dm-toggle:hover { background: #f1f5f9; }
.btn-dm-refresh { background: #2563eb; color: white; border: none; padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: bold; }
.btn-dm-refresh:hover:not(:disabled) { background: #1d4ed8; }
.btn-dm-refresh:disabled { background: #94a3b8; cursor: not-allowed; }
.dm-details { margin-top: 10px; padding-top: 10px; border-top: 1px dashed #cbd5e1; }
.dm-table-wrap { width: 100%; overflow-x: auto; }
.dm-mini-table { width: 100%; border-collapse: collapse; background: white; border-radius: 6px; overflow: hidden; min-width: 580px; }
.dm-mini-table th, .dm-mini-table td { padding: 6px 10px; border-bottom: 1px solid #f0f2f5; text-align: left; font-size: 12px; white-space: nowrap; }
.dm-mini-table th { background: #f8fafc; color: #64748b; font-weight: bold; }
.dm-mini-table code { background: #f1f5f9; padding: 1px 5px; border-radius: 4px; color: #1e293b; font-size: 11.5px; }
.dm-st { padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: bold; }
.dm-st.ok { background: #eafaf1; color: #1e8449; }
.dm-st.err { background: #fdedec; color: #c0392b; }

.filters-card { background: white; padding: 18px 20px; border-radius: 10px; border: 1px solid #eee; margin-bottom: 10px; display: flex; gap: 12px; flex-wrap: wrap; align-items: flex-end; }
.filter-group { flex: 1; min-width: 150px; display: flex; flex-direction: column; gap: 6px; }
.filter-group label { font-size: 11px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; letter-spacing: 0.4px; }
.filter-input { padding: 9px 11px; border: 1px solid #ddd; border-radius: 6px; font-size: 13px; background: white; color: #2c3e50; outline: none; width: 100%; box-sizing: border-box; }
.picker-highlight { border-color: #4c6fff !important; background: #f5f8ff !important; font-weight: bold; }
.tm-checkbox { display: flex !important; align-items: center; gap: 7px; font-size: 12px !important; font-weight: bold; color: #1e8449 !important; background: #eafaf1; border: 1px solid #a9dfbf; padding: 8px 11px; border-radius: 6px; cursor: pointer; text-transform: none !important; letter-spacing: 0 !important; height: 37px; box-sizing: border-box; }
.filter-hint { font-size: 12px; color: #d35400; background: #fffcf5; border: 1px solid #fad7a0; border-radius: 6px; padding: 8px 12px; margin: 0 0 15px; }
.autocomplete-wrapper { position: relative; }
.dropdown-list { position: absolute; top: 100%; left: 0; right: 0; background: white; border: 1px solid #ddd; border-radius: 6px; max-height: 250px; overflow-y: auto; z-index: 1000; box-shadow: 0 8px 16px rgba(0,0,0,0.1); margin-top: 5px; }
.dropdown-item { padding: 11px 12px; cursor: pointer; border-bottom: 1px solid #f5f6fa; font-size: 13px; }
.dropdown-item:last-child { border-bottom: none; }
.dropdown-item:hover { background: #f0f4f8; }
.dashboard-grid { display: flex; flex-direction: column; gap: 25px; transition: opacity 0.15s; }
.dashboard-grid.is-refreshing { opacity: 0.65; pointer-events: none; }
.kpi-grid { display: flex; gap: 18px; flex-wrap: wrap; }
.kpi-card { flex: 1; min-width: 185px; background: white; padding: 18px; border-radius: 10px; border: 1px solid #eee; display: flex; flex-direction: column; }
.kpi-title { font-size: 12px; color: #7f8c8d; font-weight: bold; margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.4px; }
.kpi-value { font-size: 26px; font-weight: bold; color: #2c3e50; margin-bottom: 8px; }
.kpi-sub { font-size: 12px; color: #7f8c8d; }
.kpi-trend { font-size: 13px; font-weight: bold; display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.trend-sub { font-size: 11px; color: #95a5a6; font-weight: normal; }
.trend-up { color: #27ae60; }
.trend-down { color: #e74c3c; }
.trend-neutral { color: #95a5a6; }
.card { background: white; padding: 20px; border-radius: 10px; border: 1px solid #eee; min-width: 300px; }
.card h3 { margin-top: 0; color: #34495e; margin-bottom: 15px; font-size: 16px; }
.card-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 15px; }
.card-note { font-size: 12px; color: #95a5a6; margin: 10px 0 0; }
.hint { font-size: 12px; font-weight: normal; color: #95a5a6; margin-left: 8px; }
.split-row { display: flex; gap: 20px; flex-wrap: wrap; }
.metric-toggle { display: flex; gap: 6px; flex-wrap: wrap; }
.metric-btn { background: #ecf0f1; border: none; padding: 6px 12px; border-radius: 6px; cursor: pointer; color: #34495e; font-size: 12px; font-weight: bold; }
.metric-btn.active { background: #9b59b6; color: white; }
.metric-btn.teal.active { background: #16a085; color: white; }
.prod-controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.prod-mode-sel { width: 215px !important; padding: 6px 10px !important; font-size: 12px !important; font-weight: bold; border-color: #a3e4d7 !important; background: #f4fcf9 !important; color: #117a65 !important; }
.prod-search { width: 200px !important; padding: 6px 10px !important; font-size: 12px !important; }
.btn-expand-all { background: #f4f6f7; border: 1px solid #ddd; padding: 6px 11px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: bold; color: #34495e; }
.btn-expand-all:hover { background: #e8ecee; }
.chart-container { position: relative; width: 100%; }
.conn-row { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 8px 0; border-bottom: 1px dashed #eee; font-size: 13px; color: #34495e; }
.conn-row strong { font-size: 17px; }
.conn-total { margin-top: 12px; font-size: 12px; color: #95a5a6; text-align: right; }

.table-responsive { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.scroll-320 { max-height: 320px; overflow: auto; }
.scroll-460 { max-height: 460px; overflow: auto; }
.data-table { width: 100%; border-collapse: separate; border-spacing: 0; min-width: 600px; }
.data-table th, .data-table td { padding: 10px 12px; border-bottom: 1px solid #f0f0f0; text-align: left; font-size: 13px; white-space: nowrap; }
.data-table th { background: #f5f6fa; color: #7f8c8d; font-weight: bold; position: sticky; top: 0; z-index: 3; }
.data-table th.sticky-col { position: sticky; left: 0; z-index: 5; background: #f5f6fa; box-shadow: 2px 0 6px -2px rgba(0, 0, 0, 0.1); }
.data-table td.sticky-col { position: sticky; left: 0; z-index: 2; background: #ffffff; box-shadow: 2px 0 6px -2px rgba(0, 0, 0, 0.08); }
.data-table tbody tr:hover td.sticky-col { background: #f8faff; }
.group-row td.sticky-col { background: #fafcff; }
.group-row:hover td.sticky-col { background: #eef6f4; }
.group-row.expanded td.sticky-col { background: #e8f6f3; }

.wrap-cell { white-space: normal !important; word-break: break-word; max-width: 380px; line-height: 1.35; }
.prod-short-cell { max-width: 240px; overflow: hidden; text-overflow: ellipsis; }
.group-row { cursor: pointer; background: #fafcff; transition: background 0.15s; }
.group-row:hover { background: #eef6f4; }
.group-row.expanded { background: #e8f6f3; }
.chevron { display: inline-block; width: 16px; color: #16a085; font-size: 11px; margin-right: 4px; }
.tariff-count-badge { background: #e8f8f5; color: #117a65; border: 1px solid #a3e4d7; padding: 2px 7px; border-radius: 10px; font-size: 11px; font-weight: bold; }
.lead-mini-badge { background: #eef2ff; color: #3a59e8; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: bold; margin-left: 8px; }
.tariff-row { background: #ffffff; }
.tariff-row:hover { background: #f8f9fc; }
.tariff-name-cell { padding-left: 28px !important; color: #34495e; font-size: 12.5px; }
.tariff-tree-line { color: #bdc3c7; margin-right: 6px; font-weight: bold; }
.group-pill { background: #e8f8f5; color: #117a65; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: bold; }
.comp-share-badge { background: #fdedec; color: #c0392b; padding: 2px 8px; border-radius: 5px; font-size: 11.5px; font-weight: bold; }
.full-legal-name { font-size: 11px; color: #95a5a6; margin-top: 4px; line-height: 1.35; }
.interactive-table tbody tr { cursor: pointer; transition: background 0.2s; }
.interactive-table tbody tr:hover { background: #f8f9fa; }
.empty { text-align: center; color: #7f8c8d; padding: 22px !important; }
.muted { color: #95a5a6; }
.money { font-weight: bold; color: #27ae60; }
.unknown-amount { color: #d35400; font-weight: bold; }
.manager-cell { display: flex; align-items: center; gap: 8px; }
.dept-badge { background: #f4f6f7; color: #34495e; padding: 2px 7px; border-radius: 4px; font-size: 11px; }
.no-lead-badge { background: #e8f8f5; color: #148f77; border: 1px solid #a3e4d7; padding: 2px 6px; border-radius: 4px; font-size: 10px; font-weight: bold; margin-left: 6px; }
.tm-reason-badge { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: bold; margin-left: 6px; }
.okved-badge { background: #f4ecf7; color: #7d3c98; padding: 3px 8px; border-radius: 4px; font-size: 12px; font-weight: bold; }
.cross-badge { background: #fef5e7; color: #d35400; border: 1px solid #fad7a0; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; margin-left: 6px; }
.main-badge { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; }
.goods-cell { max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
.company-cell { max-width: 220px; }
.company-name { font-weight: bold; overflow: hidden; text-overflow: ellipsis; }
.drilldown-link { cursor: pointer; text-decoration: underline dashed #bdc3c7; color: inherit; }
.drilldown-link:hover { color: #3498db; text-decoration: underline solid #3498db; }
.b24-id-badge { background: #e3f2fd; color: #2980b9; padding: 4px 9px; border-radius: 4px; font-size: 12px; font-weight: bold; border: 1px solid #bbdefb; display: inline-block; }
.b24-link { text-decoration: none; }
.b24-link:hover { background: #2980b9; color: white; }
.data-issues-banner { background: #fdedec; border: 1px solid #e74c3c; padding: 15px 20px; border-radius: 10px; display: flex; justify-content: space-between; align-items: center; gap: 15px; flex-wrap: wrap; }
.issues-left { display: flex; align-items: center; gap: 15px; }
.issues-sub { margin: 5px 0 0; font-size: 12px; color: #e74c3c; }
.btn-issues { background: #e74c3c; color: white; border: none; padding: 8px 15px; border-radius: 6px; cursor: pointer; font-weight: bold; }
.btn-issues:hover { background: #c0392b; }
.issue-block { margin-bottom: 20px; }
.issue-block h4 { margin: 0 0 5px; color: #2c3e50; }
.issue-desc { font-size: 12px; color: #7f8c8d; margin: 0 0 8px; }
.issue-list { display: flex; flex-wrap: wrap; gap: 8px; }
.issue-chip { background: #f5f6fa; color: #2c3e50; padding: 4px 8px; border-radius: 4px; font-size: 12px; border: 1px solid #ddd; display: inline-block; }
.issue-link { text-decoration: none; border-color: #bbdefb; background: #e3f2fd; color: #2980b9; }
.issue-link:hover { background: #2980b9; color: white; }
.modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.modal-top { z-index: 1100; }
.modal-content { background: white; border-radius: 12px; width: 100%; max-width: 1150px; max-height: 90vh; display: flex; flex-direction: column; }
.modal-header { display: flex; justify-content: space-between; align-items: center; padding: 18px 20px; border-bottom: 1px solid #eee; }
.btn-close { background: none; border: none; font-size: 20px; cursor: pointer; color: #7f8c8d; }
.btn-close:hover { color: #e74c3c; }
.modal-body { padding: 20px; overflow-y: auto; }
.modal-toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-size: 13px; }
.modal-warn { background: #fffcf5; border: 1px solid #f39c12; color: #d35400; padding: 10px 14px; border-radius: 6px; font-size: 13px; margin-bottom: 12px; }
.deal-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 20px; background: #f8f9fa; padding: 15px; border-radius: 8px; margin-bottom: 15px; font-size: 13px; }
.totals { display: flex; justify-content: space-between; gap: 15px; flex-wrap: wrap; margin-top: 15px; padding-top: 12px; border-top: 1px solid #eee; font-size: 13px; }
@media (max-width: 768px) { .filter-group { min-width: 100%; } .prod-search, .prod-mode-sel { width: 100% !important; } }
</style>