// lastmod статических страниц: дата растёт только при изменении контента,
// а не при каждом билде — хэши ассетов из содержимого нормализуются
import fs from 'node:fs'
import path from 'node:path'
import {createHash} from 'node:crypto'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function maxDate(...dates) {
    let best = ''
    for (const value of dates) {
        const date = String(value || '').slice(0, 10)
        if (DATE_RE.test(date) && date > best) best = date
    }
    return best
}

// путь собранной страницы во front по pathname из sitePages
export function builtPageFile(frontDir, pathname) {
    const rel = String(pathname || '/').replace(/^\/+/, '').replace(/\/+$/, '')
    if (!rel) return path.join(frontDir, 'index.html')
    if (/\.[a-z0-9]+$/i.test(rel)) return path.join(frontDir, rel)
    return path.join(frontDir, rel, 'index.html')
}

// Vite переписывает имена чанков при каждом билде — из хэша страницы их исключаем,
// иначе lastmod всех страниц станет датой деплоя
export function normalizeBuiltHtml(html) {
    return String(html).replace(/\/assets\/[^"'\s>]+/g, token => token.replace(/-[A-Za-z0-9_-]{8}(?=\.)/g, ''))
}

export function pageHash(file) {
    try {
        return createHash('sha1').update(normalizeBuiltHtml(fs.readFileSync(file, 'utf-8'))).digest('hex')
    } catch {
        return ''
    }
}

export function loadLastmodRegistry(file) {
    try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'))
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
        return {}
    }
}

export function saveLastmodRegistry(file, registry) {
    fs.writeFileSync(file, JSON.stringify(registry, null, 1), 'utf-8')
}

// первый прогон только запоминает хэш; при изменении контента — today;
// при неизменном — прежняя дата, монотонно (без отката назад)
export function resolveStaticLastmod({loc, pathname, explicitDate, oldLastmod, today, registry, frontDir}) {
    const hash = pageHash(builtPageFile(frontDir, pathname))
    if (!hash) return {lastmod: maxDate(explicitDate, oldLastmod), changed: false}

    const previous = registry[loc]
    if (!previous) {
        registry[loc] = {hash, lastmod: maxDate(explicitDate, oldLastmod)}
        return {lastmod: registry[loc].lastmod, changed: false}
    }
    if (previous.hash === hash) {
        const lastmod = maxDate(previous.lastmod, explicitDate, oldLastmod)
        registry[loc] = {hash, lastmod}
        return {lastmod, changed: false}
    }
    const lastmod = maxDate(today, oldLastmod)
    registry[loc] = {hash, lastmod}
    return {lastmod, changed: true}
}
