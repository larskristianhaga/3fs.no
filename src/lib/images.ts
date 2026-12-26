import type {ImageMetadata} from 'astro'

// Every photo lives in src/assets/images so Astro can resize and convert it at build time.
// Content and pages still refer to them by their old public path (/images/tjenester/trefelling.jpg).
const images = import.meta.glob<{default: ImageMetadata}>('/src/assets/images/**/*.{jpg,jpeg,png}', {eager: true})

export function imageFor(path: string): ImageMetadata {
    const image = images[`/src/assets${path}`]
    if (!image) {
        throw new Error(`Image not found: ${path} (expected in src/assets${path})`)
    }
    return image.default
}

// Photo used for a service, by its id. Services without a photo of their own borrow one
// that shows the same kind of job; drop in src/assets/images/tjenester/<id>.jpg and remove
// the entry here to give the service its own picture.
const borrowedServicePhoto: Record<string, string> = {
    linjerydding: '/images/tjenester/tomterydding.jpg',
    'transport-vanskelig-terreng': '/images/om-oss/fugleperspektiv-maskiner-fra-tre.jpg',
}

export function serviceImagePath(id: string): string {
    return borrowedServicePhoto[id] ?? `/images/tjenester/${id}.jpg`
}
