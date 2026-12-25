import {
    FolderLINKS,
    NEW_AUTO_IDS_TTL_MS,
    getNewAutoIds,
    isFreshNewAutoIds,
} from "../constants.js";
import fs from 'fs';
import path from "path";
import {catalogSlug} from '../shared/catalogUrls.js';
import {
    newCarGroupMatchSql,
    newCarGroupParams,
    newCarPrimaryFilterSql,
} from '../shared/newCarDuplicates.js';
import {sanitizeCarDescription} from '../shared/carDescription.js';

// агрегаты каталога меняются только при импорте, а нужны на каждой странице:
// сбрасываются resetAggregateCache после публикации; 5 часов — запасной TTL
const AGGREGATE_CACHE_TTL = 5 * 60 * 60 * 1000
let carCountCache = {at: 0, data: null}
let catalogStatsCache = {at: 0, data: null}
const latestArrivalsCache = new Map()
const homeConditionCarsCache = new Map()
const pendingAggregates = new Map()
let aggregateGeneration = 0

// справочники фильтров меняются только при публикации базы:
// живут до сброса resetAggregateCache, сутки — запасной TTL
const DICTIONARY_CACHE_TTL = 24 * 60 * 60 * 1000
const dictionaryCache = new Map()
const pendingDictionaries = new Map()
const dictionaryCacheStats = {hits: 0, misses: 0, evictions: 0}
const aggregateCacheStats = {
    carCount: {hits: 0, misses: 0, evictions: 0},
    catalogStats: {hits: 0, misses: 0, evictions: 0},
    latestArrivals: {hits: 0, misses: 0, evictions: 0},
}

function normalizeDictionaryAutoType(autoType) {
    return autoType === 'new' || autoType === 'used' ? autoType : ''
}

function cloneDictionary(value) {
    if (Array.isArray(value)) return value.map(item => item && typeof item === 'object' ? {...item} : item)
    return value && typeof value === 'object' ? {...value} : value
}

async function getCachedDictionary(name, autoType, loader) {
    const key = `${name}|${normalizeDictionaryAutoType(autoType)}`
    const cached = dictionaryCache.get(key)
    if (cached && Date.now() - cached.at < DICTIONARY_CACHE_TTL) {
        dictionaryCacheStats.hits++
        return cloneDictionary(cached.value)
    }
    dictionaryCacheStats.misses++

    let pending = pendingDictionaries.get(key)
    if (!pending) {
        const generation = aggregateGeneration
        pending = Promise.resolve()
            .then(loader)
            .then(value => {
                const empty = Array.isArray(value) && !value.length
                if (generation === aggregateGeneration && !empty) {
                    dictionaryCache.set(key, {at: Date.now(), value})
                }
                return value
            })
            .finally(() => {
                if (pendingDictionaries.get(key) === pending) pendingDictionaries.delete(key)
            })
        pendingDictionaries.set(key, pending)
    }

    return cloneDictionary(await pending)
}

function loadAggregateOnce(key, loader) {
    const pending = pendingAggregates.get(key)
    if (pending) return pending
    const promise = Promise.resolve().then(loader)
    pendingAggregates.set(key, promise)
    const clear = () => {
        if (pendingAggregates.get(key) === promise) pendingAggregates.delete(key)
    }
    promise.then(clear, clear)
    return promise
}

function cloneLatestArrivals(value) {
    if (!value) return value
    if (Array.isArray(value)) return value.map(el => ({...el, images: [...(el.images || [])]}))
    return {
        items: value.items.map(el => ({...el, images: [...(el.images || [])]})),
        totalPages: value.totalPages
    }
}

function cloneHomeConditionCars(value) {
    const cloneList = list => (list || []).map(el => ({...el, images: [...(el.images || [])]}))
    return {
        newCars: cloneList(value?.newCars),
        usedCars: cloneList(value?.usedCars)
    }
}

function normalizeCarListRow(el) {
    try {
        if (el.engineCapacity) el.engineCapacity = parseFloat(el.engineCapacity)
        if (el.gearboxType) {
            if (el.gearboxType === 'Механическая') el.gearboxType = 'MT'
            if (el.gearboxType === 'Автоматическая') el.gearboxType = 'AT'
            if (el.gearboxType === 'Робот') el.gearboxType = 'AMT'
            if (el.gearboxType === 'Вариатор') el.gearboxType = 'CVT'
        }
        el.images = el.images ? el.images.split(',').map(url => url.trim()).filter(Boolean) : []
        el.images = el.images.slice(0, 5).map(item => '/pub_auto/' + item.split('/').pop().split('.')[0] + '_small.webp')
    } catch (error) {
        console.error('Error parsing home car ID ' + el.id + ':', error.message)
        el.images = []
    }
    return el
}

// срез каталога для словарей комбобоксов: пусто — все авто, new/used — только свой тип
function autoTypeSql(autoType) {
    if (autoType === 'new') return ' AND COALESCE(old, 1) = 0'
    if (autoType === 'used') return ' AND COALESCE(old, 1) = 1'
    return ''
}

class CityListService {
    async getAutoByParams(brand, model, linkId, isSmallPhoto) {
        const result = await this.getAutoByLinkId(linkId, isSmallPhoto)
        if (!result) return null

        // адрес карточки может прийти слагами: «vaz-lada» вместо «ВАЗ (LADA)»
        if (brand && catalogSlug(brand) !== catalogSlug(result.brand)) {
            console.log('Car brand mismatch:', brand, linkId);
            return null
        }
        return result
    }

