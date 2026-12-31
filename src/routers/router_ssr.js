import Router from 'express'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {Op} from 'sequelize'
import A_car from "../API/A_car.js";
import {dealers, news, documents, review, sequelize} from '../clientBaza/db.js'
import * as promoDAO from '../clientBaza/promo/promoDAO.js'
import {DOCUMENT_LINK_PREFIX, formatFromName} from '../clientBaza/documents/documentFiles.js'
import {formatFileSize} from '../shared/fileSize.js'
import {NON_PASSENGER_BODY_TYPES} from '../shared/bodyTypes.js'
import {FolderForSitemap, FolderNewsPhotos, manifest_links, refreshManifest} from '../constants.js';
import {
    catalogSlug,
    carFriendly,
    carCanonicalSegment,
    carPath,
    carVin,
    buildModelClusters,
    buildCityMap,
    clusterCityCounts
} from '../shared/catalogUrls.js';
import {
    bodyInfo,
    cityInfo,
    landingPath,
    priceBucketByFilter,
    GEARBOXES,
    GEARBOX_BY_SLUG,
    PRICE_BUCKETS,
    PRICE_BY_SLUG
} from '../shared/filterLandings.js';
import {
    MODEL_INITIAL_MIN_CARS,
    LANDING_INITIAL_MIN_CARS,
    cityModelPageKey,
    cityBrandPageKey,
    autoTypePageKey,
    isCatalogPageVisible,
    reloadCatalogVisibility
} from '../shared/catalogVisibility.js';
import GetListService from "../API/GetListService.js";
import {getCitiesCacheStats, resetCitiesCache} from "./router_buyout.js";
import {sendGone} from '../shared/gonePage.js'
import {compressVariants, sendCacheable, weakEtag} from '../shared/httpCache.js'
import {getCityBrandContent, getCityBrandPromo} from '../shared/cityBrandContent.js'
import {resetBrandRedirectCache} from '../xml_import/Controllers.js'
import {clearPromoPageCache, onPromoCacheClear} from '../clientBaza/promo/generationPagesForPromo.js'
// import {seoRedirects} from "./htaccess_middleware.js"

const router = new Router()

const MAP_WIDGET_URL = 'https://makemap.2gis.ru/widget'
const DEALER_ZOOM = 16
const CITY_OVERVIEW_ZOOM = 12
const DEALER_MARKER_COLOR = '#E22427'

const SITE_ORIGIN = 'https://xn--80aej9aped4f.xn--p1ai'
const CARS_PER_PAGE = 14
const CARS_PER_SECTION = Math.floor(CARS_PER_PAGE / 2)
const NEWS_PAGE_SIZE = 15

// в режиме «Все» витрина делится на два раздела: 7 новых и 7 с пробегом.
// для одного среза типа отдаём обычную общую страницу из 14 авто
async function loadCarsPageList(filters, {brand, models, pageNumber, autoType}) {
    const base = {...filters}
    delete base.autoType
    const common = {
        ...base,
        ...(models ? {models} : {}),
        ...(brand ? {brand} : {})
    }
    if (autoType === 'new' || autoType === 'used') {
        const carList = await GetListService.getList({
            ...common,
            autoType,
            offset: pageNumber * CARS_PER_PAGE,
            limit: CARS_PER_PAGE
        })
        return {
            carList,
            split: null,
            pageTotal: Math.ceil((carList.totalCount || 0) / CARS_PER_PAGE)
        }
    }
    const offset = pageNumber * CARS_PER_SECTION
    const [newList, usedList] = await Promise.all([
        GetListService.getList({...common, autoType: 'new', offset, limit: CARS_PER_SECTION}),
        GetListService.getList({...common, autoType: 'used', offset, limit: CARS_PER_SECTION})
    ])
    const newItems = newList.items || []
    const usedItems = usedList.items || []
    const newTotal = newList.totalCount || 0
    const usedTotal = usedList.totalCount || 0
    const carList = {
        items: [...newItems, ...usedItems],
        totalCount: newTotal + usedTotal
    }
    return {
        carList,
        split: {
            newView: buildCarsView(newItems),
            usedView: buildCarsView(usedItems),
            newCount: newItems.length,
            usedCount: usedItems.length
        },
        pageTotal: Math.max(
            Math.ceil(newTotal / CARS_PER_SECTION),
            Math.ceil(usedTotal / CARS_PER_SECTION)
        )
    }
}

function buildCarsSSRJson(carList, split, pageTotal) {
    const payload = {
        items: carList.items,
        totalCount: carList.totalCount,
        pageTotal
    }
    if (split) payload.split = {newCount: split.newCount, usedCount: split.usedCount}
    return JSON.stringify(payload).replaceAll('<', '\\u003c')
}

// Собираем CSS из самого entry и всех чанков, которые он импортирует:
// часть стилей Vite кладёт в чанки (например contacts), и в manifest.css entry их нет
function collectCss(manifest, entryKey) {
    const css = []
    const seen = new Set()
    const walk = (key) => {
        if (!key || seen.has(key)) return
        seen.add(key)
        const entry = manifest[key]
        if (!entry) return
        if (entry.imports) entry.imports.forEach(walk)
        if (entry.css) entry.css.forEach(file => {
            if (!css.includes(file)) css.push(file)
        })
    }
    walk(entryKey)
    return css
}

// канонический slug для адреса каталога: «ВАЗ (LADA)» → vaz-lada, «Mercedes-Benz» → mercedes-benz
function brandSlug(name) {
    return catalogSlug(name)
}

// иконки марок — те же файлы, что в списке на главной: имя файла обычно совпадает
// со slug, у пары марок оно своё
const BRAND_ICON_ALIASES = {
    'vaz-lada': 'lada.png',
    'cheryexeed': 'exeed.png',
}
const BRAND_ICONS_DIR = path.join(FolderForSitemap, 'st', 'icons')

function brandIcon(slug) {
    const file = BRAND_ICON_ALIASES[slug] || `${slug}.png`
    return fs.existsSync(path.join(BRAND_ICONS_DIR, file))
        ? `/st/icons/${file}`
        : '/st/icons/compare_cars.svg'
}

// slug модели может указывать на вариант кластера: «rio-x-line» → кластер «rio»
function findCluster(index, value) {
    if (!index) return null
    const slug = catalogSlug(value)
    if (!slug) return null
    return index.clusters.get(slug) || index.clusters.get(index.members.get(slug)) || null
}

// «в Казани», а не «в Казань»: города в базе стоят в именительном падеже
const CITY_PREPOSITIONAL = {
    'Казань': 'Казани',
    'Уфа': 'Уфе',
    'Набережные Челны': 'Набережных Челнах',
    'Нижнекамск': 'Нижнекамске',
    'Альметьевск': 'Альметьевске',
    'Самара': 'Самаре',
    'Екатеринбург': 'Екатеринбурге',
    'Тула': 'Туле',
    'Ижевск': 'Ижевске',
    'Пермь': 'Перми',
    'Челябинск': 'Челябинске',
    'Ульяновск': 'Ульяновске',
    'Стерлитамак': 'Стерлитамаке',
    'Оренбург': 'Оренбурге',
    'Киров': 'Кирове',
    'Москва': 'Москве',
    'Санкт-Петербург': 'Санкт-Петербурге',
    'Тверь': 'Твери',
}

function cityIn(name) {
    const city = String(name || '').trim()
    if (!city) return ''
    return 'в ' + (CITY_PREPOSITIONAL[city] || 'городе ' + city)
}

// 301 на канонический адрес каталога; brand уходит из query в путь.
// dropKeys — параметры, которые уже выражены самим путём (модель, город)
function redirectCars(res, req, path, dropKeys = ['brand']) {
    const drop = new Set(dropKeys)
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(req.query)) {
        if (drop.has(key) || value === undefined || value === '') continue
        params.set(key, Array.isArray(value) ? value.join(',') : value)
    }
    const query = params.toString()
    return res.redirect(301, path + (query ? `?${query}` : ''))
}

// ссылка на срез «новые/с пробегом» ведёт на конечный 200-URL:
// тип остаётся в пути, только если срез не пустой, отличается от родителя и видим
function autoTypeHref(basePath, autoType, stats) {
    if (!basePath || (autoType !== 'new' && autoType !== 'used') || !stats) return basePath
    const count = Number(stats[autoType === 'new' ? 'newCount' : 'usedCount']) || 0
    const total = Number(stats.count ?? stats.totalCount) || 0
    if (count <= 0) return basePath
    if (total > 0 && count >= total) return basePath
    if (!isCatalogPageVisible(autoTypePageKey(basePath, autoType), count, LANDING_INITIAL_MIN_CARS)) return basePath
    return `${basePath}/${autoType}`
}

// номер страницы списков живёт в пути (/news/page/2/), старые query-адреса
// и трекинг-параметры одним 301 уводятся на канонический путь
function resolveListPage(req, pageHref, totalPages = 0) {
    const pathPage = req.params.page !== undefined ? parseInt(req.params.page, 10) || 0 : 0
    const queryPage = parseInt(req.query.PAGEN_2, 10) || 0
    const requestedPage = Math.max(1, pathPage || queryPage || 1)
    const page = totalPages > 0 ? Math.min(requestedPage, totalPages) : requestedPage
    const hasQuery = Object.keys(req.query).length > 0
    const canonicalPath = pageHref(page)
    if (req.path !== canonicalPath || hasQuery) {
        return {redirect: canonicalPath, requestedPage: page}
    }
    return {requestedPage: page}
}

function decodePath(path) {
    try {
        return decodeURIComponent(path)
    } catch {
        return path
    }
}

/* ---------------- фильтровые посадочные: город × кузов × цена, город × КПП ---------------- */

let landingContext = null
let landingContextAt = 0
// посадочные зависят только от БД: сбрасываются resetSsrCaches после публикации,
// 5 часов — запасной TTL
const LANDING_CACHE_TTL = 5 * 60 * 60 * 1000
// модели и города бренда для обратного порядка /cars/<city>/<brand>/<model>
let brandModelDataCache = new Map()

// словарь известных городов, кузовов и брендов: по нему разбираем ЧПУ и строим ссылки
async function getLandingContext() {
    if (landingContext && Date.now() - landingContextAt < LANDING_CACHE_TTL) return landingContext
    const [cityRows, bodyRows, brandRows] = await Promise.all([
        A_car.getCityCounts(),
        A_car.getBodyTypes(),
        A_car.getCarCount()
    ])
    const cities = new Map()
    for (const row of cityRows) {
        const name = String(row.city || '').trim()
        if (!name || name === 'Россия' || name === 'Все') continue
        const slug = catalogSlug(name)
        if (slug) cities.set(slug, {
            slug,
            name,
            count: Number(row.count) || 0,
            newCount: Number(row.newCount) || 0,
            usedCount: Number(row.usedCount) || 0
        })
    }
    const bodies = new Map()
    for (const row of bodyRows) {
        const info = bodyInfo(row.title)
        if (info.slug && info.title) bodies.set(info.slug, info)
    }
    const brandSlugs = new Set()
    const brandNames = new Map()
    const brandStats = new Map()
    for (const row of brandRows) {
        const slug = brandSlug(row.name)
        if (!slug) continue
        brandSlugs.add(slug)
        if (row.name) brandNames.set(slug, row.name)
        brandStats.set(slug, {
            count: Number(row.count) || 0,
            newCount: Number(row.newCount) || 0,
            usedCount: Number(row.usedCount) || 0
        })
    }
    landingContext = {cities, bodies, brandSlugs, brandNames, brandStats}
    landingContextAt = Date.now()
    return landingContext
}

const PRICE_COUNTERS = {'do-1-mln': 'do1', 'do-2-mln': 'do2', 'do-3-mln': 'do3', 'ot-3-mln': 'ot3'}
const emptyPriceCounts = () => ({do1: 0, do2: 0, do3: 0, ot3: 0})

let landingLinkData = null
let landingLinkDataAt = 0

// агрегаты для перелинковки: город × кузов × цена и город × КПП
async function getLandingLinkData() {
    if (landingLinkData && Date.now() - landingLinkDataAt < LANDING_CACHE_TTL) return landingLinkData
    const [rows, gearRows] = await Promise.all([
        A_car.getLandingCounts(),
        A_car.getLandingGearboxCounts()
    ])
    const byCity = new Map()
    const byBody = new Map()
    const cityGear = new Map()

    for (const row of rows) {
        const cityName = String(row.city || '').trim()
        const bodyRaw = String(row.body || '').trim()
        if (!cityName || !bodyRaw) continue
        const body = bodyInfo(bodyRaw)
        const count = Number(row.count) || 0
        const prices = {
            do1: Number(row.do1) || 0,
            do2: Number(row.do2) || 0,
            do3: Number(row.do3) || 0,
            ot3: Number(row.ot3) || 0
        }

        let cityData = byCity.get(cityName)
        if (!cityData) {
            cityData = {name: cityName, bodies: new Map(), prices: emptyPriceCounts()}
            byCity.set(cityName, cityData)
        }
        cityData.bodies.set(bodyRaw, {body, count, prices})
        for (const key of Object.keys(cityData.prices)) cityData.prices[key] += prices[key]

        let bodyData = byBody.get(bodyRaw)
        if (!bodyData) {
            bodyData = {body, count: 0, cities: new Map(), prices: emptyPriceCounts()}
            byBody.set(bodyRaw, bodyData)
        }
        bodyData.count += count
        bodyData.cities.set(cityName, (bodyData.cities.get(cityName) || 0) + count)
        for (const key of Object.keys(bodyData.prices)) bodyData.prices[key] += prices[key]
    }

    for (const row of gearRows) {
        const cityName = String(row.city || '').trim()
        const gear = GEARBOXES.find(item => item.title === String(row.gearbox || '').trim())
        if (!cityName || !gear) continue
        let counts = cityGear.get(cityName)
        if (!counts) {
            counts = new Map()
            cityGear.set(cityName, counts)
        }
        counts.set(gear.slug, (counts.get(gear.slug) || 0) + (Number(row.count) || 0))
    }

    landingLinkData = {byCity, byBody, cityGear}
    landingLinkDataAt = Date.now()
    return landingLinkData
}

// блоки перелинковки посадочной: только комбинации, прошедшие порог
function buildLandingLinkBlocks(landing, data) {
    const blocks = []
    const push = (title, links) => {
        const filtered = links.filter(link => isCatalogPageVisible(link.visibilityKey || link.href, link.count, LANDING_INITIAL_MIN_CARS))
        if (!filtered.length) return
        blocks.push({title, links: filtered.sort((a, b) => b.count - a.count).slice(0, 16)})
    }
    // база без ценовой корзины: ссылки на цены получаются добавлением slug
    const priceLinks = (counts, base, excludeSlug) => PRICE_BUCKETS
        .filter(bucket => bucket.slug !== excludeSlug)
        .map(bucket => ({
            href: base + '/' + bucket.slug,
            label: bucket.short.charAt(0).toUpperCase() + bucket.short.slice(1),
            count: counts[PRICE_COUNTERS[bucket.slug]] || 0
        }))
    const cityTotal = (city) => [...city.bodies.values()].reduce((sum, item) => sum + item.count, 0)

    const cityName = landing.city ? landing.city.name : ''
    const citySlug = landing.city ? landing.city.slug : ''
    const cityBase = citySlug ? '/cars/' + citySlug : ''
    const bodyRaw = landing.body ? landing.body.title : ''
    const bodySlug = landing.body ? landing.body.slug : ''
    const bodyBase = bodySlug ? (cityBase || '/cars') + '/' + bodySlug : ''
    const priceSlug = landing.price ? landing.price.slug : ''
    const priceCounter = landing.price ? PRICE_COUNTERS[landing.price.slug] : ''
    const cityData = cityName ? data.byCity.get(cityName) : null
    const bodyData = bodyRaw ? data.byBody.get(bodyRaw) : null

    if (cityData) {
        const scopedBody = landing.body ? cityData.bodies.get(bodyRaw) : null

        if (landing.gearbox) {
            const gearCounts = data.cityGear.get(cityName) || new Map()
            push('Другая коробка передач', GEARBOXES
                .filter(gear => gear.slug !== landing.gearbox.slug)
                .map(gear => ({
                    href: cityBase + '/' + gear.slug,
                    label: gear.crumb,
                    count: gearCounts.get(gear.slug) || 0
                })))
            push(`Кузова ${cityIn(cityName)}`, [...cityData.bodies.values()]
                .map(item => ({
                    href: cityBase + '/' + item.body.slug,
                    label: item.body.plural,
                    count: item.count
                })))
            return blocks
        }

        if (landing.body && landing.price) {
            push('Другие цены', priceLinks(scopedBody.prices, bodyBase, priceSlug))
            push('Другие кузова по этой цене', [...cityData.bodies.values()]
                .filter(item => item.body.slug !== bodySlug)
                .map(item => ({
                    href: cityBase + '/' + item.body.slug + '/' + priceSlug,
                    label: item.body.plural,
                    count: item.prices[priceCounter] || 0
                })))
            push('Этот кузов в других городах', [...data.byCity.entries()]
                .filter(([name]) => name !== cityName)
                .map(([name, city]) => {
                    const scoped = city.bodies.get(bodyRaw)
                    return {
                        href: '/cars/' + catalogSlug(name) + '/' + bodySlug + '/' + priceSlug,
                        label: name,
                        count: (scoped && scoped.prices[priceCounter]) || 0
                    }
                }))
            return blocks
        }

        if (landing.body) {
            push('Выбрать цену', priceLinks(scopedBody.prices, bodyBase))
            push(`${landing.body.plural} в других городах`, [...bodyData.cities.entries()]
                .filter(([name]) => name !== cityName)
                .map(([name, count]) => ({
                    href: '/cars/' + catalogSlug(name) + '/' + bodySlug,
                    label: name,
                    count
                })))
            return blocks
        }

        // город без кузова: возможен как /cars/<city>, так и /cars/<city>/<price>
        const gearCounts = data.cityGear.get(cityName) || new Map()
        push(`Кузова ${cityIn(cityName)}`, [...cityData.bodies.values()]
            .map(item => ({
                href: cityBase + '/' + item.body.slug + (priceSlug ? '/' + priceSlug : ''),
                label: item.body.plural,
                count: priceSlug ? item.prices[priceCounter] || 0 : item.count
            })))
        push('Коробка передач', GEARBOXES
            .map(gear => ({
                href: cityBase + '/' + gear.slug,
                label: gear.crumb,
                count: gearCounts.get(gear.slug) || 0
            })))
        push('Выбрать цену', priceLinks(cityData.prices, cityBase, priceSlug))
        if (!priceSlug) {
            push('Другие города', [...data.byCity.entries()]
                .filter(([name]) => name !== cityName)
                .map(([name, city]) => {
                    const slug = catalogSlug(name)
                    // канон города — /<city>; видимость по-прежнему проверяем по ключу каталога /cars/<city>
                    return {href: '/' + slug, visibilityKey: '/cars/' + slug, label: name, count: cityTotal(city)}
                }))
        }
        return blocks
    }

    if (bodyData) {
        const priceSuffix = priceSlug ? '/' + priceSlug : ''
        push(landing.price ? 'Другие цены' : 'Выбрать цену',
            priceLinks(bodyData.prices, bodyBase, landing.price ? priceSlug : ''))
        push(`${bodyData.body.plural} в городах${landing.price ? ' по этой цене' : ''}`,
            [...data.byCity.entries()]
                .map(([name, city]) => {
                    const scoped = city.bodies.get(bodyRaw)
                    return {
                        href: '/cars/' + catalogSlug(name) + '/' + bodySlug + priceSuffix,
                        label: name,
                        count: landing.price ? (scoped && scoped.prices[priceCounter]) || 0 : (scoped && scoped.count) || 0
                    }
                }))
    }

    return blocks
}

// страница посадочной, которой не хватило порога, отдаёт вес родителю.
// городской срез не ведём на /cars/<city>: его canonical указывает на /<city>,
// поэтому скрытая городская посадочная отдаёт вес варианту без города.
function landingParentPath(landing) {
    if (landing.body) {
        if (landing.city || landing.price) return '/cars/' + landing.body.slug
        return '/cars'
    }
    if (landing.gearbox || landing.price) return '/cars'
    // город без уточнений: родитель — общий каталог, иначе получается 301-петля на себя
    return '/cars'
}

// разбор ЧПУ: /cars/<city>[/<body>][/<price>], /cars/<city>/<gearbox>, /cars/<body>[/<price>], страница — последним сегментом
async function parseLanding(req) {
    const ctx = await getLandingContext()
    const tokens = ['a', 'b', 'c', 'd']
        .map(key => req.params[key])
        .filter(value => typeof value === 'string' && value)
    if (!tokens.length) return null
    if (/^\d+$/.test(tokens[0])) return null

    let page = 0
    let hadPage = false
    if (/^\d+$/.test(tokens[tokens.length - 1])) {
        page = Number(tokens.pop())
        hadPage = true
        if (!tokens.length) return null
    }
    // /0 — это первая страница: склеиваем её с чистым адресом самой посадочной, а не с её родителем
    const finish = (result) => hadPage && page === 0 ? {redirect: landingPath(result)} : result

    const [first, ...tail] = tokens
    if (ctx.brandSlugs.has(first)) return null

    const city = ctx.cities.get(first)
    if (city) {
        const parent = '/cars/' + city.slug
        if (!tail.length) return finish({city, page}, parent)
        if (tail.length === 1) {
            const body = ctx.bodies.get(tail[0])
            if (body) return finish({city, body, page}, parent)
            const gearbox = GEARBOX_BY_SLUG.get(tail[0])
            if (gearbox) return finish({city, gearbox, page}, parent)
            const price = PRICE_BY_SLUG.get(tail[0])
            if (price) return finish({city, price, page}, parent)
            return {notFound: true}
        }
        if (tail.length === 2) {
            const body = ctx.bodies.get(tail[0])
            const price = PRICE_BY_SLUG.get(tail[1])
            if (body && price) return finish({city, body, price, page}, parent)
            if (body) return {redirect: parent + '/' + body.slug}
            return {notFound: true}
        }
        return {notFound: true}
    }

    const body = ctx.bodies.get(first)
    if (body) {
        const parent = '/cars/' + body.slug
        if (!tail.length) return finish({body, page}, parent)
        if (tail.length === 1) {
            const price = PRICE_BY_SLUG.get(tail[0])
            if (price) return finish({body, price, page}, parent)
            return {redirect: parent}
        }
        return {redirect: parent}
    }

    return null
}

// обратный 301: фильтровый набор в query, совпавший с матрицей, уходит на чистый адрес
async function matchLandingQuery(query) {
    const allowed = new Set(['city', 'bodyType', 'gearboxType', 'priceFrom', 'priceTo'])
    const keys = Object.keys(query).filter(key => typeof query[key] === 'string' && query[key].trim())
    if (!keys.length || keys.some(key => !allowed.has(key))) return null
    const ctx = await getLandingContext()

    // в query город приходит латиницей (?city=kazan) или уже кириллицей — оба вида узнаём по слагу
    const cityQuery = String(query.city || '').trim()
    const city = cityQuery ? ctx.cities.get(catalogSlug(cityQuery)) : null
    if (cityQuery && !city) return null

    const bodyTitle = String(query.bodyType || '').trim()
    const body = bodyTitle ? [...ctx.bodies.values()].find(item => item.title === bodyTitle) : null
    if (bodyTitle && !body) return null

    const gearTitle = String(query.gearboxType || '').trim()
    const gearbox = gearTitle ? GEARBOXES.find(item => item.title === gearTitle) : null
    if (gearTitle && !gearbox) return null

    const price = query.priceFrom || query.priceTo
        ? priceBucketByFilter(query.priceFrom, query.priceTo)
        : null
    if ((query.priceFrom || query.priceTo) && !price) return null

    // в матрице нет посадочных без города и кузова, а КПП живёт только в паре с городом
    if (!city && !body) return null
    if (gearbox && (body || price)) return null

    const filters = {}
    if (city) filters.city = city.name
    if (body) filters.bodyType = body.title
    if (gearbox) filters.gearboxType = gearbox.title
    if (price && price.from) filters.priceFrom = price.from
    if (price && price.to) filters.priceTo = price.to

    const landingKey = landingPath({city, body, gearbox, price})
    const probe = await GetListService.getList({...filters, limit: 1, offset: 0})
    if (!isCatalogPageVisible(landingKey, probe.totalCount, LANDING_INITIAL_MIN_CARS)) return null
    return landingKey
}

// слеш на конце витрин и карточек убирают их обработчики: там известен канон,
// поэтому получается один 301 сразу на канонический адрес
function stripCarsTrailingSlash(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (!req.path.startsWith('/cars/') || !req.path.endsWith('/')) return next()

    const rest = req.path.replace(/\/+$/, '').split('/').slice(2)
    const isListing = rest.length <= 2
        || (rest.length === 3 && (/^\d+$/.test(rest[0]) || /^[a-z][a-z0-9-]*$/.test(rest[2])))
        || rest.length === 4
    const isCard = rest.length === 3 && !/^\d+$/.test(rest[0]) && !/^[a-z][a-z0-9-]*$/.test(rest[2])
    if (isListing || isCard) return next()

    const query = req.originalUrl.slice(req.path.length)
    return res.redirect(301, req.path.replace(/\/+$/, '') + query)
}

router.use(stripCarsTrailingSlash)

/** подготовка к работе с отдельными контактами **/
const escapeHtml = (value) => String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const stripTags = (value) => String(value ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()

// в адресах из CMS встречается <br> — разрешаем только его, остальное экранируем
const formatMultiline = (value) => escapeHtml(value).replace(/&lt;br\s*\/?&gt;/gi, '<br>')

const telHref = (tel) => `tel:${String(tel ?? '').replace(/[^\d+]/g, '')}`

function parseCoords(value) {
    if (!value) return null
    const [lat, lon] = String(value).split(',').map((part) => parseFloat(part.trim()))
    return Number.isFinite(lat) && Number.isFinite(lon) ? {lat, lon} : null
}

// попап метки: одинаковый для одиночной карты и карты всех точек города
function dealerPopupHtml(dealer) {
    return `
        <div style="font:14px/1.45 Gilroy,Arial,sans-serif;min-width:180px;background:white">
            <div style="font-weight:700;color:#111;margin-bottom:2px">${escapeHtml(dealer.city)}</div>
            <div style="color:#333">${formatMultiline(dealer.address)}</div>
            <div style="margin-top:4px"><a style="color:#E22427;text-decoration:none" href="${escapeHtml(telHref(dealer.tel))}">${escapeHtml(dealer.tel)}</a></div>
            <div style="color:#8a8a95;font-size:12px;margin-top:2px">${escapeHtml(dealer.days)}</div>
        </div>`
}

// виджет 2ГИС принимает data = base64url(zlib(JSON))
function buildDealerMapSrc(dealer) {
    const point = parseCoords(dealer.coords)
    if (!point) return ''

    const popup = dealerPopupHtml(dealer)

    const data = {
        orderedGeometries: [{
            type: 'Feature',
            properties: {
                description: Buffer.from(popup, 'utf8').toString('base64'),
                color: DEALER_MARKER_COLOR,
                zIndex: 1000000000,
            },
            geometry: {
                type: 'Point',
                coordinates: [point.lon, point.lat],
            },
            id: dealer.id,
        }],
        mapPosition: {...point, zoom: DEALER_ZOOM},
        scrollWheelZoom: false,
    }

    const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(data), 'utf8'))
    return `${MAP_WIDGET_URL}?data=${compressed.toString('base64url')}`
}

