// видимость тонких посадочных каталога с гистерезисом:
// новая страница появляется с CATALOG_ADD_MIN_CARS авто, уже видимая скрывается
// только когда машин становится меньше CATALOG_REMOVE_MIN_CARS. состояние хранится
// между публикациями, чтобы страница не появлялась и не пропадала на границе порога.
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {catalogSlug, buildModelClusters, clusterCityCounts} from './catalogUrls.js'
import {bodyInfo, GEARBOXES, PRICE_BUCKETS} from './filterLandings.js'
import {newCarPrimaryFilterSql} from './newCarDuplicates.js'

export const CATALOG_ADD_MIN_CARS = 5
export const CATALOG_REMOVE_MIN_CARS = 3
// пороги до появления гистерезиса: нужны только для первой инициализации состояния
export const MODEL_INITIAL_MIN_CARS = 3
export const LANDING_INITIAL_MIN_CARS = 5

// ВРЕМЕННО на период наблюдений: разрешаем посадочные с 1 авто, не удаляя гистерезис.
// Чтобы вернуть прежний механизм, установите ALLOW_SINGLE_CAR_LANDINGS = false —
// снова заработают CATALOG_ADD_MIN_CARS = 5, CATALOG_REMOVE_MIN_CARS = 3 и стартовые пороги.
const ALLOW_SINGLE_CAR_LANDINGS = false //true
const VISIBILITY_ADD_MIN_CARS = ALLOW_SINGLE_CAR_LANDINGS ? 1 : CATALOG_ADD_MIN_CARS
const VISIBILITY_REMOVE_MIN_CARS = ALLOW_SINGLE_CAR_LANDINGS ? 1 : CATALOG_REMOVE_MIN_CARS

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VISIBILITY_PATH = path.resolve(__dirname, '../../catalog-visibility.json')

const modelPageKey = (brandSlug, modelSlug) => `/cars/${brandSlug}/${modelSlug}`
export const cityModelPageKey = (brandSlug, modelSlug, citySlug) => `${modelPageKey(brandSlug, modelSlug)}/${citySlug}`
export const cityBrandPageKey = (citySlug, brandSlug) => `/cars/${citySlug}/${brandSlug}`
export const autoTypePageKey = (basePath, autoType) => `${basePath}/${autoType}`

let visiblePages

function readVisibilityFile() {
    try {
        const parsed = JSON.parse(fs.readFileSync(VISIBILITY_PATH, 'utf-8'))
        const pages = Array.isArray(parsed?.pages) ? parsed.pages : []
        return new Set(pages.filter(page => typeof page === 'string' && page))
    } catch (error) {
        if (error.code !== 'ENOENT') {
            console.error('[catalog visibility] не удалось прочитать состояние:', error.message)
        }
        return null
    }
}

function getVisiblePages() {
    if (visiblePages === undefined) visiblePages = readVisibilityFile()
    return visiblePages
}

// вызывается после сброса кэшей: веб-сервер подхватывает новое состояние с диска
export function reloadCatalogVisibility() {
    visiblePages = readVisibilityFile()
    return visiblePages
}

// ключ — канонический путь посадочной; initialMin — старый порог на случай,
// когда файла состояния ещё нет (до первого обновления после выкладки)
export function isCatalogPageVisible(key, count, initialMin = LANDING_INITIAL_MIN_CARS) {
    if (!key) return false
    const value = Number(count) || 0
    if (value < VISIBILITY_REMOVE_MIN_CARS) return false
    const visible = getVisiblePages()
    const firstRunMin = ALLOW_SINGLE_CAR_LANDINGS ? VISIBILITY_ADD_MIN_CARS : initialMin
    if (!visible) return value >= firstRunMin
    return visible.has(key) || value >= VISIBILITY_ADD_MIN_CARS
}

const priceSums = `
    SUM(CASE WHEN price > 0 AND price <= 1000000 THEN 1 ELSE 0 END) as do1,
    SUM(CASE WHEN price > 0 AND price <= 2000000 THEN 1 ELSE 0 END) as do2,
    SUM(CASE WHEN price > 0 AND price <= 3000000 THEN 1 ELSE 0 END) as do3,
    SUM(CASE WHEN price > 3000000 THEN 1 ELSE 0 END) as ot3`

