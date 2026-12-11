import {carLinkId, catalogSlug} from "../../shared/catalogUrls.js";
import {ensureDescriptionColumn, ensureOldColumn} from "./_ensureOldColumn.js";

async function deleteFromTableIfExists(db, tableName) {
    const result = await db.get(`SELECT name
                                 FROM sqlite_master
                                 WHERE type = 'table'
                                   AND name = '${tableName}'`);

    if (result) {
        await db.exec(`DELETE
                       FROM ${tableName};`);
    } else {
        console.log(`Table ${tableName} does not exist, skipping...`);
    }
}

async function copyTableData(db, sourceTable, targetTable, where = '') {
    // Check if source table exists
    const sourceExists = await db.get(`SELECT name FROM sqlite_master WHERE type='table' AND name='${sourceTable}'`);

    if (!sourceExists) {
        throw new Error(`Source table ${sourceTable} does not exist`);
    }

    // Get all data from source table
    const sourceData = await db.all(`SELECT * FROM ${sourceTable} ${where}`);

    if (!sourceData.length) return 0;

    // Build the column list dynamically
    const columns = Object.keys(sourceData[0]).join(', ');

    // Prepare placeholders for the INSERT statement
    const placeholders = Array(Object.keys(sourceData[0]).length).fill('?').join(', ');

    // Create INSERT statement
    const insertSql = `INSERT INTO ${targetTable} (${columns}) VALUES (${placeholders})`;

    // Insert all rows
    for (const row of sourceData) {
        const values = Object.values(row);
        await db.run(insertSql, values);
    }

    return sourceData.length;
}

async function makeLinkid(db) {
    // ссылка строится общим правилом: у б/у «год-город-цена-пробег»,
    // у новых «год-город-цена-new-vin» (иначе пробег 0 даёт одинаковые адреса)
    const rows = await db.all(`SELECT id,
                                      prop_year,
                                      prop_city,
                                      price,
                                      prop_milleage,
                                      prop_VIN,
                                      COALESCE(old, 1) AS old
                               FROM a_car
                               ORDER BY id`);
    const used = new Set()
    for (const row of rows) {
        let linkId = carLinkId({
            year: row.prop_year,
            city: row.prop_city,
            price: row.price,
            mileage: row.prop_milleage,
            old: row.old,
            vin: row.prop_VIN,
            id: row.id,
        })
        // один VIN в двух объявлениях: второму оставляем адрес со своим id
        if (used.has(linkId)) linkId += '-' + catalogSlug(row.id)
        used.add(linkId)

        await db.run(`UPDATE a_car SET prop_guarantee = ? WHERE id = ?`, [linkId, row.id]);
    }
}

export async function _publicBD(db) {
    // публикация в одной транзакции: при ошибке старая витрина остаётся нетронутой
    await db.exec('BEGIN')
    try {
        await deleteFromTableIfExists(db, 'a_car');
        await deleteFromTableIfExists(db, 'a_section');

        // Create a_car table if it doesn't exist (matching cars_table structure)
        // language=SQLite
        await db.exec(`
            CREATE TABLE IF NOT EXISTS a_car
            (
                id                     TEXT PRIMARY KEY,
                prop_guarantee         TEXT,
                name                   TEXT,
                section                TEXT,
                price                  REAL,
                prop_milleage          INTEGER,
                prop_year              INTEGER,
                prop_color             TEXT,
                prop_engine_capacity   REAL,
                prop_engine_type       TEXT,
                prop_power             INTEGER,
                prop_transmission_type TEXT,
                prop_drive             TEXT,
                prop_body_type         TEXT,
                prop_steering_wheel    TEXT,
                prop_address           TEXT,
                prop_options           TEXT,
                prop_description       TEXT,
                prop_city              TEXT,
                prop_brand             TEXT,
                prop_model             TEXT,
                prop_VIN               TEXT,
                images                 TEXT,
                old                    INTEGER DEFAULT 1
            )
        `);

        await ensureOldColumn(db, 'a_car')
        await ensureDescriptionColumn(db, 'a_car')

        // Create a_section table if it doesn't exist (matching sections_table structure)
        // language=SQLite
        await db.exec(`
            CREATE TABLE IF NOT EXISTS a_section
            (
                id       TEXT PRIMARY KEY,
                parentId TEXT,
                Brand    TEXT,
                Model    TEXT
            )
        `);

        // публикуем все авто: у новых ссылка отличается сегментом new-vin (makeLinkid),
        // поэтому совпадения адресов «год-город-цена-0км» больше нет
        const copiedCars = await copyTableData(db, 'cars_table', 'a_car');

        // Copy data from sections_table to a_section
        await copyTableData(db, 'sections_table', 'a_section');

        // публикуем только если скопировалось всё
        const publicCars = await db.get('SELECT COUNT(*) AS count FROM a_car');
        if (publicCars.count !== copiedCars) {
            throw new Error(`Опубликовано ${publicCars.count} из ${copiedCars} авто`);
        }

        await makeLinkid(db)
        await db.exec('COMMIT')

        return `успешно, авто: ${copiedCars}`
    } catch (error) {
        await db.exec('ROLLBACK')
        throw error
    }
}