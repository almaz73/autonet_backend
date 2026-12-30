// src/api/GetListService.js
import {NON_PASSENGER_BODY_TYPES} from '../shared/bodyTypes.js'
import {newCarPrimaryFilterSql} from '../shared/newCarDuplicates.js'

// выдача и счётчики меняются только после публикации БД и сбрасываются resetResultCache;
// 5 часов — запасной TTL на случай, если сигнал публикации не дошёл
const RESULT_CACHE_TTL = 5 * 60 * 60 * 1000
// раздельные лимиты: тяжёлая выдача не вытесняет дешёвые счётчики.
// замер: getList(14) ~15 КБ heap, поэтому 1000 выдач ограничены ~15 МБ
const RESULT_CACHE_LIMITS = {
    list: 1000,
    count: 2000,
    stats: 1000,
    specials: 100,
}
const RESULT_CACHE_DEFAULT_LIMIT = 200
const resultCaches = new Map()
const resultCacheStats = new Map()
const pendingResults = new Map()
let cacheGeneration = 0

function resultCacheFor(key) {
    const prefix = key.slice(0, key.indexOf('|'))
    let cache = resultCaches.get(prefix)
    if (!cache) {
        cache = new Map()
        resultCaches.set(prefix, cache)
    }
    let stats = resultCacheStats.get(prefix)
    if (!stats) {
        stats = {hits: 0, misses: 0, evictions: 0}
        resultCacheStats.set(prefix, stats)
    }
    return {cache, limit: RESULT_CACHE_LIMITS[prefix] ?? RESULT_CACHE_DEFAULT_LIMIT, stats}
}

function resultKey(prefix, payload = {}) {
    const entries = Object.entries(payload)
        .map(([key, value]) => [
            key,
            Array.isArray(value)
                ? value.map(item => String(item).trim()).join(',')
                : String(value ?? '').trim()
        ])
        .filter(([, value]) => value !== '')
        .sort(([a], [b]) => a.localeCompare(b))
    return prefix + '|' + JSON.stringify(entries)
}

function getCachedResult(key) {
    const {cache} = resultCacheFor(key)
    const entry = cache.get(key)
    if (!entry) return undefined
    if (Date.now() - entry.at > RESULT_CACHE_TTL) {
        cache.delete(key)
        return undefined
    }
    cache.delete(key)
    cache.set(key, entry)
    return entry.value
}

function setCachedResult(key, value) {
    const {cache, limit, stats} = resultCacheFor(key)
    if (cache.has(key)) cache.delete(key)
    if (cache.size >= limit) {
        cache.delete(cache.keys().next().value)
        stats.evictions++
    }
    cache.set(key, {at: Date.now(), value})
}

// одинаковые одновременные запросы с одним ключом выполняют SQL один раз:
// остальные ждут тот же промис и получают готовый результат или ту же ошибку
async function getOrLoadResult(key, loader) {
    const {stats} = resultCacheFor(key)
    const cached = getCachedResult(key)
    if (cached !== undefined) {
        stats.hits++
        return cached
    }
    stats.misses++
    const pending = pendingResults.get(key)
    if (pending) return pending

    const generation = cacheGeneration
    const promise = Promise.resolve()
        .then(loader)
        .then(result => {
            if (generation === cacheGeneration) setCachedResult(key, result)
            return result
        })
        .finally(() => {
            if (pendingResults.get(key) === promise) pendingResults.delete(key)
        })
    pendingResults.set(key, promise)
    return promise
}

