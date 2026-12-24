import '../loadEnv.js' // первым: SMTP-настройки нужны до создания транспорта в sendEmail
import fs from 'fs';
import * as fs_promises from 'node:fs/promises'
import path from 'path';
import {fileURLToPath} from 'url';
import {FolderForSitemap, isLocal} from "../constants.js";
import {open} from 'sqlite';
import sqlite3 from 'sqlite3';
import {sitePages} from '../../sitePages.js'
import {catalogSlug, carFriendly, carPath, buildModelClusters, clusterCityCounts} from '../shared/catalogUrls.js'
import {bodyInfo, GEARBOXES, PRICE_BUCKETS} from '../shared/filterLandings.js'
import {
    MODEL_INITIAL_MIN_CARS,
    LANDING_INITIAL_MIN_CARS,
    refreshCatalogVisibility,
    isCatalogPageVisible,
    autoTypePageKey,
} from '../shared/catalogVisibility.js'
import {buildBlogSitemapXml} from '../shared/blogSitemap.js'
import {
    buildNewCarPrimaryMap,
    isPrimaryNewCar,
    newCarPrimaryFilterSql,
} from '../shared/newCarDuplicates.js'
import {loadLastmodRegistry, saveLastmodRegistry, resolveStaticLastmod, maxDate} from '../shared/sitemapLastmod.js'
import {buildCatalogSignatures, carCardSignature} from '../shared/sitemapCarSignatures.js'
import xml2js from "xml2js";
import {sendEmail} from "../post/sendEmail.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
// абсолютные пути: при запуске из cron текущая папка другая, и sqlite создавал пустую базу рядом
const DB_PATH = path.resolve(__dirname, '../../database.sqlite')
const CLIENT_DB_PATH = path.resolve(__dirname, '../../client.sqlite')

const SITE_ORIGIN = 'https://xn--80aej9aped4f.xn--p1ai'
const SITEMAP_PATH = FolderForSitemap + '/sitemap.xml';
// резервная копия для сравнения дат больше не лежит в публичной папке сайта
const SITEMAP_PATH2 = path.resolve(__dirname, '../../sitemap2.xml');
const LEGACY_SITEMAP_PATH2 = FolderForSitemap + '/sitemap2.xml';
// реестр хэшей статических страниц: дата меняется только при изменении контента
const LASTMOD_REGISTRY_PATH = path.resolve(__dirname, '../../sitemap-lastmod.json')
const parser = new xml2js.Parser({explicitArray: false});
const builder = new xml2js.Builder({
    xmldec: {version: '1.0', encoding: 'UTF-8'}
});

let links = []
let newLinks = [] // новые авто
const linksByLoc = new Set()
let carSignatures = new Map()

// даты изменений акций/контактов/статей берём из истории, но только за период после прошлого запуска sitemap:
// всё, что менялось раньше, уже имеет свою дату в старом sitemap
let historySince = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
try {
    historySince = fs.statSync(SITEMAP_PATH).mtime
} catch (error) {
    console.log('Не удалось определить дату прошлого sitemap, смотрим историю за 7 дней')
}

// 1. Чтение исходного XML-файла
const xmlData = fs.readFileSync(SITEMAP_PATH, 'utf-8');
// 2. Конвертация XML в JSON объект
let result = await parser.parseStringPromise(xmlData);

const oldSitemapNodes = Array.isArray(result.urlset.url) ? result.urlset.url : [result.urlset.url]
// слеш на конце для поиска даты не важен: акции раньше лежали в sitemap со слешем, статьи — без
const normalizeLoc = (loc) => String(loc || '').replace(/\/+$/, '')
const oldLastmod = new Map()
for (const node of oldSitemapNodes) {
    const key = normalizeLoc(node.loc)
    // в старом sitemap могли быть дубли адреса с разными датами — берём самую свежую
    if (!oldLastmod.has(key) || String(node.lastmod) > oldLastmod.get(key)) {
        oldLastmod.set(key, node.lastmod)
    }
}
const today = new Date().toISOString().split('T')[0]

