import { supabase, obtenerSesionActual, aplicarVisibilidadSidebarPorRol } from './sesion.js'

// Página "Viajes": los viajes de delivery activos, un color por repartidor.
// Usa los mismos datos que la app de reparto (obtener_para_repartir) y el mismo token público de Mapbox.
// Si el mapa no se puede cargar, la lista funciona igual.

const ROLES_OK = ['dueno', 'encargado', 'mostrador']
const VERSION_GL = '3.2.0'
const MAX_PUNTOS_RUTA = 25 // límite de la API de rutas, incluido el local
const CENTRO_POR_DEFECTO = [-66.855, -29.413] // La Rioja (capital)
const COLORES = ['#0b6a3b', '#c2410c', '#1d4ed8', '#a21caf', '#b45309', '#0e7490', '#be123c', '#4d7c0f']
const COLOR_SIN_ASIGNAR = '#6b7280'
const METODOS = { efectivo: 'Efectivo', combinado: 'Combinado', transferencia: 'Transferencia', mercado_pago: 'Mercado Pago' }
const ESTADOS = {
  pendiente: { texto: 'Por salir', clase: '' },
  en_camino: { texto: 'En camino', clase: 'camino' },
  no_entregado: { texto: 'No entregado', clase: 'no' }
}

const $ = (id) => document.getElementById(id)

let local = null
let tokenMapa = null
let reps = []
let pedidos = []
let entregadosHoy = null
let ubicaciones = []
const pinesRep = new Map() // repartidor_id -> marcador del punto que se mueve
let seleccion = null
let ultimaCarga = null

let mapa = null
let mapaListo = false
let promesaLibreria = null
let pines = []
let firmaPines = null
let claveEncuadre = null
const cacheRutas = new Map() // clave de ruta -> Feature (por calles, o línea punteada si falló)
const pidiendo = new Set()
let intervalo = null

// ---------- Entrada ----------
const sesion = await obtenerSesionActual({ forzarRecarga: true })
if (!sesion || !ROLES_OK.includes(sesion.rol)) {
  window.location.href = 'admin-v2.html'
} else {
  aplicarVisibilidadSidebarPorRol(sesion.rol)
  $('vista-viajes').classList.remove('oculto')
  iniciar()
}

$('btn-salir').addEventListener('click', async () => {
  clearInterval(intervalo)
  await supabase.auth.signOut()
  window.location.href = 'admin-v2.html'
})

async function iniciar() {
  await Promise.all([cargarLocal(), cargarToken()])
  await refrescar()
  intervalo = setInterval(() => { if (document.visibilityState === 'visible') refrescar() }, 10000)
}

// ---------- Utilidades ----------
function esc(texto) {
  const d = document.createElement('div')
  d.textContent = texto == null ? '' : String(texto)
  return d.innerHTML
}
const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR')
const tokenValido = () => typeof tokenMapa === 'string' && /^pk\./.test(tokenMapa)
const hora = (d) => d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false })

// ---------- Datos ----------
async function cargarLocal() {
  const { data, error } = await supabase.from('locales').select('latitud, longitud').not('latitud', 'is', null).not('longitud', 'is', null).order('creado_en').limit(1)
  if (!error && data && data.length) local = { lat: Number(data[0].latitud), lng: Number(data[0].longitud) }
}

async function cargarToken() {
  const { data, error } = await supabase.rpc('obtener_token_mapa')
  tokenMapa = !error && typeof data === 'string' ? data : null
}

async function refrescar() {
  const [p, r, h, u] = await Promise.all([
    supabase.rpc('obtener_para_repartir'),
    supabase.from('repartidores').select('id, nombre, activo, de_turno').order('nombre', { ascending: true }),
    supabase.rpc('obtener_entregas_hoy'),
    supabase.rpc('obtener_ubicaciones')
  ])
  if (p.error) {
    console.error(p.error)
    $('viajes-lista').innerHTML = '<p class="error">No se pudieron cargar los viajes. Probá de nuevo en un rato.</p>'
    return
  }
  pedidos = Array.isArray(p.data) ? p.data : []
  reps = r.error ? [] : (r.data || [])
  ubicaciones = u.error || !Array.isArray(u.data) ? [] : u.data
  entregadosHoy = h.error || !Array.isArray(h.data) ? null : h.data.filter((x) => x.entrega_estado === 'entregado').length
  ultimaCarga = new Date()

  const grupos = armarGrupos()
  pintarResumen(grupos)
  pintarLista(grupos)
  await asegurarMapa()
  actualizarMapa(grupos)
}