    // поиск по linkId без учёта регистра: строчные и старые варианты адреса
    // должны редиректить на канон, а не отдавать 410
    async getAutoByLinkId(linkId, isSmallPhoto) {
        const db = global.db
        try {
            // Query the a_car table and join with a_section to get the brandId
            // language=SQLite
            const result = await db.get(`
                SELECT ac.id,
                       ac.price,
                       ac.prop_guarantee         as linkId,
                       ac.prop_brand             as brand,
                       ac.prop_model             as model,
                       sec.id                    as brandId,
                       ac.prop_city              as city,
                       ac.prop_milleage          as milleage,
                       ac.prop_color             as color,
                       ac.prop_engine_capacity   as engineCapacity,
                       ac.prop_engine_type       as engineType,
                       ac.prop_power             as enginePower,
                       ac.prop_transmission_type as gearboxType,
                       ac.prop_drive             as driveType,
                       ac.prop_body_type         as bodyType,
                       ac.prop_steering_wheel    as wheelType,
                       ac.prop_address           as fullAddress,
                       ac.prop_options           as configuration,
                       ac.prop_description       as description,
                       ac.prop_year              as yearReleased,
                       COALESCE(ac.old, 1)       as old,
                       ac.prop_VIN               as vin,
                       ac.images

                FROM a_car ac
                         LEFT JOIN a_section sec ON UPPER(ac.prop_brand) = UPPER(sec.brand)
                WHERE UPPER(ac.prop_guarantee) = UPPER(?)
                LIMIT 1`, [linkId]);

            if (!result) {
                console.log('No car found with link:', linkId);
                return null; // Return null if no car is found with the given guid
            }

            result.description = sanitizeCarDescription(result.description)

            if (result.images) {
                result.images = result.images.split(',').map(url => url.trim())
                let typePhoto = isSmallPhoto === 'true' ? '_small.webp' : '_big.webp'
                result.images = result.images.map(el => '/pub_auto/' + el.split('/').pop().split('.')[0] + typePhoto)
            }
            return result;
        } catch (error) {
            console.error('Error retrieving car info from a_car table:', error.message);
            throw error;
        }
    }

    // каноническая карточка группы одинаковых новых авто (минимальный id)
    async getNewCarPrimary(car) {
        if (!car || Number(car.old ?? 1) !== 0) return null
        const db = global.db
        try {
            // language=SQLite
            return await db.get(`
                SELECT ac.id,
                       ac.prop_guarantee as linkId,
                       ac.prop_brand     as brand,
                       ac.prop_model     as model
                FROM a_car ac
                WHERE COALESCE(ac.old, 1) = 0
                  AND ${newCarGroupMatchSql('ac')}
                ORDER BY ac.id
                LIMIT 1`, newCarGroupParams(car)) || null
        } catch (error) {
            console.error('Error retrieving primary new car:', error.message);
            throw error;
        }
    }

    // карточка авто по VIN: старые ссылки /reserve?vin=... ведём на актуальную страницу
    async getAutoByVin(vin) {
        const db = global.db
        try {
            // language=SQLite
            return await db.get(`
                SELECT prop_brand     as brand,
                       prop_model     as model,
                       prop_guarantee as linkId
                FROM a_car
                WHERE UPPER(prop_VIN) = UPPER(?)
                LIMIT 1`, [vin]) || null
        } catch (error) {
            console.error('Error retrieving car by VIN:', error.message);
            throw error;
        }
    }


    /**
     * Список последних поступлений.
     * autoType 'new' — новые авто из сегодняшнего обновления,
     * иначе — свежие подержанные (поведение блока «Свежие поступления» по умолчанию).
     */
    async getLatestCarArrivials(startPage, city, autoType) {
        const mode = autoType === 'new' ? 'new' : 'used'
        const cacheKey = `${mode}|${startPage ?? ''}|${city ?? ''}`
        const cached = latestArrivalsCache.get(cacheKey)
        if (cached && Date.now() - cached.at < AGGREGATE_CACHE_TTL) {
            aggregateCacheStats.latestArrivals.hits++
            return cloneLatestArrivals(cached.value)
        }
        aggregateCacheStats.latestArrivals.misses++
        const generation = aggregateGeneration
        const value = await loadAggregateOnce(
            `latest|${cacheKey}`,
            () => this._buildLatestCarArrivials(startPage, city, mode)
        )
        if (generation === aggregateGeneration) {
            if (latestArrivalsCache.size >= 100) {
                latestArrivalsCache.delete(latestArrivalsCache.keys().next().value)
                aggregateCacheStats.latestArrivals.evictions++
            }
            latestArrivalsCache.set(cacheKey, {at: Date.now(), value})
        }
        return cloneLatestArrivals(value)
    }

