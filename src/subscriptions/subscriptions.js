// Подписка на e-mail по сохранённому фильтру каталога.
// Фильтр храним как путь каталога (/cars/... + query), почта — в client.sqlite.
// Письма шлём через тот же Яндекс-транспорт, что и заявки с форм.
import {randomBytes} from 'node:crypto'
import {transporterYandex, yandexFrom} from '../post/nodemailerYandex.js'
import {subscription, dbReady} from '../clientBaza/db.js'
import A_car from '../API/A_car.js'
import GetListService from '../API/GetListService.js'
import {
    catalogSlug,
    buildModelClusters,
    buildCityMap,
    clusterCityCounts,
    carPath,
    carFriendly,
    carVin,
} from '../shared/catalogUrls.js'
import {bodyInfo, GEARBOX_BY_SLUG, PRICE_BY_SLUG} from '../shared/filterLandings.js'

const SITE_ORIGIN = process.env.SITE_ORIGIN || 'https://xn--80aej9aped4f.xn--p1ai'
const FILTER_PREFIX = '/cars'
const MAX_FILTER_LENGTH = 500
const MAX_EMAIL_LENGTH = 200
// const EMAIL_FROM = 'almaz73@yandex.ru'
// отправитель обязан совпадать с SMTP-логином, иначе Яндекс отбивает письмо 550
const EMAIL_FROM = yandexFrom

// сколько авто смотрим, чтобы понять, появились ли новые, и сколько показываем в письме
const DIGEST_SCAN_LIMIT = 50
const DIGEST_MAX_CARS = 20
const SENT_IDS_LIMIT = 500

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

// те же ключи, что принимает /api/getList и SSR-витрина
const CARS_FILTER_KEYS = [
    'brand', 'modelId', 'city', 'color', 'gearboxType', 'engineType', 'bodyType', 'wheelType',
    'driveType', 'engineCapacity', 'yearReleasedFrom', 'yearReleasedTo',
    'priceFrom', 'priceTo', 'milleageFrom', 'milleageTo', 'priceOrder', 'autoType',
]
const LANDING_FILTER_KEYS = new Set(['city', 'bodyType', 'gearboxType', 'priceFrom', 'priceTo'])

const GEARBOX_TITLES = {
    'Автоматическая': 'автоматическая коробка',
    'Механическая': 'механическая коробка',
    'Вариатор': 'вариатор',
    'Роботизированная': 'роботизированная коробка',
    'Робот': 'роботизированная коробка',
}

const ENGINE_TITLES = {
    'Бензин': 'бензиновый двигатель',
    'Дизель': 'дизельный двигатель',
    'Гибрид': 'гибридный двигатель',
    'Электро': 'электродвигатель',
}

const money = new Intl.NumberFormat('ru-RU')

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => (
    {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]
))

const formatPrice = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? money.format(number) + ' ₽' : ''
}

const formatMileage = (value) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? money.format(number) + ' км' : ''
}

const filterLink = (normalized) => SITE_ORIGIN + normalized
const unsubscribeLink = (token) => SITE_ORIGIN + '/subscription/unsubscribe?token=' + encodeURIComponent(token)

const newToken = () => randomBytes(24).toString('base64url')

// фильтр храним без домена, якоря и хвостового слеша: /cars/kia/rio?city=Казань
export function normalizeFilterUrl(value) {
    try {
        const url = new URL(String(value ?? ''), SITE_ORIGIN)
        if (url.pathname !== FILTER_PREFIX && !url.pathname.startsWith(FILTER_PREFIX + '/')) return null
        const pathname = url.pathname.replace(/\/+$/, '') || FILTER_PREFIX
        const search = url.searchParams.toString()
        const result = pathname + (search ? '?' + search : '')
        return result.length <= MAX_FILTER_LENGTH ? result : null
    } catch {
        return null
    }
}

export function normalizeEmail(value) {
    const email = String(value ?? '').trim().toLowerCase()
    if (!email || email.length > MAX_EMAIL_LENGTH) return null
    return EMAIL_RE.test(email) ? email : null
}

