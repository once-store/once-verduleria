import { supabase, obtenerSesionActual, aplicarVisibilidadSidebarPorRol } from './sesion.js'
import { interpretar, prepararCatalogo, normalizar } from './presupuestos-parser.js'

// Presupuestos de proveedores mayoristas: solo información de precios. No crea lotes, no mueve stock,
// no registra pagos ni movimientos: las compras reales siguen funcionando por Mercadería, sin cambios.
// Todo lo que cargás se guarda primero en el celular y se envía a la base apenas hay señal.

const $ = (id) => document.getElementById(id)
const esc = (t) => { const d = document.createElement('div'); d.textContent = t == null ? '' : String(t); return d.innerHTML }
const money = (n) => '$' + Math.round(Number(n) || 0).toLocaleString('es-AR')
const hoyAR = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Argentina/La_Rioja' })
const fechaCorta = (iso) => { const [a, m, d] = String(iso).slice(0, 10).split('-'); return `${d}/${m}` }
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now() + '-' + Math.random().toString(16).slice(2))

// ---------- Almacenamiento en el celular ----------
const LS = {
  get(k, d) { try { const t = localStorage.getItem('presup_' + k); return t ? JSON.parse(t) : d } catch (e) { return d } },
  set(k, v) { try { localStorage.setItem('presup_' + k, JSON.stringify(v)); return true } catch (e) { return false } },
  del(k) { try { localStorage.removeItem('presup_' + k) } catch (e) { /* nada */ } }
}

// Con "señal" pero sin datos, un pedido puede quedar colgado: pasado el tope se lo toma como error de red
const conTiempo = (promesa, ms = 12000) => Promise.race([promesa, new Promise((r) => setTimeout(() => r({ data: null, error: { message: 'Sin respuesta', code: '' } }), ms))])
const esErrorDeRed = (e) => !!e && (!e.code || !/^(PGRST\d+|[0-9A-Z]{5})$/.test(String(e.code)))

// ---------- Estado ----------
let catalogoCrudo = null // { productos, alias, proveedores }
let catalogo = null // preparado para el lector
let visita = null
let anteriores = LS.get('anteriores', {})
let pendientes = LS.get('pendientes', []) // visitas con cambios que todavía no se enviaron
let enviando = false
let temporizador = null
const erroresEnvio = new Map()

// ---------- Entrada: solo el Dueño ----------
const sesion = await obtenerSesionActual({ forzarRecarga: true })
if (!sesion || sesion.rol !== 'dueno') {
  window.location.href = 'admin-v2.html'
} else {
  aplicarVisibilidadSidebarPorRol(sesion.rol)
  $('vista-presupuestos').classList.remove('oculto')
  iniciar()
}

$('btn-salir').addEventListener('click', async () => {
  if (pendientes.length && !confirm(`Tenés ${pendientes.length} ${pendientes.length === 1 ? 'visita' : 'visitas'} con cambios sin enviar. Si cerrás sesión, se envían cuando vuelvas a entrar. ¿Cerrar sesión igual?`)) return
  await supabase.auth.signOut()
  window.location.href = 'admin-v2.html'
})

async function iniciar() {
  await cargarCatalogo()
  await sincronizar()
  await cargarLista()
  setInterval(() => { if (pendientes.length) sincronizar() }, 20000)
  window.addEventListener('online', async () => { await sincronizar(); if (!visita) cargarLista() })
  window.addEventListener('offline', pintarEstado)
  const abierta = LS.get('abierta', null)
  if (abierta && LS.get('visita_' + abierta, null)) abrirVisita(abierta)
}

// ---------- Catálogo ----------
async function cargarCatalogo() {
  const { data, error } = await conTiempo(supabase.rpc('obtener_catalogo_presupuesto'))
  if (!error && data) { catalogoCrudo = data; LS.set('catalogo', data) } else catalogoCrudo = LS.get('catalogo', null)
  if (!catalogoCrudo) { mensaje('Necesito internet la primera vez para traer tu catálogo de productos y proveedores.'); return }
  prepararCatalogoLocal()
}

function prepararCatalogoLocal() {
  catalogo = prepararCatalogo(catalogoCrudo)
  $('pre-catalogo').innerHTML = catalogoCrudo.productos.map((p) => `<option value="${esc(p.nombre)}">`).join('')
}

// ---------- Mensajes ----------
function mensaje(texto) {
  const el = $('pre-mensaje')
  if (!texto) { el.classList.add('oculto'); el.textContent = ''; return }
  el.textContent = texto
  el.classList.remove('oculto')
}

