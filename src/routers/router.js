import Router from 'express'
import Controllers from "../xml_import/Controllers.js";
import Post from '../post/Post.js'
import {emailRateLimit, validateEmailRequest, validateEmailAttachment} from '../post/emailProtection.js'
import {issueCaptcha, verifyCaptcha, requireCaptcha} from '../post/captcha.js'
import multer from "multer";
import {getActiveBanners, getMainBanners} from '../clientBaza/promo/generationPagesForPromo.js'
import {getDealers} from '../clientBaza/dealers/dealersDAO.js'
import {saveSiteReview, siteReviewRateLimit} from '../reviews/siteReviews.js'
import {createSubscription} from '../subscriptions/subscriptions.js'

const router = new Router()

// Configure multer for file uploads with appropriate limits
class MulterConfig {
    static getUpload() {
        //Use memory storage for file uploads
        const storage = multer.memoryStorage();

        // Allow all file types
        const fileFilter = (req, file, cb) => {
            cb(null, true);
        };

        // Set file size limits
        const limits = {
            fileSize: 5 * 1024 * 1024, // 5MB limit
            fieldSize: 10 * 1024 * 1024, // 10MB field size
            fields: 10, // Max number of non-file fields
            parts: 100 // Max number of parts (files + fields)
        };

        // Configuremulter
        return multer({
            storage: storage,
            fileFilter: fileFilter,
            limits: limits
        });
    }
}

const upload = MulterConfig.getUpload();


const API_CACHE_RULES = {
    '/getList': 'public, max-age=60, stale-while-revalidate=300',
    '/getListCount': 'public, max-age=300, stale-while-revalidate=3600',
    '/getSpecials': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getLatestCarArrivials': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getAutoByParams': 'public, max-age=300, stale-while-revalidate=3600',
    '/getCarCount': 'public, max-age=300, stale-while-revalidate=3600',
    '/getModelList': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getCities': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getGearboxTypes': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getEngineTypes': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getDriveTypes': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getWheelTypes': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getBodyTypes': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getColorList': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getYearGap': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getExistingCarIds': 'public, max-age=60, stale-while-revalidate=300',
    '/getFilterData': 'public, max-age=3600, stale-while-revalidate=86400',
    '/getMainBanners': 'public, max-age=30, stale-while-revalidate=120',
    '/getActiveBanners': 'public, max-age=30, stale-while-revalidate=120',
    '/getDealers': 'public, max-age=300, stale-while-revalidate=3600',
}

router.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next()
    const cacheControl = API_CACHE_RULES[req.path]
    if (!cacheControl) return next()
    res.vary('Accept-Encoding')
    // ошибки не должны попадать в HTTP-кэш браузера и прокси
    const originalSend = res.send
    res.send = function (body) {
        if (this.statusCode >= 200 && this.statusCode < 400) this.setHeader('Cache-Control', cacheControl)
        else this.removeHeader('Cache-Control')
        return originalSend.call(this, body)
    }
    next()
})

router.get('/getList', Controllers.getList)
router.get('/getListCount', Controllers.getListCount) // только totalCount по тем же фильтрам (счётчик на главной)
router.get('/getSpecials', Controllers.getSpecials) // Специальные предложения, по городу, их 5 последних в диапазоне цен от 400 до 800 тыс. руб. (для главной страницы)
router.get('/getLatestCarArrivials', Controllers.getLatestCarArrivials) // Свежие поступления авто с пробегом
router.get('/getAutoByParams', Controllers.getAutoByParams)
router.get('/getCarCount', Controllers.getCarCount) // вместо getBrandList можно использовать
// router.get('/getBrandList', Controllers.getBrandList)
router.get('/getFilterData', Controllers.getFilterData) // справочники фильтра одним запросом
router.get('/getModelList', Controllers.getModelList)
router.get('/getCities', Controllers.getCities)
router.get('/getGearboxTypes', Controllers.getGearboxTypes)
router.get('/getEngineTypes', Controllers.getEngineTypes)
router.get('/getDriveTypes', Controllers.getDriveTypes)
router.get('/getWheelTypes', Controllers.getWheelTypes)
router.get('/getBodyTypes', Controllers.getBodyTypes)
router.get('/getColorList', Controllers.getColorList)
router.get('/getYearGap', Controllers.getYearGap)
router.get('/getExistingCarIds', Controllers.getExistingCarIds) // живые авто из списка сравнения