const lastmodRegistry = loadLastmodRegistry(LASTMOD_REGISTRY_PATH)
// даты из sitePages для хабов: понадобятся, если в БД ещё нет данных
const rootFallbackDates = new Map()
// дату этих страниц задаёт БД, а не шаблон
const HUB_PATHS = new Set(['/news', '/promo', '/reviews', '/documents'])
let staticChanges = 0

// SSR и каталог живут данными: хэшировать их собранные оболочки нельзя
function isNonStaticPage(pathname) {
    const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
    return clean === '/' || clean === '/brands' || clean === '/cars'
        || clean.startsWith('/cars/') || HUB_PATHS.has(clean)
}

// создавать sitemap будем каждый раз заново, а старый сохраним в копию
// создание копии
await makeDoubleOldSitemap()
// подписи каталога для lastmod: считаем до сборки, они нужны и статическому костяку
await loadCatalogSignatures()
// создание костяка из файла sitePages
await addRootPages()
// посадочные моделей и городов — только те, что проходят порог по количеству авто
await addCatalogPages()
// фильтровые посадочные матрицы: город × кузов × цена, город × КПП, кузов × цена
await addLandingPages()
// акции, контакты и статьи — из client.sqlite, даты обновления — из истории изменений
await addClientDbPages()
// получаю список всех авто и добавляю, дату обновления беру со старого sitemap
await addAllAuto()

const sitemapSaved = await saveFileSitemap(links)
await saveNewLinks(newLinks)
if (sitemapSaved) {
    pruneDataRegistry()
    saveLastmodRegistry(LASTMOD_REGISTRY_PATH, lastmodRegistry)
}




function addLink(loc, lastmod) {
    const key = normalizeLoc(loc)
    if (linksByLoc.has(key)) return
    linksByLoc.add(key)
    links.push({
        loc,
        // если с прошлого запуска изменений не было, оставляем дату из старого sitemap
        lastmod: lastmod || oldLastmod.get(key) || today, // Формат YYYY-MM-DD
    })
}

// страницы каталога: дата меняется только когда изменилась подпись их состава
function resolveDataLastmod(loc, signature, fallbackLastmod) {
    const key = normalizeLoc(loc)
    const oldDate = maxDate(oldLastmod.get(key), fallbackLastmod)
    if (!signature) return oldDate || today
    const registryKey = `data:${key}`
    const entry = lastmodRegistry[registryKey]
    if (!entry || entry.kind !== 'data') {
        const lastmod = oldDate || today
        lastmodRegistry[registryKey] = {kind: 'data', hash: signature, lastmod}
        return lastmod
    }
    if (entry.hash === signature) {
        const lastmod = maxDate(entry.lastmod, oldDate) || today
        lastmodRegistry[registryKey] = {kind: 'data', hash: signature, lastmod}
        return lastmod
    }
    lastmodRegistry[registryKey] = {kind: 'data', hash: signature, lastmod: today}
    return today
}

function addDataLink(loc, {signature, fallbackLastmod, images} = {}) {
    const key = normalizeLoc(loc)
    if (linksByLoc.has(key)) return
    const relative = key.startsWith(SITE_ORIGIN) ? key.slice(SITE_ORIGIN.length) : key
    const resolvedSignature = signature !== undefined
        ? signature
        : carSignatures.get(normalizeLoc(relative))
    linksByLoc.add(key)
    const item = {
        loc,
        lastmod: resolveDataLastmod(loc, resolvedSignature, fallbackLastmod),
    }
    if (images && images.length) {
        item['image:image'] = images.map(imageLoc => ({'image:loc': imageLoc}))
    }
    links.push(item)
}

function pruneDataRegistry() {
    const current = new Set(links.map(item => normalizeLoc(item.loc)))
    for (const key of Object.keys(lastmodRegistry)) {
        if (key.startsWith('data:') && !current.has(key.slice(5))) {
            delete lastmodRegistry[key]
        }
    }
}

