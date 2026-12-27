import './src/loadEnv.js' // первым: .env должен быть загружен до моделей и настроек админки
import express from 'express'
import helmet from 'helmet'
import sqlite3 from 'sqlite3';
import {open} from 'sqlite';
import router from "./src/routers/router.js"; // Updated path to reflect router.js being inside src
import {fileURLToPath} from 'url';
import path from "path";
import fs from "node:fs";
import zlib from "node:zlib";
import router_ssr, {warmPublicPagesCache, pageAssets} from "./src/routers/router_ssr.js";
import router_buyout from "./src/routers/router_buyout.js";
import router_parsing from "./src/parsing/router_parsing.js";
import router_geo from "./src/routers/router_geo.js";
import router_bigben from "./src/routers/router_bigben.js";
import {statisticsReady} from "./src/clientBaza/history/statisticsDb.js";
import {ensureDescriptionColumn, ensureOldColumn} from "./src/new_build/services/_ensureOldColumn.js";
import {sanitizeStoredNewCarDescriptions} from "./src/shared/carDescription.js";
import router_feed from "./src/routers/router_feed.js";
import router_subscription from "./src/routers/router_subscription.js";
import {generationPagesForPromo} from "./src/clientBaza/promo/generationPagesForPromo.js";
import Controllers from "./src/xml_import/Controllers.js";
import {routerAdminJs, adminJs, adminLoginRateLimit} from './src/admin/in_admin.options.js'
import {refreshManifest} from './src/constants.js'
import {sendGone} from './src/shared/gonePage.js'

const app = express()
const isProduction = process.env.NODE_ENV === 'production'
// временный хостинг без HTTPS: ALLOW_HTTP=1 отключает принудительный https
// (CSP upgrade-insecure-requests и HSTS), пока домен с сертификатом не подключён
const useHttps = isProduction && !/^(1|true)$/i.test(process.env.ALLOW_HTTP || '')

// Роутеры проекта созданы через new Router() (это отдельные Express-приложения),
// поэтому X-Powered-By отключаем у каждого из них, а не только у основного app
for (const subApp of [router, router_ssr, router_buyout, router_parsing, router_geo, router_bigben, router_feed, router_subscription, routerAdminJs]) {
    subApp?.disable?.('x-powered-by')
}

// не раскрываем Express в заголовках и включаем security-заголовки для всех ответов
app.disable('x-powered-by')
app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: false,
        directives: {
            'default-src': ["'self'"],
            'base-uri': ["'self'"],
            'object-src': ["'none'"],
            'frame-ancestors': ["'self'"],
            'form-action': ["'self'"],
            // инлайн-скрипты/стили используются в EJS-шаблонах и в интерфейсе AdminJS
            'script-src': [
                "'self'",
                "'unsafe-inline'",
                'https://mc.yandex.ru', // Яндекс.Метрика
                'https://qoopler.ru', // счётчик Pixel
                'https://zcdn.ru', // чат поддержки
                'https://static.site-chat.me',
                'https://widget.me-talk.ru',
                'https://static.me-talk.ru',
            ],
            'script-src-attr': ["'unsafe-inline'"], // onclick и т.п. в старых шаблонах
            'style-src': ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], // шрифты интерфейса AdminJS
            'img-src': ["'self'", 'data:', 'blob:', 'https:', 'http:'], // фото авто и дилеров лежат на внешних CDN
            'font-src': ["'self'", 'data:', 'https://fonts.gstatic.com'],
            'connect-src': [
                "'self'",
                'https://*.yandex.ru',
                'https://mc.yandex.ru',
                'https://qoopler.ru', // счётчик Pixel
                'https://zcdn.ru',
                'https://static.site-chat.me',
                'https://widget.me-talk.ru',
                'https://static.me-talk.ru',
                'https://dev.apibcknd.com',
                'wss://widget.me-talk.ru',
                'wss://dev.apibcknd.com',
            ],
            'frame-src': ["'self'", 'https://makemap.2gis.ru', 'https://*.2gis.ru', 'https://mc.yandex.ru', 'https://widget.me-talk.ru', 'https://static.me-talk.ru'], // карта дилеров, Вебвизор Метрики и окно чата
            'media-src': ["'self'", 'https:', 'blob:'],
            'worker-src': ["'self'", 'blob:'],
            'manifest-src': ["'self'"],
            // принудительный https: на временном хостинге без сертификата ломает css/js
            ...(useHttps ? {'upgrade-insecure-requests': []} : {}),
        },
    },
    // внешние картинки и карта 2ГИС не отдают CORP, при require-corp они бы перестали грузиться
    crossOriginEmbedderPolicy: false,
    referrerPolicy: {policy: 'strict-origin-when-cross-origin'},
    // HSTS включаем только на сервере с HTTPS
    hsts: useHttps ? {maxAge: 15552000, includeSubDomains: false, preload: false} : false,

}))