// данные каталога для разбора фильтров: марки, города, кузова; модели бренда — по требованию
async function buildFilterContext() {
    const [brandRows, cityRows, bodyRows] = await Promise.all([
        A_car.getCarCount(),
        A_car.getCityCounts(),
        A_car.getBodyTypes(),
    ])

    const brands = new Map()
    for (const row of brandRows) {
        const slug = catalogSlug(row.name)
        if (slug && row.name) brands.set(slug, row.name)
    }

    const bodies = new Map()
    for (const row of bodyRows) {
        const info = bodyInfo(row.title)
        if (info.slug) bodies.set(info.slug, info)
    }

    return {brands, cities: buildCityMap(cityRows), bodies, modelCounts: new Map()}
}

function getModelIndex(context, brandName) {
    if (!context.modelCounts.has(brandName)) {
        context.modelCounts.set(brandName, A_car.getModelCounts(brandName).then(buildModelClusters))
    }
    return context.modelCounts.get(brandName)
}

// «rio» и вариант «riox» ведут к кластеру модели; как findCluster в SSR-роутере
function findCluster(index, slug) {
    const key = catalogSlug(slug)
    if (index.clusters.has(key)) return index.clusters.get(key)
    const base = index.members.get(key)
    return base ? index.clusters.get(base) : null
}

function queryFilters(url, skipKeys) {
    const filters = {}
    for (const key of CARS_FILTER_KEYS) {
        if (skipKeys.has(key)) continue
        const raw = url.searchParams.get(key)
        if (raw === null) continue
        const value = raw.trim()
        if (!value) continue
        // «Все» — отсутствие фильтра по городу, а не город
        if (key === 'city' && value === 'Все') continue
        filters[key] = value
    }
    return filters
}

async function resolveModelCity(context, brandName, cluster, slug) {
    const key = catalogSlug(slug)
    if (cluster) {
        const cities = clusterCityCounts(await A_car.getModelCityCounts(brandName), cluster)
        const city = cities.get(key)
        if (city) return city.name
    }
    const city = context.cities.get(key)
    return city ? city.name : ''
}

// город в query приходит латиницей (?city=kazan), а GetListService ждёт кириллическое имя
function resolveQueryCity(context, value) {
    if (!value) return ''
    const city = context.cities.get(catalogSlug(value))
    return city ? city.name : ''
}

/**
 * Разбирает адрес фильтра в параметры GetListService.
 * Понимает витрины бренда/модели (/cars/kia/rio/kazan) и матричные посадочные
 * (/cars/kazan/sedan/do-1-mln), остальные фильтры берёт из query.
 */