async function loadCatalogSignatures() {
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
    })
    try {
        const cars = await db.all(`
            SELECT ac.id,
                   ac.prop_guarantee as linkId,
                   ac.prop_brand as brand,
                   ac.prop_model as model,
                   ac.prop_year as year,
                   ac.price,
                   ac.prop_milleage as milleage,
                   ac.prop_city as city,
                   ac.prop_body_type as body,
                   ac.prop_transmission_type as gearbox,
                   COALESCE(ac.old, 1) as old,
                   ac.images,
                   ac.prop_description as description
            FROM a_car ac
            WHERE ${newCarPrimaryFilterSql('ac')}
        `)
        const brands = await db.all(`
            SELECT sec.brand as name
            FROM a_section sec
            WHERE sec.brand IS NOT NULL
              AND sec.brand != ''
            GROUP BY sec.brand
        `)
        carSignatures = buildCatalogSignatures(cars, brands.map(brand => brand.name))
        console.log(`подписи каталога: ${carSignatures.size} адресов`)
    } finally {
        await db.close()
    }
}

async function makeDoubleOldSitemap() {
    try {
        await fs_promises.copyFile(SITEMAP_PATH, SITEMAP_PATH2);
        if (path.resolve(LEGACY_SITEMAP_PATH2) !== path.resolve(SITEMAP_PATH2)) {
            // старую публичную копию убираем, чтобы её не отдавал веб-сервер
            await fs_promises.rm(LEGACY_SITEMAP_PATH2, {force: true});
        }
        console.log('Файл успешно скопирован');
    } catch (error) {
        console.error('Ошибка при копировании:', error);
    }
}

async function addRootPages() {
    for (let page of sitePages) {
        page = page.split(' 👉 ')

        // разделы канонически живут со слешем на конце, карточки авто и файлы — без него
        let loc = page[0]
        const explicitDate = page[1]
        const pathname = new URL(loc).pathname
        const cleanPathname = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
        if (cleanPathname !== '/brands' && !pathname.startsWith('/cars') && !pathname.includes('.') && !pathname.endsWith('/')) loc += '/'

        // хабы разделов добавит addClientDbPages: их дата приходит из БД
        if (HUB_PATHS.has(pathname.replace(/\/+$/, ''))) {
            rootFallbackDates.set(loc, explicitDate)
            continue
        }
        if (isNonStaticPage(pathname)) {
            if (carSignatures.has(normalizeLoc(cleanPathname))) addDataLink(loc, {fallbackLastmod: explicitDate})
            else addLink(loc, explicitDate)
            continue
        }

        const {lastmod, changed} = resolveStaticLastmod({
            loc,
            pathname,
            explicitDate,
            oldLastmod: oldLastmod.get(normalizeLoc(loc)),
            today,
            registry: lastmodRegistry,
            frontDir: FolderForSitemap,
        })
        if (changed) staticChanges++
        addLink(loc, lastmod)
    }

    saveLastmodRegistry(LASTMOD_REGISTRY_PATH, lastmodRegistry)
    if (staticChanges) console.log(`lastmod по изменению контента: ${staticChanges} стр.`)
}