// запасная карта городской страницы: все точки города на одном виджете
function buildCityDealersMapSrc(dealers) {
    const points = dealers
        .map((dealer) => ({dealer, point: parseCoords(dealer.coords)}))
        .filter((item) => item.point)
    if (!points.length) return ''

    const geometries = points.map(({dealer, point}) => ({
        type: 'Feature',
        properties: {
            description: Buffer.from(dealerPopupHtml(dealer), 'utf8').toString('base64'),
            color: DEALER_MARKER_COLOR,
            zIndex: 1000000000,
        },
        geometry: {type: 'Point', coordinates: [point.lon, point.lat]},
        id: dealer.id,
    }))

    const lats = points.map(({point}) => point.lat)
    const lons = points.map(({point}) => point.lon)
    const center = {
        lat: (Math.max(...lats) + Math.min(...lats)) / 2,
        lon: (Math.max(...lons) + Math.min(...lons)) / 2,
    }

    const data = {
        orderedGeometries: geometries,
        mapPosition: {...center, zoom: CITY_OVERVIEW_ZOOM},
        scrollWheelZoom: false,
    }

    const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(data), 'utf8'))
    return `${MAP_WIDGET_URL}?data=${compressed.toString('base64url')}`
}

// чанки страницы контактов: в манифесте нет html-entry contacts, берём их по префиксу
function findChunk(prefix, ext) {
    for (const key of Object.keys(manifest_links)) {
        if (!key.startsWith(prefix)) continue
        const entry = manifest_links[key]
        if (entry && entry.file && entry.file.endsWith(ext)) return entry
    }
    return {}
}

