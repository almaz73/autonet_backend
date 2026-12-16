import xml2js from 'xml2js'

// разделы блога: те же slug, что в router_ssr.js
export const BLOG_SITEMAP_SECTIONS = ['obzory', 'sravneniya', 'gaidy']

const builder = new xml2js.Builder({
    xmldec: {version: '1.0', encoding: 'UTF-8'},
})

const canonicalBlogUrl = (origin, url) => `${origin}/${String(url || '').replace(/^\/+|\/+$/g, '')}/`
const maxDate = (dates, fallback) => dates.reduce((max, value) => (value && value > max ? value : max), fallback)

// отдельный sitemap блога: хабы разделов попадают в него, только если в разделе есть статьи
export function buildBlogSitemapXml({origin, posts, dates, today}) {
    const bySection = new Map(BLOG_SITEMAP_SECTIONS.map((slug) => [slug, []]))
    const articleLinks = []
    for (const post of posts) {
        const section = String(post.section || '')
        if (!bySection.has(section)) continue
        const link = {
            loc: canonicalBlogUrl(origin, post.url),
            lastmod: dates.get(post.id) || post.date || today,
        }
        bySection.get(section).push(link)
        articleLinks.push(link)
    }

    const links = []
    if (articleLinks.length) {
        links.push({
            loc: `${origin}/blog/`,
            lastmod: maxDate(articleLinks.map((link) => link.lastmod), today),
        })
        for (const slug of BLOG_SITEMAP_SECTIONS) {
            const sectionLinks = bySection.get(slug)
            if (sectionLinks.length) {
                links.push({
                    loc: `${origin}/blog/${slug}/`,
                    lastmod: maxDate(sectionLinks.map((link) => link.lastmod), today),
                })
            }
        }
        links.push(...articleLinks)
    }

    return builder.buildObject({
        urlset: {
            $: {xmlns: 'http://www.sitemaps.org/schemas/sitemap/0.9'},
            url: links,
        },
    })
}