async function addClientDbPages() {
    const db = await open({
        filename: CLIENT_DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
    })

    try {
        const promos = await db.all(`
            SELECT id, code
            FROM promo
            WHERE active = 1
              AND code IS NOT NULL
              AND code <> ''
        `)
        // блог уходит в отдельный sitemap-blog.xml, в основном остаются только новости
        const newsItems = await db.all(`
            SELECT id, url
            FROM news
            WHERE active = 1
              AND url IS NOT NULL
              AND url <> ''
              AND (section IS NULL OR section = '')
        `)
        const blogItems = await db.all(`
            SELECT id, url, section, date
            FROM news
            WHERE active = 1
              AND url IS NOT NULL
              AND url <> ''
              AND section IN ('obzory', 'sravneniya', 'gaidy')
        `)
        const dealers = await db.all(`
            SELECT id, link
            FROM dealers
            WHERE link IS NOT NULL
              AND link <> ''
        `)

        const promoDates = await getHistoryDates(db, 'promo_id')
        const newsDates = await getHistoryDates(db, 'news_id')
        const dealerDates = await getHistoryDates(db, 'dealer_id')

        // канонический адрес акции — без слеша на конце (см. views/promo.ejs)
        for (const promo of promos) addLink(`${SITE_ORIGIN}/promo/${promo.code}`, promoDates.get(promo.id))
        // адрес статьи в базе уже канонический, со слешем на конце
        for (const item of newsItems) addLink(`${SITE_ORIGIN}/${item.url.replace(/^\/+/, '')}`, newsDates.get(item.id))
        for (const dealer of dealers) addLink(`${SITE_ORIGIN}/${dealer.link.replace(/^\/+/, '')}`, dealerDates.get(dealer.id))

        // хабы разделов: дата — из данных БД, а не из шаблона
        for (const [loc, date] of await getHubDates(db)) {
            addLink(loc, maxDate(date, rootFallbackDates.get(loc), oldLastmod.get(normalizeLoc(loc))))
        }

        // отдельный карта-файл блога; при пустом блоге остаётся валидный пустой urlset
        const blogXml = buildBlogSitemapXml({
            origin: SITE_ORIGIN,
            posts: blogItems,
            dates: newsDates,
            today,
        })
        fs.writeFileSync(path.join(FolderForSitemap, 'sitemap-blog.xml'), blogXml, 'utf-8')
        console.log(`sitemap-blog.xml обновлён: статей ${blogItems.length}`)
    } finally {
        await db.close()
    }
}

// дата последнего изменения каждой записи за период; более старые даты уже есть в старом sitemap
async function getHistoryDates(db, column) {
    const rows = await db.all(`
        SELECT ${column} AS id, date(MAX(datetime(created_at))) AS lastmod
        FROM changeHistory
        WHERE ${column} IS NOT NULL
          AND datetime(created_at) >= datetime(?)
        GROUP BY ${column}
    `, [historySince.toISOString()])
    return new Map(rows.map((row) => [row.id, row.lastmod]))
}

// даты хабов разделов: когда их содержимое реально менялось
async function getHubDates(db) {
    const [newsHub, promoHub, reviewsHub, documentsHub] = await Promise.all([
        db.get(`SELECT date(MAX(datetime(COALESCE(updated_at, created_at, date)))) AS lastmod
                FROM news
                WHERE active = 1 AND (section IS NULL OR section = '')`),
        db.get(`SELECT date(MAX(datetime(created_at))) AS lastmod
                FROM changeHistory
                WHERE promo_id IS NOT NULL`),
        db.get(`SELECT date(MAX(datetime(COALESCE(created_at, date)))) AS lastmod
                FROM review
                WHERE published = 1 AND review IS NOT NULL AND review <> ''`),
        db.get(`SELECT date(MAX(datetime(created_at))) AS lastmod
                FROM changeHistory
                WHERE document_id IS NOT NULL`),
    ])
    // история чистится по сроку хранения, поэтому addLink сверху доберёт дату из старого sitemap
    return new Map([
        [`${SITE_ORIGIN}/news/`, newsHub?.lastmod],
        [`${SITE_ORIGIN}/promo/`, promoHub?.lastmod],
        [`${SITE_ORIGIN}/reviews/`, reviewsHub?.lastmod],
        [`${SITE_ORIGIN}/documents/`, documentsHub?.lastmod],
    ])
}

