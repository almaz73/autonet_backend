import '../loadEnv.js' // .env должен быть загружен до чтения SMTP-настроек
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {xmlUrls, xmlNewCarsUrls, FolderLINKS} from '../constants.js'
import {transporterYandex, yandexFrom} from '../post/nodemailerYandex.js'

// Раз в час собирает время обновления XML-фидов (xmlUrls и xmlNewCarsUrls из constants.js)
// и отправляет отчёт на почту. Запуск на сервере — по cron:
// 5 * * * * cd /path/to/autonet_backend && node src/new_build/checkingFileUpdateTimes.js
// Ручная проверка без письма: node src/new_build/checkingFileUpdateTimes.js --no-email

const TO = 'almaz73@gmail.com'
const SUBJECT = 'Времена обновления XML'

// состояние между запусками: последние заголовки/хеши фидов и время их изменений за сегодня.
// Храним во FRONT/LINKS, а не в src: иначе nodemon перезапустит бэкенд на каждую запись
const STATE_PATH = path.join(FolderLINKS, 'xmlUpdateTimes.json')

const HEAD_TIMEOUT = 20_000
const GET_TIMEOUT = 120_000
const CONCURRENCY = 3

const sendMail = !process.argv.includes('--no-email')

function buildFeeds() {
    const used = xmlUrls.map((url) => ({
        url,
        name: path.basename(new URL(url).pathname),
        group: 'с пробегом',
    }))

    const fresh = xmlNewCarsUrls
        .map(({address, brand, link}) => {
            const url = String(link || '').trim()
            if (!/^https?:\/\//i.test(url)) return null
            return {
                url,
                name: [brand, address].filter(Boolean).join(' / '),
                group: 'новые',
            }
        })
        .filter(Boolean)

    return [...used, ...fresh]
}

function todayKey() {
    const now = new Date()
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

function loadState() {
    let state = null
    try {
        state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
    } catch {
        // первого запуска или битого файла — просто начинаем с чистого состояния
    }
    if (!state || typeof state !== 'object' || !state.feeds) state = {date: todayKey(), feeds: {}}

    // новый день — историю обновлений начинаем заново, но отпечатки файлов оставляем,
    // чтобы первый запуск дня не пометил все XML как обновлённые
    if (state.date !== todayKey()) {
        state.date = todayKey()
        for (const rec of Object.values(state.feeds)) rec.updates = []
    }
    return state
}

function saveState(state) {
    fs.mkdirSync(FolderLINKS, {recursive: true})
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2))
}

async function readHeadInfo(url) {
    const res = await fetch(url, {method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(HEAD_TIMEOUT)})
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return {
        lastModified: res.headers.get('last-modified'),
        etag: res.headers.get('etag'),
        hash: null,
        size: Number(res.headers.get('content-length')) || null,
    }
}

async function readContentInfo(url) {
    const res = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(GET_TIMEOUT)})
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    return {
        lastModified: res.headers.get('last-modified'),
        etag: res.headers.get('etag'),
        hash: createHash('sha256').update(buffer).digest('hex'),
        size: buffer.length,
    }
}

async function readFeedInfo(url) {
    const info = await readHeadInfo(url)
    // у autoxml нет ни Last-Modified, ни ETag — изменение видно только по содержимому
    if (!info.lastModified && !info.etag) return readContentInfo(url)
    return info
}

async function checkFeed(feed, state) {
    const prev = state.feeds[feed.url] || {updates: []}
    const now = new Date().toISOString()

    let info
    try {
        info = await readFeedInfo(feed.url)
    } catch (headError) {
        // HEAD поддерживают не все серверы — пробуем обычным запросом
        try {
            info = await readContentInfo(feed.url)
        } catch (error) {
            return {feed, status: 'error', message: error?.message || String(error), rec: prev}
        }
    }

    const changed =
        (prev.lastModified && info.lastModified && prev.lastModified !== info.lastModified) ||
        (prev.etag && info.etag && prev.etag !== info.etag) ||
        (prev.hash && info.hash && prev.hash !== info.hash)
    const first = !prev.lastModified && !prev.etag && !prev.hash

    const rec = {
        lastModified: info.lastModified || null,
        etag: info.etag || null,
        hash: info.hash || null,
        size: info.size || null,
        checkedAt: now,
        updates: Array.isArray(prev.updates) ? prev.updates : [],
    }
    if (changed) rec.updates = [...rec.updates, {at: now, fileTime: info.lastModified || null}].slice(-48)

    return {feed, status: changed ? 'updated' : first ? 'first' : 'unchanged', rec}
}