// ---------- Lista de visitas ----------
async function cargarLista() {
  const { data, error } = await conTiempo(supabase.rpc('obtener_visitas_mayorista', { p_limite: 60 }))
  let lista
  if (!error && Array.isArray(data)) { lista = data; LS.set('lista', data) } else lista = LS.get('lista', [])
  // Visitas que todavía no llegaron a la base (cargadas sin señal)
  pendientes.forEach((id) => {
    const v = LS.get('visita_' + id, null)
    if (v && !lista.some((x) => x.id === id)) {
      lista = [{ id, proveedor: v.proveedor_nombre || 'Sin proveedor', fecha: v.fecha, estado: v.estado, renglones: v.items.length, a_revisar: v.items.filter((i) => i.a_revisar).length }, ...lista]
    }
  })
  if (!lista.length) {
    $('pre-lista').innerHTML = '<p class="muted">Todavía no hay visitas. Tocá "Nueva visita" cuando vayas al mercado.</p>'
  } else {
    $('pre-lista').innerHTML = lista.map((v) => {
      const sinEnviar = pendientes.includes(v.id)
      return `
      <div class="pre-vc" data-abrir="${esc(v.id)}">
        <div class="pre-fila"><strong>${esc(v.proveedor)}</strong><span class="pre-sub">${fechaCorta(v.fecha)}</span></div>
        <div class="pre-sub" style="margin-top:4px;">${v.renglones} ${v.renglones === 1 ? 'renglón' : 'renglones'}
          ${v.a_revisar > 0 ? `<span class="pre-chip aviso">⚠ ${v.a_revisar} por revisar</span>` : ''}
          <span class="pre-chip ${v.estado === 'cerrada' ? 'ok' : ''}">${v.estado === 'cerrada' ? 'Cerrada' : 'Borrador'}</span>
          ${sinEnviar ? '<span class="pre-chip aviso">Sin enviar</span>' : ''}</div>
      </div>`
    }).join('')
  }
  pintarPendientes()
}

function pintarPendientes() {
  const el = $('pre-pendientes')
  if (!pendientes.length) { el.classList.add('oculto'); return }
  el.textContent = navigator.onLine
    ? `Enviando ${pendientes.length} ${pendientes.length === 1 ? 'visita' : 'visitas'}…`
    : `Sin conexión: ${pendientes.length} ${pendientes.length === 1 ? 'visita guardada' : 'visitas guardadas'} en el celular. Se envían solas cuando vuelva la señal.`
  el.classList.remove('oculto')
}

$('pre-lista').addEventListener('click', (e) => {
  const tarjeta = e.target.closest('[data-abrir]')
  if (tarjeta) abrirVisita(tarjeta.dataset.abrir)
})

// ---------- Abrir, crear y cerrar una visita ----------
function mostrarVista(nombre) {
  $('pre-vista-lista').classList.toggle('oculto', nombre !== 'lista')
  $('pre-vista-visita').classList.toggle('oculto', nombre !== 'visita')
  $('pre-vista-comparar').classList.toggle('oculto', nombre !== 'comparar')
  $('pre-tabs').classList.toggle('oculto', nombre === 'visita')
  $('pre-tab-visitas').classList.toggle('sel', nombre === 'lista')
  $('pre-tab-comparar').classList.toggle('sel', nombre === 'comparar')
  window.scrollTo({ top: 0 })
}

$('pre-tab-visitas').addEventListener('click', () => { mostrarVista('lista'); cargarLista() })
$('pre-tab-comparar').addEventListener('click', () => { mostrarVista('comparar'); cargarComparativo() })

$('pre-nueva').addEventListener('click', () => {
  if (!catalogo) { mensaje('Todavía no se cargó el catálogo. Conectate a internet una vez y volvé a intentar.'); return }
  visita = { id: uuid(), proveedor_id: null, proveedor_nombre: null, fecha: hoyAR(), estado: 'borrador', notas: null, items: [], rev: 0, enServidor: false }
  LS.set('abierta', visita.id)
  mostrarVisita()
})

async function abrirVisita(id) {
  const local = LS.get('visita_' + id, null)
  if (local && pendientes.includes(id)) visita = local
  else {
    const { data, error } = await conTiempo(supabase.rpc('obtener_visita_mayorista', { p_id: id }))
    if (!error && data) {
      visita = { ...data.visita, proveedor_nombre: data.visita.proveedor_nombre, items: data.items, rev: 0, enServidor: true }
    } else if (local) visita = local
    else { alert('No se pudo abrir la visita. Probá de nuevo cuando tengas señal.'); return }
  }
  LS.set('abierta', visita.id)
  mostrarVisita()
}

function mostrarVisita() {
  mostrarVista('visita')
  $('pre-fecha').value = visita.fecha
  $('pre-texto').value = LS.get('texto', '') || ''
  mensaje(null)
  pintarProveedores()
  pintarItems()
  pintarEstado()
  cargarAnteriores()
}

$('pre-volver').addEventListener('click', async () => {
  if (!visita) return
  if (!visita.items.length && !visita.enServidor) descartarLocal(visita.id) // visita vacía que nunca se envió: no queda nada
  LS.del('abierta')
  visita = null
  mostrarVista('lista')
  await sincronizar()
  cargarLista()
})

function descartarLocal(id) {
  LS.del('visita_' + id)
  pendientes = pendientes.filter((x) => x !== id)
  LS.set('pendientes', pendientes)
}

$('pre-fecha').addEventListener('change', () => {
  if (!visita || !$('pre-fecha').value) return
  visita.fecha = $('pre-fecha').value
  marcarCambio()
})

$('pre-cerrar').addEventListener('click', async () => {
  if (!visita) return
  const dudosos = visita.items.filter((i) => i.a_revisar).length
  if (visita.estado !== 'cerrada') {
    if (dudosos && !confirm(`Hay ${dudosos} ${dudosos === 1 ? 'renglón' : 'renglones'} por revisar. ¿Cerrar la visita igual?`)) return
    visita.estado = 'cerrada'
    marcarCambio()
    $('pre-volver').click()
  } else {
    visita.estado = 'borrador'
    marcarCambio()
    pintarEstado()
    pintarBotonCerrar()
  }
})

