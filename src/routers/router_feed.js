import fs from 'node:fs/promises'
import express from 'express'
import A_car from '../API/A_car.js'
import {FEED_FILE_PATH, buildYml} from '../shared/ymlFeed.js'
import {compressVariants, sendCacheable, weakEtag} from '../shared/httpCache.js'

const router = express.Router()

// фид меняется только после neatCombine: держим XML и сжатые версии в памяти,
// перечитываем файл лишь когда изменились mtime/размер
const FEED_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400'
const FEED_FALLBACK_TTL_MS = 5 * 60 * 1000
let fileEntry = null
let fallbackEntry = null

async function makeEntry(xml, lastModified) {
    const variants = await compressVariants(xml)
    return {xml, variants, etag: weakEtag(xml), lastModified}
}

async function loadFeedEntry() {
    try {
        const stat = await fs.stat(FEED_FILE_PATH)
        const signature = `${stat.mtimeMs}:${stat.size}`
        if (fileEntry?.signature === signature) return fileEntry
        const xml = await fs.readFile(FEED_FILE_PATH, 'utf-8')
        const entry = await makeEntry(xml, stat.mtime)
        entry.signature = signature
        fileEntry = entry
        return entry
    } catch (error) {
        if (error.code !== 'ENOENT') console.error('Error reading YML feed file:', error)
    }

    if (fallbackEntry && Date.now() - fallbackEntry.at < FEED_FALLBACK_TTL_MS) return fallbackEntry
    const cars = await A_car.getCarsForFeed()
    const xml = buildYml(cars).xml
    const entry = await makeEntry(xml, new Date())
    entry.at = Date.now()
    fallbackEntry = entry
    return entry
}

// готовый файл пишется после обновления сайта (neatCombine), поэтому отдаём его как есть:
// во время импорта Яндекс не получит полупустой каталог. Нет файла — собираем из БД
router.get('/yml.xml', async (req, res) => {
    try {
        const entry = await loadFeedEntry()
        sendCacheable(req, res, {
            identity: entry.xml,
            variants: entry.variants,
            etag: entry.etag,
            contentType: 'application/xml; charset=utf-8',
            cacheControl: FEED_CACHE_CONTROL,
            lastModified: entry.lastModified,
        })
    } catch (error) {
        console.error('Error building YML feed:', error)
        res.status(503).type('text/plain').send('Feed is temporarily unavailable')
    }
})

export default router