export async function resolveFilter(filterUrl, context) {
    const normalized = normalizeFilterUrl(filterUrl)
    if (!normalized) return null

    const ctx = context || await buildFilterContext()
    const url = new URL(normalized, SITE_ORIGIN)
    const segments = url.pathname.split('/').filter(Boolean).slice(1) // без «cars»

    // страница — числом в начале (наш витринный адрес) или в конце (посадочная)
    while (segments.length && /^\d+$/.test(segments[segments.length - 1])) segments.pop()
    if (segments.length && /^\d+$/.test(segments[0])) segments.shift()

    // тип авто живёт последним сегментом пути: /cars/opel/used, /cars/kia/rio/kazan/used
    let autoType = ''
    const lastSegment = segments[segments.length - 1]
    if (lastSegment === 'used' || lastSegment === 'new') autoType = segments.pop()

    const info = {brandName: '', modelDisplay: '', cityName: '', bodyTitle: '', gearboxTitle: '', priceLabel: ''}
    let filters

    const brandName = segments.length ? ctx.brands.get(segments[0]) : ''
    if (brandName) {
        info.brandName = brandName
        // марка и модель живут в пути; город может остаться в query, если в нём мало машин
        filters = queryFilters(url, new Set(['brand']))
        filters.brand = brandName
        if (autoType) filters.autoType = autoType

        let cluster = null
        if (segments[1]) {
            cluster = findCluster(await getModelIndex(ctx, brandName), segments[1])
            if (!cluster) return null
            info.modelDisplay = cluster.display
            filters.models = cluster.models
            delete filters.modelId
        }

        if (segments[2]) {
            const cityName = await resolveModelCity(ctx, brandName, cluster, segments[2])
            if (!cityName) return null
            info.cityName = cityName
            filters.city = cityName
        }

        // город мог остаться в query, если в нём мало машин для отдельной посадочной
        if (!info.cityName && filters.city) {
            const cityName = await resolveModelCity(ctx, brandName, cluster, filters.city)
            if (cityName) {
                info.cityName = cityName
                filters.city = cityName
            }
        }

        return {normalized, filters, ...info}
    }

    // матричные посадочные: город → кузов → цена, либо город/кузов → КПП
    const city = segments.length ? ctx.cities.get(segments[0]) : null
    if (city) info.cityName = city.name
    let rest = city ? segments.slice(1) : segments

    // городской срез марки: /cars/<город>/<марка>[/used|new]
    if (city && rest.length === 1) {
        const cityBrandName = ctx.brands.get(catalogSlug(rest[0]))
        if (cityBrandName) {
            const cityBrandFilters = queryFilters(url, new Set(['brand', 'city']))
            cityBrandFilters.brand = cityBrandName
            cityBrandFilters.city = city.name
            if (autoType) cityBrandFilters.autoType = autoType
            info.brandName = cityBrandName
            return {normalized, filters: cityBrandFilters, ...info}
        }
    }

    let body = null
    if (rest.length) {
        body = ctx.bodies.get(rest[0]) || null
        if (body) {
            info.bodyTitle = body.title
            rest = rest.slice(1)
        }
    }

    let gearbox = null
    let price = null
    if (rest.length) {
        gearbox = GEARBOX_BY_SLUG.get(rest[0]) || null
        if (gearbox) {
            info.gearboxTitle = gearbox.title
            rest = rest.slice(1)
        } else {
            price = PRICE_BY_SLUG.get(rest[0]) || null
            if (price) {
                info.priceLabel = price.label
                rest = rest.slice(1)
            }
        }
    }
    if (rest.length) return null

    // обычный каталог без пути: все фильтры в query
    if (!city && !body) {
        if (segments.length) return null
        const plainFilters = queryFilters(url, new Set())
        if (autoType) plainFilters.autoType = autoType
        if (plainFilters.brand) {
            const brandName = ctx.brands.get(catalogSlug(plainFilters.brand))
            if (brandName) {
                info.brandName = brandName
                plainFilters.brand = brandName
            }
        }
        if (plainFilters.city) {
            const cityName = resolveQueryCity(ctx, plainFilters.city)
            if (cityName) {
                info.cityName = cityName
                plainFilters.city = cityName
            }
        }
        return {normalized, filters: plainFilters, ...info}
    }

    filters = queryFilters(url, LANDING_FILTER_KEYS)
    if (autoType) filters.autoType = autoType
    if (city) filters.city = city.name
    if (body) filters.bodyType = body.title
    if (gearbox) filters.gearboxType = gearbox.title
    if (price && price.from) filters.priceFrom = price.from
    if (price && price.to) filters.priceTo = price.to

    return {normalized, filters, ...info}
}