function pintarBotonCerrar() {
  $('pre-cerrar').textContent = visita && visita.estado === 'cerrada' ? 'Reabrir visita' : 'Cerrar visita'
}

$('pre-eliminar').addEventListener('click', async () => {
  if (!visita) return
  if (!confirm('¿Eliminar esta visita con todos sus renglones? No se puede deshacer.')) return
  const id = visita.id
  if (visita.enServidor) {
    const { error } = await conTiempo(supabase.rpc('eliminar_visita_mayorista', { p_id: id }))
    if (error) { alert(esErrorDeRed(error) ? 'Sin señal: no se pudo eliminar ahora. Probá de nuevo cuando vuelva.' : 'No se pudo eliminar: ' + error.message); return }
  }
  descartarLocal(id)
  LS.del('abierta')
  visita = null
  mostrarVista('lista')
  cargarLista()
})

// ---------- Proveedores ----------
function pintarProveedores() {
  const provs = [...((catalogoCrudo && catalogoCrudo.proveedores) || [])]
  const ultimo = LS.get('ultimo_prov', null)
  provs.sort((a, b) => (a.id === ultimo ? -1 : b.id === ultimo ? 1 : 0))
  const otro = visita.proveedor_nombre && !visita.proveedor_id ? `<button type="button" class="pre-prov sel" data-prov="">${esc(visita.proveedor_nombre)}</button>` : ''
  $('pre-provs').innerHTML = otro + provs.map((p) =>
    `<button type="button" class="pre-prov ${p.id === visita.proveedor_id ? 'sel' : ''}" data-prov="${esc(p.id)}">${esc(p.nombre)}</button>`
  ).join('') + '<button type="button" class="pre-prov" data-prov-otro="1">+ Otro</button>'
}

$('pre-provs').addEventListener('click', async (e) => {
  const otro = e.target.closest('[data-prov-otro]')
  if (otro) {
    const nombre = (prompt('Nombre del proveedor o puesto:') || '').trim()
    if (!nombre) return
    // Se crea en la lista de proveedores de Mercadería (la misma que usa Compras); sin señal queda como texto
    const { data, error } = await conTiempo(supabase.rpc('crear_proveedor', { p_nombre: nombre }))
    if (!error && data) {
      catalogoCrudo.proveedores.push({ id: data, nombre })
      LS.set('catalogo', catalogoCrudo)
      visita.proveedor_id = data
      visita.proveedor_nombre = nombre
    } else { visita.proveedor_id = null; visita.proveedor_nombre = nombre }
    LS.set('ultimo_prov', visita.proveedor_id)
    marcarCambio(); pintarProveedores()
    return
  }
  const btn = e.target.closest('[data-prov]')
  if (!btn) return
  const id = btn.dataset.prov
  if (id) {
    const p = catalogoCrudo.proveedores.find((x) => x.id === id)
    visita.proveedor_id = id
    visita.proveedor_nombre = p ? p.nombre : null
    LS.set('ultimo_prov', id)
  }
  marcarCambio(); pintarProveedores()
})

// ---------- Cargar texto ----------
$('pre-texto').addEventListener('input', () => LS.set('texto', $('pre-texto').value))

function filaAItem(f) {
  return {
    id: uuid(), texto_original: f.texto_original, frase: f.frase, producto_id: f.producto_id, producto_texto: f.producto_texto,
    precio: f.precio, presentacion: f.presentacion, peso_kg: f.peso_kg, calidad: f.calidad, observacion: f.observacion,
    disponible: f.disponible, a_revisar: f.a_revisar, nuevo: f.nuevo, preferido: !!f.preferido, estrellas: f.estrellas || (f.preferido ? 3 : null), candidatos: f.candidatos || null, sugerencia_precio: f.sugerencia_precio || null, motivos: f.motivos || []
  }
}

function agregarTexto() {
  if (!visita) return
  const texto = $('pre-texto').value.trim()
  if (!texto) return
  if (!catalogo) { mensaje('Todavía no se cargó el catálogo de productos. Conectate a internet una vez y volvé a intentar.'); return }
  const filas = interpretar(texto, catalogo)
  if (!filas.length) { mensaje(`No pude entender "${texto}". Probá así: "papa 11 mil y 14 mil" (producto y precio).`); return }
  filas.forEach((f) => visita.items.push(filaAItem(f)))
  $('pre-texto').value = ''
  LS.del('texto')
  marcarCambio()
  pintarItems()
  const dudosos = filas.filter((f) => f.a_revisar).length
  mensaje(dudosos ? `Agregué ${filas.length} ${filas.length === 1 ? 'renglón' : 'renglones'}. ${dudosos === 1 ? 'Hay 1 para revisar' : 'Hay ' + dudosos + ' para revisar'} (marcados en amarillo).` : `Agregué ${filas.length} ${filas.length === 1 ? 'renglón' : 'renglones'}.`)
  cargarAnteriores()
  const ultimo = $('pre-items').lastElementChild
  if (ultimo) ultimo.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

$('pre-agregar').addEventListener('click', agregarTexto)
$('pre-texto').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) agregarTexto() })

