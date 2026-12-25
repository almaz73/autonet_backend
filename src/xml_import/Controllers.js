import ImportService from "./ImportService.js";
import A_section from "../API/A_section.js";
import A_car from "../API/A_car.js";
import GetListService from "../API/GetListService.js";
import PhotoPrepareService from './PreparePhotoService.js';
import PrepareXMLService from "./PrepareXMLService.js";
import PreparePhotoService from "./PreparePhotoService.js";
import {Worker} from 'worker_threads';
import {transliterate, Version} from "../constants.js";

const BRAND_REDIRECT_TTL = 5 * 60 * 60 * 1000

class Controllers {
    async test(req, res) {
        try {
            console.log(`   ⚡ test ⚡ test ⚡ Есть связь с сервером !!! ${Version}`)
            res.json(` ⚡ ⚡ ⚡ Есть связь с сервером!!! ⚡ ⚡ ⚡ ${Version}. Текущий NODE_EN ${process.env.NODE_ENV}`);
        } catch (error) {
            console.error('Ошибка сервера:', error);
            res.status(500).json({
                success: false,
                error: error.message
            });
        }
    }

    //  async workerImportXML(req, res) {
    //     try {
    //         // Store the response data to build a report
    //         let responseData = null;
    //         let hasCompleted = false;
    //
    //         const worker = new Worker('./src/worker_old/ImportXMLWorker.js');
    //
    //         worker.on('message', (message) => {
    //             // console.log('!!!! Worker message:', message);
    //             responseData = message;
    //
    //             // Only send response if worker has completed successfully
    //             if (message.status === 'COMPLETE' && !hasCompleted) {
    //                 hasCompleted = true;
    //                 try {
    //                     res.json({
    //                         success: true,
    //                         message: 'Параллельный поток ОБНОВЛЕНИЯ БАЗ ИЗ ХМЛ завершился',
    //                         data: message.message
    //                     });
    //                 } catch (e) {
    //                     return message.message
    //                 }
    //             }
    //         });
    //
    //         worker.on('error', (error) => {
    //             console.error('Worker error:', error);
    //             if (!hasCompleted) {
    //                 hasCompleted = true;
    //                 res.status(500).json({
    //                     success: false,
    //                     error: error.message,
    //                     message: 'Worker error occurred'
    //                 });
    //             }
    //         });
    //
    //         worker.on('exit', (code) => {
    //             if (code !== 0 && !hasCompleted) {
    //                 hasCompleted = true;
    //                 res.status(500).json({
    //                     success: false,
    //                     error: `Worker stopped with exit code ${code}`,
    //                     message: `Worker stopped with exit code ${code}`
    //                 });
    //             } else if (code === 0 && !hasCompleted && responseData) {
    //                 // In case COMPLETE message wasn't received but worker exited normally
    //                 hasCompleted = true;
    //                 res.json({
    //                     success: true,
    //                     message: 'Параллельный поток ОБНОВЛЕНИЯ БАЗ ИЗ ХМЛ завершился',
    //                     data: responseData.message
    //                 });
    //             }
    //         });
    //
    //     } catch (error) {
    //         console.error('Ошибка запуска воркера:', error);
    //         res.status(500).json({
    //             success: false,
    //             error: error.message
    //         });
    //     }
    // }

    async importXML(req, res) {
        console.log('  import XML ⚡ start ⚡ start ⚡ start ⚡ start ⚡ start ⚡')
        try {
            const result = await ImportService.importXmlData(global.db);
            res.json(' БАЗА ОБНОВЛЕНА ' + result);
        } catch (error) {
            console.error('Ошибка импорта XML:', error);
            res.status(500).json({
                success: false,
                error: error.message
            });
        }
    }


