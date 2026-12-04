// город посетителя по IP: фронт использует его, только если пользователь ещё не выбрал город
import {Router} from 'express'
import {getCityByIP} from '../../geoLite2/getCityByIP.js'

const router = new Router()

router.get('/geo/city', (req, res) => {
    res.set('Cache-Control', 'no-store')
    res.json({city: getCityByIP(req.ip)})
})

export default router