// за nginx/Apache/Passenger: нужно для secure-cookie админки и корректного IP в лимитере входа.
// TRUST_PROXY можно задать явно (число хопов или значение для express), по умолчанию 1 в production
const trustProxy = process.env.TRUST_PROXY
if (trustProxy) {
    app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy)
} else if (isProduction) {
    app.set('trust proxy', 1)
}

// www — зеркало основного домена: постоянный 301 на канонический хост,
// путь и query сохраняем. req.hostname учитывает X-Forwarded-Host при trust proxy
const CANONICAL_HOST = 'xn--80aej9aped4f.xn--p1ai'
const WWW_HOSTS = new Set([`www.${CANONICAL_HOST}`])
app.use((req, res, next) => {
    const host = String(req.hostname || '').toLowerCase().replace(/\.$/, '')
    if (!WWW_HOSTS.has(host)) return next()
    res.redirect(301, `https://${CANONICAL_HOST}${req.originalUrl}`)
})

// gzip для HTML и JSON: страницы каталога весят 80–120 КБ, сжатие отдаёт ~20 КБ
const COMPRESSIBLE_TYPE = /^(?:text\/|application\/(?:json|javascript|xml|manifest\+json)|image\/svg\+xml)/i
app.use((req, res, next) => {
    if (req.method === 'HEAD' || !/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) return next()
    res.vary('Accept-Encoding')
    const originalSend = res.send
    res.send = function (body) {
        if (body == null || this.getHeader('Content-Encoding')) return originalSend.call(this, body)
        let type = this.getHeader('Content-Type')
        if (!type && typeof body === 'string') {
            type = 'text/html; charset=utf-8'
            this.setHeader('Content-Type', type)
        }
        if (!type || !COMPRESSIBLE_TYPE.test(String(type))) return originalSend.call(this, body)
        let buffer
        if (typeof body === 'string') buffer = Buffer.from(body)
        else if (Buffer.isBuffer(body)) buffer = body
        else return originalSend.call(this, body)
        if (buffer.length < 1024) return originalSend.call(this, body)
        zlib.gzip(buffer, (error, compressed) => {
            if (error) return originalSend.call(this, body)
            this.setHeader('Content-Encoding', 'gzip')
            this.removeHeader('Content-Length')
            originalSend.call(this, compressed)
        })
        return this
    }
    next()
})

const adminRootPath = adminJs.options.rootPath
app.use(adminRootPath, adminLoginRateLimit) // ограничение попыток входа
app.use(adminRootPath, routerAdminJs); //Подключение админки

// после билда фронта меняются хеши ассетов — держим ссылки в SSR-страницах актуальными
app.use((req, res, next) => {
    refreshManifest()
    next()
})

const PORT = process.env.PORT || 3000; // Passenger передаёт порт через PORT
// по умолчанию слушаем только localhost: снаружи сайт должен быть доступен через nginx/Apache с HTTPS.
// HOST=0.0.0.0 — только если нужен прямой доступ к Node извне, без reverse proxy
const HOST = process.env.HOST || '127.0.0.1'
const DB_PATH = './database.sqlite'; // Local SQLite file

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontendPath = path.join(__dirname, '..', 'front');


app.set('view engine', 'ejs');// Установка EJS как движка шаблонов
app.use(express.json({ limit: '30mb' }))

// канонический адрес акции — без слеша на конце (см. views/promo.ejs, createSitemap.js)
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const match = req.path.match(/^\/promo\/([^/]+)\/(?:index\.html)?$/)
    if (!match) return next()
    const query = req.originalUrl.slice(req.path.length)
    res.redirect(301, `/promo/${match[1]}${query}`)
})

// /services/index.html и подобные дубли: 301 на канонический адрес директории со слешем
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (!req.path.endsWith('/index.html')) return next()
    const dirPath = req.path.slice(0, -'index.html'.length)
    const query = req.originalUrl.slice(req.path.length)
    res.redirect(301, dirPath + query)
})

// старые сборки оставили в индексе адреса с кириллическими буквами внутри латинского слага
// (/services/shinnyy-сentr/ — «с» кириллическая): 301 на канонический латинский адрес
const PATH_ALIASES = new Map([
    ['/services/shinnyy-сentr', '/services/shinnyy-centr/'],
])
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    let pathname
    try {
        pathname = decodeURIComponent(req.path).toLowerCase()
    } catch {
        return next() // битая процентная кодировка — пусть решает 404
    }
    const target = PATH_ALIASES.get(pathname.replace(/\/+$/, ''))
    if (!target) return next()
    const query = req.originalUrl.slice(req.path.length)
    res.redirect(301, target + query)
})

