// Service worker de la app de reparto: deja guardados en el celular los archivos de la app para que
// abra aunque no haya señal. Solo se ocupa de reparto.html y sus archivos; no toca el panel ni la base de datos.
//  - Archivos de la app (reparto.html, reparto.js, ...): primero se pide a internet (así las mejoras llegan
//    enseguida) y, si no hay señal o tarda mucho, se usa la copia guardada.
//  - Librería de Supabase (esm.sh): se usa la copia guardada y se actualiza por detrás.
// Los pedidos y las acciones NO pasan por acá: los maneja reparto.js.

const CACHE = 'reparto-v1'
const ARCHIVOS = ['reparto.html', 'reparto.js', 'reparto-offline.js', 'sesion.js', 'mapa-reparto.js']
const ESPERA_RED_MS = 4000

self.addEventListener('install', (event) => {
  self.skipWaiting()
  event.waitUntil(
    caches.open(CACHE).then((cache) =>
      Promise.all(ARCHIVOS.map((f) => cache.add(new URL(f, self.location)).catch(() => { /* si uno falta, no se frena el resto */ })))
    )
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((claves) => Promise.all(claves.filter((c) => c.startsWith('reparto-') && c !== CACHE).map((c) => caches.delete(c))))
      .then(() => self.clients.claim())
  )
})

function esArchivoDeLaApp(url) {
  return url.origin === self.location.origin && ARCHIVOS.some((f) => url.pathname.endsWith('/' + f))
}

function esPaginaDeReparto(request, url) {
  return request.mode === 'navigate' && url.origin === self.location.origin && /\/reparto(\.html)?$/.test(url.pathname)
}

function esLibreria(url) {
  return url.hostname === 'esm.sh' || url.hostname.endsWith('.esm.sh')
}

async function redPrimero(request) {
  const cache = await caches.open(CACHE)
  try {
    const respuesta = await Promise.race([
      fetch(request),
      new Promise((_, rechazo) => setTimeout(() => rechazo(new Error('tarda demasiado')), ESPERA_RED_MS))
    ])
    if (respuesta && respuesta.ok) cache.put(request, respuesta.clone())
    return respuesta
  } catch (e) {
    const guardada = await cache.match(request, { ignoreSearch: true })
    if (guardada) return guardada
    // La página de reparto abierta como /reparto (sin .html): se usa la copia de reparto.html
    const pagina = await cache.match(new URL('reparto.html', self.location))
    if (pagina && request.mode === 'navigate') return pagina
    throw e
  }
}

async function guardadaYActualiza(request) {
  const cache = await caches.open(CACHE)
  const guardada = await cache.match(request)
  const actualizar = fetch(request)
    .then((respuesta) => { if (respuesta && respuesta.ok) cache.put(request, respuesta.clone()); return respuesta })
    .catch(() => null)
  return guardada || (await actualizar) || Response.error()
}

self.addEventListener('fetch', (event) => {
  const request = event.request
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (esArchivoDeLaApp(url) || esPaginaDeReparto(request, url)) event.respondWith(redPrimero(request))
  else if (esLibreria(url)) event.respondWith(guardadaYActualiza(request))
})
