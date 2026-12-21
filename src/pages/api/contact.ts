import type {APIRoute} from 'astro'
import {Resend} from 'resend'
import {scoreSubmission} from '@/lib/spam'

export const prerender = false

// Read per request: secrets are set on the server at runtime, not baked into the build
const apiKey = () => process.env.RESEND_API_KEY ?? import.meta.env.RESEND_API_KEY

const MAX_FIELD_LENGTH = 500
const MAX_MESSAGE_LENGTH = 10000
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

// Simple per-process rate limit. It only slows down a single client hammering the
// endpoint, and is not shared between several running instances — not a hard cap.
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000
const RATE_LIMIT_MAX = 5
const recentRequests = new Map<string, number[]>()

function isRateLimited(ip: string) {
    const now = Date.now()
    // Drop IPs whose requests have all expired so the map doesn't grow forever on a long-lived process
    for (const [key, times] of recentRequests) {
        if (times.every((t) => now - t >= RATE_LIMIT_WINDOW_MS)) recentRequests.delete(key)
    }
    const timestamps = (recentRequests.get(ip) ?? []).filter((t) => now - t < RATE_LIMIT_WINDOW_MS)
    timestamps.push(now)
    recentRequests.set(ip, timestamps)
    return timestamps.length > RATE_LIMIT_MAX
}

function escapeHtml(value: string) {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;')
}

function asTrimmedString(value: unknown, maxLength: number) {
    return typeof value === 'string' ? value.trim().slice(0, maxLength) : ''
}

interface LeadContext {
    attachmentCount: number
    suspectedSpam: boolean
    ip: string
    userAgent: string | null
    pageUrl: string
    timezone: string
}

// Records a lead in PostHog from the server, so ad blockers can't hide it. No personal data is sent.
// The site runs posthog-js in cookieless mode, where PostHog derives the visitor's anonymous ID and session from
// the day, IP address, user agent and host. Sending the event the same way, with the visitor's address and browser,
// gives it the same ID and session as their page views, so a lead can be traced to its channel and landing page.
// PostHog drops the IP address and user agent after hashing them.
// Awaited (with a timeout) because serverless hosts may stop the process once the response is sent.
async function captureLead({attachmentCount, suspectedSpam, ip, userAgent, pageUrl, timezone}: LeadContext) {
    const token = import.meta.env.PUBLIC_POSTHOG_PROJECT_TOKEN
    const host = import.meta.env.PUBLIC_POSTHOG_HOST
    if (!token || !host) return
    const page = new URL(pageUrl)
    const headers: Record<string, string> = {'Content-Type': 'application/json'}
    if (ip !== 'unknown') headers['X-Forwarded-For'] = ip
    if (userAgent) headers['User-Agent'] = userAgent
    try {
        await fetch(`${host.replace(/\/$/, '')}/capture/`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
                api_key: token,
                event: 'lead_submitted',
                distinct_id: '$posthog_cookieless',
                properties: {
                    attachment_count: attachmentCount,
                    suspected_spam: suspectedSpam,
                    $cookieless_mode: true,
                    $raw_user_agent: userAgent ?? undefined,
                    $host: page.host,
                    $current_url: page.href,
                    $pathname: page.pathname,
                    $timezone: timezone,
                    $lib: 'server',
                    $process_person_profile: false,
                },
            }),
            signal: AbortSignal.timeout(2000),
        })
    } catch (error) {
        console.warn('PostHog lead capture failed:', error)
    }
}

// The page the form was sent from, so the lead shares the host (part of the cookieless ID) of the visit
function formPageUrl(request: Request) {
    const own = new URL(request.url)
    try {
        const referer = new URL(request.headers.get('referer') ?? '')
        if (referer.host === own.host) return referer.href
    } catch {
        // No or malformed Referer header
    }
    return new URL('/kontakt-oss', own).href
}

// An IANA zone name from the browser such as Europe/Oslo; PostHog uses it to tell which day the ID belongs to
function asTimezone(value: unknown) {
    const zone = asTrimmedString(value, 64)
    return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)+$/.test(zone) ? zone : 'Europe/Oslo'
}

const json = (body: unknown, status = 200) => Response.json(body, {status})

