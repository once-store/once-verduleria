import { supabase, obtenerSesionActual } from './sesion.js'
import * as Off from './reparto-offline.js'

// Pantalla del repartidor (una sola vista: mapa arriba, lista abajo; el detalle sube como un panel).
// Lee la lista con `obtener_para_repartir` y marca cada entrega con `marcar_entrega` (la base decide el
// estado y, en efectivo, pasa el pedido a "pagado" recién al entregar). El cierre usa `obtener_entregas_hoy`.
const ROLES_OK = ['dueno', 'encargado', 'mostrador']
const REFRESCO_MS = 15000
const MOTIVOS = ['No estaba', 'Dirección incorrecta', 'No atendió', 'Rechazó el pedido', 'Otro']

const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const num = (v) => Number(v) || 0
const miles = (n) => new Intl.NumberFormat('es-AR', { maximumFractionDigits: 0 }).format(num(n))
const money = (n) => '$' + miles(n)
// Precio "de feria": el signo $ chico y levantado, cifras grandes.
const peso = (n) => `<span class="m"><span class="cur">$</span>${miles(n)}</span>`
const cant = (it) => `${num(it.cantidad).toLocaleString('es-AR')} ${it.tipo === 'peso' ? 'kg' : 'un.'}`
const icono = (id) => `<svg class="i" aria-hidden="true"><use href="#i-${id}"/></svg>`

let pedidos = [] // lo que se muestra: lo de la base + lo que todavía no se pudo enviar
let pedidosServidor = [] // lo último que dijo la base (o lo último guardado en el celular)
let hoyServidor = null
let sincronizando = false
let hoy = null // null = todavía no cargó; [] = sin entregas; 'error' = función no disponible
let local = null // { lat, lng } del local, para que el recorrido salga de ahí
let tokenMapa = null // token público de Mapbox; se lee de la base al entrar, no está en ningún archivo
let mapaCtl = null
let mapaEstado = 'sin-iniciar' // 'cargando' | 'ok' | 'error'
let rutaInfo = null
let seleccion = null
let detalleId = null
let firmaSheet = ''
let ocupado = false
let sesion = null
let repartidor = null // ficha del repartidor, si quien entró es un repartidor (no del equipo)
let ultimaCarga = null
let vista = 'ruta'
let primeraCarga = true
let vistos = new Set()
let nuevos = new Set()
let focoPrevio = null

// ---------- Datos ----------
function cobro(p) {
  const ef = num(p.monto_efectivo)
  const tr = num(p.monto_transferencia)
  if (p.estado === 'pendiente_efectivo') return { ef: ef || num(p.monto_total), tr: 0 }
  if (p.estado === 'pendiente_transferencia') return { ef: 0, tr: tr || num(p.monto_total) }
  if (p.estado === 'pendiente_combinado') return { ef, tr }
  return { ef: 0, tr: 0 }
}
const totalCobro = (p) => { const c = cobro(p); return c.ef + c.tr }

function textoCobro(p) {
  const c = cobro(p)
  if (c.ef && c.tr) return `${money(c.ef)} en efectivo + ${money(c.tr)} por transferencia`
  if (c.ef) return 'En efectivo'
  return 'Por transferencia'
}

const telefonoLimpio = (p) => {
  const d = String(p.telefono_contacto || '').replace(/\D/g, '')
  return d.length === 10 ? d : null
}
const tieneMapa = (p) => p.lat !== null && p.lat !== undefined && p.lng !== null && p.lng !== undefined && Number.isFinite(Number(p.lat)) && Number.isFinite(Number(p.lng))
const mapaGoogle = (p) => (tieneMapa(p) ? `https://www.google.com/maps/dir/?api=1&destination=${Number(p.lat)},${Number(p.lng)}&travelmode=driving` : null)
const mapaWaze = (p) => (tieneMapa(p) ? `https://waze.com/ul?ll=${Number(p.lat)},${Number(p.lng)}&navigate=yes` : null)

const enCamino = (p) => p.entrega_estado === 'en_camino'
const siguiente = () => pedidos.find(enCamino) || pedidos[0] || null
const lugar = (p) => p.referencia || 'Ubicación en el mapa'

// "8.100", "8100" o "8100,50" -> número (o null si no se entiende)
function leerMonto(texto) {
  const limpio = String(texto ?? '').trim().replace(/\s/g, '').replace(/\./g, '').replace(',', '.')
  if (limpio === '' || !/^\d+(\.\d+)?$/.test(limpio)) return null
  return Number(limpio)
}

// Junta lo que dice la base con lo que todavía no se pudo enviar (hecho sin señal).
function reaplicarCola() {
  const cola = sesion ? Off.leerCola(sesion.userId) : []
  pedidos = Off.aplicarCola(pedidosServidor, cola)
  hoy = hoyServidor
  if (Array.isArray(hoyServidor)) {
    const extra = Off.entregadasEnCola(pedidosServidor, cola).map(({ p, a }) => ({
      numero_corto: p.numero_corto, entrega_estado: 'entregado', estado: p.estado, metodo_pago: p.metodo_pago,
      monto_total: p.monto_total, monto_efectivo: p.monto_efectivo, monto_transferencia: p.monto_transferencia,
      costo_envio: p.costo_envio, pago_repartidor: 0, // la parte del repartidor se calcula al sincronizar
      monto_cobrado: typeof a.monto === 'number' ? a.monto : cobro(p).ef, motivo_no_entrega: null, entregado_en: a.ocurrio_en
    }))
    hoy = [...hoyServidor, ...extra]
  }
}

// Muestra la última lista guardada en el celular (sin consultar a la base).
function mostrarDesdeCelular() {
  const snap = sesion ? Off.leerSnapshot(sesion.userId) : null
  if (!snap) return false
  pedidosServidor = Array.isArray(snap.pedidos) ? snap.pedidos : []
  hoyServidor = snap.hoy === undefined ? null : snap.hoy
  ultimaCarga = new Date(snap.en)
  reaplicarCola()
  return true
}

