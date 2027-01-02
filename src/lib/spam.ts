// Scores a contact form submission for signs of a sales pitch (web design, SEO, automation …).
// These get past the honeypot because a person or an AI agent fills in the form, so we don't block
// them: the email is only tagged, and a mail filter can move it aside. One sign alone is common in
// real enquiries (a link, a foreign number), so it takes several before a submission is tagged.

export const SPAM_THRESHOLD = 3

type Submission = {phone: string; postCodeAndLocation: string; message: string}

const LINK = /https?:\/\/|www\./i

// Common English words that hardly ever appear in a Norwegian message
const ENGLISH_WORDS = /\b(the|and|your|you|our|we|with|this|that|is|are|will|business)\b/gi
const ENGLISH_MIN_COUNT = 5

const SALES_PHRASES = [
    // "nettsider" (plural) and "ny nettside", not "fant dere på nettsiden", which customers write
    /\bnettsider\b|\bny (nettside|hjemmeside)|website|web ?design/i,
    /\bseo\b|google-?rangering|søkemotor|marketing|markedsføring/i,
    /kr (i|per|pr\.?) ?måned|per month|uten oppstartskostnad|no setup fee/i,
    /unsubscribe|avmeld|reply (with )?stop/i,
    /automati(on|sering)|ai[- ](assistant|assistent)|chatbot/i,
    /flere (kunder|henvendelser|leads)|more (customers|leads|clients)/i,
]
const SALES_MAX_POINTS = 2

// Norwegian numbers have 8 digits, optionally after +47 or 0047
const NORWEGIAN_PHONE = /^(\+47|0047)?\d{8}$/
const POSTCODE = /\b\d{4}\b/

export function scoreSubmission({phone, postCodeAndLocation, message}: Submission) {
    const reasons: string[] = []

    if (LINK.test(message)) reasons.push('lenke i meldingen')

    if ((message.match(ENGLISH_WORDS)?.length ?? 0) >= ENGLISH_MIN_COUNT) reasons.push('engelsk tekst')

    const salesHits = SALES_PHRASES.filter((pattern) => pattern.test(message)).length
    for (let i = 0; i < Math.min(salesHits, SALES_MAX_POINTS); i++) reasons.push('salgsord')

    if (!NORWEGIAN_PHONE.test(phone.replace(/[\s\-().]/g, ''))) reasons.push('utenlandsk telefonnummer')

    if (!POSTCODE.test(postCodeAndLocation)) reasons.push('mangler norsk postnummer')

    return {score: reasons.length, reasons: [...new Set(reasons)], suspected: reasons.length >= SPAM_THRESHOLD}
}
