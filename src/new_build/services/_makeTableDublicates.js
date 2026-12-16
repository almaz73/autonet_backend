import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import {fileURLToPath} from "node:url";
import axios from "axios";
import sharp from "sharp";
import {parseString} from "xml2js";
import {FolderPhoto, FolderXML, isLocal, xmlNewCarsUrls, xmlNewCarsUrls_forDev} from "../../constants.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BACKEND_ROOT = path.join(__dirname, '../../..')
const XML_DIR = path.join(BACKEND_ROOT, FolderXML)
const PUB_AUTO_DIR = path.join(BACKEND_ROOT, FolderPhoto)
const PHOTO_CONCURRENCY = 12
// keep-alive сокеты axios/follow-redirects копят error-listener'ы на TLSSocket
const HTTP_AGENT = new http.Agent({keepAlive: false})
const HTTPS_AGENT = new https.Agent({keepAlive: false})

const TABLE_SQL = `
    CREATE TABLE IF NOT EXISTS dublicates (
        hash TEXT PRIMARY KEY,
        original TEXT NOT NULL,
        linkSmall TEXT NOT NULL,
        linkBig TEXT NOT NULL,
        arrayDublicates TEXT NOT NULL DEFAULT '[]'
    )
`

function parseXml(xmlData) {
    return new Promise((resolve, reject) => {
        parseString(xmlData, {explicitArray: false, ignoreAttrs: false}, (err, result) => {
            if (err) reject(err)
            else resolve(result)
        })
    })
}

function extractImages(car) {
    const raw = car?.images?.image
    const nodes = Array.isArray(raw) ? raw : raw ? [raw] : []
    return nodes
        .map((node) => typeof node === 'string' ? node.trim() : String(node?._ ?? '').trim())
        .filter(Boolean)
}

function parseArray(value) {
    try {
        const parsed = JSON.parse(value || '[]')
        return Array.isArray(parsed) ? parsed : []
    } catch {
        return []
    }
}