// Cartel de arriba: sin conexión / enviando lo pendiente.
function pintarEstadoRed() {
  const pendientes = sesion ? Off.leerCola(sesion.userId).length : 0
  const sinRed = !navigator.onLine
  let el = document.getElementById('estado-red')
  if (!sinRed && !pendientes) { if (el) el.remove(); return }
  if (!el) {
    el = document.createElement('div')
    el.id = 'estado-red'
    el.setAttribute('role', 'status')
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:70;padding:8px 12px;font-size:13px;line-height:1.3;text-align:center;color:#fff'
    document.body.appendChild(el)
  }
  const acciones = `${pendientes} ${pendientes === 1 ? 'acción guardada' : 'acciones guardadas'}`
  el.style.background = sinRed ? '#8a5a00' : '#183D2E'
  el.textContent = sinRed
    ? (pendientes ? `Sin conexión · ${acciones}: se envían solas cuando vuelva la señal` : 'Sin conexión · lo que hagas se guarda y se envía solo cuando vuelva la señal')
    : `Enviando ${pendientes} ${pendientes === 1 ? 'acción' : 'acciones'}…`
}

// Manda lo que se hizo sin señal, en orden y con la hora real. Si no hay conexión, no hace nada.
async function sincronizar() {
  if (sincronizando || !sesion || !navigator.onLine) return null
  if (!Off.leerCola(sesion.userId).length) return null
  sincronizando = true
  pintarEstadoRed()
  try {
    const r = await Off.procesarCola(supabase, sesion.userId, {
      alRechazar: (a, msg) => toast(`Pedido #${a.numero_corto}: no se pudo enviar (${msg}).`)
    })
    // Al terminar, la base avisa al cliente que de verdad es el siguiente ahora (las acciones viejas no avisan solas)
    if (r.enviadas > 0 && !r.sinRed && !r.sesion) await Off.conTiempo(supabase.rpc('reevaluar_avisos'), 10000)
    if (r.sesion) toast('Tu sesión venció: entrá de nuevo para enviar lo pendiente.')
    return r
  } finally {
    sincronizando = false
    pintarEstadoRed()
  }
}

async function cargar() {
  if (navigator.onLine) await sincronizar()
  const { data, error } = navigator.onLine
    ? await Off.conTiempo(supabase.rpc('obtener_para_repartir'))
    : { data: null, error: { message: 'Sin conexión', code: '' } }
  if (error) {
    if (Off.esErrorDeSesion(error)) {
      const r = await supabase.auth.refreshSession()
      if (r.error) { pantallaLogin('Tu sesión venció. Entrá de nuevo: lo que tenías pendiente se envía solo.'); return false }
      return cargar()
    }
    if (Off.esErrorDeRed(error)) {
      // Sin señal: se sigue con lo último guardado
      if (ultimaCarga === null && !mostrarDesdeCelular()) { pintarEstadoRed(); return false }
      reaplicarCola()
      gestionarUbicacion()
      pintarEstadoRed()
      return true
    }
    toast('No se pudo actualizar la lista: ' + error.message)
    return false
  }
  pedidosServidor = Array.isArray(data) ? data : []
  ultimaCarga = new Date()

  const r = await Off.conTiempo(supabase.rpc('obtener_entregas_hoy'))
  if (r.error && Off.esErrorDeRed(r.error) && hoyServidor !== null) { /* se mantiene el resumen anterior */ }
  else hoyServidor = r.error ? 'error' : (Array.isArray(r.data) ? r.data : [])
  if (sesion && hoyServidor !== 'error') Off.guardarSnapshot(sesion.userId, pedidosServidor, hoyServidor)

  reaplicarCola()
  gestionarUbicacion()
  avisarNuevos()
  pintarEstadoRed()
  return true
}

// Aviso dentro de la app cuando aparece un pedido que no estaba.
function avisarNuevos() {
  const ids = new Set(pedidos.map((p) => p.pedido_id))
  if (!primeraCarga) {
    const recien = [...ids].filter((id) => !vistos.has(id))
    if (recien.length) {
      recien.forEach((id) => nuevos.add(id))
      const p = pedidos.find((x) => x.pedido_id === recien[0])
      toast(recien.length === 1 ? `Pedido nuevo: #${p.numero_corto}` : `${recien.length} pedidos nuevos`)
      try { if (navigator.vibrate) navigator.vibrate([200, 100, 200]) } catch (e) { /* sin vibración */ }
    }
  }
  vistos = new Set([...vistos, ...ids])
  nuevos = new Set([...nuevos].filter((id) => ids.has(id)))
  primeraCarga = false
}

async function cargarTokenMapa() {
  const { data, error } = await Off.conTiempo(supabase.rpc('obtener_token_mapa'))
  tokenMapa = !error && typeof data === 'string' ? data : null
}

async function cargarLocal() {
  const { data, error } = await Off.conTiempo(supabase.from('locales').select('latitud, longitud').not('latitud', 'is', null).not('longitud', 'is', null).order('creado_en').limit(1))
  if (!error && data && data.length) local = { lat: Number(data[0].latitud), lng: Number(data[0].longitud) }
}

function hora(d) {
  return d ? d.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false }) : ''
}

// ---------- Mapa ----------
const tokenValido = () => typeof tokenMapa === 'string' && /^pk\./.test(tokenMapa)
const esOscuro = () => (document.documentElement.dataset.theme
  ? document.documentElement.dataset.theme === 'dark'
  : window.matchMedia('(prefers-color-scheme: dark)').matches)
const mapaVisible = () => !$('mapa-wrap').classList.contains('oculto')

function avisoMapa(texto) {
  const el = $('mapa-aviso')
  el.textContent = texto
  el.hidden = !texto
}

function paradasConMapa() {
  return pedidos.map((p, i) => ({ id: p.pedido_id, numero: i + 1, lat: Number(p.lat), lng: Number(p.lng), sig: p === siguiente(), ok: tieneMapa(p) })).filter((x) => x.ok)
}

function actualizarMapa() {
  if (!mapaCtl) return
  mapaCtl.actualizar({ local, paradas: paradasConMapa(), seleccionada: seleccion })
}

