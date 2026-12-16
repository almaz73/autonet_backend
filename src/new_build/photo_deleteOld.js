import '../loadEnv.js' // первым: SMTP-настройки нужны до создания транспорта в sendEmail
import fs from 'fs';
import path from 'path';
import {fileURLToPath} from "url";
import {FolderPhoto, isLocal} from "../constants.js";
import {open} from "sqlite";
import sqlite3 from "sqlite3";
import {sendEmail} from "../post/sendEmail.js";


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pubAutoPath = path.join(__dirname, '../..', FolderPhoto);
const dbPath = path.resolve(__dirname, '../../database.sqlite');

// сравнивая базу и список фоток, создаем список для удаления.
// логика:
// - собираю весь список фоток из БД
// - получаю весь список фоток из папки
// - получаю разницу
// - удаляю

console.log('старт УДАЛЯТОРА')
// нужно вытащить ссылки на все файлы из папки ../front/pub_auto
let linksFolder = getLinksFromFolder()

// фотки из БД
let {allBasedNamesBD, allLinksFromXMLBD} = await getLinksFromBD()

// Вычитаем одно из другого. Set.difference появился только в Node 22,
// а на хостинге cron может запускать более старый node — фильтруем вручную
const bdNames = new Set(allBasedNamesBD)
const difference = [...new Set(linksFolder)].filter(name => !bdNames.has(name));

// удаляем старые фотки
let text = await removeOldPhotos(difference)

let result = `Удаление неиспользуемых фоток. В папке было ${linksFolder.length} фоток, в БД ссылки есть на ${allBasedNamesBD.length}. Удалены неиспользуемые ${text}`

console.log('result = ', result)
if (!isLocal) await sendEmail(result);

function getLinksFromFolder() {
    try {
        const files = fs.readdirSync(pubAutoPath, {withFileTypes: true});

        let result = files
            .filter(el => el.isFile())
            // .map(file => ({
            //     // photoName: file.name,
            //     // createDate: fs.statSync(path.join(pubAutoPath, file.name)).birthtime
            // }));
            .map(el => el.name.slice(0, -5).replace('_small', '').replace('_big', ''))

        result = [...new Set(result)]

        return result;
    } catch (error) {
        console.error('Ошибка при получении ссылок на фото:', error);
        return [];
    }
}

async function getLinksFromBD() {
    const db = await open({
        filename: dbPath,
        driver: sqlite3.Database
    });
    // получаем список всех авто
    // language=SQLite
    let allAutoDB = await db.all(`
        SELECT ac.images
        FROM a_car ac
                 LEFT JOIN a_section ast ON ac.section = ast.id
    `);
    await db.close();

    allAutoDB = allAutoDB.map(el => el.images && el.images.split(','))

    let allBasedNamesBD = []
    let allLinksFromXMLBD = []

    for (let auto of allAutoDB) {
        if (auto && auto.length) {
            for (let link of auto) {
                let ind = link.lastIndexOf('/')
                allBasedNamesBD.push(link.slice(ind + 1).split('.')[0])
                allLinksFromXMLBD.push(link)
            }
        }
    }

    return {allBasedNamesBD, allLinksFromXMLBD}
}

export async function removeOldPhotos(difference) {
    if (!allBasedNamesBD.length) return ' 0 (в БД нет ссылок на фото — удаление отменено)'
    try {
        if (isLocal) difference.length = 5

        let count = 0
        for (const basesName of difference) {
            let linkXML = allLinksFromXMLBD.find(el => el.includes(basesName))
            if (!linkXML && basesName.includes(' — копия')) await deleteFileByName(basesName.replace(' — копия', '_small — копия') + '.webp');
            if (!linkXML && basesName.includes(' — копия')) await deleteFileByName(basesName.replace(' — копия', '_big — копия') + '.webp');
            if (!linkXML) {
                await deleteFileByName(basesName + '_small.webp');
                await deleteFileByName(basesName + '_big.webp');
            }
            count++
        }
        return count
    } catch (e) {
        console.log('removeOldPhotos e = ', e)
    }
}

async function deleteFileByName(filename) {
    try {
        if (!filename) return {error: 'Filename is required'};
        const filePath = path.join(pubAutoPath, filename)
        await fs.promises.unlink(filePath);
        console.log(`       👻  ${filename} - удален`)
    } catch (error) {
        console.log('not deleted ::::filename = ',filename)
        console.log('Error deleting file:', error.message)
        return {error: error.message};
    }
}