// Dictado con el micrófono de la página (si el navegador lo permite). Siempre se puede usar el micrófono del teclado.
const Reconocimiento = window.SpeechRecognition || window.webkitSpeechRecognition
if (Reconocimiento) {
  let rec = null
  let escuchando = false
  $('pre-dictar').classList.remove('oculto')
  $('pre-dictar').addEventListener('click', () => {
    if (escuchando && rec) { rec.stop(); return }
    rec = new Reconocimiento()
    rec.lang = 'es-AR'
    rec.continuous = true
    rec.interimResults = false
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (e.results[i].isFinal) {
          const t = e.results[i][0].transcript.trim()
          if (t) { $('pre-texto').value = ($('pre-texto').value.trim() ? $('pre-texto').value.trim() + '\n' : '') + t; LS.set('texto', $('pre-texto').value) }
        }
      }
    }
    rec.onend = () => { escuchando = false; $('pre-dictar').textContent = '🎤 Dictar' }
    rec.onerror = (e) => { escuchando = false; $('pre-dictar').textContent = '🎤 Dictar'; if (e.error === 'not-allowed') mensaje('El navegador no dejó usar el micrófono. Podés usar el micrófono del teclado.') }
    try { rec.start(); escuchando = true; $('pre-dictar').textContent = '⏹ Parar' } catch (err) { /* ya estaba escuchando */ }
  })
}

// ---------- Renglones ----------
function precioPorKg(i) { return i.precio != null && i.peso_kg ? i.precio / i.peso_kg : null }

function pintarItems() {
  const items = visita.items
  items.forEach((i) => { if (i.estrellas == null && i.preferido) i.estrellas = 3 })
  const dudosos = items.filter((i) => i.a_revisar).length
  $('pre-resumen').textContent = items.length ? `${items.length} ${items.length === 1 ? 'renglón' : 'renglones'}${dudosos ? ` · ${dudosos} por revisar` : ''}` : ''
  pintarBotonCerrar()
  if (!items.length) { $('pre-items').innerHTML = '<p class="muted">Todavía no cargaste nada en esta visita.</p>'; return }
  $('pre-items').innerHTML = items.map((i) => {
    const detalle = [i.presentacion, i.peso_kg ? `${i.peso_kg} kg` : null, i.calidad, i.observacion].filter(Boolean).map(esc).join(' · ')
    const kg = precioPorKg(i)
    const prev = (i.producto_id && anteriores[i.producto_id]) || []
    const antes = prev.slice(0, 2).map((p) => `${money(p.precio)}${p.presentacion ? ' ' + esc(p.presentacion) : ''} · ${esc(p.proveedor)} · ${fechaCorta(p.fecha)}${p.precio_kg ? ` (≈ ${money(p.precio_kg)}/kg)` : ''}${p.preferido ? ' · te gustó' : ''}`).join(' | ')
    const opciones = i.candidatos && i.candidatos.length
      ? `<div class="pre-opciones">${i.candidatos.map((c) => `<button type="button" class="pre-opcion" data-elegir="${esc(i.id)}" data-prod="${esc(c.id)}">${esc(c.nombre)}</button>`).join('')}</div>` : ''
    const sugerencia = i.sugerencia_precio
      ? `<div class="pre-opciones"><button type="button" class="pre-opcion" data-sug="${esc(i.id)}">¿Es ${money(i.sugerencia_precio)}?</button></div>` : ''
    const motivos = (i.motivos || []).filter((m) => !/Cuál|^¿\$/.test(m)).map(esc).join(' · ')
    return `
      <div class="pre-item ${i.a_revisar ? 'dudoso' : ''}" data-id="${esc(i.id)}">
        <div class="pre-item-cab">
          <div>
            <span class="pre-item-nombre">${esc(i.producto_texto)}</span>
            ${i.estrellas ? `<span class="pre-chip ok">${'★'.repeat(i.estrellas)} ${['', 'Floja', 'Normal', 'Muy buena'][i.estrellas]}</span>` : ''}
            ${i.nuevo ? '<span class="pre-chip nuevo">Nuevo</span>' : ''}
            ${i.candidatos && i.candidatos.length ? '<span class="pre-chip aviso">¿Cuál?</span>' : ''}
            ${!i.disponible ? '<span class="pre-chip no">No hay</span>' : ''}
          </div>
          <span class="pre-precio">${i.precio != null ? money(i.precio) : '—'}</span>
        </div>
        ${detalle ? `<div class="pre-detalle">${detalle}</div>` : ''}
        ${kg ? `<div class="pre-detalle">≈ ${money(kg)} por kilo</div>` : ''}
        ${motivos ? `<div class="pre-detalle" style="color:#7a4a00;">${motivos}</div>` : ''}
        ${antes ? `<div class="pre-antes">Antes: ${antes}</div>` : ''}
        ${opciones}${sugerencia}
        <div class="pre-estrellas" role="group" aria-label="Calidad de ${esc(i.producto_texto)}">
          ${[1,2,3].map((n) => `<button type="button" class="pre-estrella ${i.estrellas >= n ? 'on' : ''}" data-estrella="${esc(i.id)}" data-valor="${n}" aria-label="${n} estrella${n > 1 ? 's' : ''}: ${['','floja','normal','muy buena'][n]}" aria-pressed="${i.estrellas === n}">${i.estrellas >= n ? '★' : '☆'}</button>`).join('')}
        </div>
          <button type="button" class="pre-link" data-editar="${esc(i.id)}">Editar</button>
          <button type="button" class="pre-link rojo" data-quitar="${esc(i.id)}">Quitar</button>
        </div>
      </div>`
  }).join('')
}