async function asegurarMapa() {
  if (mapaEstado !== 'sin-iniciar' || !mapaVisible()) return
  if (!tokenValido()) {
    mapaEstado = 'error'
    avisoMapa('El mapa todavía no está activado. Podés usar la lista y los botones de Google Maps y Waze.')
    return
  }
  mapaEstado = 'cargando'
  avisoMapa('Cargando mapa…')
  try {
    const { crearMapa } = await import('./mapa-reparto.js')
    mapaCtl = await crearMapa($('mapa'), {
      token: tokenMapa,
      oscuro: esOscuro(),
      onSeleccionar: (id) => { seleccion = id; pintarLista(); abrirDetalle(id) },
      onRuta: (r) => { rutaInfo = r; pintarRutaInfo() },
      onError: (m) => toast(m),
    })
    mapaEstado = 'ok'
    avisoMapa('')
    actualizarMapa()
  } catch (e) {
    mapaEstado = 'error'
    avisoMapa('No se pudo cargar el mapa: ' + e.message + '. Podés usar la lista y los botones de Google Maps y Waze.')
  }
}

// ---------- Vista principal ----------
function pintarRutaInfo() {
  const el = $('ruta-info')
  if (!rutaInfo || !mapaVisible()) { el.textContent = ''; return }
  el.textContent = rutaInfo.aprox
    ? 'Recorrido aproximado: no se pudo trazar por las calles'
    : `Recorrido completo: ${rutaInfo.km.toLocaleString('es-AR', { maximumFractionDigits: 1 })} km · unos ${Math.max(1, Math.round(rutaInfo.min))} min de manejo`
}

function fila(p, i) {
  const esSig = p === siguiente()
  const cobrar = totalCobro(p) > 0
  const estado = p.entrega_estado === 'no_entregado'
    ? `<span class="status warn">No se pudo entregar${p.motivo_no_entrega ? ': ' + esc(p.motivo_no_entrega) : ''}</span>`
    : cobrar
      ? `<span class="status cobrar">Cobrar ${esc(money(totalCobro(p)))}</span>`
      : '<span class="status">Pagado</span>'
  const productos = (p.items || []).slice(0, 3).map((x) => esc(x.nombre)).join(', ')
  const mas = (p.items || []).length > 3 ? ` y ${p.items.length - 3} más` : ''
  const chip = nuevos.has(p.pedido_id) ? '<span class="chip nuevo">Nuevo</span>' : enCamino(p) ? '<span class="chip">En camino</span>' : esSig ? '<span class="chip">Siguiente</span>' : ''
  return `<button class="order ${esSig ? 'cur' : ''} ${p.pedido_id === seleccion ? 'sel' : ''}" data-id="${esc(p.pedido_id)}">
    <span class="stop ${p.entrega_estado === 'no_entregado' ? 'issue' : ''}">${i + 1}</span>
    <span class="who"><span class="num">#${esc(p.numero_corto)}${chip}</span>
      <span class="ref">${esc(lugar(p))}</span>
      <span class="items">${productos}${mas}</span></span>
    <span class="right">${peso(p.monto_total)}${estado}</span>
  </button>`
}

function pintarLista() {
  const porCobrar = pedidos.reduce((a, p) => a + totalCobro(p), 0)
  $('resumen').innerHTML = pedidos.length
    ? `<span><b>${pedidos.length}</b> ${pedidos.length === 1 ? 'pedido' : 'pedidos'} · Por cobrar ${peso(porCobrar)}</span><button class="link" id="btn-mapa-toggle">${mapaVisible() ? 'Ocultar mapa' : 'Ver mapa'}</button>`
    : `<span>Sin pedidos para entregar</span><button class="link" id="btn-mapa-toggle">${mapaVisible() ? 'Ocultar mapa' : 'Ver mapa'}</button>`
  $('lista').innerHTML = pedidos.length
    ? pedidos.map(fila).join('')
    : '<div class="empty"><b>No hay pedidos para repartir</b>Cuando se arme un pedido de WhatsApp con delivery y esté listo para salir, aparece acá y te avisamos.</div>'
  const sinUbicacion = pedidos.length - paradasConMapa().length
  $('sin-ubicacion').textContent = sinUbicacion
    ? `${sinUbicacion === 1 ? '1 pedido no tiene ubicación' : sinUbicacion + ' pedidos no tienen ubicación'} y no se ve en el mapa (el cliente escribió la dirección). Está en la lista.`
    : ''
  $('actualizado').textContent = navigator.onLine ? `Actualizado a las ${hora(ultimaCarga)} · se renueva solo` : `Sin conexión · datos de las ${hora(ultimaCarga)}`
  pintarRutaInfo()
  pintarBarraSalir()
}

// Un solo botón para salir con todos los pedidos que todavía no salieron.
function pintarBarraSalir() {
  let barra = $('barra-salir')
  if (!barra) {
    barra = document.createElement('div')
    barra.id = 'barra-salir'
    $('lista').before(barra)
  }
  const sinSalir = pedidos.filter((p) => !enCamino(p))
  if (!sinSalir.length) { barra.innerHTML = ''; return }
  const n = sinSalir.length
  const sumar = pedidos.some(enCamino)
  const texto = sumar
    ? `Sumar ${n} ${n === 1 ? 'pedido' : 'pedidos'} al recorrido`
    : `Salir a repartir (${n} ${n === 1 ? 'pedido' : 'pedidos'})`
  barra.innerHTML = `<button class="btn" id="btn-salir-repartir" style="width:100%;margin:10px 0 4px">${icono('moto')}${esc(texto)}</button>`
}

// ---------- Panel de detalle ----------
function botonesMapa(p) {
  const g = mapaGoogle(p)
  const w = mapaWaze(p)
  return `<div class="pair">
    <a class="btn ${g ? '' : 'off'}" ${g ? `href="${esc(g)}" target="_blank" rel="noopener"` : 'aria-disabled="true"'}>${icono('ext')}Google Maps</a>
    <a class="btn line ${w ? '' : 'off'}" ${w ? `href="${esc(w)}" target="_blank" rel="noopener"` : 'aria-disabled="true"'}>${icono('ext')}Waze</a></div>`
}

const firmaDe = (p) => JSON.stringify([p.entrega_estado, p.estado, p.monto_total, p.monto_efectivo, p.monto_transferencia, p.motivo_no_entrega, p.aviso_enviado])

