import {FolderXML, isLocal, xmlNames, xmlNames_forDev} from "../../constants.js";
import path from "path";
import fs from "fs";
import {fileURLToPath} from "url";
import {parseString} from "xml2js";
import {ensureOldColumn} from "./_ensureOldColumn.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const XML_DIR = path.join(__dirname, '../../..', FolderXML)

export async function _parseXMLToBD(db) {
    await ensureOldColumn(db)
    let countCars = 0
    let ARR = xmlNames
    if (isLocal) ARR = xmlNames_forDev
    if (isLocal) console.log('!!!! xmlNames_forDev = ',xmlNames_forDev)

    for (const xmlName of ARR) {
        let xmlData = '';
        const filePath = path.join(XML_DIR, xmlName);
        const fileContent = fs.readFileSync(filePath, 'utf8');
        xmlData += fileContent; // Combine all XML files content

        countCars += await new Promise((resolve, reject) => {
            parseString(xmlData, {
                explicitArray: false,
                ignoreAttrs: false
            }, (err, result) => {
                if (err) {
                    console.error('Error parsing XML:', err);
                    reject(err);
                    return 'Error parsing XML:' + err;
                }
                
                return processXmlData(result, db)
                    .then(resolve)
                    .catch(reject);
            });
        });

    }

    return ` В БД ${countCars} автомобиля`
}

async function processXmlData(parsedData, db) {
    let sectionsCount = 0;
    let carsCount = 0;

    if (!parsedData.catalog) throw new Error('Неизвестный формат XML: нет узла <catalog>');

    // Process sections
    if (parsedData.catalog.sections && parsedData.catalog.sections.section) {
        const sections = Array.isArray(parsedData.catalog.sections.section)
            ? parsedData.catalog.sections.section
            : [parsedData.catalog.sections.section];

        sectionsCount = await insertSections(sections, db);
    }

    // Process cars
    if (parsedData.catalog.cars && parsedData.catalog.cars.car) {
        const cars = Array.isArray(parsedData.catalog.cars.car)
            ? parsedData.catalog.cars.car
            : [parsedData.catalog.cars.car];

        // справочник секций нужен до вставки авто: у части карточек нет тегов Марка/Модель,
        // их берём из секции
        await processSections(db)
        carsCount = await insertCars(cars, db);
    }

    if (!carsCount) throw new Error(`В XML не найдено автомобилей (секций: ${sectionsCount})`);

    return carsCount;
}

async function processSections(db) {
    try {
        // Get all sections from the database
        // language=SQLite
        const sections = await db.all('SELECT * FROM sections');

        // Parse the JSON data for each section
        const parsedSections = sections.map(section => ({
            ...section,
            data: JSON.parse(section.data)
        }));

        // Create a new table for sections with id, parentId, Brand, Model
        // language=SQLite
        await db.exec(`
            CREATE TABLE IF NOT EXISTS sections_table
            (
                id       TEXT PRIMARY KEY,
                parentId TEXT,
                Brand    TEXT,
                Model    TEXT
            )
        `);

        // Process sections and their potential subsections recursively
        await processSectionRecursive(parsedSections, db, '');

        // Get the processed data
        // language=SQLite
        const processedData = await db.all('SELECT * FROM sections_table');
        return {
            success: true,
            message: 'Sections processed successfully into sections_table',
            count: processedData.length,
            data: processedData
        };
    } catch (error) {
        console.error('Error processing sections:', error);
        throw error;
    }
}

async function insertSections(sections, db) {
    let insertedCount = 0;
    for (const section of sections) {
        try {
            //Convert the section object to a JSON string to store all fields
            const sectionData = JSON.stringify(section);

            // Check if section already exists (using a hash of the data to prevent duplicates)
            // language=SQLite
            const existingSection = await db.get(
                'SELECT id FROM sections WHERE data = ?',
                [sectionData]
            );

            if (!existingSection) {
                // language=SQLite
                await db.run(
                    'INSERT INTO sections (data) VALUES (?)',
                    [sectionData]
                );

                insertedCount++;
            } else {
                // console.log(`Skipped duplicate section: ${this.getSectionName(section)}`);
            }
        } catch (error) {
            console.error('Error inserting section:', error.message, section);
        }
    }
    return insertedCount;
}

