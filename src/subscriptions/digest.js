// Рассылка по подпискам на фильтры. Запускается по cron (Beget) или вручную:
//   node src/subscriptions/digest.js --dry-run     показать, что было бы отправлено
//   node src/subscriptions/digest.js                отправить письма и обновить базу
//   node src/subscriptions/digest.js --limit=10     обработать не более 10 подписок
// Работает из любой папки: database.sqlite открывается по абсолютному пути.
import '../loadEnv.js'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import sqlite3 from 'sqlite3'
import {open} from 'sqlite'
import {dbReady} from '../clientBaza/db.js'
import {runSubscriptionsDigest} from './subscriptions.js'

const MODULE_PATH = fileURLToPath(import.meta.url)
const __dirname = path.dirname(MODULE_PATH)
const DB_PATH = path.resolve(__dirname, '../../database.sqlite')

// Запуск рассылки из другого процесса (neatCombine): своя БД и ожидание результата
export async function runDigest({dryRun = false, limit = 0, onResult = null} = {}) {
    const db = await open({
        filename: DB_PATH,
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READWRITE | sqlite3.OPEN_URI,
    })
    try {
        await db.run('PRAGMA journal_mode=WAL')
        global.db = db
        await dbReady
        return await runSubscriptionsDigest({dryRun, limit, onResult})
    } finally {
        global.db = null
        await db.close()
    }
}

async function main() {
    const dryRun = process.argv.includes('--dry-run')
    const limitArg = process.argv.find((arg) => arg.startsWith('--limit='))
    const limit = limitArg ? Math.max(0, Number(limitArg.slice('--limit='.length)) || 0) : 0

    console.log(`[subscriptions] ${dryRun ? 'проверка без отправки' : 'рассылка'}${limit ? `, лимит ${limit}` : ''}`)

    const results = await runDigest({
        dryRun,
        limit,
        onResult: (row) => {
            const tail = [
                row.status,
                row.reason,
                row.cars ? `авто: ${row.cars} из ${row.totalCount}` : '',
                row.description ? `«${row.description}»` : '',
            ].filter(Boolean).join(' | ')
            console.log(`[subscriptions] #${row.id} ${row.email}: ${tail}`)
        },
    })

    const counts = results.reduce((acc, row) => {
        acc[row.status] = (acc[row.status] || 0) + 1
        return acc
    }, {})
    console.log('[subscriptions] итог:', counts)

    if (counts.error) process.exitCode = 1
}

// при импорте из neatCombine CLI не запускаем, только при прямом вызове
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(MODULE_PATH)

if (isDirectRun) {
    main().catch((error) => {
        console.error('[subscriptions] ошибка:', error)
        process.exitCode = 1
    })
}
