// создание client.sqlite если нет
import { Sequelize, DataTypes } from 'sequelize';
import sqlite3 from 'sqlite3';
import path from "path";
import fs from "fs";
import {fileURLToPath} from 'url';
import {buildDealerLink} from './dealers/dealerLink.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_FILE = path.resolve(__dirname, '../../client.sqlite');

const sequelize = new Sequelize({
    dialect: 'sqlite',
    storage: DB_FILE,
    logging: false,
});

// Test the connection
sequelize.authenticate()
    .then(() => console.log('Database connection has been established successfully.'))
    .catch((error) => console.error('Unable to connect to the database:', error));


// Define User model if not already defined
const Admins = sequelize.define('Admins', {
    name: {type: DataTypes.STRING, required: true, unique: true},
    email: {type: DataTypes.STRING, required: true, unique: true},
    password: {type: DataTypes.STRING, required: true},
    role: {
        type: DataTypes.STRING,
        // матрица ролей описана в src/admin/in_admin.options.js
        enum: ['superadmin', 'admin', 'promo_manager', 'manager', 'call_center_operator'],
        defaultValue: 'manager',
        allowNull: false,
        // приводим к нижнему регистру: в старых записях встречается 'superAdmin'
        get() {
            const value = this.getDataValue('role')
            return value ? value.toLowerCase() : value
        },
        set(value) {
            this.setDataValue('role', value ? String(value).toLowerCase() : value)
        }
    }
}, {
    timestamps: false
});

const clientEmails = sequelize.define('clientEmails', {
    fio: { type: DataTypes.TEXT, allowNull: false },
    email: { type: DataTypes.TEXT, allowNull: false },
    phone: { type: DataTypes.TEXT, allowNull: false },
    created_at: { type: DataTypes.TEXT, allowNull: false },
    type_form: { type: DataTypes.TEXT, allocdwNull: false },
    city: { type: DataTypes.TEXT, allocdwNull: false },
    credit: { type: DataTypes.TEXT, allocdwNull: false },
    link: { type: DataTypes.TEXT, allocdwNull: false },
    address: { type: DataTypes.TEXT, allocdwNull: false },
}, {
    timestamps: false
});

// статьи на /news/: список и полный текст отдаются сервером из этой таблицы
const news = sequelize.define('news', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.TEXT, allowNull: false },
    title: { type: DataTypes.TEXT },
    description: { type: DataTypes.TEXT },
    announce: { type: DataTypes.TEXT },
    content: { type: DataTypes.TEXT },
    date: { type: DataTypes.DATEONLY, allowNull: false },
    url: { type: DataTypes.TEXT, allowNull: false },
    image: { type: DataTypes.TEXT },
    // пустой раздел — обычная новость; obzory|sravneniya|gaidy — статья блога
    section: { type: DataTypes.TEXT },
    brand: { type: DataTypes.TEXT },
    model: { type: DataTypes.TEXT },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
}, {
    tableName: 'news',
    timestamps: true,
    createdAt: 'created_at',
    updatedAt: 'updated_at',
});

const promo = sequelize.define('promo', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.TEXT, allowNull: false },
    title: { type: DataTypes.TEXT },
    onMain: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
    description: { type: DataTypes.TEXT },
    code: { type: DataTypes.TEXT },
    photo278: { type: DataTypes.TEXT },
    photo585: { type: DataTypes.TEXT },
    photo1200: { type: DataTypes.TEXT },
    styles: { type: DataTypes.TEXT },
    content: { type: DataTypes.TEXT },
    // текст надписи, который наносится на фото акции
    inscription: { type: DataTypes.TEXT },
}, {
    tableName: 'promo',
    timestamps: false,
});