    async _buildLatestCarArrivials(startPage, city, autoType) {
        const mode = autoType === 'new' ? 'new' : 'used'
        let pageSize = 5
        let ids = []
        const db = global.db
        const filePath = path.join(FolderLINKS, '_newAutoIDS.js'); // вытаскивание по дате
        try {
            const fileContent = fs.readFileSync(filePath, 'utf8');
            const mtime = fs.statSync(filePath).mtime;
            const data = JSON.parse(fileContent);
            if (isFreshNewAutoIds(data, mtime.getTime())) ids = getNewAutoIds(data)
            else console.log('[getLatestCarArrivials] файл устарел', {
                file: filePath,
                mtime: mtime.toString(),
                generatedAt: data?.generatedAt,
                now: new Date().toString(),
                tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
                ttlHours: NEW_AUTO_IDS_TTL_MS / 3600000,
            })
        } catch (e) {
            console.log('[getLatestCarArrivials] не удалось прочитать файл', {
                file: filePath,
                cwd: process.cwd(),
                error: e.message,
            })
        }
        if (!ids || ids.length === 0) {
            // console.log('[getLatestCarArrivials] нет актуальных id новых авто', {
            //     file: filePath,
            //     cwd: process.cwd(),
            //     now: new Date().toString(),
            // })
            return null
        }

        // в «Новые» — только новые авто, в остальных режимах — подержанные;
        // дубли одной комплектации новых показываем одной канонической карточкой
        try {
            const matchingIds = new Set()
            const typeWhere = mode === 'new'
                ? `COALESCE(ac.old, 1) = 0 AND ${newCarPrimaryFilterSql('ac')}`
                : `COALESCE(ac.old, 1) <> 0`
            for (let offset = 0; offset < ids.length; offset += 400) {
                const chunk = ids.slice(offset, offset + 400)
                // language=SQLite
                const rows = await db.all(`
                    SELECT ac.id
                    FROM a_car ac
                    WHERE ac.id IN (${chunk.map(() => '?').join(',')})
                      AND ac.images IS NOT NULL
                      AND TRIM(REPLACE(ac.images, ',', '')) <> ''
                      AND ${typeWhere}`, chunk)
                rows.forEach(row => matchingIds.add(String(row.id).toUpperCase()))
            }
            ids = ids.filter(id => matchingIds.has(String(id).toUpperCase()))
            if (!ids.length) return null
        } catch (error) {
            console.error(`Error filtering ${mode} cars for latest arrivals:`, error.message)
        }

        // выбранный город показываем первым, остальные авто добивают блок до 5 позиций
        if (city && city !== 'Россия') {
            try {
                // language=SQLite
                const cityRows = await db.all(
                    `SELECT id FROM a_car WHERE id IN (${ids.map(() => '?').join(',')}) AND UPPER(prop_city) = UPPER(?)`,
                    [...ids, city]
                )
                const cityIds = new Set(cityRows.map(row => row.id))
                if (cityIds.size && cityIds.size < ids.length) {
                    ids = [
                        ...ids.filter(id => cityIds.has(id)),
                        ...ids.filter(id => !cityIds.has(id))
                    ]
                }
            } catch (error) {
                console.error('Error prioritizing new cars by city:', error.message);
            }
        }

        if (!startPage || isNaN(startPage) || startPage == 0) startPage = 1
        startPage = Number(startPage)

        let pageIds = []
        let totalPages = Math.ceil(ids.length / pageSize) // общее количество страниц среза

        // список для краулеров
        if ((startPage - 1) * pageSize >= ids.length) return null
        else pageIds = ids.slice((startPage - 1) * pageSize, startPage * pageSize);

        try {
            // language=SQLite
            let query = `
                SELECT ac.id,
                       ac.prop_guarantee         as linkId,
                       ac.prop_brand             as brand,
                       ac.prop_model             as model,
                       ac.prop_year              as yearReleased,
                       ac.price,
                       ac.prop_milleage          as milleage,
                       ac.prop_power             as enginePower,
                       ac.prop_engine_capacity   as engineCapacity,
                       ac.prop_transmission_type as gearboxType,
                       ac.prop_body_type         as bodyType,
                       ac.prop_engine_type       as engineType,
                       ac.prop_drive             as driveType,
                       ac.prop_address           as fullAddress,
                       ac.prop_color             as color,
                       ac.prop_city              as city,
                       ac.prop_steering_wheel    as wheelType,
                       COALESCE(ac.old, 1)       as old,
                       ac.images
                FROM a_car ac
                WHERE ac.id IN (${pageIds.map(() => '?').join(',')})
                  AND ac.images IS NOT NULL
                  AND TRIM(REPLACE(ac.images, ',', '')) <> ''
                ORDER BY CASE ac.id ${pageIds.map((_, index) => `WHEN ? THEN ${index}`).join(' ')}
                END
            `;

            // Execute query with the page IDs
            const results = await db.all(query, [...pageIds, ...pageIds]);

            if (!results || results.length === 0) {
                console.log('No new cars found for this page');
                return []
            }
            for (const el of results) {
                try {
                    if (el.engineCapacity) el.engineCapacity = parseFloat(el.engineCapacity)
                    if (el.gearboxType) {
                        if (el.gearboxType === 'Механическая') el.gearboxType = 'MT'
                        if (el.gearboxType === 'Автоматическая') el.gearboxType = 'AT'
                        if (el.gearboxType === 'Робот') el.gearboxType = 'AMT'
                        if (el.gearboxType === 'Вариатор') el.gearboxType = 'CVT'
                    }
                    el.images = el.images ? el.images.split(',').map(url => url.trim()).filter(Boolean) : [];
                    el.images = el.images.slice(0, 5).map(item => '/pub_auto/' + item.split('/').pop().split('.')[0] + '_small.webp')
                } catch (error) {
                    console.error('Error parsing images for car ID ' + el.id + ':', error.message);
                    el.images = [];
                }
            }
            return {items: results,totalPages} ;
        } catch (error) {
            console.error('Error retrieving car info from a_car table:', error.message);
            throw error;
        }
    }

    /**
     * Карточки для блоков главной «Новые автомобили» и «Подержанные автомобили»:
     * сначала берём свежие поступления своей категории, затем добираем любые из неё же.
     */
    async getHomeConditionCars(limit = 4) {
        const max = Math.max(1, Number(limit) || 4)
        const cacheKey = `home-conditions|${max}`
        const cached = homeConditionCarsCache.get(cacheKey)
        if (cached && Date.now() - cached.at < AGGREGATE_CACHE_TTL) {
            return cloneHomeConditionCars(cached.value)
        }
        const generation = aggregateGeneration
        const value = await loadAggregateOnce(
            cacheKey,
            () => this._buildHomeConditionCars(max)
        )
        if (generation === aggregateGeneration) {
            if (homeConditionCarsCache.size >= 20) {
                homeConditionCarsCache.delete(homeConditionCarsCache.keys().next().value)
            }
            homeConditionCarsCache.set(cacheKey, {at: Date.now(), value})
        }
        return cloneHomeConditionCars(value)
    }