function linkToFile(pubAutoDir, link) {
    return path.join(pubAutoDir, String(link).replace(/^\/pub_auto\//, ''))
}

function rowFilesReady(pubAutoDir, row) {
    if (row.filesChecked) return row.filesOk
    row.filesChecked = true
    row.filesOk = Boolean(row.linkSmall && row.linkBig)
        && fs.existsSync(linkToFile(pubAutoDir, row.linkSmall))
        && fs.existsSync(linkToFile(pubAutoDir, row.linkBig))
    return row.filesOk
}

function baseNameFromRow(row) {
    const link = row.linkSmall || row.linkBig || ''
    const match = /^\/pub_auto\/(.+)_(?:small|big)\.webp$/.exec(link)
    if (match) return match[1]
    try {
        const pathname = new URL(row.original).pathname
        const name = path.parse(path.basename(pathname)).name
        if (name) return name
    } catch {}
    return path.parse(path.basename(row.original || '')).name || null
}

async function downloadPhoto(url) {
    const response = await axios({
        method: 'GET',
        url,
        responseType: 'arraybuffer',
        timeout: 60000,
        httpAgent: HTTP_AGENT,
        httpsAgent: HTTPS_AGENT,
    })
    return Buffer.from(response.data)
}

async function makeVariants(buffer) {
    const small = await sharp(buffer)
        .webp({quality: 73})
        .resize(600, 400, {fit: 'cover', withoutEnlargement: true})
        .toBuffer()
    const big = await sharp(buffer)
        .webp({quality: 90})
        .resize(1200, 800, {fit: 'cover', withoutEnlargement: true})
        .toBuffer()
    return {small, big}
}

async function writeRowFiles(pubAutoDir, row, buffer, variants = null) {
    const {small, big} = variants || await makeVariants(buffer)
    await fs.promises.writeFile(linkToFile(pubAutoDir, row.linkSmall), small)
    await fs.promises.writeFile(linkToFile(pubAutoDir, row.linkBig), big)

    row.filesChecked = true
    row.filesOk = true
}

async function ensureExistingRowFiles(pubAutoDir, row, buffer) {
    if (rowFilesReady(pubAutoDir, row)) return
    const baseName = baseNameFromRow(row)
    if (!baseName) throw new Error(`не удалось определить имя файла для ${row.hash}`)
    if (!row.linkSmall) row.linkSmall = `/pub_auto/${baseName}_small.webp`
    if (!row.linkBig) row.linkBig = `/pub_auto/${baseName}_big.webp`
    await writeRowFiles(pubAutoDir, row, buffer)
}

async function createOptimizedRow(pubAutoDir, url, buffer, hash) {
    let pathname
    try {
        pathname = new URL(url).pathname
    } catch {
        throw new Error('некорректная ссылка на фото')
    }
    const parsed = path.parse(path.basename(pathname))
    if (!parsed.name) throw new Error('не удалось получить имя файла из ссылки')

    const variants = await makeVariants(buffer)
    let baseName = parsed.name
    const smallFile = path.join(pubAutoDir, `${baseName}_small.webp`)
    const bigFile = path.join(pubAutoDir, `${baseName}_big.webp`)
    const existsSmall = fs.existsSync(smallFile)
    const existsBig = fs.existsSync(bigFile)
    const sameSmall = existsSmall && fs.readFileSync(smallFile).equals(variants.small)
    const sameBig = existsBig && fs.readFileSync(bigFile).equals(variants.big)
    if ((existsSmall && !sameSmall) || (existsBig && !sameBig)) {
        baseName = `${parsed.name}-${hash.slice(0, 8)}`
    }
    const row = {
        hash,
        original: url, // первый URL фото, от которого созданы оптимизированные варианты
        linkSmall: `/pub_auto/${baseName}_small.webp`,
        linkBig: `/pub_auto/${baseName}_big.webp`,
        entries: [],
        entryKeys: new Set(),
        filesChecked: false,
        filesOk: false,
    }
    await writeRowFiles(pubAutoDir, row, buffer, variants)
    return row
}

function addRowPhoto(row, photo) {
    const key = `${photo.feed}\u0000${photo.url}`
    if (row.entryKeys.has(key)) return false
    const hadEntries = row.entries.length > 0
    row.entryKeys.add(key)
    row.entries.push({feed: photo.feed, url: photo.url})
    return hadEntries
}

async function loadPhotos(feeds, xmlDir) {
    const photos = []
    const errors = []
    let readFeeds = 0

    for (const feed of feeds) {
        const feedUrl = String(feed.link ?? '').trim()
        const fileName = feedUrl.split('/').pop()
        const filePath = path.join(xmlDir, fileName)

        if (!fs.existsSync(filePath)) {
            errors.push(`${fileName}: файл не найден`)
            continue
        }

        try {
            const parsed = await parseXml(fs.readFileSync(filePath, 'utf8'))
            const carsNode = parsed?.data?.cars?.car
            if (!carsNode) throw new Error('нет узла <data><cars><car>')
            readFeeds++
            const cars = Array.isArray(carsNode) ? carsNode : [carsNode]
            for (const car of cars) {
                for (const url of extractImages(car)) {
                    photos.push({feed: feedUrl, url})
                }
            }
        } catch (error) {
            errors.push(`${fileName}: ${error.message}`)
        }
    }

    return {photos, errors, readFeeds}
}

export async function makeTableDublicates(db, options = {}) {
    const feeds = options.feeds
        || (isLocal ? xmlNewCarsUrls_forDev : xmlNewCarsUrls)
    const xmlDir = options.xmlDir || XML_DIR
    const pubAutoDir = options.pubAutoDir || PUB_AUTO_DIR

    if (!feeds.length) return ' нет XML новых авто для таблицы дублей'

    const {photos, errors, readFeeds} = await loadPhotos(feeds, xmlDir)
    if (!readFeeds) throw new Error(`не найдено XML новых авто для таблицы дублей (${errors.join('; ') || 'список пуст'})`)

    await db.exec(TABLE_SQL)

    const knownUrlHash = new Map()
    const rowsByHash = new Map()
    const oldRows = await db.all(
        'SELECT hash, original, linkSmall, linkBig, arrayDublicates FROM dublicates'
    )
    for (const oldRow of oldRows) {
        const oldItems = parseArray(oldRow.arrayDublicates)
        const row = {
            hash: oldRow.hash,
            original: oldRow.original,
            linkSmall: oldRow.linkSmall,
            linkBig: oldRow.linkBig,
            entries: [],
            entryKeys: new Set(),
            filesChecked: false,
            filesOk: false,
            isNew: false,
        }
        rowsByHash.set(row.hash, row)
        for (const item of oldItems) {
            const url = typeof item === 'string' ? item : item?.url
            if (url && oldRow.hash) knownUrlHash.set(url, oldRow.hash)
        }
    }

    // четвёртая колонка должна быть очищена перед каждым запуском
    await db.run("UPDATE dublicates SET arrayDublicates = '[]'")
    await fs.promises.mkdir(pubAutoDir, {recursive: true})

    let processed = 0
    let newOriginals = 0
    let duplicates = 0

    const handlePhoto = async (photo, cached, buffer) => {
        const cachedHash = cached ? knownUrlHash.get(photo.url) : null
        const cachedRow = cachedHash ? rowsByHash.get(cachedHash) : null
        if (cachedRow && rowFilesReady(pubAutoDir, cachedRow)) {
            if (addRowPhoto(cachedRow, photo)) duplicates++
            processed++
            return cachedRow
        }

        if (!buffer) throw new Error('нет данных фотографии')
        const hash = crypto.createHash('sha256').update(buffer).digest('hex')
        let row = rowsByHash.get(hash)

        if (!row) {
            row = await createOptimizedRow(pubAutoDir, photo.url, buffer, hash)
            row.isNew = true
            rowsByHash.set(hash, row)
            newOriginals++
        } else {
            await ensureExistingRowFiles(pubAutoDir, row, buffer)
        }

        if (addRowPhoto(row, photo)) duplicates++
        processed++
        return row
    }

    const persistRows = async (hashes) => {
        if (!hashes.size) return
        await db.exec('BEGIN')
        try {
            for (const hash of hashes) {
                const row = rowsByHash.get(hash)
                if (!row) continue
                const arrayDublicates = JSON.stringify(row.entries)
                if (row.isNew) {
                    await db.run(
                        `INSERT INTO dublicates (hash, original, linkSmall, linkBig, arrayDublicates)
                         VALUES (?, ?, ?, ?, ?)
                         ON CONFLICT(hash) DO UPDATE SET
                            original = excluded.original,
                            linkSmall = excluded.linkSmall,
                            linkBig = excluded.linkBig,
                            arrayDublicates = excluded.arrayDublicates`,
                        [row.hash, row.original, row.linkSmall, row.linkBig, arrayDublicates]
                    )
                    row.isNew = false
                } else {
                    await db.run(
                        `UPDATE dublicates
                         SET original = ?, linkSmall = ?, linkBig = ?, arrayDublicates = ?
                         WHERE hash = ?`,
                        [row.original, row.linkSmall, row.linkBig, arrayDublicates, row.hash]
                    )
                }
            }
            await db.exec('COMMIT')
        } catch (error) {
            await db.exec('ROLLBACK')
            throw error
        }
    }

    let lastLogAt = Date.now()

    for (let offset = 0; offset < photos.length; offset += PHOTO_CONCURRENCY) {
        const chunk = photos.slice(offset, offset + PHOTO_CONCURRENCY)

        const prepared = await Promise.all(chunk.map(async (photo) => {
            const cachedHash = knownUrlHash.get(photo.url)
            const cachedRow = cachedHash ? rowsByHash.get(cachedHash) : null
            if (cachedRow && rowFilesReady(pubAutoDir, cachedRow)) {
                return {photo, cached: true, buffer: null, error: null}
            }
            try {
                const buffer = await downloadPhoto(photo.url)
                return {photo, cached: false, buffer, error: null}
            } catch (error) {
                return {photo, cached: false, buffer: null, error}
            }
        }))

        const dirty = new Set()
        for (const item of prepared) {
            if (item.error) {
                errors.push(`${item.photo.url}: ${item.error.message || item.error}`)
                continue
            }
            try {
                const row = await handlePhoto(item.photo, item.cached, item.buffer)
                if (row) dirty.add(row.hash)
            } catch (error) {
                errors.push(`${item.photo.url}: ${error.message || error}`)
            }
        }

        // пишем в таблицу после каждой пачки, чтобы прогресс был виден и не терялся при обрыве
        await persistRows(dirty)

        if (processed === photos.length || Date.now() - lastLogAt >= 5000) {
            console.log(`Таблица дублей: ${processed} из ${photos.length}, новых уникальных ${newOriginals}, дублей ${duplicates}, ошибок ${errors.length}`)
            lastLogAt = Date.now()
        }
    }

    const errorsText = errors.length
        ? `, ошибок ${errors.length} (${errors.slice(0, 3).join('; ')})`
        : ''
    const uniqueRows = [...rowsByHash.values()].filter((row) => row.entries.length > 0).length
    return ` фотографий ${photos.length}, уникальных ${uniqueRows}, новых уникальных ${newOriginals}, дублей ${duplicates}${errorsText}`
}
