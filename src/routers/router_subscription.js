// Отписка от подписки на подборку: ссылка из письма открывает страницу подтверждения,
// кнопка на ней переключает активность подписки в false. GET не отписывает —
// почтовые сканеры могут открывать ссылки из письма сами.
import Router from 'express'
import {
    describeFilter,
    findSubscriptionByToken,
    unsubscribeByToken,
} from '../subscriptions/subscriptions.js'

const router = new Router()

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => (
    {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]
))

const page = ({title, body}) => `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} — Автосеть.РФ</title>
<style>
    * { box-sizing: border-box; }
    body { margin: 0; padding: 24px 16px; background: #f6f6f8; color: #111;
        font-family: Arial, system-ui, sans-serif; line-height: 1.5; }
    .wrap { max-width: 640px; margin: 0 auto; padding: 28px; border-radius: 14px;
        background: #fff; border: 1px solid #e4e4ea; }
    h1 { margin: 0 0 16px; font-size: 24px; line-height: 1.25; }
    p { margin: 0 0 12px; }
    .muted { color: #6b7785; font-size: 14px; }
    .btn { display: inline-block; padding: 12px 24px; border: 0; border-radius: 8px;
        background: #d0021b; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
    .btn:hover { background: #c41d20; }
    a { color: #d0021b; }
</style>
</head>
<body>
<main class="wrap">
${body}
</main>
</body>
</html>`

const filterText = async (filter) => {
    try {
        const described = await describeFilter(filter)
        if (described) return described.text
    } catch {
        // описание — необязательное украшение страницы
    }
    return filter
}

router.get('/subscription/unsubscribe', async (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow')
    const token = req.query.token
    const row = await findSubscriptionByToken(token)

    if (!row) {
        return res.status(404).send(page({
            title: 'Ссылка недействительна',
            body: '<h1>Ссылка недействительна</h1>'
                + '<p>Подписка не найдена — возможно, ссылка устарела или уже была использована.</p>'
                + '<p><a href="/">Перейти на главную</a></p>',
        }))
    }

    const description = await filterText(row.filter)
    const action = '/subscription/unsubscribe?token=' + encodeURIComponent(row.token)

    if (!row.active) {
        return res.send(page({
            title: 'Подписка уже отключена',
            body: '<h1>Подписка уже отключена</h1>'
                + '<p class="muted">Подборка: ' + escapeHtml(description) + '</p>'
                + '<p>Письма по этой подборке больше не приходят.</p>'
                + '<p><a href="/">Перейти на главную</a></p>',
        }))
    }

    res.send(page({
        title: 'Отписка от подписки',
        body: '<h1>Отписка от подписки</h1>'
            + '<p class="muted">Подборка: ' + escapeHtml(description) + '</p>'
            + '<p>Если вы отпишетесь, мы больше не будем присылать письма о новых автомобилях по этой подборке.</p>'
            + '<form method="post" action="' + escapeHtml(action) + '">'
            + '<button type="submit" class="btn">Отписаться</button>'
            + '</form>'
            + '<p class="muted" style="margin-top:16px"><a href="/">Оставить подписку и перейти на главную</a></p>',
    }))
})

router.post('/subscription/unsubscribe', async (req, res) => {
    res.set('X-Robots-Tag', 'noindex, nofollow')
    const row = await unsubscribeByToken(req.query.token)

    if (!row) {
        return res.status(404).send(page({
            title: 'Ссылка недействительна',
            body: '<h1>Ссылка недействительна</h1>'
                + '<p>Подписка не найдена — возможно, ссылка устарела.</p>'
                + '<p><a href="/">Перейти на главную</a></p>',
        }))
    }

    res.send(page({
        title: 'Вы отписаны',
        body: '<h1>Вы отписаны</h1>'
            + '<p>Письма о новых автомобилях по этой подборке больше приходить не будут.</p>'
            + '<p><a href="/cars">Перейти в каталог автомобилей</a></p>',
    }))
})

export default router
