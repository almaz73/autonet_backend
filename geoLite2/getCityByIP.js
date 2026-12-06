// определение города посетителя по IP через локальную базу GeoLite2-City
import fs from 'node:fs'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {Reader} from '@maxmind/geoip2-node'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_PATH = path.join(__dirname, 'GeoLite2-City.mmdb')

let reader = null

function loadReader() {
    try {
        reader = Reader.openBuffer(fs.readFileSync(DB_PATH))
        return true
    } catch (error) {
        console.error('GeoLite2: не удалось открыть базу городов:', error.message)
        return false
    }
}

// база открывается при первом обращении: 49 МБ не держим в памяти,
// пока GeoIP действительно не понадобился
function ensureReader() {
    if (!reader) loadReader()
    return reader
}

// после замены файла базы (обновление из админки) перечитываем её в память
export function reloadCityDb() {
    return loadReader()
}

// статус в админке: доступна ли база (при первой проверке подгружаем её)
export function isCityDbLoaded() {
    return ensureReader() !== null
}

// город по IP; null — локальный/неизвестный IP или база недоступна
export function getCityByIP(ip) {
    if (!ip) return null

    const cityReader = ensureReader()
    if (!cityReader) return null

    // express за reverse-proxy может отдавать ::ffff:1.2.3.4
    const address = String(ip).replace(/^::ffff:/, '')
    try {
        const response = cityReader.city(address)
        return {
            cityRu: response.city?.names?.ru || null,
            cityEn: response.city?.names?.en || null,
            country: response.country?.isoCode || null,
        }
    } catch (error) {
        return null
    }
}

export default getCityByIP