const dealers = sequelize.define('dealers', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    city: { type: DataTypes.TEXT, allowNull: false },
    url: { type: DataTypes.TEXT },
    coords: { type: DataTypes.TEXT },
    address: { type: DataTypes.TEXT, allowNull: false },
    tel: { type: DataTypes.TEXT },
    days: { type: DataTypes.TEXT },
    profile: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'Дилерский центр' },
    brands: { type: DataTypes.TEXT, allowNull: true, defaultValue: '' },
    email: { type: DataTypes.TEXT, allowNull: true },
    // ссылки на страницы отзывов точки на внешних площадках
    reviews_yandex: { type: DataTypes.TEXT, allowNull: true },
    reviews_google: { type: DataTypes.TEXT, allowNull: true },
    reviews_2gis: { type: DataTypes.TEXT, allowNull: true },
    reviews_avito: { type: DataTypes.TEXT, allowNull: true },
    link: { type: DataTypes.TEXT, allowNull: false, unique: true },
}, {
    tableName: 'dealers',
    timestamps: false,
});

// ссылка read-only: всегда выводится из города и адреса
dealers.beforeValidate((dealer) => {
    dealer.link = buildDealerLink(dealer.city, dealer.address)
});

// документы для страницы /documents/: файл лежит в st/upload, здесь — его описание
const documents = sequelize.define('documents', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    name: { type: DataTypes.TEXT, allowNull: false },
    file: { type: DataTypes.TEXT, unique: true },
    format: { type: DataTypes.TEXT },
    size: { type: DataTypes.INTEGER },
    link: { type: DataTypes.TEXT, allowNull: false, unique: true },
    // main — основные документы, secondary — второстепенные
    kind: { type: DataTypes.TEXT, allowNull: false, defaultValue: 'secondary' },
    priority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    published: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: false },
}, {
    tableName: 'documents',
    timestamps: false,
});

// отзывы о дилерских центрах с внешних площадок; собираются скриптом из src/reviews
const review = sequelize.define('review', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    // площадка-источник: yandex, 2gis, avito, google
    platform: { type: DataTypes.TEXT, allowNull: false },
    // id отзыва на площадке — по нему повторный сбор обновляет запись, а не создаёт дубль
    external_id: { type: DataTypes.TEXT },
    fio: { type: DataTypes.TEXT },
    // дата отзыва, YYYY-MM-DD
    date: { type: DataTypes.TEXT },
    review: { type: DataTypes.TEXT },
    // страница, с которой собран отзыв
    link: { type: DataTypes.TEXT },
    respondent: { type: DataTypes.TEXT },
    // дата ответа, YYYY-MM-DD
    dateAnswer: { type: DataTypes.TEXT },
    answer: { type: DataTypes.TEXT },
    // оценка отзыва в звёздах, 1–5
    rating: { type: DataTypes.INTEGER },
    // голоса посетителей сайта; сборщик отзывов их не перезаписывает
    support: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    unsupport: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
    // отзывы с сайта сохраняются скрытыми и появляются после модерации в админке;
    // собранные с площадок отзывы публикуются сразу
    published: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, {
    tableName: 'review',
    timestamps: false,
    indexes: [
        { unique: true, fields: ['platform', 'external_id'] },
    ],
});

// история изменений акций, контактов, статей и документов: кто, когда и что менял (для обновления sitemap.xml)
const changeHistory = sequelize.define('changeHistory', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    admin_name: { type: DataTypes.TEXT },
    action: { type: DataTypes.TEXT, allowNull: false },
    promo_id: { type: DataTypes.INTEGER },
    promo_name: { type: DataTypes.TEXT },
    dealer_id: { type: DataTypes.INTEGER },
    dealer_city: { type: DataTypes.TEXT },
    news_id: { type: DataTypes.INTEGER },
    news_name: { type: DataTypes.TEXT },
    document_id: { type: DataTypes.INTEGER },
    document_name: { type: DataTypes.TEXT },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
}, {
    tableName: 'changeHistory',
    timestamps: false,
});