    async _buildHomeConditionCars(limit) {
        const db = global.db
        const selected = {new: [], used: []}
        const result = {newCars: [], usedCars: []}

        let freshIds = []
        const filePath = path.join(FolderLINKS, '_newAutoIDS.js')
        try {
            const fileContent = fs.readFileSync(filePath, 'utf8')
            const mtime = fs.statSync(filePath).mtime
            const data = JSON.parse(fileContent)
            if (isFreshNewAutoIds(data, mtime.getTime())) freshIds = getNewAutoIds(data)
        } catch (error) {
            console.error('[getHomeConditionCars] не удалось прочитать файл свежих поступлений:', error.message)
        }

        if (freshIds.length) {
            try {
                const freshRows = new Map()
                for (let offset = 0; offset < freshIds.length; offset += 400) {
                    const chunk = freshIds.slice(offset, offset + 400)
                    // language=SQLite
                    const rows = await db.all(`
                        SELECT ac.id, COALESCE(ac.old, 1) as old
                        FROM a_car ac
                        WHERE ac.id IN (${chunk.map(() => '?').join(',')})
                          AND ac.images IS NOT NULL
                          AND TRIM(REPLACE(ac.images, ',', '')) <> ''
                          AND ${newCarPrimaryFilterSql('ac')}`, chunk)
                    rows.forEach(row => {
                        freshRows.set(String(row.id).toUpperCase(), {
                            id: row.id,
                            type: Number(row.old) === 0 ? 'new' : 'used'
                        })
                    })
                }
                for (const id of freshIds) {
                    const row = freshRows.get(String(id).toUpperCase())
                    if (!row || selected[row.type].length >= limit) continue
                    if (selected[row.type].some(item => String(item).toUpperCase() === String(row.id).toUpperCase())) continue
                    selected[row.type].push(row.id)
                }
            } catch (error) {
                console.error('[getHomeConditionCars] ошибка выборки свежих поступлений:', error.message)
            }
        }

        for (const type of ['new', 'used']) {
            const need = limit - selected[type].length
            if (need <= 0) continue
            try {
                const params = [type === 'new' ? 0 : 1]
                let exclude = ''
                if (selected[type].length) {
                    exclude = ` AND ac.id NOT IN (${selected[type].map(() => '?').join(',')})`
                    params.push(...selected[type])
                }
                params.push(need)
                // language=SQLite
                const rows = await db.all(`
                    SELECT ac.id
                    FROM a_car ac
                    WHERE COALESCE(ac.old, 1) = ?
                      AND ${newCarPrimaryFilterSql('ac')}
                      AND ac.images IS NOT NULL
                      AND TRIM(REPLACE(ac.images, ',', '')) <> ''${exclude}
                    ORDER BY ac.rowid DESC
                    LIMIT ?`, params)
                selected[type].push(...rows.map(row => row.id))
            } catch (error) {
                console.error(`[getHomeConditionCars] ошибка добора категории ${type}:`, error.message)
            }
        }

        const ids = [...selected.new, ...selected.used]
        if (!ids.length) return result

        // language=SQLite
        const rows = await db.all(`
            SELECT ac.id,
                   ac.prop_guarantee         as linkId,
                   ac.prop_brand             as brand,
                   ac.prop_model             as model,
                   ac.prop_year              as yearReleased,
                   ac.price,
                   ac.prop_milleage          as milleage,
                   ac.prop_power             as enginePower,
                   ac.prop_engine_capacity   as engineCapacity,
                   ac.prop_transmission_type as gearboxType,
                   ac.prop_body_type         as bodyType,
                   ac.prop_engine_type       as engineType,
                   ac.prop_drive             as driveType,
                   ac.prop_address           as fullAddress,
                   ac.prop_color             as color,
                   ac.prop_city              as city,
                   ac.prop_steering_wheel    as wheelType,
                   COALESCE(ac.old, 1)       as old,
                   ac.images
            FROM a_car ac
            WHERE ac.id IN (${ids.map(() => '?').join(',')})
              AND ac.images IS NOT NULL
              AND TRIM(REPLACE(ac.images, ',', '')) <> ''`, ids)

        const rowById = new Map(rows.map(row => [String(row.id).toUpperCase(), row]))
        const pickRows = list => list
            .map(id => rowById.get(String(id).toUpperCase()))
            .filter(Boolean)
            .map(normalizeCarListRow)
        result.newCars = pickRows(selected.new)
        result.usedCars = pickRows(selected.used)
        return result
    }

    async getCarCount() {
        if (carCountCache.data && Date.now() - carCountCache.at < AGGREGATE_CACHE_TTL) {
            aggregateCacheStats.carCount.hits++
            return carCountCache.data.map(row => ({...row}))
        }
        aggregateCacheStats.carCount.misses++

        const generation = aggregateGeneration
        const carCounts = await loadAggregateOnce('carCount', async () => {
            const db = global.db
            try {
            // Два простых прохода вместо join секции × машины: старый
            // ON UPPER(sec.brand)=UPPER(ac.prop_brand) на большом a_section
            // растягивал страницы каталога на десятки секунд
            const [sections, brandRows] = await Promise.all([
                // language=SQLite
                db.all(`
                    SELECT id    as brandId,
                           brand as name
                    FROM a_section
                    WHERE brand IS NOT NULL
                      AND brand != ''
                    ORDER BY brand
                `),
                // language=SQLite
                db.all(`
                    SELECT prop_brand as name,
                           COUNT(*)   as count,
                           SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                           SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
                    FROM a_car
                    WHERE prop_brand IS NOT NULL
                      AND prop_brand != ''
                      AND ${newCarPrimaryFilterSql()}
                    GROUP BY UPPER(prop_brand)
                `)
            ])

            const counts = new Map(brandRows.map(row => [String(row.name).toUpperCase(), row]))
            const sectionKeys = new Set(sections.map(section => String(section.name).toUpperCase()))
            let results = sections.map(section => {
                const row = counts.get(String(section.name).toUpperCase())
                return {
                    brandId: section.brandId,
                    count: Number(row?.count) || 0,
                    newCount: Number(row?.newCount) || 0,
                    usedCount: Number(row?.usedCount) || 0,
                    name: section.name
                }
            })

            // марок из фидов новых авто может не быть в a_section: без такой строки
            // у них не было бы ни позиции в топе главной, ни страницы /cars/<brand>
            const extra = new Map()
            for (const row of brandRows) {
                const key = String(row.name).toUpperCase()
                if (sectionKeys.has(key) || extra.has(key)) continue
                extra.set(key, row)
            }
            for (const row of extra.values()) {
                results.push({
                    brandId: null,
                    count: Number(row.count) || 0,
                    newCount: Number(row.newCount) || 0,
                    usedCount: Number(row.usedCount) || 0,
                    name: row.name
                })
            }

            return results.sort((a, b) => b.count - a.count)
            } catch (error) {
                console.error('Error retrieving car count by brand from a_car and a_section tables:', error.message);
                throw error;
            }
        })

        if (generation === aggregateGeneration) {
            carCountCache = {at: Date.now(), data: carCounts}
        }
        return carCounts.map(row => ({...row}));
    }