// Agrupa los viajes por repartidor. Las paradas se numeran por orden de llegada del pedido.
function armarGrupos() {
  const idxRep = new Map(reps.map((r, i) => [r.id, i]))
  const porRep = new Map()
  for (const p of pedidos) {
    const clave = p.repartidor_id && idxRep.has(p.repartidor_id) ? p.repartidor_id : 'sin'
    if (!porRep.has(clave)) porRep.set(clave, [])
    porRep.get(clave).push(p)
  }
  const grupos = []
  for (const r of reps) {
    const lista = porRep.get(r.id) || []
    if (!lista.length && !(r.activo && r.de_turno)) continue
    grupos.push({ clave: r.id, rep: r, color: COLORES[idxRep.get(r.id) % COLORES.length], paradas: ordenar(lista) })
  }
  if (porRep.has('sin')) grupos.push({ clave: 'sin', rep: null, color: COLOR_SIN_ASIGNAR, paradas: ordenar(porRep.get('sin')) })
  return grupos
}

function ordenar(lista) {
  return [...lista]
    .sort((a, b) => String(a.creado_en).localeCompare(String(b.creado_en)))
    .map((p, i) => ({ ...p, numero: i + 1, lat: Number(p.lat), lng: Number(p.lng) }))
}

const tieneCoord = (p) => Number.isFinite(p.lat) && Number.isFinite(p.lng)

const ubicacionDe = (repId) => ubicaciones.find((u) => u.repartidor_id === repId) || null
function haceTexto(seg) {
  if (seg < 45) return 'ahora'
  if (seg < 3600) return `hace ${Math.max(1, Math.round(seg / 60))} min`
  return 'hace más de 1 h'
}

// ---------- Resumen y lista ----------
function pintarResumen(grupos) {
  const activos = pedidos.length
  const sinAsignar = pedidos.filter((p) => !grupos.some((g) => g.rep && g.clave === p.repartidor_id)).length
  const enCamino = pedidos.filter((p) => p.entrega_estado === 'en_camino').length
  $('viajes-resumen').innerHTML = `
    <span><strong>${activos}</strong> viaje${activos === 1 ? '' : 's'} activo${activos === 1 ? '' : 's'}</span>
    <span><strong>${enCamino}</strong> en camino</span>
    <span><strong>${sinAsignar}</strong> sin asignar</span>
    ${entregadosHoy === null ? '' : `<span>Entregados hoy: <strong>${entregadosHoy}</strong></span>`}
    <span class="vj-hora">Actualizado a las ${ultimaCarga ? hora(ultimaCarga) : ''}</span>`
}

