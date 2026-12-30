// подписи каталога для lastmod sitemap: дата страницы меняется, только когда
// меняется состав или поля входящих в неё автомобилей
import crypto from 'node:crypto'
import {catalogSlug, buildModelClusters} from './catalogUrls.js'
import {bodyInfo, GEARBOXES} from './filterLandings.js'

function sha1(value) {
    return crypto.createHash('sha1').update(String(value)).digest('hex')
}

function normalizePath(value) {
    return value.length > 1 ? value.replace(/\/+$/, '') : value
}

function citySlugOf(name) {
    const value = String(name ?? '').trim()
    if (!value || value === 'Россия' || value === 'Все') return ''
    return catalogSlug(value)
}

function priceSlugs(price) {
    const value = Number(price)
    if (!(value > 0)) return []
    const slugs = []
    if (value <= 1000000) slugs.push('do-1-mln')
    if (value <= 2000000) slugs.push('do-2-mln')
    if (value <= 3000000) slugs.push('do-3-mln')
    if (value > 3000000) slugs.push('ot-3-mln')
    return slugs
}

function carToken(car) {
    return sha1(JSON.stringify([
        car.id, car.linkId, car.vin, car.brand, car.model, car.year, car.price,
        car.milleage, car.city, car.old, car.images,
    ]))
}

export function carCardSignature(car) {
    return sha1(JSON.stringify([
        car.id, car.linkId, car.vin, car.brand, car.model, car.year, car.price,
        car.milleage, car.city, car.old, car.images, car.description,
        car.body, car.gearbox,
    ]))
}

// cars — строки a_car, brandNames — названия марок из a_section (те же, что в sitemap)
export function buildCatalogSignatures(cars, brandNames) {
    const brandByUpper = new Map()
    const brandSlugByUpper = new Map()
    for (const name of brandNames || []) {
        const raw = String(name ?? '').trim()
        if (!raw) continue
        const key = raw.toUpperCase()
        if (brandByUpper.has(key)) continue
        const slug = catalogSlug(raw)
        if (!slug) continue
        brandByUpper.set(key, raw)
        brandSlugByUpper.set(key, slug)
    }

    const modelsByBrand = new Map()
    for (const car of cars || []) {
        const key = String(car.brand ?? '').trim().toUpperCase()
        if (!brandByUpper.has(key)) continue
        if (!modelsByBrand.has(key)) modelsByBrand.set(key, new Set())
        const model = String(car.model ?? '').trim()
        if (model) modelsByBrand.get(key).add(model)
    }
    const clusterByBrand = new Map()
    for (const [brandKey, models] of modelsByBrand) {
        const {clusters} = buildModelClusters([...models].map(model => ({model})))
        const modelCluster = new Map()
        for (const cluster of clusters.values()) {
            for (const model of cluster.models) {
                modelCluster.set(String(model).toUpperCase(), cluster.slug)
            }
        }
        clusterByBrand.set(brandKey, modelCluster)
    }

    const buckets = new Map()
    const add = (path, token, isNew) => {
        const key = normalizePath(path)
        let bucket = buckets.get(key)
        if (!bucket) {
            bucket = {all: [], used: [], new: []}
            buckets.set(key, bucket)
        }
        bucket.all.push(token)
        if (isNew) bucket.new.push(token)
        else bucket.used.push(token)
    }

    for (const car of cars || []) {
        const token = carToken(car)
        const isNew = Number(car.old) === 0
        const citySlug = citySlugOf(car.city)
        const bodySlug = String(car.body ?? '').trim() ? bodyInfo(car.body).slug : ''
        const gearRaw = String(car.gearbox ?? '').trim()
        const gear = GEARBOXES.find(item => item.title === gearRaw)
        const prices = priceSlugs(car.price)

        add('/cars', token, isNew)

        if (citySlug) {
            add(`/${citySlug}`, token, isNew)
            for (const price of prices) add(`/cars/${citySlug}/${price}`, token, isNew)
        }
        if (bodySlug) {
            add(`/cars/${bodySlug}`, token, isNew)
            for (const price of prices) add(`/cars/${bodySlug}/${price}`, token, isNew)
        }
        if (citySlug && bodySlug) {
            add(`/cars/${citySlug}/${bodySlug}`, token, isNew)
            for (const price of prices) add(`/cars/${citySlug}/${bodySlug}/${price}`, token, isNew)
        }
        if (citySlug && gear) add(`/cars/${citySlug}/${gear.slug}`, token, isNew)

        const brandKey = String(car.brand ?? '').trim().toUpperCase()
        const brandSlug = brandSlugByUpper.get(brandKey)
        if (!brandSlug) continue
        add(`/cars/${brandSlug}`, token, isNew)
        if (citySlug) add(`/cars/${citySlug}/${brandSlug}`, token, isNew)
        const modelCluster = clusterByBrand.get(brandKey)
        const modelUpper = String(car.model ?? '').trim().toUpperCase()
        const clusterSlug = modelUpper && modelCluster ? modelCluster.get(modelUpper) : ''
        if (!clusterSlug) continue
        add(`/cars/${brandSlug}/${clusterSlug}`, token, isNew)
        if (citySlug) add(`/cars/${brandSlug}/${clusterSlug}/${citySlug}`, token, isNew)
    }

    const signatures = new Map()
    const sign = (path, tokens) => {
        if (!tokens.length) return
        signatures.set(normalizePath(path), sha1(tokens.slice().sort().join(',')))
    }
    for (const [path, bucket] of buckets) {
        sign(path, bucket.all)
        if (bucket.used.length) sign(`${path}/used`, bucket.used)
        if (bucket.new.length) sign(`${path}/new`, bucket.new)
    }
    return signatures
}
