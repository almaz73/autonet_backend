import React, {useEffect, useRef, useState} from 'react'
import {createPortal} from 'react-dom'
import {useNavigate} from 'react-router'
import {ApiClient, BasePropertyComponent, useNotice, useRecord, useTranslation} from 'adminjs'
import {Box, Button, FormGroup, H3, Icon, Label, Modal, Text} from '@adminjs/design-system'
import PhotoTextEditor from './promo-photo-text.jsx'
import {writeLastEditedId} from './promo-list-table.jsx'

// в тулбаре richtext скрываем последние кнопки: очистку форматирования и вставку картинки
const HIDE_RICH_TEXT_BUTTONS = `
    .adminjs_MenuBarWrapper > span:nth-last-of-type(2),
    .adminjs_MenuBarWrapper > span:last-of-type {
        display: none !important;
    }
`

// имя исходного файла должно содержать размер: 278х402, 585х200 или 1200х501
const PHOTO_SLOTS = [
    {field: 'file278', property: 'photo278', size: '278х402', digits: '278402', label: 'Фото 278px'},
    {field: 'file585', property: 'photo585', size: '585х200', digits: '585200', label: 'Фото 585px'},
    {field: 'file1200', property: 'photo1200', size: '1200х501', digits: '1200501', label: 'Фото 1200px'},
]

// «278x402», «278 х 402» и «278х402» приводим к «278402»
const sizeDigits = (fileName) => fileName.replace(/\.[^.]+$/, '').replace(/[\s*xх×]/gi, '')

const slotByFileName = (fileName) => {
    const digits = sizeDigits(fileName)
    return PHOTO_SLOTS.find((slot) => digits.includes(slot.digits)) ?? null
}

const photoSrc = (value, version) => {
    if (!value) return null
    if (/^https?:\/\//.test(value)) return value
    const url = value.startsWith('/') ? value : `/pub_promo/${value}`
    return version ? `${url}?v=${version}` : url
}

const appendRefresh = (url) => {
    const [path, search = ''] = url.split('?')
    const params = new URLSearchParams(search)
    params.set('refresh', 'true')
    return `${path}?${params.toString()}`
}

// promo.styles: массив настроек надписи по фото; исторически здесь лежал CSS текста акции,
// поэтому нечитаемое значение считаем пустым
const parsePhotoStyles = (value) => {
    if (Array.isArray(value)) return value
    try {
        const parsed = JSON.parse(value ?? '[]')
        return Array.isArray(parsed) ? parsed : []
    } catch {
        return []
    }
}

const styleForPhoto = (styles, photoProperty) =>
    parsePhotoStyles(styles).find((style) => style?.photo === photoProperty) ?? null

// promo.inscription: массив текстов по фото; ранее здесь хранился один текст на всю акцию
const parseInscriptions = (value) => {
    if (Array.isArray(value)) return value
    try {
        const parsed = JSON.parse(value ?? '[]')
        return Array.isArray(parsed) ? parsed : []
    } catch {
        return []
    }
}

const inscriptionForPhoto = (value, photoProperty) => {
    const entry = parseInscriptions(value).find((item) => item?.photo === photoProperty)
    if (entry) return entry.text ?? ''
    // старый формат — один текст на всю акцию
    return typeof value === 'string' && value.trim() && !value.trim().startsWith('[') ? value : ''
}

const Field = ({propertyPath, resource, record, onChange, disabled}) => {
    const property = resource.editProperties.find((p) => p.propertyPath === propertyPath)
    if (!property) return null

    return (
        <BasePropertyComponent
            where="edit"
            property={disabled ? {...property, isDisabled: true} : property}
            resource={resource}
            record={record}
            onChange={onChange}
        />
    )
}

const HtmlContentField = ({propertyPath, resource, record, onChange}) => {
    const property = resource.editProperties.find((p) => p.propertyPath === propertyPath)
    const [showHtml, setShowHtml] = useState(false)
    // richtext не подхватывает внешние изменения, поэтому после правки HTML пересоздаём его
    const [editorVersion, setEditorVersion] = useState(0)

    if (!property) return null

    const html = record.params?.[propertyPath] ?? ''

    return (
        <>
            <BasePropertyComponent
                key={editorVersion}
                where="edit"
                property={property}
                resource={resource}
                record={record}
                onChange={onChange}
            />
            <Button
                type="button"
                variant="light"
                mt="default"
                onClick={() => setShowHtml((visible) => !visible)}
            >
                HTML
            </Button>
            {showHtml ? (
                <Box mt="default">
                    <Label htmlFor={`${propertyPath}-html`}>HTML</Label>
                    <textarea
                        id={`${propertyPath}-html`}
                        value={html}
                        rows={14}
                        spellCheck={false}
                        onChange={(event) => onChange(propertyPath, event.target.value)}
                        onBlur={() => setEditorVersion((version) => version + 1)}
                        style={{
                            width: '100%',
                            padding: 8,
                            border: '1px solid #B9BBC6',
                            borderRadius: 4,
                            fontFamily: 'monospace',
                            fontSize: 13,
                            lineHeight: 1.5,
                            boxSizing: 'border-box',
                            resize: 'vertical',
                        }}
                    />
                </Box>
            ) : null}
        </>
    )
}

const CodeLinkField = ({resource, record, isNew}) => {
    const property = resource.editProperties.find((p) => p.propertyPath === 'code')
    const code = record.params?.code

    return (
        <FormGroup>
            <Label htmlFor="code">Ссылка</Label>
            {code
                ? <a
                    id="code"
                    href={`/promo/${code}/`}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{display: 'inline-block', paddingTop: 8}}
                >
                    {code}
                </a>
                : <Box color="grey40" style={{paddingTop: 8}}>
                    {isNew ? 'Код будет присвоен при сохранении' : '—'}
                </Box>}
        </FormGroup>
    )
}