    getCacheStats() {
        return {
            aggregates: {
                carCount: {...aggregateCacheStats.carCount, entries: carCountCache.data ? 1 : 0},
                catalogStats: {...aggregateCacheStats.catalogStats, entries: catalogStatsCache.data ? 1 : 0},
                latestArrivals: {...aggregateCacheStats.latestArrivals, entries: latestArrivalsCache.size},
            },
            dictionaries: {...dictionaryCacheStats, entries: dictionaryCache.size},
        }
    }

    // после публикации новой базы агрегаты надо пересчитать, иначе страницы
    // соберутся со старыми цифрами из короткого кэша
    resetAggregateCache() {
        aggregateGeneration++
        carCountCache = {at: 0, data: null}
        catalogStatsCache = {at: 0, data: null}
        latestArrivalsCache.clear()
        homeConditionCarsCache.clear()
        pendingAggregates.clear()
        dictionaryCache.clear()
        pendingDictionaries.clear()
        for (const stats of Object.values(aggregateCacheStats)) {
            stats.hits = 0
            stats.misses = 0
            stats.evictions = 0
        }
        dictionaryCacheStats.hits = 0
        dictionaryCacheStats.misses = 0
        dictionaryCacheStats.evictions = 0
    }

    // какие записи каталога ещё существуют: в списке сравнения могут быть удалённые авто
    async getExistingCarIds(ids) {
        if (!Array.isArray(ids) || !ids.length) return []
        const db = global.db
        try {
            // language=SQLite
            const rows = await db.all(
                `SELECT id FROM a_car WHERE id IN (${ids.map(() => '?').join(',')})`,
                ids
            )
            return rows.map((row) => row.id)
        } catch (error) {
            console.error('Error retrieving existing car ids:', error.message)
            throw error
        }
    }

    // общие цифры каталога для description: сколько авто, марок, городов и диапазон цен.
    // считаем всю таблицу — это ровно тот список, что отдаёт /api/getList без фильтров
    async getCatalogStats() {
        if (catalogStatsCache.data && Date.now() - catalogStatsCache.at < AGGREGATE_CACHE_TTL) {
            aggregateCacheStats.catalogStats.hits++
            return {...catalogStatsCache.data}
        }
        aggregateCacheStats.catalogStats.misses++

        const generation = aggregateGeneration
        const stats = await loadAggregateOnce('catalogStats', async () => {
            const db = global.db
            try {
                // language=SQLite
                return await db.get(`
                    SELECT COUNT(*)                  as count,
                           COUNT(DISTINCT prop_brand) as brands,
                           COUNT(DISTINCT prop_city)  as cities,
                           MIN(CASE WHEN price > 0 THEN price END) as priceFrom,
                           MAX(CASE WHEN price > 0 THEN price END) as priceTo
                    FROM a_car
                    WHERE ${newCarPrimaryFilterSql()}`)
            } catch (error) {
                console.error('Error retrieving catalog stats:', error.message);
                throw error
            }
        })

        if (generation === aggregateGeneration) {
            catalogStatsCache = {at: Date.now(), data: stats}
        }
        return {...stats}
    }

    // модели бренда с количеством и диапазоном цен/годов — для посадочных страниц моделей
    async getModelCounts(brand) {
        const db = global.db
        try {
            const params = []
            let where = `prop_model IS NOT NULL AND prop_model != ''`
            if (brand) {
                where += ' AND UPPER(prop_brand) = UPPER(?)'
                params.push(brand)
            }
            where += ` AND ${newCarPrimaryFilterSql()}`
            // language=SQLite
            return await db.all(`
                SELECT prop_brand as brand,
                       prop_model as model,
                       COUNT(*)   as count,
                       SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                       SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount,
                       MIN(price) as priceFrom,
                       MAX(price) as priceTo,
                       MIN(prop_year) as yearFrom,
                       MAX(prop_year) as yearTo
                FROM a_car
                WHERE ${where}
                GROUP BY prop_brand, prop_model`, params)
        } catch (error) {
            console.error('Error retrieving model counts:', error.message);
            throw error;
        }
    }

    // города с количеством машин — для городских посадочных
    async getCityCounts() {
        const db = global.db
        try {
            // language=SQLite
            return await db.all(`
                SELECT prop_city as city, COUNT(*) as count,
                       SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                       SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
                FROM a_car
                WHERE prop_city IS NOT NULL
                  AND prop_city != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_city`)
        } catch (error) {
            console.error('Error retrieving city counts:', error.message);
            throw error;
        }
    }

    // цифры для городской страницы: считаем все авто города, как и каталог
    // (без фото тоже показываем — карточка подставит заглушку)
    async getCityCatalogStats(city) {
        const db = global.db
        try {
            // language=SQLite
            return await db.get(`
                SELECT COUNT(*) as count,
                       SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                       SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount,
                       MIN(CASE WHEN price > 0 THEN price END) as priceFrom,
                       MAX(CASE WHEN price > 0 THEN price END) as priceTo,
                       MIN(CASE WHEN prop_year > 0 THEN prop_year END) as yearFrom,
                       MAX(CASE WHEN prop_year > 0 THEN prop_year END) as yearTo
                FROM a_car
                WHERE UPPER(prop_city) = UPPER(?)
                  AND ${newCarPrimaryFilterSql()}`, [city])
        } catch (error) {
            console.error('Error retrieving city catalog stats:', error.message);
            throw error
        }
    }