function abrirDetalle(id) {
  detalleId = id
  nuevos.delete(id)
  focoPrevio = document.activeElement
  $('sheet-wrap').classList.add('abierta')
  pintarSheet()
  const c = $('sheet').querySelector('.cerrar')
  if (c) c.focus()
  pintarLista()
}

function cerrarDetalle() {
  detalleId = null
  $('sheet-wrap').classList.remove('abierta')
  $('sheet').innerHTML = ''
  if (focoPrevio && document.body.contains(focoPrevio)) { try { focoPrevio.focus() } catch (e) { /* ya no está */ } }
  focoPrevio = null
}

function textoSlide(p, monto) {
  return totalCobro(p) > 0 && cobro(p).ef > 0
    ? `Deslizá: cobré ${money(monto)}`
    : 'Deslizá: entregado'
}

function pintarSheet() {
  const p = pedidos.find((x) => x.pedido_id === detalleId)
  if (!p) { cerrarDetalle(); return }
  firmaSheet = firmaDe(p)
  const tel = telefonoLimpio(p)
  const c = cobro(p)
  const total = c.ef + c.tr
  const estadoTxt = enCamino(p) ? 'En camino' : p.entrega_estado === 'no_entregado' ? 'No se pudo entregar la última vez' : 'Todavía no salió'
  $('sheet').innerHTML = `
    <div class="sheet-top">
      <span class="stop ${p.entrega_estado === 'no_entregado' ? 'issue' : ''}">${pedidos.indexOf(p) + 1}</span>
      <span class="who"><span class="num">#${esc(p.numero_corto)}</span><span class="items">${esc(estadoTxt)}</span></span>
      <span class="right">${peso(p.monto_total)}</span>
      <button class="cerrar" id="sheet-cerrar" aria-label="Cerrar detalle">${icono('x')}</button>
    </div>
    ${total
      ? `<div class="cobrar-box" style="margin-top:0"><span>Cobrar al entregar · ${esc(textoCobro(p))}</span>${peso(total)}</div>`
      : `<div class="paid-box" style="margin-top:0">${icono('check')}Ya está pagado, no cobres nada</div>`}
    ${c.ef > 0 ? `<button class="link" id="btn-otro-monto">Cobré otro monto</button>
      <div class="campo" id="campo-monto" hidden><label for="monto">Monto cobrado en efectivo</label><input id="monto" inputmode="numeric" autocomplete="off" value="${c.ef}"></div>` : ''}
    ${p.motivo_no_entrega ? `<p class="note" style="margin-top:0">Último intento: ${esc(p.motivo_no_entrega)}</p>` : ''}
    <div class="where">${icono('pin')}<div><b>${esc(lugar(p))}</b><small>La Rioja${num(p.costo_envio) ? ` · envío ${esc(money(p.costo_envio))} incluido` : ''}</small></div></div>
    <div class="block">${botonesMapa(p)}</div>
    <div class="block"><h3>${(p.items || []).length === 1 ? '1 producto' : (p.items || []).length + ' productos'}</h3>
      ${(p.items || []).map((x) => `<div class="line-item"><span>${esc(x.nombre)}</span><span>${esc(cant(x))}</span></div>`).join('')}
      ${num(p.costo_envio) ? `<div class="line-item"><span>Envío</span><span>${esc(money(p.costo_envio))}</span></div>` : ''}
      <div class="total"><span>Total del pedido</span>${peso(p.monto_total)}</div></div>
    <div class="contact pair">
      <a class="btn line ${tel ? '' : 'off'}" ${tel ? `href="tel:+549${tel}"` : 'aria-disabled="true"'}>${icono('phone')}Llamar</a>
      <a class="btn line ${tel ? '' : 'off'}" ${tel ? `href="https://wa.me/549${tel}" target="_blank" rel="noopener"` : 'aria-disabled="true"'}>${icono('chat')}WhatsApp</a>
    </div>
    ${tel ? '' : '<p class="note">Este cliente no dejó un teléfono de contacto. Escribile desde el chat del bot.</p>'}
    <div class="acciones fija" id="acciones">${accionesNormales(p)}</div>`
  conectarSlide(p)
}

function accionesNormales(p) {
  const esperado = cobro(p).ef
  return `
    <div class="slide" id="slide"><div class="slide-t" id="slide-t">${esc(textoSlide(p, esperado))}</div>
      <button class="slide-h" id="slide-h" aria-label="Confirmar entrega. Deslizá hacia la derecha o presioná Enter.">${icono('next')}</button></div>
    <div class="${enCamino(p) && !p.aviso_enviado ? 'pair' : ''}">
      ${enCamino(p) && !p.aviso_enviado ? `<button class="btn line" id="btn-avisar" aria-label="Avisarle al cliente que vas hacia su pedido">${icono('moto')}Avisar que voy</button>` : ''}
      <button class="btn danger" id="btn-no">No pude entregar</button>
    </div>`
}

function montoActual(p) {
  const esperado = cobro(p).ef
  if (esperado <= 0) return undefined
  const campo = $('monto')
  if (!campo || $('campo-monto').hidden) return esperado
  return leerMonto(campo.value) // null si no se entiende
}

function conectarSlide(p) {
  const slide = $('slide')
  if (!slide) return
  iniciarSlide(slide, () => {
    const monto = montoActual(p)
    if (monto === null) {
      // Monto mal escrito: se deja el campo abierto para corregirlo y el deslizador vuelve al inicio.
      toast('Escribí el monto cobrado con números, por ejemplo 8100.')
      slide.classList.remove('bloqueado')
      slide.querySelector('.slide-h').style.transform = 'translateX(0px)'
      slide.style.setProperty('--prog', '0')
      const campo = $('monto')
      if (campo) campo.focus()
      return
    }
    marcar('entregado', { monto })
  })
  const campo = $('monto')
  if (campo) {
    campo.addEventListener('input', () => {
      const m = leerMonto(campo.value)
      $('slide-t').textContent = m === null ? 'Revisá el monto cobrado' : textoSlide(p, m)
    })
  }
}

