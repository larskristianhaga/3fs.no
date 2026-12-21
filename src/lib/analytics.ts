import type {PostHog} from 'posthog-js'

const projectToken = import.meta.env.PUBLIC_POSTHOG_PROJECT_TOKEN
const host = import.meta.env.PUBLIC_POSTHOG_HOST

let client: Promise<PostHog> | null = null

// Our own visits would skew the small numbers this site has. Opening any page with ?intern=1 marks this browser
// as internal (?intern=0 undoes it), and it then sends nothing to PostHog. The visitor asks for this themselves,
// so storing the choice needs no consent.
const internalKey = '3fs-internal'

function isInternal(): boolean {
    try {
        const flag = new URLSearchParams(location.search).get('intern')
        if (flag === '1') localStorage.setItem(internalKey, '1')
        if (flag === '0') localStorage.removeItem(internalKey)
        return localStorage.getItem(internalKey) === '1'
    } catch {
        return false
    }
}

// posthog-js (plus its core-js polyfills) is ~100 KB gzipped, so it is imported on demand
// instead of shipping in the bundle every page needs before it can render
export function loadPostHog(): Promise<PostHog> | null {
    // PostHog is optional: without a token (e.g. a fresh local checkout) analytics are skipped
    if (!projectToken || !host || isInternal()) {
        return null
    }

    client ??= import('posthog-js').then(({default: posthog}) => {
        posthog.init(projectToken, {
            // Sent through our own domain (src/pages/ingest/[...path].ts) so ad blockers don't drop events
            api_host: '/ingest',
            // Links into the PostHog app (e.g. the toolbar) still go to PostHog itself
            ui_host: host.replace('.i.posthog.com', '.posthog.com'),
            defaults: '2026-01-30',
            // No cookies/localStorage, so no consent banner is needed under ekomloven § 3-15
            cookieless_mode: 'always',
            capture_exceptions: true,
            debug: import.meta.env.DEV,
        })
        return posthog
    })

    return client
}

// Starts analytics once the page has loaded and the browser is idle, so it never delays the first paint
export function startAnalytics() {
    if (!projectToken || !host) {
        if (import.meta.env.DEV) {
            console.warn('PostHog is disabled: set PUBLIC_POSTHOG_PROJECT_TOKEN and PUBLIC_POSTHOG_HOST to enable analytics')
        }
        return
    }

    const start = () => {
        if ('requestIdleCallback' in window) {
            requestIdleCallback(() => void loadPostHog(), {timeout: 3000})
        } else {
            setTimeout(() => void loadPostHog(), 1)
        }
    }

    if (document.readyState === 'complete') {
        start()
    } else {
        window.addEventListener('load', start, {once: true})
    }
}

export function capture(event: string, properties?: Record<string, unknown>) {
    void loadPostHog()?.then((posthog) => posthog.capture(event, properties))
}