// страница новых автомобилей переехала в каталог: старые адреса /new-cars/ и /newCars/ — 301 на /cars/new
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    if (!/^\/new-?cars\/?$/i.test(req.path)) return next()
    const query = req.originalUrl.slice(req.path.length)
    res.redirect(301, `/cars/new${query}`)
})

// старые рекламные ссылки на витрину и постраничная навигация прошлого сайта:
// такие адреса мусорные — 410, чтобы уходили из индекса; остальные параметры (в т.ч. фильтр) не трогаем
const CARS_LEGACY_QUERY_PARAMS = [
    'pm_source', 'pm_block', 'pm_position', 'external-test-ids', 'a', 'update',
]
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    // адреса старого сайта на PHP — 410
    if (req.path.toLowerCase().includes('.php')) return sendGone(res, pageAssets())
    if (!req.path.startsWith('/cars')) return next()
    const keys = Object.keys(req.query)
    // yclid Яндекс.Директ подставляет в ссылку объявления при клике: 410 сломал бы живую рекламу,
    // поэтому такой переход сохраняем — 301 на каталог без метки
    if (keys.includes('yclid')) return res.redirect(301, '/cars')
    if (keys.some(key => CARS_LEGACY_QUERY_PARAMS.includes(key) || /^PAGEN_\d+$/i.test(key))) return sendGone(res, pageAssets())
    return next()
})

// robots.txt отдаём из бэкенда, чтобы файл не зависел от сборки фронтенда
app.get('/robots.txt', (req, res) => {
    res.sendFile(path.join(__dirname, 'robots.txt'))
})

// BigBen: внутренняя витрина распарсенных объявлений, сборка лежит в front/bigben.
// раздел закрыт от индексации и от поисковых/краулинговых ботов
const BOT_USER_AGENT = /bot\b|crawler|spider|slurp|scraper|archiver|yandex|baidu|bingpreview|ahrefs|semrush|mj12|dotbot|petalbot|applebot|gptbot|chatgpt|oai-searchbot|claude|anthropic|perplexity|bytespider|amazonbot|meta-externalagent/i
app.use('/bigben', (req, res, next) => {
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive')
    if (BOT_USER_AGENT.test(req.get('user-agent') || '')) {
        return res.status(403).type('text/plain').send('Forbidden')
    }
    next()
})
app.get('/bigben', (req, res) => {
    res.sendFile(path.join(frontendPath, 'bigben', 'index.html'))
})
app.use('/bigben/api', router_bigben)

// товарный фид для Яндекс.Маркета/Директа: динамический YML по всем автомобилям каталога
app.use('/', router_feed)
// отписка от подписок по ссылке из письма (/subscription/unsubscribe)
app.use('/', router_subscription)
app.use('/', router_ssr)
// статика: у хешированных ассетов можно держать годовое кэширование, у картинок/шрифтов — месяц
const STATIC_CACHE_CONTROL = new Map([
    ['assets', 'public, max-age=31536000, immutable'],
    ['st', 'public, max-age=2592000, stale-while-revalidate=86400'],
    ['pub_auto', 'public, max-age=2592000, stale-while-revalidate=86400'],
    ['pub_promo', 'public, max-age=604800, stale-while-revalidate=86400'],
])
const staticCacheHeaders = (res, filePath) => {
    const rel = path.relative(frontendPath, filePath)
    if (!rel || rel.startsWith('..')) return
    const cacheControl = STATIC_CACHE_CONTROL.get(rel.split(path.sep)[0])
    if (cacheControl) res.setHeader('Cache-Control', cacheControl)
}
app.use(express.static(frontendPath, {setHeaders: staticCacheHeaders})); // 2. Раздаем статику
app.use('/admin-assets', express.static(path.join(__dirname, 'src', 'admin', 'assets')));
app.use(express.urlencoded({limit: '30mb',extended: true}));

// CORS: заголовки отдаём только своим Origin, а не любому присланному.
// Свой сайт по умолчанию; другие доверенные домены можно перечислить в CORS_ORIGINS через запятую
const corsOrigins = new Set([
    'https://xn--80aej9aped4f.xn--p1ai', // автосеть.рф
    'https://www.xn--80aej9aped4f.xn--p1ai',
    ...(isProduction ? [] : ['http://localhost:3000', 'http://127.0.0.1:3000']), // локальная разработка
])
for (const value of (process.env.CORS_ORIGINS || '').split(',')) {
    if (!value.trim()) continue
    try {
        corsOrigins.add(new URL(value.trim()).origin) // приводит к punycode и отбрасывает путь
    } catch {
        console.warn('CORS_ORIGINS: пропущен некорректный Origin:', value.trim())
    }
}

