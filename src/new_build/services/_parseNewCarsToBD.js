import {FolderXML, isLocal, xmlNewCarsUrls, xmlNewCarsUrls_forDev} from "../../constants.js";
import path from "path";
import fs from "fs";
import {fileURLToPath} from "url";
import {parseString} from "xml2js";
import {createHash} from "node:crypto";
import {ensureDescriptionColumn, ensureOldColumn} from "./_ensureOldColumn.js";
import {sanitizeCarDescription} from "../../shared/carDescription.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const XML_DIR = path.join(__dirname, '../../..', FolderXML)

// новые автомобили приходят из фидов 4px.tech: поля другие, структура плоская.
// складываем их в те же таблицы, что и авто с пробегом, помечая old = 0
export async function _parseNewCarsToBD(db) {
    let feeds = xmlNewCarsUrls
    if (isLocal) feeds = xmlNewCarsUrls_forDev
    if (!feeds.length) return ' нет XML новых авто'

    await ensureOldColumn(db)
    await ensureDescriptionColumn(db)
    const canonicalPhotoMap = await loadCanonicalPhotoMap(db)

    let inserted = 0
    let readFeeds = 0
    const errors = []

    for (const feed of feeds) {
        const xmlUrl = String(feed.link).trim()
        const fileName = xmlUrl.split('/').pop()
        const filePath = path.join(XML_DIR, fileName)

        if (!fs.existsSync(filePath)) {
            errors.push(`${fileName}: файл не найден`)
            continue
        }

        readFeeds++
        const xmlData = fs.readFileSync(filePath, 'utf8')

        try {
            inserted += await new Promise((resolve, reject) => {
                parseString(xmlData, {
                    explicitArray: false,
                    ignoreAttrs: false
                }, (err, result) => {
                    if (err) {
                        reject(err)
                        return
                    }
                    return processNewCarsData(result, db, feed, canonicalPhotoMap)
                        .then(resolve)
                        .catch(reject)
                })
            })
        } catch (error) {
            errors.push(`${fileName}: ${error.message}`)
        }
    }

    if (!readFeeds) throw new Error(`не найдено XML новых авто (${errors.join('; ') || 'список пуст'})`)
    if (errors.length) throw new Error(`новых авто ${inserted}, ошибок ${errors.length} (${errors.join('; ')})`)

    return ` В БД ${inserted} новых автомобиля`
}

async function loadCanonicalPhotoMap(db) {
    const map = new Map()
    try {
        const rows = await db.all('SELECT original, arrayDublicates FROM dublicates')
        for (const row of rows) {
            if (!row?.original) continue
            let items
            try {
                items = JSON.parse(row.arrayDublicates || '[]')
            } catch {
                continue
            }
            if (!Array.isArray(items)) continue
            for (const item of items) {
                const url = typeof item === 'string' ? item : item?.url
                if (url) map.set(String(url).trim(), row.original)
            }
        }
    } catch (error) {
        if (!/no such table/i.test(error?.message || '')) {
            console.warn('Не удалось прочитать таблицу dublicates:', error.message)
        }
    }
    return map
}

async function processNewCarsData(parsedData, db, feed, canonicalPhotoMap) {
    const carsNode = parsedData?.data?.cars?.car
    if (!carsNode) throw new Error('Неизвестный формат XML новых авто: нет узла <data><cars><car>')

    const cars = Array.isArray(carsNode) ? carsNode : [carsNode]
    return insertCars(cars, db, feed, canonicalPhotoMap)
}