// imports в манифесте — это ключи чанков (например «_main-abc.js»), а не имена файлов;
// шаблоны сами добавляют /assets/, поэтому отдаём путь внутри assets из записи манифеста
function manifestImports(manifest, manifestAll = manifest_links) {
    return (manifest && manifest.imports ? manifest.imports : []).map((key) => {
        const entry = manifestAll && manifestAll[key]
        const file = entry && entry.file ? entry.file : String(key)
        return file.replace(/^\/+/, '').replace(/^assets\//, '')
    })
}

// общий чанк стилей: новая сборка Vite отдаёт его отдельным CSS-энтри,
// старая — JS-чанком со списком подключённых css
function sharedStyle() {
    const js = findChunk('_style-', '.js')
    const css = findChunk('_style-', '.css')
    return {
        js: js.file || '',
        css: (js.css && js.css[0]) || css.file || '',
    }
}

function contactAssets() {
    const style = sharedStyle()
    const main = findChunk('_main-', '.js')
    const contacts = findChunk('_contacts-', '.js')
    return {
        styleJs: style.js,
        styleCss: style.css,
        mainJs: main.file || '',
        contactsJs: contacts.file || '',
        contactsCss: (contacts.css && contacts.css[0]) || '',
    }
}

// общий вид карточки дилера: страница контакта и городская главная показывают одно и то же
function buildDealerView(dealer, options = {}) {
    if (!dealer) return null
    const splitList = (value) => String(value || '').split(',').map((part) => part.trim()).filter(Boolean)
    return {
        dealer,
        addressText: stripTags(dealer.address),
        addressHtml: formatMultiline(dealer.address),
        tels: splitList(dealer.tel).map((value) => ({value, href: telHref(value)})),
        profiles: splitList(dealer.profile),
        brands: splitList(dealer.brands),
        email: String(dealer.email || '').trim(),
        photoUrl: dealer.url ? encodeURI(dealer.url) : '',
        mapSrc: options.map === false ? '' : buildDealerMapSrc(dealer),
    }
}

// schema.org AutoDealer для карточки на городской странице
function buildDealerSchemaData(view, withContext = true) {
    const dealer = view.dealer
    const point = parseCoords(dealer.coords)
    const phone = view.tels.length ? view.tels[0].href.replace(/^tel:/, '') : ''
    const photo = view.photoUrl
        ? (/^https?:\/\//.test(view.photoUrl) ? view.photoUrl : `${SITE_ORIGIN}${view.photoUrl}`)
        : `${SITE_ORIGIN}/st/auto.webp`

    return {
        ...(withContext ? {'@context': 'https://schema.org'} : {}),
        '@type': 'AutoDealer',
        name: `Автосеть.РФ — ${dealer.city}, ${view.addressText}`,
        url: `${SITE_ORIGIN}${dealer.link}`,
        image: photo,
        ...(phone ? {telephone: phone} : {}),
        ...(view.email ? {email: view.email} : {}),
        address: {
            '@type': 'PostalAddress',
            streetAddress: view.addressText,
            addressLocality: dealer.city,
            addressCountry: 'RU',
        },
        ...(point ? {geo: {'@type': 'GeoCoordinates', latitude: point.lat, longitude: point.lon}} : {}),
    }
}

function buildDealerSchema(view) {
    return JSON.stringify(buildDealerSchemaData(view)).replaceAll('<', '\\u003c')
}

const DEALER_ATTRIBUTES = ['id', 'city', 'url', 'coords', 'address', 'tel', 'days', 'profile', 'brands', 'email', 'link']

function normalizeCityName(value) {
    return String(value ?? '').trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+/g, ' ')
}

function addressTokens(value) {
    const text = String(value ?? '')
        .replace(/<br\s*\/?>/gi, ' ')
        .toLowerCase()
        .replace(/ё/g, 'е')
    return (text.match(/[a-zа-я0-9]+/g) || []).filter(token => token.length >= 2 || /\d/.test(token))
}

function editDistance(a, b) {
    const previous = Array.from({length: b.length + 1}, (_, index) => index)
    for (let i = 1; i <= a.length; i++) {
        let current = [i]
        for (let j = 1; j <= b.length; j++) {
            current[j] = Math.min(
                previous[j] + 1,
                current[j - 1] + 1,
                previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
            )
        }
        previous.splice(0, previous.length, ...current)
    }
    return previous[b.length]
}

function addressTokenMatches(a, b) {
    if (a === b) return true
    if (/\d/.test(a) || /\d/.test(b)) return false
    if (a.length < 5 || b.length < 5) return false
    return editDistance(a, b) <= 1
}

function dealerAddressScore(carTokens, dealerTokens) {
    let score = 0
    for (const token of new Set(carTokens)) {
        if (!dealerTokens.some(dealerToken => addressTokenMatches(token, dealerToken))) continue
        score += /\d/.test(token) ? 3 : token.length >= 5 ? 2 : 1
    }
    return score
}

// салон, где стоит машина: сначала совпадение города, затем ближайший адрес
async function findCarDealer(car) {
    const cityName = normalizeCityName(car?.city)
    if (!cityName) return null
    const rows = await dealers.findAll({attributes: DEALER_ATTRIBUTES, raw: true}).catch(() => [])
    const inCity = rows.filter(row => normalizeCityName(row.city) === cityName)
    if (!inCity.length) return null
    if (inCity.length === 1) return inCity[0]

    const carTokens = addressTokens(car.fullAddress)
    let best = null
    let bestScore = -1
    for (const row of inCity) {
        const score = dealerAddressScore(carTokens, addressTokens(row.address))
        if (score > bestScore) {
            best = row
            bestScore = score
        }
    }
    return best
}

/** КОНЕЦ подготовка к работе с отдельными контактами **/

/** Динамические страницы статей из таблицы news **/

const NEWS_LIST_DESCRIPTION = 'Статьи Автосеть.РФ о покупке подержанных автомобилей: проверка истории, кредит, трейд-ин, обслуживание и выбор авто с пробегом.'

// общие стили и скрипты для серверных страниц (статьи, отзывы)
export function pageAssets() {
    const style = sharedStyle()
    const main = findChunk('_main-', '.js')
    const pagination = findChunk('_pagination-', '.js')
    // до пересборки Vite стили статей могут лежать отдельным чанком,
    // после неё news.css включён в общий style.css
    const newsCss = findChunk('_news-', '.css')
    return {
        jsFiles: [style.js, main.file, pagination.file]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
        cssFiles: [style.css, newsCss.file]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
    }
}

// страница всех марок: общий стиль и шапка, без фильтровых скриптов
function brandsAssets() {
    const style = sharedStyle()
    const main = findChunk('_main-', '.js')
    return {
        jsFiles: [style.js, main.file]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
        cssFiles: [style.css]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
    }
}

// стили и скрипты листинга акций: promo.css собирается отдельным entry
function promoAssets() {
    const style = sharedStyle()
    const main = findChunk('_main-', '.js')
    const promo = findChunk('promo/', '.css')
    return {
        jsFiles: [style.js, main.file]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
        cssFiles: [style.css, promo.file]
            .filter(Boolean)
            .map((file) => file.replace(/^assets\//, '')),
    }
}

/** Листинг акций: ссылки на все активные акции, чтобы они не были сиротами **/

const PROMO_LIST_TITLE = 'Акции и спецпредложения - Автосеть.РФ'
const PROMO_LIST_DESCRIPTION = 'Специальные предложения и акции в автосалонах Автосеть.РФ: скидки на обслуживание, кредит, трейд-ин и автомобили с пробегом.'

const promoDescriptionLines = (promo) => String(promo.description ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)

async function promoList(req, res) {
    try {
        // канонический адрес — со слешем на конце
        if (!req.path.endsWith('/')) return res.redirect(301, '/promo/')

        // без кода акция не имеет канонического адреса — такую в sitemap тоже не берут
        const promos = (await promoDAO.getActivePromoBanners(false)).filter((promo) => promo.code)
        const [bigPromo, ...galleryPromos] = promos

        res.render('promo-list', {
            ...promoAssets(),
            bigPromo: bigPromo || null,
            bigDescription: bigPromo ? promoDescriptionLines(bigPromo).join('\n') : '',
            items: galleryPromos.map((promo, index) => ({
                ...promo,
                // первый баннер уже стоит крупным, раскладка остальных как в promo.js:
                // 4 вертикальных подряд, затем 2 горизонтальных
                orientation: index % 6 < 4 ? 'ver' : 'hor',
                lines: promoDescriptionLines(promo),
            })),
            canonical: `${SITE_ORIGIN}/promo/`,
            title: PROMO_LIST_TITLE,
            description: PROMO_LIST_DESCRIPTION,
            ogImage: `${SITE_ORIGIN}/st/auto.webp`,
            breadcrumbSchemaJson: buildBreadcrumbSchema([
                {name: 'Главная', url: `${SITE_ORIGIN}/`},
                {name: 'Акции и спецпредложения', url: `${SITE_ORIGIN}/promo/`},
            ]),
        })
    } catch (error) {
        console.error('Error rendering promo list:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

const formatNewsDate = (value) => {
    const [year, month, day] = String(value ?? '').split('-')
    return year && month && day ? `${day}.${month}.${year}` : String(value ?? '')
}

const newsImageSrc = (value) => {
    const src = String(value ?? '').trim()
    if (!src) return ''
    if (/^https?:\/\//i.test(src) || src.startsWith('/')) return src
    return `/st/photo/news/${src}`
}

// узким экранам хватает миниатюры 800px, оригинал остаётся для широких
const newsThumbSrc = (value) => {
    const src = newsImageSrc(value)
    const match = src.match(/^\/st\/photo\/news\/([^/?#]+)\.webp$/)
    if (!match) return src
    const thumb = `${match[1]}_l.webp`
    return fs.existsSync(path.join(FolderNewsPhotos, thumb)) ? `/st/photo/news/${thumb}` : src
}

const newsImageAbsolute = (value) => {
    const src = newsImageSrc(value)
    if (!src) return `${SITE_ORIGIN}/st/auto.webp`
    return /^https?:\/\//i.test(src) ? src : `${SITE_ORIGIN}${src}`
}

async function newsList(req, res) {
    try {
        const pageHref = (page) => page === 1 ? '/news/' : `/news/page/${page}/`

        // блог живёт в той же таблице, но у него заполнен section
        const newsWhere = {active: true, [Op.or]: [{section: null}, {section: ''}]}
        const total = await news.count({where: newsWhere})
        const totalPages = Math.max(1, Math.ceil(total / NEWS_PAGE_SIZE))

        // номер страницы живёт в пути; старые query-адреса и страницы за пределами
        // выдачи одним 301 уводятся на канонический путь
        const resolvedPage = resolveListPage(req, pageHref, totalPages)
        if (resolvedPage.redirect) return res.redirect(301, resolvedPage.redirect)
        const requestedPage = resolvedPage.requestedPage

        const rows = await news.findAll({
            where: newsWhere,
            attributes: ['id', 'name', 'announce', 'url', 'image', 'date'],
            order: [['date', 'DESC'], ['id', 'DESC']],
            offset: (requestedPage - 1) * NEWS_PAGE_SIZE,
            limit: NEWS_PAGE_SIZE,
            raw: true,
        })
        res.render('news-list', {
            ...pageAssets(),
            items: rows.map((row) => ({
                ...row,
                image: newsThumbSrc(row.image),
                dateText: formatNewsDate(row.date),
            })),
            currentPage: requestedPage,
            totalPages,
            pagerLinks: Array.from({length: totalPages}, (_, index) => ({
                page: index + 1,
                href: pageHref(index + 1),
                active: index + 1 === requestedPage,
            })),
            nextHref: requestedPage < totalPages ? pageHref(requestedPage + 1) : null,
            canonical: `${SITE_ORIGIN}${pageHref(requestedPage)}`,
            title: requestedPage === 1 ? 'Новости и статьи' : `Новости и статьи — страница ${requestedPage}`,
            description: NEWS_LIST_DESCRIPTION,
            ogImage: `${SITE_ORIGIN}/st/auto.webp`,
        })
    } catch (error) {
        console.error('Error rendering news list:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

// все марки каталога: сначала новые автомобили, затем с пробегом
async function brandsPage(req, res) {
    try {
        // единственный канонический адрес — без слеша на конце
        if (req.path !== '/brands') return res.redirect(301, '/brands')

        const allBrands = await A_car.getCarCount()
        const byCount = (autoType) => allBrands
            .filter(el => el.name && Number(el[autoType === 'new' ? 'newCount' : 'usedCount']) > 0)
            .map(el => {
                const slug = brandSlug(el.name)
                const count = Number(el[autoType === 'new' ? 'newCount' : 'usedCount'])
                return {
                    name: String(el.name).toUpperCase(),
                    slug,
                    imgSrc: brandIcon(slug),
                    count,
                    href: autoTypeHref(`/cars/${slug}`, autoType, el)
                }
            })
            .filter(el => el.slug && isCatalogPageVisible(autoTypePageKey(`/cars/${el.slug}`, autoType), el.count, LANDING_INITIAL_MIN_CARS))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'))

        res.render('brands', {
            ...brandsAssets(),
            newBrands: byCount('new'),
            usedBrands: byCount('used'),
            canonical: `${SITE_ORIGIN}/brands`,
            title: 'Все марки автомобилей: новые и с пробегом - Автосеть.РФ',
            description: 'Все марки новых автомобилей и авто с пробегом в автосалонах Автосеть.РФ: количество предложений по каждой марке, цены и фото. ☎ 8-800-500-11-56.',
            ogImage: `${SITE_ORIGIN}/st/auto.webp`,
        })
    } catch (error) {
        console.error('Error rendering brands page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

async function newsPage(req, res) {
    try {
        // в адресе статьи число — это её внешний id из url, а не первичный ключ таблицы
        const articleId = `/news/${req.params.id}`
        const row = await news.findOne({
            where: {
                active: true,
                url: {[Op.in]: [articleId, `${articleId}/`]},
            },
            raw: true,
        })

        if (!row) return res.status(404).render('404', {confirm: '', ...pageAssets()})

        // канонический адрес статьи — из базы, со слешем на конце;
        // трекинг-параметры (?bxajaxid=...) отбрасываем, чтобы вес шёл на канонический адрес
        if (req.path !== row.url || Object.keys(req.query).length) return res.redirect(301, row.url)

        // в части старых страниц заголовок h1 не входит в content — добавляем его из name
        const hasH1 = /^\s*<h1[\s>]/i.test(String(row.content || ''))
        const content = hasH1
            ? row.content
            : `<h1>${escapeHtml(row.name)}</h1>\n${row.content || ''}`

        const canonical = `${SITE_ORIGIN}${row.url}`
        const ogImage = newsImageAbsolute(row.image)
        const published = row.date || (row.created_at ? String(row.created_at).slice(0, 10) : '')
        const modified = row.updated_at ? String(row.updated_at).slice(0, 10) : published
        const articleSchema = {
            '@context': 'https://schema.org',
            '@type': 'NewsArticle',
            headline: row.name,
            description: row.description || row.announce || '',
            image: [ogImage],
            datePublished: published,
            dateModified: modified || published,
            inLanguage: 'ru-RU',
            author: {'@type': 'Organization', name: 'Автосеть.РФ', url: `${SITE_ORIGIN}/`},
            publisher: {
                '@type': 'Organization',
                name: 'Автосеть.РФ',
                logo: {'@type': 'ImageObject', url: `${SITE_ORIGIN}/st/logo_21.svg`},
            },
            mainEntityOfPage: {'@type': 'WebPage', '@id': canonical},
        }

        res.render('news', {
            ...pageAssets(),
            name: row.name,
            title: row.title || row.name,
            description: row.description || row.announce || '',
            content,
            image: newsImageSrc(row.image),
            imageThumb: newsThumbSrc(row.image),
            ogImage,
            canonical,
            articleSchemaJson: JSON.stringify(articleSchema).replaceAll('<', '\\u003c'),
            breadcrumbSchemaJson: buildBreadcrumbSchema([
                {name: 'Главная', url: `${SITE_ORIGIN}/`},
                {name: 'Новости', url: `${SITE_ORIGIN}/news/`},
                {name: row.name, url: canonical},
            ]),
        })
    } catch (error) {
        console.error('Error rendering news page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

/** КОНЕЦ динамические страницы статей **/

/** Блог: обзоры, сравнения и гайды (та же таблица news, непустой section) **/

const BLOG_SECTIONS = [
    {
        slug: 'obzory',
        label: 'Обзоры',
        h1: 'Обзоры автомобилей с пробегом',
        title: 'Обзоры автомобилей с пробегом — Автосеть.РФ',
        description: 'Обзоры популярных моделей автомобилей с пробегом: на что смотреть при выборе, слабые места и типичные проблемы.',
    },
    {
        slug: 'sravneniya',
        label: 'Сравнения',
        h1: 'Сравнения автомобилей',
        title: 'Сравнения автомобилей с пробегом — Автосеть.РФ',
        description: 'Сравнения моделей автомобилей с пробегом: чем отличаются, что дешевле в обслуживании и что выбрать.',
    },
    {
        slug: 'gaidy',
        label: 'Гайды',
        h1: 'Гайды по покупке автомобиля',
        title: 'Гайды по покупке автомобиля с пробегом — Автосеть.РФ',
        description: 'Пошаговые гайды: автокредит, проверка ПТС и юридической чистоты, осмотр автомобиля с пробегом перед покупкой.',
    },
]
const BLOG_SECTION_SLUGS = BLOG_SECTIONS.map((section) => section.slug)
const BLOG_SECTION_BY_SLUG = new Map(BLOG_SECTIONS.map((section) => [section.slug, section]))
const BLOG_PAGE_SIZE = 12
const BLOG_TITLE = 'Блог Автосеть.РФ — обзоры, сравнения и гайды по покупке авто'
const BLOG_DESCRIPTION = 'Блог Автосеть.РФ: обзоры моделей с пробегом, сравнения автомобилей и практические гайды — кредит, проверка ПТС, осмотр авто перед покупкой.'

// канонический адрес статьи блога — всегда со слешем на конце
const blogUrlPath = (value) => '/' + String(value || '').replace(/^\/+|\/+$/g, '') + '/'
const blogPageHref = (sectionSlug, page) => {
    const base = sectionSlug ? `/blog/${sectionSlug}/` : '/blog/'
    return page > 1 ? `${base}page/${page}/` : base
}

// группированный COUNT через Sequelize отдаёт 0, поэтому считаем разделы по одному
async function blogSectionCounts() {
    const values = await Promise.all(BLOG_SECTION_SLUGS.map((slug) =>
        news.count({where: {active: true, section: slug}}).catch(() => 0),
    ))
    const counts = new Map(BLOG_SECTION_SLUGS.map((slug, index) => [slug, values[index]]))
    const total = values.reduce((sum, count) => sum + count, 0)
    return {counts, total}
}

function buildBlogTabs(counts, total, activeSlug = '') {
    return [
        {label: 'Все', href: '/blog/', count: total, active: !activeSlug},
        ...BLOG_SECTIONS.map((item) => ({
            label: item.label,
            href: `/blog/${item.slug}/`,
            count: counts.get(item.slug) || 0,
            active: activeSlug === item.slug,
        })),
    ]
}

function blogListSchema(rows, section) {
    const crumbs = [{name: 'Главная', url: `${SITE_ORIGIN}/`}, {name: 'Блог', url: `${SITE_ORIGIN}/blog/`}]
    if (section) crumbs.push({name: section.label, url: `${SITE_ORIGIN}/blog/${section.slug}/`})
    const list = {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        itemListElement: rows.map((row, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            url: `${SITE_ORIGIN}${blogUrlPath(row.url)}`,
            name: row.name,
        })),
    }
    return {
        breadcrumbSchemaJson: buildBreadcrumbSchema(crumbs),
        itemListSchemaJson: JSON.stringify(list).replaceAll('<', '\\u003c'),
    }
}

async function renderBlogList(req, res, section) {
    const sectionSlug = section ? section.slug : ''
    const pageHref = (page) => blogPageHref(sectionSlug, page)

    const where = {active: true, section: {[Op.in]: section ? [section.slug] : BLOG_SECTION_SLUGS}}
    const {counts, total: blogTotal} = await blogSectionCounts()
    const total = section ? (counts.get(section.slug) || 0) : blogTotal
    const totalPages = Math.max(1, Math.ceil(total / BLOG_PAGE_SIZE))

    // номер страницы живёт в пути; старые query-адреса и страницы за пределами
    // выдачи одним 301 уводятся на канонический путь
    const resolvedPage = resolveListPage(req, pageHref, totalPages)
    if (resolvedPage.redirect) return res.redirect(301, resolvedPage.redirect)
    const requestedPage = resolvedPage.requestedPage

    const rows = await news.findAll({
        where,
        attributes: ['id', 'name', 'announce', 'url', 'image', 'date', 'section'],
        order: [['date', 'DESC'], ['id', 'DESC']],
        offset: (requestedPage - 1) * BLOG_PAGE_SIZE,
        limit: BLOG_PAGE_SIZE,
        raw: true,
    })
    const items = rows.map((row) => ({
        ...row,
        url: blogUrlPath(row.url),
        image: newsThumbSrc(row.image),
        dateText: formatNewsDate(row.date),
        sectionLabel: BLOG_SECTION_BY_SLUG.get(row.section)?.label || 'Блог',
    }))

    const tabs = buildBlogTabs(counts, blogTotal, sectionSlug)

    const pageSuffix = requestedPage > 1 ? ` — страница ${requestedPage}` : ''
    const title = (section ? section.title : BLOG_TITLE) + pageSuffix
    const description = section ? section.description : BLOG_DESCRIPTION
    const canonical = `${SITE_ORIGIN}${blogPageHref(sectionSlug, requestedPage)}`
    const {breadcrumbSchemaJson, itemListSchemaJson} = blogListSchema(items, section)

    res.render('blog-list', {
        ...pageAssets(),
        items,
        tabs,
        section: section || null,
        h1: section ? section.h1 : 'Блог Автосеть.РФ',
        currentPage: requestedPage,
        totalPages,
        pagerLinks: Array.from({length: totalPages}, (_, index) => ({
            page: index + 1,
            href: blogPageHref(sectionSlug, index + 1),
            active: index + 1 === requestedPage,
        })),
        nextHref: requestedPage < totalPages ? blogPageHref(sectionSlug, requestedPage + 1) : null,
        canonical,
        title,
        description,
        // пустой раздел не отдаём в индекс, пока в нём нет статей
        robots: total > 0 ? 'index, follow' : 'noindex, follow',
        ogImage: `${SITE_ORIGIN}/st/auto.webp`,
        breadcrumbSchemaJson,
        itemListSchemaJson: items.length ? itemListSchemaJson : '',
    })
    return res
}

async function blogList(req, res) {
    try {
        return await renderBlogList(req, res, null)
    } catch (error) {
        console.error('Error rendering blog list:', error)
        return res.status(500).send('Internal Server Error')
    }
}

async function blogSection(req, res, next) {
    const section = BLOG_SECTION_BY_SLUG.get(req.params.section)
    if (!section) return next()
    try {
        return await renderBlogList(req, res, section)
    } catch (error) {
        console.error('Error rendering blog section:', error)
        return res.status(500).send('Internal Server Error')
    }
}

async function blogPage(req, res, next) {
    try {
        const slug = decodePath(req.params.slug || '')
        const row = await news.findOne({
            where: {
                active: true,
                section: {[Op.in]: BLOG_SECTION_SLUGS},
                url: {[Op.in]: [`/blog/${slug}`, `/blog/${slug}/`]},
            },
            raw: true,
        })
        if (!row) return res.status(404).render('404', {confirm: '', ...pageAssets()})

        const section = BLOG_SECTION_BY_SLUG.get(row.section)
        if (!section) return next()

        // канонический адрес — из базы, со слешем; query-параметры отбрасываем
        const canonicalPath = blogUrlPath(row.url)
        if (req.path !== canonicalPath || Object.keys(req.query).length) {
            return res.redirect(301, canonicalPath)
        }

        const hasH1 = /^\s*<h1[\s>]/i.test(String(row.content || ''))
        const content = hasH1
            ? row.content
            : `<h1>${escapeHtml(row.name)}</h1>\n${row.content || ''}`

        // автомобили по теме: марка/модель статьи связывают текст с карточками каталога
        let relatedCars = []
        if (row.brand && String(row.brand).trim()) {
            const filters = {brand: String(row.brand).trim(), priceOrder: 'false'}
            if (row.model && String(row.model).trim()) filters.model = String(row.model).trim()
            let list = await GetListService.getList({...filters, limit: 4, offset: 0}).catch(() => null)
            if (list && !list.items.length && filters.model) {
                delete filters.model
                list = await GetListService.getList({...filters, limit: 4, offset: 0}).catch(() => null)
            }
            relatedCars = buildCarsView(list?.items || [])
        }

        const catalogLinks = []
        if (row.brand && String(row.brand).trim()) {
            const brandCanonical = brandSlug(row.brand)
            if (brandCanonical) {
                catalogLinks.push({
                    href: `/cars/${brandCanonical}`,
                    label: `Все ${String(row.brand).trim()} в наличии`,
                })
            }
        }
        catalogLinks.push({href: '/cars', label: 'Все автомобили каталога'})

        const published = row.date || (row.created_at ? String(row.created_at).slice(0, 10) : '')
        const modified = row.updated_at ? String(row.updated_at).slice(0, 10) : published
        const canonical = `${SITE_ORIGIN}${canonicalPath}`
        const ogImage = newsImageAbsolute(row.image)
        const articleSchema = {
            '@context': 'https://schema.org',
            '@type': 'BlogPosting',
            headline: row.name,
            description: row.description || row.announce || '',
            image: [ogImage],
            datePublished: published,
            dateModified: modified || published,
            inLanguage: 'ru-RU',
            articleSection: section.label,
            author: {'@type': 'Organization', name: 'Автосеть.РФ', url: `${SITE_ORIGIN}/`},
            publisher: {
                '@type': 'Organization',
                name: 'Автосеть.РФ',
                logo: {'@type': 'ImageObject', url: `${SITE_ORIGIN}/st/logo_21.svg`},
            },
            mainEntityOfPage: {'@type': 'WebPage', '@id': canonical},
        }
        const breadcrumbSchemaJson = buildBreadcrumbSchema([
            {name: 'Главная', url: `${SITE_ORIGIN}/`},
            {name: 'Блог', url: `${SITE_ORIGIN}/blog/`},
            {name: section.label, url: `${SITE_ORIGIN}/blog/${section.slug}/`},
            {name: row.name, url: canonical},
        ])

        res.render('blog', {
            ...pageAssets(),
            name: row.name,
            title: row.title || row.name,
            description: row.description || row.announce || '',
            content,
            image: newsImageSrc(row.image),
            imageThumb: newsThumbSrc(row.image),
            ogImage,
            canonical,
            section,
            relatedCars,
            catalogLinks,
            breadcrumbSchemaJson,
            articleSchemaJson: JSON.stringify(articleSchema).replaceAll('<', '\\u003c'),
        })
    } catch (error) {
        console.error('Error rendering blog page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

/** КОНЕЦ блог **/

/** Страница документов из таблицы documents **/

const DOCUMENTS_TITLE = 'Документы - Автосеть.РФ'
const DOCUMENTS_DESCRIPTION = 'Официальные документы автосалона Автосеть.РФ: правила выдачи сертификатов, договоры, политика обработки персональных данных.'
// форматы, которые браузер умеет показать сам
const PREVIEW_FORMATS = new Set(['PDF', 'TXT', 'JPG', 'JPEG', 'PNG'])

function documentsAssets() {
    const style = sharedStyle()
    const main = findChunk('_main-', '.js')
    return {
        styleJs: style.js,
        styleCss: style.css,
        mainJs: main.file || '',
    }
}

async function documentsPage(req, res) {
    try {
        // канонический адрес — со слешем на конце, как у остальных серверных страниц
        if (!req.path.endsWith('/')) return res.redirect(301, '/documents/')

        const rows = await documents.findAll({where: {published: true}, raw: true})

        // источник правды — таблица documents; видимость задаёт флаг published.
        // наличие файла на диске не проверяем: после пересборки фронта папка загрузок
        // может оказаться в другом месте, и страница молча пустела при заполненной таблице
        const visible = rows
            .map((row) => {
                const link = String(row.link ?? '')
                    || (row.file ? `${DOCUMENT_LINK_PREFIX}/${encodeURIComponent(row.file)}` : '')
                return {...row, link}
            })
            .filter((row) => row.link)
            .sort((a, b) => {
                // основные документы всегда выше второстепенных
                const kindOrder = (row) => row.kind === 'main' ? 0 : 1
                return kindOrder(a) - kindOrder(b)
                    || (Number(a.priority) || 0) - (Number(b.priority) || 0)
                    || a.id - b.id
            })
            .map((row) => {
                const formatText = row.format || formatFromName(row.file) || ''
                return {
                    ...row,
                    formatText,
                    sizeText: formatFileSize(row.size),
                    // такие файлы браузер показывает сам — открываем во вкладке;
                    // остальные форматы отдаём на скачивание
                    previewable: PREVIEW_FORMATS.has(formatText),
                }
            })

        res.render('documents', {
            ...documentsAssets(),
            mainDocs: visible.filter((row) => row.kind === 'main'),
            secondaryDocs: visible.filter((row) => row.kind !== 'main'),
            title: DOCUMENTS_TITLE,
            description: DOCUMENTS_DESCRIPTION,
            canonical: `${SITE_ORIGIN}/documents/`,
            ogImage: `${SITE_ORIGIN}/st/auto.webp`,
        })
    } catch (error) {
        console.error('Error rendering documents page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

/** КОНЕЦ страница документов **/

/** Отзывы с внешних площадок **/

const REVIEWS_PAGE_SIZE = 15
const REVIEWS_TITLE = 'Отзывы об Автосеть.РФ'
const REVIEWS_DESCRIPTION = 'Отзывы клиентов об автосалоне Автосеть.РФ: покупка автомобилей с пробегом, продажа, сервис и обслуживание. Реальные отзывы с Яндекс Карт, Google Карт, Авито и 2ГИС.'

// площадки, где клиенты могут оставить отзыв об автосеть.рф
const REVIEW_SOURCES = [
    {
        platform: 'yandex',
        name: 'Яндекс Карты',
        href: 'https://yandex.ru/maps/org/avtoset_rf/219171359802/reviews/',
        reviewsHref: 'https://yandex.ru/maps/org/avtoset_rf/219171359802/reviews/',
    },
    {
        platform: 'google',
        name: 'Google Карты',
        href: 'https://search.google.com/local/writereview?placeid=ChIJ82z9OV9NWUEQZkR5miIHENU',
        reviewsHref: 'https://www.google.com/maps/place/%D0%90%D0%92%D0%A2%D0%9E%D0%A1%D0%95%D0%A2%D0%AC.%D0%A0%D0%A4/@55.8235315,49.1570086,17z/data=!4m8!3m7!1s0x41594d5f397d6cf3:0xd51047229a794466!8m2!3d55.8235315!4d49.1595889!9m1!1b1!16s%2Fg%2F1q629527h',
    },
    {
        platform: 'avito',
        name: 'Авито',
        href: 'https://www.avito.ru/brands/yamasheva',
        reviewsHref: 'https://www.avito.ru/brands/yamasheva',
    },
    {
        platform: '2gis',
        name: '2ГИС',
        href: 'https://2gis.ru/kazan/firm/70000001037442537/tab/reviews',
        reviewsHref: 'https://2gis.ru/kazan/firm/70000001037442537/tab/reviews',
    },
]

const REVIEW_SOURCE_BY_PLATFORM = new Map(REVIEW_SOURCES.map((source) => [source.platform, source]))

function toReviewView(row) {
    const source = REVIEW_SOURCE_BY_PLATFORM.get(row.platform)
    // у отзывов Яндекса и Google в link лежит адрес именно той точки, откуда его собрали,
    // поэтому ведём на страницу отзывов этой точки, а не на общий адрес площадки
    const rowLink = String(row.link ?? '').trim()
    const externalHref = /^https?:\/\//i.test(rowLink) ? rowLink : ''
    return {
        id: row.id,
        author: String(row.fio ?? '').trim() || 'Клиент Автосеть.РФ',
        dateText: formatNewsDate(row.date),
        // переносы строк в отзывах сохраняет CSS (white-space: pre-line)
        text: String(row.review ?? '').trim(),
        rating: Math.max(0, Math.min(5, Number(row.rating) || 0)),
        // отзыв, оставленный на сайте, показываем без ссылки на площадку
        platformLabel: row.platform === 'site' ? 'Отзыв с сайта' : (source?.name || 'Отзыв'),
        platformHref: row.platform === 'site' ? '' : (externalHref || source?.reviewsHref || ''),
        respondent: String(row.respondent ?? '').trim(),
        answer: String(row.answer ?? '').trim(),
        answerDateText: formatNewsDate(row.dateAnswer),
    }
}

// на главной показываем только отзывы с максимальной оценкой
async function getRandomFiveStarReviews(limit) {
    const rows = await review.findAll({
        where: {
            [Op.and]: [
                {rating: 5},
                {published: true},
                {review: {[Op.ne]: null}},
                {review: {[Op.ne]: ''}},
            ],
        },
        order: sequelize.random(),
        limit,
        raw: true,
    })
    return rows.map(toReviewView)
}

// отзывы города: связываем их со страницами отзывов дилерских центров этого города
async function getCityReviews(reviewLinks, limit) {
    if (!reviewLinks.length) return []
    const rows = await review.findAll({
        where: {
            [Op.and]: [
                {published: true},
                {review: {[Op.ne]: null}},
                {review: {[Op.ne]: ''}},
                {link: {[Op.in]: reviewLinks}},
            ],
        },
        order: [['date', 'DESC'], ['id', 'DESC']],
        limit,
        raw: true,
    })
    return rows.map(toReviewView)
}

async function reviewsPage(req, res) {
    try {
        const pageHref = (page) => page === 1 ? '/reviews/' : `/reviews/page/${page}/`

        const total = await review.count({
            where: {
                [Op.and]: [
                    {published: true},
                    {review: {[Op.ne]: null}},
                    {review: {[Op.ne]: ''}},
                ],
            },
        })
        const totalPages = Math.max(1, Math.ceil(total / REVIEWS_PAGE_SIZE))

        // номер страницы живёт в пути; старые query-адреса и страницы за пределами
        // выдачи одним 301 уводятся на канонический путь
        const resolvedPage = resolveListPage(req, pageHref, totalPages)
        if (resolvedPage.redirect) return res.redirect(301, resolvedPage.redirect)
        const requestedPage = resolvedPage.requestedPage

        const rows = await review.findAll({
            where: {
                [Op.and]: [
                    {published: true},
                    {review: {[Op.ne]: null}},
                    {review: {[Op.ne]: ''}},
                ],
            },
            order: [['date', 'DESC'], ['id', 'DESC']],
            offset: (requestedPage - 1) * REVIEWS_PAGE_SIZE,
            limit: REVIEWS_PAGE_SIZE,
            raw: true,
        })

        res.render('reviews', {
            ...pageAssets(),
            items: rows.map(toReviewView),
            sources: REVIEW_SOURCES,
            currentPage: requestedPage,
            totalPages,
            pagerLinks: Array.from({length: totalPages}, (_, index) => ({
                page: index + 1,
                href: pageHref(index + 1),
                active: index + 1 === requestedPage,
            })),
            nextHref: requestedPage < totalPages ? pageHref(requestedPage + 1) : null,
            // канонической считаем только первую страницу
            canonical: `${SITE_ORIGIN}/reviews/`,
            title: requestedPage === 1 ? REVIEWS_TITLE : `${REVIEWS_TITLE} — страница ${requestedPage}`,
            description: REVIEWS_DESCRIPTION,
            ogImage: `${SITE_ORIGIN}/st/auto.webp`,
        })
    } catch (error) {
        console.error('Error rendering reviews page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

/** КОНЕЦ отзывы с внешних площадок **/

// router.use(seoRedirects)

// старые адреса страницы отзывов (кириллицей и транслитом) → 301 на /reviews/
const REVIEWS_ALIASES = new Set(['отзыв', 'отзывы', 'otzyv', 'otzyvy'])
router.use((req, res, next) => {
    let pathname
    try {
        pathname = decodeURIComponent(req.path)
    } catch {
        return next()
    }
    const slug = pathname.replace(/^\/+|\/+$/g, '').toLowerCase()
    if (REVIEWS_ALIASES.has(slug)) return res.redirect(301, '/reviews/')
    return next()
})

// старые адреса городов кириллицей — 301 на латинский канон, чтобы не терять индексацию:
// /казань → /kazan, /cars/казань → /cars/kazan, /cars/казань/седан → /cars/kazan/седан,
// /cars/kia/rio/казань → /cars/kia/rio/kazan. Бренды и кузова не трогаем.
router.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    // не-ASCII в пути приходит percent-encoded: без «%» кириллицы быть не может
    if (!req.path.includes('%')) return next()
    let decoded
    try {
        decoded = decodeURIComponent(req.path)
    } catch {
        return next()
    }
    if (!/[А-ЯЁа-яё]/.test(decoded)) return next()

    const segments = decoded.split('/').filter(Boolean)
    const candidates = []
    if (segments[0] === 'cars') {
        if (segments.length >= 2) candidates.push(1)                 // /cars/<город>[/…]
        if (segments.length >= 3) candidates.push(segments.length - 1) // /cars/<бренд>/<модель>/<город>
        // тип авто стоит последним сегментом: /cars/<бренд>/<модель>/<город>/used
        const last = segments[segments.length - 1]
        if (segments.length >= 4 && (last === 'used' || last === 'new')) candidates.push(segments.length - 2)
    } else if (segments.length === 1) {
        candidates.push(0)                                            // /<город>
    }

    let cityIndex = -1
    let city = null
    if (candidates.length) {
        const ctx = await getLandingContext().catch(() => null)
        if (ctx) {
            for (const index of candidates) {
                const segment = segments[index] || ''
                if (!/[А-ЯЁа-яё]/.test(segment)) continue
                const found = ctx.cities.get(catalogSlug(segment))
                if (found) {
                    cityIndex = index
                    city = found
                    break
                }
            }
        }
    }
    if (cityIndex < 0) return next()

    const translated = segments.slice()
    translated[cityIndex] = city.slug
    const location = '/' + translated.map(encodeURIComponent).join('/')
    const queryIndex = req.originalUrl.indexOf('?')
    const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex)
    return res.redirect(301, location + query)
})

router.get('/', indexPage);                                 // Главная страница

router.get('/cars', withPageCache(carsList));                              // Страница витрины /cars
router.get('/cars/:number(\\d+)', withPageCache(carsList));                // Страница витрины /cars
// карточка по VIN: явный маршрут раньше городских и посадочных, чтобы строчный VIN не ушёл в фильтр
router.get('/cars/:brand([^/]+)/:model([^/]+)/:linkId([A-Za-z0-9]{17})', withPageCache(carAlone));

// город × марка: «марка/город» занята моделью, поэтому городской срез идёт городом вперёд.
// маршруты выше общих: иначе «used|new» и модель перехватят город вместо carsCityBrand
router.get('/cars/:number(\\d+)/:city([a-z][a-z0-9-]*)/:brand([^/]+)/:autoType(used|new)', withPageCache(carsCityBrand));
router.get('/cars/:number(\\d+)/:city([a-z][a-z0-9-]*)/:brand([^/]+)', withPageCache(carsCityBrand));
router.get('/cars/:city([a-z][a-z0-9-]*)/:brand([^/]+)/:autoType(used|new)', withPageCache(carsCityBrand));
router.get('/cars/:city([a-z][a-z0-9-]*)/:brand([^/]+)', withPageCache(carsCityBrand));
// обратный порядок «город / марка / модель»: 301 на канон «марка / модель / город»
router.get('/cars/:city([a-z][a-z0-9-]*)/:brand([^/]+)/:model([^/]+)', withPageCache(carsCityBrandModel));

// тип авто канонически живёт последним сегментом пути: /cars/used, /cars/kia/used, /cars/2/kia/rio/used
// маршруты регистрируем раньше общих: иначе «used» попадёт в город/модель
router.get('/cars/:number(\\d+)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:number(\\d+)/:brand([^/]+)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:number(\\d+)/:brand([^/]+)/:model([^/]+)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:number(\\d+)/:brand([^/]+)/:model([^/]+)/:city([a-z][a-z0-9-]*)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:number(\\d+)/:brand([^/]+)', withPageCache(carsList));  // /cars/<N>/<brand>
router.get('/cars/:number(\\d+)/:brand([^/]+)/:model([^/]+)', withPageCache(carsList));  // /cars/<N>/<brand>/<model>
router.get('/cars/:number(\\d+)/:brand([^/]+)/:model([^/]+)/:city([a-z][a-z0-9-]*)', withPageCache(carsList)); // /cars/<N>/<brand>/<model>/<city>

router.get('/reserve', legacyReserve);                      // Старое бронирование /reserve?vin=... → карточка или 410
router.get('/cars/car.html', legacyCarPage);                // Старые ссылки /cars/car.html?id=... → 410

// тип авто в пути: /cars/used, /cars/kia/used, /cars/kia/rio/used, /cars/kia/rio/kazan/used
router.get('/cars/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:brand([^/]+)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:brand([^/]+)/:model([^/]+)/:autoType(used|new)', withPageCache(carsList));
router.get('/cars/:city([a-z][a-z0-9-]*)/:brand([^/]+)/:model([^/]+)/:autoType(used|new)', withPageCache(carsCityBrandModel));
router.get('/cars/:brand([^/]+)/:model([^/]+)/:city([a-z][a-z0-9-]*)/:autoType(used|new)', withPageCache(carsList));

// фильтровые посадочные матрицы: /cars/kazan, /cars/kazan/crossover/do-2-mln, /cars/kazan/avtomat.
// бренд важнее совпадения slug'ов: неподходящий путь carsLanding отдаёт следующему маршруту
router.get('/cars/:a([^/]+)', withPageCache(carsLanding));
// суффиксная нумерация городского среза марки → канонический префикс /cars/<N>/<город>/<марка>
router.get('/cars/:city([a-z][a-z0-9-]*)/:brand([^/]+)/:page(\\d+)', carsCityBrandPage);
router.get('/cars/:a([^/]+)/:b([^/]+)', withPageCache(carsLanding));
router.get('/cars/:a([^/]+)/:b([^/]+)/:c([^/]+)', withPageCache(carsLanding));
router.get('/cars/:a([^/]+)/:b([^/]+)/:c([^/]+)/:d([^/]+)', withPageCache(carsLanding));

router.get('/cars/:brand([^/]+)', withPageCache(carsList));                // /cars/kia

// городская посадочная модели: /cars/kia/rio/kazan
router.get('/cars/:brand([^/]+)/:model([^/]+)/:city([a-z][a-z0-9-]*)', withPageCache(carsList));
router.get('/cars/:brand([^/]+)/:model/:linkId', withPageCache(carAlone)); // Страница автомобиля
router.get('/cars/:brand([^/]+)/:model([^/]+)', withPageCache(carsList));  // /cars/kia/rio
//http://localhost:3000/cars/Chevrolet/Camaro/2021-Tver-3250000-66525km

router.get('/buyout', withPageCache(buyoutPage));

router.get('/brands', withPageCache(brandsPage));                          // Все марки: новые и с пробегом

router.get('/contacts', withPageCache(contactsPage));                         // Контакты: список дилерских центров
router.get('/contacts/:slug', withPageCache(dealerPage));                  // Страница дилерского центра (контакты)

router.get('/news', withPageCache(newsList));                              // Список статей из базы
router.get('/news/page/:page(\\d+)', withPageCache(newsList));
router.get('/news/:id(\\d+)', withPageCache(newsPage));                    // Статья из базы
router.get('/blog', withPageCache(blogList));                              // Блог: все статьи
router.get('/blog/page/:page(\\d+)', withPageCache(blogList));
router.get('/blog/:section(obzory|sravneniya|gaidy)/page/:page(\\d+)', withPageCache(blogSection));
router.get('/blog/:section(obzory|sravneniya|gaidy)', withPageCache(blogSection)); // Раздел блога
router.get('/blog/:slug([a-z0-9-]+)', withPageCache(blogPage));            // Статья блога

router.get('/documents', withPageCache(documentsPage));                    // Документы из базы (и /documents/ тоже)

router.get('/reviews', withPageCache(reviewsPage));                        // Отзывы с внешних площадок (и /reviews/ тоже)
router.get('/reviews/page/:page(\\d+)', withPageCache(reviewsPage));

router.get('/promo', withPageCache(promoList));                            // Список активных акций из базы (и /promo/ тоже)

// личные страницы городов: /kazan, /tver. Всё остальное (статика, админка) отдаём дальше.
// в path-to-regexp 0.1.13 звёздочка внутри инлайн-группы ломает захват, поэтому {0,63} вместо *
router.get('/:city([A-Za-z][-A-Za-z0-9]{0,63})', cityPage);

// города с авто: для блока ссылок на главной и «другие города» на городских страницах
async function getCityLinks(excludeSlug = '') {
    const context = await getLandingContext()
    return [...context.cities.values()]
        .filter((city) => city.slug !== excludeSlug && city.count > 0)
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'ru'))
        .map((city) => ({slug: city.slug, name: city.name, count: city.count}))
}

// имя города → слаг: на страницах с городом переключатель ведёт на /<slug> выбранного города
async function getCitySlugMap() {
    const links = await getCityLinks().catch(() => [])
    return Object.fromEntries(links.map((link) => [link.name, link.slug]))
}

// главная и страницы городов не зависят от посетителя:
// держим готовый HTML в памяти и отдаём мгновенно, а после обновления базы пересобираем
// после публикации кэш полностью сбрасывается; 5 часов — срок свежести,
// после него страница отдаётся из устаревшей копии и обновляется в фоне
const PAGE_CACHE_TTL = 5 * 60 * 60 * 1000
const PAGE_CACHE_STALE_LIMIT = 24 * 60 * 60 * 1000
// замер: HTML каталога ~100 КБ в UTF-8, в heap V8 (two-byte строки) ~178 КБ;
// бюджет в 64 МБ не даёт долгоживущему кэшу страниц разрастись при росте лимита TTL
const PAGE_CACHE_LIMIT = 600
const PAGE_CACHE_MAX_BYTES = 64 * 1024 * 1024
const HTML_CACHE_CONTROL = 'public, max-age=0, must-revalidate'
const pageHtmlCache = new Map()
const pageRefreshes = new Map()
// страницу, которую сейчас рендерит первый запрос, остальные ждут и получают тот же HTML
const pagePending = new Map()
let pageCacheBytes = 0
const pageCacheStats = {hits: 0, misses: 0, evictions: 0}

function pageHtmlBytes(html) {
    return html.length * 2
}

function removeCachedPage(key) {
    const entry = pageHtmlCache.get(key)
    if (!entry) return
    pageHtmlCache.delete(key)
    pageCacheBytes -= entry.bytes
}

// свежий HTML отдаём сразу; просроченный тоже, но запускаем пересборку в фоне,
// чтобы посетитель никогда не ждал рендер. Совсем старую запись не отдаём
function getCachedPage(key) {
    const entry = pageHtmlCache.get(key)
    if (!entry) {
        pageCacheStats.misses++
        return null
    }
    const age = Date.now() - entry.at
    if (age > PAGE_CACHE_STALE_LIMIT) {
        removeCachedPage(key)
        pageCacheStats.misses++
        return null
    }
    pageCacheStats.hits++
    // LRU: свежий запрос поднимает страницу в конец очереди на вытеснение
    pageHtmlCache.delete(key)
    pageHtmlCache.set(key, entry)
    return {html: entry.html, fresh: age <= PAGE_CACHE_TTL, entry}
}

// gzip/brotli считаем один раз после рендера и кладём в запись кэша,
// чтобы не сжимать 100 КБ HTML на каждое попадание
function preparePageCompression(key, entry, html) {
    compressVariants(html).then(({gzip, br}) => {
        if ((!gzip && !br) || pageHtmlCache.get(key) !== entry) return
        entry.compressed = {gzip, br}
        const extra = (gzip?.length || 0) + (br?.length || 0)
        entry.bytes += extra
        pageCacheBytes += extra
        while (pageCacheBytes > PAGE_CACHE_MAX_BYTES && pageHtmlCache.size > 1) {
            removeCachedPage(pageHtmlCache.keys().next().value)
            pageCacheStats.evictions++
        }
    }).catch(() => {})
}

function setCachedPage(key, html) {
    removeCachedPage(key)
    const bytes = pageHtmlBytes(html)
    if (bytes > PAGE_CACHE_MAX_BYTES) return null
    while (pageHtmlCache.size && (pageHtmlCache.size >= PAGE_CACHE_LIMIT || pageCacheBytes + bytes > PAGE_CACHE_MAX_BYTES)) {
        removeCachedPage(pageHtmlCache.keys().next().value)
        pageCacheStats.evictions++
    }
    const entry = {at: Date.now(), html, bytes, etag: weakEtag(html), compressed: null}
    pageHtmlCache.set(key, entry)
    pageCacheBytes += bytes
    preparePageCompression(key, entry, html)
    return entry
}

function sendCachedPage(req, res, entry) {
    if (entry.compressed) {
        return sendCacheable(req, res, {
            identity: entry.html,
            variants: entry.compressed,
            etag: entry.etag,
            contentType: 'text/html; charset=utf-8',
            cacheControl: HTML_CACHE_CONTROL,
        })
    }
    // сжатые версии ещё готовятся (или ответ меньше порога) — отдаём через общий gzip-middleware
    res.vary('Accept-Encoding')
    res.setHeader('ETag', entry.etag)
    res.setHeader('Cache-Control', HTML_CACHE_CONTROL)
    res.type('html').send(entry.html)
}

export function invalidatePageCache(prefixes) {
    const list = Array.isArray(prefixes) ? prefixes : [prefixes]
    let removed = 0
    for (const key of [...pageHtmlCache.keys()]) {
        if (!list.some(prefix => key.startsWith(prefix))) continue
        removeCachedPage(key)
        removed++
    }
    return removed
}

onPromoCacheClear(() => invalidatePageCache(['/promo/']))

// рекламные метки не меняют контент: не плодим из-за них отдельные копии HTML
const TRACKING_QUERY_KEYS = new Set([
    'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
    'yclid', 'gclid', 'fbclid', '_openstat', 'roistat', 'roistat_visit', 'bxajaxid',
])

function pageViewClass(req) {
    const viewMatch = /(?:^|;\s*)TYPE_VIEW=(dot8|dot4|dot1)/.exec(req?.headers?.cookie || '')
    return viewMatch ? viewMatch[1] : 'dot8'
}

function cachedPageKey(req) {
    try {
        const url = new URL(req.originalUrl, 'http://cache.local')
        const params = [...url.searchParams.entries()]
            .filter(([key]) => !TRACKING_QUERY_KEYS.has(key.toLowerCase()))
            .sort(([a, av], [b, bv]) => a.localeCompare(b) || String(av).localeCompare(String(bv)))
        const query = params.length ? '?' + new URLSearchParams(params).toString() : ''
        return `${req.path}${query}|${pageViewClass(req)}`
    } catch {
        return `${req.originalUrl}|${pageViewClass(req)}`
    }
}

// кэш SSR-HTML для каталога, карточек и статей: страницы не зависят от посетителя,
// кроме выбранного вида сетки (TYPE_VIEW), который входит в ключ кэша
function withPageCache(handler) {
    return async function cachedPageHandler(req, res, next) {
        if (req.method !== 'GET' || req.cacheBypass) return handler(req, res, next)

        const cacheKey = cachedPageKey(req)
        const cached = getCachedPage(cacheKey)
        if (cached) {
            if (!cached.fresh) {
                refreshPageInBackground(req.app, {
                    cacheKey,
                    urlPath: req.originalUrl,
                    handler,
                    params: req.params,
                    cookie: `TYPE_VIEW=${pageViewClass(req)}`,
                })
            }
            sendCachedPage(req, res, cached.entry)
            return
        }

        // пока страница рендерится для первого запроса, одинаковые запросы ждут его результат
        const pending = pagePending.get(cacheKey)
        if (pending) {
            const entry = await pending.catch(() => null)
            if (entry) {
                sendCachedPage(req, res, entry)
                return
            }
            return handler(req, res, next)
        }

        let resolvePending
        const pendingPromise = new Promise(resolve => { resolvePending = resolve })
        pagePending.set(cacheKey, pendingPromise)
        let pendingSettled = false
        const finishPending = (entry) => {
            if (pendingSettled) return
            pendingSettled = true
            if (pagePending.get(cacheKey) === pendingPromise) pagePending.delete(cacheKey)
            resolvePending(entry)
        }

        const originalSend = res.send
        let captured = false
        res.send = function (body) {
            if (captured) return originalSend.call(this, body)
            if (res.statusCode === 200 && typeof body === 'string' && body.length > 500) {
                const type = String(res.getHeader('content-type') || '')
                if ((!type || /text\/html/i.test(type)) && !res.getHeader('set-cookie')) {
                    const entry = setCachedPage(cacheKey, body)
                    if (entry) {
                        captured = true
                        res.vary('Accept-Encoding')
                        res.setHeader('ETag', entry.etag)
                        res.setHeader('Cache-Control', HTML_CACHE_CONTROL)
                        finishPending(entry)
                    } else {
                        finishPending(null)
                    }
                } else {
                    finishPending(null)
                }
            } else {
                finishPending(null)
            }
            return originalSend.call(this, body)
        }
        // если обработчик отдал редирект/404/next, не оставляем других ждать pending
        const cleanupPending = (entry = null) => {
            if (res.send !== originalSend) res.send = originalSend
            finishPending(entry)
        }
        const originalRedirect = res.redirect
        res.redirect = function (...args) {
            cleanupPending(null)
            return originalRedirect.apply(this, args)
        }
        res.once('finish', () => cleanupPending(null))
        res.once('close', () => cleanupPending(null))
        // если обработчик не наш (отдал next()), возвращаем res.send как было,
        // чтобы не закэшировать ответ следующего маршрута под этим ключом
        const restoreAndNext = (error) => {
            cleanupPending(null)
            return next(error)
        }
        try {
            return await handler(req, res, restoreAndNext)
        } catch (error) {
            res.send = originalSend
            finishPending(null)
            throw error
        }
    }
}

// снимок счётчиков до сброса: попадания/промахи/вытеснения по всем серверным кэшам
function collectCacheStats() {
    const {aggregates, dictionaries} = A_car.getCacheStats()
    return {
        pages: {...pageCacheStats, entries: pageHtmlCache.size, bytes: pageCacheBytes},
        list: GetListService.getResultCacheStats(),
        aggregates,
        dictionaries,
        cities: getCitiesCacheStats(),
    }
}

// каталог обновился: сбрасываем HTML, агрегаты и производные справочники
export function resetSsrCaches() {
    pageHtmlCache.clear()
    pageCacheBytes = 0
    pageCacheStats.hits = 0
    pageCacheStats.misses = 0
    pageCacheStats.evictions = 0
    landingContext = null
    landingContextAt = 0
    landingLinkData = null
    brandModelDataCache.clear()
    landingLinkDataAt = 0
    A_car.resetAggregateCache()
    GetListService.resetResultCache()
    resetCitiesCache()
    resetBrandRedirectCache()
    clearPromoPageCache()
    reloadCatalogVisibility()
}

async function indexPage(req, res) {
    const fullUrl = new URL(req.url, `http://${req.headers.host}`);
    // мусорные sort-параметры Apache AutoIndex (?C=D;O=A и т. п.) — 301 на корень
    if (/^[A-Z];O=[AD]$/i.test(fullUrl.searchParams.get('C') || '')) {
        return res.redirect(301, '/')
    }
    // старые страницы пагинации «новых поступлений» ?new=N сворачиваем на главную:
    // новые авто индексируются через карточки, /cars/new и sitemap
    if (fullUrl.searchParams.has('new')) {
        fullUrl.searchParams.delete('new')
        const restQuery = fullUrl.searchParams.toString()
        return res.redirect(301, '/' + (restQuery ? `?${restQuery}` : ''))
    }
    // любой оставшийся query на главной — дубль, индексируем только чистый /
    const hasQuery = [...fullUrl.searchParams.keys()].length > 0
    const cacheKey = req.originalUrl
    const cachedHome = req.cacheBypass ? null : getCachedPage(cacheKey)
    if (cachedHome) {
        if (!cachedHome.fresh) refreshPageInBackground(req.app, {cacheKey, urlPath: cacheKey, handler: indexPage})
        sendCachedPage(req, res, cachedHome.entry)
        return res
    }

    const manifest = manifest_links['index.html']

    if (!manifest) return res.status(404).send('Vite manifest not found');

    const jsFiles = manifestImports(manifest)
    const js9 = manifest.file

    const cssFiles = collectCss(manifest_links, 'index.html')

    const allBrands = await A_car.getCarCount()
    // один и тот же блок марок с вкладками «Все / Новые / С пробегом»
    const topBrands = (key) => allBrands
        .filter(el => Number(el[key]) > 0)
        .sort((a, b) => Number(b[key]) - Number(a[key]))
        .slice(0, 20)
        .map(el => {
            const latBrand = brandSlug(el.name)
            const autoType = key === 'newCount' ? 'new' : key === 'usedCount' ? 'used' : ''
            return {
                name: el.name,
                latBrand,
                count: el[key],
                href: autoTypeHref(`/cars/${latBrand}`, autoType, el)
            }
        })
    const brandLists = {
        all: topBrands('count'),
        new: topBrands('newCount'),
        used: topBrands('usedCount')
    }
    const carCount = brandLists.all

    const latest = await A_car.getLatestCarArrivials()
    let carList = latest?.items || []
    // let carList = await GetListService.getSpecials() || []
    // единая вью-модель и разметка с каталогом: SSR-ссылки и alt в «Свежих поступлениях»
    carList = carList.length ? buildCarsView(carList) : []

    const [homeNewCars, homeUsedCars] = await Promise.all([
        GetListService.getList({autoType: 'new', limit: 4, offset: 0}),
        GetListService.getList({autoType: 'used', limit: 4, offset: 0})
    ]).catch(error => {
        console.error('Error loading home condition cars:', error.message)
        return [{items: []}, {items: []}]
    })
    const homeCars = {
        newCars: buildCarsView(homeNewCars.items || []),
        usedCars: buildCarsView(homeUsedCars.items || [])
    }

    // три случайных отзыва с пятью звёздами для блока внизу главной
    const mainReviews = await getRandomFiveStarReviews(3)

    // ссылки на городские страницы: без них новые разделы долго не попадают в индекс
    const cityLinks = await getCityLinks().catch(() => [])

    // сниппет главной: поисковики показывают цифры вместо «звоните по телефону»
    const stats = await A_car.getCatalogStats().catch(() => null)
    const priceRange = stats && Number(stats.priceFrom) > 0 && Number(stats.priceTo) > 0
        ? `, цены от ${formatPrice(stats.priceFrom)} до ${formatPrice(stats.priceTo)} ₽`
        : ''
    // города в описании — только те, для которых знаем предложный падеж,
    // иначе получится «в городе Казань»
    const citiesIn = cityLinks
        .map(link => CITY_PREPOSITIONAL[link.name])
        .filter(Boolean)
        .slice(0, 3)
    const citiesPhrase = citiesIn.length > 1
        ? `${citiesIn.slice(0, -1).join(', ')} и ${citiesIn[citiesIn.length - 1]}`
        : citiesIn[0] || ''
    const homeH1 = 'Автомобили с пробегом в автосалонах Автосеть.РФ'
    const homeCount = stats && Number(stats.count) > 0
        ? `${formatPrice(stats.count)} авто в наличии` : ''
    const title = homeCount ? `${homeH1}: ${homeCount}` : `${homeH1} — купить б/у авто`
    const description = homeCount
        ? `${homeH1}: ${homeCount}${priceRange}.`
            + (citiesPhrase
                ? ` Автосалоны в ${citiesPhrase}${citiesIn.length > 1 ? ', а также в других городах России.' : ' и других городах России.'}`
                : ' Автосалоны в разных городах России.')
            + ' Проверка юридической чистоты, кредит и трейд-ин. ☎ 8-800-500-11-56.'
        : `${homeH1}: проверенные автомобили с пробегом, кредит и трейд-ин. ☎ 8-800-500-11-56.`
    const keywords = 'купить авто с пробегом, б/у автомобили в автосалонах Автосеть.РФ'
        + (citiesIn.length ? `, авто с пробегом в ${citiesIn[0]}` : '')

    res.render('index', {
        jsFiles, js9,
        cssFiles,
        carCount,
        brandLists,
        carList,
        homeCars,
        mainReviews,
        cityLinks,
        title,
        description,
        keywords,
        // прочие query на главной — дубли, индексируем только чистый /
        robots: hasQuery ? 'noindex, follow' : 'index, follow'
    }, (error, html) => {
        if (error) {
            console.error('Error rendering index page:', error)
            if (!res.headersSent) res.status(500).send('Internal Server Error')
            return
        }
        const entry = setCachedPage(cacheKey, html)
        if (entry) {
            res.vary('Accept-Encoding')
            res.setHeader('ETag', entry.etag)
            res.setHeader('Cache-Control', HTML_CACHE_CONTROL)
        }
        res.type('html').send(html)
    })
    return res
}

/* ---------------- личные страницы городов: /kazan, /tver ---------------- */

const CITY_PAGE_CARS = 12
const CITY_PAGE_REVIEWS = 6
const DEALER_REVIEW_FIELDS = ['reviews_yandex', 'reviews_google', 'reviews_2gis', 'reviews_avito']

// Каждый город получает свою главную: локальный ассортимент, витрину города,
// дилерский центр с картой и отзывы. Полный каталог города живёт отдельно —
// /cars/<city>, поэтому здесь только первые CITY_PAGE_CARS машин.
async function cityPage(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()

    let city
    try {
        const context = await getLandingContext()
        city = context.cities.get(decodePath(req.params.city || '').toLowerCase())
    } catch (error) {
        console.error('Error resolving city page:', error)
        return next()
    }
    // это не город — отдаём путь статике и обработчику 404
    if (!city || city.count <= 0) return next()

    const canonicalPath = '/' + city.slug
    // /Tver, /tver/ и кириллические варианты — дубли адреса, канон один
    if (decodePath(req.path) !== canonicalPath) {
        const queryIndex = req.originalUrl.indexOf('?')
        const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex)
        return res.redirect(301, canonicalPath + query)
    }

    // query-параметры не меняют содержимое города, но меняют robots — такие запросы мимо кэша
    const cleanRequest = Object.keys(req.query).length === 0
    const cacheKey = canonicalPath
    if (cleanRequest && !req.cacheBypass) {
        const cachedCity = getCachedPage(cacheKey)
        if (cachedCity) {
            if (!cachedCity.fresh) {
                refreshPageInBackground(req.app, {
                    cacheKey, urlPath: canonicalPath, handler: cityPage, params: {city: city.slug},
                })
            }
            sendCachedPage(req, res, cachedCity.entry)
            return res
        }
    }

    const manifest = manifest_links['cars/index.html']
    if (!manifest) return res.status(404).send('Vite manifest not found')

    const jsFiles = manifestImports(manifest)
    const carsjs = manifest.file

    const cssFiles = collectCss(manifest_links, 'cars/index.html')
    const contacts = findChunk('_contacts-', '.js')
    const contactsCss = (contacts.css && contacts.css[0]) || ''

    try {
        const [stats, brandRows, cars, dealerRows] = await Promise.all([
            A_car.getCityCatalogStats(city.name).catch(() => null),
            A_car.getCityBrandCounts(city.name, 20).catch(() => []),
            A_car.getCityCars(city.name, CITY_PAGE_CARS).catch(() => ({items: [], totalCount: 0})),
            dealers.findAll({where: {city: city.name}, order: [['id', 'ASC']], raw: true}).catch(() => []),
        ])

        const dealerViews = dealerRows.map(buildDealerView).filter(Boolean)
        const reviewLinks = []
        for (const row of dealerRows) {
            for (const field of DEALER_REVIEW_FIELDS) {
                const href = String(row[field] || '').trim()
                if (href) reviewLinks.push(href)
            }
        }
        const cityReviews = await getCityReviews(reviewLinks, CITY_PAGE_REVIEWS).catch(() => [])

        const total = Number(cars.totalCount) || 0
        const priceFrom = Number(stats && stats.priceFrom) || 0
        const priceTo = Number(stats && stats.priceTo) || 0
        const yearFrom = Number(stats && stats.yearFrom) || 0
        const yearTo = Number(stats && stats.yearTo) || 0
        const newCount = Number(stats && stats.newCount) || Number(city.newCount) || 0
        const usedCount = Number(stats && stats.usedCount) || Number(city.usedCount) || 0
        const onlyNew = newCount > 0 && usedCount === 0
        const mixedStock = newCount > 0 && usedCount > 0

        const prepositional = cityIn(city.name)
        const countText = `${formatPrice(total)} ${pluralCars(total)}`
        const newCountText = `${formatPrice(newCount)} ${pluralNewCars(newCount)}`
        const usedCountText = `${formatPrice(usedCount)} ${pluralCars(usedCount)} с пробегом`
        const stockInPhrase = onlyNew
            ? `${newCountText} в наличии`
            : mixedStock
                ? `${countText} в наличии (${newCountText} и ${usedCountText})`
                : `${usedCountText} в наличии`
        const priceRange = priceFrom && priceTo
            ? `, цены от ${formatPrice(priceFrom)} до ${formatPrice(priceTo)} ₽`
            : priceFrom ? `, цены от ${formatPrice(priceFrom)} ₽` : ''
        const yearRange = yearFrom && yearTo
            ? yearFrom === yearTo ? `, ${yearFrom} г.в` : `, ${yearFrom}–${yearTo} г.в`
            : ''

        const h1 = onlyNew
            ? `Новые автомобили ${prepositional}`
            : mixedStock
                ? `Новые и подержанные автомобили ${prepositional}`
                : `Автомобили с пробегом ${prepositional}`
        const firstDealer = dealerViews[0] || null
        const dealerPhone = firstDealer && firstDealer.tels.length ? firstDealer.tels[0].value : ''
        // заголовок и описание повторяют H1 и ведут к тем же фактам, что на странице:
        // город, количество, цены, годы и адрес дилерского центра
        const title = total
            ? `${h1}: ${countText} в наличии${priceFrom ? ', цены от ' + formatPrice(priceFrom) + ' ₽' : ''} — автосалон Автосеть.РФ`
            : `${h1} — автосалон Автосеть.РФ`
        const description = total
            ? `Автосалон Автосеть.РФ ${prepositional}: ${stockInPhrase}${priceRange}${yearRange}.`
                + (firstDealer && firstDealer.addressText ? ` Адрес: ${firstDealer.addressText}.` : '')
                + ` ${onlyNew ? 'Проверка документов' : 'Проверка юридической чистоты'}, кредит и трейд-ин. ☎ 8-800-500-11-56.`
            : `Автосалон Автосеть.РФ ${prepositional}: `
                + `${onlyNew ? 'новые автомобили' : mixedStock ? 'новые и подержанные автомобили' : 'проверенные автомобили с пробегом'}, `
                + 'кредит и трейд-ин. ☎ 8-800-500-11-56.'

        const keywords = onlyNew
            ? `купить новый автомобиль ${prepositional}, автосалон ${city.name}, `
                + `новые автомобили ${city.name}, авто в наличии ${city.name}`
            : mixedStock
                ? `купить новый автомобиль и авто с пробегом ${prepositional}, автосалон ${city.name}, `
                    + `новые и подержанные автомобили ${city.name}, авто в наличии ${city.name}`
                : `купить авто с пробегом ${prepositional}, автосалон ${city.name}, `
                    + `автомобили с пробегом ${city.name}, авто в наличии ${city.name}`

        const carsView = buildCarsView(cars.items)
        const brandLinks = brandRows.map(row => {
            const brandSlugValue = brandSlug(row.name)
            const brandCount = Number(row.count) || 0
            const cityBrandKey = cityBrandPageKey(city.slug, brandSlugValue)
            return {
                name: row.name,
                // марка с достаточным числом машин ведёт в городской срез, тонкая — на общую страницу марки
                href: isCatalogPageVisible(cityBrandKey, brandCount, LANDING_INITIAL_MIN_CARS)
                    ? cityBrandKey
                    : `/cars/${brandSlugValue}`,
                count: brandCount,
            }
        })

        const cityBrandPromo = getCityBrandPromo(city.slug)
        let cityBrandLinks = null
        if (cityBrandPromo) {
            const visibleLinks = []
            for (const link of cityBrandPromo.links) {
                const row = brandRows.find(item => brandSlug(item.name) === link.brandSlug)
                let count = Number(row?.count) || 0
                if (!count) {
                    const probe = await GetListService.getList({brand: link.brandName, city: city.name, limit: 1, offset: 0}).catch(() => null)
                    count = Number(probe?.totalCount) || 0
                }
                if (count > 0 && isCatalogPageVisible(cityBrandPageKey(city.slug, link.brandSlug), count, LANDING_INITIAL_MIN_CARS)) {
                    visibleLinks.push({href: link.href, label: link.label, count})
                }
            }
            if (visibleLinks.length) cityBrandLinks = {title: cityBrandPromo.title, links: visibleLinks}
        }

        // кузова, КПП и ценовые срезы этого города — те же блоки, что на /cars/<город>
        const linkData = await getLandingLinkData().catch(() => null)
        const landingLinkBlocks = linkData
            ? buildLandingLinkBlocks({city: {slug: city.slug, name: city.name}}, linkData)
                .filter(block => block.title !== 'Другие города')
            : []

        const stockNote = onlyNew
            ? 'Все автомобили новые, без пробега, проходят проверку документов и предпродажную подготовку.'
            : mixedStock
                ? 'Новые автомобили продаются без пробега, а автомобили с пробегом проходят проверку и предпродажную подготовку.'
                : 'Все автомобили проходят проверку и предпродажную подготовку.'
        const vitrinaName = onlyNew
            ? `Новые автомобили ${prepositional} в наличии`
            : mixedStock
                ? `Новые и подержанные автомобили ${prepositional} в наличии`
                : `Автомобили с пробегом ${prepositional} в наличии`
        const introText = `В автосалоне Автосеть.РФ ${prepositional} ${stockInPhrase}${priceRange}${yearRange}. ${stockNote}`

        const brandNames = brandLinks.slice(0, 8).map(brand => brand.name).join(', ')
        const seoText1 = `Автосалон Автосеть.РФ ${prepositional} предлагает ${stockInPhrase}`
            + `${priceRange}${yearRange}. В наличии `
            + (brandNames ? `такие марки, как ${brandNames}` : 'популярные марки и модели')
            + '. Мы помогаем выбрать автомобиль под бюджет и оформить сделку в день обращения: '
            + 'можно купить за наличные, в кредит или по программе трейд-ин — '
            + 'старый автомобиль примем в зачёт стоимости нового.'
        const seoText2 = (onlyNew
            ? 'Новые автомобили продаются без пробега и проходят проверку документов и предпродажную подготовку. '
            : mixedStock
                ? 'Новые автомобили продаются без пробега, а каждый автомобиль с пробегом проходит '
                    + 'юридическую проверку, комплексную диагностику и предпродажную подготовку. '
                : 'Каждый автомобиль в каталоге проходит юридическую проверку, комплексную диагностику '
                    + 'и предпродажную подготовку. ')
            + `Приезжайте в дилерский центр ${prepositional}, чтобы осмотреть автомобиль и оформить сделку`
            + (dealerPhone ? `, или позвоните по телефону ${dealerPhone}` : '')
            + '. Полный каталог с фильтрами по марке, кузову, коробке передач и цене доступен на отдельной странице.'

        const faqStockSummary = onlyNew
            ? `${newCountText} в наличии${priceRange}${yearRange}. `
                + 'Каждый автомобиль новый, без пробега, проходит проверку документов и предпродажную подготовку.'
            : mixedStock
                ? `${countText} в наличии (${newCountText} и ${usedCountText})${priceRange}${yearRange}. `
                    + 'Новые автомобили продаются без пробега, а автомобили с пробегом проходят '
                    + 'юридическую проверку и диагностику.'
                : `${usedCountText} в наличии${priceRange}${yearRange}. `
                    + 'Каждый автомобиль перед продажей проходит юридическую проверку и диагностику.'
        const faqCheckQuestion = onlyNew
            ? `Как проверяют новые автомобили ${prepositional}?`
            : mixedStock
                ? `Как проверяют автомобили перед продажей ${prepositional}?`
                : `Как проверяют автомобили с пробегом ${prepositional}?`
        const faqCheckSummary = onlyNew
            ? 'Перед продажей новые автомобили проходят проверку документов и предпродажную подготовку. '
            : mixedStock
                ? 'Новые автомобили проходят проверку документов и предпродажную подготовку, а автомобили '
                    + 'с пробегом — юридическую проверку документов и истории, комплексную диагностику '
                    + 'и предпродажную подготовку. '
                : 'Перед продажей каждый автомобиль проходит юридическую проверку документов и истории, '
                    + 'комплексную диагностику и предпродажную подготовку. '
        const faqItems = [
            {
                question: `Почему выбирают Автосеть.РФ ${prepositional}?`,
                answer: `В автосалоне Автосеть.РФ ${prepositional} ${faqStockSummary} `
                    + 'Здесь можно осмотреть автомобиль, сравнить комплектации и оформить покупку на месте: '
                    + 'за наличные, в кредит или по трейд-ин.',
            },
            {
                question: `Доступен ли автокредит ${prepositional}?`,
                answer: 'Да, автомобили из каталога можно купить в кредит или рассрочку, а также за наличные. '
                    + 'Мы сотрудничаем с несколькими банками-партнёрами, поэтому поможем подобрать подходящую '
                    + 'программу, рассчитать ежемесячный платёж и подготовить документы. '
                    + 'Для покупки также доступна программа трейд-ин.',
            },
            {
                question: faqCheckQuestion,
                answer: faqCheckSummary
                    + 'При осмотре в дилерском центре можно задать специалистам вопросы о состоянии машины '
                    + 'и комплектации'
                    + (dealerPhone ? `, а также записаться на осмотр по телефону ${dealerPhone}` : '')
                    + '.',
            },
        ]
        const faqSchemaJson = buildFaqSchema(faqItems)

        const allCityLinks = await getCityLinks().catch(() => [])
        const otherCities = allCityLinks.filter((link) => link.slug !== city.slug)
        const citySlugs = Object.fromEntries(allCityLinks.map((link) => [link.name, link.slug]))

        const canonicalUrl = `${SITE_ORIGIN}${canonicalPath}`
        // query-параметры не меняют выборку города: такие адреса не индексируем
        const robots = Object.keys(req.query).length ? 'noindex, follow' : 'index, follow'

        const breadcrumbSchemaJson = buildBreadcrumbSchema([
            {name: 'Главная', url: `${SCHEMA_SITE}/`},
            {name: city.name, url: canonicalUrl},
        ])
        const carsSchemaJson = carsView.length
            ? buildCarsSchema(cars.items, {
                totalCount: total,
                name: h1,
                path: canonicalPath,
                stats: {totalCount: total, lowPrice: priceFrom, highPrice: priceTo},
            })
            : ''
        const dealerSchemas = dealerViews.slice(0, 3).map(buildDealerSchema)
        // несколько точек города показываем одной картой, как на главной
        const cityMapSrc = dealerRows.length > 1 ? buildCityDealersMapSrc(dealerRows) : ''

        res.render('city', {
            jsFiles,
            carsjs,
            cssFiles,
            contactsCss,
            city,
            citySlug: city.slug,
            cityName: city.name,
            citySlugs,
            prepositional,
            h1,
            introText,
            title,
            description,
            keywords,
            canonicalUrl,
            robots,
            carsView,
            total,
            countText,
            vitrinaName,
            brandLinks,
            cityBrandLinks,
            landingLinkBlocks,
            dealerViews,
            cityMapSrc,
            cityReviews,
            otherCities,
            seoText1,
            seoText2,
            faqItems,
            faqSchemaJson,
            breadcrumbSchemaJson,
            carsSchemaJson,
            dealerSchemas,
        }, (error, html) => {
            if (error) {
                console.error('Error rendering city page:', error)
                if (!res.headersSent) res.status(500).send('Internal Server Error')
                return
            }
            const entry = cleanRequest ? setCachedPage(cacheKey, html) : null
            if (entry) {
                res.vary('Accept-Encoding')
                res.setHeader('ETag', entry.etag)
                res.setHeader('Cache-Control', HTML_CACHE_CONTROL)
            }
            res.type('html').send(html)
        })
    } catch (error) {
        console.error('Error rendering city page:', error)
        res.status(500).send('Internal Server Error')
    }

    return res
}

async function carsList(req, res, next) {
    const pageNumber = Number(req.params.number) || 0

    const manifest = manifest_links['cars/index.html']
    if (!manifest) return res.status(404).send('Vite manifest not found');

    const jsFiles = manifestImports(manifest)
    const carsjs = manifest.file

    const cssFiles = collectCss(manifest_links, 'cars/index.html')

    const allBrands = await A_car.getCarCount()
    const brandBySlug = new Map()
    allBrands.forEach(el => {
        if (el.name) brandBySlug.set(brandSlug(el.name), el.name)
    })

    const q = (key) => typeof req.query[key] === 'string' ? req.query[key].trim() : ''
    const rawBrand = typeof req.params.brand === 'string' ? req.params.brand : ''
    const rawModel = typeof req.params.model === 'string' ? req.params.model : ''
    const rawCity = typeof req.params.city === 'string' ? req.params.city : ''
    const pagePrefix = `/cars${pageNumber > 0 ? '/' + pageNumber : ''}`

    // тип авто канонически живёт в пути; старую ссылку ?autoType=... переводим на путь 301 ниже
    const rawAutoType = typeof req.params.autoType === 'string' ? req.params.autoType : ''
    let autoTypeValue = rawAutoType === 'new' || rawAutoType === 'used' ? rawAutoType : ''
    const queryAutoType = q('autoType')
    if (!autoTypeValue && (queryAutoType === 'new' || queryAutoType === 'used')) autoTypeValue = queryAutoType
    // ранние редиректы (модель/город) должны сохранять тип авто — он теперь часть канона
    const autoTypeSuffix = autoTypeValue ? '/' + autoTypeValue : ''

    // обратная канонизация матрицы: набор фильтров, совпавший с посадочной, живёт в ЧПУ
    if (pageNumber === 0 && !rawBrand && !rawModel && !rawCity) {
        const landingUrl = await matchLandingQuery(req.query).catch(() => null)
        if (landingUrl) return redirectCars(res, req, landingUrl, LANDING_FILTER_KEYS)
    }

    // бренд канонически живёт в пути: /cars?brand=kia → /cars/kia
    let brandCanonical = ''
    let brandDbName = ''
    const sourceBrand = rawBrand || q('brand')
    if (sourceBrand) {
        brandCanonical = brandSlug(sourceBrand)
        brandDbName = brandBySlug.get(brandCanonical) || ''
        // бренда нет в каталоге — не плодим пустую страницу
        if (!brandDbName) {
            // старый адрес карточки /cars/<модель>/<числовой id>/: 410, а не редирект в каталог
            if (rawModel && /^\d+$/.test(rawModel)) return sendGone(res, pageAssets())
            return redirectCars(res, req, '/cars', ['brand', 'modelId', 'model'])
        }
    }

    // модели бренда: кластеры нужны и для адресов, и для перелинковки
    let modelIndex = null
    const getModelIndex = async () => {
        if (!modelIndex && brandDbName) modelIndex = buildModelClusters(await A_car.getModelCounts(brandDbName))
        return modelIndex
    }

    // модель канонически живёт в пути: /cars/kia?modelId=... → /cars/kia/rio
    let cluster = null
    // тонкая модель остаётся фильтром в query — её имя нужно для title страницы бренда
    let queryModelLabel = ''
    if (rawModel) {
        cluster = findCluster(await getModelIndex(), rawModel)
        if (!cluster) {
            // «марка/город» — старый порядок сегментов: канон живёт городом вперёд
            const ctx = await getLandingContext().catch(() => null)
            const cityMatch = ctx ? ctx.cities.get(catalogSlug(rawModel)) : null
            if (cityMatch && brandDbName) {
                const brandCities = await A_car.getBrandCityCounts(brandDbName).catch(() => [])
                const entry = brandCities.find(row => String(row.city || '').toUpperCase() === cityMatch.name.toUpperCase())
                if (entry && isCatalogPageVisible(cityBrandPageKey(cityMatch.slug, brandCanonical), entry.count, LANDING_INITIAL_MIN_CARS)) {
                    return redirectCars(
                        res, req,
                        `${pagePrefix}/${cityMatch.slug}/${brandCanonical}${autoTypeSuffix}`,
                        ['brand', 'modelId', 'model', 'city']
                    )
                }
            }
            // такой модели у бренда нет — это не посадочная, возвращаем на бренд
            return redirectCars(res, req, `${pagePrefix}/${brandCanonical}${autoTypeSuffix}`, ['brand', 'modelId', 'model'])
        }
        // тонкая модель: отдельная посадочная только размывала бы индекс
        if (!isCatalogPageVisible(`/cars/${brandCanonical}/${cluster.slug}`, cluster.count, MODEL_INITIAL_MIN_CARS)) {
            return redirectCars(res, req, `${pagePrefix}/${brandCanonical}${autoTypeSuffix}`, ['brand', 'modelId', 'model'])
        }
    } else if (brandDbName) {
        const queryModelId = q('modelId')
        let modelName = q('model')
        if (queryModelId) {
            const section = await A_car.getSectionInfo(queryModelId).catch(() => null)
            if (section && section.model) modelName = section.model
        }
        if (modelName) {
            const target = findCluster(await getModelIndex(), modelName)
            if (target && isCatalogPageVisible(`/cars/${brandCanonical}/${target.slug}`, target.count, MODEL_INITIAL_MIN_CARS)) {
                return redirectCars(res, req, `${pagePrefix}/${brandCanonical}/${target.slug}${autoTypeSuffix}`, ['brand', 'modelId', 'model'])
            }
            // подпись в title — только если модель реально фильтрует список (по section id)
            if (target && queryModelId) queryModelLabel = target.display
        }
    }

    // город канонически живёт в пути: /cars/kia/rio?city=Казань → /cars/kia/rio/kazan
    let cityIndex = null
    const getCityIndex = async () => {
        if (!cityIndex && cluster) cityIndex = clusterCityCounts(await A_car.getModelCityCounts(brandDbName), cluster)
        return cityIndex
    }

    let citySlug = ''
    let cityName = ''
    const queryCityRaw = q('city')
    // «Все» — это отсутствие фильтра по городу, а не город: такой адрес не канон
    const queryCity = queryCityRaw === 'Все' ? '' : queryCityRaw
    // в адресе город латиницей: ?city=kazan → «Казань» для фильтра, подписи и запроса к базе
    let cityQuery = null
    if (queryCity) {
        const ctx = await getLandingContext().catch(() => null)
        cityQuery = ctx ? ctx.cities.get(catalogSlug(queryCity)) || null : null
    }
    if (rawCity) {
        const city = cluster ? (await getCityIndex()).get(catalogSlug(rawCity)) : null
        // город неизвестен — возможно, это карточка авто со старым linkId
        if (!city) {
            if (pageNumber > 0) return redirectCars(res, req, `${pagePrefix}/${brandCanonical}/${cluster.slug}${autoTypeSuffix}`, ['brand', 'modelId', 'model', 'city'])
            return next()
        }
        // в городе мало машин на отдельную посадочную — ведём на страницу модели
        if (!isCatalogPageVisible(cityModelPageKey(brandCanonical, cluster.slug, city.slug), city.count, LANDING_INITIAL_MIN_CARS)) {
            return redirectCars(res, req, `${pagePrefix}/${brandCanonical}/${cluster.slug}${autoTypeSuffix}`, ['brand', 'modelId', 'model', 'city'])
        }
        citySlug = city.slug
        cityName = city.name
    } else if (queryCity && cluster) {
        const city = (await getCityIndex()).get(catalogSlug(queryCity))
        if (city && isCatalogPageVisible(cityModelPageKey(brandCanonical, cluster.slug, city.slug), city.count, LANDING_INITIAL_MIN_CARS)) {
            return redirectCars(res, req, `${pagePrefix}/${brandCanonical}/${cluster.slug}/${city.slug}${autoTypeSuffix}`, ['brand', 'modelId', 'model', 'city'])
        }
    } else if (queryCity && brandDbName) {
        // марка + город в query: канон — городской срез марки
        const ctx = await getLandingContext().catch(() => null)
        const city = ctx ? ctx.cities.get(catalogSlug(queryCity)) : null
        if (city) {
            const brandCities = await A_car.getBrandCityCounts(brandDbName).catch(() => [])
            const entry = brandCities.find(row => String(row.city || '').toUpperCase() === city.name.toUpperCase())
            if (entry && isCatalogPageVisible(cityBrandPageKey(city.slug, brandCanonical), entry.count, LANDING_INITIAL_MIN_CARS)) {
                return redirectCars(res, req, `${pagePrefix}/${city.slug}/${brandCanonical}${autoTypeSuffix}`, ['brand', 'city', 'modelId', 'model'])
            }
        }
    }

    // один 301 на канон: /cars/0 → /cars, /cars/Kia → /cars/kia, /cars/kia/ → /cars/kia
    const modelSlugValue = cluster ? cluster.slug : ''
    const pathTail = (brandCanonical ? '/' + brandCanonical : '')
        + (modelSlugValue ? '/' + modelSlugValue : '')
        + (citySlug ? '/' + citySlug : '')
    // страница без типа — родитель для canonical, когда срез типа совпадает с ней
    const parentFirstPagePath = '/cars' + pathTail
    const firstPagePath = parentFirstPagePath + (autoTypeValue ? '/' + autoTypeValue : '')
    const canonicalPath = pagePrefix + pathTail + (autoTypeValue ? '/' + autoTypeValue : '')
    const dropKeys = ['brand']
    if (cluster) dropKeys.push('modelId', 'model')
    if (citySlug || queryCityRaw === 'Все') dropKeys.push('city')
    // невалидный или дублирующий autoType из query тоже уходит при канонизации
    if (queryAutoType) dropKeys.push('autoType')
    const duplicatePathQuery = dropKeys.some(key => req.query[key] !== undefined)
    if (req.path !== canonicalPath || duplicatePathQuery) return redirectCars(res, req, canonicalPath, dropKeys)

    // кириллица в query-городе — дубль канона: /cars?city=Казань → /cars?city=kazan
    if (cityQuery && !citySlug && queryCityRaw !== cityQuery.slug) {
        const params = new URLSearchParams()
        for (const [key, value] of Object.entries(req.query)) {
            if (key === 'city' || value === undefined || value === '') continue
            params.set(key, Array.isArray(value) ? value.join(',') : value)
        }
        params.set('city', cityQuery.slug)
        return res.redirect(301, canonicalPath + '?' + params.toString())
    }

    const carCount = allBrands.slice(0, 20)
    carCount.forEach(el => {
        el.latBrand = brandSlug(el.name)
    })

    // те же параметры, что клиент отправляет в /api/getList
    const filters = {}
    for (const key of CARS_FILTER_KEYS) {
        if (req.query[key] !== undefined && req.query[key] !== '') filters[key] = req.query[key]
    }
    delete filters.brand
    // тип авто берём из пути, query-значение здесь уже не используется
    if (autoTypeValue) filters.autoType = autoTypeValue
    else delete filters.autoType
    if (filters.city === 'Все') delete filters.city
    if (cluster) delete filters.modelId
    if (cityName) filters.city = cityName
    else if (cityQuery) filters.city = cityQuery.name
    const brandFilter = brandDbName
    // витрина по умолчанию — «Цена по возрастанию»; адрес может задать обратный порядок
    if (filters.priceOrder === undefined) filters.priceOrder = 'false'

    const {carList, split, pageTotal} = await loadCarsPageList(filters, {
        brand: brandFilter,
        models: cluster ? cluster.models : null,
        pageNumber,
        autoType: autoTypeValue
    })

    // тонкий срез типа авто (меньше порога) — не отдельная страница: отдаём вес родителю без типа
    if (autoTypeValue && !isCatalogPageVisible(autoTypePageKey(parentFirstPagePath, autoTypeValue), carList.totalCount, LANDING_INITIAL_MIN_CARS)) {
        return redirectCars(res, req, parentFirstPagePath, [...dropKeys, 'autoType'])
    }

    // тип в пути, но срез совпадает с родителем (например, новых авто ещё нет):
    // такой адрес не индексируем и канонизируем на страницу без типа
    let autoTypeIdentical = false
    if (autoTypeValue) {
        const baseFilters = {...filters}
        delete baseFilters.autoType
        const baseList = await GetListService.getList({
            ...baseFilters,
            ...(cluster ? {models: cluster.models} : {}),
            brand: brandFilter,
            offset: 0,
            limit: 1
        })
        autoTypeIdentical = (baseList.totalCount || 0) === (carList.totalCount || 0)
    }

    const carsView = buildCarsView(carList.items)
    const isModelPage = Boolean(cluster)
    const isCityPage = Boolean(citySlug)
    // сортировка — не фильтр: дефолтный priceOrder не прячет блок марок
    const filterActive = Boolean(brandFilter || isModelPage
        || Object.keys(filters).some(key => key !== 'priceOrder'))
    const autoType = autoTypeValue
    const linkAutoType = autoTypeValue && !autoTypeIdentical ? autoTypeValue : ''
    const carCondition = autoType === 'new' ? 'новые' : 'с пробегом'

    let vitrinaName = autoType === 'new' ? 'Новые автомобили' : autoType === 'used' ? 'Автомобили с пробегом' : 'Автомобили'
    if (isModelPage) {
        vitrinaName = `${brandFilter} ${cluster.display} ${carCondition}${isCityPage ? ' ' + cityIn(cityName) : ''}`
    } else if (brandFilter) {
        vitrinaName = (autoType === 'new' ? 'Новые автомобили ' : autoType === 'used' ? 'Автомобили с пробегом ' : 'Автомобили ') + brandFilter
    }

    const pagerTail = (brandCanonical ? `/${brandCanonical}` : '')
        + (modelSlugValue ? `/${modelSlugValue}` : '')
        + (citySlug ? `/${citySlug}` : '')
        + (linkAutoType ? `/${linkAutoType}` : '')
    let page = ''
    const ssr_page_total = pageTotal
    // старая постраничная нумерация за пределами выборки (/cars/105, /cars/214774):
    // пустая 200-страница копила бы мусор в индексе — отдаём 410
    if (pageNumber > 0 && pageNumber >= ssr_page_total) return sendGone(res, pageAssets())
    if (carList.items.length) {
        for (let i = 1; i <= ssr_page_total; i++) {
            const href = i === 1 ? `/cars${pagerTail}` : `/cars/${i - 1}${pagerTail}`
            page += `<a href="${href}">${i}</a><span> | </span>`;
        }
    }

    const pageSuffix = pageNumber > 0 ? ` — страница ${pageNumber + 1}` : ''
    const descriptionSuffix = pageNumber > 0 ? ` Страница ${pageNumber + 1}.` : ''
    const schemaStats = await GetListService.getListStats({
        ...filters,
        ...(cluster ? {models: cluster.models} : {}),
        brand: brandFilter,
    }).catch(() => null)
    const metaCondition = stockCondition(schemaStats, autoType)
    const yearPhrase = yearFilterPhrase(filters)
    const yearPart = yearPhrase ? ` ${yearPhrase}` : ''
    const priceRange = statsPriceRange(schemaStats)
    const priceFromText = statsPriceFrom(schemaStats)
    const pricePart = priceFromText ? `, ${priceFromText}` : ''
    const yearRange = yearPhrase ? '' : statsYearRange(schemaStats)
    const countText = `${formatPrice(carList.totalCount)} ${pluralCars(carList.totalCount)}`
    let title
    let description
    if (isModelPage) {
        const model = `${brandFilter} ${cluster.display}`
        const where = isCityPage ? ' ' + cityIn(cityName) : ''
        const base = `${model}${yearPart}`
        const titleSubject = metaCondition === 'new'
            ? `новые ${base}${where}`
            : metaCondition === 'mixed'
                ? `${base}${where}`
                : `${base} с пробегом${where}`
        const titleTail = metaCondition === 'mixed' ? ' — новые и с пробегом' : ''
        title = `Купить ${titleSubject}: ${formatPrice(carList.totalCount)} авто${pricePart}${titleTail}`
        const descSubject = metaCondition === 'new'
            ? `Новые ${base}${where}`
            : metaCondition === 'mixed'
                ? `Новые и подержанные ${base}${where}`
                : `${base} с пробегом${where}`
        description = `${descSubject}: ${countText} в наличии${priceRange}${yearRange}. Проверенные авто в автосалоне Автосеть.РФ. ☎ 8-800-500-11-56.`
    } else if (brandFilter) {
        // модель и город могли остаться фильтрами в query — добавляем их в title, если распознаны
        const modelLabel = cluster ? cluster.display : queryModelLabel
        const cityLabel = cityName || (cityQuery ? cityQuery.name : '')
        const modelPart = modelLabel ? ` ${modelLabel}` : ''
        const cityPart = cityLabel ? ' ' + cityIn(cityLabel) : ''
        const base = `${brandFilter}${modelPart}${yearPart}`
        const titleSubject = metaCondition === 'new'
            ? `новые ${base}${cityPart}`
            : metaCondition === 'mixed'
                ? `${base}${cityPart}`
                : `${base} с пробегом${cityPart}`
        const titleTail = metaCondition === 'mixed' ? ' — новые и с пробегом' : ''
        title = `Купить ${titleSubject}: ${formatPrice(carList.totalCount)} авто${pricePart}${titleTail}`
        const descSubject = metaCondition === 'new'
            ? `Новые ${base}${cityPart}`
            : metaCondition === 'mixed'
                ? `Новые и подержанные ${base}${cityPart}`
                : `${base} с пробегом${cityPart}`
        description = `${descSubject}: ${countText} в наличии${priceRange}${yearRange}. Проверенные автомобили в автосалоне Автосеть.РФ. ☎ 8-800-500-11-56.`
    } else if (autoType === 'new') {
        title = `Купить новые автомобили в Казани и России: ${formatPrice(carList.totalCount)} авто${pricePart} - Автосеть.РФ`
        description = `Новые автомобили в Казани и других городах России: ${countText} в наличии${priceRange}${yearRange}. ✔ Новые авто в автосалонах Автосеть.РФ — проверка, кредит, обмен. ☎ 8-800-500-11-56.`
    } else if (autoType === 'used') {
        title = `Купить авто с пробегом (БУ) в Казани и России: ${formatPrice(carList.totalCount)} авто${pricePart} - Автосеть.РФ`
        description = `Автомобили с пробегом в Казани и других городах России: ${countText} в наличии${priceRange}${yearRange}. ✔ Иномарки и Lada, большой выбор марок и моделей б/у в автосалонах Автосеть.РФ — проверка, кредит, обмен. ☎ 8-800-500-11-56.`
    } else {
        title = `Купить автомобили с пробегом и новые в Казани и России: ${formatPrice(carList.totalCount)} авто${pricePart} - Автосеть.РФ`
        description = `Все автомобили в Казани и других городах России: ${countText} в наличии${priceRange}${yearRange}. ✔ Автомобили с пробегом и новые в автосалонах Автосеть.РФ — проверка, кредит, обмен. ☎ 8-800-500-11-56.`
    }
    title = title.replace(/\.$/, '') + pageSuffix
    description += descriptionSuffix

    // перелинковка: бренд → модели, модель → города и другие модели бренда
    const baseBrandUrl = brandCanonical ? `/cars/${brandCanonical}` : '/cars'
    // на странице типа ведём по модели/городу внутрь того же среза и показываем его количество
    const linkCount = (item) => autoTypeValue
        ? Number(item[autoType === 'new' ? 'newCount' : 'usedCount']) || 0
        : item.count
    const linkFits = (item, basePath) => !autoTypeValue
        || isCatalogPageVisible(autoTypePageKey(basePath, autoTypeValue), linkCount(item), LANDING_INITIAL_MIN_CARS)
    let modelLinks = []
    let cityLinks = []
    if (brandCanonical && !isModelPage) {
        modelLinks = [...(await getModelIndex()).clusters.values()]
            .filter(item => isCatalogPageVisible(`/cars/${brandCanonical}/${item.slug}`, item.count, MODEL_INITIAL_MIN_CARS) && linkFits(item, `/cars/${brandCanonical}/${item.slug}`))
            .sort((a, b) => linkCount(b) - linkCount(a))
            .slice(0, 30)
            .map(item => ({
                href: autoTypeHref(`${baseBrandUrl}/${item.slug}`, linkAutoType, item),
                label: item.display,
                name: `${brandFilter} ${item.display}`,
                count: linkCount(item)
            }))
        // города, где есть марка: ведут в городской срез «город/марка»
        const brandCities = await A_car.getBrandCityCounts(brandDbName).catch(() => [])
        cityLinks = brandCities
            .map(row => ({
                slug: catalogSlug(row.city),
                name: String(row.city || ''),
                count: Number(row.count) || 0,
                newCount: Number(row.newCount) || 0,
                usedCount: Number(row.usedCount) || 0
            }))
            .filter(item => item.slug && isCatalogPageVisible(cityBrandPageKey(item.slug, brandCanonical), item.count, LANDING_INITIAL_MIN_CARS) && linkFits(item, `/cars/${item.slug}/${brandCanonical}`))
            .sort((a, b) => linkCount(b) - linkCount(a))
            .slice(0, 20)
            .map(item => ({
                href: autoTypeHref(`/cars/${item.slug}/${brandCanonical}`, linkAutoType, item),
                label: item.name,
                name: item.name,
                count: linkCount(item)
            }))
    } else if (isModelPage) {
        modelLinks = [...(await getModelIndex()).clusters.values()]
            .filter(item => isCatalogPageVisible(`/cars/${brandCanonical}/${item.slug}`, item.count, MODEL_INITIAL_MIN_CARS) && item.slug !== cluster.slug && linkFits(item, `/cars/${brandCanonical}/${item.slug}`))
            .sort((a, b) => linkCount(b) - linkCount(a))
            .slice(0, 12)
            .map(item => ({
                href: autoTypeHref(`${baseBrandUrl}/${item.slug}`, linkAutoType, item),
                label: item.display,
                name: `${brandFilter} ${item.display}`,
                count: linkCount(item)
            }))
        cityLinks = [...(await getCityIndex()).values()]
            .filter(item => isCatalogPageVisible(cityModelPageKey(brandCanonical, cluster.slug, item.slug), item.count, LANDING_INITIAL_MIN_CARS) && item.slug !== citySlug && linkFits(item, `/cars/${brandCanonical}/${cluster.slug}/${item.slug}`))
            .sort((a, b) => linkCount(b) - linkCount(a))
            .slice(0, 16)
            .map(item => ({
                href: autoTypeHref(`${baseBrandUrl}/${cluster.slug}/${item.slug}`, linkAutoType, item),
                label: item.name,
                name: item.name,
                count: linkCount(item)
            }))
    }

    let vitrinaIntro = ''
    if (isModelPage) {
        const where = isCityPage ? ' ' + cityIn(cityName) : ''
        const priceFrom = Number(schemaStats && schemaStats.lowPrice) || Number(cluster.priceFrom) || 0
        const price = priceFrom ? ` по цене от ${formatPrice(priceFrom)} ₽` : ''
        vitrinaIntro = `${brandFilter} ${cluster.display} ${carCondition}${where}: ${carList.totalCount} проверенных автомобилей${price}. Цены, фото и характеристики — в каталоге Автосеть.РФ.`
    }

    // страницы 2+ — продолжение серии: canonical ведём на первую страницу и не индексируем их сами,
    // но оставляем follow, чтобы краулер доходил до карточек
    const isPaged = pageNumber > 0
    // срез типа, совпавший с родителем, канонизируем на родителя: сам он не индексируется
    const canonicalUrl = `${SITE_ORIGIN}${autoTypeIdentical ? parentFirstPagePath : (isPaged ? firstPagePath : canonicalPath)}`
    // фильтровые адреса не индексируем, но ссылки внутри оставляем проходимыми
    const pathQueryKeys = new Set(['brand'])
    if (cluster) {
        pathQueryKeys.add('modelId')
        pathQueryKeys.add('model')
    }
    if (citySlug) pathQueryKeys.add('city')
    const filterQuery = CARS_FILTER_KEYS.some(key => !pathQueryKeys.has(key) && req.query[key] !== undefined && req.query[key] !== '')
    // пустая витрина (например, бренд без авто) не должна попадать в индекс
    const isEmpty = !(Number(carList.totalCount) > 0)
    const robots = filterQuery || isPaged || autoTypeIdentical || isEmpty ? 'noindex, follow' : 'index, follow'

    // ссылка с городской страницы модели на общий срез «город/бренд»
    let cityBrandBackLink = null
    if (isModelPage && isCityPage && !autoTypeValue && !isPaged && !filterQuery && brandCanonical && citySlug && cityName) {
        const cityBrandProbe = await GetListService.getList({brand: brandFilter, city: cityName, offset: 0, limit: 1}).catch(() => null)
        const cityBrandCount = Number(cityBrandProbe?.totalCount) || 0
        if (cityBrandCount > 0 && isCatalogPageVisible(cityBrandPageKey(citySlug, brandCanonical), cityBrandCount, LANDING_INITIAL_MIN_CARS)) {
            cityBrandBackLink = {
                href: `/cars/${citySlug}/${brandCanonical}`,
                title: `Все модели ${brandFilter} ${cityIn(cityName)}`,
                label: `${brandFilter} ${cityIn(cityName)}`,
                count: cityBrandCount,
            }
        }
    }

    const ssr_brandSearch = brandDbName
    const carsSSRJson = buildCarsSSRJson(carList, split, ssr_page_total)

    const carsSchemaJson = buildCarsSchema(carList.items, {
        totalCount: carList.totalCount,
        brand: brandCanonical,
        model: modelSlugValue,
        city: citySlug,
        page: pageNumber,
        brandName: brandFilter,
        modelName: cluster ? cluster.display : '',
        cityName,
        stats: schemaStats,
    })

    const breadcrumbItems = [
        {name: 'Главная', url: `${SCHEMA_SITE}/`},
        {name: 'Автомобили', url: `${SCHEMA_SITE}/cars`},
    ]
    if (brandCanonical) {
        breadcrumbItems.push({name: brandFilter || brandCanonical, url: `${SCHEMA_SITE}/cars/${brandCanonical}`})
    }
    if (isModelPage) {
        breadcrumbItems.push({
            name: `${cluster.display} ${carCondition}`,
            url: `${SCHEMA_SITE}/cars/${brandCanonical}/${modelSlugValue}`
        })
    }
    if (isCityPage) {
        breadcrumbItems.push({
            name: cityName,
            url: `${SCHEMA_SITE}/cars/${brandCanonical}/${modelSlugValue}/${citySlug}`
        })
    }
    const breadcrumbSchemaJson = buildBreadcrumbSchema(breadcrumbItems)

    // сохранённый пользователем вид витрины, чтобы SSR сразу рисовал нужную сетку
    const viewMatch = /(?:^|;\s*)TYPE_VIEW=(dot8|dot4|dot1)/.exec(req.headers.cookie || '')
    const viewClass = viewMatch ? viewMatch[1] : 'dot8'

    res.render('cars', {
        jsFiles,
        carsjs,
        cssFiles,
        carCount,
        carList,
        carsView,
        splitCars: split,
        carsSSRJson,
        carsSchemaJson,
        breadcrumbSchemaJson,
        vitrinaName,
        vitrinaIntro,
        filterActive,
        viewClass,
        priceOrder: filters.priceOrder === 'true',
        autoType,
        page,
        brand: brandCanonical,
        brandName: brandFilter,
        modelSlug: modelSlugValue,
        modelName: cluster ? cluster.display : '',
        citySlug,
        cityName,
        citySlugs: cityName ? await getCitySlugMap() : {},
        modelLinks,
        cityLinks,
        cityBrandBackLink,
        cityLinksTitle: brandCanonical && !isModelPage ? `${brandFilter} в городах` : '',
        modelLinksTitle: '',
        landingCrumbs: [],
        landingLinkBlocks: [],
        landingJson: 'null',
        ssr_page: pageNumber, ssr_page_total, ssr_brandSearch, ssr_brandSlug: brandCanonical,
        ssr_modelSlug: modelSlugValue, ssr_modelName: cluster ? cluster.display : '',
        ssr_citySlug: citySlug, ssr_cityName: cityName, ssr_autoType: autoTypeValue,
        ssr_cityFilterName: cityName || (cityQuery ? cityQuery.name : ''),
        ssrModelsJson: JSON.stringify(cluster ? cluster.models : []).replaceAll('<', '\\u003c'),
        title, description, canonicalUrl, robots
    })
    return res
}

const CARS_FILTER_KEYS = [
    'brand', 'modelId', 'city', 'color', 'gearboxType', 'engineType', 'bodyType', 'wheelType',
    'driveType', 'engineCapacity', 'yearReleasedFrom', 'yearReleasedTo',
    'priceFrom', 'priceTo', 'milleageFrom', 'milleageTo', 'priceOrder', 'autoType'
]

// фильтры, которые в матрице выражены сегментами пути
const LANDING_FILTER_KEYS = ['city', 'bodyType', 'gearboxType', 'priceFrom', 'priceTo']
const LANDING_FILTER_SET = new Set(LANDING_FILTER_KEYS)

// разбор матричного ЧПУ и отдача страницы; если путь не наш — отдаём следующему обработчику
async function carsLanding(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    let landing
    try {
        landing = await parseLanding(req)
    } catch (error) {
        console.error('Error parsing landing:', error)
        return next()
    }
    if (!landing) return next()
    // слеш на конце матричных ЧПУ — дубль адреса, канон без него
    if (req.path.length > 1 && req.path.endsWith('/')) {
        return res.redirect(301, req.path.replace(/\/+$/, '') + req.originalUrl.slice(req.path.length))
    }
    if (landing.notFound) {
        if (!res.headersSent) res.status(404).render('404', {confirm: '', ...pageAssets()})
        return
    }
    if (landing.redirect) return res.redirect(301, landing.redirect + req.originalUrl.slice(req.path.length))
    try {
        return await renderCarsLanding(res, req, landing)
    } catch (error) {
        console.error('Error rendering cars landing:', error)
        return next()
    }
}

async function renderCarsLanding(res, req, landing) {
    const manifest = manifest_links['cars/index.html']
    if (!manifest) return res.status(404).send('Vite manifest not found');

    const jsFiles = manifestImports(manifest)
    const carsjs = manifest.file

    const cssFiles = collectCss(manifest_links, 'cars/index.html')

    const pageNumber = Number(landing.page) || 0
    const path = landingPath(landing)

    const pathFilters = {}
    if (landing.city) pathFilters.city = landing.city.name
    if (landing.body) pathFilters.bodyType = landing.body.title
    if (landing.gearbox) pathFilters.gearboxType = landing.gearbox.title
    if (landing.price && landing.price.from) pathFilters.priceFrom = landing.price.from
    if (landing.price && landing.price.to) pathFilters.priceTo = landing.price.to

    // дополнительные фильтры из строки запроса в матрицу не входят: страница остаётся, но не индексируется
    const filters = {...pathFilters}
    for (const key of CARS_FILTER_KEYS) {
        if (LANDING_FILTER_SET.has(key)) continue
        if (req.query[key] !== undefined && req.query[key] !== '') filters[key] = req.query[key]
    }
    const hasExtraFilters = Object.keys(filters).length > Object.keys(pathFilters).length
    // витрина по умолчанию — «Цена по возрастанию»; адрес может задать обратный порядок
    if (filters.priceOrder === undefined) filters.priceOrder = 'false'

    const autoType = filters.autoType === 'new' || filters.autoType === 'used' ? filters.autoType : ''
    const {carList, split, pageTotal} = await loadCarsPageList(filters, {pageNumber, autoType})

    // порог — свойство самой посадочной, query-фильтры его не понижают
    const landingTotal = hasExtraFilters
        ? (await GetListService.getList({...pathFilters, limit: 1, offset: 0})).totalCount
        : carList.totalCount
    const landingVisible = isCatalogPageVisible(path, landingTotal, LANDING_INITIAL_MIN_CARS)

    // город без уточнений — это «все авто города»: страница есть у каждого города,
    // поэтому даже при малом количестве отдаём список, а не 301 на самого себя
    const isCityOnly = Boolean(landing.city) && !landing.body && !landing.gearbox && !landing.price
    // ниже порога посадочная не нужна: отдаём вес родителю вместе с фильтрами из query
    if (!isCityOnly && !landingVisible) {
        return redirectCars(res, req, landingParentPath(landing), LANDING_FILTER_KEYS)
    }
    if (pageNumber > 0 && !carList.items.length) {
        return redirectCars(res, req, path, LANDING_FILTER_KEYS)
    }

    const allBrands = await A_car.getCarCount()
    const carCount = allBrands.slice(0, 20)
    carCount.forEach(el => {
        el.latBrand = brandSlug(el.name)
    })

    const carView = buildCarsView(carList.items)
    const cityName = landing.city ? landing.city.name : ''
    const cityLabel = cityName ? ' ' + cityIn(cityName) : ''
    const priceLabel = landing.price ? ' ' + landing.price.label : ''
    const countText = `${formatPrice(carList.totalCount)} ${pluralCars(carList.totalCount)} в наличии`

    const cityStock = landing.city
        ? (await getLandingContext().catch(() => null))?.cities.get(landing.city.slug)
        : null
    const cityStockNew = Number(cityStock && cityStock.newCount) || 0
    const cityStockUsed = Number(cityStock && cityStock.usedCount) || 0
    const isNewView = autoType === 'new' || (!autoType && cityStockNew > 0 && cityStockUsed === 0)
    const isMixedView = !autoType && cityStockNew > 0 && cityStockUsed > 0
    const schemaStats = await GetListService.getListStats({...filters}).catch(() => null)
    const metaCondition = stockCondition(schemaStats, autoType)
    const priceRange = statsPriceRange(schemaStats)
    const priceFromText = statsPriceFrom(schemaStats)
    const pricePart = priceFromText ? `, ${priceFromText}` : ''
    const metaYearRange = statsYearRange(schemaStats)

    let vitrinaName
    if (landing.gearbox) {
        vitrinaName = `Автомобили ${landing.gearbox.phrase}${cityLabel}`
    } else if (landing.body) {
        const bodyName = landing.body.plural.toLowerCase()
        vitrinaName = isNewView
            ? `Новые ${bodyName}${cityLabel}${priceLabel}`
            : isMixedView
                ? `Новые и подержанные ${bodyName}${cityLabel}${priceLabel}`
                : `${landing.body.plural} с пробегом${cityLabel}${priceLabel}`
    } else if (isNewView) {
        vitrinaName = `Новые автомобили${cityLabel}${priceLabel}`
    } else if (isMixedView) {
        vitrinaName = `Новые и подержанные автомобили${cityLabel}${priceLabel}`
    } else {
        vitrinaName = `Автомобили с пробегом${cityLabel}${priceLabel}`
    }

    let metaSubject
    if (landing.gearbox) {
        metaSubject = `Автомобили ${landing.gearbox.phrase}${cityLabel}`
    } else if (landing.body) {
        const bodyName = landing.body.plural.toLowerCase()
        const bodySubject = metaCondition === 'new'
            ? `Новые ${bodyName}`
            : metaCondition === 'mixed'
                ? `Новые и подержанные ${bodyName}`
                : `${landing.body.plural} с пробегом`
        metaSubject = `${bodySubject}${cityLabel}${priceLabel}`
    } else {
        const genericSubject = metaCondition === 'new'
            ? 'Новые автомобили'
            : metaCondition === 'mixed'
                ? 'Новые и подержанные автомобили'
                : 'Автомобили с пробегом'
        metaSubject = `${genericSubject}${cityLabel}${priceLabel}`
    }
    const metaSubjectLower = metaSubject.charAt(0).toLowerCase() + metaSubject.slice(1)

    const pageSuffix = pageNumber > 0 ? ` — страница ${pageNumber + 1}` : ''
    let title = `Купить ${metaSubjectLower}: ${formatPrice(carList.totalCount)} авто${pricePart}`
    title = title.replace(/\.$/, '') + pageSuffix
    const description = `${metaSubject}: ${countText}${priceRange}${metaYearRange}. Цены, фото и характеристики, проверенные авто в автосалоне Автосеть.РФ. ☎ 8-800-500-11-56.`
        + (pageNumber > 0 ? ` Страница ${pageNumber + 1}.` : '')
    const vitrinaIntro = `${vitrinaName}: ${countText}. Цены, фото и характеристики — в каталоге Автосеть.РФ.`

    let page = ''
    const ssr_page_total = pageTotal
    if (carList.items.length) {
        for (let i = 1; i <= ssr_page_total; i++) {
            const href = i === 1 ? path : `${path}/${i - 1}`
            page += `<a href="${href}">${i}</a><span> | </span>`;
        }
    }

    const landingCrumbs = []
    if (landing.city) {
        landingCrumbs.push({name: landing.city.name, href: '/' + landing.city.slug})
    }
    if (landing.body) {
        const href = (landing.city ? '/cars/' + landing.city.slug : '/cars') + '/' + landing.body.slug
        landingCrumbs.push({name: landing.body.plural, href})
    }
    if (landing.price) landingCrumbs.push({name: landing.price.label, href: path})
    if (landing.gearbox) landingCrumbs.push({name: landing.gearbox.crumb, href: path})

    const breadcrumbItems = [
        {name: 'Главная', url: `${SCHEMA_SITE}/`},
        {name: 'Автомобили', url: `${SCHEMA_SITE}/cars`},
        ...landingCrumbs.map(item => ({name: item.name, url: SCHEMA_SITE + item.href}))
    ]
    const breadcrumbSchemaJson = buildBreadcrumbSchema(breadcrumbItems)

    const linkData = await getLandingLinkData().catch(() => null)
    const landingLinkBlocks = linkData ? buildLandingLinkBlocks(landing, linkData) : []

    const carsSchemaJson = buildCarsSchema(carList.items, {
        totalCount: carList.totalCount,
        page: pageNumber,
        cityName,
        path,
        name: vitrinaName,
        stats: schemaStats,
    })

    const carsSSRJson = buildCarsSSRJson(carList, split, ssr_page_total)

    const landingJson = JSON.stringify({
        path,
        page: pageNumber,
        city: cityName,
        bodyType: landing.body ? landing.body.title : '',
        gearboxType: landing.gearbox ? landing.gearbox.title : '',
        priceFrom: landing.price && landing.price.from ? String(landing.price.from) : '',
        priceTo: landing.price && landing.price.to ? String(landing.price.to) : ''
    }).replaceAll('<', '\\u003c')

    // канон города — личная страница /<city>; /cars/<city> — его каталог-представление
    // с фильтрами и полным списком, поэтому canonical ведём на городскую страницу.
    // страницы 2+ и доп. фильтры — продолжение выборки: canonical на первую страницу, noindex;
    // тонкая городская страница тоже не индексируется, но остаётся доступной из ссылки «Смотреть все»
    const canonicalUrl = isCityOnly
        ? `${SITE_ORIGIN}/${landing.city.slug}`
        : `${SITE_ORIGIN}${path}`
    const robots = pageNumber > 0 || hasExtraFilters || (isCityOnly && !landingVisible)
        ? 'noindex, follow'
        : 'index, follow'

    const viewMatch = /(?:^|;\s*)TYPE_VIEW=(dot8|dot4|dot1)/.exec(req.headers.cookie || '')
    const viewClass = viewMatch ? viewMatch[1] : 'dot8'

    res.render('cars', {
        jsFiles,
        carsjs,
        cssFiles,
        carCount,
        carList,
        carsView: carView,
        splitCars: split,
        carsSSRJson,
        carsSchemaJson,
        breadcrumbSchemaJson,
        vitrinaName,
        vitrinaIntro,
        filterActive: true,
        viewClass,
        priceOrder: filters.priceOrder === 'true',
        autoType,
        page,
        brand: '',
        brandName: '',
        modelSlug: '',
        modelName: '',
        citySlug: landing.city ? landing.city.slug : '',
        cityName,
        citySlugs: cityName ? await getCitySlugMap() : {},
        modelLinks: [],
        cityLinks: [],
        landingCrumbs,
        landingLinkBlocks,
        landingJson,
        ssr_page: pageNumber, ssr_page_total, ssr_brandSearch: '', ssr_brandSlug: '',
        ssr_modelSlug: '', ssr_modelName: '',
        ssr_citySlug: landing.city ? landing.city.slug : '', ssr_cityName: cityName,
        ssr_autoType: autoType,
        ssr_cityFilterName: cityName,
        ssrModelsJson: '[]',
        title, description, canonicalUrl, robots
    })
    return res
}

const formatPrice = (val) => parseInt(val).toLocaleString('ru-RU')

// «1 автомобиль», «2 автомобиля», «5 автомобилей» — для описаний в сниппете
function pluralCars(count) {
    const n = Math.abs(Number(count) || 0)
    const mod10 = n % 10
    const mod100 = n % 100
    if (mod10 === 1 && mod100 !== 11) return 'автомобиль'
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'автомобиля'
    return 'автомобилей'
}

// «1 новый автомобиль», «2 новых автомобиля», «5 новых автомобилей»
function pluralNewCars(count) {
    const n = Math.abs(Number(count) || 0)
    const mod10 = n % 10
    const mod100 = n % 100
    if (mod10 === 1 && mod100 !== 11) return 'новый автомобиль'
    if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'новых автомобиля'
    return 'новых автомобилей'
}

function statsPriceRange(stats) {
    const from = Number(stats && stats.lowPrice) || 0
    const to = Number(stats && stats.highPrice) || 0
    if (!from) return ''
    if (to > from) return `, цены от ${formatPrice(from)} до ${formatPrice(to)} ₽`
    return `, цены от ${formatPrice(from)} ₽`
}

function statsPriceFrom(stats) {
    const from = Number(stats && stats.lowPrice) || 0
    return from ? `цена от ${formatPrice(from)} ₽` : ''
}

function statsYearRange(stats) {
    const from = Number(stats && stats.yearFrom) || 0
    const to = Number(stats && stats.yearTo) || 0
    if (!from || !to) return ''
    return from === to ? `, ${from} г.в` : `, ${from}–${to} г.в`
}

function yearFilterPhrase(filters = {}) {
    const rawFrom = String(filters.yearReleasedFrom ?? '').trim()
    const rawTo = String(filters.yearReleasedTo ?? '').trim()
    const from = /^\d{4}$/.test(rawFrom) ? Number(rawFrom) : 0
    const to = /^\d{4}$/.test(rawTo) ? Number(rawTo) : 0
    if (!from && !to) return ''
    if (from && to) return from === to ? `${from} г.в.` : `${from}–${to} г.в.`
    return from ? `от ${from} г.в.` : `до ${to} г.в.`
}

function stockCondition(stats, autoType) {
    if (autoType === 'new') return 'new'
    if (autoType === 'used') return 'used'
    const newCount = Number(stats && stats.newCount) || 0
    const usedCount = Number(stats && stats.usedCount) || 0
    if (newCount > 0 && usedCount > 0) return 'mixed'
    if (newCount > 0) return 'new'
    return 'used'
}

// повторяет prepareCars + createNode из src/js/filter, чтобы SSR и клиент давали одинаковую вёрстку
function buildCarsView(items) {
    return items.map(el => {
        const images = Array.from(Array.isArray(el.images) ? el.images : [], src => src || '/st/photo/nophoto.webp')
        if (!images.length) images.push('/st/photo/nophoto.webp')

        // у нового авто пробега нет — вместо «0 км» пишем «Новый»
        const mileageText = Number(el.old) === 0 ? 'Новый' : formatPrice(el.milleage) + ' км'
        const info = mileageText + ', '
            + (el.engineCapacity ? escapeHtml(el.engineCapacity) : '')
            + (el.gearboxType ? ' ' + escapeHtml(el.gearboxType) : '')
            + (el.enginePower ? ' (' + escapeHtml(el.enginePower) + '&nbsp;л.с)' : '')
            + (el.bodyType ? ', ' + escapeHtml(el.bodyType) : '')
            + ', ' + escapeHtml(el.driveType || '')
            + (el.engineType ? ', ' + escapeHtml(el.engineType) : '')

        // канонический сегмент карточки — VIN; старый linkId оставляем только для записей без VIN
        const frendly = carCanonicalSegment(el)
            || carFriendly(el.yearReleased, el.city, el.price, el.milleage)

        return {
            id: el.id,
            href: carPath(el.brand || '', el.model || '', frendly),
            name: `${el.brand || ''} ${el.model || ''}`,
            yearReleased: el.yearReleased,
            price: formatPrice(el.price),
            fromPerMonth: formatPrice(parseInt(el.price / 90.12)),
            info,
            address: `${el.city || ''} ${el.fullAddress || ''}`,
            images
        }
    })
}

// данные бренда для обратного порядка /cars/<city>/<brand>/<model>: кластеры моделей и города
async function getBrandModelData(brandDbName) {
    const key = String(brandDbName || '').trim().toUpperCase()
    const cached = brandModelDataCache.get(key)
    if (cached && Date.now() - cached.at < LANDING_CACHE_TTL) return cached
    const [modelCounts, cityRows, brandCities] = await Promise.all([
        A_car.getModelCounts(brandDbName).catch(() => []),
        A_car.getModelCityCounts(brandDbName).catch(() => []),
        A_car.getBrandCityCounts(brandDbName).catch(() => [])
    ])
    const data = {
        at: Date.now(),
        index: buildModelClusters(modelCounts),
        cityRows,
        brandCities
    }
    brandModelDataCache.set(key, data)
    return data
}

async function resolveCityBrandModelTarget(ctx, city, brandToken, modelToken, autoTypeSuffix = '') {
    const brandCanonical = brandSlug(brandToken)
    const brandDbName = ctx.brandNames.get(brandCanonical)
    if (!brandDbName) return null
    const data = await getBrandModelData(brandDbName)

    const autoType = autoTypeSuffix ? autoTypeSuffix.slice(1) : ''
    // тип в адресе оставляем, только если срез не пустой, отличается от родителя и прошёл порог
    const withAutoType = (basePath, stats) => autoTypeHref(basePath, autoType, stats)

    const brandPath = withAutoType(`/cars/${brandCanonical}`, ctx.brandStats?.get(brandCanonical))
    const cityBrandRow = data.brandCities.find(row => String(row.city || '').trim().toUpperCase() === city.name.toUpperCase())
    const cityBrandVisible = Boolean(cityBrandRow) && isCatalogPageVisible(
        cityBrandPageKey(city.slug, brandCanonical),
        Number(cityBrandRow.count) || 0,
        LANDING_INITIAL_MIN_CARS
    )
    const cityBrandPath = withAutoType(`/cars/${city.slug}/${brandCanonical}`, cityBrandRow)

    const cluster = findCluster(data.index, modelToken)
    if (!cluster) return cityBrandVisible ? cityBrandPath : brandPath
    const modelBasePath = `/cars/${brandCanonical}/${cluster.slug}`
    if (!isCatalogPageVisible(modelBasePath, cluster.count, MODEL_INITIAL_MIN_CARS)) {
        return cityBrandVisible ? cityBrandPath : brandPath
    }
    const modelPath = withAutoType(modelBasePath, cluster)
    const inCity = clusterCityCounts(data.cityRows, cluster).get(city.slug)
    if (inCity && isCatalogPageVisible(cityModelPageKey(brandCanonical, cluster.slug, city.slug), inCity.count, LANDING_INITIAL_MIN_CARS)) {
        return withAutoType(`${modelBasePath}/${city.slug}`, inCity)
    }
    return modelPath
}

// обратный порядок «город / марка / модель»: 301 на канон «марка / модель / город»,
// а для неизвестной/тонкой модели — на ближайшую живую страницу, но не на /cars/<city>
async function carsCityBrandModel(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const ctx = await getLandingContext().catch(() => null)
    if (!ctx) return next()
    const city = ctx.cities.get(catalogSlug(decodePath(req.params.city || '')))
    if (!city) return next()

    const brandToken = decodePath(req.params.brand || '')
    const brandCanonical = brandSlug(brandToken)
    if (!ctx.brandNames.has(brandCanonical)) {
        // город + кузов/КПП/цена/страница — это посадочная, её разбирает carsLanding
        const isLandingToken = ctx.bodies.has(brandCanonical)
            || GEARBOX_BY_SLUG.has(brandCanonical)
            || PRICE_BY_SLUG.has(brandCanonical)
            || /^\d+$/.test(brandToken)
        if (isLandingToken) return next()
        if (!res.headersSent) res.status(404).render('404', {confirm: '', ...pageAssets()})
        return
    }

    const rawAutoType = typeof req.params.autoType === 'string' ? req.params.autoType : ''
    let autoTypeValue = rawAutoType === 'new' || rawAutoType === 'used' ? rawAutoType : ''
    const queryAutoType = typeof req.query.autoType === 'string' ? req.query.autoType.trim() : ''
    if (!autoTypeValue && (queryAutoType === 'new' || queryAutoType === 'used')) autoTypeValue = queryAutoType
    const autoTypeSuffix = autoTypeValue ? '/' + autoTypeValue : ''

    const modelToken = decodePath(req.params.model || '')
    const target = await resolveCityBrandModelTarget(ctx, city, brandToken, modelToken, autoTypeSuffix)
    if (!target) return next()
    const dropKeys = ['brand', 'city', 'modelId', 'model']
    if (queryAutoType === 'new' || queryAutoType === 'used') dropKeys.push('autoType')
    return redirectCars(res, req, target, dropKeys)
}

// /cars/<city>/<brand>/<N> — суффиксный номер страницы; канон — /cars/<N>/<city>/<brand>
async function carsCityBrandPage(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const ctx = await getLandingContext().catch(() => null)
    const city = ctx ? ctx.cities.get(catalogSlug(decodePath(req.params.city || ''))) : null
    if (!city) return next()
    const brandCanonical = brandSlug(decodePath(req.params.brand || ''))
    const allBrands = await A_car.getCarCount()
    const brandDbName = allBrands.find(el => el.name && brandSlug(el.name) === brandCanonical)?.name || ''
    if (!brandDbName) return next()
    const page = Number(req.params.page) || 0
    return redirectCars(
        res, req,
        `/cars${page > 0 ? '/' + page : ''}/${city.slug}/${brandCanonical}`,
        ['brand', 'city', 'modelId', 'model', 'autoType']
    )
}

// городской срез марки: /cars/<city>/<brand>[/used|new].
// порядок сегментов обратный бренду с моделью — /cars/<brand>/<model>/<city> уже занят моделью.
async function carsCityBrand(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()

    const pageNumber = Number(req.params.number) || 0
    const ctx = await getLandingContext().catch(() => null)
    const city = ctx ? ctx.cities.get(catalogSlug(decodePath(req.params.city || ''))) : null
    // не город — путь принадлежит другому обработчику (бренд, модель, посадочная)
    if (!city) return next()

    const q = (key) => typeof req.query[key] === 'string' ? req.query[key].trim() : ''
    const rawAutoType = typeof req.params.autoType === 'string' ? req.params.autoType : ''
    let autoTypeValue = rawAutoType === 'new' || rawAutoType === 'used' ? rawAutoType : ''
    const queryAutoType = q('autoType')
    if (!autoTypeValue && (queryAutoType === 'new' || queryAutoType === 'used')) autoTypeValue = queryAutoType
    const autoTypeSuffix = autoTypeValue ? '/' + autoTypeValue : ''

    const allBrands = await A_car.getCarCount()
    const brandBySlug = new Map()
    allBrands.forEach(el => {
        if (el.name) brandBySlug.set(brandSlug(el.name), el.name)
    })
    const secondToken = decodePath(req.params.brand || '')
    const brandCanonical = brandSlug(secondToken)
    const brandDbName = brandBySlug.get(brandCanonical) || ''
    if (!brandDbName) {
        // город + кузов/КПП/цена/страница — это посадочная, её разбирает carsLanding
        const isLandingToken = Boolean(ctx && ctx.bodies.has(secondToken))
            || GEARBOX_BY_SLUG.has(secondToken)
            || PRICE_BY_SLUG.has(secondToken)
            || /^\d+$/.test(secondToken)
        if (isLandingToken) return next()
        if (!res.headersSent) res.status(404).render('404', {confirm: '', ...pageAssets()})
        return
    }

    const pagePrefix = `/cars${pageNumber > 0 ? '/' + pageNumber : ''}`
    const parentFirstPagePath = `/cars/${city.slug}/${brandCanonical}`
    const firstPagePath = parentFirstPagePath + autoTypeSuffix
    const canonicalPath = pagePrefix + `/${city.slug}/${brandCanonical}${autoTypeSuffix}`

    const dropKeys = ['brand', 'city', 'modelId', 'model']
    if (queryAutoType) dropKeys.push('autoType')
    if (req.path !== canonicalPath || dropKeys.some(key => req.query[key] !== undefined)) {
        return redirectCars(res, req, canonicalPath, dropKeys)
    }

    // в городе мало машин этой марки — отдельная посадочная не нужна,
    // отдаём вес странице бренда, а не городскому срезу с canonical на /<city>
    const probe = await GetListService.getList({brand: brandDbName, city: city.name, limit: 1, offset: 0}).catch(() => null)
    if (!isCatalogPageVisible(cityBrandPageKey(city.slug, brandCanonical), probe?.totalCount || 0, LANDING_INITIAL_MIN_CARS)) {
        const brandRow = allBrands.find(el => el.name === brandDbName)
        return redirectCars(
            res, req,
            autoTypeHref(`/cars/${brandCanonical}`, autoTypeValue, brandRow),
            ['brand', 'city', 'modelId', 'model', 'autoType']
        )
    }

    const filters = {}
    for (const key of CARS_FILTER_KEYS) {
        if (req.query[key] !== undefined && req.query[key] !== '') filters[key] = req.query[key]
    }
    delete filters.brand
    delete filters.city
    delete filters.autoType
    filters.city = city.name
    if (autoTypeValue) filters.autoType = autoTypeValue
    if (filters.priceOrder === undefined) filters.priceOrder = 'false'

    const manifest = manifest_links['cars/index.html']
    if (!manifest) return res.status(404).send('Vite manifest not found')

    const jsFiles = manifestImports(manifest)
    const carsjs = manifest.file
    const cssFiles = collectCss(manifest_links, 'cars/index.html')
    const contacts = findChunk('_contacts-', '.js')
    const contactsCss = (contacts.css && contacts.css[0]) || ''

    const {carList, split, pageTotal} = await loadCarsPageList(filters, {
        brand: brandDbName,
        pageNumber,
        autoType: autoTypeValue
    })
    const ssr_page_total = pageTotal
    // тонкий срез типа авто — отдаём вес странице без типа
    if (autoTypeValue && !isCatalogPageVisible(autoTypePageKey(parentFirstPagePath, autoTypeValue), carList.totalCount, LANDING_INITIAL_MIN_CARS)) {
        return redirectCars(res, req, parentFirstPagePath, [...dropKeys, 'autoType'])
    }
    if (pageNumber > 0 && pageNumber >= ssr_page_total) return sendGone(res, pageAssets())

    let autoTypeIdentical = false
    if (autoTypeValue) {
        const baseFilters = {...filters}
        delete baseFilters.autoType
        const baseList = await GetListService.getList({...baseFilters, brand: brandDbName, offset: 0, limit: 1})
        autoTypeIdentical = (baseList.totalCount || 0) === (carList.totalCount || 0)
    }

    const linkAutoType = autoTypeValue && !autoTypeIdentical ? autoTypeValue : ''
    const linkCount = (item) => linkAutoType
        ? Number(item[linkAutoType === 'new' ? 'newCount' : 'usedCount']) || 0
        : Number(item.count) || 0
    const linkFits = (item, basePath) => !linkAutoType
        || isCatalogPageVisible(autoTypePageKey(basePath, linkAutoType), linkCount(item), LANDING_INITIAL_MIN_CARS)

    const brandCities = await A_car.getBrandCityCounts(brandDbName).catch(() => [])
    const cityLinks = brandCities
        .map(row => ({
            slug: catalogSlug(row.city),
            name: String(row.city || ''),
            count: Number(row.count) || 0,
            newCount: Number(row.newCount) || 0,
            usedCount: Number(row.usedCount) || 0
        }))
        .filter(item => item.slug && item.slug !== city.slug && isCatalogPageVisible(cityBrandPageKey(item.slug, brandCanonical), item.count, LANDING_INITIAL_MIN_CARS) && linkFits(item, `/cars/${item.slug}/${brandCanonical}`))
        .sort((a, b) => linkCount(b) - linkCount(a))
        .slice(0, 16)
        .map(item => ({
            href: autoTypeHref(`/cars/${item.slug}/${brandCanonical}`, linkAutoType, item),
            label: item.name,
            count: linkCount(item)
        }))

    // модели этой марки, которые реально есть в городе — ведут в канон «марка/модель/город»
    const modelRows = await A_car.getModelCityCounts(brandDbName).catch(() => [])
    const modelIndex = buildModelClusters(await A_car.getModelCounts(brandDbName).catch(() => []))
    const modelLinks = []
    for (const cluster of modelIndex.clusters.values()) {
        if (!isCatalogPageVisible(`/cars/${brandCanonical}/${cluster.slug}`, cluster.count, MODEL_INITIAL_MIN_CARS)) continue
        const inCity = clusterCityCounts(modelRows, cluster).get(city.slug)
        if (!inCity || !isCatalogPageVisible(cityModelPageKey(brandCanonical, cluster.slug, city.slug), inCity.count, LANDING_INITIAL_MIN_CARS)) continue
        const count = linkCount(inCity)
        if (linkAutoType && !isCatalogPageVisible(autoTypePageKey(`/cars/${brandCanonical}/${cluster.slug}/${city.slug}`, linkAutoType), count, LANDING_INITIAL_MIN_CARS)) continue
        modelLinks.push({
            href: autoTypeHref(`/cars/${brandCanonical}/${cluster.slug}/${city.slug}`, linkAutoType, inCity),
            label: cluster.display,
            count
        })
    }
    modelLinks.sort((a, b) => b.count - a.count)
    modelLinks.splice(20)

    const filterQuery = CARS_FILTER_KEYS.some(key =>
        !['brand', 'city', 'autoType'].includes(key)
        && req.query[key] !== undefined && req.query[key] !== '')
    // уникальный контент — только на канонической первой странице без фильтров
    const brandContent = !autoTypeValue && pageNumber === 0 && !filterQuery && !autoTypeIdentical
        ? getCityBrandContent(city.slug, brandCanonical)
        : null

    const schemaStats = await GetListService.getListStats({...filters, brand: brandDbName}).catch(() => null)
    const metaCondition = stockCondition(schemaStats, autoTypeValue)
    const yearPhrase = yearFilterPhrase(filters)
    const yearPart = yearPhrase ? ` ${yearPhrase}` : ''
    const priceRange = statsPriceRange(schemaStats)
    const priceFromText = statsPriceFrom(schemaStats)
    const pricePart = priceFromText ? `, ${priceFromText}` : ''
    const yearRange = yearPhrase ? '' : statsYearRange(schemaStats)
    const where = cityIn(city.name)
    const countText = `${formatPrice(carList.totalCount)} ${pluralCars(carList.totalCount)}`
    const vitrinaName = autoTypeValue === 'new'
        ? `Новые автомобили ${brandDbName} ${where}`
        : autoTypeValue === 'used'
            ? `Автомобили ${brandDbName} с пробегом ${where}`
            : `Автомобили ${brandDbName} ${where}`
    const pageSuffix = pageNumber > 0 ? ` — страница ${pageNumber + 1}` : ''
    const base = `${brandDbName}${yearPart}`
    const titleSubject = metaCondition === 'new'
        ? `новые ${base} ${where}`
        : metaCondition === 'mixed'
            ? `${base} ${where}`
            : `${base} с пробегом ${where}`
    const titleTail = metaCondition === 'mixed' ? ' — новые и с пробегом' : ''
    let title = `Купить ${titleSubject}: ${formatPrice(carList.totalCount)} авто${pricePart}${titleTail}`
    title = title.replace(/\.$/, '') + pageSuffix
    const descSubject = metaCondition === 'new'
        ? `Новые ${base} ${where}`
        : metaCondition === 'mixed'
            ? `Новые и подержанные ${base} ${where}`
            : `${base} с пробегом ${where}`
    let description = `${descSubject}: ${countText} в наличии${priceRange}${yearRange}. Цены, фото и характеристики, проверенные авто в автосалоне Автосеть.РФ. ☎ 8-800-500-11-56.`
        + (pageNumber > 0 ? ` Страница ${pageNumber + 1}.` : '')
    if (brandContent?.metaDescription) {
        const contentBase = String(brandContent.metaDescription).replace(/\s*☎.*$/u, '').trim()
        description = `${contentBase}${contentBase.endsWith('.') ? '' : '.'} В наличии ${countText}${priceRange}${yearRange}. ☎ 8-800-500-11-56.`
    }
    const defaultVitrinaIntro = `${brandDbName} ${where}: ${countText} в наличии. Цены, фото и характеристики — в каталоге Автосеть.РФ.`
    const vitrinaIntro = brandContent ? '' : defaultVitrinaIntro

    const pagerTail = `/${city.slug}/${brandCanonical}${linkAutoType ? '/' + linkAutoType : ''}`
    let page = ''
    if (carList.items.length) {
        for (let i = 1; i <= ssr_page_total; i++) {
            const href = i === 1 ? `/cars${pagerTail}` : `/cars/${i - 1}${pagerTail}`
            page += `<a href="${href}">${i}</a><span> | </span>`
        }
    }

    const landingCrumbs = [
        {name: city.name, href: `/${city.slug}`},
        {name: brandDbName, href: parentFirstPagePath}
    ]
    const breadcrumbSchemaJson = buildBreadcrumbSchema([
        {name: 'Главная', url: `${SCHEMA_SITE}/`},
        {name: 'Автомобили', url: `${SCHEMA_SITE}/cars`},
        {name: city.name, url: `${SCHEMA_SITE}/${city.slug}`},
        {
            name: brandDbName,
            url: `${SCHEMA_SITE}${autoTypeIdentical ? parentFirstPagePath : firstPagePath}`
        }
    ])
    const carsSchemaJson = buildCarsSchema(carList.items, {
        totalCount: carList.totalCount,
        brand: brandCanonical,
        city: city.slug,
        page: pageNumber,
        brandName: brandDbName,
        cityName: city.name,
        name: vitrinaName,
        exactPath: canonicalPath,
        stats: schemaStats,
    })
    const carsSSRJson = buildCarsSSRJson(carList, split, ssr_page_total)

    const robots = filterQuery || pageNumber > 0 || autoTypeIdentical ? 'noindex, follow' : 'index, follow'
    const canonicalUrl = `${SITE_ORIGIN}${autoTypeIdentical ? parentFirstPagePath : (pageNumber > 0 ? firstPagePath : canonicalPath)}`
    const faqSchemaJson = brandContent ? buildFaqSchema(brandContent.faqItems) : ''

    const viewMatch = /(?:^|;\s*)TYPE_VIEW=(dot8|dot4|dot1)/.exec(req.headers.cookie || '')
    const viewClass = viewMatch ? viewMatch[1] : 'dot8'

    res.render('cars', {
        jsFiles,
        carsjs,
        cssFiles,
        contactsCss,
        carCount: allBrands.slice(0, 20).map(el => ({...el, latBrand: brandSlug(el.name)})),
        carList,
        carsView: buildCarsView(carList.items),
        splitCars: split,
        carsSSRJson,
        carsSchemaJson,
        breadcrumbSchemaJson,
        vitrinaName,
        vitrinaIntro,
        filterActive: true,
        viewClass,
        priceOrder: filters.priceOrder === 'true',
        autoType: autoTypeValue,
        page,
        brand: brandCanonical,
        brandName: brandDbName,
        modelSlug: '',
        modelName: '',
        citySlug: city.slug,
        cityName: city.name,
        citySlugs: await getCitySlugMap(),
        modelLinks,
        cityLinks,
        modelLinksTitle: `Модели ${brandDbName} ${where}`,
        cityLinksTitle: `${brandDbName} в других городах`,
        brandIntroHtml: brandContent ? brandContent.introHtml : '',
        brandSeoHtml: brandContent ? brandContent.seoHtml : '',
        brandFaqTitle: brandContent ? brandContent.faqTitle : '',
        brandFaqItems: brandContent ? brandContent.faqItems : [],
        brandSeoLinks: brandContent ? brandContent.links : [],
        faqSchemaJson,
        landingCrumbs,
        landingLinkBlocks: [],
        landingJson: 'null',
        ssr_page: pageNumber, ssr_page_total,
        ssr_brandSearch: brandDbName, ssr_brandSlug: brandCanonical,
        ssr_modelSlug: '', ssr_modelName: '',
        ssr_citySlug: city.slug, ssr_cityName: city.name,
        ssr_autoType: autoTypeValue,
        ssr_cityFilterName: city.name,
        ssrModelsJson: '[]',
        title, description, canonicalUrl, robots
    })
    return res
}

// schema.org для витрины: список собирается из тех же машин, что отрисованы на странице,
// поэтому разметка обновляется вместе с базой. Для подборки берём автомобили разных марок
// (без автобусов, фургонов и грузовых) в диапазоне 400 000–800 000 ₽; если таких нет — весь список.
const SCHEMA_SITE = SITE_ORIGIN
const SCHEMA_PRICE_FROM = 400000
const SCHEMA_PRICE_TO = 800000
const SCHEMA_MAX_ITEMS = 10
const NON_PASSENGER_BODY_TYPE_SET = new Set(NON_PASSENGER_BODY_TYPES)

function absoluteCarUrl(car) {
    const friendly = carCanonicalSegment(car)
        || carFriendly(car.yearReleased, car.city, car.price, car.milleage)
    return SCHEMA_SITE + carPath(car.brand || '', car.model || '', friendly)
}

function absoluteCarImage(car) {
    const src = car.images?.[0]
    if (!src) return `${SCHEMA_SITE}/st/auto.webp`
    const big = src.replace('_small.webp', '_big.webp')
    return /^https?:\/\//.test(big) ? big : `${SCHEMA_SITE}${big.startsWith('/') ? '' : '/'}${big}`
}

function pickSchemaCars(items) {
    const picked = []
    const brands = new Set()

    for (const car of items) {
        const price = Number(car.price)
        if (!(price >= SCHEMA_PRICE_FROM && price <= SCHEMA_PRICE_TO)) continue
        if (NON_PASSENGER_BODY_TYPE_SET.has(car.bodyType)) continue

        const brand = String(car.brand || '').toLowerCase()
        if (brands.has(brand)) continue
        brands.add(brand)
        picked.push(car)
        if (picked.length >= SCHEMA_MAX_ITEMS) break
    }

    return picked.length ? picked : items.slice(0, SCHEMA_MAX_ITEMS)
}

function buildCarsSchema(items, {totalCount, brand, model, city, page, brandName, modelName, cityName, path, exactPath, name: nameOverride, stats}) {
    const cars = pickSchemaCars(items)
    const pageNumber = Number(page) || 0
    // numberOfItems — сколько авто подходит под выборку целиком, а не только в разметке;
    // itemListElement ограничен SCHEMA_MAX_ITEMS, иначе страница вырастает в разы
    const itemsTotal = Number(totalCount)
    const numberOfItems = Number.isFinite(itemsTotal) && itemsTotal > 0 ? itemsTotal : cars.length
    const tail = [brand, model, city].filter(Boolean).map(part => '/' + encodeURIComponent(part)).join('')
    const url = exactPath
        ? `${SCHEMA_SITE}${exactPath}`
        : path
            ? `${SCHEMA_SITE}${path}` + (pageNumber > 0 ? `/${pageNumber}` : '')
            : `${SCHEMA_SITE}/cars` + (pageNumber > 0 ? `/${pageNumber}` : '') + tail
    const where = city ? ' ' + cityIn(cityName || city) : ''
    const name = nameOverride || (model
        ? `Автомобили ${brandName || brand} ${modelName || model}${where}`
        : brand ? `Автомобили ${brandName || brand}` : 'Автомобили в наличии')

    const schema = {
        '@context': 'https://schema.org',
        '@type': 'ItemList',
        name,
        description: cars.some((car) => Number(car.price) >= SCHEMA_PRICE_FROM && Number(car.price) <= SCHEMA_PRICE_TO)
            ? 'Автомобили разных марок с пробегом в наличии по цене от 400 000 до 800 000 рублей'
            : 'Список автомобилей в наличии с ценами и характеристиками',
        url,
        numberOfItems,
        itemListElement: cars.map((car, index) => {
            const carUrl = absoluteCarUrl(car)
            const image = absoluteCarImage(car)
            const name = `${car.brand} ${car.model}`
            const mileage = Number(car.milleage)

            return {
                '@type': 'ListItem',
                position: index + 1,
                name: `${name} ${car.yearReleased}`,
                url: carUrl,
                image,
                item: {
                    '@type': 'Car',
                    name,
                    brand: {'@type': 'Brand', name: car.brand},
                    model: car.model,
                    vehicleModelDate: String(car.yearReleased),
                    modelDate: String(car.yearReleased),
                    ...(car.color ? {color: car.color} : {}),
                    ...(car.bodyType ? {bodyType: car.bodyType} : {}),
                    ...(Number.isFinite(mileage) && mileage > 0
                        ? {mileageFromOdometer: {'@type': 'QuantitativeValue', value: mileage, unitCode: 'KMT'}}
                        : {}),
                    image,
                    url: carUrl,
                    offers: {
                        '@type': 'Offer',
                        url: carUrl,
                        price: String(car.price),
                        priceCurrency: 'RUB',
                        availability: 'https://schema.org/InStock',
                        itemCondition: Number(car.old) === 0
                            ? 'https://schema.org/NewCondition'
                            : 'https://schema.org/UsedCondition',
                        seller: {'@type': 'Organization', name: 'Автосеть.РФ'},
                    },
                },
            }
        }),
    }

    // AggregateOffer по всей выборке (не по странице): Google показывает
    // расширенный сниппет с диапазоном цен для страницы-листинга
    const offerCount = Number(stats && stats.totalCount) || 0
    const lowPrice = Number(stats && stats.lowPrice) || 0
    const highPrice = Number(stats && stats.highPrice) || 0
    const aggregateProduct = offerCount > 0 && lowPrice > 0
        ? {
            '@context': 'https://schema.org',
            '@type': 'Product',
            name,
            ...(brandName || brand ? {brand: {'@type': 'Brand', name: brandName || brand}} : {}),
            category: 'Автомобили',
            ...(cars.length ? {image: absoluteCarImage(cars[0])} : {}),
            url,
            offers: {
                '@type': 'AggregateOffer',
                priceCurrency: 'RUB',
                lowPrice,
                highPrice: highPrice >= lowPrice ? highPrice : lowPrice,
                offerCount,
                availability: 'https://schema.org/InStock',
                seller: {'@type': 'Organization', name: 'Автосеть.РФ', url: SCHEMA_SITE},
            },
        }
        : null

    // '<' экранируем, чтобы данные не могли закрыть тег script
    return JSON.stringify(aggregateProduct ? [schema, aggregateProduct] : schema).replaceAll('<', '\\u003c')
}

const CAR_GEARBOX_SCHEMA = {
    'Механическая': 'Manual',
    'Автоматическая': 'Automatic',
    'Робот': 'Automated manual',
    'Вариатор': 'CVT',
}
const CAR_FUEL_SCHEMA = {
    'Бензиновый': 'Petrol',
    'Дизельный': 'Diesel',
    'Гибридный': 'Hybrid',
    'Электро': 'Electric',
}
const CAR_DRIVE_SCHEMA = {
    'Передний': 'https://schema.org/FrontWheelDriveConfiguration',
    'Задний': 'https://schema.org/RearWheelDriveConfiguration',
    'Полный': 'https://schema.org/AllWheelDriveConfiguration',
}

function lowerFirst(value) {
    return value ? String(value).charAt(0).toLowerCase() + String(value).slice(1) : ''
}

function splitCarOptions(value) {
    const items = []
    let depth = 0
    let current = ''
    for (const char of String(value || '')) {
        if (char === '(') depth++
        else if (char === ')') depth = Math.max(0, depth - 1)
        if (char === ',' && depth === 0) {
            items.push(current)
            current = ''
            continue
        }
        current += char
    }
    items.push(current)
    return items.map(item => item.trim()).filter(Boolean)
}

const CAR_HIGHLIGHT_RULES = [
    {pattern: /камера заднего вида|камеры кругового обзора|камера 360/i, label: 'камера'},
    {pattern: /климат/i, label: 'климат-контроль'},
    {pattern: /обивка салона кожа|кожаный салон/i, label: 'кожаный салон'},
    {pattern: /круиз-контроль/i, label: 'круиз-контроль'},
    {pattern: /подогрев сидений передние|обогрев сидений передние/i, label: 'подогрев передних сидений'},
    {pattern: /обогрев руля|подогрев руля/i, label: 'подогрев руля'},
    {pattern: /люк/i, label: 'люк'},
    {pattern: /навигац/i, label: 'навигация'},
    {pattern: /мультимедиа/i, label: 'мультимедиа'},
    {pattern: /бесключевой доступ|запуск двигателя кнопкой/i, label: 'бесключевой доступ'},
    {pattern: /парктроник/i, label: 'парктроник'},
    {pattern: /антипробуксовочная система|\besp\b/i, label: 'ESP'},
    {pattern: /антиблокировочная система|\babs\b/i, label: 'ABS'},
    {pattern: /электростеклоподъёмники|электростеклоподъемники/i, label: 'электростеклоподъёмники'},
]

function carHighlights(configuration, max = 4) {
    const options = splitCarOptions(configuration)
    if (!options.length) return []
    const labels = []
    for (const rule of CAR_HIGHLIGHT_RULES) {
        if (options.some(option => rule.pattern.test(option)) && !labels.includes(rule.label)) {
            labels.push(rule.label)
        }
        if (labels.length >= max) break
    }
    return labels.length ? labels : options.slice(0, max)
}

function carGearboxShort(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (/Механ|^MT$/i.test(raw)) return 'МКПП'
    if (/Автомат|^AT$/i.test(raw)) return 'АКПП'
    if (/Робот|^AMT$/i.test(raw)) return 'AMT'
    if (/Вариатор|^CVT$/i.test(raw)) return 'CVT'
    return raw
}

function carDriveShort(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (/Полн|4WD|AWD/i.test(raw)) return '4WD'
    if (/Перед|FWD/i.test(raw)) return 'передний'
    if (/Задн|RWD/i.test(raw)) return 'задний'
    return raw
}

function carGearboxProse(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (/Механ/i.test(raw)) return 'механическая коробка передач'
    if (/Автомат/i.test(raw)) return 'автоматическая коробка передач'
    if (/Робот/i.test(raw)) return 'роботизированная коробка передач'
    if (/Вариатор/i.test(raw)) return 'вариатор'
    return `${lowerFirst(raw)} коробка передач`
}

function carGearboxGenitive(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (/Механ/i.test(raw)) return 'механической коробки передач'
    if (/Автомат/i.test(raw)) return 'автоматической коробки передач'
    if (/Робот/i.test(raw)) return 'роботизированной коробки передач'
    if (/Вариатор/i.test(raw)) return 'вариатора'
    return `${lowerFirst(raw)} коробки передач`
}

function carEngineProse(value) {
    const raw = String(value || '').trim()
    if (!raw) return ''
    if (/Бензин/i.test(raw)) return 'бензиновый двигатель'
    if (/Дизел/i.test(raw)) return 'дизельный двигатель'
    if (/Гибрид/i.test(raw)) return 'гибридный двигатель'
    if (/Электро|Электри/i.test(raw)) return 'электродвигатель'
    return `${lowerFirst(raw)} двигатель`
}

function buildCarSeo(car) {
    const isNew = Number(car.old) === 0
    const brandModel = `${car.brand || ''} ${car.model || ''}`.trim()
    const year = car.yearReleased || ''
    const mileage = Number(car.milleage) || 0
    const capacity = Number(car.engineCapacity) || 0
    const power = Number(car.enginePower) || 0
    const engineLiters = capacity > 0 ? String(Number((capacity / 1000).toFixed(1))) : ''
    const priceText = car.price ? `${formatPrice(car.price)} ₽` : ''
    const priceClause = priceText ? `цена ${priceText}` : 'цену уточняйте в автосалоне'
    const cityName = String(car.city || '').trim()
    const cityPhrase = car.city ? cityIn(car.city) : ''
    const color = String(car.color || '').trim()
    const body = String(car.bodyType || '').trim()
    const gearbox = String(car.gearboxType || '').trim()
    const drive = String(car.driveType || '').trim()
    const engineType = String(car.engineType || '').trim()
    const vin = String(car.vin || '').trim()
    const highlights = carHighlights(car.configuration)

    const titleBase = [brandModel, year].filter(Boolean).join(' ')
    let title
    if (isNew) {
        const enginePart = [engineLiters, carGearboxShort(gearbox)].filter(Boolean).join(' ')
        const techParts = [enginePart, power ? `${power} л.с.` : ''].filter(Boolean)
        title = `${titleBase} новый${cityPhrase ? ` ${cityPhrase}` : ''}`
            + (priceText ? ` — ${priceText}` : '')
            + (techParts.length ? `, ${techParts.join(', ')}` : '')
    } else {
        const priceCity = [priceText, cityName].filter(Boolean).join(', ')
        const extras = []
        if (gearbox) extras.push(carGearboxShort(gearbox))
        if (drive) extras.push(carDriveShort(drive))
        if (mileage > 0) extras.push(`${formatPrice(mileage)} км`)
        title = titleBase
            + (priceCity ? `: ${priceCity}` : '')
            + ' — с пробегом'
            + (extras.length ? `, ${extras.join(', ')}` : '')
    }

    const detailParts = []
    if (color) detailParts.push(`${lowerFirst(color)} цвет`)
    if (body) detailParts.push(lowerFirst(body))
    if (engineLiters) detailParts.push(`${engineLiters} л${power ? ` / ${power} л.с.` : ''}`)
    if (engineType) detailParts.push(carEngineProse(engineType))
    if (gearbox) detailParts.push(carGearboxProse(gearbox))
    if (drive) detailParts.push(`${lowerFirst(drive)} привод`)

    const conditionText = isNew
        ? 'новый автомобиль'
        : (mileage > 0 ? `с пробегом ${formatPrice(mileage)} км` : 'с пробегом')
    let description = `${brandModel} ${year} года — ${conditionText}`
        + (cityPhrase ? ` ${cityPhrase}` : '')
        + `: ${priceClause}.`
    if (detailParts.length) description += ` Характеристики: ${detailParts.join(', ')}.`
    if (highlights.length) description += ` В комплектации: ${highlights.join(', ')}.`
    if (vin) description += ` VIN: ${vin}.`
    description += ` Купить ${isNew ? 'новый' : 'с пробегом'} в автосалоне Автосеть.РФ — проверка, кредит и обмен. ☎ 8-800-500-11-56.`

    const keywords = [
        `${brandModel} ${year}`,
        `купить ${brandModel} ${year}`,
        ...highlights,
        car.city ? `${brandModel} ${car.city}` : '',
    ].filter(Boolean).join(', ')

    const currentYear = new Date().getFullYear()
    const age = year ? Math.max(1, currentYear - Number(year)) : 0
    const yearlyMileage = !isNew && mileage > 0 && age > 0 ? Math.round(mileage / age) : 0

    const whyBuy = []
    if (isNew) {
        whyBuy.push(`Новый ${brandModel} ${year} года без пробега — автомобиль можно осмотреть и оформить${cityPhrase ? ` ${cityPhrase}` : ''}.`)
    } else if (mileage > 0) {
        let mileageLine = `Пробег ${formatPrice(mileage)} км`
        if (yearlyMileage > 0 && age >= 2) mileageLine += ` — примерно ${formatPrice(yearlyMileage)} км в год`
        if (yearlyMileage > 0 && yearlyMileage <= 15000) mileageLine += ', умеренно для своего года'
        whyBuy.push(`${mileageLine}.`)
    }

    const techParts = []
    if (engineType) techParts.push(carEngineProse(engineType))
    if (engineLiters) techParts.push(`${engineLiters} л`)
    if (power) techParts.push(`${power} л.с.`)
    if (gearbox) techParts.push(carGearboxProse(gearbox))
    if (drive) techParts.push(`${lowerFirst(drive)} привод`)
    if (techParts.length) {
        const benefits = []
        if (/Автомат|Робот|Вариатор/i.test(gearbox)) benefits.push('коробка удобна в городском трафике')
        else if (gearbox) benefits.push('механика проста в обслуживании')
        if (/Полн/i.test(drive)) benefits.push('полный привод увереннее на зимней дороге и грунтовке')
        whyBuy.push(`Двигатель и трансмиссия: ${techParts.join(', ')}${benefits.length ? ` — ${benefits.join('; ')}` : ''}.`)
    }

    if (highlights.length) whyBuy.push(`В комплектации заявлены: ${highlights.join(', ')}.`)
    if (body || color) {
        const bodyColor = [body ? `кузов — ${lowerFirst(body)}` : '', color ? `цвет — ${lowerFirst(color)}` : ''].filter(Boolean)
        whyBuy.push(`${bodyColor.join(', ')}.`.replace(/^./, char => char.toUpperCase()))
    }
    if (car.city) whyBuy.push(`Автомобиль находится ${cityIn(car.city)} — можно записаться на осмотр и проверить его вживую.`)
    whyBuy.push(`Оформление — в автосалоне Автосеть.РФ: доступны кредит и трейд-ин${priceText ? `, цена — ${priceText}` : ''}.`)

    const whatCheck = []
    if (isNew) {
        whatCheck.push('Новый автомобиль: сверьте комплектацию, цвет и VIN с договором и спецификацией.')
        whatCheck.push('Уточните у менеджера сроки передачи автомобиля и условия гарантии.')
        if (highlights.length) whatCheck.push(`Проверьте наличие заявленных опций: ${highlights.join(', ')}.`)
    } else {
        if (mileage > 0) whatCheck.push(`Пробег ${formatPrice(mileage)} км — при осмотре сверьте его с сервисной историей и документами.`)
        if (age >= 5) whatCheck.push(`Автомобиль ${year} года — уточните количество владельцев и историю обслуживания.`)
        if (gearbox) {
            if (/Механ/i.test(gearbox)) whatCheck.push('Проверьте работу сцепления и чёткость переключения передач на тест-драйве.')
            else whatCheck.push(`Проверьте работу ${carGearboxGenitive(gearbox)} на прогретом автомобиле, без рывков и посторонних шумов.`)
        }
        if (/Дизел/i.test(engineType)) whatCheck.push('Для дизельного двигателя проверьте состояние топливной системы и отсутствие ошибок.')
        else if (/Гибрид|Электро/i.test(engineType)) whatCheck.push('Проверьте состояние высоковольтной батареи и запас хода.')
        else if (mileage >= 150000) whatCheck.push('При таком пробеге обратите внимание на состояние двигателя, подвески и рулевого управления.')
        if (/Полн/i.test(drive)) whatCheck.push('Проверьте работу полного привода и отсутствие ошибок по трансмиссии.')
        if (highlights.length) whatCheck.push(`Сверьте наличие заявленных опций: ${highlights.join(', ')}.`)
    }
    whatCheck.push('Запишитесь на осмотр в автосалон: специалист покажет автомобиль и поможет с оформлением.')

    return {title, description, keywords, whyBuy, whatCheck}
}

async function getSimilarCarCards(carData, limit = 4) {
    const autoType = Number(carData.old) === 0 ? 'new' : 'used'
    const attempts = []
    if (carData.brand && carData.model) attempts.push({brand: carData.brand, model: carData.model, autoType})
    if (carData.brand) attempts.push({brand: carData.brand, autoType})
    if (carData.city && carData.bodyType) attempts.push({city: carData.city, bodyType: carData.bodyType, autoType})
    if (carData.city) attempts.push({city: carData.city, autoType})

    const seenIds = new Set([String(carData.id)])
    const seenLinks = new Set([(carVin(carData.vin) || String(carData.linkId || '').trim()).toUpperCase()])
    const items = []
    for (const filters of attempts) {
        if (items.length >= limit) break
        const list = await GetListService.getList({...filters, limit: limit * 3 + 4, offset: 0}).catch(() => null)
        for (const item of list?.items || []) {
            const id = String(item.id)
            const link = (carVin(item.vin) || String(item.linkId || '').trim()).toUpperCase()
            if (seenIds.has(id) || (link && seenLinks.has(link))) continue
            seenIds.add(id)
            if (link) seenLinks.add(link)
            items.push(item)
            if (items.length >= limit) break
        }
    }
    return buildCarsView(items)
}

// schema.org Car + Offer для карточки авто: разметка на тех же данных, что видны на странице
function buildCarSchema(car, url, description = '', dealer = null) {
    const mileage = Number(car.milleage)
    const capacity = Number(car.engineCapacity)
    const power = Number(car.enginePower)
    const hasMileage = Number.isFinite(mileage) && mileage > 0
    const hasDisplacement = Number.isFinite(capacity) && capacity > 0
    const hasPower = Number.isFinite(power) && power > 0
    const vin = carVin(car.vin)
    const images = (Array.isArray(car.images) ? car.images : []).map(src => {
        const big = src.replace('_small.webp', '_big.webp')
        return /^https?:\/\//.test(big) ? big : `${SCHEMA_SITE}${big.startsWith('/') ? '' : '/'}${big}`
    })
    const today = new Date()
    const priceValidUntil = new Date(today.getTime() + 30 * 24 * 60 * 60 * 1000)
    const isoDate = date => date.toISOString().slice(0, 10)
    const seller = dealer
        ? buildDealerSchemaData(buildDealerView(dealer, {map: false}), false)
        : {'@type': 'Organization', name: 'Автосеть.РФ', url: SCHEMA_SITE}

    const schema = {
        '@context': 'https://schema.org',
        // Product даёт сниппет с ценой, Car сохраняет автомобильные свойства
        '@type': ['Product', 'Car'],
        name: `${car.brand} ${car.model} ${car.yearReleased}`,
        ...(description ? {description} : {}),
        brand: {'@type': 'Brand', name: car.brand},
        model: car.model,
        ...(vin ? {vehicleIdentificationNumber: vin} : {}),
        productionDate: String(car.yearReleased),
        vehicleModelDate: String(car.yearReleased),
        modelDate: String(car.yearReleased),
        url,
        image: images.length ? images : `${SCHEMA_SITE}/st/auto.webp`,
        ...(car.color ? {color: car.color} : {}),
        ...(car.bodyType ? {bodyType: car.bodyType} : {}),
        ...(hasMileage ? {mileageFromOdometer: {'@type': 'QuantitativeValue', value: mileage, unitCode: 'KMT'}} : {}),
        ...(car.gearboxType ? {vehicleTransmission: CAR_GEARBOX_SCHEMA[car.gearboxType] || car.gearboxType} : {}),
        ...(car.engineType ? {fuelType: CAR_FUEL_SCHEMA[car.engineType] || car.engineType} : {}),
        ...(CAR_DRIVE_SCHEMA[car.driveType] ? {driveWheelConfiguration: CAR_DRIVE_SCHEMA[car.driveType]} : {}),
        ...(hasDisplacement || hasPower ? {
            vehicleEngine: {
                '@type': 'EngineSpecification',
                ...(hasDisplacement
                    ? {engineDisplacement: {'@type': 'QuantitativeValue', value: Number((capacity / 1000).toFixed(1)), unitCode: 'LTR'}}
                    : {}),
                ...(hasPower ? {enginePower: {'@type': 'QuantitativeValue', value: power, unitCode: 'BHP'}} : {}),
            },
        } : {}),
        offers: {
            '@type': 'Offer',
            url,
            price: Number(car.price),
            priceCurrency: 'RUB',
            availability: 'https://schema.org/InStock',
            itemCondition: Number(car.old) === 0
                ? 'https://schema.org/NewCondition'
                : 'https://schema.org/UsedCondition',
            dateModified: isoDate(today),
            priceValidUntil: isoDate(priceValidUntil),
            seller,
        },
    }

    // '<' экранируем, чтобы данные не могли закрыть тег script
    return JSON.stringify(schema).replaceAll('<', '\\u003c')
}

function buildFaqSchema(items) {
    if (!items || !items.length) return ''
    const schema = {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: items.map(item => ({
            '@type': 'Question',
            name: item.question,
            acceptedAnswer: {
                '@type': 'Answer',
                text: item.answer,
            },
        })),
    }
    return JSON.stringify(schema).replaceAll('<', '\\u003c')
}

// хлебные крошки в разметке: уровни повторяют видимую строку под шапкой.
// Google требует item у каждого уровня (у последнего допустимо опустить), поэтому
// крошку без ссылки в середине — модель без посадочной — в разметку не берём:
// иначе Search Console ругается «Missing field "item" (in "itemListElement")»
function buildBreadcrumbSchema(items, pageUrl = '') {
    const levels = items
        .map((item, index) => index === items.length - 1 && !item.url && pageUrl
            ? {...item, url: pageUrl}
            : item)
        .filter(item => item.url)

    const schema = {
        '@context': 'https://schema.org',
        '@type': 'BreadcrumbList',
        itemListElement: levels.map((item, index) => ({
            '@type': 'ListItem',
            position: index + 1,
            name: item.name,
            item: item.url,
        })),
    }

    return JSON.stringify(schema).replaceAll('<', '\\u003c')
}

// устаревшие адреса /cars/car.html?id=<uuid> остались в поисковой выдаче:
// 410 Gone удаляет их из индекса быстрее, чем редирект в каталог
function legacyCarPage(req, res) {
    return sendGone(res, pageAssets())
}

async function carAlone(req, res) {

    if (req.params.brand.startsWith('src')) {
        return res.send(); // Пропускает этот маршрут и идет искать другие (или выдаст 404)
    }

    try {
        const {brand, model, linkId} = req.params;
        if (!linkId) return res.send()

        let manifest = manifest_links['cars/car.html']

        if (!manifest) return res.status(404).send('Vite manifest not found');


        let jsFiles = manifestImports(manifest)
        let carjs = manifest.file

        const cssFiles = collectCss(manifest_links, 'cars/car.html')

        let carData = await A_car.getAutoByLinkId(linkId)
        if (!carData) carData = await A_car.getAutoByLegacyLinkId(brand, model, linkId)

        // авто удалено: 410 Gone, чтобы адрес ушёл из индекса, а не склеивался с посадочной
        if (!carData) {
            return sendGone(res, pageAssets())
        }

        // один канонический адрес карточки: бренд, модель и VIN.
        // строчные варианты и старые адреса с ценой/пробегом уходят сюда одним 301
        const brandSlugValue = brandSlug(carData.brand || '')
        const modelSlugValue = catalogSlug(carData.model || '')
        const selfPath = carPath(carData.brand, carData.model, carCanonicalSegment(carData))
        if (decodePath(req.path) !== selfPath) {
            const queryIndex = req.originalUrl.indexOf('?')
            const query = queryIndex === -1 ? '' : req.originalUrl.slice(queryIndex)
            return res.redirect(301, selfPath + query)
        }

        // одинаковые новые авто ведут canonical на самую первую карточку группы;
        // сама страница-дубль остаётся доступной по прямому адресу
        const isNew = Number(carData.old) === 0
        let canonicalPath = selfPath
        if (isNew) {
            const primary = await A_car.getNewCarPrimary(carData).catch(() => null)
            const primarySegment = carCanonicalSegment(primary)
            if (primary && primarySegment && String(primary.id) !== String(carData.id)) {
                canonicalPath = carPath(primary.brand || carData.brand, primary.model || carData.model, primarySegment)
            }
        }

        // H1 карточки — короткое название, а title и description собираем под запросы
        // «бренд модель год купить с пробегом город», добавляя цвет, кузов, КПП и опции
        const displayBrand = carData.brand
        const displayModel = carData.model
        const carName = `${displayBrand} ${displayModel} ${carData.yearReleased}`
        const {title, description, keywords, whyBuy, whatCheck} = buildCarSeo(carData)
        const carDealer = await findCarDealer(carData)
        const carSchemaJson = buildCarSchema(carData, SCHEMA_SITE + canonicalPath, description, carDealer)

        // тип карточки в крошках: клик по крошке открывает каталог в том же срезе
        const crumbAutoType = isNew ? 'new' : 'used'
        const allBrandsForCrumbs = await A_car.getCarCount().catch(() => [])
        const brandStats = allBrandsForCrumbs.find(row => brandSlug(row.name || '') === brandSlugValue) || null
        const catalogTotals = {count: 0, newCount: 0, usedCount: 0}
        const seenBrandKeys = new Set()
        for (const row of allBrandsForCrumbs) {
            const key = String(row.name || '').trim().toUpperCase()
            if (!key || seenBrandKeys.has(key)) continue
            seenBrandKeys.add(key)
            catalogTotals.count += Number(row.count) || 0
            catalogTotals.newCount += Number(row.newCount) || 0
            catalogTotals.usedCount += Number(row.usedCount) || 0
        }
        const carsCrumbHref = autoTypeHref('/cars', crumbAutoType, catalogTotals)
        const brandCrumbHref = brandSlugValue
            ? autoTypeHref(`/cars/${brandSlugValue}`, crumbAutoType, brandStats)
            : carsCrumbHref
        // модель в крошках ссылается на посадочную только если она существует, иначе остаётся названием
        let modelCrumbUrl = ''
        let modelCrumbHref = ''
        if (brandSlugValue && modelSlugValue) {
            const modelIndex = buildModelClusters(await A_car.getModelCounts(carData.brand))
            const cluster = findCluster(modelIndex, carData.model)
            if (cluster && isCatalogPageVisible(`/cars/${brandSlugValue}/${cluster.slug}`, cluster.count, MODEL_INITIAL_MIN_CARS)) {
                modelCrumbHref = autoTypeHref(`/cars/${brandSlugValue}/${cluster.slug}`, crumbAutoType, cluster)
                modelCrumbUrl = `${SCHEMA_SITE}${modelCrumbHref}`
            }
        }
        const citySlugValue = catalogSlug(carData.city || '')
        let cityPagePath = ''
        if (citySlugValue) {
            const cityCounts = await A_car.getCityCounts().catch(() => [])
            const cityRow = cityCounts.find(row => String(row.city || '').trim().toUpperCase() === String(carData.city || '').trim().toUpperCase())
            if (isCatalogPageVisible(`/cars/${citySlugValue}`, Number(cityRow?.count) || 0, LANDING_INITIAL_MIN_CARS)) {
                cityPagePath = `/cars/${citySlugValue}`
            }
        }
        const similarCars = await getSimilarCarCards(carData).catch(() => [])
        const similarLinks = []
        if (modelCrumbHref) {
            similarLinks.push({href: modelCrumbHref, label: `Все ${displayBrand} ${displayModel}${isNew ? ' новые' : ' с пробегом'}`})
        }
        if (brandSlugValue) {
            similarLinks.push({href: brandCrumbHref, label: `Все ${displayBrand}${isNew ? ' новые' : ' с пробегом'}`})
        }
        if (cityPagePath) {
            similarLinks.push({href: cityPagePath, label: `Автомобили ${cityIn(carData.city)}`})
        }
        const breadcrumbSchemaJson = buildBreadcrumbSchema([
            {name: 'Главная', url: `${SCHEMA_SITE}/`},
            {name: 'Автомобили', url: `${SCHEMA_SITE}${carsCrumbHref}`},
            ...(brandSlugValue
                ? [{name: carData.brand, url: `${SCHEMA_SITE}${brandCrumbHref}`}]
                : []),
            ...(carData.model
                ? [{name: `${carData.brand} ${carData.model}`, ...(modelCrumbUrl ? {url: modelCrumbUrl} : {})}]
                : []),
            {name: carName},
        ], SCHEMA_SITE + canonicalPath)

        res.render('car', {
            carName,
            carSchemaJson,
            breadcrumbSchemaJson,
            title,
            description,
            keywords,
            seoBlocks: {whyBuy, whatCheck},
            similarCars,
            similarLinks,
            jsFiles,
            carjs,
            cssFiles,
            carData,
            brand, model, linkId,
            canonicalUrl: canonicalPath ? SCHEMA_SITE + canonicalPath : '',
            brandSlugValue,
            modelSlugValue,
            carsCrumbHref,
            brandCrumbHref,
            modelCrumbHref
        });
    } catch (error) {
        console.error('Error rendering car page:', error);
        res.status(500).send('Internal Server Error');
    }
    return res

}

// старый сайт открывал бронирование по VIN: /reserve?vin=... — так индексировалась бОльшая часть сайта.
// авто ещё в продаже → 301 на карточку, иначе 410: адрес уходит из индекса
async function legacyReserve(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()

    const vin = typeof req.query.vin === 'string' ? req.query.vin.trim() : ''
    const auto = typeof req.query.auto === 'string' ? req.query.auto.trim() : ''
    // действующее бронирование передаёт auto=brand/model/linkId — эту форму не трогаем
    if (!vin || auto) return next()

    let car = null
    try {
        car = await A_car.getAutoByVin(vin)
    } catch (error) {
        return next()
    }

    if (car && car.brand && carCanonicalSegment(car)) {
        return res.redirect(301, carPath(car.brand, car.model, carCanonicalSegment(car)))
    }

    return sendGone(res, pageAssets())
}

async function buyoutPage(req, res) {
    const manifest = manifest_links['index.html']

    if (!manifest) return res.status(404).send('Vite manifest not found');

    const jsFiles = manifestImports(manifest)

    let css1
    for (const manifestKey in manifest_links) {
        if (manifestKey.includes('_style-') && manifestKey.includes('.css')) css1 = manifestKey.slice(1)
    }

    // Выполняем GET-запрос //  лучше полагаться к стороннему сервису
    // const targetUrl = 'https://live.autonet.pro/api/auto/getBrands'; // Адрес стороннего сервера
    // const response = await fetch(targetUrl);
    // if (!response.ok) throw new Error(`22===22 Ошибка сервера: ${response.status}`);
    // const data = await response.json(); // Парсим JSON из ответа
    // console.log('22==22 data = ', data)


    res.render('buyout', {
        jsFiles,
        css1,
    })
    return res
}

const CONTACTS_TITLE = 'Контакты - Автосеть.РФ'
const CONTACTS_DESCRIPTION = 'Контактная информация компании Автосеть.РФ. Адреса дилерских и сервисных центров. Получить подробную информацию вы можете по телефону: 8-800-500-11-56. Звоните!'
const CONTACTS_CANONICAL = 'https://xn--80aej9aped4f.xn--p1ai/contacts/'
const CONTACT_REVIEW_PLATFORMS = [
    ['Яндекс', 'reviews_yandex'],
    ['Google', 'reviews_google'],
    ['2ГИС', 'reviews_2gis'],
    ['Авито', 'reviews_avito'],
]

function buildContactGroups(rows) {
    const groups = new Map()
    for (const row of rows) {
        const city = row.city || 'Другой город'
        if (!groups.has(city)) groups.set(city, [])
        const view = buildDealerView(row, {map: false})
        groups.get(city).push({
            ...view,
            city,
            pageUrl: row.link ? encodeURI(row.link) : '',
            reviewLinks: CONTACT_REVIEW_PLATFORMS
                .map(([name, field]) => ({name, url: String(row[field] || '').trim()}))
                .filter((item) => item.url),
        })
    }
    return [...groups.keys()]
        .sort((a, b) => a.localeCompare(b, 'ru'))
        .map((city) => ({city, dealers: groups.get(city)}))
}

async function contactsPage(req, res) {
    try {
        // канонический адрес — со слешем на конце, как у остальных серверных страниц
        if (!req.path.endsWith('/')) {
            const query = req.originalUrl.slice(req.path.length)
            return res.redirect(301, '/contacts/' + query)
        }

        const rows = await dealers.findAll({
            attributes: ['id', 'city', 'url', 'coords', 'address', 'tel', 'days', 'profile', 'brands', 'email', 'link',
                'reviews_yandex', 'reviews_google', 'reviews_2gis', 'reviews_avito'],
            order: [['id', 'ASC']],
            raw: true,
        })

        res.render('contacts', {
            ...contactAssets(),
            cityGroups: buildContactGroups(rows),
            title: CONTACTS_TITLE,
            description: CONTACTS_DESCRIPTION,
            canonicalUrl: CONTACTS_CANONICAL,
        })
    } catch (error) {
        console.error('Error rendering contacts page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}

async function dealerPage(req, res) {
    try {
        const dealer = await dealers.findOne({
            where: {link: `/contacts/${req.params.slug}`},
            attributes: ['id', 'city', 'url', 'coords', 'address', 'tel', 'days', 'profile', 'brands', 'email', 'link'],
            raw: true,
        })

        if (!dealer) return res.status(404).render('404', {confirm: '', ...pageAssets()})

        const view = buildDealerView(dealer)
        const title = `${dealer.city}, ${view.addressText} — дилерский центр Автосеть.РФ`
        const description = `Дилерский центр Автосеть.РФ: ${dealer.city}, ${view.addressText}.`
            + (dealer.tel ? ` Телефон: ${dealer.tel}.` : '')
            + (dealer.days ? ` Режим работы: ${dealer.days}.` : '')

        res.render('dealer', {
            ...contactAssets(),
            ...view,
            title,
            description,
        })
    } catch (error) {
        console.error('Error rendering dealer page:', error)
        res.status(500).send('Internal Server Error')
    }
    return res
}


// прогреваем страницы тем же кодом, что и обычные запросы: делаем лёгкие
// заглушки req/res, а шаблон рендерим через настоящее Express-приложение
function renderPageToCache(app, {urlPath, handler, params = {}, cookie = ''}) {
    return new Promise((resolve, reject) => {
        const [pathname, search = ''] = String(urlPath).split('?')
        const query = {}
        for (const [key, value] of new URLSearchParams(search)) {
            if (query[key] === undefined) query[key] = value
            else if (Array.isArray(query[key])) query[key].push(value)
            else query[key] = [query[key], value]
        }
        const headers = {host: '127.0.0.1'}
        if (cookie) headers.cookie = cookie
        const req = {
            app,
            method: 'GET',
            url: urlPath,
            originalUrl: urlPath,
            path: pathname,
            query,
            params,
            headers,
            get(name) {
                const key = String(name || '').toLowerCase()
                return this.headers[key] || ''
            },
            ip: '127.0.0.1',
            protocol: 'https',
            secure: true,
            hostname: '127.0.0.1',
            accepts: () => 'html',
            cacheBypass: true, // рендерим заново, а не отдаём просроченный HTML
        }
        let settled = false
        const done = (result) => {
            if (settled) return
            settled = true
            resolve(result)
        }
        const fail = (error) => {
            if (settled) return
            settled = true
            reject(error instanceof Error ? error : new Error(String(error)))
        }
        const res = {
            req,
            locals: {},
            statusCode: 200,
            headersSent: false,
            status(code) {
                this.statusCode = Number(code) || this.statusCode
                return this
            },
            type() {
                return this
            },
            set() {
                return this
            },
            setHeader() {
                return this
            },
            getHeader() {
                return undefined
            },
            redirect(url) {
                const error = new Error(`редирект на ${url}`)
                error.redirect = true
                fail(error)
                return this
            },
            send(html) {
                done({status: this.statusCode, html: String(html ?? '')})
                return this
            },
            render(view, options, callback) {
                app.render(view, options, (error, html) => {
                    if (error) return fail(error)
                    if (typeof callback === 'function') return callback(null, html)
                    done({status: this.statusCode, html})
                })
            },
        }
        Promise.resolve(handler(req, res, (error) => fail(error || new Error('страница не найдена')))).catch(fail)
    })
}

// просроченную страницу обновляем в фоне, чтобы посетитель получил ответ сразу
function refreshPageInBackground(app, target) {
    if (!app || pageRefreshes.has(target.cacheKey)) return
    const promise = renderPageToCache(app, target)
        .then(({status, html}) => {
            if (status >= 300 || !html) throw new Error(`HTTP ${status}`)
            setCachedPage(target.cacheKey, html)
        })
        .catch((error) => {
            // страница удалена или переехала — старую копию не отдаём
            if (error.redirect || /^HTTP [34]/.test(error.message)) removeCachedPage(target.cacheKey)
            console.error(`[cache] ${target.urlPath}: ${error.message}`)
        })
        .finally(() => pageRefreshes.delete(target.cacheKey))
    pageRefreshes.set(target.cacheKey, promise)
}

let warmPromise = null

// прогреваем главную и все города с авто; вызывается после обновления базы и на старте сервера
export function warmPublicPagesCache(app, {log = false} = {}) {
    if (!app) return Promise.resolve({warmed: 0, total: 0})
    if (warmPromise) return warmPromise
    warmPromise = (async () => {
        const statsBeforeReset = collectCacheStats()
        const resetStartedAt = performance.now()
        refreshManifest({force: true})
        resetSsrCaches()
        const resetMs = performance.now() - resetStartedAt
        const warmStartedAt = performance.now()

        let cityLinks = []
        try {
            cityLinks = await getCityLinks()
        } catch (error) {
            console.error('[cache] не удалось получить города для прогрева:', error.message)
        }

        const pageKey = (path) => `${path}|dot8`
        const PREWARM_TOP_BRANDS = 10
        const PREWARM_TOP_BRAND_TYPES = 6
        const PREWARM_TOP_CITY_CATALOGS = 6
        let topBrands = []
        let topUsedBrands = []
        let topNewBrands = []
        let hasNewCatalog = true
        let hasUsedCatalog = true
        try {
            const brands = await A_car.getCarCount()
            const brandsWithSlug = brands
                .filter(brand => brand.name && (Number(brand.usedCount) > 0 || Number(brand.newCount) > 0))
                .map(brand => ({
                    slug: brandSlug(brand.name),
                    count: Number(brand.count) || 0,
                    usedCount: Number(brand.usedCount) || 0,
                    newCount: Number(brand.newCount) || 0,
                }))
                .filter(brand => brand.slug)
            const totalNew = brandsWithSlug.reduce((sum, brand) => sum + brand.newCount, 0)
            const totalUsed = brandsWithSlug.reduce((sum, brand) => sum + brand.usedCount, 0)
            hasNewCatalog = isCatalogPageVisible(autoTypePageKey('/cars', 'new'), totalNew, LANDING_INITIAL_MIN_CARS)
            hasUsedCatalog = isCatalogPageVisible(autoTypePageKey('/cars', 'used'), totalUsed, LANDING_INITIAL_MIN_CARS)
            topBrands = brandsWithSlug
                .slice()
                .sort((a, b) => b.count - a.count)
                .slice(0, PREWARM_TOP_BRANDS)
            topUsedBrands = brandsWithSlug
                .filter(brand => brand.usedCount > 0
                    && isCatalogPageVisible(autoTypePageKey(`/cars/${brand.slug}`, 'used'), brand.usedCount, LANDING_INITIAL_MIN_CARS))
                .sort((a, b) => b.usedCount - a.usedCount)
                .slice(0, PREWARM_TOP_BRAND_TYPES)
            topNewBrands = brandsWithSlug
                .filter(brand => brand.newCount > 0
                    && isCatalogPageVisible(autoTypePageKey(`/cars/${brand.slug}`, 'new'), brand.newCount, LANDING_INITIAL_MIN_CARS))
                .sort((a, b) => b.newCount - a.newCount)
                .slice(0, PREWARM_TOP_BRAND_TYPES)
        } catch (error) {
            console.error('[cache] не удалось получить марки для прогрева:', error.message)
        }

        const targets = [
            {cacheKey: '/', urlPath: '/', handler: indexPage},
            ...cityLinks.map((link) => ({
                cacheKey: '/' + link.slug,
                urlPath: '/' + link.slug,
                handler: cityPage,
                params: {city: link.slug},
            })),
            {cacheKey: pageKey('/cars'), urlPath: '/cars', handler: carsList, params: {}},
            ...(hasNewCatalog
                ? [{cacheKey: pageKey('/cars/new'), urlPath: '/cars/new', handler: carsList, params: {autoType: 'new'}}]
                : []),
            ...(hasUsedCatalog
                ? [{cacheKey: pageKey('/cars/used'), urlPath: '/cars/used', handler: carsList, params: {autoType: 'used'}}]
                : []),
            {cacheKey: pageKey('/promo/'), urlPath: '/promo/', handler: promoList, params: {}},
            {cacheKey: pageKey('/documents/'), urlPath: '/documents/', handler: documentsPage, params: {}},
            {cacheKey: pageKey('/reviews/'), urlPath: '/reviews/', handler: reviewsPage, params: {}},
            {cacheKey: pageKey('/contacts/'), urlPath: '/contacts/', handler: contactsPage, params: {}},
            {cacheKey: pageKey('/brands'), urlPath: '/brands', handler: brandsPage, params: {}},
            {cacheKey: pageKey('/buyout'), urlPath: '/buyout', handler: buyoutPage, params: {}},
            ...cityLinks.slice(0, PREWARM_TOP_CITY_CATALOGS).map((link) => ({
                cacheKey: pageKey('/cars/' + link.slug),
                urlPath: '/cars/' + link.slug,
                handler: carsLanding,
                params: {a: link.slug},
            })),
            ...topBrands.map((brand) => ({
                cacheKey: pageKey('/cars/' + brand.slug),
                urlPath: '/cars/' + brand.slug,
                handler: carsList,
                params: {brand: brand.slug},
            })),
            ...topUsedBrands.map((brand) => ({
                cacheKey: pageKey(`/cars/${brand.slug}/used`),
                urlPath: `/cars/${brand.slug}/used`,
                handler: carsList,
                params: {brand: brand.slug, autoType: 'used'},
            })),
            ...topNewBrands.map((brand) => ({
                cacheKey: pageKey(`/cars/${brand.slug}/new`),
                urlPath: `/cars/${brand.slug}/new`,
                handler: carsList,
                params: {brand: brand.slug, autoType: 'new'},
            })),
        ]

        let warmed = 0
        const timings = []
        for (const target of targets) {
            const pageStartedAt = performance.now()
            try {
                const {status, html} = await renderPageToCache(app, target)
                if (status >= 300 || !html) throw new Error(`HTTP ${status}`)
                setCachedPage(target.cacheKey, html)
                warmed++
            } catch (error) {
                console.error(`[cache] ${target.urlPath}: ${error.message}`)
            } finally {
                timings.push(`${target.urlPath}=${(performance.now() - pageStartedAt).toFixed(1)}мс`)
            }
        }
        const warmMs = performance.now() - warmStartedAt

        if (log) {
            console.log(`[cache] сброс за ${resetMs.toFixed(1)} мс; до сброса: ${JSON.stringify(statsBeforeReset)}`)
            console.log(`[cache] прогрето ${warmed} из ${targets.length} страниц за ${warmMs.toFixed(1)} мс: ${timings.join(', ')}`)
        }
        return {warmed, total: targets.length, resetMs: Math.round(resetMs), warmMs: Math.round(warmMs)}
    })().finally(() => {
        warmPromise = null
    })
    return warmPromise
}

export default router;