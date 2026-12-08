<template>
    <div class="teams-funnel">
        <div class="header-row">
            <div>
                <h2 style="margin: 0; color: #2c3e50;">🚀 Команды и воронка подключений</h2>
                <p class="subtitle">Сделки по отделам, воронкам, источникам ТМ, базам, стадиям потерь, компаниям, ОКВЭД и товарным группам с тарифами</p>
            </div>
            <div class="header-actions">
                <button @click="showSettings = !showSettings" class="btn-settings">⚙️ Портал</button>
                <button @click="exportReport" class="btn-export" :disabled="loading">📥 Экспорт отчёта</button>
            </div>
        </div>

        <div v-if="showSettings" class="settings-card">
            <label class="settings-label">Адрес портала Битрикс24 для ссылок на карточки</label>
            <div class="settings-row">
                <input v-model="portalUrl" placeholder="https://yourcompany.bitrix24.ru" class="filter-input" />
                <button @click="savePortal" class="btn-save">Сохранить</button>
            </div>
            <small class="settings-hint">Задаётся отдельно от адреса Chatium API, хранится в браузере.</small>
        </div>

        <div class="sync-bar" :class="{ warn: syncStatus?.incomplete }">
            <span class="period-badge">📅 {{ activePeriodLabel }}</span>
            <span v-if="filters.product_group" class="group-filter-badge">
                📦 Группа: {{ filters.product_group }}
                <button @click="filters.product_group = ''; loadData()" class="badge-x">✖</button>
            </span>
            <span v-if="syncStatus">Последняя синхронизация сделок: <strong>{{ formatTs(dealsSyncTs) }}</strong></span>
            <span v-if="syncStatus && syncStatus.products_pending > 0" class="sync-warn-text">
                Товары не загружены у {{ syncStatus.products_pending }} сделок — кросс-продажи по ним не определены
            </span>
            <span v-else-if="syncStatus" class="sync-ok-text">Данные полные</span>
        </div>

        <div class="filters-card">
            <div class="filter-group" style="max-width: 185px;">
                <label>Период</label>
                <select v-model="filters.period" @change="loadData" class="filter-input">
                    <option value="all">За всё время</option>
                    <option value="today">Сегодня</option>
                    <option value="yesterday">Вчера</option>
                    <option value="day">Конкретный день</option>
                    <option value="week">Последние 7 дней</option>
                    <option value="month">Последние 30 дней</option>
                    <option value="exact_month">Выбрать месяц</option>
                    <option value="year">Последний год</option>
                </select>
            </div>
            <div v-if="filters.period === 'day'" class="filter-group" style="max-width: 170px;">
                <label>Дата</label>
                <input type="date" v-model="filters.customDate" @change="loadData" class="filter-input picker-highlight" />
            </div>
            <div v-if="filters.period === 'exact_month'" class="filter-group" style="max-width: 170px;">
                <label>Месяц</label>
                <input type="month" v-model="filters.customMonth" @change="loadData" class="filter-input picker-highlight" />
            </div>
            <div class="filter-group">
                <label>Источник</label>
                <select v-model="filters.source_id" @change="loadData" class="filter-input">
                    <option value="">Все источники</option>
                    <option value="TM">★ Все источники ТМ (Холод / Ивент)</option>
                    <option v-for="s in sourcesList" :key="s.id" :value="s.id">
                        {{ s.is_tm ? '★ ' : '' }}{{ s.name }}
                    </option>
                </select>
            </div>
            <div class="filter-group">
                <label>Воронка</label>
                <select v-model="filters.category_id" @change="loadData" class="filter-input">
                    <option value="">Все воронки</option>
                    <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Отдел (команда)</label>
                <select v-model="filters.department_id" @change="loadData" class="filter-input">
                    <option value="">Все отделы</option>
                    <option v-for="d in departments" :key="d.id" :value="d.id">{{ d.name }}</option>
                </select>
            </div>
            <div class="filter-group autocomplete-wrapper" style="min-width: 210px;">
                <label>База (сегмент) · {{ basesList.length }}</label>
                <input
                    v-model="baseSearchQuery"
                    @focus="showBaseDropdown = true"
                    @blur="hideBaseDropdown"
                    @input="handleBaseInput"
                    placeholder="Все базы (поиск…)"
                    class="filter-input"
                />
                <div v-if="showBaseDropdown" class="dropdown-list">
                    <div @mousedown.prevent="selectBaseFilter({ id: '', name: '' })"
                         :class="['dropdown-item', { selected: !filters.base_id }]">
                        <strong>Все базы</strong>
                    </div>
                    <div v-for="b in filteredBasesList" :key="b.id"
                         @mousedown.prevent="selectBaseFilter(b)"
                         :class="['dropdown-item', { selected: String(filters.base_id) === String(b.id) }]">
                        {{ b.name }}
                    </div>
                    <div v-if="filteredBasesList.length === 0" class="dropdown-empty">Базы не найдены</div>
                </div>
            </div>
            <div class="filter-group">
                <label>Товарная группа (Продукт)</label>
                <select v-model="filters.product_group" @change="loadData" class="filter-input">
                    <option value="">Все товарные группы</option>
                    <option v-for="g in groupsList" :key="g" :value="g">{{ g }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>Тариф (по товарам)</label>
                <select v-model="filters.product_id" @change="loadData" class="filter-input">
                    <option value="">Все тарифы</option>
                    <option v-for="p in productsList" :key="p.id" :value="p.id">{{ shortenProductName(p.name) }}</option>
                </select>
            </div>
            <div class="filter-group">
                <label>ОКВЭД</label>
                <select v-model="filters.okved" @change="loadData" class="filter-input">
                    <option value="">Все ОКВЭД</option>
                    <option v-for="o in okvedList" :key="o.code" :value="o.code">
                        {{ o.code }}{{ o.name ? ' — ' + o.name : '' }}
                    </option>
                </select>
            </div>
            <div class="filter-group filter-checkboxes">
                <label class="tm-checkbox">
                    <input type="checkbox" v-model="filters.onlyTm" @change="loadData" />
                    <span>Только от ТМ</span>
                </label>
                <label class="cross-checkbox">
                    <input type="checkbox" v-model="filters.cross_only" @change="loadData" />
                    <span>Только кросс</span>
                </label>
            </div>
        </div>

        <div v-if="loading" class="empty">Загрузка аналитики…</div>
        <div v-else class="content-grid">
            <div class="kpi-grid">
                <div class="kpi-card">
                    <div class="kpi-title">📥 Всего сделок</div>
                    <div class="kpi-value">{{ summary.total_deals || 0 }}</div>
                    <div class="kpi-sub">
                        В работе: <strong>{{ summary.in_work || 0 }}</strong>
                        <template v-if="summary.deals_without_lead > 0">
                            · без лида: <strong style="color: #148f77;">{{ summary.deals_without_lead }}</strong>
                        </template>
                    </div>
                </div>
                <div class="kpi-card" style="border-left: 4px solid #27ae60;">
                    <div class="kpi-title">💳 Доведено до оплаты</div>
                    <div class="kpi-value" style="color: #27ae60;">{{ summary.won_deals || 0 }}</div>
                    <div class="kpi-sub">Конверсия: <strong>{{ conversionRate }}%</strong></div>
                </div>
                <div class="kpi-card" style="border-left: 4px solid #e74c3c;">
                    <div class="kpi-title">🛑 Потеряно</div>
                    <div class="kpi-value" style="color: #e74c3c;">{{ summary.lost_deals || 0 }}</div>
                    <div class="kpi-sub">Сред. время до отказа: <strong>{{ summary.avg_days_to_loss ?? '—' }} дн.</strong></div>
                </div>
                <div class="kpi-card" style="border-left: 4px solid #3498db;">
                    <div class="kpi-title">💰 Выручка и цикл</div>
                    <div class="kpi-value" style="color: #2980b9;">{{ money(summary.won_amount) }} ₽</div>
                    <div class="kpi-sub">Сред. время до оплаты: <strong>{{ summary.avg_days_to_pay ?? '—' }} дн.</strong></div>
                </div>
                <div class="kpi-card" style="border-left: 4px solid #f39c12;">
                    <div class="kpi-title">🔀 Кросс-продажи</div>
                    <div class="kpi-value" style="color: #d35400;">{{ summary.cross_deals || 0 }}</div>
                    <div class="kpi-sub">Сумма: <strong>{{ money(summary.cross_amount) }} ₽</strong> (по товарам)</div>
                </div>
            </div>

            <div v-if="summary.no_okved > 0" class="warn-banner">
                Без ОКВЭД: <strong>{{ summary.no_okved }}</strong> сделок.
                Коды подтягиваются из Dadata по ИНН при синхронизации; сделки без ИНН обогатить невозможно.
            </div>

            <div class="card" style="border-left: 4px solid #16a085;">
                <div class="card-head">
                    <div>
                        <h3 style="margin: 0;">📦 Продажи по товарным группам (Продукт → Тарифы)</h3>
                        <span class="hint" style="margin-left: 0;">клик по группе раскрывает тарифы · кнопка «Фильтр» применяет группу ко всей странице</span>
                    </div>
                    <div class="prod-controls">
                        <input v-model="productSearch" placeholder="Поиск группы или тарифа…" class="filter-input prod-search" />
                        <div class="view-toggle">
                            <button @click="productViewMode = 'grouped'" :class="['view-btn', { active: productViewMode === 'grouped' }]">
                                Продукт → Тарифы ({{ filteredGroups.length }})
                            </button>
                            <button @click="productViewMode = 'flat'" :class="['view-btn', { active: productViewMode === 'flat' }]">
                                Все тарифы ({{ filteredFlatProducts.length }})
                            </button>
                        </div>
                        <button v-if="productViewMode === 'grouped' && filteredGroups.length > 0"
                                @click="toggleAllGroups" class="btn-expand-all">
                            {{ allGroupsExpanded ? 'Свернуть все' : 'Развернуть все' }}
                        </button>
                    </div>
                </div>

                <div v-if="productViewMode === 'grouped'" class="table-responsive scroll-440">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Товарная группа (Продукт) / Тариф</th>
                                <th style="text-align: center;">Тарифов</th>
                                <th style="text-align: right;">Сделок</th>
                                <th style="text-align: right;">Кол-во</th>
                                <th style="text-align: right;">Сумма строк</th>
                                <th style="text-align: right;">Оплачено (S)</th>
                                <th style="text-align: right;">Кросс ₽</th>
                                <th style="text-align: center;">Кросс строк</th>
                                <th style="width: 90px; text-align: center;">Срез</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="filteredGroups.length === 0">
                                <td colspan="9" class="empty">Данные по продуктам и тарифам не найдены</td>
                            </tr>
                            <template v-for="g in filteredGroups" :key="g.product_group">
                                <tr class="group-row" :class="{ expanded: isGroupExpanded(g.product_group) }" @click="toggleGroup(g.product_group)">
                                    <td class="wrap-cell">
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
                                        <span class="drill-link" @click.stop="openDrilldown({ product_group: g.product_group }, 'all_deals', `Сделки группы: ${g.product_group}`)">
                                            <strong>{{ g.deals_count }}</strong>
                                        </span>
                                    </td>
                                    <td style="text-align: right;">{{ g.quantity }}</td>
                                    <td style="text-align: right; font-weight: bold;">{{ money(g.rows_amount) }} ₽</td>
                                    <td style="text-align: right; color: #27ae60; font-weight: bold;">
                                        <span class="drill-link" @click.stop="openDrilldown({ product_group: g.product_group }, 'paid_deals', `Оплаты группы: ${g.product_group}`)">
                                            {{ money(g.won_amount) }} ₽
                                        </span>
                                    </td>
                                    <td style="text-align: right; color: #d35400; font-weight: bold;">{{ money(g.cross_amount) }} ₽</td>
                                    <td style="text-align: center; color: #d35400;">{{ g.cross_rows }}</td>
                                    <td style="text-align: center;">
                                        <button @click.stop="toggleGroupFilter(g.product_group)"
                                                :class="['btn-filter-group', { active: filters.product_group === g.product_group }]">
                                            {{ filters.product_group === g.product_group ? 'Сбросить' : 'Фильтр' }}
                                        </button>
                                    </td>
                                </tr>
                                <tr v-for="(t, tidx) in (isGroupExpanded(g.product_group) ? g.tariffs : [])"
                                    :key="`${g.product_group}-${tidx}`" class="tariff-row">
                                    <td class="tariff-name-cell wrap-cell" :title="t.product_name">
                                        <span class="tariff-tree-line">↳</span>
                                        <span>{{ shortenProductName(t.product_name) }}</span>
                                    </td>
                                    <td style="text-align: center;" class="muted">—</td>
                                    <td style="text-align: right;">
                                        <span class="drill-link" @click="openDrilldown({ product_name: t.product_name }, 'all_deals', `Сделки тарифа: ${shortenProductName(t.product_name)}`)">
                                            {{ t.deals_count }}
                                        </span>
                                    </td>
                                    <td style="text-align: right;" class="muted">{{ t.quantity }}</td>
                                    <td style="text-align: right;">{{ money(t.rows_amount) }} ₽</td>
                                    <td style="text-align: right; color: #27ae60;">
                                        <span class="drill-link" @click="openDrilldown({ product_name: t.product_name }, 'paid_deals', `Оплаты тарифа: ${shortenProductName(t.product_name)}`)">
                                            {{ money(t.won_amount) }} ₽
                                        </span>
                                    </td>
                                    <td style="text-align: right; color: #d35400;">{{ money(t.cross_amount) }} ₽</td>
                                    <td style="text-align: center; color: #d35400;">{{ t.cross_rows }}</td>
                                    <td></td>
                                </tr>
                            </template>
                        </tbody>
                    </table>
                </div>

                <div v-else class="table-responsive scroll-440">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Тариф / товар</th>
                                <th>Группа</th>
                                <th style="text-align: right;">Сделок</th>
                                <th style="text-align: right;">Кол-во</th>
                                <th style="text-align: right;">Сумма строк</th>
                                <th style="text-align: right;">Из них оплачено (S)</th>
                                <th style="text-align: right;">Кросс ₽</th>
                                <th style="text-align: center;">Кросс строк</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="filteredFlatProducts.length === 0"><td colspan="8" class="empty">Товарные позиции не загружены</td></tr>
                            <tr v-for="(p, idx) in filteredFlatProducts" :key="idx">
                                <td class="wrap-cell" :title="p.product_name">
                                    <span class="drill-link"
                                          @click="openDrilldown({ product_name: p.product_name }, 'paid_deals', `Сделки тарифа: ${shortenProductName(p.product_name)}`)">
                                        <strong>{{ shortenProductName(p.product_name) }}</strong>
                                    </span>
                                </td>
                                <td><span class="group-pill">{{ p.product_group }}</span></td>
                                <td style="text-align: right;">{{ p.deals_count }}</td>
                                <td style="text-align: right;">{{ p.quantity }}</td>
                                <td style="text-align: right; font-weight: bold;">{{ money(p.rows_amount) }} ₽</td>
                                <td style="text-align: right; color: #27ae60;">{{ money(p.won_amount) }} ₽</td>
                                <td style="text-align: right; color: #d35400; font-weight: bold;">{{ money(p.cross_amount) }} ₽</td>
                                <td style="text-align: center; color: #d35400;">{{ p.cross_rows }}</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <p class="note">
                    Группировка строится по корневой группе каталога (<code>group</code>) и парам «Продукт: Тариф» сделки; длинные юридические формулировки сокращены, полное название доступно при наведении.
                </p>
            </div>

            <div class="split-row">
                <div class="card" style="flex: 1.6;">
                    <h3>🏢 Сводка по отделам (командам)</h3>
                    <div class="table-responsive">
                        <table class="data-table">
                            <thead>
                                <tr>
                                    <th>Отдел</th>
                                    <th>Всего</th>
                                    <th>В работе</th>
                                    <th>Оплачено</th>
                                    <th>Потеряно</th>
                                    <th>Конверсия</th>
                                    <th style="text-align: center;">Кросс шт</th>
                                    <th style="text-align: right;">Кросс ₽</th>
                                    <th style="text-align: right;">Выручка</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-if="byDepartment.length === 0"><td colspan="9" class="empty">Нет данных</td></tr>
                                <tr v-for="d in byDepartment" :key="d.department_id">
                                    <td><strong>{{ d.department_name }}</strong></td>
                                    <td>{{ d.total_deals }}</td>
                                    <td>{{ d.in_work }}</td>
                                    <td style="color: #27ae60; font-weight: bold;">{{ d.won_deals }}</td>
                                    <td style="color: #e74c3c;">{{ d.lost_deals }}</td>
                                    <td><strong>{{ calcConv(d.won_deals, d.total_deals) }}%</strong></td>
                                    <td style="text-align: center; color: #d35400; font-weight: bold;">{{ d.cross_deals || 0 }}</td>
                                    <td style="text-align: right; color: #d35400;">{{ money(d.cross_amount) }}</td>
                                    <td style="text-align: right; font-weight: bold; color: #27ae60;">{{ money(d.won_amount) }} ₽</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
                <div class="card" style="flex: 1; border-left: 4px solid #e74c3c;">
                    <h3>📉 Стадии потерь</h3>
                    <div class="table-responsive">
                        <table class="data-table">
                            <thead>
                                <tr>
                                    <th>Стадия</th>
                                    <th>Воронка</th>
                                    <th style="text-align: right;">Сделок</th>
                                    <th style="text-align: right;">Сумма</th>
                                </tr>
                            </thead>
                            <tbody>
                                <tr v-if="lossStages.length === 0"><td colspan="4" class="empty">Потерь нет</td></tr>
                                <tr v-for="(s, idx) in lossStages" :key="idx">
                                    <td><strong>{{ s.stage_name }}</strong></td>
                                    <td class="muted">{{ s.category_name }}</td>
                                    <td style="text-align: right; color: #e74c3c; font-weight: bold;">{{ s.count }}</td>
                                    <td style="text-align: right;" class="muted">{{ money(s.lost_amount) }}</td>
                                </tr>
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div class="card">
                <h3>🏆 Рейтинг менеджеров по сделкам
                    <span class="hint">подчёркнутые цифры открывают детализацию</span>
                </h3>
                <div class="table-responsive">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Менеджер</th>
                                <th>Отдел</th>
                                <th>Принято</th>
                                <th>В работе</th>
                                <th>Оплачено</th>
                                <th>Потеряно</th>
                                <th>Конверсия</th>
                                <th style="text-align: center;">Кросс шт</th>
                                <th style="text-align: right;">Кросс ₽</th>
                                <th>Цикл оплаты</th>
                                <th style="text-align: right;">Выручка</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="managersRating.length === 0"><td colspan="11" class="empty">Нет данных</td></tr>
                            <tr v-for="(m, idx) in managersRating" :key="m.manager_id">
                                <td>
                                    <span v-if="idx < 3">{{ ['🥇','🥈','🥉'][idx] }} </span>
                                    <strong>{{ m.manager_name }}</strong>
                                </td>
                                <td><span class="dept-badge">{{ m.department_name }}</span></td>
                                <td>{{ m.total_deals }}</td>
                                <td>{{ m.in_work }}</td>
                                <td style="color: #27ae60; font-weight: bold;">
                                    <span class="drill-link" @click="openDrilldown({ manager_id: m.manager_id }, 'won_deals', `Оплаченные сделки: ${m.manager_name}`)">
                                        {{ m.won_deals }}
                                    </span>
                                </td>
                                <td style="color: #e74c3c;">{{ m.lost_deals }}</td>
                                <td><strong>{{ calcConv(m.won_deals, m.total_deals) }}%</strong></td>
                                <td style="text-align: center;">
                                    <span v-if="m.cross_deals" class="drill-link cross-text" @click="openDrilldown({ manager_id: m.manager_id }, 'cross_deals', `Кросс-продажи: ${m.manager_name}`)">
                                        {{ m.cross_deals }}
                                    </span>
                                    <span v-else class="muted">0</span>
                                </td>
                                <td style="text-align: right; color: #d35400;">{{ money(m.cross_amount) }}</td>
                                <td>{{ m.avg_days_to_pay !== null ? m.avg_days_to_pay + ' дн.' : '—' }}</td>
                                <td style="text-align: right; font-weight: bold; color: #27ae60;">
                                    <span class="drill-link" @click="openDrilldown({ manager_id: m.manager_id }, 'paid_deals', `Сделки с суммой: ${m.manager_name}`)">
                                        {{ money(m.won_amount) }} ₽
                                    </span>
                                </td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card">
                <h3>🏛️ Рейтинг компаний по выручке и сделкам</h3>
                <div class="table-responsive">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>Компания</th>
                                <th>ИНН</th>
                                <th>ОКВЭД</th>
                                <th>Товары / тарифы</th>
                                <th>Сделок</th>
                                <th>Оплачено</th>
                                <th style="text-align: center;">Кросс</th>
                                <th style="text-align: right;">Выручка</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="companiesRating.length === 0"><td colspan="8" class="empty">Нет данных по компаниям</td></tr>
                            <tr v-for="(c, idx) in companiesRating" :key="c.company_key || idx">
                                <td><strong>{{ c.company_name }}</strong></td>
                                <td class="muted">{{ c.inn || '—' }}</td>
                                <td>
                                    <span v-if="c.okved" class="okved-badge">{{ c.okved }}</span>
                                    <span v-else class="muted">—</span>
                                </td>
                                <td class="goods-cell" :title="c.products_list">{{ formatShortList(c.products_list) }}</td>
                                <td>{{ c.deals_count }}</td>
                                <td style="color: #27ae60; font-weight: bold;">{{ c.won_deals }}</td>
                                <td style="text-align: center; color: #d35400; font-weight: bold;">{{ c.cross_deals || 0 }}</td>
                                <td style="text-align: right; font-weight: bold; color: #27ae60;">{{ money(c.won_amount) }} ₽</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
            </div>

            <div class="card" style="border-left: 4px solid #7d3c98;">
                <div class="card-head">
                    <h3 style="margin: 0;">🏭 Срез по ОКВЭД</h3>
                    <select v-model="okvedSort" class="filter-input" style="max-width: 240px;">
                        <option value="amount">Топ по сумме оплат</option>
                        <option value="leads">Топ по переданным лидам</option>
                        <option value="conv">Топ по конверсии</option>
                        <option value="avg">Топ по среднему чеку</option>
                        <option value="speed">Топ по скорости закрытия</option>
                        <option value="lost">Топ по отказам</option>
                    </select>
                </div>
                <div class="table-responsive">
                    <table class="data-table">
                        <thead>
                            <tr>
                                <th>ОКВЭД</th>
                                <th>Название</th>
                                <th>Лидов передано</th>
                                <th>Сделок</th>
                                <th>Оплачено</th>
                                <th>Отказы</th>
                                <th>Конверсия</th>
                                <th style="text-align: right;">Ср. чек</th>
                                <th>Ср. цикл</th>
                                <th style="text-align: right;">Сумма оплат</th>
                            </tr>
                        </thead>
                        <tbody>
                            <tr v-if="sortedOkved.length === 0"><td colspan="10" class="empty">Нет данных по ОКВЭД</td></tr>
                            <tr v-for="o in sortedOkved" :key="o.okved_code">
                                <td><span class="okved-badge">{{ o.okved_code }}</span></td>
                                <td class="goods-cell muted" :title="o.okved_name">{{ o.okved_name || '—' }}</td>
                                <td>{{ o.leads_transferred || 0 }}</td>
                                <td>{{ o.deals_count }}</td>
                                <td style="color: #27ae60; font-weight: bold;">
                                    <span class="drill-link" @click="openDrilldown({ okved: o.okved_code }, 'won_deals', `Оплаченные сделки ОКВЭД ${o.okved_code}`)">
                                        {{ o.won_deals }}
                                    </span>
                                </td>
                                <td style="color: #e74c3c;">{{ o.lost_deals }}</td>
                                <td><strong>{{ calcConv(o.won_deals, o.deals_count) }}%</strong></td>
                                <td style="text-align: right;">{{ money(o.avg_check) }} ₽</td>
                                <td>{{ o.avg_days_to_pay !== null ? o.avg_days_to_pay + ' дн.' : '—' }}</td>
                                <td style="text-align: right; font-weight: bold; color: #27ae60;">{{ money(o.won_amount) }} ₽</td>
                            </tr>
                        </tbody>
                    </table>
                </div>
                <p class="note">Названия ОКВЭД заполняются в справочнике; коды приходят из Dadata автоматически.</p>
            </div>
        </div>

        <div v-if="showDrilldown" class="modal-overlay" @click.self="showDrilldown = false">
            <div class="modal-content">
                <div class="modal-header">
                    <h3 style="margin: 0;">Детализация: <span style="color: #3498db;">{{ drilldownTitle }}</span></h3>
                    <button @click="showDrilldown = false" class="btn-close">✖</button>
                </div>
                <div class="modal-body">
                    <div v-if="drilldownLoading" class="empty">Поиск в локальной базе…</div>
                    <template v-else>
                        <div class="modal-toolbar">
                            <span class="muted">Найдено записей: <strong>{{ drilldownRows.length }}</strong> (до 200)</span>
                            <button @click="exportDrilldown" class="btn-export-sm" :disabled="drilldownRows.length === 0">📥 CSV</button>
                        </div>
                        <div class="table-responsive">
                            <table class="data-table">
                                <thead>
                                    <tr>
                                        <th>ID</th>
                                        <th>Дата</th>
                                        <th>Менеджер</th>
                                        <th>База</th>
                                        <th>Источник</th>
                                        <th>Товары / тарифы</th>
                                        <th>ОКВЭД</th>
                                        <th>Компания / ИНН</th>
                                        <th>Стадия</th>
                                        <th style="text-align: right;">Сумма</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    <tr v-if="drilldownRows.length === 0"><td colspan="10" class="empty">Карточки не найдены</td></tr>
                                    <tr v-for="item in drilldownRows" :key="item.type + '-' + item.b24_id">
                                        <td>
                                            <a v-if="b24Link(item.type, item.b24_id)" :href="b24Link(item.type, item.b24_id)"
                                               target="_blank" rel="noopener" class="id-badge id-link">
                                                {{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}
                                            </a>
                                            <span v-else class="id-badge">{{ item.type === 'deal' ? 'Сделка' : 'Лид' }} #{{ item.b24_id }}</span>
                                        </td>
                                        <td>{{ formatDate(item.created_at) }}</td>
                                        <td>{{ item.manager_name }}</td>
                                        <td>{{ item.base_name || '—' }}</td>
                                        <td>
                                            <span>{{ item.source_name || '—' }}</span>
                                            <span v-if="item.type === 'deal' && item.tm_reason && item.tm_reason !== 'other'" class="tm-reason-badge">
                                                {{ tmReasonLabel(item.tm_reason) }}
                                            </span>
                                        </td>
                                        <td class="goods-cell">
                                            <span v-if="item.type === 'deal'" class="drill-link" :title="item.products_list"
                                                  @click="openProducts(item.b24_id)">{{ formatShortList(item.products_list) }}</span>
                                            <span v-else :title="item.products_list">{{ formatShortList(item.products_list) }}</span>
                                            <span v-if="item.is_cross_sale" class="cross-badge">кросс</span>
                                        </td>
                                        <td>
                                            <span v-if="item.okved" class="okved-badge">{{ item.okved }}</span>
                                            <span v-else class="muted">—</span>
                                        </td>
                                        <td class="company-cell">
                                            <div class="company-name">{{ item.company_title || '—' }}</div>
                                            <div class="muted" style="font-size: 11px;">{{ item.inn || 'ИНН не указан' }}</div>
                                        </td>
                                        <td>{{ item.stage || '—' }}</td>
                                        <td style="text-align: right; font-weight: bold; color: #27ae60;">
                                            {{ item.amount ? money(item.amount) + ' ₽' : '—' }}
                                        </td>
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
                        <div v-if="!productDeal?.main_product_name" class="warn-banner">
                            У базы не назначен основной продукт — кросс по этой сделке не определяется.
                        </div>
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
                            <span v-if="Math.abs(amountDiff) > 1" style="color:#c0392b; font-weight:bold;">
                                Расхождение с суммой сделки: {{ money(amountDiff) }} ₽
                            </span>
                            <span v-else style="color:#27ae60; font-weight:bold;">Суммы сходятся</span>
                        </div>
                    </template>
                </div>
            </div>
        </div>
    </div>
</template>

<script setup lang="ts">
import { ref, reactive, computed, onMounted } from 'vue';
import { API } from '../api';
import { shortenProductName, shortenProductsList } from '../productFormat';

const toLocalYmd = (d: Date) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
};
const shiftLocalDays = (ymd: string, delta: number) => {
    const [y, m, d] = ymd.split('-').map(Number);
    return toLocalYmd(new Date(y, m - 1, d + delta));
};
const todayYmd = () => toLocalYmd(new Date());
const yesterdayYmd = () => shiftLocalDays(todayYmd(), -1);
const currentYm = () => todayYmd().slice(0, 7);

async function safeJson(url: string): Promise<any | null> {
    try {
        const res = await fetch(url);
        if (!res.ok) return null;
        return await res.json();
    } catch {
        return null;
    }
}

const loading = ref(true);
const categories = ref<any[]>([]);
const departments = ref<any[]>([]);
const basesList = ref<any[]>([]);
const productsList = ref<any[]>([]);
const okvedList = ref<any[]>([]);
const sourcesList = ref<any[]>([]);
const groupsList = ref<string[]>([]);
const summary = ref<any>({});
const byDepartment = ref<any[]>([]);
const lossStages = ref<any[]>([]);
const managersRating = ref<any[]>([]);
const companiesRating = ref<any[]>([]);
const okvedStats = ref<any[]>([]);
const salesByGroup = ref<any[]>([]);
const productStats = ref<any[]>([]);
const syncStatus = ref<any>(null);
const okvedSort = ref('amount');
const portalUrl = ref(localStorage.getItem('b24_portal_url') || '');
const showSettings = ref(false);

const productViewMode = ref<'grouped' | 'flat'>('grouped');
const productSearch = ref('');
const expandedGroups = ref<string[]>([]);

const baseSearchQuery = ref('');
const showBaseDropdown = ref(false);

const filters = reactive({
    period: 'month',
    customDate: yesterdayYmd(),
    customMonth: currentYm(),
    source_id: '',
    category_id: '' as string | number,
    department_id: '' as string | number,
    base_id: '' as string | number,
    okved: '',
    product_group: '',
    product_id: '' as string | number,
    onlyTm: true,
    cross_only: false
});

const showDrilldown = ref(false);
const drilldownLoading = ref(false);
const drilldownTitle = ref('');
const drilldownRows = ref<any[]>([]);

const showProducts = ref(false);
const productsLoading = ref(false);
const productDeal = ref<any>(null);
const productRows = ref<any[]>([]);

const money = (v: any) => (Number(v) || 0).toLocaleString('ru-RU');
const calcConv = (won: number, total: number) => (!total ? 0 : Math.round((won / total) * 100));
const conversionRate = computed(() => calcConv(summary.value.won_deals, summary.value.total_deals));
const tmReasonLabel = (r: string) =>
    ({ lead: 'лид', tm_mark: 'метка ТМ', tm_source: 'источник ТМ', tm_segment: 'сегмент ТМ', inn: 'ИНН' } as any)[r] || r;
const formatShortList = (raw: any) => {
    const arr = shortenProductsList(raw);
    return arr.length ? arr.join(', ') : '—';
};

const isGroupExpanded = (name: string) => expandedGroups.value.includes(name);
const toggleGroup = (name: string) => {
    const i = expandedGroups.value.indexOf(name);
    if (i >= 0) expandedGroups.value.splice(i, 1);
    else expandedGroups.value.push(name);
};
const toggleGroupFilter = (name: string) => {
    filters.product_group = filters.product_group === name ? '' : name;
    loadData();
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
    if (!q) return productStats.value;
    return productStats.value.filter(p =>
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

const filteredBasesList = computed(() => {
    const q = baseSearchQuery.value.trim().toLowerCase();
    const list = q
        ? basesList.value.filter(b => String(b.name || '').toLowerCase().includes(q))
        : basesList.value;
    return list.slice(0, 80);
});

const selectBaseFilter = (base: any) => {
    filters.base_id = base.id;
    baseSearchQuery.value = base.id ? base.name : '';
    showBaseDropdown.value = false;
    loadData();
};

const handleBaseInput = () => {
    showBaseDropdown.value = true;
    if (!baseSearchQuery.value.trim() && filters.base_id) {
        filters.base_id = '';
        loadData();
    }
};

const hideBaseDropdown = () => {
    setTimeout(() => { showBaseDropdown.value = false; }, 160);
};

const dealsSyncTs = computed(() => {
    const item = syncStatus.value?.items?.find((i: any) => i.entity === 'deals');
    return item?.last_success_ts || null;
});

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

const getDatesForPeriod = (period: string) => {
    if (period === 'all') return { start: '', end: '' };
    const today = todayYmd();
    if (period === 'today') return { start: today, end: today };
    if (period === 'yesterday') { const y = shiftLocalDays(today, -1); return { start: y, end: y }; }
    if (period === 'day') { const d = filters.customDate || today; return { start: d, end: d }; }
    if (period === 'week') return { start: shiftLocalDays(today, -6), end: today };
    if (period === 'month') return { start: shiftLocalDays(today, -29), end: today };
    if (period === 'exact_month') return monthBounds(filters.customMonth || currentYm());
    if (period === 'year') {
        const now = new Date();
        return { start: toLocalYmd(new Date(now.getFullYear() - 1, now.getMonth(), now.getDate())), end: today };
    }
    return { start: '', end: '' };
};

const activePeriodLabel = computed(() => {
    const { start, end } = getDatesForPeriod(filters.period);
    if (!start && !end) return 'За всё время';
    if (start === end) return `За ${formatYmdRu(start)}`;
    return `${formatYmdRu(start)} — ${formatYmdRu(end)}`;
});

const sortedOkved = computed(() => {
    const arr = [...okvedStats.value];
    const conv = (o: any) => (o.deals_count ? o.won_deals / o.deals_count : 0);
    switch (okvedSort.value) {
        case 'leads': return arr.sort((a, b) => (b.leads_transferred || 0) - (a.leads_transferred || 0));
        case 'conv': return arr.sort((a, b) => conv(b) - conv(a));
        case 'avg': return arr.sort((a, b) => (b.avg_check || 0) - (a.avg_check || 0));
        case 'speed': return arr.sort((a, b) => (a.avg_days_to_pay ?? 9999) - (b.avg_days_to_pay ?? 9999));
        case 'lost': return arr.sort((a, b) => (b.lost_deals || 0) - (a.lost_deals || 0));
        default: return arr.sort((a, b) => (b.won_amount || 0) - (a.won_amount || 0));
    }
});

const rowsTotal = computed(() => productRows.value.reduce((s, r) => s + (r.sum || 0), 0));
const amountDiff = computed(() =>
    productDeal.value ? Math.round(((productDeal.value.amount || 0) - rowsTotal.value) * 100) / 100 : 0
);

const savePortal = () => {
    portalUrl.value = portalUrl.value.trim().replace(/\/+$/, '');
    localStorage.setItem('b24_portal_url', portalUrl.value);
    showSettings.value = false;
};

const b24Link = (type: string, id: any): string => {
    const base = portalUrl.value.trim().replace(/\/+$/, '');
    if (!base) return '';
    return `${base}/crm/${type === 'deal' ? 'deal' : 'lead'}/details/${id}/`;
};

const formatDate = (s: string) => {
    if (!s) return '—';
    const d = new Date(s);
    return isNaN(d.getTime()) ? '—' : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit' }).format(d);
};

const formatTs = (ts: string | null) => {
    if (!ts) return 'ещё не выполнялась';
    const d = new Date(ts.replace(' ', 'T') + 'Z');
    return isNaN(d.getTime()) ? ts : new Intl.DateTimeFormat('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }).format(d);
};

const buildParams = () => {
    const { start, end } = getDatesForPeriod(filters.period);
    const params = new URLSearchParams();
    if (start) params.append('startDate', start);
    if (end) params.append('endDate', end);
    if (filters.source_id) params.append('source_id', filters.source_id);
    if (filters.category_id !== '') params.append('category_id', String(filters.category_id));
    if (filters.department_id) params.append('department_id', String(filters.department_id));
    if (filters.base_id) params.append('base_id', String(filters.base_id));
    if (filters.okved) params.append('okved', filters.okved);
    if (filters.product_group) params.append('product_group', filters.product_group);
    if (filters.product_id) params.append('product_id', String(filters.product_id));
    if (filters.cross_only) params.append('cross_only', 'true');
    params.append('onlyTm', String(filters.onlyTm));
    return params;
};

const loadDictionaries = async () => {
    const [d, b, p, o, s] = await Promise.all([
        safeJson(`${API}/departments`),
        safeJson(`${API}/bases`),
        safeJson(`${API}/products`),
        safeJson(`${API}/okved`),
        safeJson(`${API}/sources`)
    ]);
    if (Array.isArray(d)) departments.value = d;
    if (Array.isArray(b)) basesList.value = b;
    if (Array.isArray(p)) productsList.value = p;
    if (Array.isArray(o)) okvedList.value = o;
    if (Array.isArray(s)) sourcesList.value = s;
};

const loadData = async () => {
    loading.value = true;
    const params = buildParams();
    const okvedParams = new URLSearchParams(params.toString());
    okvedParams.delete('okved');
    okvedParams.delete('category_id');
    okvedParams.delete('cross_only');
    try {
        const [dataFunnel, dataOkved, dataProducts, dataSync] = await Promise.all([
            safeJson(`${API}/analytics/teams-funnel?${params.toString()}`),
            safeJson(`${API}/analytics/okved?${okvedParams.toString()}`),
            safeJson(`${API}/analytics/products?${params.toString()}`),
            safeJson(`${API}/sync-status`)
        ]);
        if (dataFunnel) {
            categories.value = dataFunnel.categories || [];
            if (Array.isArray(dataFunnel.sources) && dataFunnel.sources.length) sourcesList.value = dataFunnel.sources;
            summary.value = dataFunnel.summary || {};
            byDepartment.value = dataFunnel.byDepartment || [];
            lossStages.value = dataFunnel.lossStages || [];
            managersRating.value = dataFunnel.managersRating || [];
            companiesRating.value = dataFunnel.companiesRating || [];
        }
        if (Array.isArray(dataOkved)) okvedStats.value = dataOkved;
        if (dataProducts) {
            salesByGroup.value = dataProducts.salesByGroup || [];
            productStats.value = dataProducts.salesByProduct || [];
            if (Array.isArray(dataProducts.groupsList) && dataProducts.groupsList.length) {
                groupsList.value = dataProducts.groupsList;
            }
        }
        if (dataSync) syncStatus.value = dataSync;
    } finally {
        loading.value = false;
    }
};

const openDrilldown = async (extra: Record<string, any>, metric: string, title: string) => {
    drilldownTitle.value = title;
    drilldownRows.value = [];
    showDrilldown.value = true;
    drilldownLoading.value = true;
    const { start, end } = getDatesForPeriod(filters.period);
    const params = new URLSearchParams();
    if (start) params.append('startDate', start);
    if (end) params.append('endDate', end);
    params.append('metric', metric);
    if (filters.source_id && !extra.source_id) params.append('source_id', filters.source_id);
    if (filters.base_id && !extra.base_id) params.append('base_id', String(filters.base_id));
    if (filters.okved && !extra.okved) params.append('okved', filters.okved);
    if (filters.product_group && !extra.product_group && !extra.product_name) params.append('product_group', filters.product_group);
    if (filters.product_id && !extra.product_id && !extra.product_name && !extra.product_group) params.append('product_id', String(filters.product_id));
    if (filters.onlyTm) params.append('onlyTm', 'true');
    for (const [k, v] of Object.entries(extra)) {
        if (v !== null && v !== undefined && v !== '') params.append(k, String(v));
    }
    try {
        const res = await fetch(`${API}/analytics/drilldown?${params.toString()}`);
        if (res.ok) drilldownRows.value = await res.json();
    } catch (e) {
        console.error('Ошибка детализации', e);
    } finally {
        drilldownLoading.value = false;
    }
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
    } catch (e) {
        console.error('Ошибка загрузки товаров', e);
    } finally {
        productsLoading.value = false;
    }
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
    let csv = 'ID;Тип;Ссылка;Дата;Менеджер;База;Источник;Привязка ТМ;Товары (кратко);Товары (полное);Кросс;ОКВЭД;Компания;ИНН;Стадия;Сумма\n';
    drilldownRows.value.forEach(i => {
        csv += [
            i.b24_id, i.type === 'deal' ? 'Сделка' : 'Лид', b24Link(i.type, i.b24_id),
            formatDate(i.created_at), i.manager_name, i.base_name, i.source_name || '',
            i.tm_reason ? tmReasonLabel(i.tm_reason) : '', formatShortList(i.products_list), i.products_list,
            i.is_cross_sale ? 'да' : 'нет', i.okved, i.company_title, i.inn, i.stage, i.amount || 0
        ].map(csvCell).join(';') + '\n';
    });
    download(csv, `Детализация_${drilldownTitle.value.replace(/[^\wа-яА-ЯёЁ -]/g, '')}.csv`);
};

const exportReport = () => {
    const { start, end } = getDatesForPeriod(filters.period);
    const srcLabel = filters.source_id === 'TM'
        ? 'Все источники ТМ'
        : (sourcesList.value.find(s => s.id === filters.source_id)?.name || 'Все источники');
    let csv = `Отчёт: Команды и воронка подключений\nПериод;${start || 'всё время'};${end || ''}\nИсточник;${srcLabel}\nТоварная группа;${filters.product_group || 'Все'}\nТолько ТМ;${filters.onlyTm ? 'да' : 'нет'}\n\n`;

    csv += 'СВОДКА\nВсего сделок;В работе;Без лида;Оплачено;Потеряно;Выручка;Кросс сделок;Кросс сумма;Без ОКВЭД;Ср. цикл оплаты;Ср. цикл отказа\n';
    csv += [
        summary.value.total_deals || 0, summary.value.in_work || 0, summary.value.deals_without_lead || 0,
        summary.value.won_deals || 0, summary.value.lost_deals || 0, summary.value.won_amount || 0,
        summary.value.cross_deals || 0, summary.value.cross_amount || 0, summary.value.no_okved || 0,
        summary.value.avg_days_to_pay ?? '', summary.value.avg_days_to_loss ?? ''
    ].map(csvCell).join(';') + '\n\n';

    csv += 'ТОВАРНЫЕ ГРУППЫ И ТАРИФЫ\nТоварная группа;Тариф;Сделок;Кол-во;Сумма строк;Оплачено S;Кросс сумма;Кросс строк\n';
    salesByGroup.value.forEach(g => {
        csv += [g.product_group, 'ИТОГО ПО ГРУППЕ', g.deals_count, g.quantity, g.rows_amount,
            g.won_amount, g.cross_amount, g.cross_rows].map(csvCell).join(';') + '\n';
        (g.tariffs || []).forEach((t: any) => {
            csv += [g.product_group, shortenProductName(t.product_name), t.deals_count, t.quantity, t.rows_amount,
                t.won_amount, t.cross_amount, t.cross_rows].map(csvCell).join(';') + '\n';
        });
    });

    csv += '\nОТДЕЛЫ\nОтдел;Всего;В работе;Оплачено;Потеряно;Конверсия %;Кросс шт;Кросс сумма;Выручка\n';
    byDepartment.value.forEach(d => {
        csv += [d.department_name, d.total_deals, d.in_work, d.won_deals, d.lost_deals,
            calcConv(d.won_deals, d.total_deals), d.cross_deals || 0, d.cross_amount || 0, d.won_amount || 0
        ].map(csvCell).join(';') + '\n';
    });

    csv += '\nСТАДИИ ПОТЕРЬ\nСтадия;Воронка;Сделок;Сумма\n';
    lossStages.value.forEach(s => {
        csv += [s.stage_name, s.category_name, s.count, s.lost_amount || 0].map(csvCell).join(';') + '\n';
    });

    csv += '\nМЕНЕДЖЕРЫ\nМенеджер;Отдел;Принято;В работе;Оплачено;Потеряно;Конверсия %;Кросс шт;Кросс сумма;Цикл оплаты;Выручка\n';
    managersRating.value.forEach(m => {
        csv += [m.manager_name, m.department_name, m.total_deals, m.in_work, m.won_deals, m.lost_deals,
            calcConv(m.won_deals, m.total_deals), m.cross_deals || 0, m.cross_amount || 0,
            m.avg_days_to_pay ?? '', m.won_amount || 0].map(csvCell).join(';') + '\n';
    });

    csv += '\nКОМПАНИИ\nКомпания;ИНН;ОКВЭД;Товары;Сделок;Оплачено;Кросс;Выручка\n';
    companiesRating.value.forEach(c => {
        csv += [c.company_name, c.inn, c.okved, formatShortList(c.products_list), c.deals_count, c.won_deals,
            c.cross_deals || 0, c.won_amount || 0].map(csvCell).join(';') + '\n';
    });

    csv += '\nОКВЭД\nКод;Название;Лидов передано;Сделок;Оплачено;Отказы;Конверсия %;Ср. чек;Ср. цикл;Сумма оплат\n';
    sortedOkved.value.forEach(o => {
        csv += [o.okved_code, o.okved_name, o.leads_transferred || 0, o.deals_count, o.won_deals,
            o.lost_deals, calcConv(o.won_deals, o.deals_count), o.avg_check || 0,
            o.avg_days_to_pay ?? '', o.won_amount || 0].map(csvCell).join(';') + '\n';
    });

    download(csv, `Команды_и_воронки_${start || 'all'}.csv`);
};

onMounted(() => {
    loadDictionaries();
    loadData();
});
</script>

<style scoped>
.teams-funnel { width: 100%; font-family: Arial, sans-serif; }
.header-row { display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #f5f6fa; padding-bottom: 15px; margin-bottom: 15px; flex-wrap: wrap; gap: 15px; }
.subtitle { color: #7f8c8d; font-size: 13px; margin: 5px 0 0; max-width: 760px; }
.header-actions { display: flex; gap: 10px; flex-wrap: wrap; }
.btn-settings { background: #f4f6f7; border: 1px solid #ddd; padding: 9px 14px; border-radius: 6px; cursor: pointer; color: #34495e; font-size: 13px; font-weight: bold; }
.btn-export { padding: 9px 16px; background: #27ae60; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }
.btn-export:hover:not(:disabled) { background: #2ecc71; }
.btn-export:disabled { background: #bdc3c7; cursor: not-allowed; }
.btn-export-sm { padding: 6px 12px; background: #27ae60; color: white; border: none; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 12px; }
.btn-export-sm:disabled { background: #bdc3c7; }
.settings-card { background: white; border: 1px solid #eee; border-left: 4px solid #3498db; border-radius: 10px; padding: 15px 20px; margin-bottom: 15px; }
.settings-label { display: block; font-size: 11px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; margin-bottom: 8px; }
.settings-row { display: flex; gap: 10px; flex-wrap: wrap; }
.settings-row .filter-input { flex: 1; min-width: 260px; }
.settings-hint { display: block; margin-top: 8px; color: #95a5a6; font-size: 12px; }
.btn-save { background: #3498db; color: white; border: none; padding: 9px 18px; border-radius: 6px; cursor: pointer; font-weight: bold; font-size: 13px; }
.sync-bar { display: flex; gap: 14px; flex-wrap: wrap; align-items: center; background: #f8f9fa; border: 1px solid #eee; border-radius: 8px; padding: 10px 15px; font-size: 12px; color: #34495e; margin-bottom: 15px; }
.sync-bar.warn { background: #fffcf5; border-color: #f39c12; }
.period-badge { background: #eef2ff; color: #3a59e8; border: 1px solid #c7d4ff; padding: 3px 10px; border-radius: 6px; font-weight: bold; }
.group-filter-badge { display: inline-flex; align-items: center; gap: 6px; background: #e8f8f5; color: #117a65; border: 1px solid #a3e4d7; padding: 3px 10px; border-radius: 6px; font-weight: bold; }
.badge-x { background: none; border: none; color: #117a65; cursor: pointer; font-weight: bold; padding: 0; font-size: 11px; }
.sync-warn-text { color: #d35400; font-weight: bold; }
.sync-ok-text { color: #27ae60; font-weight: bold; }
.filters-card { background: white; padding: 18px 20px; border-radius: 10px; border: 1px solid #eee; margin-bottom: 20px; display: flex; gap: 14px; flex-wrap: wrap; align-items: flex-end; }
.filter-group { flex: 1; min-width: 155px; display: flex; flex-direction: column; gap: 6px; }
.filter-group label { font-size: 11px; font-weight: bold; color: #7f8c8d; text-transform: uppercase; letter-spacing: 0.4px; }
.filter-input { padding: 9px 12px; border: 1px solid #ddd; border-radius: 6px; font-size: 13px; background: white; color: #2c3e50; outline: none; width: 100%; box-sizing: border-box; }
.picker-highlight { border-color: #4c6fff !important; background: #f5f8ff !important; box-shadow: 0 0 0 2px rgba(76,111,255,.15); font-weight: bold; }
.autocomplete-wrapper { position: relative; }
.dropdown-list { position: absolute; top: calc(100% + 4px); left: 0; right: 0; background: white; border: 1px solid #ddd; border-radius: 8px; max-height: 260px; overflow-y: auto; z-index: 60; box-shadow: 0 10px 24px rgba(0,0,0,0.12); }
.dropdown-item { padding: 9px 12px; cursor: pointer; border-bottom: 1px solid #f5f6fa; font-size: 13px; color: #2c3e50; }
.dropdown-item:last-child { border-bottom: none; }
.dropdown-item:hover { background: #eef2ff; }
.dropdown-item.selected { background: #e7f7ef; color: #0d7a4d; font-weight: bold; }
.dropdown-empty { padding: 12px; text-align: center; font-size: 12px; color: #95a5a6; }
.filter-checkboxes { gap: 8px; min-width: 165px; }
.tm-checkbox, .cross-checkbox { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: bold; padding: 6px 10px; border-radius: 6px; cursor: pointer; text-transform: none !important; letter-spacing: 0 !important; }
.tm-checkbox { color: #1e8449; background: #eafaf1; border: 1px solid #a9dfbf; }
.cross-checkbox { color: #d35400; background: #fef5e7; border: 1px solid #fad7a0; }
.content-grid { display: flex; flex-direction: column; gap: 25px; }
.kpi-grid { display: flex; gap: 18px; flex-wrap: wrap; }
.kpi-card { flex: 1; min-width: 195px; background: white; padding: 18px; border-radius: 10px; border: 1px solid #eee; }
.kpi-title { font-size: 12px; color: #7f8c8d; font-weight: bold; text-transform: uppercase; margin-bottom: 8px; }
.kpi-value { font-size: 25px; font-weight: bold; color: #2c3e50; margin-bottom: 6px; }
.kpi-sub { font-size: 12px; color: #7f8c8d; }
.warn-banner { background: #fffcf5; border: 1px solid #f39c12; color: #d35400; padding: 12px 16px; border-radius: 8px; font-size: 13px; }
.split-row { display: flex; gap: 20px; flex-wrap: wrap; }
.card { background: white; padding: 20px; border-radius: 10px; border: 1px solid #eee; min-width: 300px; }
.card h3 { margin-top: 0; color: #34495e; margin-bottom: 15px; font-size: 16px; }
.card-head { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 15px; }
.hint { font-size: 12px; font-weight: normal; color: #95a5a6; margin-left: 8px; }
.prod-controls { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.prod-search { width: 210px !important; padding: 6px 10px !important; font-size: 12px !important; }
.view-toggle { display: flex; gap: 6px; }
.view-btn { background: #ecf0f1; border: none; padding: 6px 12px; border-radius: 6px; cursor: pointer; color: #34495e; font-size: 12px; font-weight: bold; }
.view-btn.active { background: #16a085; color: white; }
.btn-expand-all { background: #f4f6f7; border: 1px solid #ddd; padding: 6px 11px; border-radius: 6px; cursor: pointer; font-size: 12px; font-weight: bold; color: #34495e; }
.btn-expand-all:hover { background: #e8ecee; }
.table-responsive { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; }
.scroll-440 { max-height: 440px; overflow-y: auto; }
.data-table { width: 100%; border-collapse: collapse; min-width: 600px; }
.data-table th, .data-table td { padding: 10px 12px; border-bottom: 1px solid #f0f0f0; text-align: left; font-size: 13px; white-space: nowrap; }
.data-table th { background: #f5f6fa; color: #7f8c8d; font-weight: bold; position: sticky; top: 0; z-index: 2; }
.wrap-cell { white-space: normal !important; word-break: break-word; max-width: 420px; line-height: 1.35; }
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
.btn-filter-group { background: #f4f6f7; border: 1px solid #ddd; color: #34495e; padding: 3px 9px; border-radius: 5px; font-size: 11px; font-weight: bold; cursor: pointer; }
.btn-filter-group:hover { border-color: #16a085; color: #16a085; }
.btn-filter-group.active { background: #16a085; border-color: #16a085; color: white; }
.full-legal-name { font-size: 11px; color: #95a5a6; margin-top: 4px; line-height: 1.35; }
.muted { color: #95a5a6; }
.empty { text-align: center; color: #7f8c8d; padding: 25px !important; }
.dept-badge { background: #f4f6f7; color: #34495e; padding: 3px 8px; border-radius: 4px; font-size: 12px; }
.tm-reason-badge { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 1px 6px; border-radius: 4px; font-size: 10px; font-weight: bold; margin-left: 6px; }
.okved-badge { background: #f4ecf7; color: #7d3c98; padding: 3px 8px; border-radius: 4px; font-size: 12px; font-weight: bold; }
.cross-badge { background: #fef5e7; color: #d35400; border: 1px solid #fad7a0; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; margin-left: 6px; }
.main-badge { background: #eafaf1; color: #1e8449; border: 1px solid #a9dfbf; padding: 2px 6px; border-radius: 4px; font-size: 11px; font-weight: bold; }
.cross-text { color: #d35400; font-weight: bold; }
.goods-cell { max-width: 280px; overflow: hidden; text-overflow: ellipsis; }
.company-cell { max-width: 220px; }
.company-name { font-weight: bold; overflow: hidden; text-overflow: ellipsis; }
.drill-link { cursor: pointer; text-decoration: underline dashed #bdc3c7; }
.drill-link:hover { color: #2980b9; text-decoration: underline solid #2980b9; }
.id-badge { background: #e3f2fd; color: #2980b9; padding: 4px 8px; border-radius: 4px; font-weight: bold; font-size: 12px; display: inline-block; }
.id-link { text-decoration: none; border: 1px solid #bbdefb; }
.id-link:hover { background: #2980b9; color: white; }
.note { margin: 12px 0 0; font-size: 12px; color: #95a5a6; line-height: 1.5; }
.note code { background: #f5f6fa; padding: 1px 5px; border-radius: 3px; }
.modal-overlay { position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; justify-content: center; align-items: center; z-index: 1000; padding: 20px; }
.modal-top { z-index: 1100; }
.modal-content { background: white; border-radius: 12px; width: 100%; max-width: 1150px; max-height: 90vh; display: flex; flex-direction: column; }
.modal-header { display: flex; justify-content: space-between; align-items: center; padding: 18px 20px; border-bottom: 1px solid #eee; }
.btn-close { background: none; border: none; font-size: 20px; cursor: pointer; color: #7f8c8d; }
.btn-close:hover { color: #e74c3c; }
.modal-body { padding: 20px; overflow-y: auto; }
.modal-toolbar { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; font-size: 13px; }
.deal-info { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 8px 20px; background: #f8f9fa; padding: 15px; border-radius: 8px; margin-bottom: 15px; font-size: 13px; }
.totals { display: flex; justify-content: space-between; gap: 15px; flex-wrap: wrap; margin-top: 15px; padding-top: 12px; border-top: 1px solid #eee; font-size: 13px; }
@media (max-width: 768px) { .filter-group { min-width: 100%; } .prod-search { width: 100% !important; } }
</style>