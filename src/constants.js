import fs from "node:fs";
import * as os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
export const Version = 'ver.3.605 - добавил блог - то что приносит для сайтов много посещений'

export const isLocal = os.platform() === 'win32'
export const devMode = false // для тестирования

// абсолютные пути: не зависят от cwd процесса (nodemon, Passenger, воркер стартуют из разных папок)
const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FRONT_DIR = path.resolve(__dirname, '../../front')

// отдельная база для статистики каталога: история добавлений и периодов продаж
export const StatisticsDB_PATH = path.resolve(__dirname, '../statistics.sqlite')

export const FolderPhoto = '../front/pub_auto'
export const FolderXML = '../front/XML'
export const FolderForSitemap = FRONT_DIR
export const FolderLINKS = path.join(FRONT_DIR, 'LINKS') // тут ссылки для новых фоток, ссылки существующих фоток и ссылки фоток для удаления
export const FolderPhotoForPromoActions = '../front/pub_promo'
export const FolderPhotoForArticle = '../front/pub_article'
export const FolderDealerPhotos = path.join(FRONT_DIR, 'st/photo/contacts')
export const FolderNewsPhotos = path.join(FRONT_DIR, 'st/photo/news')

export const receivedDataTypes = {
    '1': 'Обратный звонок',
    '2': 'Забронировать автомобиль',
    '3': 'Оценить автомобиль',
    '4': 'Заявка на техосмотр автомобиля',
    '5': 'Запись на шиномонтаж',
    '6': 'Заявка на автокредит',
    '7': 'Заявка на замену масла',
    '8': 'Заявка на ремонт двигателя',
    '9': 'Заявка на подбор автомобиля',
    '10': 'Заявка на франшизу',
    '11': 'Вакансии - анкета с сайта',
    '12': 'Ремонт АКПП',
    '13': 'Сервисное обслуживание',
    '15': 'Письмо ген. директору',
    '17': 'Автострахование',
    '18': 'Пожелания и технические вопросы разработчикам',
    '19': 'Заказать новый бренд'
}

export let xmlUrls = [
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/AVTO_NIGNEKAMSK.xml',
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/AlfaAvto5_AMK.xml',
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/AlfaAvto5_Tver.xml',
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/alfa5_gktm.xml',
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/alfa-trade.xml'
];
export let xmlNames = [
    'AVTO_NIGNEKAMSK.xml',
    'AlfaAvto5_AMK.xml',
    'AlfaAvto5_Tver.xml',
    'alfa5_gktm.xml',
    'alfa-trade.xml'
];


export let xmlNewCarsUrls = [
    {
        address: "Набережные Челны",
        brand: "Jetour",
        link: "	https://autoxml.4px.tech/export/902afe503a8d7b30a30fcd9170fcbdde.xml"
    },
    {
        address: "Нижнекамск",
        brand: "Jetour",
        link: "	https://autoxml.4px.tech/export/67f733e631fa3671b717ab9af6e53c1d.xml"
    },
    {
        address: "Набережные Челны",
        brand: "Sollers",
        link: "	https://autoxml.4px.tech/export/8fda8d8befbf4aff7bc48f872e0df765.xml"
    },
    {
        address: "Набережные Челны",
        brand: "Lada",
        link: "	https://autoxml.4px.tech/export/662a3042578956efee6f7de4ff27686b.xml"
    },
    {
        address: "Нижнекамск",
        brand: "Lada",
        link: "	https://autoxml.4px.tech/export/d543e4c5c8714c98785e0a7ab96623aa.xml"
    },
    {
        address: "Ульяновск",
        brand: "Tenet",
        link: "	https://autoxml.4px.tech/export/19d699cb6feb30a02139c312a1777eb3.xml"
    },
    {
        address: "Ульяновск",
        brand: "Chery",
        link: "	https://autoxml.4px.tech/export/67eb5964a6693a509457608add12da6d.xml"
    },
    {
        address: "Уфа",
        brand: "Belgee",
        link: "	https://autoxml.4px.tech/export/da48bb813a82b363dd254cbe7067e563.xml"
    },
    // {
    //     address: "Самара",
    //     brand: "Solaris",
    //     link: "	https://autoxml.4px.tech/export/ac99d7fdcaf5b18cd116aaff57c23179.xml"
    // },
    {
        address: "Самара",
        brand: "KGM",
        link: "	https://autoxml.4px.tech/export/b2b8ea881378794c8112b788ebbab678.xml"
    },
    {
        address: "Казань",
        brand: "Tenet Plus",
        link: "	https://autoxml.4px.tech/export/ff08a96c85d6778a391162d993cc1059.xml"
    },
    {
        address: "Уфа",
        brand: "Solaris",
        link: "	https://autoxml.4px.tech/export/5f5a1326c5d02099b58525bf1a116206.xml"
    },
    // {
    //     address: "Казань Горьковское шоссе (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/f88011676fb4ac962718da8b856911e9.xml"
    // },
    // {
    //     address: "Казань Проспект (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/8b953c2477a2b70e28f24004de65fba5.xml"
    // },
    // {
    //     address: "Казань Ямашева (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/e2bb0e9b7d0e2ccf69bce978f466d462.xml"
    // },
    // {address: "Нижнекамск Votour", link: "	empty	"},
    // {address: "Набережные Челны Votour", link: "	empty	"},
    // {address: "Набережные Челны КоммТранс", link: "	empty	"},
    // {
    //     address: "НВП",
    //     link: "	https://autoxml.4px.tech/export/0daa8f5d089dbe6032d47bc520f26ffb.xml"
    // },
    // {
    //     address: "Альметьевск",
    //     brand: "Haval PRO",
    //     link: "	https://autoxml.4px.tech/export/50c16f74d4d89498be95c4b61a8b022c.xml"
    // },
    {
        address: "Нижнекамск",
        brand: "Haval",
        link: "	https://autoxml.4px.tech/export/65c14a834c64491f8a3813cb1e294321.xml"
    },
    {
        address: "Набережные Челны",
        brand: "Tenet",
        link: "	https://autoxml.4px.tech/export/197ce7419dfd925dfec42a137682fdf0.xml"
    },
    {
        address: "Уфа",
        brand: "Tenet Plus",
        link: "	https://autoxml.4px.tech/export/f83b46cefccbb054e01c0798316d1af5.xml"
    },
    {
        address: "Нижний Тагил",
        brand: "Solaris",
        link: "	https://autoxml.4px.tech/export/996b241b99d3e266ab84f613e9a39821.xml"
    },
    {
        address: "Нижний Тагил",
        brand: "Lada",
        link: "	https://autoxml.4px.tech/export/4ac118d8a0c6781841e26d1c1de444f8.xml"
    },
    {
        address: "Казань",
        brand: "Solaris",
        link: "	https://autoxml.4px.tech/export/d1f0c4d8f9b404ec25942eefe5ce80ae.xml"
    },
    {
        address: "Казань",
        brand: "Jetour",
        link: "	https://autoxml.4px.tech/export/02af0244cf24306729a661e3c9b5c960.xml"
    },
    {
        address: "Нижнекамск",
        brand: "Solaris",
        link: "	https://autoxml.4px.tech/export/7cafd56468a7bbb8875206c3689e59f5.xml"
    },
    {
        address: "Набережные Челны",
        brand: "Solaris",
        link: "	https://autoxml.4px.tech/export/33ccf0bf8b0bb3972e0d4d9def798aa2.xml"
    },
    // {
    //     address: "Нижний Тагил (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/5a205ff945d443c67ca7bc30f22812fb.xml"
    // },
    // {
    //     address: "Самара (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/768e30b3eb5f3038a40ca3bb0378712f.xml"
    // },
    // {
    //     address: "Ульяновск (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/c5af7a9a9ed60278c2890a1cc5ad4a13.xml"
    // },
    // {
    //     address: "Уфа (с пробегом)",
    //     link: "	https://autoxml.4px.tech/export/2ad21b4f576f31f96e75fe96f7466d66.xml"
    // },
    {
        address: "Казань",
        brand: "Votour",
        link: "	https://autoxml.4px.tech/export/7fcc3474904859c9edb796945603c658.xml"
    }]