// посадочные моделей (/cars/<brand>/<model>) и городов (/cars/<brand>/<model>/<city>).
// пороги те же, что в SSR: тонкие страницы в индекс не отдаём
async function addCatalogPages() {
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
    })

    // количество новых и б/у в каждой группе: тип авто в адресе индексируем,
    // только когда его выборка отличается от общей страницы
    const autoTypeSums = `
        COUNT(*) as count,
        SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
        SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount`

    try {
        // то же состояние с гистерезисом, что использует SSR после публикации
        await refreshCatalogVisibility(db)

        // /cars/used и /cars/new — срезы всего каталога
        const totals = await db.get(`
            SELECT ${autoTypeSums}
            FROM a_car
            WHERE ${newCarPrimaryFilterSql()}`)
        addAutoTypeLinks(`${SITE_ORIGIN}/cars`, totals)

        const brandCountRows = await db.all(`
            SELECT UPPER(prop_brand) as brand, ${autoTypeSums}
            FROM a_car
            WHERE prop_brand IS NOT NULL
              AND prop_brand != ''
              AND ${newCarPrimaryFilterSql()}
            GROUP BY UPPER(prop_brand)
        `)
        const brandCounts = new Map(brandCountRows.map(row => [String(row.brand).toUpperCase(), row]))

        const brands = await db.all(`
            SELECT sec.brand as name
            FROM a_section sec
            WHERE sec.brand IS NOT NULL
              AND sec.brand != ''
            GROUP BY sec.brand
        `)

        for (const brand of brands) {
            const brandSlugValue = catalogSlug(brand.name)
            if (!brandSlugValue) continue
            const brandPath = `${SITE_ORIGIN}/cars/${brandSlugValue}`
            addAutoTypeLinks(brandPath, brandCounts.get(String(brand.name).toUpperCase()))

            // городской срез марки: канон — город впереди, как в SSR
            const brandCityRows = await db.all(`
                SELECT prop_city as city, ${autoTypeSums}
                FROM a_car
                WHERE UPPER(prop_brand) = UPPER(?)
                  AND prop_city IS NOT NULL
                  AND prop_city != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_city
            `, [brand.name])
            for (const row of brandCityRows) {
                const cityName = String(row.city || '').trim()
                if (!cityName || cityName === 'Россия' || cityName === 'Все') continue
                const citySlugValue = catalogSlug(cityName)
                if (!citySlugValue) continue
                const cityBrandKey = `/cars/${citySlugValue}/${brandSlugValue}`
                if (!isCatalogPageVisible(cityBrandKey, row.count, LANDING_INITIAL_MIN_CARS)) continue
                const cityBrandPath = `${SITE_ORIGIN}${cityBrandKey}`
                addDataLink(cityBrandPath)
                addAutoTypeLinks(cityBrandPath, row)
            }

            const modelRows = await db.all(`
                SELECT prop_model as model, ${autoTypeSums}
                FROM a_car
                WHERE UPPER(prop_brand) = UPPER(?)
                  AND prop_model IS NOT NULL
                  AND prop_model != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_model
            `, [brand.name])
            const {clusters} = buildModelClusters(modelRows)

            const cityRows = await db.all(`
                SELECT prop_model as model, prop_city as city, ${autoTypeSums}
                FROM a_car
                WHERE UPPER(prop_brand) = UPPER(?)
                  AND prop_model IS NOT NULL
                  AND prop_model != ''
                  AND prop_city IS NOT NULL
                  AND prop_city != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_model, prop_city
            `, [brand.name])

            for (const cluster of clusters.values()) {
                const modelKey = `/cars/${brandSlugValue}/${cluster.slug}`
                if (!isCatalogPageVisible(modelKey, cluster.count, MODEL_INITIAL_MIN_CARS)) continue
                const modelPath = `${SITE_ORIGIN}${modelKey}`
                addDataLink(modelPath)
                addAutoTypeLinks(modelPath, cluster)

                const cities = clusterCityCounts(cityRows, cluster)
                for (const city of cities.values()) {
                    const cityKey = `${modelKey}/${city.slug}`
                    if (!isCatalogPageVisible(cityKey, city.count, LANDING_INITIAL_MIN_CARS)) continue
                    const cityPath = `${SITE_ORIGIN}${cityKey}`
                    addDataLink(cityPath)
                    addAutoTypeLinks(cityPath, city)
                }
            }
        }
    } finally {
        await db.close()
    }
}