// Deslizar para confirmar: evita toques accidentales. También funciona con teclado (Enter o flecha derecha).
function iniciarSlide(el, alConfirmar) {
  const h = el.querySelector('.slide-h')
  let activo = false
  let inicio = 0
  let x = 0
  let max = 0
  const mover = (nuevoX) => {
    x = Math.max(0, Math.min(max, nuevoX))
    h.style.transform = `translateX(${x}px)`
    el.style.setProperty('--prog', max ? (x / max).toFixed(2) : '0')
  }
  h.addEventListener('pointerdown', (e) => {
    activo = true
    max = el.clientWidth - h.offsetWidth - 10
    inicio = e.clientX - x
    h.style.transition = ''
    try { h.setPointerCapture(e.pointerId) } catch (err) { /* sin captura */ }
  })
  h.addEventListener('pointermove', (e) => { if (activo) mover(e.clientX - inicio) })
  const soltar = () => {
    if (!activo) return
    activo = false
    if (max && x >= max * 0.9) {
      mover(max)
      el.classList.add('bloqueado')
      alConfirmar()
    } else {
      h.style.transition = 'transform .2s'
      mover(0)
    }
  }
  h.addEventListener('pointerup', soltar)
  h.addEventListener('pointercancel', soltar)
  h.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ' || e.key === 'ArrowRight') {
      e.preventDefault()
      max = el.clientWidth - h.offsetWidth - 10
      mover(max)
      el.classList.add('bloqueado')
      alConfirmar()
    }
  })
}

let motivoElegido = null

function pintarMotivos(p) {
  motivoElegido = null
  $('sheet').innerHTML = `
    <div class="sheet-top">
      <span class="stop issue">${pedidos.indexOf(p) + 1}</span>
      <span class="who"><span class="num">#${esc(p.numero_corto)}</span><span class="items">${esc(lugar(p))}</span></span>
      <button class="cerrar" id="sheet-cerrar" aria-label="Cerrar detalle">${icono('x')}</button>
    </div>
    <div class="acciones">
      <p class="sub">¿Por qué no se pudo entregar?</p>
      <div class="motivos">${MOTIVOS.map((m) => `<button class="motivo" data-motivo="${esc(m)}" aria-pressed="false">${esc(m)}</button>`).join('')}</div>
      <div class="campo" id="campo-otro" hidden><label for="otro">Contanos qué pasó</label><input id="otro" maxlength="120" autocomplete="off"></div>
      <button class="btn danger" id="btn-confirmar-no" disabled>Confirmar: no entregado</button>
      <button class="link" id="btn-volver-acciones" style="justify-self:start">Volver</button>
    </div>`
}

function revisarMotivo() {
  const otro = $('otro')
  const listo = motivoElegido && (motivoElegido !== 'Otro' || (otro && otro.value.trim().length >= 3))
  $('btn-confirmar-no').disabled = !listo
}

// ---------- Acciones ----------
let temporizadorToast
function toast(texto) {
  const el = $('toast')
  el.textContent = texto
  el.style.display = 'block'
  clearTimeout(temporizadorToast)
  temporizadorToast = setTimeout(() => { el.style.display = 'none' }, 3500)
}

// Toda acción se anota primero en el celular con su hora real y después se envía. Si hay señal, sale al instante;
// si no, queda guardada y se manda sola cuando vuelva.
function nuevaAccion(p, estado, extra = {}) {
  const accion = {
    id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()),
    pedido_id: p.pedido_id, numero_corto: p.numero_corto, estado, ocurrio_en: new Date().toISOString()
  }
  if (extra.motivo) accion.motivo = extra.motivo
  if (typeof extra.monto === 'number') accion.monto = extra.monto
  return accion
}

async function marcar(estado, extra = {}) {
  const p = pedidos.find((x) => x.pedido_id === detalleId)
  if (!p || ocupado || !sesion) return
  ocupado = true
  document.querySelectorAll('[data-marcar], #btn-no, #btn-confirmar-no, .motivo').forEach((b) => { b.disabled = true })
  const accion = nuevaAccion(p, estado, extra)
  if (!Off.encolar(sesion.userId, accion)) {
    ocupado = false
    toast('No se pudo guardar en el celular (sin espacio). Liberá espacio e intentá de nuevo.')
    pintarSheet()
    return
  }
  const r = await sincronizar() // si hay señal, se envía ya
  ocupado = false
  const quedaPendiente = Off.leerCola(sesion.userId).some((a) => a.id === accion.id)
  if (r && r.rechazadas) { /* ya se avisó el motivo */ }
  else if (quedaPendiente) toast(`Pedido #${p.numero_corto} guardado. Se envía solo cuando vuelva la señal.`)
  else if (estado === 'en_camino') toast(`Pedido #${p.numero_corto} en camino.`)
  else if (estado === 'entregado') toast(cobro(p).ef > 0 ? `Pedido #${p.numero_corto} entregado. Cobraste ${money(typeof extra.monto === 'number' ? extra.monto : cobro(p).ef)}.` : `Pedido #${p.numero_corto} entregado.`)
  else toast(`Pedido #${p.numero_corto} marcado como no entregado.`)
  await cargar()
  if (estado === 'en_camino') pintarSheet()
  else cerrarDetalle()
  repintar()
}

// Sale con todos los pedidos que todavía no salieron. La base avisa solo al primer cliente;
// a los demás les avisa cuando el repartidor termina el pedido anterior.
async function salirARepartir() {
  const sinSalir = pedidos.filter((p) => !enCamino(p))
  if (!sinSalir.length || ocupado || !sesion) return
  const n = sinSalir.length
  if (!confirm(`¿Salir a repartir con ${n} ${n === 1 ? 'pedido' : 'pedidos'}? A cada cliente se le avisa cuando vayas hacia su pedido.`)) return
  ocupado = true
  const boton = $('btn-salir-repartir')
  if (boton) boton.disabled = true
  for (const p of sinSalir) {
    if (!Off.encolar(sesion.userId, nuevaAccion(p, 'en_camino'))) {
      ocupado = false
      toast('No se pudo guardar en el celular (sin espacio). Liberá espacio e intentá de nuevo.')
      return
    }
  }
  const r = await sincronizar()
  ocupado = false
  const pendientes = Off.leerCola(sesion.userId).length
  if (r && r.rechazadas) toast(`${r.rechazadas} ${r.rechazadas === 1 ? 'pedido no se pudo marcar' : 'pedidos no se pudieron marcar'}: probá de nuevo.`)
  else if (pendientes) toast(`Saliste con ${n} ${n === 1 ? 'pedido' : 'pedidos'}. Se guardó sin conexión y se envía solo cuando vuelva la señal.`)
  else toast(`Saliste con ${n} ${n === 1 ? 'pedido' : 'pedidos'}. Buen recorrido.`)
  await cargar()
  repintar()
}