async function mapLimit(items, limit, fn) {
    const results = new Array(items.length)
    let index = 0
    const workers = Array.from({length: Math.min(limit, items.length)}, async () => {
        while (index < items.length) {
            const i = index++
            results[i] = await fn(items[i])
        }
    })
    await Promise.all(workers)
    return results
}

function formatDateTime(value) {
    const date = new Date(value)
    if (!value || Number.isNaN(date.getTime())) return '—'
    return date.toLocaleString('ru-RU', {day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'})
}

function formatTime(value) {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return '—'
    return date.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit'})
}

function buildReport(results, checkedAt) {
    const updated = results.filter((item) => item.status === 'updated')
    const errors = results.filter((item) => item.status === 'error')
    const unchanged = results.filter((item) => item.status === 'unchanged' || item.status === 'first')

    const lines = []
    lines.push('Времена обновления XML')
    lines.push(`Проверка: ${formatDateTime(checkedAt)} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`)
    lines.push(`Всего XML: ${results.length}; обновились за час: ${updated.length}; ошибок: ${errors.length}`)
    lines.push('')

    if (updated.length) {
        lines.push(`=== ОБНОВЛЕНО (${updated.length}) ===`)
        for (const {feed, rec} of updated) {
            const last = rec.updates[rec.updates.length - 1]
            // у файлов с Last-Modified пишем время самого файла, у остальных — когда заметили изменение
            const times = rec.updates.map((entry) => formatTime(entry.fileTime || entry.at)).join(', ')
            const when = last.fileTime
                ? `файл от ${formatDateTime(last.fileTime)}`
                : `изменение замечено в ${formatTime(last.at)}`
            lines.push(`  ОБНОВЛЕНО  ${feed.name} [${feed.group}] — ${when}; сегодня: ${times}`)
        }
        lines.push('')
    }

    if (unchanged.length) {
        lines.push(`=== БЕЗ ИЗМЕНЕНИЙ (${unchanged.length}) ===`)
        for (const {feed, rec, status} of unchanged) {
            const basis = rec.lastModified
                ? `файл от ${formatDateTime(rec.lastModified)}`
                : 'обновлений сегодня не замечено'
            const note = status === 'first' ? ', первая проверка' : ''
            lines.push(`  ${feed.name} [${feed.group}] — ${basis}${note}`)
        }
        lines.push('')
    }

    if (errors.length) {
        lines.push(`=== ОШИБКИ (${errors.length}) ===`)
        for (const {feed, message} of errors) {
            lines.push(`  ${feed.name} [${feed.group}] — ОШИБКА: ${message}`)
        }
        lines.push('')
    }

    return lines.join('\n')
}

const checkedAt = new Date().toISOString()
const feeds = buildFeeds()
const state = loadState()

console.log(`Проверяем ${feeds.length} XML-фидов...`)
const results = await mapLimit(feeds, CONCURRENCY, (feed) => checkFeed(feed, state))

// в состоянии оставляем только актуальные фиды
state.feeds = {}
for (const result of results) state.feeds[result.feed.url] = result.rec
saveState(state)

const report = buildReport(results, checkedAt)
console.log(report)

if (sendMail) {
    await transporterYandex.sendMail({
        from: yandexFrom,
        to: TO,
        subject: SUBJECT,
        text: report,
    })
    console.log(`Отчёт отправлен на ${TO}`)
} else {
    console.log('Отправка письма пропущена (--no-email)')
}
