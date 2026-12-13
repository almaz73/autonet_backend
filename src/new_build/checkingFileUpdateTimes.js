import '../loadEnv.js' // .env должен быть загружен до чтения SMTP-настроек
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'
import {xmlUrls, xmlNewCarsUrls, FolderLINKS} from '../constants.js'
import {transporterYandex, yandexFrom} from '../post/nodemailerYandex.js'

// Разово запускаемый наблюдатель за XML-фидами (xmlUrls и xmlNewCarsUrls из constants.js):
// в течение 9 часов опрашивает файлы, запоминает каждое обновление
// и в конце отправляет на почту расписание вида «фид обновляется в 06:30, 12:30, 16:00».
// Запуск на сервере как отдельный долгий процесс, НЕ по cron:
//   nohup node src/new_build/checkingFileUpdateTimes.js > /tmp/xml-update-times.log 2>&1 &
// Проверка без письма с коротким окном: node src/new_build/checkingFileUpdateTimes.js --hours=0.05 --interval=0.5 --no-email
// Если процесс упал и перезапущен до конца окна, наблюдение продолжится с накопленными данными.

const TO = 'almaz73@gmail.com'
const SUBJECT = 'Времена обновления XML'
const DEFAULT_HOURS = 9
const DEFAULT_INTERVAL_MIN = 20

// Время фидов приводим к Москве: Last-Modified приходит в UTC
const TZ = 'Europe/Moscow'

// состояние между опросами и между перезапусками процесса.
// Храним во FRONT/LINKS, а не в src: иначе nodemon перезапустит бэкенд на каждую запись
const STATE_PATH = path.join(FolderLINKS, 'xmlUpdateTimes.json')

const HEAD_TIMEOUT = 20_000
const GET_TIMEOUT = 120_000
const CONCURRENCY = 3

function argNumber(name, fallback) {
    const prefix = `--${name}=`
    const found = process.argv.find((arg) => arg.startsWith(prefix))
    if (!found) return fallback
    const value = Number.parseFloat(found.slice(prefix.length).replace(',', '.'))
    return Number.isFinite(value) && value > 0 ? value : fallback
}

const hours = argNumber('hours', DEFAULT_HOURS)
const intervalMin = Math.max(argNumber('interval', DEFAULT_INTERVAL_MIN), 0.2)
const sendMail = !process.argv.includes('--no-email')

function buildFeeds() {
    const used = xmlUrls.map((url) => ({
        url,
        name: path.basename(new URL(url).pathname),
        group: 'с пробегом',
        kind: 'used',
    }))

    const fresh = xmlNewCarsUrls
        .map(({address, brand, link}) => {
            const url = String(link || '').trim()
            if (!/^https?:\/\//i.test(url)) return null
            return {
                url,
                name: [brand, address].filter(Boolean).join(' / '),
                group: 'новые',
                kind: 'new', // у 4px нет Last-Modified/ETag — сравниваем содержимое файла
            }
        })
        .filter(Boolean)

    return [...used, ...fresh]
}

function loadState() {
    try {
        const state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'))
        if (state && typeof state === 'object' && state.feeds) return state
    } catch {
        // первого запуска или битого файла — начинаем с чистого состояния
    }
    return {feeds: {}}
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
    }
}

async function readContentHash(url) {
    const res = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(GET_TIMEOUT)})
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const buffer = Buffer.from(await res.arrayBuffer())
    return {key: 'h:' + createHash('sha256').update(buffer).digest('hex'), fileTime: null}
}

// cartat: время отдаёт Last-Modified; если заголовка нет — версия по ETag (без точного времени)
async function readUsedFeed(url) {
    let head = null
    try {
        head = await readHeadInfo(url)
    } catch {
        // HEAD поддерживают не все серверы — ниже скачаем файл и посчитаем хеш
    }

    if (head?.lastModified) {
        const date = new Date(head.lastModified)
        if (!Number.isNaN(date.getTime())) return {key: 't:' + date.toISOString(), fileTime: date.toISOString()}
    }
    if (head?.etag) return {key: 'e:' + head.etag, fileTime: null}
    return readContentHash(url)
}

