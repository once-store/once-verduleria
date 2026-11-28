import { supabase, obtenerSesionActual, aplicarVisibilidadSidebarPorRol } from './sesion.js'

const vista = document.getElementById('vista-repartidores')
const lista = document.getElementById('lista-repartidores')
const form = document.getElementById('form-nuevo-repartidor')
const errorForm = document.getElementById('rep-error')
const avisoSinTurno = document.getElementById('rep-aviso-sin-turno')

let refrescoInterval = null

// Solo el Dueño puede dar de alta y administrar repartidores
const sesion = await obtenerSesionActual({ forzarRecarga: true })
if (!sesion || sesion.rol !== 'dueno') {
  window.location.href = 'admin-v2.html'
} else {
  aplicarVisibilidadSidebarPorRol(sesion.rol)
  vista.classList.remove('oculto')
  cargar()
  refrescoInterval = setInterval(cargar, 15000)
}

document.getElementById('btn-salir').addEventListener('click', async () => {
  clearInterval(refrescoInterval)
  await supabase.auth.signOut()
  window.location.href = 'admin-v2.html'
})

// Evita que un nombre con símbolos rompa la pantalla
function esc(texto) {
  const d = document.createElement('div')
  d.textContent = texto == null ? '' : String(texto)
  return d.innerHTML
}

async function cargar() {
  const [repRes, entRes] = await Promise.all([
    supabase.from('repartidores').select('*').order('nombre', { ascending: true }),
    supabase.from('entregas').select('repartidor_id, estado').in('estado', ['pendiente', 'en_camino'])
  ])

  if (repRes.error) {
    console.error(repRes.error)
    lista.innerHTML = '<p class="error">No se pudieron cargar los repartidores.</p>'
    return
  }

  const activasPorRep = new Map()
  let sinAsignar = 0
  for (const e of (entRes.data || [])) {
    if (!e.repartidor_id) {
      if (e.estado === 'pendiente') sinAsignar++
      continue
    }
    activasPorRep.set(e.repartidor_id, (activasPorRep.get(e.repartidor_id) || 0) + 1)
  }

  const reps = repRes.data || []
  const hayAlguienDeTurno = reps.some(r => r.activo && r.de_turno)
  avisoSinTurno.classList.toggle('oculto', !(sinAsignar > 0 && !hayAlguienDeTurno))

  if (reps.length === 0) {
    lista.innerHTML = '<p class="muted">Todavía no hay repartidores cargados.</p>'
    return
  }

  lista.innerHTML = reps.map(r => {
    const activas = activasPorRep.get(r.id) || 0
    const etiquetas = [
      r.activo ? '' : '<span class="rep-etiqueta pausado">Pausado</span>',
      r.activo && r.de_turno ? '<span class="rep-etiqueta turno">De turno</span>' : '',
      r.cobra_por_entrega ? '<span class="rep-etiqueta">Cobra por entrega</span>' : '',
      r.user_id ? '' : '<span class="rep-etiqueta pausado">Sin cuenta</span>'
    ].join('')
    const detalle = [
      r.whatsapp ? `WhatsApp ${esc(r.whatsapp)}` : '',
      `${activas} viaje${activas === 1 ? '' : 's'} activo${activas === 1 ? '' : 's'}`
    ].filter(Boolean).join(' · ')

    const botonTurno = r.activo
      ? `<button class="btn-confirmar btn-turno" data-id="${r.id}" data-turno="${r.de_turno ? '0' : '1'}">${r.de_turno ? 'Sacar de turno' : 'Poner de turno'}</button>`
      : ''
    const botonPausa = `<button class="btn-cancelar btn-pausa" data-id="${r.id}" data-activo="${r.activo ? '0' : '1'}" data-turno="${r.de_turno ? '1' : '0'}">${r.activo ? 'Pausar' : 'Activar'}</button>`

    return `
      <div class="rep-fila">
        <div class="rep-datos">
          <div class="rep-nombre">${esc(r.nombre)}</div>
          <div style="margin-top:4px;">${etiquetas}</div>
          <div class="rep-meta">${detalle}</div>
        </div>
        <div class="rep-acciones">${botonTurno}${botonPausa}</div>
      </div>`
  }).join('')
}

form.addEventListener('submit', async (e) => {
  e.preventDefault()
  errorForm.classList.add('oculto')

  const boton = form.querySelector('button[type="submit"]')
  boton.disabled = true
  const textoOriginal = boton.textContent
  boton.textContent = '...'

  const { error } = await supabase.rpc('alta_repartidor', {
    p_email: document.getElementById('rep-email').value,
    p_nombre: document.getElementById('rep-nombre').value,
    p_whatsapp: document.getElementById('rep-whatsapp').value || null,
    p_cobra_por_entrega: document.getElementById('rep-cobra').checked
  })

  boton.disabled = false
  boton.textContent = textoOriginal

  if (error) {
    // La base devuelve mensajes en castellano y claros (cuenta inexistente, ya es repartidor, etc.)
    errorForm.textContent = error.message || 'No se pudo agregar al repartidor.'
    errorForm.classList.remove('oculto')
    console.error(error)
    return
  }

  form.reset()
  document.getElementById('rep-cobra').checked = true
  cargar()
})

lista.addEventListener('click', async (e) => {
  const btnTurno = e.target.closest('.btn-turno')
  if (btnTurno) {
    btnTurno.disabled = true
    btnTurno.textContent = '...'
    const { error } = await supabase.rpc('fijar_repartidor_de_turno', {
      p_repartidor_id: btnTurno.dataset.id,
      p_de_turno: btnTurno.dataset.turno === '1'
    })
    if (error) {
      alert(error.message || 'No se pudo cambiar el turno. Probá de nuevo.')
      console.error(error)
    }
    cargar()
    return
  }

  const btnPausa = e.target.closest('.btn-pausa')
  if (btnPausa) {
    const pausar = btnPausa.dataset.activo === '0'
    if (pausar && !confirm('¿Pausar a este repartidor? Deja de recibir viajes nuevos.')) return
    btnPausa.disabled = true
    btnPausa.textContent = '...'

    // Si estaba de turno, primero se lo saca (así sus viajes pendientes pasan a los demás)
    if (pausar && btnPausa.dataset.turno === '1') {
      const { error: errTurno } = await supabase.rpc('fijar_repartidor_de_turno', {
        p_repartidor_id: btnPausa.dataset.id,
        p_de_turno: false
      })
      if (errTurno) {
        alert(errTurno.message || 'No se pudo pausar. Probá de nuevo.')
        console.error(errTurno)
        cargar()
        return
      }
    }

    const { error } = await supabase
      .from('repartidores')
      .update({ activo: !pausar })
      .eq('id', btnPausa.dataset.id)
    if (error) {
      alert('No se pudo guardar el cambio. Probá de nuevo.')
      console.error(error)
    }
    cargar()
  }
})