// /used и /new индексируются, только если срез прошёл порог и не совпадает с родительской страницей:
// тонкий (1–4 авто) или совпадающий срез SSR канонизирует на родителя и закрывает от индекса
function addAutoTypeLinks(parentPath, stats) {
    if (!stats) return
    const keyBase = parentPath.startsWith(SITE_ORIGIN) ? parentPath.slice(SITE_ORIGIN.length) : parentPath
    const count = Number(stats.count) || 0
    const usedCount = Number(stats.usedCount) || 0
    const newCount = Number(stats.newCount) || 0
    if (usedCount > 0 && usedCount < count
        && isCatalogPageVisible(autoTypePageKey(keyBase, 'used'), usedCount, LANDING_INITIAL_MIN_CARS)) {
        addDataLink(`${parentPath}/used`)
    }
    if (newCount > 0 && newCount < count
        && isCatalogPageVisible(autoTypePageKey(keyBase, 'new'), newCount, LANDING_INITIAL_MIN_CARS)) {
        addDataLink(`${parentPath}/new`)
    }
}

// фильтровая матрица: /cars/<city>[/<body>][/<price>], /cars/<body>[/<price>], /cars/<city>/<gearbox>.
// в индекс попадают только комбинации, видимые по гистерезису — те же, что SSR не редиректит
async function addLandingPages() {
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
    })

    const priceSums = `
        SUM(CASE WHEN price > 0 AND price <= 1000000 THEN 1 ELSE 0 END) as do1,
        SUM(CASE WHEN price > 0 AND price <= 2000000 THEN 1 ELSE 0 END) as do2,
        SUM(CASE WHEN price > 0 AND price <= 3000000 THEN 1 ELSE 0 END) as do3,
        SUM(CASE WHEN price > 3000000 THEN 1 ELSE 0 END) as ot3`

    try {
        const cityRows = await db.all(`
            SELECT prop_city as city, COUNT(*) as count, ${priceSums}
            FROM a_car
            WHERE prop_city IS NOT NULL AND prop_city != ''
              AND ${newCarPrimaryFilterSql()}
            GROUP BY prop_city`)

        const bodyRows = await db.all(`
            SELECT prop_body_type as body, COUNT(*) as count, ${priceSums}
            FROM a_car
            WHERE prop_body_type IS NOT NULL AND prop_body_type != ''
              AND ${newCarPrimaryFilterSql()}
            GROUP BY prop_body_type`)

        const cityBodyRows = await db.all(`
            SELECT prop_city as city, prop_body_type as body, COUNT(*) as count, ${priceSums}
            FROM a_car
            WHERE prop_city IS NOT NULL AND prop_city != ''
              AND prop_body_type IS NOT NULL AND prop_body_type != ''
              AND ${newCarPrimaryFilterSql()}
            GROUP BY prop_city, prop_body_type`)

        const cityGearRows = await db.all(`
            SELECT prop_city as city, prop_transmission_type as gearbox, COUNT(*) as count
            FROM a_car
            WHERE prop_city IS NOT NULL AND prop_city != ''
              AND prop_transmission_type IS NOT NULL AND prop_transmission_type != ''
              AND ${newCarPrimaryFilterSql()}
            GROUP BY prop_city, prop_transmission_type`)

        const citySlugOf = (name) => {
            const value = String(name || '').trim()
            if (!value || value === 'Россия' || value === 'Все') return ''
            return catalogSlug(value)
        }

        for (const row of cityRows) {
            const citySlug = citySlugOf(row.city)
            if (!citySlug) continue
            // каноническая городская страница /<city>; /cars/<city> в sitemap не дублируем
            addDataLink(`${SITE_ORIGIN}/${citySlug}`)
            const cityKey = `/cars/${citySlug}`
            if (!isCatalogPageVisible(cityKey, row.count, LANDING_INITIAL_MIN_CARS)) continue
            for (const bucket of PRICE_BUCKETS) {
                const count = row[bucketCountKey(bucket)] || 0
                if (!isCatalogPageVisible(`${cityKey}/${bucket.slug}`, count, LANDING_INITIAL_MIN_CARS)) continue
                addDataLink(`${SITE_ORIGIN}${cityKey}/${bucket.slug}`)
            }
        }

        for (const row of bodyRows) {
            const info = bodyInfo(row.body)
            if (!info.slug) continue
            const bodyKey = `/cars/${info.slug}`
            if (!isCatalogPageVisible(bodyKey, row.count, LANDING_INITIAL_MIN_CARS)) continue
            addDataLink(`${SITE_ORIGIN}${bodyKey}`)
            for (const bucket of PRICE_BUCKETS) {
                const count = row[bucketCountKey(bucket)] || 0
                if (!isCatalogPageVisible(`${bodyKey}/${bucket.slug}`, count, LANDING_INITIAL_MIN_CARS)) continue
                addDataLink(`${SITE_ORIGIN}${bodyKey}/${bucket.slug}`)
            }
        }

        for (const row of cityBodyRows) {
            const citySlug = citySlugOf(row.city)
            const info = bodyInfo(row.body)
            if (!citySlug || !info.slug) continue
            const cityBodyKey = `/cars/${citySlug}/${info.slug}`
            if (!isCatalogPageVisible(cityBodyKey, row.count, LANDING_INITIAL_MIN_CARS)) continue
            addDataLink(`${SITE_ORIGIN}${cityBodyKey}`)
            for (const bucket of PRICE_BUCKETS) {
                const count = row[bucketCountKey(bucket)] || 0
                if (!isCatalogPageVisible(`${cityBodyKey}/${bucket.slug}`, count, LANDING_INITIAL_MIN_CARS)) continue
                addDataLink(`${SITE_ORIGIN}${cityBodyKey}/${bucket.slug}`)
            }
        }

        for (const row of cityGearRows) {
            const citySlug = citySlugOf(row.city)
            const gear = GEARBOXES.find(item => item.title === String(row.gearbox || '').trim())
            if (!citySlug || !gear) continue
            const cityGearKey = `/cars/${citySlug}/${gear.slug}`
            if (!isCatalogPageVisible(cityGearKey, row.count, LANDING_INITIAL_MIN_CARS)) continue
            addDataLink(`${SITE_ORIGIN}${cityGearKey}`)
        }
    } finally {
        await db.close()
    }
}

