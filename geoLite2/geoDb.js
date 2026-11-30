// статус и обновление локальной базы GeoLite2-City из репозитория wp-statistics/GeoLite2-City
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {gunzip} from 'node:zlib'
import {createHash} from 'node:crypto'
import {reloadCityDb, isCityDbLoaded} from './getCityByIP.js'

const gunzipAsync = promisify(gunzip)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_PATH = path.join(__dirname, 'GeoLite2-City.mmdb')
const META_PATH = path.join(__dirname, 'GeoLite2-City.meta.json')

const REPO = 'wp-statistics/GeoLite2-City'
const FILE_NAME = 'GeoLite2-City.mmdb.gz'
const REPO_URL = `https://github.com/${REPO}`
const API_URL = `https://api.github.com/repos/${REPO}`
const CACHE_TTL_MS = 10 * 60 * 1000
// заведомо неполная база: такой файл не должен заменить рабочую
const MIN_DB_BYTES = 10 * 1024 * 1024

let remoteCache = null
let updatePromise = null

function readMeta() {
    try {
        return JSON.parse(fs.readFileSync(META_PATH, 'utf-8'))
    } catch {
        return null
    }
}

function localInfo(meta) {
    try {
        const stat = fs.statSync(DB_PATH)
        return {
            exists: true,
            size: stat.size,
            fileDate: stat.mtime.toISOString(),
            updatedAt: meta?.updatedAt || stat.mtime.toISOString(),
            commitSha: meta?.commitSha || null,
            loaded: isCityDbLoaded(),
        }
    } catch {
        return {exists: false, size: 0, fileDate: null, updatedAt: null, commitSha: null, loaded: isCityDbLoaded()}
    }
}

async function githubJson(url, timeoutMs = 15000) {
    const response = await fetch(url, {
        headers: {'User-Agent': 'autonet-admin', Accept: 'application/vnd.github+json'},
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`GitHub API: HTTP ${response.status}`)
    return response.json()
}

// последний коммит по файлу архива + ссылка на скачивание; кэш на 10 минут,
// чтобы обновление страницы не упиралось в лимит GitHub API
async function getRemote({force = false} = {}) {
    if (!force && remoteCache && Date.now() - remoteCache.at < CACHE_TTL_MS) return remoteCache.data

    const [contents, commits] = await Promise.all([
        githubJson(`${API_URL}/contents/${FILE_NAME}`),
        githubJson(`${API_URL}/commits?path=${FILE_NAME}&per_page=1`),
    ])
    const commit = Array.isArray(commits) ? commits[0] : null
    const data = {
        fileName: FILE_NAME,
        fileSize: contents?.size ?? null,
        blobSha: contents?.sha ?? null,
        downloadUrl: contents?.download_url ?? null,
        commitSha: commit?.sha ?? null,
        commitDate: commit?.commit?.committer?.date ?? null,
        commitUrl: commit?.html_url ?? null,
        repoUrl: REPO_URL,
        checkedAt: new Date().toISOString(),
    }
    remoteCache = {at: Date.now(), data}
    return data
}

export async function getGeoDbStatus() {
    const meta = readMeta()
    const local = localInfo(meta)

    let remote = null
    let remoteError = null
    try {
        remote = await getRemote()
    } catch (error) {
        remoteError = error.message
    }

    // без слепка коммита нельзя утверждать, что база актуальна
    const updateAvailable = Boolean(remote) && (
        !local.exists || !local.commitSha || (remote.commitSha && remote.commitSha !== local.commitSha)
    )
    return {local, remote, remoteError, updateAvailable}
}

// git-совместимый sha1 содержимого: сверяем скачанный архив с sha файла из GitHub API,
// иначе зеркало/CDN может отдать устаревшую версию
function blobSha1(buffer) {
    return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex')
}

async function fetchArchive(url, timeoutMs) {
    const response = await fetch(url, {
        headers: {'User-Agent': 'autonet-admin'},
        signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return Buffer.from(await response.arrayBuffer())
}

// raw.githubusercontent в части сетей недоступен, поэтому источники перебираем:
// CDN jsDelivr (по конкретному коммиту) -> raw GitHub -> Git Blob API через api.github.com
async function downloadArchive(remote) {
    const expectedSha = remote.blobSha
    const ref = remote.commitSha || 'master'
    const errors = []

    const sources = [
        {url: `https://cdn.jsdelivr.net/gh/${REPO}@${ref}/${FILE_NAME}`, timeoutMs: 60000},
        {url: `https://raw.githubusercontent.com/${REPO}/${ref}/${FILE_NAME}`, timeoutMs: 15000},
    ]
    for (const source of sources) {
        try {
            const archive = await fetchArchive(source.url, source.timeoutMs)
            if (expectedSha && blobSha1(archive) !== expectedSha) throw new Error('файл не совпал с текущим коммитом')
            return archive
        } catch (error) {
            errors.push(`${new URL(source.url).host}: ${error.message}`)
        }
    }

    if (expectedSha) {
        try {
            const blob = await githubJson(`${API_URL}/git/blobs/${expectedSha}`, 180000)
            const archive = Buffer.from(blob?.content || '', 'base64')
            if (!archive.length) throw new Error('пустой ответ')
            return archive
        } catch (error) {
            errors.push(`api.github.com: ${error.message}`)
        }
    }

    throw new Error(`Не удалось скачать архив (${errors.join('; ')})`)
}

async function downloadDb(remote) {
    const archive = await downloadArchive(remote)
    let db
    try {
        db = await gunzipAsync(archive)
    } catch {
        throw new Error('Архив не распаковался: файл повреждён')
    }
    if (db.length < MIN_DB_BYTES) {
        throw new Error(`Распакованная база подозрительно мала (${db.length} байт) — файл не заменён`)
    }
    return db
}

async function doUpdate() {
    const remote = await getRemote({force: true})
    const db = await downloadDb(remote)

    // сначала пишем во временный файл: при сбое рабочая база остаётся целой
    const tmpPath = `${DB_PATH}.tmp-${process.pid}`
    try {
        fs.writeFileSync(tmpPath, db)
        fs.renameSync(tmpPath, DB_PATH)
    } finally {
        fs.rmSync(tmpPath, {force: true})
    }

    fs.writeFileSync(META_PATH, JSON.stringify({
        updatedAt: new Date().toISOString(),
        commitSha: remote.commitSha,
        commitDate: remote.commitDate,
        sourceFile: FILE_NAME,
        size: db.length,
    }, null, 2))

    return reloadCityDb()
}

// одновременные нажатия кнопки не должны запускать параллельные скачивания
export function updateGeoDb() {
    if (!updatePromise) {
        updatePromise = doUpdate().finally(() => {
            updatePromise = null
        })
    }
    return updatePromise
}