// Почтовые формы: лимит по IP ставим до multer, чтобы спам не занимал память загрузкой файла
// капча серверная: сдвиг выдаёт /api/captcha, без токена письмо не уходит
router.get('/captcha', issueCaptcha)
router.post('/captcha/verify', verifyCaptcha)
router.post('/postEmail', emailRateLimit, validateEmailRequest, requireCaptcha, Post.postEmailYa)
router.post('/postEmailWithAttachement', emailRateLimit, upload.single('file'), validateEmailAttachment, requireCaptcha, Post.postEmailWithAttachementYa)
router.post('/postReview', siteReviewRateLimit, requireCaptcha, async (req, res) => {
    try {
        const result = await saveSiteReview(req.body)
        if (result.error) return res.status(400).json({error: result.error})
        res.status(200).json({message: 'Спасибо! Ваш отзыв принят, будет опубликован после модерации'})
    } catch (error) {
        console.error('Error postReview:', error)
        res.status(500).json({error: 'Не удалось сохранить отзыв'})
    }
})
// Подписка на e-mail по сохранённому фильтру: капча и лимит писем — как у остальных форм
router.post('/subscription', emailRateLimit, requireCaptcha, async (req, res) => {
    try {
        const result = await createSubscription(req.body)
        if (result.error) return res.status(400).json({error: result.error})
        res.status(200).json({message: result.message})
    } catch (error) {
        console.error('Error subscription:', error)
        res.status(500).json({error: 'Не удалось оформить подписку'})
    }
})
router.get('/getMainBanners', getMainBanners) // баннеры карусели на главном
router.get('/getActiveBanners', getActiveBanners) // все активные промо-баннеры
router.get('/getDealers', getDealers) // дилерские центры для карты на главной


router.get('/test', Controllers.test)
// Служебные эндпоинты /import-xml и /unnecessaryPhoto удалены: обновление сайта
// и чистка файлов выполняются только через new_build/neatCombine.js, а не по HTTP.
// router.get('/saveXmlFilesToPublic', Controllers.saveXmlFilesToPublic) // сохраняем xml к себе
// router.get('/checkDuplicateVINs', Controllers.checkDuplicateVINs) // нет ли повторяющихся VIN
// router.get('/getImageLinksCount', Controllers.getImageLinksCount) // общее количество ссылок на изображения в базе данных.
// router.get('/getOldPhotoToDelete', Controllers.getOldPhotoToDelete) // чтобы найти старые фотки
// router.get('/getListExistPhoto', Controllers.getListExistPhoto) // получить список фоток из папки с файлами

// router.get('/worker-import-xml', Controllers.workerImportXML) //в неблокирующем отдельном потоке, Обновления БАЗ
// router.get('/uploadAllPhotos', Controllers.uploadAllPhotos) // Это можно фоново запускать, чтобы все ссылки превратить в оптимизированные фотки.


/*
 // Интервал цен
    router.get('/getPriceGap', Controllers.getPriceGap)

 // Получение максимального объема двигателей из всех автомобилей
    router.get('/getMaxEngineCapacity', Controllers.getMaxEngineCapacity)

 // Почта
    router.post('/email/postEmail', Controllers.postEmail)

 // Почта с прикрепленным файлом
    router.post('/email/postEmailWithAttachement', Controllers.postEmailWithAttachement)
*/

export default router;