// ключ агрегата цены в строках SQL выше
function bucketCountKey(bucket) {
    if (bucket.to === 1000000) return 'do1'
    if (bucket.to === 2000000) return 'do2'
    if (bucket.to === 3000000) return 'do3'
    return 'ot3'
}

async function addAllAuto() {
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database
    });

    // получаем список всех авто
    // language=SQLite
    let allAuto = await db.all(`
        SELECT ac.id,
               ac.prop_guarantee as linkId,
               ac.prop_brand     as brand,
               ac.prop_model     as model,
               ac.prop_year      as year,
               ac.price,
               ac.prop_milleage  as milleage,
               ac.prop_city      as city,
               ac.prop_body_type as body,
               ac.prop_transmission_type as gearbox,
               ac.prop_color     as color,
               ac.prop_engine_capacity as engineCapacity,
               ac.prop_power     as enginePower,
               ac.prop_engine_type as engineType,
               ac.prop_drive     as driveType,
               ac.prop_steering_wheel as wheelType,
               ac.prop_options   as configuration,
               COALESCE(ac.old, 1) as old,
               ac.images,
               ac.prop_description as description
        FROM a_car ac
                 LEFT JOIN a_section ast ON ac.section = ast.id
    `);
    await db.close();
    const primaryNewCars = buildNewCarPrimaryMap(allAuto);

    // получаем старые записи sitemap
    const xmlData = fs.readFileSync(SITEMAP_PATH2, 'utf-8');
    let result = await parser.parseStringPromise(xmlData);
    let sitemapNodes = Array.isArray(result.urlset.url) ? result.urlset.url : [result.urlset.url];
    sitemapNodes = sitemapNodes.filter(el => el.loc.includes('/cars/'))
    sitemapNodes = sitemapNodes.map(el => {
        el.loc = el.loc.slice(SITE_ORIGIN.length + '/cars/'.length);
        return el
    })

    const pubAutoDir = path.join(FolderForSitemap, 'pub_auto')
    let pubAutoFiles = null
    const collectCardImages = (imagesValue) => {
        const raw = String(imagesValue || '').trim()
        if (!raw) return []
        if (pubAutoFiles === null) {
            try {
                pubAutoFiles = new Set(fs.readdirSync(pubAutoDir))
            } catch (error) {
                pubAutoFiles = new Set()
            }
        }
        const images = []
        const seen = new Set()
        for (const part of raw.split(',')) {
            if (images.length >= 5) break
            const url = part.trim()
            if (!url) continue
            const base = (url.split(/[?#]/)[0].split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '')
            if (!base) continue
            const fileName = `${base}_big.webp`
            if (seen.has(fileName) || !pubAutoFiles.has(fileName)) continue
            seen.add(fileName)
            images.push(`${SITE_ORIGIN}/pub_auto/${fileName}`)
        }
        return images
    }

    for (let car of allAuto) {
        // одинаковые новые авто оставляем в карте одной канонической карточкой
        if (!isPrimaryNewCar(car, primaryNewCars)) continue
        // без марки или модели адрес карточки превращается в /cars///... и не открывается
        const brandValue = String(car.brand ?? '').trim()
        const modelValue = String(car.model ?? '').trim()
        if (!brandValue || !modelValue) continue
        // тот же канон, что отдаёт SSR: бренд и модель слагами
        // адрес берём сохранённый при публикации (у новых он «...-new-vin»),
        // пересчёт из полей дал бы всем новым одинаковый «0км»
        const friendly = String(car.linkId || '').trim()
            || carFriendly(car.year, car.city, car.price, car.milleage)
        const link = carPath(brandValue, modelValue, friendly)
        const loc = SITE_ORIGIN + link
        if (linksByLoc.has(normalizeLoc(loc))) continue
        linksByLoc.add(normalizeLoc(loc))
        const relative = link.replace(/^\/cars\//, '')
        // в старом sitemap адрес мог быть в другом регистре — дату всё равно сохраняем
        const sitemapNode = sitemapNodes.find(el => String(el.loc).toLowerCase() === relative.toLowerCase())
        const signature = carCardSignature(car)
        const item = {
            loc,
            lastmod: resolveDataLastmod(loc, signature, sitemapNode?.lastmod),
        }
        const images = collectCardImages(car.images)
        if (images.length) item['image:image'] = images.map(imageLoc => ({'image:loc': imageLoc}))
        links.push(item)
        if (!sitemapNode) newLinks.push(loc)
    }
}

async function saveFileSitemap(links) {
    if (links.length < 70) {
        console.log('sitemap сильно обрезан. Не получилось обновить')
        return false
    }
    // Обновляем массив в структуре JSON
    links.map(el => delete el.mark)
    result.urlset.url = links;
    result.urlset.$ = result.urlset.$ || {};
    if (!result.urlset.$['xmlns:image']) {
        result.urlset.$['xmlns:image'] = 'http://www.google.com/schemas/sitemap-image/1.1';
    }
    // Конвертация измененного JSON обратно в XML
    const updatedXml = builder.buildObject(result);
    // Запись обновленного XML обратно в файл
    fs.writeFileSync(SITEMAP_PATH, updatedXml, 'utf-8');
    return true
}

async function saveNewLinks(newLinks) {
    return new Promise((resolve, reject) => {
        const filePath = path.join(FolderForSitemap, 'newLinks.txt');
        fs.mkdir(FolderForSitemap, {recursive: true}, (err) => {
            if (err) {
                console.error(`Error creating directory ${FolderForSitemap}:`, err);
                reject(err);
            }

            fs.writeFile(filePath, newLinks.join('\n'), (err) => {
                if (err) {
                    console.error(`Error writing newLinks file ${filePath}:`, err);
                    reject(err);
                }
                resolve();
            });
        });
    });
}

let text = `Файл sitemap.xml успешно перезаписан! Всего страниц ${links.length}, сейчас добавлено: ${newLinks.length}`

console.log('text = ', text)
if (!isLocal) await sendEmail(text);