async function processSectionRecursive(sections, db, parentInfo) {
    for (const section of sections) {
        const sectionData = section.data;

        // Extract id from the section data
        let id = '';
        if (sectionData.$ && sectionData.$.id) {
            id = extractValueClean(sectionData.$.id);
        } else if (sectionData.id && typeof sectionData.id === 'object' && sectionData.id._) {
            // Handle case where id is an object with a value
            id = extractValueClean(sectionData.id._);
        } else if (sectionData.id) {
            id = extractValueClean(sectionData.id);
        }

        // Skip if id equals 'ap_probeg'
        if (id === 'ap_probeg' || !id) continue;

        // Extract parentId - check various possible locations
        let parentId = parentInfo; // default to parentInfo passed from parent
        const attrs = sectionData.$ || {}

        parentId = attrs.parentid || attrs.parentId || attrs.parent_id || parentId;


        // Extract Brand and Model from the section data
        let Brand = '';
        let Model = '';

        if (parentId !== 'ap_probeg') Model = sectionData['_']
        else Brand = sectionData['_']


        // Insert into the new table only if we have meaningful data
        if (id && (Brand || Model)) {
            // language=SQLite
            await db.run(
                'INSERT OR REPLACE INTO sections_table (id, parentId, Brand, Model) VALUES (?, ?, ?, ?)',
                [id, parentId, Brand, Model]
            );
        }

        // Process subsections if they exist
        if (sectionData.section) {
            const subsections = Array.isArray(sectionData.section)
                ? sectionData.section
                : [sectionData.section];

            // Process each subsection recursively, passing current id as parent
            for (const subsection of subsections) {
                // Create a temporary section-like object for the subsection
                const tempSection = {data: subsection};
                await processSectionRecursive([tempSection], db, id);
            }
        }
    }
}

async function insertCars(cars, db) {
    let insertedCount = 0;
    for (const car of cars) {
        try {
            const {brand, model} = await resolveBrandModel(car, db)
            if (!brand || !model) {
                // без марки и модели у карточки получается адрес /cars///... и в каталоге она не открывается
                const name = extractValue(car, ['Наименование', 'name', 'title']) || 'без названия'
                const section = extractValue(car, ['section', 'section_id']) || '-'
                console.warn(`Пропущено авто без марки/модели: ${name} (section=${section})`)
                continue
            }

            // Convert the car object to a JSON string to store all fields
            const carData = JSON.stringify(car);

            // Check if car already exists (using a hash of the data to prevent duplicates)
            // language=SQLite
            const existingCar = await db.get(
                'SELECT id FROM cars WHERE data = ?', [carData]
            );

            if (!existingCar) {
                // language=SQLite
                await db.run(
                    'INSERT INTO cars (data) VALUES (?)',
                    [carData]
                );

                // Insert into thestructured cars_table as well
                await insertIntoCarsTable(car, db, brand, model);
                insertedCount++;
                // console.log(`Inserted car: ${getCarName(car)}`);
            } else {
                console.log(`Skipped duplicate car: ${extractValue(car, ['Наименование', 'name', 'title']) || brand + ' ' + model}`);
            }
        } catch (error) {
            console.error('Error inserting car:', error.message, car);
        }
    }

    return insertedCount;
}

// марка/модель из карточки; если фид их не прислал — из справочника секций (section -> родитель-бренд)
async function resolveBrandModel(car, db) {
    let brand = (extractValue(car, ['Марка', 'brand', 'make']) || '').trim()
    let model = (extractValue(car, ['Модель', 'model', 'car_model']) || '').trim()
    if (brand && model) return {brand, model}

    const sectionId = extractValue(car, ['section', 'section_id'])
    if (!sectionId) return {brand, model}

    const section = await db.get(
        'SELECT parentId, Brand, Model FROM sections_table WHERE id = ?', [sectionId]
    )
    if (!section) return {brand, model}

    if (!model && section.Model) model = String(section.Model).trim()
    if (!brand) {
        if (section.Brand) brand = String(section.Brand).trim()
        else if (section.parentId) {
            const parent = await db.get('SELECT Brand FROM sections_table WHERE id = ?', [section.parentId])
            if (parent?.Brand) brand = String(parent.Brand).trim()
        }
    }

    return {brand, model}
}

