// 410 Gone: роботы быстрее убирают адрес из индекса, посетитель видит путь в каталог
export function sendGone(res, assets = {}) {
    return res.status(410).render('404', {confirm: '', gone: true, ...assets})
}