    // марки, которые реально есть в городе — для блока «популярные марки» и перелинковки
    async getCityBrandCounts(city, limit = 20) {
        const db = global.db
        try {
            // language=SQLite
            return await db.all(`
                SELECT prop_brand as name, COUNT(*) as count
                FROM a_car
                WHERE UPPER(prop_city) = UPPER(?)
                  AND prop_brand IS NOT NULL AND prop_brand != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_brand
                ORDER BY count DESC, prop_brand ASC
                LIMIT ?`, [city, limit])
        } catch (error) {
            console.error('Error retrieving city brand counts:', error.message);
            throw error
        }
    }

    // города, где есть марка — для городского среза «марка в городе» и перелинковки
    async getBrandCityCounts(brand) {
        const db = global.db
        try {
            // language=SQLite
            return await db.all(`
                SELECT prop_city as city, COUNT(*) as count,
                       SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                       SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
                FROM a_car
                WHERE UPPER(prop_brand) = UPPER(?)
                  AND prop_city IS NOT NULL AND prop_city != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_city`, [brand])
        } catch (error) {
            console.error('Error retrieving brand city counts:', error.message);
            throw error
        }
    }

    // витрина города: все авто этого города, новые записи первыми
    async getCityCars(city, limit = 20, offset = 0) {
        const db = global.db
        const where = `UPPER(ac.prop_city) = UPPER(?) AND ${newCarPrimaryFilterSql('ac')}`
        try {
            // language=SQLite
            const items = await db.all(`
                SELECT ac.id,
                       ac.prop_guarantee         as linkId,
                       ac.prop_brand             as brand,
                       ac.prop_model             as model,
                       ac.prop_year              as yearReleased,
                       ac.price,
                       ac.prop_milleage          as milleage,
                       ac.prop_power             as enginePower,
                       ac.prop_engine_capacity   as engineCapacity,
                       ac.prop_transmission_type as gearboxType,
                       ac.prop_body_type         as bodyType,
                       ac.prop_engine_type       as engineType,
                       ac.prop_drive             as driveType,
                       ac.prop_address           as fullAddress,
                       ac.prop_color             as color,
                       ac.prop_city              as city,
                       ac.prop_steering_wheel    as wheelType,
                       COALESCE(ac.old, 1)       as old,
                       ac.images
                FROM a_car ac
                WHERE ${where}
                ORDER BY ac.rowid DESC
                LIMIT ? OFFSET ?`, [city, limit, offset])

            // language=SQLite
            const {totalCount} = await db.get(`SELECT COUNT(*) as totalCount FROM a_car ac WHERE ${where}`, [city])

            for (const el of items) {
                try {
                    if (el.engineCapacity) el.engineCapacity = parseFloat(el.engineCapacity)
                    if (el.gearboxType) {
                        if (el.gearboxType === 'Механическая') el.gearboxType = 'MT'
                        if (el.gearboxType === 'Автоматическая') el.gearboxType = 'AT'
                        if (el.gearboxType === 'Робот') el.gearboxType = 'AMT'
                        if (el.gearboxType === 'Вариатор') el.gearboxType = 'CVT'
                    }
                    const parsed = el.images ? el.images.split(',').map(url => url.trim()).filter(Boolean) : []
                    el.images = parsed.map(item => '/pub_auto/' + item.split('/').pop().split('.')[0] + '_small.webp')
                } catch (error) {
                    console.error('Error parsing images for car ID ' + el.id + ':', error.message)
                    el.images = []
                }
            }

            return {items, totalCount}
        } catch (error) {
            console.error('Error retrieving city cars:', error.message)
            throw error
        }
    }

    // агрегаты фильтровых посадочных: город × кузов с раскладкой по ценовым корзинам
    async getLandingCounts() {
        const db = global.db
        try {
            // language=SQLite
            return await db.all(`
                SELECT prop_city                                                      as city,
                       prop_body_type                                                 as body,
                       COUNT(*)                                                       as count,
                       SUM(CASE WHEN price > 0 AND price <= 1000000 THEN 1 ELSE 0 END) as do1,
                       SUM(CASE WHEN price > 0 AND price <= 2000000 THEN 1 ELSE 0 END) as do2,
                       SUM(CASE WHEN price > 0 AND price <= 3000000 THEN 1 ELSE 0 END) as do3,
                       SUM(CASE WHEN price > 3000000 THEN 1 ELSE 0 END)                as ot3
                FROM a_car
                WHERE prop_city IS NOT NULL
                  AND prop_city != ''
                  AND prop_body_type IS NOT NULL
                  AND prop_body_type != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_city, prop_body_type`)
        } catch (error) {
            console.error('Error retrieving landing counts:', error.message);
            throw error;
        }
    }

    // город × КПП для посадочных /cars/<city>/<gearbox>
    async getLandingGearboxCounts() {
        const db = global.db
        try {
            // language=SQLite
            return await db.all(`
                SELECT prop_city               as city,
                       prop_transmission_type as gearbox,
                       COUNT(*)               as count
                FROM a_car
                WHERE prop_city IS NOT NULL
                  AND prop_city != ''
                  AND prop_transmission_type IS NOT NULL
                  AND prop_transmission_type != ''
                  AND ${newCarPrimaryFilterSql()}
                GROUP BY prop_city, prop_transmission_type`)
        } catch (error) {
            console.error('Error retrieving landing gearbox counts:', error.message);
            throw error;
        }
    }