// Avisa al cliente del pedido abierto (para cuando el repartidor va a un pedido que no es el siguiente).
async function avisarAhora() {
  const p = pedidos.find((x) => x.pedido_id === detalleId)
  if (!p || ocupado) return
  if (!navigator.onLine) { toast('Sin conexión: no se puede avisar al cliente ahora. Probá cuando vuelva la señal.'); return }
  ocupado = true
  const { error } = await Off.conTiempo(supabase.rpc('avisar_en_camino', { p_pedido_id: p.pedido_id }))
  ocupado = false
  if (error) { toast(Off.esErrorDeRed(error) ? 'No hay señal: no se pudo avisar al cliente. Probá de nuevo.' : 'No se pudo avisar: ' + error.message); return }
  toast(`Le avisamos al cliente del pedido #${p.numero_corto}.`)
  await cargar()
  pintarSheet()
}

// Los avisos automáticos a los clientes los manda la base (no este celular): al salir se avisa al primero,
// y cuando se marca un pedido como entregado o no entregado, se avisa al siguiente. Así el aviso sale
// aunque el repartidor se quede sin señal y sincronice después. "Avisar que voy" es para casos puntuales.

// ---------- Cierre del día ----------
function pintarCierre() {
  if (hoy === 'error') {
    $('vista-cierre').innerHTML = '<button class="back" id="volver-ruta">' + icono('back') + 'Volver a la ruta</button><div class="empty"><b>Resumen del día no disponible</b>No se pudo leer el resumen de hoy. Probá de nuevo en un rato.</div>'
    return
  }
  const lista = hoy || []
  const hechas = lista.filter((e) => e.entrega_estado === 'entregado')
  const abiertas = lista.filter((e) => e.entrega_estado === 'pendiente' || e.entrega_estado === 'en_camino')
  const problemas = lista.filter((e) => e.entrega_estado === 'no_entregado')
  const enEfectivo = hechas.filter((e) => ['efectivo', 'combinado'].includes(e.metodo_pago))
  const esperado = enEfectivo.reduce((a, e) => a + num(e.monto_efectivo), 0)
  const cobrado = enEfectivo.reduce((a, e) => a + (e.monto_cobrado === null || e.monto_cobrado === undefined ? num(e.monto_efectivo) : num(e.monto_cobrado)), 0)
  const diferencia = cobrado - esperado
  const transf = hechas.filter((e) => String(e.estado).startsWith('pendiente')).reduce((a, e) => a + num(e.monto_transferencia), 0)
  const parte = hechas.reduce((a, e) => a + num(e.pago_repartidor), 0)
  $('vista-cierre').innerHTML = `<button class="back" id="volver-ruta">${icono('back')}Volver a la ruta</button>` + (lista.length
    ? `<dl class="ledger">
        <div class="key"><dt>Efectivo para entregar en caja</dt><dd>${peso(cobrado)}</dd></div>
        ${diferencia !== 0 ? `<div class="alerta"><dt>Diferencia con lo esperado</dt><dd>${diferencia > 0 ? '+' : '−'}${esc(money(Math.abs(diferencia)))}</dd></div>` : ''}
        <div><dt>Entregas hechas</dt><dd>${hechas.length} de ${lista.length}</dd></div>
        <div><dt>Pendientes</dt><dd>${abiertas.length}</dd></div>
        <div><dt>Con problema</dt><dd>${problemas.length}</dd></div>
        <div><dt>Transferencias por confirmar</dt><dd>${peso(transf)}</dd></div>
        <div><dt>Tu parte de los envíos</dt><dd>${peso(parte)}</dd></div>
      </dl>
      ${problemas.length ? `<ul class="problemas">${problemas.map((e) => `<li>#${esc(e.numero_corto)} <span>· ${esc(e.motivo_no_entrega || 'sin motivo')}</span></li>`).join('')}</ul>` : ''}
      <p class="note">El efectivo cobrado se entrega en la caja del local. Las transferencias las confirma el local en el panel.</p>`
    : '<div class="empty"><b>Todavía no hay entregas hoy</b>Cuando entregues el primer pedido, acá ves el efectivo que tenés que dejar en caja y lo que te corresponde por los envíos.</div>')
}

// ---------- Navegación ----------
function mostrarVista(v) {
  vista = v
  ;['login', 'ruta', 'cierre'].forEach((n) => $('vista-' + n).classList.toggle('activa', n === v))
  $('title').textContent = v === 'cierre' ? 'Cierre del día' : 'Reparto'
  if (v === 'cierre') pintarCierre()
  if (v === 'ruta') { pintarLista(); if (mapaCtl) setTimeout(() => mapaCtl.redimensionar(), 0) }
  $('main').scrollTop = 0
}

function repintar() {
  const y = $('main').scrollTop
  if (vista === 'ruta') { pintarLista(); actualizarMapa() }
  else if (vista === 'cierre') pintarCierre()
  $('main').scrollTop = y
}

// ---------- Ubicación en vivo (solo cuentas de repartidor) ----------
// Mientras hay un viaje "en camino", el celular le manda su posición al local cada ~10 segundos.
// El local ve una sola posición por repartidor (la última), y solo mientras dura el viaje.
// Hace falta tener la pantalla encendida y esta página abierta: el navegador no deja seguir en segundo plano.
const UBICACION_CADA_MS = 10000
const REINTENTO_BLOQUEO_MS = 60000
let vigilanteId = null
let ultimoEnvio = 0
let reintentarDesde = 0
let ubicacionEstado = 'apagada' // apagada | buscando | activa | denegada
let wakeLock = null

