/*
* Последовательный обход всех шагов обновления сайта
* */

import '../loadEnv.js' // первым: .env должен быть загружен до чтения SMTP-настроек для отчёта
import {open} from "sqlite";
import sqlite3 from "sqlite3";
import path from "path";
import fs from "node:fs";
import {fileURLToPath} from "url";
import {getTime, Version, reportAboutUpdate, addReportAboutUpdate, isLocal} from "../constants.js";
import {_copyXml} from "../new_build/services/_copyXml.js"
import {_clearTables} from "../new_build/services/_clearTables.js";
import {_parseXMLToBD} from "../new_build/services/_parseXMLToBD.js"
import {makeTableDublicates} from "../new_build/services/_makeTableDublicates.js";
import {_parseNewCarsToBD} from "../new_build/services/_parseNewCarsToBD.js"
import {_clearBadPhotos} from "../new_build/services/_clearBadPhotos.js";

import {_createHelpFiles} from "../new_build/services/_createHelpFiles.js"
import {_addNewPhotos} from '../new_build/services/_addNewPhotos.js'
import {_publicBD} from "../new_build/services/_publicBD.js"
import {_updHistory} from "../new_build/services/_updHistory.js";
import {_createYmlFeed} from "../new_build/services/_createYmlFeed.js";
import {refreshCatalogVisibility} from "../shared/catalogVisibility.js";
import {sendEmail} from "../post/sendEmail.js";


const __dirname = path.dirname(fileURLToPath(import.meta.url))
const DB_PATH = path.resolve(__dirname, '../../database.sqlite')
const CACHE_WARM_FILE = path.resolve(__dirname, '../../.cache-warm')

const db = await open({
    filename: DB_PATH,
    driver: sqlite3.Database
});
addReportAboutUpdate(`\n\n:: ${getTime()} :: Отчет ${Version} ::`)

const step = Number(process.argv[2]) || 0;  // если запускают файл с параметром step (только один узел) // для отладки
const dryRun = process.argv.includes('--dry-run'); // для шага 13: проверить рассылку без отправки писем
await startUpdate(step)

export async function startUpdate(step = 0) {
    // console.log(`   Идет обновление ...
    // 1. Загрузка XML (авто с пробегом и новые)
    // 2. Очистка таблиц
    // 3. Парсинг авто с пробегом в БД
    // 4. Таблица дублей фотографий новых авто
    // 5. Парсинг новых авто в БД
    // 6. Очистка плохих ссылок на фото
    // 7. Вспомогательные файлы
    // 8. Загрузка фоток
    // 9. Публикация БД
    // 10. Сохранение истории
    // 11. Товарный фид (yml.xml)
    // 12. sitemap.xml (последним шагом: по нему видно фактический конец обновления)
    // 13. Рассылка подписчикам по сохранённым фильтрам (digest.js) — уже по новым данным
    const startTime = performance.now();
    let abortedStep = 0

    // критичный шаг: при ошибке следующие не выполняем, чтобы не опубликовать неполные данные
    const runStep = async (number, critical, action) => {
        if (abortedStep) return
        if (step && step !== number) return

        try {
            const text = await action()
            addReportAboutUpdate(`\n     ${number}. ${text}`)
        } catch (e) {
            const message = e?.message || String(e)
            console.error(`Ошибка шага ${number}:`, e)
            addReportAboutUpdate(`\n     ${number}. Ошибка: ${message}`)
            if (critical) abortedStep = number
        }
    }

    // веб-сервер работает отдельным процессом: метка сообщает ему сразу после
    // публикации БД, что пора пересобрать кэш страниц
    const markCacheWarm = () => {
        try {
            fs.writeFileSync(CACHE_WARM_FILE, String(Date.now()))
        } catch (error) {
            console.error('Не удалось записать метку прогрева кэша:', error.message)
        }
    }

    await runStep(1, false, _copyXml) // если XML не скачался, парсер возьмёт копию прошлого запуска
    await runStep(2, true, () => _clearTables(db))
    await runStep(3, true, () => _parseXMLToBD(db))
    await runStep(4, false, () => makeTableDublicates(db)) // до парсинга новых авто: оригиналы и дубли фото
    await runStep(5, false, () => _parseNewCarsToBD(db)) // новые авто не критичны: без них б/у публикуются
    await runStep(6, false, () => _clearBadPhotos(db))
    await runStep(7, true, () => _createHelpFiles(db))
    await runStep(8, false, _addNewPhotos)
    await runStep(9, true, async () => {
        const result = await _publicBD(db)
        // состояние видимости тонких посадочных обновляем до прогрева кэша страниц
        try {
            const visibility = await refreshCatalogVisibility(db)
            addReportAboutUpdate(`\n        посадочных видимо: ${visibility.visible} (добавлено ${visibility.added}, скрыто ${visibility.removed})`)
        } catch (error) {
            console.error('Не удалось обновить видимость посадочных:', error)
            addReportAboutUpdate(`\n        Ошибка видимости посадочных: ${error?.message || String(error)}`)
        }
        markCacheWarm()
        return result
    })
    // await runStep(10, false, () => _updHistory())
    await runStep(11, false, () => _createYmlFeed(db))
    // createSitemap.js — скрипт с побочным эффектом при импорте: перезаписывает sitemap.xml
    await runStep(12, false, async () => {
        await import('./createSitemap.js')
        return ' sitemap.xml обновлён'
    })
    // рассылка идёт последней: каталог и sitemap уже обновлены, письма уходят по свежим данным
    await runStep(13, false, async () => {
        const {runDigest} = await import('../subscriptions/digest.js')
        const results = await runDigest({
            dryRun,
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
        const summary = Object.entries(counts).map(([status, count]) => `${status}: ${count}`).join(', ')
        return `${dryRun ? 'проверка рассылки (без отправки)' : 'рассылка по подпискам'}: ${summary || 'подписок нет'}`
    })

    if (abortedStep) addReportAboutUpdate(`\n:: Обновление остановлено на шаге ${abortedStep} ::`)

    const endTime = performance.now();
    const duration = parseInt((endTime - startTime) / 1000);
    addReportAboutUpdate(`\n::   Общее время обновления сайта ${duration} сек. ::`)
    await db.close();

    console.log('reportAboutUpdate = ', reportAboutUpdate)
    if (!isLocal) await sendEmail(reportAboutUpdate);
}