$('pre-items').addEventListener('click', async (e) => {
  const btn = e.target.closest('button')
  if (!btn || !visita) return
  const id = btn.dataset.elegir || btn.dataset.sug || btn.dataset.editar || btn.dataset.quitar || btn.dataset.estrella
  const item = visita.items.find((x) => x.id === id)
  if (!item) return
  if (btn.dataset.elegir) {
    const prod = catalogoCrudo.productos.find((p) => p.id === btn.dataset.prod)
    if (prod) { asignarProducto(item, prod); marcarCambio(); pintarItems(); cargarAnteriores() }
  } else if (btn.dataset.sug) {
    item.precio = item.sugerencia_precio; item.sugerencia_precio = null
    item.motivos = (item.motivos || []).filter((m) => !/^¿\$/.test(m))
    item.a_revisar = !!(item.candidatos && item.candidatos.length) || (item.motivos || []).length > 0
    marcarCambio(); pintarItems()
  } else if (btn.dataset.estrella) {
    item.estrellas = item.estrellas === Number(btn.dataset.valor) ? null : Number(btn.dataset.valor)
    item.preferido = item.estrellas === 3 // compatibilidad con visitas y versiones anteriores
    marcarCambio(); pintarItems()
  } else if (btn.dataset.editar) {
    abrirEdicion(item)
  } else if (btn.dataset.quitar) {
    if (!confirm(`¿Quitar "${item.producto_texto}" ${item.precio != null ? money(item.precio) : ''}?`)) return
    visita.items = visita.items.filter((x) => x.id !== id)
    marcarCambio(); pintarItems()
  }
})

// Al elegir qué producto es, el sistema aprende: la próxima vez que digas lo mismo, lo reconoce solo
function asignarProducto(item, prod) {
  item.producto_id = prod.id
  item.producto_texto = prod.nombre
  item.candidatos = null
  item.nuevo = false
  item.motivos = (item.motivos || []).filter((m) => !/Cuál|parecido/.test(m))
  item.a_revisar = item.motivos.length > 0
  aprenderAlias(item.frase, prod)
}

async function aprenderAlias(frase, prod) {
  const f = (frase || '').trim()
  if (f.length < 2 || normalizar(f) === normalizar(prod.nombre)) return
  const { error } = await conTiempo(supabase.rpc('guardar_alias_producto', { p_alias: f, p_producto_id: prod.id }))
  if (error) return // sin señal: no pasa nada, se aprende la próxima vez
  catalogoCrudo.alias = [...(catalogoCrudo.alias || []).filter((a) => normalizar(a.alias) !== normalizar(f)), { alias: f.toLowerCase(), producto_id: prod.id }]
  LS.set('catalogo', catalogoCrudo)
  prepararCatalogoLocal()
}

// ---------- Editar un renglón ----------
let editando = null
function abrirEdicion(item) {
  editando = item
  $('pre-e-producto').value = item.producto_texto || ''
  $('pre-e-precio').value = item.precio != null ? String(item.precio) : ''
  $('pre-e-pres').value = item.presentacion || ''
  $('pre-e-peso').value = item.peso_kg != null ? String(item.peso_kg) : ''
  $('pre-e-cal').value = item.calidad || ''
  $('pre-e-obs').value = item.observacion || ''
  $('pre-e-nohay').checked = !item.disponible
  $('pre-e-error').classList.add('oculto')
  $('pre-dlg').showModal()
}

$('pre-e-cancelar').addEventListener('click', () => $('pre-dlg').close())

$('pre-form').addEventListener('submit', (e) => {
  e.preventDefault()
  if (!editando) return
  const nombre = $('pre-e-producto').value.trim()
  const noHay = $('pre-e-nohay').checked
  const precioTxt = $('pre-e-precio').value.trim()
  const precio = precioTxt === '' ? null : Number(precioTxt)
  const pesoTxt = $('pre-e-peso').value.trim()
  const peso = pesoTxt === '' ? null : Number(pesoTxt)
  const error = (t) => { $('pre-e-error').textContent = t; $('pre-e-error').classList.remove('oculto') }
  if (!nombre) return error('Escribí el producto.')
  if (precio != null && (!Number.isFinite(precio) || precio < 0)) return error('El precio tiene que ser 0 o más.')
  if (peso != null && (!Number.isFinite(peso) || peso <= 0)) return error('El peso tiene que ser mayor a 0.')
  const prod = catalogo && catalogo.productos.find((p) => p.n === normalizar(nombre))
  const it = editando
  if (prod) {
    const antesSinProducto = !it.producto_id || !!it.candidatos
    it.producto_id = prod.id; it.producto_texto = prod.nombre; it.nuevo = false
    if (antesSinProducto) aprenderAlias(it.frase, catalogoCrudo.productos.find((p) => p.id === prod.id)) // lo eligió a mano: se aprende
  } else { it.producto_id = null; it.producto_texto = nombre; it.nuevo = true }
  it.candidatos = null
  it.disponible = !noHay
  it.precio = noHay ? null : precio
  it.presentacion = $('pre-e-pres').value.trim() || null
  it.peso_kg = peso
  it.calidad = $('pre-e-cal').value.trim() || null
  it.observacion = $('pre-e-obs').value.trim() || null
  it.sugerencia_precio = null
  it.motivos = []
  it.preferido = it.preferido === true
  it.a_revisar = it.disponible && it.precio == null // revisado a mano: solo queda dudoso si falta el precio
  $('pre-dlg').close()
  editando = null
  marcarCambio(); pintarItems(); cargarAnteriores()
})