// 4px: служебных заголовков нет. Атрибут date в начале файла — время генерации экспорта
// по запросу (кэш ~2 мин), а не время обновления данных, поэтому его из сравнения исключаем:
// иначе каждый опрос выглядел бы как новое обновление. Сравниваем остальное содержимое.
async function readNewFeed(url) {
    const res = await fetch(url, {redirect: 'follow', signal: AbortSignal.timeout(GET_TIMEOUT)})
    if (!res.ok) throw new Error(`HTTP ${res.status}`)

    const reader = res.body.getReader()
    const hash = createHash('sha256')
    let prefix = Buffer.alloc(0)
    let started = false

    while (true) {
        const {done, value} = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)

        if (started) {
            hash.update(chunk)
            continue
        }

        prefix = Buffer.concat([prefix, chunk])
        const tagStart = prefix.indexOf('<data')
        const tagEnd = tagStart === -1 ? -1 : prefix.indexOf(0x3e, tagStart) // '>'
        if (tagEnd !== -1) {
            hash.update(prefix.subarray(tagEnd + 1)) // всё после <data date="...">
            prefix = null
            started = true
        }
    }

    if (!started) {
        // тега не нашли — сравниваем файл целиком
        hash.update(prefix || Buffer.alloc(0))
    }
    return {key: 'h:' + hash.digest('hex'), fileTime: null}
}

function readFeedInfo(feed) {
    return feed.kind === 'new' ? readNewFeed(feed.url) : readUsedFeed(feed.url)
}

async function pollFeed(feed, state, observedAt) {
    const rec = state.feeds[feed.url] || {updates: []}
    Object.assign(rec, {name: feed.name, group: feed.group, kind: feed.kind})
    if (!Array.isArray(rec.updates)) rec.updates = []

    let info
    try {
        info = await readFeedInfo(feed)
    } catch (error) {
        rec.error = {at: observedAt, message: error?.message || String(error)}
        state.feeds[feed.url] = rec
        return {feed, rec, changed: false, error: rec.error}
    }

    // первая версия — это база для сравнения, а не обновление внутри окна наблюдения
    const first = !rec.lastSeen
    const changed = !first && rec.lastSeen !== info.key
    if (changed) {
        rec.updates.push({at: info.fileTime || observedAt, observedAt, exact: Boolean(info.fileTime)})
    }
    rec.lastSeen = info.key
    rec.lastSeenAt = observedAt
    rec.error = null
    state.feeds[feed.url] = rec

    return {feed, rec, changed, first}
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

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

function formatDateTime(value) {
    const date = new Date(value)
    if (!value || Number.isNaN(date.getTime())) return '—'
    return date.toLocaleString('ru-RU', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: TZ,
    })
}

function formatTime(value) {
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return '—'
    return date.toLocaleTimeString('ru-RU', {hour: '2-digit', minute: '2-digit', timeZone: TZ})
}

function formatUpdateTimes(updates) {
    const sorted = [...updates].sort((a, b) => new Date(a.at) - new Date(b.at))
    const times = new Map()
    for (const entry of sorted) {
        const time = formatTime(entry.at)
        if (!times.has(time)) times.set(time, entry.exact ? time : '≈' + time)
    }
    return [...times.values()].join(', ')
}