class GetListService {
    // условия фильтра общие для выдачи и для счётчика:
    // цифра «N предложений» должна совпадать с totalCount из getList
    buildWhere(filter) {
        const whereConditions = [];
        const params = [];

        // тип авто: old=0 — новые, old=1 — с пробегом; COALESCE — для строк без колонки
        if (filter.autoType === 'new' || filter.autoType === 'used') {
            whereConditions.push('COALESCE(ac.old, 1) = ?');
            params.push(filter.autoType === 'new' ? 0 : 1)
        }

        if (filter.city) {
            whereConditions.push('UPPER(ac.prop_city) = UPPER(?)');
            params.push(filter.city);
        }

        if (filter.gearboxType) {
            whereConditions.push('UPPER(ac.prop_transmission_type) = UPPER(?)');
            params.push(filter.gearboxType)
        }

        if (filter.yearReleasedFrom) {
            whereConditions.push('ac.prop_year >= ?');
            params.push(filter.yearReleasedFrom);
        }

        if (filter.yearReleasedTo) {
            whereConditions.push('ac.prop_year <= ?');
            params.push(filter.yearReleasedTo);
        }

        if (filter.priceFrom) {
            whereConditions.push('ac.price >= ?');
            params.push(filter.priceFrom);
        }

        if (filter.priceTo) {
            whereConditions.push('ac.price <= ?');
            params.push(filter.priceTo);
        }

        if (filter.milleageFrom) {
            whereConditions.push('ac.prop_milleage >= ?');
            params.push(filter.milleageFrom);
        }

        if (filter.milleageTo) {
            whereConditions.push('ac.prop_milleage <= ?');
            params.push(filter.milleageTo);
        }

        if (filter.bodyType) {
            whereConditions.push('UPPER(ac.prop_body_Type) = UPPER(?)');
            params.push(filter.bodyType)
        }

        if (filter.engineType) {
            whereConditions.push('UPPER(ac.prop_engine_type) = UPPER(?)');
            params.push(filter.engineType)
        }

        if (filter.driveType) {
            whereConditions.push('UPPER(ac.prop_drive) = UPPER(?)');
            params.push(filter.driveType)
        }

        if (filter.wheelType) {
            whereConditions.push('UPPER(ac.prop_steering_wheel) = UPPER(?)');
            params.push(filter.wheelType)
        }

        if (filter.engineCapacity) {
            const rawCapacity = Number(String(filter.engineCapacity).replace(',', '.'))
            if (Number.isFinite(rawCapacity) && rawCapacity > 0) {
                // в базе объём в см³, в фильтре «до» вводят литры (1.6) или сразу см³ (1600)
                const capacity = rawCapacity < 100 ? Math.round(rawCapacity * 1000) : Math.round(rawCapacity)
                whereConditions.push('CAST(ac.prop_engine_capacity AS REAL) > 0 AND CAST(ac.prop_engine_capacity AS REAL) <= ?');
                params.push(capacity)
            }
        }

        if (filter.brand) {
            whereConditions.push('UPPER(ac.prop_brand) = UPPER(?)');
            params.push(filter.brand)
        }

        // кластер модели («Rio» + «Rio X-Line» + «RioX») с посадочной страницы
        if (filter.models) {
            const models = (Array.isArray(filter.models) ? filter.models : String(filter.models).split(','))
                .map(model => String(model).trim())
                .filter(Boolean)
            if (models.length) {
                // UPPER считаем в SQLite: встроенный UPPER меняет регистр только у латиницы,
                // а JS toUpperCase поднимает и кириллицу — сравнение «ГАЗЕЛЬ NEXT» с «ГАЗель Next» не совпадало
                whereConditions.push(`UPPER(ac.prop_model) IN (${models.map(() => 'UPPER(?)').join(',')})`);
                params.push(...models)
            }
        }

        if (filter.modelId) {
            whereConditions.push('ac.section = ?');
            params.push(filter.modelId)
        }

        // модель по названию: у авто из фидов новых раздел каталога не заполнен
        if (filter.model) {
            whereConditions.push('UPPER(ac.prop_model) = UPPER(?)');
            params.push(filter.model)
        }

        if (filter.color) {
            whereConditions.push('UPPER(ac.prop_color) = UPPER(?)');
            params.push(filter.color)
        }

        // одинаковые новые авто в одном городе и по одной цене оставляем одной карточкой
        whereConditions.push(newCarPrimaryFilterSql('ac'))

        return {whereConditions, params}
    }