function pintarLista(grupos) {
  if (!grupos.length) {
    $('viajes-lista').innerHTML = '<p class="muted">No hay viajes activos ni repartidores de turno en este momento.</p>'
    return
  }
  $('viajes-lista').innerHTML = grupos.map((g) => {
    const nombre = g.rep ? esc(g.rep.nombre) : 'Sin asignar'
    const n = g.paradas.length
    const enRuta = g.paradas.some((p) => p.entrega_estado === 'en_camino')
    const ub = g.rep ? ubicacionDe(g.rep.id) : null
    const textoUbic = !enRuta || !g.rep ? '' : ub ? `Ubicación: ${haceTexto(ub.segundos)}` : 'Sin ubicación'
    const sub = [g.rep && g.rep.de_turno ? 'De turno' : '', `${n} viaje${n === 1 ? '' : 's'}`, textoUbic].filter(Boolean).join(' · ')
    const filas = g.paradas.length
      ? g.paradas.map((p) => {
          const est = ESTADOS[p.entrega_estado] || { texto: esc(p.entrega_estado), clase: '' }
          const metodo = METODOS[p.metodo_pago] || ''
          return `
          <div class="vj-fila ${p.pedido_id === seleccion ? 'sel' : ''}" data-id="${esc(p.pedido_id)}">
            <div class="vj-num" style="background:${g.color}">${p.numero}</div>
            <div class="vj-datos">
              <div class="vj-linea1">Pedido #${esc(p.numero_corto)} <span class="vj-estado ${est.clase}">${est.texto}</span></div>
              <div class="vj-linea2">${esc(p.referencia || 'Sin referencia')}${tieneCoord(p) ? '' : ' · sin ubicación en el mapa'}</div>
            </div>
            <div class="vj-monto">${money(p.monto_total)}${metodo ? `<div class="vj-linea2" style="text-align:right;">${metodo}</div>` : ''}</div>
          </div>`
        }).join('')
      : '<p class="muted" style="margin:6px 0 0;">Sin viajes por ahora.</p>'
    return `
      <div class="vj-grupo">
        <div class="vj-grupo-cab"><span class="vj-punto" style="background:${g.color}"></span>${nombre} <span class="vj-sub">${sub}</span></div>
        ${filas}
      </div>`
  }).join('')
}

$('viajes-lista').addEventListener('click', (e) => {
  const fila = e.target.closest('.vj-fila')
  if (!fila) return
  seleccionar(fila.dataset.id, true)
})

function seleccionar(id, moverMapa) {
  seleccion = seleccion === id && !moverMapa ? null : id
  const grupos = armarGrupos()
  pintarLista(grupos)
  actualizarMapa(grupos)
  if (moverMapa && mapaListo) {
    const p = pedidos.map((x) => ({ ...x, lat: Number(x.lat), lng: Number(x.lng) })).find((x) => x.pedido_id === id)
    if (p && tieneCoord(p)) mapa.flyTo({ center: [p.lng, p.lat], zoom: 15 })
  }
}

// ---------- Mapa ----------
function cargarLibreria() {
  if (window.mapboxgl) return Promise.resolve(window.mapboxgl)
  if (promesaLibreria) return promesaLibreria
  promesaLibreria = new Promise((resolve, reject) => {
    const css = document.createElement('link')
    css.rel = 'stylesheet'
    css.href = `https://api.mapbox.com/mapbox-gl-js/v${VERSION_GL}/mapbox-gl.css`
    document.head.appendChild(css)
    const js = document.createElement('script')
    js.src = `https://api.mapbox.com/mapbox-gl-js/v${VERSION_GL}/mapbox-gl.js`
    js.onload = () => (window.mapboxgl ? resolve(window.mapboxgl) : reject(new Error('Mapbox no se inicializó')))
    js.onerror = () => { promesaLibreria = null; reject(new Error('No se pudo cargar el mapa (¿sin conexión?)')) }
    document.head.appendChild(js)
  })
  return promesaLibreria
}

function avisoMapa(texto) {
  const caja = $('viajes-mapa')
  let aviso = $('viajes-mapa-aviso')
  if (!aviso) {
    aviso = document.createElement('div')
    aviso.className = 'vj-mapa-aviso'
    aviso.id = 'viajes-mapa-aviso'
    caja.appendChild(aviso)
  }
  aviso.textContent = texto
}