    // модель + город с количеством машин; опционально по бренду
    async getModelCityCounts(brand) {
        const db = global.db
        try {
            const params = []
            let where = `prop_model IS NOT NULL AND prop_model != '' AND prop_city IS NOT NULL AND prop_city != ''`
            if (brand) {
                where += ' AND UPPER(prop_brand) = UPPER(?)'
                params.push(brand)
            }
            where += ` AND ${newCarPrimaryFilterSql()}`
            // language=SQLite
            return await db.all(`
                SELECT prop_model as model, prop_city as city, COUNT(*) as count,
                       SUM(CASE WHEN COALESCE(old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                       SUM(CASE WHEN COALESCE(old, 1) = 1 THEN 1 ELSE 0 END) as usedCount
                FROM a_car
                WHERE ${where}
                GROUP BY prop_model, prop_city`, params)
        } catch (error) {
            console.error('Error retrieving model-city counts:', error.message);
            throw error;
        }
    }

    // раздел каталога по id: нужен, когда фильтр пришёл как /cars?modelId=...
    async getSectionInfo(id) {
        const db = global.db
        try {
            // language=SQLite
            return await db.get(`
                SELECT CASE
                           WHEN s.Brand IS NOT NULL AND s.Brand != '' THEN s.Brand
                           ELSE p.Brand
                           END      as brand,
                       s.Model      as model
                FROM a_section s
                         LEFT JOIN a_section p ON p.id = s.parentId
                WHERE s.id = ?`, [id]) || null
        } catch (error) {
            console.error('Error retrieving section info:', error.message);
            throw error;
        }
    }


