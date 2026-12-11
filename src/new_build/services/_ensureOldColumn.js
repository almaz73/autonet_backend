// старая база создана без колонки old: CREATE TABLE IF NOT EXISTS её не добавит,
// поэтому перед вставкой проверяем схему и мигрируем
export async function ensureOldColumn(db, table = 'cars_table') {
    const columns = await db.all(`PRAGMA table_info(${table})`)
    if (columns.length && !columns.some(column => column.name === 'old')) {
        await db.exec(`ALTER TABLE ${table} ADD COLUMN old INTEGER DEFAULT 1`)
    }
}

// описание из фида новых авто храним отдельно от списка опций
export async function ensureDescriptionColumn(db, table = 'cars_table') {
    const columns = await db.all(`PRAGMA table_info(${table})`)
    if (columns.length && !columns.some(column => column.name === 'prop_description')) {
        await db.exec(`ALTER TABLE ${table} ADD COLUMN prop_description TEXT`)
    }
}
