import Router from 'express'
import A_car from '../API/A_car.js'

const router = new Router()

const link = 'https://live.autonet.pro/api/'
// const link = 'http://r1.dev.autonet.pro/api/'


// города берём из a_car.prop_city; справочник сбрасывается событием публикации БД
// вместе с остальными кэшами, а суточный TTL остаётся запасным вариантом
const CITIES_CACHE_TTL = 24 * 60 * 60 * 1000
let citiesCache = {at: 0, items: null}
let citiesPending = null
let citiesGeneration = 0
const citiesCacheStats = {hits: 0, misses: 0, evictions: 0}

export function getCitiesCacheStats() {
    return {...citiesCacheStats, entries: citiesCache.items ? 1 : 0}
}

export function resetCitiesCache() {
    citiesGeneration++
    citiesCache = {at: 0, items: null}
    citiesPending = null
    citiesCacheStats.hits = 0
    citiesCacheStats.misses = 0
    citiesCacheStats.evictions = 0
}

async function getCitiesFromDb() {
    if (citiesCache.items && Date.now() - citiesCache.at < CITIES_CACHE_TTL) {
        citiesCacheStats.hits++
        return citiesCache.items
    }
    citiesCacheStats.misses++

    if (!citiesPending) {
        const generation = citiesGeneration
        const pending = A_car.getCitiesFromACar()
            .then((rows) => {
                const cities = [...new Set(rows.map((city) => String(city).trim()).filter(Boolean))]
                    .sort((a, b) => a.localeCompare(b, 'ru'))
                // пустой справочник не кешируем: БД могла обновляться
                if (!cities.length) return cities

                // «Россия» — вариант «все города», всегда первым пунктом
                const items = cities.includes('Россия') ? cities : ['Россия', ...cities]
                // запрос мог стартовать до публикации БД — не затираем сброшенный кэш старыми данными
                if (generation === citiesGeneration) citiesCache = {at: Date.now(), items}
                return items
            })
            .finally(() => {
                if (citiesPending === pending) citiesPending = null
            })
        citiesPending = pending
    }

    return citiesPending
}


router.post('/Appeals/PostExternalAppeal', async (req, res) => {
    try {
        const targetUrl = link + `Appeals/PostExternalAppeal`; // Адрес стороннего сервера
        const response = await fetch(targetUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json;charset=utf-8'
            },
            body: JSON.stringify(req.body)
        });

        res.json(response.ok);
    } catch (e) {
        console.error('error auto/PostExternalAppeal= ', e)
    }
})

router.get('/auto/getCities', async (req, res) => {
    try {
        const items = await getCitiesFromDb()
        res.vary('Accept-Encoding')
        res.setHeader('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400')
        res.json({count: items.length, items})
    } catch (e) {
        console.error('error auto/getCities = ', e)
        res.status(500).json({error: 'cities unavailable'})
    }
})


router.get('/auto/getBrands', async (req, res) => {
    try {
        const targetUrl = link + 'auto/getBrands'; // Адрес стороннего сервера
        const response = await fetch(targetUrl);
        const data = await response.json(); // Парсим JSON из ответа
        res.json(data);
    } catch (e) {
        console.error('error auto/getBrands= ', e)
    }
})

router.get('/auto/getModels', async (req, res) => {
    try {
        const targetUrl =link + `auto/getModels?brandId=${req.query.brandId}`; // Адрес стороннего сервера
        const response = await fetch(targetUrl);
        const data = await response.json(); // Парсим JSON из ответа
        res.json(data);
    } catch (e) {
        console.error('error auto/getModels= ', e)
    }
})

router.get('/auto/getGenerations', async (req, res) => {
    try {
        const targetUrl =link + `auto/getGenerations?modelId=${req.query.modelId}`; // Адрес стороннего сервера
        const response = await fetch(targetUrl);
        const data = await response.json(); // Парсим JSON из ответа
        res.json(data);
    } catch (e) {
        console.error('error auto/getGenerations= ', e)
    }
})

router.get('/auto/getModifications', async (req, res) => {
    try {
        const targetUrl =link + `auto/getModifications?generationId=${req.query.generationId}`; // Адрес стороннего сервера
        const response = await fetch(targetUrl);
        const data = await response.json(); // Парсим JSON из ответа
        res.json(data);
    } catch (e) {
        console.error('error auto/getModifications= ', e)
    }
})

router.get('/auto/getComplectations', async (req, res) => {
    try {
        const targetUrl =link + `auto/getComplectations?modificationId=${req.query.modificationId}`; // Адрес стороннего сервера
        const response = await fetch(targetUrl);
        const data = await response.json(); // Парсим JSON из ответа
        res.json(data);
    } catch (e) {
        console.error('error auto/getComplectations= ', e)
    }
})


export default router;