    async getList(req, res) {
        try {
            const list = await GetListService.getList(req.query)
            res.json(list);
        } catch (error) {
            console.error('Error getList:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getListCount(req, res) {
        try {
            const count = await GetListService.getListCount(req.query)
            res.json(count);
        } catch (error) {
            console.error('Error getListCount:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getSpecials(req, res) {
        try {
            const list = await GetListService.getSpecials(req.query.city)
            res.json(list);
        } catch (error) {
            console.error('Error getSpecials:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getLatestCarArrivials(req, res) {
        try {
            const list = await A_car.getLatestCarArrivials(req.query.page, req.query.city, req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getLatestCarArrivials:', error);
            res.status(500).json({error: error.message});
        }
    }


    async getAutoByParams(req, res) {
        try {
            const {brand, model, linkId, isSmallPhoto} = req.query;
            const list = await A_car.getAutoByParams(brand, model, linkId, isSmallPhoto)
            res.json(list);
        } catch (error) {
            console.error('Error getAutoByParams:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getCarCount(req, res) {
        try {
            const list = await A_car.getCarCount()
            res.json(list);
        } catch (error) {
            console.error('Error getCarCount:', error);
            res.status(500).json({error: error.message});
        }
    }

    // какие авто из списка сравнения ещё есть в каталоге, остальные считаем удалёнными
    async getExistingCarIds(req, res) {
        try {
            const ids = String(req.query.ids || '')
                .split(',')
                .map((value) => value.trim())
                .filter((value) => /^[0-9a-z-]{8,64}$/i.test(value))
            res.json({ids: await A_car.getExistingCarIds([...new Set(ids)].slice(0, 50))});
        } catch (error) {
            console.error('Error getExistingCarIds:', error);
            res.status(500).json({error: error.message});
        }
    }


    // async getBrandList(req, res) {
    //     try {
    //         const list = await A_section.getBrandList()
    //         res.json(list);
    //     } catch (error) {
    //         console.error('Error getBrandList:', error);
    //         res.status(500).json({error: error.message});
    //     }
    // }

    async getListBrands() {
        return await A_section.getBrandList()
    }

    listBrands = []
    brandsLoadedAt = 0
    brandsPending = null

    brandSlug(name) {
        return transliterate(String(name ?? ''))
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
    }

    async loadListBrandsForRedirect() {
        if (this.listBrands.length && Date.now() - this.brandsLoadedAt < BRAND_REDIRECT_TTL) {
            return this.listBrands
        }
        if (!this.brandsPending) {
            const pending = this.getListBrands()
                .then(items => {
                    const brands = items
                        .map(item => String(item.name ?? '').toUpperCase())
                        .filter(Boolean)
                    if (brands.length) {
                        this.listBrands = brands
                        this.brandsLoadedAt = Date.now()
                    }
                    return brands
                })
                .finally(() => {
                    if (this.brandsPending === pending) this.brandsPending = null
                })
            this.brandsPending = pending
        }
        return this.brandsPending
    }

    async redirectBrand(val, res) {
        let brands
        try {
            brands = await this.loadListBrandsForRedirect()
        } catch (error) {
            console.error('Error loading brands for redirect:', error.message)
            return false
        }

        let brand = brands.find(el => val.toUpperCase().includes(el))
        if (brand) {
            res.redirect(301, `/cars/${this.brandSlug(brand)}`)
            return true
        }

        if (val.toUpperCase().includes('CARS')) {
            res.redirect(301, `/cars`)
            return true
        }
        return false
    }

    // модели марки для комбобокса: в срезе типа остаются только модели, где есть такие авто
    async getModelList(req, res) {
        try {
            const autoType = req.query.autoType === 'new' || req.query.autoType === 'used' ? req.query.autoType : ''
            let brand = String(req.query.brand || '')
            const brandId = req.query.brandId
            if (!brand && brandId) {
                const section = await A_car.getSectionInfo(brandId)
                brand = section && section.brand || ''
            }
            if (!brand) return res.json(brandId ? await A_section.getModelList(brandId) : [])

            const [models, sections] = await Promise.all([
                A_car.getModelCounts(brand),
                brandId ? A_section.getModelList(brandId) : Promise.resolve([])
            ])
            // раздел каталога нужен для фильтра по section; у авто из фидов новых его нет —
            // такую модель фильтруем по названию, поэтому id может быть null
            const sectionIds = new Map(sections.map(el => [String(el.name).toUpperCase(), el.id]))
            const countKey = autoType === 'new' ? 'newCount' : autoType === 'used' ? 'usedCount' : 'count'

            res.json(models
                .filter(row => (Number(row[countKey]) || 0) > 0)
                .sort((a, b) => (Number(b[countKey]) || 0) - (Number(a[countKey]) || 0))
                .map(row => ({
                    id: sectionIds.get(String(row.model).toUpperCase()) || null,
                    name: row.model
                })))
        } catch (error) {
            console.error('Error getModelList:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getFilterData(req, res) {
        try {
            const autoType = req.query.autoType === 'new' || req.query.autoType === 'used' ? req.query.autoType : ''
            const [carCount, cities, gearboxTypes, engineTypes, driveTypes, wheelTypes, bodyTypes, colors] = await Promise.all([
                A_car.getCarCount(),
                A_car.getCitiesFromACar(autoType),
                A_car.getGearboxTypes(autoType),
                A_car.getEngineTypes(autoType),
                A_car.getDriveTypes(autoType),
                A_car.getWheelTypes(autoType),
                A_car.getBodyTypes(autoType),
                A_car.getColorList(autoType),
            ])
            res.json({carCount, cities, gearboxTypes, engineTypes, driveTypes, wheelTypes, bodyTypes, colors})
        } catch (error) {
            console.error('Error getFilterData:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getCities(req, res) {
        try {
            const list = await A_car.getCitiesFromACar(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getCities:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getGearboxTypes(req, res) {
        try {
            const list = await A_car.getGearboxTypes(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getGearboxTypes:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getEngineTypes(req, res) {
        try {
            const list = await A_car.getEngineTypes(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getting cars:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getDriveTypes(req, res) {
        try {
            const list = await A_car.getDriveTypes(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getDriveTypes:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getWheelTypes(req, res) {
        try {
            const list = await A_car.getWheelTypes(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error ggetWheelTypes:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getBodyTypes(req, res) {
        try {
            const list = await A_car.getBodyTypes(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getBodyTypes:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getColorList(req, res) {
        try {
            const list = await A_car.getColorList(req.query.autoType)
            res.json(list);
        } catch (error) {
            console.error('Error getColorList:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getYearGap(req, res) {
        try {
            const list = await A_car.getYearGap()
            res.json(list);
        } catch (error) {
            console.error('Error getYearGap:', error);
            res.status(500).json({error: error.message});
        }
    }

    async postEmail(req, res) {
        try {
            const receivedData = req.body; // Данные находятся в req.body

            let result = await transporter.sendMail({
                from: 'autoset_info@cartat.ru',
                to: 'a.fayzrakhmanov@cartat.ru, ',
                subject: receivedDataTypes[receivedData.type],
                html:
                    'This <i>message</i> was sent from <strong>Node.js</strong> server.',
            });

            // Отправка ответа клиенту
            res.status(200).json({
                message: 'Данные успешно получены',
                data: result
            });
        } catch (error) {
            console.error('Error postEmail:', error);
            res.status(500).json({error: error.message});
        }

    }

    async postEmailWithAttachement(req, res) {
        try {
            // Check if file was uploaded
            if (!req.file) {
                return res.status(400).json({
                    error: 'No file uploaded'
                });
            }

            // Log file information
            console.log('File info:', {
                originalName: req.file.originalname,
                size: req.file.size,
                mimetype: req.file.mimetype
            });

            const receivedData = req.body;
            console.log('Received data:', receivedData);

            // Prepare email with attachment
            let mailOptions = {
                from: 'autoset_info@cartat.ru',
                to: 'info@cartat.ru',
                subject: receivedData.subject || 'Email with attachment',
                text: receivedData.text || 'Email with attachment',
                html: receivedData.html || '<p>Email with attachment</p>',
                attachments: [
                    {
                        filename: req.file.originalname,
                        content: req.file.buffer,
                        contentType: req.file.mimetype
                    }
                ]
            };

            // Send email with attachment
            let result = await transporter.sendMail(mailOptions);

            // Send response to client
            res.status(200).json({
                message: 'Email with attachment sent successfully',
                data: {
                    fileInfo: {
                        originalName: req.file.originalname,
                        size: req.file.size,
                        mimetype: req.file.mimetype
                    },
                    emailResult: result
                }
            });
        } catch (error) {
            console.error('Error postEmailWithAttachement:', error);

            // Handle specific multer errors
            if (error.code === 'LIMIT_FILE_SIZE') {
                return res.status(400).json({
                    error: 'File too large. Maximum size is 10MB.'
                });
            }

            if (error.code === 'LIMIT_UNEXPECTED_FILE') {
                return res.status(400).json({
                    error: 'Unexpected file field. Expected field name is "file".'
                });
            }

            res.status(500).json({error: error.message});
        }
    }

    async getImageLinksCount(req, res) {
        console.log('⚡ Сосчитаем общее количество фоток')
        try {
            const list = await A_car.getImageLinksCount()
            res.json(list);
        } catch (error) {
            console.error('Error getImageLinksCount:', error);
            res.status(500).json({error: error.message});
        }
    }

    async uploadAllPhotos(req, res) {
        console.log('🐾🐾🐾 Дозаполнение фоток... ☄☄☄ Этот метод переносит все существующие ссылки в фотки ☄☄☄')
        try {
            await PhotoPrepareService.uploadAllPhotos()
            res.json('Фотки скопипрованы с оптимизацией');
        } catch (error) {
            console.error('Error uploadAllPhotos:', error);
            res.status(500).json({error: error.message});
        }
    }

    async checkDuplicateVINs(req, res) {
        console.log('⚡ Есть ли дубликаты VIN ?...')
        try {
            let list = await A_car.checkDuplicateVINs()
            console.log('⚡ ' + list)
            res.json(list);
        } catch (error) {
            console.error('Error checkDuplicateVINs:', error);
            res.status(500).json({error: error.message});
        }
    }

    async saveXmlFilesToPublic(req, res) {
        console.log('⚡ Сохраним XML к себе ...')
        try {
            let list = await PrepareXMLService.saveXmlFilesToPublic()
            res.json(list);
        } catch (error) {
            console.error('Error saveXmlFilesToPublic:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getOldPhotoToDelete(req, res) {
        try {
            let list = await PrepareXMLService.getOldPhotoToDelete()
            res.json(list);
        } catch (error) {
            console.error('Error getOldPhotoToDelete:', error);
            res.status(500).json({error: error.message});
        }
    }

    async getListExistPhoto(req, res) {
        try {
            let list = await PrepareXMLService.getListExistPhoto()
            res.json(list);
        } catch (error) {
            console.error('Error getListExistPhoto:', error);
            res.status(500).json({error: error.message});
        }
    }

    async unnecessaryPhoto(req, res) {
        try {
            let list = await PreparePhotoService.unnecessaryPhoto()
            res.json(list);
        } catch (error) {
            console.error('Error getListExistPhoto:', error);
            res.status(500).json({error: error.message});
        }
    }


}
const controllers = new Controllers()

export function resetBrandRedirectCache() {
    controllers.listBrands = []
    controllers.brandsLoadedAt = 0
    controllers.brandsPending = null
}

export default controllers;