import React, {useCallback, useEffect, useState} from 'react'
import {ApiClient} from 'adminjs'
import {Badge, Box, Button, H2, H3, Link, Loader, MessageBox, Text} from '@adminjs/design-system'

const api = new ApiClient()
const PAGE_NAME = 'geoLite2'

const formatSize = (bytes) => {
    if (!bytes) return '—'
    return `${(bytes / 1024 / 1024).toFixed(1)} МБ (${bytes.toLocaleString('ru-RU')} байт)`
}

const formatDate = (iso) => {
    if (!iso) return '—'
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString('ru-RU', {dateStyle: 'long', timeStyle: 'short'})
}

const Row = ({label, children}) => (
    <div style={{display: 'flex', gap: 16, padding: '7px 0', borderBottom: '1px solid #eee'}}>
        <div style={{flex: '0 0 230px', color: '#898A9A'}}>{label}</div>
        <div style={{minWidth: 0, overflowWrap: 'anywhere'}}>{children}</div>
    </div>
)

const GeoLite2Page = () => {
    const [data, setData] = useState(null)
    const [error, setError] = useState(null)
    const [loading, setLoading] = useState(true)
    const [updating, setUpdating] = useState(false)
    const [message, setMessage] = useState(null)

    const load = useCallback(async () => {
        setLoading(true)
        setError(null)
        try {
            const response = await api.getPage({pageName: PAGE_NAME})
            setData(response.data)
        } catch (requestError) {
            setError(requestError?.response?.data?.message || requestError.message)
        } finally {
            setLoading(false)
        }
    }, [])

    useEffect(() => {
        load()
    }, [load])

    const update = async () => {
        setUpdating(true)
        setMessage(null)
        try {
            const response = await api.getPage({pageName: PAGE_NAME, method: 'POST'})
            const payload = response.data || {}
            if (payload.ok) {
                setData(payload)
                setMessage({
                    type: 'success',
                    text: `База обновлена: ${formatDate(payload.local?.updatedAt)}. Перечитана в память: ${payload.reloaded ? 'да' : 'нет'}.`,
                })
            } else {
                setMessage({type: 'danger', text: payload.message || 'Не удалось обновить базу'})
            }
        } catch (requestError) {
            setMessage({type: 'danger', text: requestError?.response?.data?.message || requestError.message})
        } finally {
            setUpdating(false)
        }
    }

    if (loading) {
        return <Box p="xxl"><Loader /></Box>
    }

    if (error) {
        return <Box p="xxl"><MessageBox variant="danger" message={`Не удалось загрузить данные: ${error}`} /></Box>
    }

    if (data?.forbidden) {
        return <Box p="xxl"><MessageBox variant="danger" message="Раздел доступен только суперадминистратору" /></Box>
    }

    const local = data?.local || {}
    const remote = data?.remote

    return (
        <Box p="xxl" style={{maxWidth: 900}}>
            <H2>GeoLite2-City</H2>
            <Text mb="lg">
                Локальная база определяет город посетителя по IP. Архив с обновлениями публикуется в
                репозитории <Link href={remote?.repoUrl || 'https://github.com/wp-statistics/GeoLite2-City'} target="_blank">wp-statistics/GeoLite2-City</Link>.
            </Text>

            {message && (
                <Box mb="lg">
                    <MessageBox variant={message.type} message={message.text} onCloseClick={() => setMessage(null)} />
                </Box>
            )}

            <Box mb="lg">
                {remote?.commitDate && (
                    <Badge variant={data.updateAvailable ? 'primary' : 'success'} style={{marginRight: 8}}>
                        {data.updateAvailable ? 'Доступно обновление' : 'Актуально'}
                    </Badge>
                )}
                {data.remoteError && (
                    <Badge variant="danger">Не удалось проверить обновления</Badge>
                )}
                {!local.loaded && (
                    <Badge variant="danger" style={{marginLeft: 8}}>Файл базы не загружен в память</Badge>
                )}
            </Box>

            <H3 mb="default">Локальный файл</H3>
            <Box mb="xl">
                <Row label="Файл">{local.exists ? 'GeoLite2-City.mmdb' : 'не найден'}</Row>
                <Row label="Размер">{formatSize(local.size)}</Row>
                <Row label="Обновлён через админку">{formatDate(local.updatedAt)}</Row>
                <Row label="Дата изменения файла">{formatDate(local.fileDate)}</Row>
                <Row label="Слепок коммита">{local.commitSha ? local.commitSha.slice(0, 12) : '—'}</Row>
            </Box>

            <H3 mb="default">GitHub</H3>
            <Box mb="xl">
                <Row label="Архив">{remote?.fileName || 'GeoLite2-City.mmdb.gz'}</Row>
                <Row label="Размер архива">{formatSize(remote?.fileSize)}</Row>
                <Row label="Последний коммит файла">
                    {remote?.commitDate ? (
                        remote.commitUrl
                            ? <Link href={remote.commitUrl} target="_blank">{formatDate(remote.commitDate)}</Link>
                            : formatDate(remote.commitDate)
                    ) : '—'}
                </Row>
                <Row label="Слепок коммита">{remote?.commitSha ? remote.commitSha.slice(0, 12) : '—'}</Row>
                <Row label="Проверено">{formatDate(remote?.checkedAt)}</Row>
                {data.remoteError && <Row label="Ошибка проверки">{data.remoteError}</Row>}
            </Box>

            <Button
                variant="contained"
                color="primary"
                onClick={update}
                disabled={updating}
            >
                {updating ? 'Скачиваю и распаковываю…' : 'Скачать и обновить базу'}
            </Button>
            <Text mt="default" style={{color: '#898A9A'}}>
                Архив скачивается с GitHub, распаковывается и заменяет GeoLite2-City.mmdb. Старый файл
                заменяется только после успешной распаковки.
            </Text>
        </Box>
    )
}

export default GeoLite2Page