// ---------- Precios de visitas anteriores ----------
async function cargarAnteriores() {
  if (!visita || !navigator.onLine) return
  const ids = [...new Set(visita.items.map((i) => i.producto_id).filter(Boolean))]
  if (!ids.length) return
  const { data, error } = await conTiempo(supabase.rpc('obtener_precios_anteriores', { p_producto_ids: ids, p_excluir_visita: visita.id }))
  if (error || !data) return
  anteriores = { ...anteriores, ...data }
  LS.set('anteriores', anteriores)
  if (visita) pintarItems()
}

// ---------- Comparar proveedores ----------
// De cada producto: TODOS los renglones de la última visita de cada proveedor en el período. Se compara por kilo cuando hay
// peso en al menos dos proveedores; si no, solo entre envases iguales (cajón con cajón). Nunca se inventa un peso.
let diasComp = 7
let prioridadComp = LS.get('prioridad_comp', 'precio')
let compFilas = null
let compCuando = null

async function cargarComparativo() {
  $('pre-comp-lista').innerHTML = '<p class="muted">Cargando…</p>'
  const { data, error } = await conTiempo(supabase.rpc('obtener_comparativo_presupuestos', { p_dias: diasComp }))
  if (!error && Array.isArray(data)) {
    compFilas = data; compCuando = new Date()
    LS.set('comp_' + diasComp, { filas: data, en: compCuando.toISOString() })
  } else {
    const c = LS.get('comp_' + diasComp, null)
    compFilas = c ? c.filas : null
    compCuando = c ? new Date(c.en) : null
  }
  pintarComparativo()
}

function hace(fecha) {
  const d = Math.round((Date.parse(hoyAR()) - Date.parse(String(fecha).slice(0, 10))) / 86400000)
  return d <= 0 ? 'hoy' : d === 1 ? 'ayer' : `hace ${d} días`
}
const claveProv = (f) => f.proveedor_id || f.proveedor
const pct = (a, b) => (b ? (a / b - 1) * 100 : null)
const fmtPct = (p) => `${p > 0 ? '+' : ''}${Math.round(p)}%`

function analizarGrupo(filas) {
  const disp = filas.filter((f) => f.disponible && f.precio != null)
  const conKg = disp.filter((f) => f.precio_kg != null)
  let modo = null
  let minv = null
  let compara = new Set() // renglones que entran en la comparación
  if (conKg.length >= 2 && new Set(conKg.map(claveProv)).size >= 2) {
    modo = 'kg'
    minv = Math.min(...conKg.map((f) => Number(f.precio_kg)))
    conKg.forEach((f) => compara.add(f))
  } else {
    const porEnvase = new Map()
    disp.forEach((f) => { const k = normalizar(f.presentacion || ''); if (k) porEnvase.set(k, [...(porEnvase.get(k) || []), f]) })
    for (const lista of porEnvase.values()) {
      if (new Set(lista.map(claveProv)).size >= 2) { modo = 'envase'; minv = Math.min(...lista.map((f) => Number(f.precio))); lista.forEach((f) => compara.add(f)); break }
    }
  }
  const valor = (f) => (modo === 'kg' ? Number(f.precio_kg) : Number(f.precio))
  const estrellas = (f) => Number(f.estrellas_promedio_3 ?? f.estrellas) || 0
  filas.forEach((f) => {
    f._c = { entra: compara.has(f), barato: false, sobre: null, falta: false, variacion: null }
    if (compara.has(f)) { f._c.barato = valor(f) === minv; f._c.sobre = pct(valor(f), minv) }
    else if (f.disponible && f.precio != null && f.precio_kg == null && modo) f._c.falta = true
    // variación contra la vez anterior de ese proveedor (por kilo si se puede, si no, por precio y mismo envase)
    if (f.precio_kg != null && f.anterior_precio_kg != null) f._c.variacion = pct(Number(f.precio_kg), Number(f.anterior_precio_kg))
    else if (f.precio != null && f.anterior_precio != null && normalizar(f.presentacion || '') === normalizar(f.anterior_presentacion || '')) f._c.variacion = pct(Number(f.precio), Number(f.anterior_precio))
  })
  const valores = [...compara].map(valor)
  const spread = valores.length >= 2 ? Math.max(...valores) / Math.min(...valores) - 1 : 0
  // orden: los comparables por valor; después los demás
  filas.sort((a, b) => {
    if (b._c.entra !== a._c.entra) return Number(b._c.entra) - Number(a._c.entra)
    if (!a._c.entra) return Number(b.disponible) - Number(a.disponible) || String(a.proveedor).localeCompare(b.proveedor)
    if (prioridadComp === 'calidad' && estrellas(a) !== estrellas(b)) return estrellas(b) - estrellas(a)
    const diferencia = Math.abs(valor(a) - valor(b)) / Math.max(Math.min(valor(a), valor(b)), 1)
    if (prioridadComp === 'precio' && diferencia <= .05 && estrellas(a) !== estrellas(b)) return estrellas(b) - estrellas(a)
    return valor(a) - valor(b)
  })
  return { modo, minv, spread, comparable: !!modo }
}