function pintarEstadoUbicacion() {
  let el = document.getElementById('ubic-estado')
  if (ubicacionEstado === 'apagada') { if (el) el.remove(); return }
  if (!el) {
    el = document.createElement('div')
    el.id = 'ubic-estado'
    el.setAttribute('role', 'status')
    el.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:60;padding:8px 12px;border-radius:999px;font-size:12px;line-height:1.3;color:#fff;max-width:calc(100% - 24px);box-shadow:0 2px 8px rgba(0,0,0,.35)'
    document.body.appendChild(el)
  }
  const textos = {
    buscando: 'Buscando tu ubicación…',
    activa: '● Compartiendo tu ubicación con el local',
    denegada: 'Ubicación bloqueada: activala en el navegador para que el local te vea'
  }
  el.textContent = textos[ubicacionEstado] || ''
  el.style.background = ubicacionEstado === 'denegada' ? '#9b1c1c' : '#183D2E'
}

async function pedirPantallaEncendida() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen')
      wakeLock.addEventListener('release', () => { wakeLock = null })
    }
  } catch (e) { /* el celular no lo permite: no pasa nada */ }
}

function soltarPantalla() {
  try { if (wakeLock) wakeLock.release() } catch (e) { /* nada */ }
  wakeLock = null
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && vigilanteId !== null) pedirPantallaEncendida()
})

async function alLlegarPosicion(pos) {
  ubicacionEstado = 'activa'
  pintarEstadoUbicacion()
  const ahora = Date.now()
  if (ahora - ultimoEnvio < UBICACION_CADA_MS) return
  ultimoEnvio = ahora
  const { data, error } = await supabase.rpc('reportar_ubicacion', {
    p_lat: pos.coords.latitude,
    p_lng: pos.coords.longitude,
    p_precision: pos.coords.accuracy
  })
  if (error) { console.error('No se pudo enviar la ubicación:', error.message); return } // sin señal: se reintenta con la próxima posición
  if (data === false) detenerUbicacion() // la base dice que ya no hay un viaje en camino
}

function alFallarPosicion(err) {
  if (err && err.code === 1) {
    // Permiso denegado: se corta y se reintenta en 1 minuto (por si lo activan en los ajustes)
    if (vigilanteId !== null) { navigator.geolocation.clearWatch(vigilanteId); vigilanteId = null }
    ubicacionEstado = 'denegada'
    reintentarDesde = Date.now() + REINTENTO_BLOQUEO_MS
    soltarPantalla()
  } else {
    ubicacionEstado = 'buscando'
  }
  pintarEstadoUbicacion()
}

function iniciarUbicacion() {
  if (vigilanteId !== null || !navigator.geolocation) return
  ubicacionEstado = 'buscando'
  pintarEstadoUbicacion()
  vigilanteId = navigator.geolocation.watchPosition(alLlegarPosicion, alFallarPosicion, { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 })
  pedirPantallaEncendida()
}

function detenerUbicacion() {
  if (vigilanteId !== null) { navigator.geolocation.clearWatch(vigilanteId); vigilanteId = null }
  ubicacionEstado = 'apagada'
  pintarEstadoUbicacion()
  soltarPantalla()
}

// Se llama cada vez que se carga la lista: prende o apaga el envío según haya un viaje en camino.
function gestionarUbicacion() {
  if (!repartidor) return // solo para cuentas de repartidor; el equipo no comparte ubicación
  if (pedidos.some(enCamino)) {
    if (vigilanteId === null && Date.now() >= reintentarDesde) iniciarUbicacion()
  } else if (vigilanteId !== null || ubicacionEstado !== 'apagada') {
    detenerUbicacion()
  }
}

// ---------- Sesión ----------
function pantallaLogin(mensaje = '') {
  $('btn-salir').hidden = true
  $('btn-cierre').hidden = true
  cerrarDetalle()
  $('vista-login').innerHTML = `
    <div class="login"><h2>Entrar al reparto</h2><p>Usá el mismo correo y contraseña del panel de once.</p>
      <label for="correo">Correo</label><input id="correo" type="email" autocomplete="username" inputmode="email">
      <label for="clave">Contraseña</label><input id="clave" type="password" autocomplete="current-password">
      <button class="btn" id="entrar">Entrar</button><div class="err" id="login-error" role="alert">${esc(mensaje)}</div></div>`
  mostrarVista('login')
}

async function entrar() {
  const email = $('correo').value.trim()
  const password = $('clave').value
  if (!email || !password) { $('login-error').textContent = 'Escribí tu correo y tu contraseña.'; return }
  $('entrar').disabled = true
  const { error } = await supabase.auth.signInWithPassword({ email, password })
  if (error) {
    $('entrar').disabled = false
    $('login-error').textContent = 'No se pudo entrar: revisá el correo y la contraseña.'
    return
  }
  await iniciar()
}

async function cargarRepartidor() {
  const { data, error } = await Off.conTiempo(supabase.from('repartidores').select('id, nombre').eq('activo', true).limit(1))
  if (error) return Off.esErrorDeRed(error) ? 'red' : false
  if (!data || !data.length) return false
  repartidor = data[0]
  return true
}

async function iniciar() {
  sesion = await obtenerSesionActual({ forzarRecarga: true })
  const ident = Off.leerIdentidad()
  if (!navigator.onLine && ident && (!sesion || sesion.userId === ident.userId)) {
    // Sin señal al abrir: se usa la última identidad conocida (hay que haber entrado antes con internet)
    sesion = { userId: ident.userId, email: ident.email, rol: ident.rol }
    repartidor = ident.repartidor || null
  } else {
    if (!sesion) { pantallaLogin(navigator.onLine ? '' : 'Sin conexión: conectate a internet para entrar la primera vez.'); return }
    if (!ROLES_OK.includes(sesion.rol)) {
      // Un repartidor entra con su propia cuenta: no tiene rol de equipo, pero tiene su ficha en "repartidores".
      // La base solo le muestra SU ficha y SUS viajes.
      const r = !sesion.rol ? await cargarRepartidor() : false
      if (r === 'red' && ident && ident.userId === sesion.userId) {
        sesion.rol = ident.rol // se cortó la señal justo ahora
        repartidor = ident.repartidor || null
      } else if (r === 'red') {
        pantallaLogin('Sin conexión: conectate a internet para entrar la primera vez.')
        return
      } else if (r !== true) {
        await supabase.auth.signOut()
        pantallaLogin('Tu usuario no tiene permiso para repartir.')
        return
      }
    }
    Off.guardarIdentidad({ userId: sesion.userId, email: sesion.email, rol: sesion.rol, repartidor })
  }
  $('btn-salir').hidden = false
  $('btn-cierre').hidden = false
  // Primero se muestra lo último guardado (aparece al instante, aunque la señal sea mala) y después se actualiza
  if (mostrarDesdeCelular()) mostrarVista('ruta')
  Promise.all([cargarLocal(), cargarTokenMapa()]).then(() => asegurarMapa().then(actualizarMapa))
  await cargar()
  mostrarVista('ruta')
  pintarEstadoRed()
}

