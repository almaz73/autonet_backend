import React from 'react'
import {Navigation} from '@adminjs/design-system'
import {useLocation, useNavigate} from 'react-router'
import {useSelector} from 'react-redux'
import {useTranslation, ViewHelpers} from 'adminjs'

const h = new ViewHelpers()
const SUPERADMIN_PAGE = 'geoLite2'

// штатный SidebarPages показывает все страницы всем ролям: скрываем служебные
// разделы от всех, кроме суперадмина (сам обработчик страницы тоже проверяет роль)
const SidebarPages = ({pages}) => {
    const currentAdmin = useSelector((state) => state.session)
    const role = String(currentAdmin?.role || '').toLowerCase()
    const {translateLabel, translatePage} = useTranslation()
    const location = useLocation()
    const navigate = useNavigate()

    const visible = (pages || []).filter((page) => page.name !== SUPERADMIN_PAGE || role === 'superadmin')
    if (!visible.length) return null

    const isActive = (page) => !!location.pathname.match(`/pages/${page.name}`)
    const elements = visible.map((page) => ({
        id: page.name,
        label: translatePage(page.name),
        isSelected: isActive(page),
        icon: page.icon,
        href: h.pageUrl(page.name),
        onClick: (event, element) => {
            event.preventDefault()
            if (element.href) navigate(element.href)
        },
    }))

    return <Navigation label={translateLabel('pages')} elements={elements} />
}

export default SidebarPages