app.use('/api', (req, res, next) => {
    res.vary('Origin') // ответ зависит от Origin, это важно для кэшей и прокси

    const origin = req.get('origin')
    if (!origin) return next() // same-origin запросы CORS не требуют

    if (!corsOrigins.has(origin)) {
        // без CORS-заголовков браузер не отдаст ответ чужому сайту
        if (req.method === 'OPTIONS') return res.sendStatus(403)
        return next()
    }

    res.set('Access-Control-Allow-Origin', origin) // при credentials нельзя '*'
    res.set('Access-Control-Allow-Credentials', 'true')
    res.set('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization')
    res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS')
    res.set('Access-Control-Max-Age', '600')
    if (req.method === 'OPTIONS') return res.sendStatus(204)
    next()
})

// парсинг монтируем до остальных /api-роутеров: он защищён своим секретом в заголовке
app.use('/api', router_parsing) // приём объявлений от расширения-парсера
app.use('/api', router_geo) // город посетителя по IP для автовыбора города на фронте
app.use('/api', router)
app.use('/api', router_buyout); // интеграция с внутренним сайтом/ отправка на оценку

app.use(async (req, res, next) => {
    // console.log('req = ', req.url) // вот тут динамические страницы
    if (req.url.includes('/promo/') && !req.url.includes('/st/')) return generationPagesForPromo(res, req.url, req)      // отдаем промоакции
    // открываем страницу cars или бренды; ответ уже отправлен — не доходим до 404
    if (!req.url.includes('/pub_auto/') && await Controllers.redirectBrand(req.url, res)) return

    // неизвестные адреса: страница 404 с кодом 404
    return res.status(404).render('404', {confirm: '', ...pageAssets()})
});

async function startApp() {
    try {
        // Open SQLite database with WAL mode
        const db = await open({
            filename: DB_PATH,
            driver: sqlite3.Database,
            mode: sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE | sqlite3.OPEN_URI,
            uri: true
        });
        // Enable WAL mode
        await db.run('PRAGMA journal_mode=WAL');

        // Create sections and cars tables if they don't exist
        // language=SQLite
        await db.exec(`
            CREATE TABLE IF NOT EXISTS sections
            (
                id   INTEGER PRIMARY KEY AUTOINCREMENT,
                data TEXT NOT NULL
            )
        `);

        // language=SQLite
        await db.exec(`
            CREATE TABLE IF NOT EXISTS cars
            (
                id   INTEGER PRIMARY KEY AUTOINCREMENT,
                data TEXT NOT NULL
            )
        `);

        // Make db available globally or pass to controllers
        global.db = db;

        // миграция «горячей» базы: старые сборки не знают колонки old,
        // а запросы каталога уже помечают новые авто (old = 0); описание новых авто — отдельная колонка
        await ensureOldColumn(db, 'cars_table')
        await ensureOldColumn(db, 'a_car')
        await ensureDescriptionColumn(db, 'cars_table')
        await ensureDescriptionColumn(db, 'a_car')
        const cleanedDescriptions = await sanitizeStoredNewCarDescriptions(db)
        if (cleanedDescriptions) console.log(`Очищены описания новых авто: ${cleanedDescriptions}`)

        // statistics.sqlite: таблицы истории и разовый перенос из client.sqlite
        // должны завершиться до первых запросов к /api/history и админке
        await statisticsReady

        app.listen(PORT, HOST, () => {
            console.log(`SERVER STARTED ON http://${HOST}:${PORT}`)
            warmPublicPagesCache(app, {log: true}).catch((error) => console.error('[cache]', error))
        })

        // база обновляется отдельным процессом (neatCombine.js): он трогает метку,
        // а веб-сервер по ней пересобирает кэш главной и городских страниц
        const CACHE_WARM_FILE = path.join(__dirname, '.cache-warm')
        fs.watchFile(CACHE_WARM_FILE, {interval: 20000}, (current, previous) => {
            if (current.mtimeMs === previous.mtimeMs) return
            console.log('[cache] база обновлена — пересобираю страницы')
            warmPublicPagesCache(app, {log: true}).catch((error) => console.error('[cache]', error))
        })
    } catch (e) {
        console.log(e)
    }
}

startApp()