async function asegurarMapa() {
  if (mapa) return
  if (!tokenValido()) { avisoMapa('El mapa no está disponible (falta el token de Mapbox). La lista funciona igual.'); return }
  try {
    const gl = await cargarLibreria()
    gl.accessToken = tokenMapa
    const aviso = $('viajes-mapa-aviso')
    if (aviso) aviso.remove()
    mapa = new gl.Map({
      container: 'viajes-mapa',
      style: 'mapbox://styles/mapbox/streets-v12',
      center: local ? [local.lng, local.lat] : CENTRO_POR_DEFECTO,
      zoom: 12
    })
    mapa.addControl(new gl.NavigationControl({ showCompass: false }), 'top-right')
    mapa.on('load', () => {
      mapa.addSource('rutas', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
      mapa.addLayer({ id: 'rutas-borde', type: 'line', source: 'rutas', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.9 } })
      mapa.addLayer({ id: 'rutas-linea', type: 'line', source: 'rutas', filter: ['!=', ['get', 'aprox'], true], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 4.5 } })
      mapa.addLayer({ id: 'rutas-aprox', type: 'line', source: 'rutas', filter: ['==', ['get', 'aprox'], true], paint: { 'line-color': ['get', 'color'], 'line-width': 3.5, 'line-dasharray': [2, 2] } })
      mapaListo = true
      actualizarMapa(armarGrupos())
    })
  } catch (e) {
    console.error(e)
    mapa = null
    avisoMapa('No se pudo cargar el mapa: ' + e.message + '. La lista funciona igual.')
  }
}

function actualizarMapa(grupos) {
  if (!mapa || !mapaListo) return
  const gl = window.mapboxgl

  // Pines: se redibujan solo si algo cambió
  const firma = JSON.stringify([local, seleccion, grupos.map((g) => [g.clave, g.color, g.paradas.map((p) => [p.pedido_id, p.numero, p.lat, p.lng])])])
  if (firma !== firmaPines) {
    firmaPines = firma
    pines.forEach((m) => m.remove())
    pines = []
    if (local) {
      const el = document.createElement('div')
      el.className = 'vj-pin-local'
      el.innerHTML = '<i class="bi bi-shop"></i>'
      el.title = 'Local'
      pines.push(new gl.Marker({ element: el, anchor: 'center' }).setLngLat([local.lng, local.lat]).addTo(mapa))
    }
    for (const g of grupos) {
      for (const p of g.paradas) {
        if (!tieneCoord(p)) continue
        const el = document.createElement('div')
        el.className = 'vj-pin' + (p.pedido_id === seleccion ? ' sel' : '')
        el.style.background = g.color
        el.textContent = String(p.numero)
        el.title = `Pedido #${p.numero_corto}`
        el.addEventListener('click', (ev) => { ev.stopPropagation(); seleccionar(p.pedido_id, false) })
        pines.push(new gl.Marker({ element: el, anchor: 'center' }).setLngLat([p.lng, p.lat]).addTo(mapa))
      }
    }
  }

  // Encuadre: solo cuando cambia el conjunto de puntos (no mover el mapa en cada actualización)
  const puntos = []
  if (local) puntos.push([local.lng, local.lat])
  grupos.forEach((g) => g.paradas.filter(tieneCoord).forEach((p) => puntos.push([p.lng, p.lat])))
  const claveEnc = JSON.stringify(puntos)
  if (claveEnc !== claveEncuadre) {
    claveEncuadre = claveEnc
    if (puntos.length === 1) mapa.easeTo({ center: puntos[0], zoom: 14 })
    else if (puntos.length > 1) {
      const b = puntos.reduce((acc, p) => [[Math.min(acc[0][0], p[0]), Math.min(acc[0][1], p[1])], [Math.max(acc[1][0], p[0]), Math.max(acc[1][1], p[1])]], [[puntos[0][0], puntos[0][1]], [puntos[0][0], puntos[0][1]]])
      mapa.fitBounds(b, { padding: 56, maxZoom: 15, duration: 0 })
    }
  }

  // Rutas por calles: una por repartidor (desde el local, en orden de llegada). Se piden solo si cambian las paradas.
  for (const g of grupos) {
    if (!g.rep) continue
    const paradas = g.paradas.filter(tieneCoord)
    if (!paradas.length) continue
    const pts = [...(local ? [local] : []), ...paradas].slice(0, MAX_PUNTOS_RUTA)
    if (pts.length < 2) continue
    const clave = g.clave + '|' + JSON.stringify(pts.map((p) => [p.lat, p.lng]))
    g.claveRuta = clave
    if (!cacheRutas.has(clave) && !pidiendo.has(clave)) pedirRuta(clave, pts, g.color)
  }
  pintarRutas(grupos)
  pintarRepartidores(grupos)
}