    async getCitiesFromACar(autoType) {
        return getCachedDictionary('cities', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct cities
                // language=SQLite
                const cityResults = await db.all(`
                    SELECT DISTINCT prop_city as city
                    FROM a_car
                    WHERE prop_city IS NOT NULL
                      AND prop_city != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_city ASC
                `);

                // Extract just the city names from the results
                return cityResults.map(result => result.city);
            } catch (error) {
                console.error('Error retrieving cities from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getGearboxTypes(autoType) {
        return getCachedDictionary('gearbox', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct transmission types
                // language=SQLite
                const gearboxResults = await db.all(`
                    SELECT DISTINCT prop_transmission_type
                    FROM a_car
                    WHERE prop_transmission_type IS NOT NULL
                      AND prop_transmission_type != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_transmission_type ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return gearboxResults.map((result, index) => ({
                    value: index,
                    title: result.prop_transmission_type
                }));
            } catch (error) {
                console.error('Error retrieving gearbox types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getEngineTypes(autoType) {
        return getCachedDictionary('engine', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct engine types
                // language=SQLite
                const engineResults = await db.all(`
                    SELECT DISTINCT prop_engine_type
                    FROM a_car
                    WHERE prop_engine_type IS NOT NULL
                      AND prop_engine_type != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_engine_type ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return engineResults.map((result, index) => ({
                    value: index,
                    title: result.prop_engine_type
                }));
            } catch (error) {
                console.error('Error retrieving engine types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getDriveTypes(autoType) {
        return getCachedDictionary('drive', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct engine types
                // language=SQLite
                const engineResults = await db.all(`
                    SELECT DISTINCT prop_drive
                    FROM a_car
                    WHERE prop_drive IS NOT NULL
                      AND prop_drive != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_drive ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return engineResults.map((result, index) => ({
                    value: index,
                    title: result.prop_drive
                }));
            } catch (error) {
                console.error('Error retrieving engine types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getWheelTypes(autoType) {
        return getCachedDictionary('wheel', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct engine types
                // language=SQLite
                const engineResults = await db.all(`
                    SELECT DISTINCT prop_steering_wheel
                    FROM a_car
                    WHERE prop_steering_wheel IS NOT NULL
                      AND prop_steering_wheel != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_steering_wheel ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return engineResults.map((result, index) => ({
                    value: index,
                    title: result.prop_steering_wheel
                }));
            } catch (error) {
                console.error('Error retrieving engine types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getBodyTypes(autoType) {
        return getCachedDictionary('body', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct engine types
                // language=SQLite
                const engineResults = await db.all(`
                    SELECT DISTINCT prop_body_type
                    FROM a_car
                    WHERE prop_body_type IS NOT NULL
                      AND prop_body_type != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_body_type ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return engineResults.map((result, index) => ({
                    value: index,
                    title: result.prop_body_type
                }));
            } catch (error) {
                console.error('Error retrieving engine types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getColorList(autoType) {
        return getCachedDictionary('color', autoType, async () => {
            const db = global.db
            try {
                // Query the a_car table for distinct engine types
                // language=SQLite
                const engineResults = await db.all(`
                    SELECT DISTINCT prop_color
                    FROM a_car
                    WHERE prop_color IS NOT NULL
                      AND prop_color != ''${autoTypeSql(autoType)}
--                 ORDER BY prop_color ASC
                `);

                // Format the results as {value, title} where value is the index and title is the content
                return engineResults.map((result, index) => ({
                    value: index,
                    title: result.prop_color
                }));
            } catch (error) {
                console.error('Error retrieving engine types from a_car table:', error.message);
                throw error;
            }
        })
    }

    async getYearGap() {
        return getCachedDictionary('yearGap', '', async () => {
            const db = global.db
            try {
                // Query the a_car table for min and max years
                // language=SQLite
                const result = await db.get(`
                    SELECT MIN(prop_year) as fromYear,
                           MAX(prop_year) as toYear
                    FROM a_car
                    WHERE prop_year IS NOT NULL
                `);

                if (!result) return {from: "2000", to: "2026"};


                // Return the result in the requested format
                return {from: result.fromYear, to: result.toYear}
            } catch (error) {
                console.error('Error retrieving year gap from a_car table:', error.message);
                throw error;
            }
        })
    }

    async checkDuplicateVINs() {
        const db = global.db
        try {
            // Query to find duplicate prop_VIN values
            // language=SQLite
            const results = await db.all(`
                SELECT prop_VIN, COUNT(*) as count
                FROM a_car
                WHERE prop_VIN IS NOT NULL
                  AND prop_VIN != ''
                GROUP BY prop_VIN
                HAVING COUNT(*) > 1
            `);


            let results2
            if (results.length) {
                // language=SQLite
                results2 = await db.all(`
                    SELECT prop_VIN, name, prop_city as 'Город'
                    FROM a_car
                    WHERE prop_VIN = ?
                `, results[0].prop_VIN);
            }

            console.log('Дубликатов VIN:', results.length ? results : 'НЕТ');
            if (results2) console.log('results2', results2)
            return results.length ? results2 : 'Нет дубликатов VIN';
        } catch (error) {
            console.error('Error checking duplicate VINs in a_car table:', error.message);
            throw error;
        }
    }

    async getAllImageLinksFromBD() {
        const db = global.db
        try {
            // language=SQLite
            const results = await db.all(`
                SELECT images
                FROM a_car
                WHERE images IS NOT NULL
                  AND images != ''
            `);

            let links = []

            results.forEach(row => {
                if (row.images && typeof row.images === 'string') {
                    links.push(...row.images.split(/, /));
                }
            });


            return links;
        } catch (error) {
            console.error('Error counting image links in a_car table:', error.message);
            throw error;
        }
    }

    async getImageLinksCount(withoutComments) {
        try {
            let links = await this.getAllImageLinksFromBD()
            let group = links.length
            let totalLinks = links.length;

            if (!withoutComments) {
                console.log('group', group)
                console.log('Общее количество прикрепленных фоток: ', totalLinks);
                console.log('Автомобилей с фотками: ', links.length);
            } else return links.length

            return `Всего ссылок на фотo: ${totalLinks}  /  Автомобилей с фотками: ${links.length}`;
        } catch (error) {
            console.error('Error counting image links in a_car table:', error.message);
            throw error;
        }
    }

    async getNewLinks() {
        const db = global.db
        try {
            // Query the a_car table to get all non-null images
            // language=SQLite
            const results = await db.all(`
                SELECT images
                FROM cars_table
                WHERE images IS NOT NULL
                  AND images != ''
            `);

            let totalLinks = [];
            results.forEach(row => {
                if (row.images && typeof row.images === 'string') {
                    const links = row.images.split(/, /).filter(link => link.trim() !== '');
                    totalLinks.push(...links)
                }
            });

            return totalLinks
        } catch (error) {
            console.error('Error counting image links in a_car table:', error.message);
            throw error;
        }
    }

    // позиции для товарного фида: одна запись на конкретный автомобиль.
    // берём только карточки, которые открываются на сайте: есть марка, модель и цена
    async getCarsForFeed(db = global.db) {
        try {
            // language=SQLite
            return await db.all(`
                SELECT ac.id,
                       ac.prop_guarantee         as linkId,
                       ac.prop_brand             as brand,
                       ac.prop_model             as model,
                       ac.prop_year              as year,
                       ac.price,
                       ac.prop_milleage          as mileage,
                       ac.prop_city              as city,
                       ac.prop_color             as color,
                       ac.prop_engine_capacity   as engineCapacity,
                       ac.prop_engine_type       as engineType,
                       ac.prop_power             as power,
                       ac.prop_transmission_type as gearbox,
                       ac.prop_drive             as drive,
                       ac.prop_body_type         as body,
                       ac.prop_steering_wheel    as wheel,
                       ac.prop_VIN               as vin,
                       ac.images
                FROM a_car ac
                WHERE ac.prop_brand IS NOT NULL
                  AND TRIM(ac.prop_brand) != ''
                  AND ac.prop_model IS NOT NULL
                  AND TRIM(ac.prop_model) != ''
                  AND ac.price > 0
                ORDER BY ac.prop_brand, ac.prop_model, ac.price`)
        } catch (error) {
            console.error('Error retrieving cars for feed:', error.message)
            throw error
        }
    }

    async getOldLinks() {
        const db = global.db
        try {
            // Проверка наличия
            const tableInfo = await db.all("PRAGMA table_info(a_car)");
            const hasImagesColumn = tableInfo.some(column => column.name === 'images');

            // Query the a_car table to get all non-null images
            // language=SQLite
            let results = []
            if (hasImagesColumn) {
                results = await db.all(`
                    SELECT images
                    FROM a_car
                    WHERE images IS NOT NULL
                      AND images != ''
                `);
            }

            let totalLinks = [];
            results.forEach(row => {
                if (row.images && typeof row.images === 'string') {
                    const links = row.images.split(/, /).filter(link => link.trim() !== '');
                    totalLinks.push(...links)
                }
            });

            return totalLinks
        } catch (error) {
            console.error('Error counting image links in a_car table:', error.message);
            throw error;
        }
    }


    // тупиковая идея
    /*
    async getNotExistLinks(listExistPhoto) {
        const db = global.db
        try {
            // Query the a_car table to get all non-null images
            // language=SQLite
            const results = await db.all(`
                SELECT images
                FROM cars_table
                WHERE images IS NOT NULL
                  AND images != ''
            `);
            let totalLinks = [];
            results.forEach(row => {
                if (row.images && typeof row.images === 'string') {
                    const links = row.images.split(/, /).filter(link => link.trim() !== '');
                    totalLinks.push(...links)
                }
            });
            let tableLinks = []
            totalLinks.forEach(link => {
                const urlParts = link.split('/');
                let fileName = urlParts[urlParts.length - 1];
                fileName = fileName.substring(0, fileName.lastIndexOf('.'));
                tableLinks.push(fileName)
            })
            // 1. Создаем Set для быстрого поиска
            const removeSet = new Set(listExistPhoto);
            // 2. Фильтруем и убираем дубликаты
            const result = [...new Set(tableLinks.filter(item => !removeSet.has(item)))];
            // console.log(result); // ["apple", "orange"]
            //
            // console.log('>>>> >>>> result', result)
            return result
        } catch (error) {
            console.error('Error counting image links in a_car table:', error.message);
            throw error;
        }
    }
     */


}

export default new CityListService();
