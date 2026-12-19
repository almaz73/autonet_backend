// генерируем страницы для страниц промоакций

import NodeCache from "node-cache";
import * as promoDAO from "./promoDAO.js";
import {refreshManifest} from '../../constants.js';
import {compressVariants, sendCacheable, weakEtag} from '../../shared/httpCache.js'

const PROMO_PAGE_CACHE_TTL = 5 * 60 * 60 * 1000
const PROMO_PAGE_CACHE_LIMIT = 200
const PROMO_PAGE_CACHE_CONTROL = 'public, max-age=0, must-revalidate'
const promoPageCache = new Map()
const promoCacheListeners = new Set()

export function onPromoCacheClear(listener) {
    promoCacheListeners.add(listener)
    return () => promoCacheListeners.delete(listener)
}

function getPromoPageEntry(key) {
    const entry = promoPageCache.get(key)
    if (!entry) return null
    if (Date.now() - entry.at > PROMO_PAGE_CACHE_TTL) {
        promoPageCache.delete(key)
        return null
    }
    promoPageCache.delete(key)
    promoPageCache.set(key, entry)
    return entry
}

function setPromoPageEntry(key, html) {
    promoPageCache.delete(key)
    const entry = {at: Date.now(), html, etag: weakEtag(html), compressed: null}
    promoPageCache.set(key, entry)
    while (promoPageCache.size > PROMO_PAGE_CACHE_LIMIT) {
        promoPageCache.delete(promoPageCache.keys().next().value)
    }
    compressVariants(html).then(({gzip, br}) => {
        if (promoPageCache.get(key) === entry && (gzip || br)) entry.compressed = {gzip, br}
    }).catch(() => {})
    return entry
}

function sendPromoPage(req, res, entry) {
    if (entry.compressed) {
        return sendCacheable(req, res, {
            identity: entry.html,
            variants: entry.compressed,
            etag: entry.etag,
            contentType: 'text/html; charset=utf-8',
            cacheControl: PROMO_PAGE_CACHE_CONTROL,
        })
    }
    res.vary('Accept-Encoding')
    res.setHeader('ETag', entry.etag)
    res.setHeader('Cache-Control', PROMO_PAGE_CACHE_CONTROL)
    res.type('html').send(entry.html)
}

export function clearPromoPageCache() {
    promoPageCache.clear()
}

export async function getMainBanners(req, res) {
    try {
        const cachedData = myPromoCache.get('/getMainBanners')
        if (cachedData) return res.json(cachedData); // Отправка из кэша
        const promoItems = await promoDAO.getMainPromoBanners();
        myPromoCache.set('/getMainBanners', promoItems);
        res.json(promoItems);
    } catch (error) {
        console.error('Error getting promo banners:', error);
        res.status(500).json({error: 'Failed to get promo banners'});
    }
}

export async function getActiveBanners(req, res) {
    try {
        const cachedData = myPromoCache.get('/getActiveBanners')
        if (cachedData) return res.json(cachedData); // Отправка из кэша
        const promoItems = await promoDAO.getActivePromoBanners();
        myPromoCache.set('/getActiveBanners', promoItems);
        res.json(promoItems);
    } catch (error) {
        console.error('Error getting promo banners:', error);
        res.status(500).json({error: 'Failed to get promo banners'});
    }
}


const myPromoCache = new NodeCache({stdTTL: 1000000}) // 1000000 секунд

export function clearPromoCache() {
    // myCache.del("myKey"); // Удалить конкретный элемент
    myPromoCache.flushAll(); // Очистить весь кэш (радикальный метод)
    promoPageCache.clear()
    for (const listener of promoCacheListeners) {
        try {
            listener()
        } catch (error) {
            console.error('Error clearing promo page cache:', error)
        }
    }
}

export async function generationPagesForPromo(res, url, req = {}) {
    const cacheKey = String(url || '')
    const cachedEntry = getPromoPageEntry(cacheKey)
    if (cachedEntry) return sendPromoPage(req, res, cachedEntry)

    const manifest = refreshManifest() // ссылки на ассеты меняются после каждого билда
    let code = url.split('/')[2]
    let isEditor = url.split('/')[3]

    promoDAO.getPromoByCode(code, isEditor, (err, promoItem) => {
        if (err) console.error('Error getting promo item by ID', err);

        let css1, css2, js3
        for (let manifestKey in manifest) {
            const file = manifest[manifestKey] && manifest[manifestKey].file
            if (!file) continue

            const promoAsset = manifestKey.includes('_promo-') || manifestKey.startsWith('promo/')
            if (manifestKey.includes('_style-') && file.endsWith('.css')) css1 = file.replace(/^assets\//, '')
            if (promoAsset && file.endsWith('.css')) css2 = file
            if (promoAsset && file.endsWith('.js')) js3 = file.replace(/^assets\//, '')
        }

        const pageEntry = manifest['work-in-autosite/index.html']
        const jsFiles = (pageEntry && pageEntry.imports ? pageEntry.imports : [])
            .map((file) => String(file).replace(/^\/+/, ''))

        const data = {
            jsFiles, js3, css1, css2,
            code: code
        };

        const view = promoItem ? 'promo' : 'no_promo'
        if (promoItem) {
            data.title = promoItem.title || promoItem.name
            data.photo278 = promoItem.photo278
            data.photo1200 = promoItem.photo1200
            data.description = promoItem.description
            data.content = promoItem.content
        } else {
            data.title = 'Данная акция неактивна'
        }

        res.render(view, data, (renderError, html) => { // шаблон из бекендной папки VIEWS
            if (renderError) {
                console.error('Error rendering promo page:', renderError)
                if (!res.headersSent) res.status(500).send('Internal Server Error')
                return
            }
            const entry = setPromoPageEntry(cacheKey, html)
            sendPromoPage(req, res, entry)
        })
    });

}