async function insertCars(cars, db, feed, canonicalPhotoMap) {
    let insertedCount = 0

    for (const car of cars) {
        try {
            const row = mapNewCar(car, feed, canonicalPhotoMap)
            if (!row.brand || !row.model) {
                console.warn(`Пропущено новое авто без марки/модели: ${row.name || row.id}`)
                continue
            }

            // сырой JSON не дублируем, но cars_table обновляем всегда:
            // так правки маппинга применяются и к уже разобранным авто
            const rawData = JSON.stringify(car)
            const existing = await db.get('SELECT id FROM cars WHERE data = ?', [rawData])
            if (!existing) await db.run('INSERT INTO cars (data) VALUES (?)', [rawData])

            // language=SQLite
            await db.run(`
                INSERT
                    OR
                REPLACE
                INTO cars_table (id, name, section, price, prop_milleage, prop_year, prop_color,
                                 prop_engine_capacity, prop_engine_type, prop_power, prop_transmission_type,
                                 prop_drive, prop_body_type, prop_steering_wheel, prop_address, prop_options,
                                 prop_description, prop_city, prop_brand, prop_model, prop_VIN, images, old)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `, [
                row.id, row.name, row.section, row.price, row.mileage, row.year, row.color,
                row.engineCapacity, row.engineType, row.power, row.transmission,
                row.drive, row.bodyType, row.steeringWheel, row.address, row.options,
                row.description, row.city, row.brand, row.model, row.vin, row.images, 0
            ])

            insertedCount++
        } catch (error) {
            console.error('Ошибка вставки нового авто:', error.message)
        }
    }

    return insertedCount
}

// mark_id из фидов не всегда совпадает с названием марки в каталоге б/у:
// иначе Lada из новых авто живёт отдельным брендом, а не на общей странице /cars/vaz-lada
const BRAND_ALIASES = new Map([
    ['LADA (ВАЗ)', 'ВАЗ (LADA)'],
])

function normalizeBrand(brand) {
    if (!brand) return brand
    return BRAND_ALIASES.get(String(brand).toUpperCase()) || brand
}

function mapNewCar(car, feed, canonicalPhotoMap) {
    const brand = normalizeBrand(text(car.mark_id) || text(feed.brand))
    const model = normalizeModel(car.folder_id)
    const uniqueId = text(car.unique_id) || text(car.vin)
    const id = uniqueId || createHash('sha1').update(`${feed.link}|${JSON.stringify(car)}`).digest('hex')

    // в фиде объём в литрах (2), в cars_table — в см³ (2000)
    let engineCapacity = number(car.volume)
    if (engineCapacity != null && engineCapacity > 0 && engineCapacity <= 50) {
        engineCapacity = Math.round(engineCapacity * 1000)
    }

    const images = []
    const seenImages = new Set()
    for (const url of extractImages(car)) {
        const canonical = canonicalPhotoMap?.get(url) || url
        if (seenImages.has(canonical)) continue
        seenImages.add(canonical)
        images.push(canonical)
    }

    return {
        id,
        brand,
        model,
        name: [brand, model].filter(Boolean).join(' ') || null,
        section: null,
        price: number(car.price),
        mileage: 0, // у новых автомобилей пробега нет
        year: integer(car.year),
        color: text(car.color),
        engineCapacity,
        engineType: text(car.fuel),
        power: integer(car.power),
        transmission: text(car.transmission),
        drive: text(car.drive),
        bodyType: text(car.body_type),
        steeringWheel: text(car.wheel),
        address: text(car.poi_id) || text(car.location),
        options: text(car.extras),
        description: sanitizeCarDescription(text(car.description)),
        city: text(car.location) || text(feed.address),
        vin: text(car.vin) || uniqueId,
        images: images.join(', ') || null,
    }
}

// «Dashing, I» → «Dashing», «X70+, I Рестайлинг» → «X70 Plus» — как в базе б/у
function normalizeModel(value) {
    const base = String(value || '').split(',')[0].trim()
    return base.replace(/\+/g, ' Plus').replace(/\s+/g, ' ').trim() || null
}

function extractImages(car) {
    const raw = car?.images?.image
    const nodes = Array.isArray(raw) ? raw : raw ? [raw] : []
    return nodes
        .map(node => typeof node === 'string' ? node.trim() : text(node?._) || '')
        .filter(Boolean)
}

function text(value) {
    if (value === undefined || value === null) return null
    const result = String(value).trim()
    return result || null
}

function number(value) {
    if (value === undefined || value === null || value === '') return null
    const result = parseFloat(value)
    return Number.isFinite(result) ? result : null
}

function integer(value) {
    const result = number(value)
    return result === null ? null : Math.round(result)
}