// подписка на e-mail: когда в сохранённом фильтре появляются новые автомобили.
// token — секрет из письма для отписки, sent_ids — что уже отправляли, чтобы не повторяться
const subscription = sequelize.define('subscription', {
    id: { type: DataTypes.INTEGER, primaryKey: true, autoIncrement: true },
    email: { type: DataTypes.TEXT, allowNull: false },
    // адрес фильтра каталога: /cars/... + query без домена
    filter: { type: DataTypes.TEXT, allowNull: false },
    token: { type: DataTypes.TEXT, allowNull: false, unique: true },
    // false после отписки по ссылке из письма
    active: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    created_at: { type: DataTypes.DATE, allowNull: false, defaultValue: DataTypes.NOW },
    last_sent_at: { type: DataTypes.DATE },
    // JSON-массив id автомобилей из последнего письма
    sent_ids: { type: DataTypes.TEXT },
}, {
    tableName: 'subscription',
    timestamps: false,
    indexes: [
        { unique: true, fields: ['email', 'filter'] },
    ],
});

// Passenger загружает ESM через require(), поэтому top-level await здесь нельзя
const dbReady = sequelize.sync() // This will create tables if they don't exist
    .then(async () => {
        // sync() не добавляет новые колонки в уже существующую таблицу
        const [promoColumns] = await sequelize.query('PRAGMA table_info(promo)');
        if (!promoColumns.some((column) => column.name === 'content')) {
            await sequelize.query('ALTER TABLE promo ADD COLUMN content TEXT');
            console.log('Добавлена колонка promo.content');
        }
        if (!promoColumns.some((column) => column.name === 'title')) {
            await sequelize.query('ALTER TABLE promo ADD COLUMN title TEXT');
            console.log('Добавлена колонка promo.title');
        }
        if (!promoColumns.some((column) => column.name === 'inscription')) {
            await sequelize.query('ALTER TABLE promo ADD COLUMN inscription TEXT');
            console.log('Добавлена колонка promo.inscription');
        }

        const [newsColumns] = await sequelize.query('PRAGMA table_info(news)');
        // заголовок статьи переименован в name, а title теперь — SEO Title (как у promo)
        if (newsColumns.some((column) => column.name === 'title')
            && !newsColumns.some((column) => column.name === 'name')) {
            await sequelize.query('ALTER TABLE news RENAME COLUMN title TO name');
            console.log('Колонка news.title переименована в news.name');
        }
        const [newsColumnsAfterRename] = await sequelize.query('PRAGMA table_info(news)');
        if (!newsColumnsAfterRename.some((column) => column.name === 'content')) {
            await sequelize.query('ALTER TABLE news ADD COLUMN content TEXT');
            console.log('Добавлена колонка news.content');
        }
        if (!newsColumnsAfterRename.some((column) => column.name === 'title')) {
            await sequelize.query('ALTER TABLE news ADD COLUMN title TEXT');
            console.log('Добавлена колонка news.title (SEO Title)');
        }
        if (!newsColumnsAfterRename.some((column) => column.name === 'description')) {
            await sequelize.query('ALTER TABLE news ADD COLUMN description TEXT');
            console.log('Добавлена колонка news.description (Meta Description)');
        }
        // блог: обзоры/сравнения/гайды живут в той же таблице, что и новости,
        // пустой section — новость; brand/model связывают статью с каталогом
        const [newsColumnsFinal] = await sequelize.query('PRAGMA table_info(news)');
        const newsColumnNames = new Set(newsColumnsFinal.map((column) => column.name));
        for (const [column, type] of [['section', 'TEXT'], ['brand', 'TEXT'], ['model', 'TEXT']]) {
            if (newsColumnNames.has(column)) continue;
            await sequelize.query(`ALTER TABLE news ADD COLUMN ${column} ${type}`);
            console.log(`Добавлена колонка news.${column}`);
        }

        // легаси-таблица news создана без PRIMARY KEY: SQLite не заполняет id при INSERT,
        // новые статьи (в том числе из админки) получают id = NULL, и AdminJS падает на record.id.toString()
        const [newsIdColumns] = await sequelize.query('PRAGMA table_info(news)');
        const newsIdColumn = newsIdColumns.find((column) => column.name === 'id');
        if (newsIdColumn && !newsIdColumn.pk) {
            const [legacyRows] = await sequelize.query('SELECT * FROM news ORDER BY rowid');
            let maxId = legacyRows.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0)
            const rowsWithIds = legacyRows.map((row) => ({
                ...row,
                id: row.id === null ? ++maxId : row.id,
            }))
            const columns = ['id', 'name', 'announce', 'date', 'url', 'image', 'active',
                'created_at', 'updated_at', 'content', 'title', 'description', 'section', 'brand', 'model']
            await sequelize.transaction(async (transaction) => {
                await sequelize.query(`CREATE TABLE news_rebuilt (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT,
                    announce TEXT,
                    date date,
                    url TEXT,
                    image TEXT,
                    active tinyint,
                    created_at datetime,
                    updated_at datetime,
                    content TEXT,
                    title TEXT,
                    description TEXT,
                    section TEXT,
                    brand TEXT,
                    model TEXT
                )`, {transaction})
                for (const row of rowsWithIds) {
                    await sequelize.query(
                        `INSERT INTO news_rebuilt (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
                        {replacements: columns.map((column) => row[column] ?? null), transaction},
                    )
                }
                await sequelize.query('DROP TABLE news', {transaction})
                await sequelize.query('ALTER TABLE news_rebuilt RENAME TO news', {transaction})
            })
            console.log(`Таблица news пересобрана с PRIMARY KEY, id восстановлены для ${rowsWithIds.length} записей`)
        }

        const [dealerColumns] = await sequelize.query('PRAGMA table_info(dealers)');
        const dealerColumnNames = new Set(dealerColumns.map((column) => column.name));
        if (!dealerColumnNames.has('email')) {
            await sequelize.query('ALTER TABLE dealers ADD COLUMN email TEXT');
            console.log('Добавлена колонка dealers.email');
        }
        // адреса страниц отзывов точки на площадках
        for (const column of ['reviews_yandex', 'reviews_google', 'reviews_2gis', 'reviews_avito']) {
            if (dealerColumnNames.has(column)) continue;
            await sequelize.query(`ALTER TABLE dealers ADD COLUMN ${column} TEXT`);
            console.log(`Добавлена колонка dealers.${column}`);
        }

        // отзывы с сайта ждут модерации; уже собранные остаются опубликованными
        const [reviewColumns] = await sequelize.query('PRAGMA table_info(review)');
        if (!reviewColumns.some((column) => column.name === 'published')) {
            await sequelize.query('ALTER TABLE review ADD COLUMN published BOOLEAN NOT NULL DEFAULT 1');
            console.log('Добавлена колонка review.published');
        }

        // Этот код нужен только для добавления недостающих колонок в бд, не всегда нужен
        // const [reviewColumns] = await sequelize.query('PRAGMA table_info(review)');
        // if (!reviewColumns.some((column) => column.name === 'rating')) {
        //     await sequelize.query('ALTER TABLE review ADD COLUMN rating INTEGER');
        //     console.log('Добавлена колонка review.rating');
        // }
        // if (!reviewColumns.some((column) => column.name === 'support')) {
        //     await sequelize.query('ALTER TABLE review ADD COLUMN support INTEGER NOT NULL DEFAULT 0');
        //     console.log('Добавлена колонка review.support');
        // }
        // if (!reviewColumns.some((column) => column.name === 'unsupport')) {
        //     await sequelize.query('ALTER TABLE review ADD COLUMN unsupport INTEGER NOT NULL DEFAULT 0');
        //     console.log('Добавлена колонка review.unsupport');
        // }

        // changeHistory сначала была только для акций: пересоздаём таблицу с полями контактов
        const [historyColumns] = await sequelize.query('PRAGMA table_info(changeHistory)');
        if (!historyColumns.some((column) => column.name === 'dealer_id')) {
            await sequelize.query('ALTER TABLE changeHistory RENAME TO changeHistory_old');
            await changeHistory.sync();
            await sequelize.query(`
                INSERT INTO changeHistory (id, admin_name, action, promo_id, promo_name, created_at)
                SELECT id, admin_name, action, promo_id, promo_name, created_at FROM changeHistory_old
            `);
            await sequelize.query('DROP TABLE changeHistory_old');
            console.log('Таблица changeHistory дополнена полями контактов');
        }
        if (!historyColumns.some((column) => column.name === 'news_id')) {
            const [currentHistoryColumns] = await sequelize.query('PRAGMA table_info(changeHistory)');
            if (!currentHistoryColumns.some((column) => column.name === 'news_id')) {
                await sequelize.query('ALTER TABLE changeHistory ADD COLUMN news_id INTEGER');
                await sequelize.query('ALTER TABLE changeHistory ADD COLUMN news_name TEXT');
                console.log('Таблица changeHistory дополнена полями статей');
            }
        }

        const [historyColumnsWithNews] = await sequelize.query('PRAGMA table_info(changeHistory)');
        if (!historyColumnsWithNews.some((column) => column.name === 'document_id')) {
            await sequelize.query('ALTER TABLE changeHistory ADD COLUMN document_id INTEGER');
            await sequelize.query('ALTER TABLE changeHistory ADD COLUMN document_name TEXT');
            console.log('Таблица changeHistory дополнена полями документов');
        }

        // документ, который раньше был единственным на статической странице /documents/
        if (await documents.count() === 0) {
            await documents.create({
                name: 'Правила выдачи и использования именных сертификатов на скидку при покупке автомобиля в дилерских центрах ООО «Форум»',
                file: 'rule_sertificates.pdf',
                format: 'PDF',
                size: 203700,
                link: '/st/upload/rule_sertificates.pdf',
                kind: 'main',
                priority: 0,
                published: true,
            });
            console.log('Добавлен документ rule_sertificates.pdf');
        }

        // Дефолтный суперадмин при первом запуске (если таблица Admins пуста).
        // Пароль берём из .env, чтобы он не хранился в исходниках
        if (await Admins.count() === 0) {
            const superAdminPassword = process.env.SUPERADMIN_PASSWORD
            if (!superAdminPassword) {
                console.warn('Таблица Admins пуста, но SUPERADMIN_PASSWORD не задан в .env — суперадмин не создан')
            } else {
                await Admins.create({
                    name: 'Superadmin',
                    email: 'admin@autonet.ru',
                    password: superAdminPassword,
                    role: 'superadmin',
                });
                console.log('Создан администратор по умолчанию: admin@autonet.ru (пароль из .env)');
            }
        }
    })
    .catch((error) => console.error('Error creating tables or default admin:', error));

// Create database connection
export function getDB() {
    const dbExists = fs.existsSync(DB_FILE);
    const db = new sqlite3.Database(DB_FILE, (err) => {
        if (err) {
            console.error('Error opening database', err.message);
            return;
        }
        // console.log(`Connected to database at ${DB_FILE}`);
    });
    createTables(db);
    if (!dbExists) createTables(db);

    return db;
}

// Create tables
function createTables(db) {
    // language=SQLite
    const createPromoTable = `
        CREATE TABLE IF NOT EXISTS promo
        (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT    NOT NULL,
            title       TEXT,
            onMain      BOOLEAN NOT NULL DEFAULT 1,
            priority    INTEGER NOT NULL DEFAULT 0,
            active      BOOLEAN NOT NULL DEFAULT 1,
            description TEXT,
            code        TEXT,
            photo278    TEXT,
            photo585    TEXT,
            photo1200   TEXT,
            styles      TEXT,
            content     TEXT
        )
    `;

    db.run(createPromoTable, (err) => {
        if (err) console.error('Error creating promo table', err.message);
        else console.log('created successfully');
    });


    // language=SQLite
    const createArticleTable = `
        CREATE TABLE IF NOT EXISTS article
        (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            name         TEXT    NOT NULL,
            onMain       BOOLEAN NOT NULL DEFAULT 1,
            priority     INTEGER NOT NULL DEFAULT 0,
            active       BOOLEAN NOT NULL DEFAULT 1,
            data         TEXT,
            code         TEXT,
            shortContent TEXT,
            content      TEXT,
            photo        TEXT
        )
    `;

    db.run(createArticleTable, (err) => {
        if (err) console.error('Error creating promo table', err.message);
        else console.log('Promo table created successfully');
    });
}

export { sequelize, Admins, clientEmails, news, promo, dealers, documents, review, changeHistory, subscription, dbReady };