function describeResolved(resolved) {
    const details = []
    const push = (text) => {
        if (text && !details.includes(text)) details.push(text)
    }
    const filters = resolved.filters || {}
    // город и кузов могут прийти не только путём, но и фильтром из query
    const cityName = resolved.cityName || (filters.city && filters.city !== 'Все' ? filters.city : '')
    const bodyTitle = resolved.bodyTitle || filters.bodyType || ''

    let title = 'Все автомобили'
    if (resolved.brandName) {
        title = resolved.brandName + (resolved.modelDisplay ? ' ' + resolved.modelDisplay : '')
        if (cityName) push('город ' + cityName)
    } else if (cityName) {
        title = 'Автомобили в городе ' + cityName
    } else if (bodyTitle) {
        title = bodyTitle + ' с пробегом'
    }

    if (bodyTitle && (resolved.brandName || cityName)) push('кузов ' + bodyTitle.toLowerCase())
    if (resolved.gearboxTitle) push(GEARBOX_TITLES[resolved.gearboxTitle] || resolved.gearboxTitle.toLowerCase())
    if (filters.gearboxType) push(GEARBOX_TITLES[filters.gearboxType] || filters.gearboxType.toLowerCase())
    if (filters.engineType) push(ENGINE_TITLES[filters.engineType] || filters.engineType.toLowerCase())
    if (filters.driveType) push(filters.driveType.toLowerCase() + ' привод')
    if (filters.wheelType) push(filters.wheelType.toLowerCase() + ' руль')
    if (filters.color) push('цвет ' + filters.color.toLowerCase())
    if (resolved.priceLabel) push(resolved.priceLabel)

    if (filters.yearReleasedFrom && filters.yearReleasedTo) push(`год выпуска ${filters.yearReleasedFrom}–${filters.yearReleasedTo}`)
    else if (filters.yearReleasedFrom) push('год выпуска от ' + filters.yearReleasedFrom)
    else if (filters.yearReleasedTo) push('год выпуска до ' + filters.yearReleasedTo)

    if (filters.milleageFrom && filters.milleageTo) push(`пробег ${money.format(filters.milleageFrom)}–${money.format(filters.milleageTo)} км`)
    else if (filters.milleageFrom) push('пробег от ' + money.format(filters.milleageFrom) + ' км')
    else if (filters.milleageTo) push('пробег до ' + money.format(filters.milleageTo) + ' км')

    if (!resolved.priceLabel) {
        if (filters.priceFrom && filters.priceTo) push(`цена ${formatPrice(filters.priceFrom)}–${formatPrice(filters.priceTo)}`)
        else if (filters.priceFrom) push('цена от ' + formatPrice(filters.priceFrom))
        else if (filters.priceTo) push('цена до ' + formatPrice(filters.priceTo))
    }

    if (filters.autoType === 'new') push('новые автомобили')
    else if (filters.autoType === 'used') push('с пробегом')

    const text = title + (details.length ? ' — ' + details.join(', ') : '')
    return {title, details, text}
}

// текст для писем: «Kia Rio — город Казань, автоматическая коробка»
export async function describeFilter(filterUrl, context) {
    const resolved = await resolveFilter(filterUrl, context)
    return resolved ? describeResolved(resolved) : null
}

function parseSentIds(value) {
    try {
        const parsed = JSON.parse(value || '[]')
        return new Set(Array.isArray(parsed) ? parsed.map(String) : [])
    } catch {
        return new Set()
    }
}

function carHref(car) {
    const segment = carVin(car.vin) || String(car.linkId || '').trim()
        || carFriendly(car.yearReleased, car.city, car.price, car.milleage)
    return SITE_ORIGIN + carPath(car.brand, car.model, segment)
}

function carTextLine(car, index) {
    const meta = [formatPrice(car.price), formatMileage(car.milleage), car.city].filter(Boolean).join(' · ')
    return `${index + 1}. ${car.brand} ${car.model}, ${car.yearReleased}${meta ? ' — ' + meta : ''}\n   ${carHref(car)}`
}

function carHtmlLine(car) {
    const meta = [formatPrice(car.price), formatMileage(car.milleage), car.city].filter(Boolean).join(' · ')
    return '<li><a href="' + escapeHtml(carHref(car)) + '">'
        + escapeHtml(`${car.brand} ${car.model}, ${car.yearReleased}`) + '</a>'
        + (meta ? ' — ' + escapeHtml(meta) : '') + '</li>'
}

function emailLayout(lines, htmlBody) {
    const text = [
        'Здравствуйте!',
        '',
        ...lines,
        '',
        '—',
        'Автосеть.РФ',
    ].join('\n')
    const html = [
        '<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">',
        '<p>Здравствуйте!</p>',
        htmlBody.join(''),
        '<p style="color:#6b7785;font-size:13px">Автосеть.РФ</p>',
        '</div>',
    ].join('\n')
    return {text, html}
}

