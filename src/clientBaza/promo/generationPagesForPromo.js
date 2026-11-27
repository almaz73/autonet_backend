// генерируем страницы для страниц промоакций

import NodeCache from "node-cache";
import * as promoDAO from "./promoDAO.js";
import {refreshManifest} from '../../constants.js';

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
}

export async function generationPagesForPromo(res, url) {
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

        const data = {
            js1: manifest['work-in-autosite/index.html'].imports && manifest['work-in-autosite/index.html'].imports[0].slice(1),
            js2: manifest['work-in-autosite/index.html'].imports && manifest['work-in-autosite/index.html'].imports[1].slice(1),
            js3, css1, css2,
            code: code
        };

        if (promoItem) {
            data.title = promoItem.title || promoItem.name
            data.photo278 = promoItem.photo278
            data.photo1200 = promoItem.photo1200
            data.description = promoItem.description
            data.content = promoItem.content
            res.render('promo', data);  // шаблон из бакендной папки VIEWS
        } else {
            data.title = 'Данная акция неактивна'
            res.render('no_promo', data); // шаблон из бакендной папки VIEWS
        }
    });

}