    // только счётчик: без выборки карточек, картинок и JSON — для «N предложений» на главной
    async getListCount(filter = {}) {
        const key = resultKey('count', filter)
        return getOrLoadResult(key, async () => {
            const db = global.db;
            try {
                const {whereConditions, params} = this.buildWhere(filter)

                // language=SQLite
                let countQuery = 'SELECT COUNT(*) as totalCount FROM a_car ac';
                if (whereConditions.length > 0) {
                    countQuery += ' WHERE ' + whereConditions.join(' AND ');
                }

                const countResult = await db.get(countQuery, params);
                return {totalCount: Number(countResult.totalCount) || 0};
            } catch (error) {
                console.error('Error retrieving car list count:', error.message);
                throw error;
            }
        })
    }

    // диапазон цен и число предложений по тем же фильтрам, что у getList:
    // нужно для AggregateOffer в разметке листинга
    async getListStats(filter = {}) {
        const key = resultKey('stats', filter)
        return getOrLoadResult(key, async () => {
            const db = global.db;
            try {
                const {whereConditions, params} = this.buildWhere(filter)

                // language=SQLite
                let query = `SELECT COUNT(*) as totalCount,
                                    SUM(CASE WHEN COALESCE(ac.old, 1) = 0 THEN 1 ELSE 0 END) as newCount,
                                    SUM(CASE WHEN COALESCE(ac.old, 1) = 0 THEN 0 ELSE 1 END) as usedCount,
                                    MIN(CASE WHEN ac.price > 0 THEN ac.price END) as lowPrice,
                                    MAX(CASE WHEN ac.price > 0 THEN ac.price END) as highPrice,
                                    MIN(CASE WHEN ac.prop_year > 0 THEN ac.prop_year END) as yearFrom,
                                    MAX(CASE WHEN ac.prop_year > 0 THEN ac.prop_year END) as yearTo
                             FROM a_car ac`;
                if (whereConditions.length > 0) {
                    query += ' WHERE ' + whereConditions.join(' AND ');
                }

                const row = await db.get(query, params);
                return {
                    totalCount: Number(row.totalCount) || 0,
                    newCount: Number(row.newCount) || 0,
                    usedCount: Number(row.usedCount) || 0,
                    lowPrice: Number(row.lowPrice) || 0,
                    highPrice: Number(row.highPrice) || 0,
                    yearFrom: Number(row.yearFrom) || 0,
                    yearTo: Number(row.yearTo) || 0,
                };
            } catch (error) {
                console.error('Error retrieving car list stats:', error.message);
                throw error;
            }
        })
    }