async function sendConfirmation(row, resolved) {
    const description = describeResolved(resolved)
    const href = filterLink(row.filter)
    const unsubscribe = unsubscribeLink(row.token)

    const {text, html} = emailLayout([
        'Вы оформили подписку на подборку автомобилей на сайте Автосеть.РФ.',
        '',
        'Ваш фильтр: ' + description.text,
        'Ссылка на подборку: ' + href,
        '',
        'Мы пришлём письмо, когда в этой подборке появятся новые автомобили.',
        'Обычно — не чаще одного письма в день.',
        '',
        'Отписаться от подписки: ' + unsubscribe,
    ], [
        '<p>Вы оформили подписку на подборку автомобилей на сайте Автосеть.РФ.</p>',
        '<p><b>Ваш фильтр:</b> ' + escapeHtml(description.text) + '<br>',
        '<a href="' + escapeHtml(href) + '">Открыть подборку</a></p>',
        '<p>Мы пришлём письмо, когда в этой подборке появятся новые автомобили. Обычно — не чаще одного письма в день.</p>',
        '<p><a href="' + escapeHtml(unsubscribe) + '">Отписаться от подписки</a></p>',
    ])

    
    let result = await transporterYandex.sendMail({
        from: EMAIL_FROM,
        to: row.email,
        subject: 'Подписка на подборку автомобилей — Автосеть.РФ',
        text,
        html,
    })
    
    console.log('result = ',result)
}

async function collectDigest(row, context) {
    const resolved = await resolveFilter(row.filter, context)
    if (!resolved) return {status: 'skipped', reason: 'filter'}

    const list = await GetListService.getList({...resolved.filters, limit: DIGEST_SCAN_LIMIT, offset: 0})
    if (!list.totalCount || !list.items.length) return {status: 'skipped', reason: 'empty'}

    const ids = list.items.map((item) => String(item.id))
    const sent = parseSentIds(row.sent_ids)
    // повторно не пишем про те же машины: письмо только когда появились новые
    if (sent.size && !ids.some((id) => !sent.has(id))) return {status: 'skipped', reason: 'no-new'}

    const cars = [...list.items]
        .sort((a, b) => Number(b.id) - Number(a.id))
        .slice(0, DIGEST_MAX_CARS)

    return {status: 'ready', resolved, description: describeResolved(resolved), cars, ids, totalCount: list.totalCount}
}

async function sendDigestMail(row, data) {
    const href = filterLink(row.filter)
    const unsubscribe = unsubscribeLink(row.token)
    const restCount = data.totalCount - data.cars.length

    const {text, html} = emailLayout([
        'По вашей подборке появились новые автомобили.',
        'Ваш фильтр: ' + data.description.text,
        'Ссылка на подборку: ' + href,
        '',
        ...data.cars.map(carTextLine),
        ...(restCount > 0 ? ['', `И ещё ${money.format(restCount)} — по ссылке на подборку.`] : []),
        '',
        'Отписаться от подписки: ' + unsubscribe,
    ], [
        '<p>По вашей подборке появились новые автомобили.</p>',
        '<p><b>Ваш фильтр:</b> ' + escapeHtml(data.description.text) + '<br>',
        '<a href="' + escapeHtml(href) + '">Открыть подборку</a></p>',
        '<ol>' + data.cars.map(carHtmlLine).join('') + '</ol>',
        ...(restCount > 0
            ? ['<p>И ещё ' + escapeHtml(money.format(restCount)) + ' — <a href="' + escapeHtml(href) + '">по ссылке на подборку</a>.</p>']
            : []),
        '<p><a href="' + escapeHtml(unsubscribe) + '">Отписаться от подписки</a></p>',
    ])

    await transporterYandex.sendMail({
        from: EMAIL_FROM,
        to: row.email,
        subject: 'Новые автомобили по вашему фильтру — Автосеть.РФ',
        text,
        html,
    })
}