export let xmlNewCarsUrls_forDev = [
    {
        address: "Набережные Челны",
        brand: "Jetour",
        link: "	https://autoxml.4px.tech/export/902afe503a8d7b30a30fcd9170fcbdde.xml"
    },
]

export let xmlUrls_forDev = [
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/alfa-trade.xml',
    'https://export.cartat.ru/avtoset_upload/Avtoset_new/AlfaAvto5_Tver.xml',
];
export let xmlNames_forDev = xmlUrls_forDev.map(el => el.slice(52))

export function getTime() {
    return new Date().toLocaleDateString('ru') + ' ' + new Date().toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit"
    }) + ' '
}

export {transliterate} from './shared/transliterate.js'

// чтобы привязать динамические сслыки к html прямо на сервере
export let manifest_links = {}
export function set_manifest(val) {
    manifest_links = val
}

// хеши ассетов меняются после каждого билда, поэтому манифест перечитываем при изменении файла
const MANIFEST_PATH = path.join(FRONT_DIR, '.vite/manifest.json')
let manifestMtime = -1
export function refreshManifest() {
    try {
        const {mtimeMs} = fs.statSync(MANIFEST_PATH)
        if (mtimeMs === manifestMtime) return manifest_links
        manifest_links = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf-8'))
        manifestMtime = mtimeMs
    } catch (error) {
        console.error('Vite manifest:', error.message)
    }
    return manifest_links
}

export const RussianBrandsRus = ['ВАЗ (LADA)', 'ЗАЗ', 'УАЗ', 'ИЖ', 'Богдан', 'ГАЗ', 'Атом', 'Москвич', 'ЛуАЗ', 'ВИС', 'ЗиС']
export const RussianBrandsLat = ['VAZ(LADA)', 'ZAZ', 'UAZ', 'IZH', 'Bogdan', 'GAZ', 'Atom', 'Moskvich', 'Luaz', 'VIS', 'ZiS']
export let reportAboutUpdate = '' // сюда собрать и отправить отчет одним письмом
export function addReportAboutUpdate(val) {
    if (!val) reportAboutUpdate = ''
    reportAboutUpdate += val
}

// _newAutoIDS.js: новый формат {generatedAt, ids}, старый — просто массив id
export const NEW_AUTO_IDS_TTL_MS = 24 * 60 * 60 * 1000

export const getNewAutoIds = (data) => {
    if (Array.isArray(data)) return data
    return Array.isArray(data?.ids) ? data.ids : []
}

// свежесть по timestamp внутри файла (не зависит от TZ), для старого формата — по mtime
export const isFreshNewAutoIds = (data, mtimeMs) => {
    const updatedAt = Array.isArray(data) ? mtimeMs : Date.parse(data?.generatedAt)
    return Number.isFinite(updatedAt) && Date.now() - updatedAt <= NEW_AUTO_IDS_TTL_MS
}
export const isToday = (date) => { // для определения даты изменения файла, забираем до 6:45 следующего дня
    const today = new Date();
    return date.toDateString() === today.toDateString();
};