function bucketCountKey(bucket) {
    if (bucket.to === 1000000) return 'do1'
    if (bucket.to === 2000000) return 'do2'
    if (bucket.to === 3000000) return 'do3'
    return 'ot3'
}

function citySlugOf(name) {
    const value = String(name || '').trim()
    if (!value || value === 'Россия' || value === 'Все') return ''
    return catalogSlug(value)
}

// пересчитывает состояние по текущей БД после публикации и сохраняет его атомарно
export async function refreshCatalogVisibility(db) {
    const candidates = new Map()
    const addCandidate = (key, count, initialMin) => {
        if (!key) return
        const value = Math.max(0, Number(count) || 0)
        const previous = candidates.get(key)
        if (previous) {
            previous.count += value
            previous.initialMin = Math.min(previous.initialMin, initialMin)
        } else {
            candidates.set(key, {count: value, initialMin})
        }
    }
    const addAutoTypeCandidates = (basePath, stats) => {
        if (!stats) return
        addCandidate(autoTypePageKey(basePath, 'new'), stats.newCount, LANDING_INITIAL_MIN_CARS)
        addCandidate(autoTypePageKey(basePath, 'used'), stats.usedCount, LANDING_INITIAL_MIN_CARS)
    }

    const totals = await db.get(`
        SELECT COUNT(*) as count,
               SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
               SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
        FROM a_car
        WHERE ${newCarPrimaryFilterSql()}`)
    addAutoTypeCandidates('/cars', totals)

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

    for (const row of cityRows) {
        const citySlug = citySlugOf(row.city)
        if (!citySlug) continue
        const base = `/cars/${citySlug}`
        addCandidate(base, row.count, LANDING_INITIAL_MIN_CARS)
        for (const bucket of PRICE_BUCKETS) {
            addCandidate(`${base}/${bucket.slug}`, row[bucketCountKey(bucket)], LANDING_INITIAL_MIN_CARS)
        }
    }

    for (const row of bodyRows) {
        const info = bodyInfo(row.body)
        if (!info.slug) continue
        const base = `/cars/${info.slug}`
        addCandidate(base, row.count, LANDING_INITIAL_MIN_CARS)
        for (const bucket of PRICE_BUCKETS) {
            addCandidate(`${base}/${bucket.slug}`, row[bucketCountKey(bucket)], LANDING_INITIAL_MIN_CARS)
        }
    }

    for (const row of cityBodyRows) {
        const citySlug = citySlugOf(row.city)
        const info = bodyInfo(row.body)
        if (!citySlug || !info.slug) continue
        const base = `/cars/${citySlug}/${info.slug}`
        addCandidate(base, row.count, LANDING_INITIAL_MIN_CARS)
        for (const bucket of PRICE_BUCKETS) {
            addCandidate(`${base}/${bucket.slug}`, row[bucketCountKey(bucket)], LANDING_INITIAL_MIN_CARS)
        }
    }

    for (const row of cityGearRows) {
        const citySlug = citySlugOf(row.city)
        const gear = GEARBOXES.find(item => item.title === String(row.gearbox || '').trim())
        if (!citySlug || !gear) continue
        addCandidate(`/cars/${citySlug}/${gear.slug}`, row.count, LANDING_INITIAL_MIN_CARS)
    }

    const brandRows = await db.all(`
        SELECT prop_brand as brand,
               COUNT(*) as count,
               SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
               SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
        FROM a_car
        WHERE prop_brand IS NOT NULL AND prop_brand != ''
          AND ${newCarPrimaryFilterSql()}
        GROUP BY UPPER(prop_brand)`)
    for (const row of brandRows) {
        const brandSlug = catalogSlug(row.brand)
        if (!brandSlug) continue
        addAutoTypeCandidates(`/cars/${brandSlug}`, row)
    }

    const modelRows = await db.all(`
        SELECT prop_brand as brand,
               prop_model as model,
               COUNT(*) as count,
               SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
               SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
        FROM a_car
        WHERE prop_brand IS NOT NULL AND prop_brand != ''
          AND prop_model IS NOT NULL AND prop_model != ''
          AND ${newCarPrimaryFilterSql()}
        GROUP BY UPPER(prop_brand), prop_model`)
    const modelRowsByBrand = new Map()
    for (const row of modelRows) {
        const brandKey = String(row.brand).toUpperCase()
        if (!modelRowsByBrand.has(brandKey)) modelRowsByBrand.set(brandKey, [])
        modelRowsByBrand.get(brandKey).push(row)
    }

    const modelCityRows = await db.all(`
        SELECT prop_brand as brand,
               prop_model as model,
               prop_city as city,
               COUNT(*) as count,
               SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
               SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
        FROM a_car
        WHERE prop_brand IS NOT NULL AND prop_brand != ''
          AND prop_model IS NOT NULL AND prop_model != ''
          AND prop_city IS NOT NULL AND prop_city != ''
          AND ${newCarPrimaryFilterSql()}
        GROUP BY UPPER(prop_brand), prop_model, prop_city`)
    const modelCityRowsByBrand = new Map()
    for (const row of modelCityRows) {
        const brandKey = String(row.brand).toUpperCase()
        if (!modelCityRowsByBrand.has(brandKey)) modelCityRowsByBrand.set(brandKey, [])
        modelCityRowsByBrand.get(brandKey).push(row)
    }

    for (const [brandKey, rows] of modelRowsByBrand) {
        const brandSlug = catalogSlug(rows[0].brand)
        if (!brandSlug) continue
        const {clusters} = buildModelClusters(rows)
        const cityRowsForBrand = modelCityRowsByBrand.get(brandKey) || []
        for (const cluster of clusters.values()) {
            const modelKey = modelPageKey(brandSlug, cluster.slug)
            addCandidate(modelKey, cluster.count, MODEL_INITIAL_MIN_CARS)
            addAutoTypeCandidates(modelKey, cluster)
            const cities = clusterCityCounts(cityRowsForBrand, cluster)
            for (const city of cities.values()) {
                if (!city.slug || !citySlugOf(city.name)) continue
                const cityKey = cityModelPageKey(brandSlug, cluster.slug, city.slug)
                addCandidate(cityKey, city.count, LANDING_INITIAL_MIN_CARS)
                addAutoTypeCandidates(cityKey, city)
            }
        }
    }

    const cityBrandRows = await db.all(`
        SELECT prop_brand as brand, prop_city as city,
               COUNT(*) as count,
               SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
               SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
        FROM a_car
        WHERE prop_brand IS NOT NULL AND prop_brand != ''
          AND prop_city IS NOT NULL AND prop_city != ''
          AND ${newCarPrimaryFilterSql()}
        GROUP BY UPPER(prop_brand), prop_city`)
    for (const row of cityBrandRows) {
        const brandSlug = catalogSlug(row.brand)
        const citySlug = citySlugOf(row.city)
        if (!brandSlug || !citySlug) continue
        const cityBrandKey = cityBrandPageKey(citySlug, brandSlug)
        addCandidate(cityBrandKey, row.count, LANDING_INITIAL_MIN_CARS)
        addAutoTypeCandidates(cityBrandKey, row)
    }

    const previous = readVisibilityFile()
    const visible = new Set()

    for (const [key, {count, initialMin}] of candidates) {
        const firstRunMin = ALLOW_SINGLE_CAR_LANDINGS ? VISIBILITY_ADD_MIN_CARS : initialMin
        const wasVisible = previous ? previous.has(key) : count >= firstRunMin
        const isVisible = wasVisible
            ? count >= VISIBILITY_REMOVE_MIN_CARS
            : count >= VISIBILITY_ADD_MIN_CARS
        if (isVisible) visible.add(key)
    }

    // страницы, пропавшие из выборки совсем (0 авто), тоже считаются скрытыми
    let added = 0
    let removed = 0
    if (previous) {
        for (const key of visible) if (!previous.has(key)) added++
        removed = previous.size - (visible.size - added)
    }

    const payload = {
        version: 1,
        updatedAt: new Date().toISOString(),
        pages: [...visible].sort(),
    }
    const tmpPath = `${VISIBILITY_PATH}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(payload), 'utf-8')
    fs.renameSync(tmpPath, VISIBILITY_PATH)
    visiblePages = visible

    return {total: candidates.size, visible: visible.size, added, removed}
}