    async getList(filter) {
        const limit = filter.limit || 10; // Default limit
        const offset = filter.offset || 0; // Default offset
        const key = resultKey('list', {...filter, limit, offset})
        return getOrLoadResult(key, async () => {
            const db = global.db;
            try {
            //  language=SQLite
            let baseQuery = `
                SELECT ac.id,
                       COALESCE(NULLIF(UPPER(TRIM(ac.prop_VIN)), ''), ac.prop_guarantee) as linkId,
                       ac.prop_brand             as brand,
                       ac.prop_model             as model,
                       ac.prop_year              as yearReleased,
                       ac.price,
                       ac.prop_milleage          as milleage,
                       ac.prop_color             as color,
                       ac.prop_engine_capacity   as engineCapacity,
                       ac.prop_engine_type       as engineType,
                       ac.prop_power             as enginePower,
                       ac.prop_transmission_type as gearboxType,
                       ac.prop_drive             as driveType,
                       ac.prop_body_type         as bodyType,
                       ac.prop_address           as fullAddress,
                       ac.prop_city              as city,
                       ac.prop_steering_wheel    as wheelType,
                       COALESCE(ac.old, 1)       as old,
                       ac.prop_VIN               as vin,
                       ac.images

                FROM a_car ac
            `;

            const {whereConditions, params} = this.buildWhere(filter)

            let query = baseQuery;

            if (whereConditions.length > 0) {
                query += ' WHERE ' + whereConditions.join(' AND ');
            }

            // параметры только для WHERE — нужны COUNT-запросу без ORDER BY и пагинации
            const whereParams = params.slice()

            // легковые выше, фургоны/автобусы/грузовые — в конце списка, но не скрываем их
            const nonPassengerOrder = `CASE WHEN COALESCE(ac.prop_body_type, '') IN (${NON_PASSENGER_BODY_TYPES.map(() => '?').join(', ')}) THEN 1 ELSE 0 END`

            // Add price sorting if priceOrder parameter is present
            if (filter.priceOrder !== undefined && filter.priceOrder !== '') {
                // Convert priceOrder to boolean if it's a string
                const isDescending = (filter.priceOrder === 'true' || 
                                     filter.priceOrder === true || 
                                     filter.priceOrder === 'desc' || 
                                     filter.priceOrder === 'DESC') ? true : false;
                
                if (isDescending) {
                    query += ` ORDER BY ${nonPassengerOrder}, ac.price DESC`; // Sort from expensive to cheap
                } else {
                    query += ` ORDER BY ${nonPassengerOrder}, ac.price ASC`; // Sort from cheap to expensive
                }
            } else {
                // без явной сортировки сохраняем стабильный порядок выдачи
                query += ` ORDER BY ${nonPassengerOrder}, ac.id`;
            }
            params.push(...NON_PASSENGER_BODY_TYPES)

            // Add pagination
            query += ' LIMIT ? OFFSET ?';
            params.push(limit, offset);

            // Execute the query with the parameters
            const items = await db.all(query, params);

            items.map(el => {
                try {
                    if (el.engineCapacity) el.engineCapacity = parseFloat(el.engineCapacity / 1000)
                    if (el.gearboxType) {
                        if (el.gearboxType === 'Механическая') el.gearboxType = 'MT'
                        if (el.gearboxType === 'Автоматическая') el.gearboxType = 'АT'
                        if (el.gearboxType === 'Робот') el.gearboxType = 'AMT'
                        if (el.gearboxType === 'Вариатор') el.gearboxType = 'CVT'
                    }
                    el.images = el.images ? el.images.split(',').map(url => url.trim()) : [];
                    el.images.length = 5
                    el.images = el.images.map(item => '/pub_auto/' + item.split('/').pop().split('.')[0] + '_small.webp')
                } catch (error) {
                    console.error('Error parsing images for car ID ' + el.id + ':', error.message);
                    el.images = [];
                }
            });

            // Build count query with the same filters
            // language=SQLite
            let countQuery = 'SELECT COUNT(*) as totalCount FROM a_car ac';
            let countParams = [];

            if (whereConditions.length > 0) {
                countQuery += ' WHERE ' + whereConditions.join(' AND ');
                // только фильтры: без параметров ORDER BY и пагинации
                countParams = whereParams;
            }

            const countResult = await db.get(countQuery, countParams);
            const totalCount = countResult.totalCount;

            const result = {
                items,
                totalCount
            };
            return result;
            } catch (error) {
                console.error('Error retrieving car list with pagination:', error.message);
                throw error;
            }
        })
    }