// Un punto por repartidor con ubicación reciente. Si hace más de 3 minutos que no manda, se ve apagado.
function pintarRepartidores(grupos) {
  if (!mapa || !mapaListo) return
  const gl = window.mapboxgl
  const vigentes = new Set()
  for (const u of ubicaciones) {
    const g = grupos.find((x) => x.clave === u.repartidor_id)
    const lat = Number(u.lat)
    const lng = Number(u.lng)
    if (!g || !Number.isFinite(lat) || !Number.isFinite(lng)) continue
    vigentes.add(u.repartidor_id)
    let marcador = pinesRep.get(u.repartidor_id)
    if (!marcador) {
      const el = document.createElement('div')
      el.className = 'vj-moto'
      el.innerHTML = '<i class="bi bi-bicycle"></i><span class="vj-moto-nombre"></span>'
      marcador = new gl.Marker({ element: el, anchor: 'center' }).setLngLat([lng, lat]).addTo(mapa)
      pinesRep.set(u.repartidor_id, marcador)
    }
    const el = marcador.getElement()
    el.style.background = g.color
    el.classList.toggle('vieja', u.segundos > 180)
    el.querySelector('.vj-moto-nombre').textContent = `${g.rep.nombre} · ${haceTexto(u.segundos)}`
    el.title = `${g.rep.nombre}: ${haceTexto(u.segundos)}`
    marcador.setLngLat([lng, lat])
  }
  for (const [id, marcador] of pinesRep) {
    if (!vigentes.has(id)) { marcador.remove(); pinesRep.delete(id) }
  }
}

function pintarRutas(grupos) {
  const fuente = mapa && mapaListo ? mapa.getSource('rutas') : null
  if (!fuente) return
  const features = grupos.map((g) => (g.claveRuta ? cacheRutas.get(g.claveRuta) : null)).filter(Boolean)
  fuente.setData({ type: 'FeatureCollection', features })
}

async function pedirRuta(clave, puntos, color) {
  pidiendo.add(clave)
  const control = new AbortController()
  const limite = setTimeout(() => control.abort(), 15000)
  try {
    const coords = puntos.map((p) => `${p.lng},${p.lat}`).join(';')
    const url = `https://api.mapbox.com/directions/v5/mapbox/driving/${coords}?geometries=geojson&overview=full&access_token=${encodeURIComponent(tokenMapa)}`
    const r = await fetch(url, { signal: control.signal })
    const datos = await r.json().catch(() => ({}))
    if (!r.ok || !datos.routes || !datos.routes.length) throw new Error(datos.message || `sin ruta (${datos.code || r.status})`)
    cacheRutas.set(clave, { type: 'Feature', properties: { color, aprox: false }, geometry: datos.routes[0].geometry })
  } catch (e) {
    // Sin ruta por calles: se unen las paradas con una línea punteada, para no dejar el mapa vacío
    cacheRutas.set(clave, { type: 'Feature', properties: { color, aprox: true }, geometry: { type: 'LineString', coordinates: puntos.map((p) => [p.lng, p.lat]) } })
  } finally {
    clearTimeout(limite)
    pidiendo.delete(clave)
    pintarRutas(armarGruposConClaves())
  }
}

// Recalcula los grupos y les asigna la clave de su ruta actual (para pintar lo que ya llegó)
function armarGruposConClaves() {
  const grupos = armarGrupos()
  for (const g of grupos) {
    if (!g.rep) continue
    const paradas = g.paradas.filter(tieneCoord)
    if (!paradas.length) continue
    const pts = [...(local ? [local] : []), ...paradas].slice(0, MAX_PUNTOS_RUTA)
    if (pts.length < 2) continue
    g.claveRuta = g.clave + '|' + JSON.stringify(pts.map((p) => [p.lat, p.lng]))
  }
  return grupos
}