// ---------- Eventos ----------
$('app').addEventListener('click', (e) => {
  const t = e.target
  if (t.closest('#entrar')) { entrar(); return }
  if (t.closest('#sheet-cerrar') || t.closest('#sheet-bd')) { cerrarDetalle(); return }
  const filaEl = t.closest('.order')
  if (filaEl) { seleccion = filaEl.dataset.id; abrirDetalle(filaEl.dataset.id); return }
  if (t.closest('#volver-ruta')) { mostrarVista('ruta'); return }
  if (t.closest('#btn-mapa-toggle')) {
    $('mapa-wrap').classList.toggle('oculto')
    try { localStorage.setItem('reparto_mapa_oculto', mapaVisible() ? '0' : '1') } catch (err) { /* sin almacenamiento */ }
    pintarLista()
    if (mapaVisible()) { asegurarMapa().then(() => { if (mapaCtl) { mapaCtl.redimensionar(); actualizarMapa() } }) }
    return
  }
  if (t.closest('#btn-salir-repartir')) { salirARepartir(); return }
  if (t.closest('#btn-avisar')) { avisarAhora(); return }
  const m = t.closest('[data-marcar]')
  if (m) { marcar(m.dataset.marcar); return }
  if (t.closest('#btn-otro-monto')) {
    const campo = $('campo-monto')
    campo.hidden = !campo.hidden
    if (!campo.hidden) $('monto').focus()
    return
  }
  if (t.closest('#btn-no')) { const p = pedidos.find((x) => x.pedido_id === detalleId); if (p) pintarMotivos(p); return }
  if (t.closest('#btn-volver-acciones')) { pintarSheet(); return }
  const mot = t.closest('.motivo')
  if (mot) {
    motivoElegido = mot.dataset.motivo
    document.querySelectorAll('.motivo').forEach((b) => b.setAttribute('aria-pressed', b === mot ? 'true' : 'false'))
    $('campo-otro').hidden = motivoElegido !== 'Otro'
    if (motivoElegido === 'Otro') $('otro').focus()
    revisarMotivo()
    return
  }
  if (t.closest('#btn-confirmar-no')) {
    if (!motivoElegido) return
    const motivo = motivoElegido === 'Otro' ? 'Otro: ' + $('otro').value.trim() : motivoElegido
    marcar('no_entregado', { motivo })
  }
})

$('app').addEventListener('input', (e) => { if (e.target.id === 'otro') revisarMotivo() })

$('app').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.closest('.login')) entrar()
})
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && detalleId) cerrarDetalle()
})

$('btn-cierre').addEventListener('click', () => mostrarVista(vista === 'cierre' ? 'ruta' : 'cierre'))

$('btn-salir').addEventListener('click', async () => {
  const pend = sesion ? Off.leerCola(sesion.userId).length : 0
  if (pend && !confirm(`Tenés ${pend} ${pend === 1 ? 'acción' : 'acciones'} sin enviar. Si cerrás sesión ahora, se envían cuando vuelvas a entrar con tu usuario. ¿Cerrar sesión igual?`)) return
  detenerUbicacion()
  Off.borrarIdentidad()
  await supabase.auth.signOut()
  sesion = null
  repartidor = null
  pantallaLogin()
})

function iconoTema(oscuro) {
  $('btn-tema').innerHTML = icono(oscuro ? 'sun' : 'moon')
}
iconoTema(esOscuro())

$('btn-tema').addEventListener('click', () => {
  const r = document.documentElement
  const oscuro = esOscuro()
  r.dataset.theme = oscuro ? 'light' : 'dark'
  iconoTema(!oscuro)
  if (mapaCtl) mapaCtl.setOscuro(!oscuro)
})

try { if (localStorage.getItem('reparto_mapa_oculto') === '1') $('mapa-wrap').classList.add('oculto') } catch (e) { /* sin almacenamiento */ }

setInterval(async () => {
  if (!sesion || ocupado || document.visibilityState !== 'visible') return
  if (!(await cargar())) return
  repintar()
  if (detalleId) {
    const p = pedidos.find((x) => x.pedido_id === detalleId)
    const escribiendo = document.activeElement && $('sheet').contains(document.activeElement) && document.activeElement.tagName === 'INPUT'
    if (!p) { cerrarDetalle(); toast('Ese pedido ya no está en tu lista.') }
    else if (firmaDe(p) !== firmaSheet && !escribiendo) pintarSheet()
  }
}, REFRESCO_MS)

// Al volver la señal: se mandan las acciones guardadas, se actualiza la lista y se reintenta el mapa.
window.addEventListener('online', async () => {
  pintarEstadoRed()
  if (!sesion || ocupado) return
  if (!tokenValido()) await Promise.all([cargarLocal(), cargarTokenMapa()])
  if (mapaEstado === 'error' && !mapaCtl && tokenValido()) { mapaEstado = 'sin-iniciar'; asegurarMapa().then(actualizarMapa) }
  if (await cargar()) repintar()
})
window.addEventListener('offline', () => {
  pintarEstadoRed()
  if (sesion) repintar()
})

// Que la app abra aunque no haya señal (guarda los archivos de la app en el celular).
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('reparto-sw.js', { scope: './reparto' }).catch((e) => console.error('No se pudo preparar el modo sin conexión:', e))
}

iniciar()