// имя файла задаётся загрузкой, поэтому здесь только показываем его без возможности правки
const PhotoField = ({propertyPath, record, previewVersion, onAddText}) => {
    const src = photoSrc(record.params?.[propertyPath], previewVersion)
    const slot = PHOTO_SLOTS.find((item) => item.property === propertyPath)
    const fileName = record.params?.[propertyPath]

    return (
        <Box flex="1" mr="default" mb="default">
            <Box
                bg="grey20"
                height={250}
                mb="default"
                display="flex"
                alignItems="center"
                justifyContent="center"
                style={{overflow: 'hidden', borderRadius: 8}}
            >
                {src
                    ? <img src={src} alt="" style={{maxWidth: '100%', maxHeight: '100%', display: 'block'}}/>
                    : <span style={{color: '#898A9A'}}>Нет фото</span>}
            </Box>
            <Text color="grey60" style={{wordBreak: 'break-all'}}>
                {slot?.label}. Имя файла {isFilled(fileName) ? fileName : '—'}
            </Text>
            <Button
                style={{ width: '100%' }}
                type="button"
                variant="light"
                mt="default"
                disabled={!src}
                onClick={() => onAddText(propertyPath)}
            >
                <Icon icon="Edit"/>
                Добавить текст
            </Button>
        </Box>
    )
}

