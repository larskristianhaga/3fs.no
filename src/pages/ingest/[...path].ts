import type {APIRoute} from 'astro'

// Forwards PostHog traffic through our own domain, so ad blockers that block *.posthog.com
// don't hide visits and leads. src/lib/analytics.ts points posthog-js at /ingest.
export const prerender = false

const host = (import.meta.env.PUBLIC_POSTHOG_HOST ?? '').replace(/\/$/, '')
// PostHog serves its lazy-loaded scripts (/static/…) from a separate assets host, e.g. eu-assets.i.posthog.com
const assetsHost = host.replace('.i.posthog.com', '-assets.i.posthog.com')

// Hop-by-hop and host-specific headers must not be passed on
const dropRequestHeaders = ['host', 'connection', 'cookie', 'content-length', 'accept-encoding']
// fetch() has already decompressed the body, so the original encoding and length no longer apply
const dropResponseHeaders = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'set-cookie']

export const ALL: APIRoute = async ({request, params, clientAddress}) => {
    if (!host) {
        return new Response(null, {status: 404})
    }

    const path = params.path ?? ''
    const target = new URL(`${path.startsWith('static/') ? assetsHost : host}/${path}`)
    target.search = new URL(request.url).search

    const headers = new Headers(request.headers)
    for (const name of dropRequestHeaders) headers.delete(name)
    // Lets PostHog resolve the visitor's country from their address instead of the server's
    const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || clientAddress
    if (ip) headers.set('x-forwarded-for', ip)

    const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
    try {
        const upstream = await fetch(target, {
            method: request.method,
            headers,
            body: hasBody ? await request.arrayBuffer() : undefined,
            signal: AbortSignal.timeout(10000),
        })
        const responseHeaders = new Headers(upstream.headers)
        for (const name of dropResponseHeaders) responseHeaders.delete(name)
        return new Response(upstream.body, {status: upstream.status, headers: responseHeaders})
    } catch (error) {
        console.warn('PostHog proxy request failed:', error)
        return new Response(null, {status: 502})
    }
}