function filaComparativoHtml(f, modo) {
  const c = f._c
  const detalle = [f.presentacion, f.peso_kg ? `${Number(f.peso_kg)} kg` : null, f.calidad, f.observacion].filter(Boolean).map(esc).join(' · ')
  const promedio = f.estrellas_promedio_3 == null ? null : Number(f.estrellas_promedio_3)
  const estrellasActuales = f.estrellas == null ? null : Number(f.estrellas)
  const calidad = promedio != null ? `<span class="pre-chip ok">Promedio ${promedio.toFixed(1)} / 3 · ${Number(f.visitas_calificadas_3 || 0)} visitas</span>` : (estrellasActuales ? `<span class="pre-chip ok">${'★'.repeat(estrellasActuales)} hoy</span>` : '<span class="pre-chip">Sin calificar</span>')
  const barato = c.barato ? `<span class="pre-chip verde">${modo === 'kg' ? 'Más barato por kilo' : 'Más barato (mismo envase)'}</span>` : ''
  const sobre = c.entra && !c.barato && c.sobre != null ? `<span class="pre-chip aviso">${fmtPct(c.sobre)} sobre el más barato</span>` : ''
  const falta = c.falta ? `<span class="pre-chip aviso">Falta el peso para comparar</span> <button type="button" class="pre-link" data-ver-visita="${esc(f.visita_id)}">Completar</button>` : ''
  const variacion = c.variacion != null && Math.abs(c.variacion) >= 1
    ? `<span class="pre-chip ${c.variacion > 0 ? 'sube' : 'baja'}">${c.variacion > 0 ? '▲' : '▼'} ${fmtPct(c.variacion)} vs ${fechaCorta(f.anterior_fecha)}</span>` : ''
  if (!f.disponible) {
    return `<div class="pre-cfila nohay"><div><div class="pre-cprov">${esc(f.proveedor)}</div><div class="pre-cdet">No tenía · ${hace(f.fecha)}</div></div><div class="pre-ckg">—</div></div>`
  }
  return `
    <div class="pre-cfila ${c.barato ? 'barato' : ''}">
      <div>
        <div class="pre-cprov">${esc(f.proveedor)}</div>
        <div class="pre-cdet">${money(f.precio)}${detalle ? ' · ' + detalle : ''} · ${hace(f.fecha)}</div>
        <div style="margin-top:4px;">${calidad}${barato}${sobre}${variacion}${falta}</div>
      </div>
      <div class="pre-ckg">${f.precio_kg != null ? money(f.precio_kg) + '<small>por kilo</small>' : '—<small>por kilo</small>'}</div>
    </div>`
}