const PhotosUploader = ({resourceId, recordId, onUploaded}) => {
    const inputRef = useRef(null)
    const [uploading, setUploading] = useState(false)
    const sendNotice = useNotice()

    const upload = async (files) => {
        const matched = new Map()
        const rejected = []

        files.forEach((file) => {
            const slot = slotByFileName(file.name)
            if (!slot || matched.has(slot.field)) rejected.push(file.name)
            else matched.set(slot.field, {slot, file})
        })

        if (rejected.length) {
            sendNotice({
                type: 'error',
                message: `Файл должен называться ${PHOTO_SLOTS.map((s) => s.size).join(', ')}: ${rejected.join(', ')}`,
            })
            return
        }

        const formData = new FormData()
        formData.append('recordId', recordId)
        matched.forEach(({slot, file}) => formData.append(slot.field, file))

        setUploading(true)
        try {
            const {data} = await new ApiClient().resourceAction({
                resourceId,
                actionName: 'uploadPhotos',
                data: formData,
                method: 'POST',
            })
            onUploaded(data.photos)
            sendNotice({type: 'success', message: 'Фото загружены'})
        } catch (error) {
            sendNotice({type: 'error', message: error.response?.data?.error ?? 'Не удалось загрузить фото'})
        } finally {
            setUploading(false)
        }
    }

    const onFilesSelected = (event) => {
        const files = Array.from(event.target.files ?? [])
        event.target.value = '' // повторный выбор того же файла должен снова срабатывать
        if (files.length) upload(files)
    }

    if (!recordId) {
        return (
            <Box mb="lg" color="grey60">
                <Text>Сохраните запись, чтобы загрузить фото: имя файла строится из её номера.</Text>
            </Box>
        )
    }

    return (
        <Box mb="lg" alignItems="center">
            <input ref={inputRef} type="file" accept="image/*" multiple hidden onChange={onFilesSelected}/>
            <Button
                type="button"
                variant="contained"
                disabled={uploading}
                onClick={() => inputRef.current?.click()}
            >
                {uploading ? <Icon icon="Loader" spin/> : <Icon icon="Upload"/>}
                Загрузить фото
            </Button>
            <Text ml="default" color="grey60">
                Файлы с именами {PHOTO_SLOTS.map((slot) => slot.size).join(', ')}
            </Text>
        </Box>
    )
}

const Card = ({children}) => (
    <Box bg="white" p="xl" mb="lg" style={{borderRadius: 8, boxShadow: '0 1px 6px 0 rgba(137,138,154,0.4)'}}>
        {children}
    </Box>
)

const isFilled = (value) => typeof value === 'string' ? value.trim() !== '' : Boolean(value)
const isChecked = (value) => value === true || value === 'true'

const CONFIRM_PUBLISH_MESSAGE = 'Вы еще не заполнили содержимое страницы и SEO подготовку. Продолжать?'

// включение флага при незаполненных содержимом и SEO требуем подтвердить;
// выключение всегда проходит без вопросов
const FlagField = ({propertyPath, record, needsConfirm, onConfirmRequired, hint, ...props}) => {
    const onClickCapture = (event) => {
        const checkbox = event.target.closest?.('.adminjs_Checkbox')
        if (!checkbox || checkbox.querySelector('input')?.disabled) return
        if (isChecked(record.params?.[propertyPath]) || !needsConfirm) return

        event.preventDefault()
        event.stopPropagation()
        onConfirmRequired(propertyPath)
    }

    return (
        <div title={hint} onClickCapture={onClickCapture}>
            <Field propertyPath={propertyPath} record={record} {...props}/>
        </div>
    )
}