    async getSpecials(city) {
        const key = resultKey('specials', {city})
        return getOrLoadResult(key, async () => {
            const db = global.db
            try {
            const bodyPlaceholders = NON_PASSENGER_BODY_TYPES.map(() => '?').join(', ')
            // нелегковые не исключаем, а ставим после легковых: они попадут в выдачу,
            // только если легковых предложений не хватило
            const nonPassengerOrder = `ORDER BY CASE WHEN COALESCE(ac.prop_body_type, '') IN (${bodyPlaceholders}) THEN 1 ELSE 0 END, ac.id`
            const selectFields = `
                    SELECT ac.id,
                           COALESCE(NULLIF(UPPER(TRIM(ac.prop_VIN)), ''), ac.prop_guarantee) as linkId,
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
                           ac.prop_VIN               as vin,
                           ac.images
                    FROM a_car ac
                    WHERE ac.price > 400000
                      AND ac.price < 800000
                      AND ac.images IS NOT NULL
                      AND TRIM(REPLACE(ac.images, ',', '')) <> ''
                      AND ${newCarPrimaryFilterSql('ac')}`
            const uniqueBrands = new Set();
            const uniqueResults = [];

            const collect = (results) => {
                for (const el of results) {
                    const brandKey = `${el.brand}`;
                    try {
                        if (!uniqueBrands.has(brandKey)) {
                            uniqueBrands.add(brandKey);
                            uniqueResults.push(el);

                            if (el.engineCapacity) el.engineCapacity = parseFloat(el.engineCapacity)
                            if (el.gearboxType) {
                                if (el.gearboxType === 'Механическая') el.gearboxType = 'MT'
                                if (el.gearboxType === 'Автоматическая') el.gearboxType = 'АT'
                                if (el.gearboxType === 'Робот') el.gearboxType = 'AMT'
                                if (el.gearboxType === 'Вариатор') el.gearboxType = 'CVT'
                            }
                            el.images = el.images ? el.images.split(',').map(url => url.trim()).filter(Boolean) : [];
                            el.images = el.images.slice(0, 5).map(item => '/pub_auto/' + item.split('/').pop().split('.')[0] + '_small.webp')
                        }
                    } catch (error) {
                        console.error('Error parsing images for car ID ' + el.id + ':', error.message);
                        el.images = [];
                    }
                }
            }

            if (city) {
                //  language=SQLite
                collect(await db.all(
                    selectFields + ' AND UPPER(ac.prop_city) = UPPER(?) ' + nonPassengerOrder + ' LIMIT 15',
                    [city, ...NON_PASSENGER_BODY_TYPES]
                ))
            } else {
                //  language=SQLite
                collect(await db.all(selectFields + ' ' + nonPassengerOrder + ' LIMIT 15', [...NON_PASSENGER_BODY_TYPES]))
            }

            // в выбранном городе меньше 5 машин — добираем предложения из других городов
            if (uniqueResults.length < 5) {
                let query = selectFields
                const params = []
                if (city) {
                    query += ' AND UPPER(ac.prop_city) != UPPER(?)'
                    params.push(city)
                }
                if (uniqueResults.length) {
                    query += ` AND UPPER(ac.prop_brand) NOT IN (${uniqueResults.map(() => 'UPPER(?)').join(',')})`
                    params.push(...uniqueResults.map(el => el.brand))
                }
                //  language=SQLite
                collect(await db.all(query + ' ' + nonPassengerOrder + ' LIMIT 30', [...params, ...NON_PASSENGER_BODY_TYPES]))
            }

            const result = uniqueResults.slice(0, 5);
            return result;
            } catch (error) {
                console.error('Error retrieving special cars from a_car table:', error.message);
                throw error;
            }
        })
    }

    getResultCacheStats() {
        const totals = {hits: 0, misses: 0, evictions: 0, entries: 0}
        const byMethod = {}
        for (const [prefix, cache] of resultCaches) {
            const stats = resultCacheStats.get(prefix) || {hits: 0, misses: 0, evictions: 0}
            const snapshot = {
                hits: stats.hits,
                misses: stats.misses,
                evictions: stats.evictions,
                entries: cache.size,
            }
            byMethod[prefix] = snapshot
            totals.hits += snapshot.hits
            totals.misses += snapshot.misses
            totals.evictions += snapshot.evictions
            totals.entries += snapshot.entries
        }
        return {...totals, byMethod}
    }

    resetResultCache() {
        cacheGeneration++
        for (const cache of resultCaches.values()) cache.clear()
        resultCacheStats.clear()
        pendingResults.clear()
    }
}

export default new GetListService();