async function insertIntoCarsTable(car, db, brand, model) {
    // Extract values from the car object, handling nested properties
    const id = extractValue(car, ['id', 'Id', '_id']);
    const name = extractValue(car, ['Наименование', 'name', 'title', 'model']);
    const section = extractValue(car, ['section', 'section_id']);
    const price = extractNumericValue(car, ['price', 'cost']);
    const prop_milleage = extractNumericValue(car, ['Пробег', 'prop_milleage', 'mileage', 'mileage_value']);
    const prop_year = extractNumericValue(car, ['ГодВыпуска', 'year', 'production_year']);
    const prop_color = extractValue(car, ['Цвет', 'color', 'colour']);
    const prop_engine_capacity = extractNumericValue(car, ['ОбъемДвигателя', 'engine_capacity']);
    const prop_engine_type = extractValue(car, ['ТипДвигателя', 'engine_type', 'fuel_type']);
    const prop_power = extractNumericValue(car, ['Мощность', 'power']);
    const prop_transmission_type = extractValue(car, ['ТипКПП', 'transmission_type', 'gearbox']);
    const prop_drive = extractValue(car, ['Привод', 'drive', 'drive_type']);
    const prop_body_type = extractValue(car, ['ТипКузова', 'body_type', 'car_body']);
    const prop_steering_wheel = extractValue(car, ['Руль', 'steering_wheel', 'wheel_position']);
    const prop_address = extractValue(car, ['Адрес', 'address', 'location']);
    const prop_options = extractValue(car, ['Опции', 'options', 'complectation']);
    const prop_city = extractValue(car, ['Город', 'city', 'location_city']);
    const prop_brand = brand;
    const prop_model = model;
    const prop_VIN = extractValue(car, ['VIN', 'vin']);

    let images = null
    if (car && car.Images && car.Images.Image) {
        // при explicitArray: false единственная картинка приходит объектом, а не массивом
        const imageNodes = Array.isArray(car.Images.Image) ? car.Images.Image : [car.Images.Image]
        const imgArr = imageNodes.map((img) => img?.$?.url).filter(Boolean)
        if (imgArr.length) images = imgArr.join(', ')
    }

    // Insert into the structured cars_table
    // language=SQLite
    await db.run(`
        INSERT
            OR
        REPLACE
        INTO cars_table (id, name, section, price, prop_milleage, prop_year, prop_color,
                         prop_engine_capacity, prop_engine_type, prop_power, prop_transmission_type,
                         prop_drive, prop_body_type, prop_steering_wheel, prop_address, prop_options,
                         prop_city, prop_brand, prop_model, prop_VIN, images, old)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
        id, name, section, price, prop_milleage, prop_year, prop_color,
        prop_engine_capacity, prop_engine_type, prop_power, prop_transmission_type,
        prop_drive, prop_body_type, prop_steering_wheel, prop_address, prop_options,
        prop_city, prop_brand, prop_model, prop_VIN, images, 1
    ]);
}

function extractNumericValue(obj, possibleKeys) {
    for (const key of possibleKeys) {
        if (obj && obj.properties && obj.properties[key] !== undefined && obj.properties[key] !== null) {
            const value = parseFloat(obj.properties[key]);
            return isNaN(value) ? null : value;
        }

        if (obj && obj[key] !== undefined && obj[key] !== null) {
            const value = parseFloat(obj[key]);
            return isNaN(value) ? null : value;
        }
    }
    return null;
}

function extractValueClean(value) {
    if (value && typeof value === 'object' && value._) return value._.toString().trim();
    if (value && typeof value === 'object') return JSON.stringify(value);
    return value ? value.toString().trim() : '';
}
function extractValue(obj, possibleKeys) {
    for (const key of possibleKeys) {
        if (obj && obj.properties && obj.properties[key] !== undefined && obj.properties[key] !== null) {
            return String(obj.properties[key])
        }

        if (obj && obj[key] !== undefined && obj[key] !== null) {
            return String(obj[key]);
        }
    }
    return null;
}