function pintarComparativo() {
  const lista = $('pre-comp-lista')
  const info = $('pre-comp-info')
  if (!compFilas) { lista.innerHTML = '<p class="muted">No se pudo cargar el comparativo. Probá de nuevo con señal.</p>'; info.textContent = ''; return }
  const grupos = new Map()
  compFilas.forEach((f) => { const k = f.grupo || f.producto; if (!grupos.has(k)) grupos.set(k, []); grupos.get(k).push({ ...f }) })
  const analizados = [...grupos.entries()].map(([k, filas]) => ({ k, filas, producto: filas[0].producto, enCatalogo: filas[0].en_catalogo, ...analizarGrupo(filas) }))
  const soloComp = $('pre-solo-comp').checked
  const q = normalizar($('pre-buscar').value)
  analizados.sort((a, b) => (b.comparable - a.comparable) || (b.spread - a.spread) || a.producto.localeCompare(b.producto))
  const visibles = analizados.filter((g) => (!soloComp || g.comparable) && (!q || normalizar(g.producto).includes(q)))
  const nComp = analizados.filter((g) => g.comparable).length
  info.textContent = `${nComp} de ${analizados.length} productos se pueden comparar${!navigator.onLine && compCuando ? ` · Sin conexión: datos de las ${compCuando.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', hour12: false })}` : ''}.`
  if (!analizados.length) { lista.innerHTML = '<p class="muted">Todavía no hay visitas en este período. Cargá una visita y vuelve acá.</p>'; return }
  if (!visibles.length) { lista.innerHTML = `<p class="muted">${q ? 'Ningún producto coincide con la búsqueda.' : 'Ningún producto tiene dos proveedores con peso o envase igual todavía. Probá sacar "Solo comparables".'}</p>`; return }
  lista.innerHTML = visibles.map((g) => {
    const provs = new Set(g.filas.map(claveProv)).size
    const barato = g.comparable ? g.filas.find((f) => f._c.barato) : null
    const pref = g.filas.filter((f) => (f.estrellas_promedio_3 != null || f.estrellas != null) && f._c.entra).sort((a, b) => (Number(b.estrellas_promedio_3 ?? b.estrellas) - Number(a.estrellas_promedio_3 ?? a.estrellas)) || ((a._c.sobre ?? 0) - (b._c.sobre ?? 0)))[0]
    let resumen = ''
    if (barato) {
      resumen = `Más barato ${g.modo === 'kg' ? 'por kilo' : 'en el mismo envase'}: <strong>${esc(barato.proveedor)}</strong> (${money(g.modo === 'kg' ? barato.precio_kg : barato.precio)}${g.modo === 'kg' ? '/kg' : ''}).`
      if (pref && pref !== barato) resumen += ` Mejor calificado: <strong>${esc(pref.proveedor)}</strong>, ${money(g.modo === 'kg' ? pref.precio_kg - barato.precio_kg : pref.precio - barato.precio)}${g.modo === 'kg' ? ' más por kilo' : ' más'} (${fmtPct(pref._c.sobre)}).`
      else if (pref && pref === barato) resumen += ' El mejor calificado también es el más barato.'
    } else if (g.filas.some((f) => f.estrellas || f.estrellas_promedio_3 != null)) resumen = 'Hay calificaciones, pero todavía no hay con qué comparar precios.'
    return `
      <div class="pre-grupo">
        <div class="pre-grupo-cab"><strong>${esc(g.producto)}</strong><span class="pre-sub">${provs} ${provs === 1 ? 'proveedor' : 'proveedores'}${g.enCatalogo ? '' : ' · fuera del catálogo'}</span></div>
        ${g.filas.map((f) => filaComparativoHtml(f, g.modo)).join('')}
        ${resumen ? `<div class="pre-resumen-grupo">${resumen}</div>` : ''}
      </div>`
  }).join('')
}

document.querySelectorAll('.pre-dias').forEach((b) => b.addEventListener('click', () => {
  diasComp = Number(b.dataset.dias)
  document.querySelectorAll('.pre-dias').forEach((x) => x.classList.toggle('sel', x === b))
  cargarComparativo()
}))
$('pre-buscar').addEventListener('input', pintarComparativo)
$('pre-solo-comp').addEventListener('change', pintarComparativo)
document.querySelectorAll('[data-prioridad]').forEach((b) => b.addEventListener('click', () => {
  prioridadComp = b.dataset.prioridad
  LS.set('prioridad_comp', prioridadComp)
  document.querySelectorAll('[data-prioridad]').forEach((x) => x.classList.toggle('sel', x === b))
  pintarComparativo()
}))
document.querySelectorAll('[data-prioridad]').forEach((x) => x.classList.toggle('sel', x.dataset.prioridad === prioridadComp))
$('pre-comp-lista').addEventListener('click', (e) => {
  const v = e.target.closest('[data-ver-visita]')
  if (v) abrirVisita(v.dataset.verVisita)
})

// ---------- Guardado (primero en el celular, después en la base) ----------
function marcarCambio() {
  visita.rev = (visita.rev || 0) + 1
  LS.set('visita_' + visita.id, visita)
  if (!pendientes.includes(visita.id)) { pendientes.push(visita.id); LS.set('pendientes', pendientes) }
  erroresEnvio.delete(visita.id)
  pintarEstado()
  clearTimeout(temporizador)
  temporizador = setTimeout(sincronizar, 700)
}

function itemParaEnviar(i) {
  return {
    id: i.id, texto_original: i.texto_original || null, producto_id: i.producto_id || null, producto_texto: i.producto_texto,
    precio: i.precio == null ? null : i.precio, presentacion: i.presentacion || null, peso_kg: i.peso_kg == null ? null : i.peso_kg,
    calidad: i.calidad || null, observacion: i.observacion || null, disponible: i.disponible !== false, a_revisar: !!i.a_revisar, nuevo: !!i.nuevo, preferido: i.estrellas === 3 || !!i.preferido, estrellas: i.estrellas || null
  }
}

async function sincronizar() {
  if (enviando) return
  if (!pendientes.length || !navigator.onLine) { pintarEstado(); pintarPendientes(); return }
  enviando = true
  pintarEstado(); pintarPendientes()
  try {
    for (const id of [...pendientes]) {
      const v = LS.get('visita_' + id, null)
      if (!v) { pendientes = pendientes.filter((x) => x !== id); LS.set('pendientes', pendientes); continue }
      if (!v.enServidor && !v.items.length) { descartarLocal(id); continue } // vacía y nunca enviada
      if (erroresEnvio.has(id)) continue
      const revEnviada = v.rev || 0
      const { error } = await conTiempo(supabase.rpc('guardar_visita_mayorista', {
        p_id: v.id, p_proveedor_id: v.proveedor_id || null, p_proveedor_nombre: v.proveedor_id ? null : (v.proveedor_nombre || null),
        p_fecha: v.fecha, p_estado: v.estado, p_notas: v.notas || null, p_items: v.items.map(itemParaEnviar)
      }))
      if (error) {
        if (esErrorDeRed(error)) break // sin señal: queda guardado en el celular
        erroresEnvio.set(id, error.message)
        console.error('No se pudo guardar la visita:', error.message)
        continue
      }
      const actual = LS.get('visita_' + id, null)
      if (actual) { actual.enServidor = true; LS.set('visita_' + id, actual) }
      if (visita && visita.id === id) visita.enServidor = true
      if (!actual || (actual.rev || 0) === revEnviada) { pendientes = pendientes.filter((x) => x !== id); LS.set('pendientes', pendientes) }
    }
  } finally {
    enviando = false
    pintarEstado(); pintarPendientes()
  }
}

function pintarEstado() {
  const el = $('pre-estado')
  if (!el || !visita) return
  const sinEnviar = pendientes.includes(visita.id)
  const err = erroresEnvio.get(visita.id)
  if (err) el.innerHTML = `<span class="pre-chip no">No se pudo guardar: ${esc(err)}</span>`
  else if (sinEnviar) el.innerHTML = `<span class="pre-chip aviso">${navigator.onLine ? 'Guardando…' : 'Sin conexión: guardado en el celular'}</span>`
  else el.innerHTML = '<span class="pre-chip ok">Guardado ✓</span>'
  if (visita.estado === 'cerrada') el.innerHTML += '<span class="pre-chip">Cerrada</span>'
}