const PromoEdit = ({record: initialRecord, resource}) => {
    const navigate = useNavigate()
    const {translateButton} = useTranslation()
    const {record, handleChange, submit, loading, setRecord} = useRecord(initialRecord, resource.id)
    // имена файлов не меняются при замене, поэтому превью сбрасываем версией в query
    const [previewVersion, setPreviewVersion] = useState(() => Date.now())
    // propertyPath фото, на котором открыт редактор текста
    const [textEditing, setTextEditing] = useState(null)
    // флаг, включение которого ждёт подтверждения
    const [pendingFlag, setPendingFlag] = useState(null)
    // слот в штатной шапке AdminJS рядом с «Удалить» для верхних кнопок
    const [headerSlot, setHeaderSlot] = useState(null)
    const formRef = useRef(null)

    // шапку рисует AdminJS, поэтому свою группу кнопок вставляем в неё отдельным слотом
    useEffect(() => {
        if (!initialRecord?.id) return
        const deleteButton = document.querySelector(`[data-css="${resource.id}-delete-button"]`)
        const group = deleteButton?.parentElement
        if (!group) return
        const slot = document.createElement('span')
        slot.style.display = 'contents'
        group.appendChild(slot)
        setHeaderSlot(slot)
        return () => {
            setHeaderSlot(null)
            slot.remove()
        }
    }, [resource.id, initialRecord?.id])

    useEffect(() => {
        if (initialRecord) setRecord(initialRecord)
    }, [initialRecord])

    // список при возврате подсветит именно эту акцию
    useEffect(() => {
        if (initialRecord?.id) writeLastEditedId(resource.id, initialRecord.id)
    }, [resource.id, initialRecord?.id])

    const fields = {resource, record, onChange: handleChange}
    // публикация блокируется только без фотографий; при наличии фото флаги доступны
    const params = record.params ?? {}

    const hasPhotos = PHOTO_SLOTS.every((slot) => isFilled(params[slot.property]))
    // содержимое и SEO не блокируют флаги, но при включении спрашиваем подтверждение
    const contentReady = isFilled((params.content ?? '').replace(/(<([^>]+)>)/gi, ''))
    const seoReady = isFilled(params.title) && isFilled(params.description)
    const needsPublishConfirm = !contentReady || !seoReady

    const onPhotosUploaded = (photos) => {
        Object.entries(photos ?? {}).forEach(([propertyPath, name]) => handleChange(propertyPath, name))
        setPreviewVersion(Date.now())
    }

    const confirmPendingFlag = () => {
        if (!pendingFlag) return
        handleChange(pendingFlag, true)
        setPendingFlag(null)
    }

    const onSubmit = (event) => {
        event.preventDefault()
        submit().then((response) => {
            const {record: savedRecord, redirectUrl} = response.data
            // после создания остаёмся в редактировании записи: там уже доступна загрузка фото
            if (!initialRecord?.id && savedRecord?.id) {
                navigate(`/administrator/resources/${resource.id}/records/${savedRecord.id}/edit`)
                return
            }
            if (redirectUrl) {
                navigate(appendRefresh(redirectUrl))
            }
        })
    }

    const onCancel = () => navigate(resource.href || `/administrator/resources/${resource.id}`)

    return (
        <Box as="form" ref={formRef} onSubmit={onSubmit} flex flexDirection="column">
            {headerSlot ? createPortal(
                <>
                    <Button
                        type="button"
                        variant="light"
                        ml="md"
                        mr="md"
                        onClick={onCancel}
                    >
                        Отмена
                    </Button>
                    <Button
                        type="button"
                        variant="contained"
                        disabled={loading}
                        onClick={() => formRef.current?.requestSubmit()}
                    >
                        {loading ? <Icon icon="Loader" spin/> : null}
                        {translateButton('save', resource.id)}
                    </Button>
                </>,
                headerSlot,
            ) : null}
            <style>{HIDE_RICH_TEXT_BUTTONS}</style>
            <Card>
                <H3 mb="default">Основное</H3>
                <Field propertyPath="name" {...fields}/>
                <Box flex>
                    <Box flex="1" mr="default">
                        <CodeLinkField resource={resource} record={record} isNew={!initialRecord?.id}/>
                    </Box>
                    <Box flex="1" ml="default">
                        <Field propertyPath="priority" {...fields}/>
                    </Box>
                </Box>
                <Box flex>
                    <Box flex="1" mr="default">
                        {/* снять уже включённый флаг можно всегда, включить — только при загруженных фото.
                            key пересоздаёт чекбокс: его memo не замечает смену isDisabled */}
                        <FlagField
                            key={`active-${hasPhotos}`}
                            propertyPath="active"
                            {...fields}
                            disabled={!hasPhotos && !isChecked(params.active)}
                            needsConfirm={needsPublishConfirm}
                            onConfirmRequired={setPendingFlag}
                            hint="Акция попадает на страницу акций"
                        />
                    </Box>
                    <Box flex="1" ml="default">
                        <FlagField
                            key={`onMain-${hasPhotos}`}
                            propertyPath="onMain"
                            {...fields}
                            disabled={!hasPhotos && !isChecked(params.onMain)}
                            needsConfirm={needsPublishConfirm}
                            onConfirmRequired={setPendingFlag}
                            hint="Акция добавится в карусель банеров на главной странице"
                        />
                    </Box>
                </Box>
                {!hasPhotos ? (
                    <Text color="grey60">
                        Включить «Активный» и «На главной» можно после загрузки всех трёх фотографий.
                    </Text>
                ) : null}
            </Card>

            <Card>
                <H3 mb="default">Фотографии</H3>
                <PhotosUploader
                    resourceId={resource.id}
                    recordId={record.id}
                    onUploaded={onPhotosUploaded}
                />
                <Box flex flexWrap="wrap">
                    <PhotoField
                        propertyPath="photo278"
                        record={record}
                        previewVersion={previewVersion}
                        onAddText={setTextEditing}
                    />
                    <PhotoField
                        propertyPath="photo585"
                        record={record}
                        previewVersion={previewVersion}
                        onAddText={setTextEditing}
                    />
                    <PhotoField
                        propertyPath="photo1200"
                        record={record}
                        previewVersion={previewVersion}
                        onAddText={setTextEditing}
                    />
                </Box>
                {textEditing && record.id ? (
                    <PhotoTextEditor
                        resourceId={resource.id}
                        recordId={record.id}
                        photoProperty={textEditing}
                        photoName={record.params?.[textEditing]}
                        previewVersion={previewVersion}
                        initialText={inscriptionForPhoto(record.params?.inscription, textEditing)}
                        initialStyle={styleForPhoto(record.params?.styles, textEditing)}
                        onClose={() => setTextEditing(null)}
                        onSaved={async ({inscriptions, styles}) => {
                            // панель уже записала тексты и настройки в запись; повторяем их в форме,
                            // чтобы общее сохранение не затёрло их старыми значениями
                            const savedInscriptions = parseInscriptions(inscriptions)
                            const savedStyles = parsePhotoStyles(styles)
                            const customParams = {}
                            if (savedInscriptions.length) {
                                customParams.inscription = JSON.stringify(savedInscriptions)
                                handleChange('inscription', customParams.inscription)
                            }
                            if (savedStyles.length) {
                                customParams.styles = JSON.stringify(savedStyles)
                                handleChange('styles', customParams.styles)
                            }
                            try {
                                await submit(customParams)
                            } catch {
                                // об ошибке сохранения записи уже сообщает useRecord
                            } finally {
                                setTextEditing(null)
                                setPreviewVersion(Date.now())
                            }
                        }}
                    />
                ) : null}
            </Card>

            <Card>
                <H3 mb="default">SEO подготовка</H3>
                <Field propertyPath="title" {...fields}/>
                <Field propertyPath="description" {...fields}/>
                {!contentReady ? (
                    <Text color="warning" mt="default">
                        Без «Содержимого страницы» акция не будет предлагаться поисковыми системами.
                        Заполните Title и Description и добавьте содержимое страницы.
                    </Text>
                ) : null}
            </Card>

            <Card>
                <H3 mb="default">Содержимое страницы</H3>
                <HtmlContentField propertyPath="content" {...fields}/>
            </Card>

            <Box flex justifyContent="flex-end" alignItems="center">
                <Button
                    type="button"
                    variant="light"
                    mr="default"
                    onClick={onCancel}
                >
                    Отмена
                </Button>
                <Button type="submit" variant="contained" disabled={loading}>
                    {loading ? <Icon icon="Loader" spin/> : null}
                    {translateButton('save', resource.id)}
                </Button>
            </Box>

            {pendingFlag ? (
                <Modal
                    title="Публикация акции"
                    onClose={() => setPendingFlag(null)}
                    onOverlayClick={() => setPendingFlag(null)}
                    buttons={[
                        {
                            type: 'button',
                            label: 'Нет',
                            variant: 'light',
                            onClick: () => setPendingFlag(null),
                        },
                        {
                            type: 'button',
                            label: 'Да',
                            variant: 'contained',
                            onClick: confirmPendingFlag,
                        },
                    ]}
                >
                    <Text>{CONFIRM_PUBLISH_MESSAGE}</Text>
                </Modal>
            ) : null}
        </Box>
    )
}

export default PromoEdit