function buildReport(state, reason) {
    const feeds = buildFeeds()
    const rows = feeds.map((feed) => {
        const rec = state.feeds[feed.url] || {updates: []}
        return {feed, rec, times: formatUpdateTimes(rec.updates || [])}
    })

    const withUpdates = rows.filter(({times}) => times)
    const withoutUpdates = rows.filter(({times}) => !times)
    const errorCount = rows.filter(({rec}) => rec.error).length

    const lines = []
    lines.push('Времена обновления XML')
    if (reason) lines.push(reason)
    lines.push(`Наблюдение: ${formatDateTime(state.run.startedAt)} — ${formatDateTime(state.run.finishedAt)} (${TZ})`)
    lines.push(`Интервал опроса: ${state.run.intervalMin} мин; всего XML: ${rows.length}; с обновлениями: ${withUpdates.length}; ошибок при последнем опросе: ${errorCount}`)
    lines.push('')
    lines.push('Время московское. Для cartat — время из Last-Modified, для 4px — момент, когда заметили изменение содержимого («≈», точность — интервал опроса).')
    lines.push('')

    let n = 0
    if (withUpdates.length) {
        for (const {feed, rec, times} of withUpdates) {
            n++
            const label = feed.kind === 'new' ? ` (${feed.name})` : ''
            const errorNote = rec.error ? `; сейчас ошибка: ${rec.error.message}` : ''
            lines.push(`${n}. ${feed.url}${label} — обновляется в ${times}${errorNote}`)
        }
        lines.push('')
    }

    if (withoutUpdates.length) {
        lines.push(`=== БЕЗ ОБНОВЛЕНИЙ ЗА ПЕРИОД (${withoutUpdates.length}) ===`)
        for (const {feed, rec} of withoutUpdates) {
            n++
            const errorNote = rec.error ? ` — ошибка: ${rec.error.message}` : ''
            lines.push(`${n}. ${feed.url}${errorNote}`)
        }
        lines.push('')
    }

    return lines.join('\n')
}

const feeds = buildFeeds()
const intervalMs = intervalMin * 60_000
const startedNow = Date.now()

let state = loadState()
const resumable = state.run && !state.run.completed && Date.parse(state.run.endsAt) > startedNow
if (!resumable) {
    state = {
        version: 2,
        run: {
            startedAt: new Date(startedNow).toISOString(),
            endsAt: new Date(startedNow + hours * 3600_000).toISOString(),
            hours,
            intervalMin,
            completed: false,
        },
        feeds: {},
    }
} else {
    console.log(`Продолжаем прерванное наблюдение до ${formatDateTime(state.run.endsAt)}`)
}

const endsAt = Date.parse(state.run.endsAt)
let finished = false

async function finish(reason) {
    if (finished) return
    finished = true
    state.run.completed = true
    state.run.finishedAt = new Date().toISOString()
    saveState(state)

    const report = buildReport(state, reason)
    console.log(report)

    if (sendMail) {
        await transporterYandex.sendMail({
            from: yandexFrom,
            to: TO,
            subject: `${SUBJECT} — итог за ${formatTime(state.run.startedAt)}–${formatTime(state.run.finishedAt)}`,
            text: report,
        })
        console.log(`Отчёт отправлен на ${TO}`)
    } else {
        console.log('Отправка письма пропущена (--no-email)')
    }
}

// долгий процесс: даём возможность остановить вручную и всё равно получить отчёт
for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
        finish(`Наблюдение остановлено досрочно (${signal})`)
            .catch((error) => console.error('Ошибка при отправке отчёта:', error))
            .finally(() => process.exit(0))
    })
}

console.log(`Наблюдаем за ${feeds.length} XML-фидами ${state.run.hours} ч, опрос каждые ${intervalMin} мин...`)

let nextPoll = Date.now()
let pollNumber = 0
while (!finished) {
    pollNumber++
    const observedAt = new Date().toISOString()
    const results = await mapLimit(feeds, CONCURRENCY, (feed) => pollFeed(feed, state, observedAt))
    saveState(state)

    const changed = results.filter((result) => result.changed)
    const errors = results.filter((result) => result.error)
    console.log(`[${formatDateTime(observedAt)}] опрос ${pollNumber}: обновились ${changed.length}, ошибок ${errors.length}, всего ${feeds.length}`)
    for (const {feed, rec} of changed) {
        console.log(`  + ${feed.name} [${feed.group}]: ${formatTime(rec.updates[rec.updates.length - 1].at)}`)
    }

    const remaining = endsAt - Date.now()
    if (remaining <= 0) break
    nextPoll = Math.max(nextPoll + intervalMs, Date.now())
    await sleep(Math.min(Math.max(nextPoll - Date.now(), 0), remaining))
}

await finish()
