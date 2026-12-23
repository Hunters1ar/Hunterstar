/**
 * ============================================================================
 * HUNTERSTAR SERVICE WORKER
 * ============================================================================
 * Speeds up the portfolio by precaching the app shell and serving static assets
 * from cache. Heavy files are cached when a page asks for them, never prefetched.
 *
 * Strategies:
 *   - Navigations / HTML .......... network-first  (fresh content, offline fallback)
 *   - CSS / JS .................... stale-while-revalidate (instant + self-updating)
 *   - Models / textures / images /
 *     fonts / .bin / .glb / .gltf . cache-first    (download once, instant forever)
 *
 * Dynamic requests (the portfolio API, the playlist API, the game
 * iframe, analytics) is cross-origin and NOT in the cacheable allowlist, so it
 * passes straight through to the network and is never cached.
 *
 * Bump CACHE_VERSION to invalidate old caches on the next deploy.
 * ============================================================================
 */

'use strict';

const CACHE_VERSION = 'v1.1.0';
const CORE_CACHE = `hs-core-${CACHE_VERSION}`;
const ASSET_CACHE = `hs-assets-${CACHE_VERSION}`;

// Skip caching anything bigger than this (protects the cache quota from stray
// huge files, e.g. the unused 30 MB gif). All real model textures are < 3 MB.
const MAX_CACHEABLE_BYTES = 20 * 1024 * 1024;

// App shell — must all exist; cached atomically on install for instant repeat
// loads and basic offline support.
const CORE_ASSETS = [
    '/',
    '/index.html',
    '/css/styles.css?v=3',
    '/css/chat-widget.css?v=5',
    '/css/web-pet.css?v=6',
    '/js/main.js?v=portfolio-api-2',
    '/js/name-morph.js?v=2',
    '/js/three-scene.js?v=5',
    '/js/portfolio-api.js',
    '/assets/logo-160.webp',
    '/site.webmanifest'
];

// Cross-origin hosts that are safe to cache (libraries, fonts, image CDNs).
const CACHEABLE_ORIGINS = [
    'https://cdnjs.cloudflare.com',
    'https://cdn.jsdelivr.net',
    'https://fonts.googleapis.com',
    'https://fonts.gstatic.com',
    'https://unpkg.com',
    'https://cdn.tailwindcss.com',
    'https://ik.imagekit.io'
];

// ---------------------------------------------------------------------------
// Install: precache the shell, then take over as soon as possible.
// ---------------------------------------------------------------------------
self.addEventListener('install', (event) => {
    event.waitUntil((async () => {
        const cache = await caches.open(CORE_CACHE);
        await cache.addAll(CORE_ASSETS);
        await self.skipWaiting();
    })());
});

// ---------------------------------------------------------------------------
// Activate: drop old caches and claim clients.
// ---------------------------------------------------------------------------
self.addEventListener('activate', (event) => {
    event.waitUntil((async () => {
        const names = await caches.keys();
        await Promise.all(
            names
                .filter((name) => name !== CORE_CACHE && name !== ASSET_CACHE)
                .map((name) => caches.delete(name))
        );
        await self.clients.claim();
    })());
});

// ---------------------------------------------------------------------------
// Fetch routing.
// ---------------------------------------------------------------------------
self.addEventListener('fetch', (event) => {
    const request = event.request;

    if (request.method !== 'GET') return; // never cache writes (forms, APIs)

    const url = new URL(request.url);
    const sameOrigin = url.origin === self.location.origin;
    const cdnCacheable = CACHEABLE_ORIGINS.includes(url.origin);

    // Leave cross-origin API requests, the game iframe, and analytics to the network.
    if (!sameOrigin && !cdnCacheable) return;

    // The small pet manifest points at content-hashed atlases. Revalidate it;
    // cache atlases only when requested, never prefetch the animation library.
    if (sameOrigin && url.pathname === '/assets/pet/manifest.json') {
        event.respondWith(staleWhileRevalidate(request));
        return;
    }

    // HTML / navigations -> network-first so content stays fresh.
    if (request.mode === 'navigate' || (sameOrigin && request.destination === 'document')) {
        event.respondWith(networkFirst(request));
        return;
    }

    // CSS / JS -> stale-while-revalidate: instant from cache, refreshed in bg.
    if (request.destination === 'style' || request.destination === 'script') {
        event.respondWith(staleWhileRevalidate(request));
        return;
    }

    // Everything else static (models, textures, images, fonts, .bin) -> cache-first.
    event.respondWith(cacheFirst(request));
});

// ---------------------------------------------------------------------------
// Strategies.
// ---------------------------------------------------------------------------
async function networkFirst(request) {
    const cache = await caches.open(CORE_CACHE);
    try {
        const response = await fetch(request);
        if (response && response.ok) {
            cache.put(request, response.clone());
        }
        return response;
    } catch (error) {
        const cached = (await cache.match(request)) || (await caches.match(request));
        if (cached) return cached;

        const shell = (await caches.match('/index.html')) || (await caches.match('/'));
        if (shell) return shell;

        return new Response('Offline', { status: 503, statusText: 'Offline' });
    }
}

async function staleWhileRevalidate(request) {
    const cache = await caches.open(ASSET_CACHE);
    const cached = await cache.match(request);

    const network = fetch(request)
        .then((response) => {
            if (response && (response.ok || response.type === 'opaque')) {
                cache.put(request, response.clone());
            }
            return response;
        })
        .catch(() => null);

    return cached || (await network) || new Response('', { status: 504, statusText: 'Offline' });
}

async function cacheFirst(request) {
    const cache = await caches.open(ASSET_CACHE);
    const cached = await cache.match(request);
    if (cached) return cached;

    try {
        const response = await fetch(request);
        await putIfCacheable(cache, request, response);
        return response;
    } catch (error) {
        return new Response('', { status: 504, statusText: 'Offline' });
    }
}

// ---------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------
async function putIfCacheable(cache, request, response) {
    if (!response) return;

    // Opaque CDN responses can't be size-checked; allow them (libs are small).
    if (response.type === 'opaque') {
        await cache.put(request, response.clone());
        return;
    }

    if (!response.ok) return;

    const length = Number(response.headers.get('content-length') || 0);
    if (length && length > MAX_CACHEABLE_BYTES) return;

    await cache.put(request, response.clone());
}