export async function sendDigestFor(row, context) {
    const data = await collectDigest(row, context)
    if (data.status !== 'ready') return data

    await sendDigestMail(row, data)

    // запоминаем, что уже отправили, чтобы следующее письмо было только про новинки
    const merged = [...new Set([...parseSentIds(row.sent_ids), ...data.ids])].slice(-SENT_IDS_LIMIT)
    await row.update({last_sent_at: new Date(), sent_ids: JSON.stringify(merged)})

    return {status: 'sent', cars: data.cars.length, totalCount: data.totalCount}
}

async function previewDigest(row, context) {
    const data = await collectDigest(row, context)
    if (data.status !== 'ready') return data
    return {
        status: 'would-send',
        description: data.description.text,
        cars: data.cars.length,
        totalCount: data.totalCount,
    }
}

/**
 * Проходит по активным подпискам и шлёт письма, где появились новые машины.
 * dryRun — только показать, что было бы отправлено.
 */
export async function runSubscriptionsDigest({dryRun = false, limit = 0, onResult = null} = {}) {
    await dbReady
    const context = await buildFilterContext()
    const rows = await subscription.findAll({
        where: {active: true},
        order: [['id', 'ASC']],
        ...(limit > 0 ? {limit} : {}),
    })

    const results = []
    for (const row of rows) {
        let result
        try {
            result = dryRun ? await previewDigest(row, context) : await sendDigestFor(row, context)
        } catch (error) {
            result = {status: 'error', reason: error.message}
        }
        const entry = {id: row.id, email: row.email, filter: row.filter, ...result}
        results.push(entry)
        if (typeof onResult === 'function') onResult(entry)
    }
    return results
}

/**
 * Оформление подписки: проверяем почту и фильтр, пишем в базу и шлём письмо-подтверждение.
 * Если письмо не ушло, подписка не остаётся сохранённой.
 */
export async function createSubscription(payload = {}) {
    const consent = payload.consent === true
        || payload.consent === 'true'
        || payload.consent === 'on'
        || payload.consent === '1'
    if (!consent) return {error: 'Подтвердите согласие на обработку персональных данных'}

    const email = normalizeEmail(payload.email)
    if (!email) return {error: 'Укажите корректный e-mail'}

    const filter = normalizeFilterUrl(payload.filter)
    if (!filter) return {error: 'Некорректная ссылка на фильтр'}

    await dbReady
    const resolved = await resolveFilter(filter)
    if (!resolved) return {error: 'Не удалось разобрать фильтр. Откройте подборку в каталоге и попробуйте снова.'}

    let row = await subscription.findOne({where: {email, filter}})
    let needsEmail = false
    let created = false

    if (!row) {
        try {
            row = await subscription.create({email, filter, token: newToken(), active: true})
            created = true
            needsEmail = true
        } catch (error) {
            // параллельный повтор того же запроса упёрся в уникальный индекс
            row = await subscription.findOne({where: {email, filter}})
            if (!row) throw error
        }
    } else if (!row.active) {
        // повторная подписка: новый токен, старые отправленные id больше не актуальны
        row.active = true
        row.token = newToken()
        row.sent_ids = null
        row.last_sent_at = null
        await row.save()
        needsEmail = true
    }

    if (needsEmail) {
        try {
            await sendConfirmation(row, resolved)
        } catch (error) {
            console.error('Subscription: письмо-подтверждение не отправлено:', error.message)
            if (created) {
                await row.destroy().catch(() => {})
            } else {
                await row.update({active: false}).catch(() => {})
            }
            return {error: 'Не удалось отправить письмо. Попробуйте позже.'}
        }
    }

    return {
        message: needsEmail
            ? 'Подписка оформлена — письмо-подтверждение отправлено'
            : 'Вы уже подписаны на эту подборку',
        alreadySubscribed: !needsEmail,
    }
}

export async function findSubscriptionByToken(token) {
    const value = String(token ?? '').trim()
    if (!value || value.length > 200) return null
    await dbReady
    return subscription.findOne({where: {token: value}})
}

// отписка переключает активность в false; повторный клик ничего не ломает
export async function unsubscribeByToken(token) {
    const row = await findSubscriptionByToken(token)
    if (!row) return null
    if (row.active) await row.update({active: false})
    return row
}