export const POST: APIRoute = async ({request, clientAddress}) => {
    try {
        const key = apiKey()
        if (!key) {
            console.error('Resend API key not configured')
            return json({error: 'Email service not configured'}, 500)
        }
        const resend = new Resend(key)

        // Behind a proxy the real address is in x-forwarded-for; otherwise fall back to the socket address
        const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || clientAddress || 'unknown'
        if (isRateLimited(ip)) {
            return json({error: 'Too many requests'}, 429)
        }

        let data: Record<string, unknown>
        try {
            data = await request.json()
        } catch {
            return json({error: 'Invalid request body'}, 400)
        }

        // Honeypot: hidden field that real users never fill in. Pretend success so bots don't retry.
        if (asTrimmedString(data.website, MAX_FIELD_LENGTH)) {
            return json({success: true})
        }

        const name = asTrimmedString(data.name, MAX_FIELD_LENGTH)
        const email = asTrimmedString(data.email, MAX_FIELD_LENGTH)
        const phone = asTrimmedString(data.phone, MAX_FIELD_LENGTH)
        const address = asTrimmedString(data.address, MAX_FIELD_LENGTH)
        const postCodeAndLocation = asTrimmedString(data.postCodeAndLocation, MAX_FIELD_LENGTH)
        const message = asTrimmedString(data.message, MAX_MESSAGE_LENGTH)

        if (!name || !phone || !postCodeAndLocation || !message || (email && !EMAIL_PATTERN.test(email))) {
            return json({error: 'Missing or invalid fields'}, 400)
        }

        // Support both the new multi-file array and the legacy single-attachment shape
        const rawAttachments: unknown[] = Array.isArray(data.attachments)
            ? data.attachments
            : data.attachment
                ? [data.attachment]
                : []

        const attachments = []
        for (const att of rawAttachments) {
            if (att && typeof att === 'object' && 'content' in att && typeof att.content === 'string') {
                const filename = 'filename' in att && typeof att.filename === 'string' ? att.filename : 'vedlegg.jpg'
                attachments.push({
                    filename,
                    content: Buffer.from(att.content, 'base64'),
                })
            }
        }

        // Sales pitches are tagged, not dropped, so a real customer is never lost to a false positive
        const spam = scoreSubmission({phone, postCodeAndLocation, message})

        const {error} = await resend.emails.send({
            from: 'Kontaktskjema 3fs.no <kontaktskjema@3fs.no>',
            to: ['Rs3felling@gmail.com'],
            bcc: ['larskristianhaga@protonmail.com'],
            // Email is optional; without it the reply goes to the sender address and the customer is phoned instead
            ...(email ? {replyTo: email} : {}),
            subject: `${spam.suspected ? '[Mulig reklame] ' : ''}Ny innsending fra ${name} | 3fs.no`,
            html: `${spam.suspected ? `
        <div style="background-color: #fef3c7; padding: 12px 20px; border-radius: 8px;">
          <p><strong>Merket som mulig reklame:</strong> ${escapeHtml(spam.reasons.join(', '))}</p>
        </div>
` : ''}
        <div style="background-color: #f3f4f6; padding: 20px; border-radius: 8px;">
          <h3>Kontaktinformasjon</h3>
          <p><strong>Navn:</strong> ${escapeHtml(name)}</p>
          <p><strong>E-post:</strong> ${escapeHtml(email || 'Ikke oppgitt')}</p>
          <p><strong>Telefon:</strong> ${escapeHtml(phone)}</p>
          <p><strong>Adresse:</strong> ${escapeHtml(address)}</p>
          <p><strong>Postnummer og poststed:</strong> ${escapeHtml(postCodeAndLocation)}</p>
        </div>

        <div style="background-color: #f0fdf4; padding: 20px; border-radius: 8px;">
          <h3>Melding</h3>
          <p>${escapeHtml(message).replace(/\n/g, '<br>')}</p>
        </div>
      `,
            attachments,
        })

        // Resend reports API failures in the result instead of throwing
        if (error) {
            throw new Error(`Resend error: ${error.message}`)
        }

        await captureLead({
            attachmentCount: attachments.length,
            suspectedSpam: spam.suspected,
            ip,
            userAgent: request.headers.get('user-agent'),
            pageUrl: formPageUrl(request),
            timezone: asTimezone(data.timezone),
        })

        console.info(`Contact email delivered (${attachments.length} attachments, spam score ${spam.score})`)
        return json({success: true})
    } catch (error) {
        console.error('Error sending email:', error)
        return json({error: 'Failed to send email'}, 500)
    }
}
