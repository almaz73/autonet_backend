import {createHash} from 'node:crypto'
import {promisify} from 'node:util'
import zlib from 'node:zlib'

const gzipAsync = promisify(zlib.gzip)
const brotliAsync = promisify(zlib.brotliCompress)
const MIN_COMPRESS_BYTES = 1024

export function weakEtag(value) {
    const hash = createHash('sha1').update(value).digest('base64url')
    return `W/"${hash}"`
}

// разбирает Accept-Encoding с учётом q=0: br пробуем первым, gzip — запасной вариант
export function acceptedEncodings(req) {
    let br = false
    let gzip = false
    const header = String(req?.headers?.['accept-encoding'] || '')
    for (const part of header.split(',')) {
        const [rawName, ...params] = part.trim().split(';')
        const name = rawName.trim().toLowerCase()
        if (name !== 'br' && name !== 'gzip' && name !== '*') continue
        let q = 1
        for (const param of params) {
            const match = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(param)
            if (match) q = Number(match[1])
        }
        if (!(q > 0)) continue
        if (name === 'br' || name === '*') br = true
        if (name === 'gzip' || name === '*') gzip = true
    }
    return {br, gzip}
}

// сжатые версии для кэшируемых страниц/фида: считаются один раз, а не на каждый запрос
export async function compressVariants(input) {
    const buffer = Buffer.isBuffer(input) ? input : Buffer.from(String(input))
    if (buffer.length < MIN_COMPRESS_BYTES) return {gzip: null, br: null}
    const [gzip, br] = await Promise.all([
        gzipAsync(buffer, {level: 6}).catch(() => null),
        brotliAsync(buffer, {params: {[zlib.constants.BROTLI_PARAM_QUALITY]: 4}}).catch(() => null),
    ])
    return {gzip, br}
}

function pickVariant(req, variants) {
    const {br, gzip} = acceptedEncodings(req)
    if (br && variants?.br) return {encoding: 'br', body: variants.br}
    if (gzip && variants?.gzip) return {encoding: 'gzip', body: variants.gzip}
    return null
}

// отдаёт готовый ответ из кэша: выбирает сжатие, проверяет 304 по ETag
export function sendCacheable(req, res, {
    identity,
    variants = null,
    etag = '',
    contentType = 'text/html; charset=utf-8',
    cacheControl = '',
    lastModified = null,
} = {}) {
    res.vary('Accept-Encoding')
    res.setHeader('Content-Type', contentType)
    if (cacheControl) res.setHeader('Cache-Control', cacheControl)
    if (etag) res.setHeader('ETag', etag)
    if (lastModified) {
        res.setHeader('Last-Modified', lastModified instanceof Date ? lastModified.toUTCString() : String(lastModified))
    }
    if (req.fresh) {
        res.statusCode = 304
        res.removeHeader('Content-Length')
        res.end()
        return
    }
    const picked = variants ? pickVariant(req, variants) : null
    if (picked) {
        res.setHeader('Content-Encoding', picked.encoding)
        res.setHeader('Content-Length', picked.body.length)
        res.end(picked.body)
        return
    }
    const length = Buffer.isBuffer(identity) ? identity.length : Buffer.byteLength(String(identity ?? ''))
    res.setHeader('Content-Length', length)
    res.end(identity)
}
