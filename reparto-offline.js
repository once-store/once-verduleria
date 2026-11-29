// Modo sin internet de la app de reparto.
// - Guarda en el celular la última lista de pedidos (para poder verla sin señal).
// - Anota las acciones del repartidor (salir, entregado, no pude entregar) con su HORA REAL y las manda
//   a la base apenas vuelve la señal, en el mismo orden en que ocurrieron.
// Todo se guarda en el celular (localStorage), separado por usuario. No guarda contraseñas.

const PREF = 'reparto_'

function leer(clave, defecto) {
  try {
    const t = localStorage.getItem(PREF + clave)
    return t ? JSON.parse(t) : defecto
  } catch (e) {
    return defecto
  }
}

function guardar(clave, valor) {
  try {
    localStorage.setItem(PREF + clave, JSON.stringify(valor))
    return true
  } catch (e) {
    return false // sin espacio o sin almacenamiento
  }
}

// ---------- Tope de espera ----------
// Con "señal" pero sin datos, un pedido puede quedar colgado mucho tiempo: pasado el tope se lo toma como error de red.
export function conTiempo(promesa, ms = 12000) {
  return Promise.race([
    promesa,
    new Promise((resolve) => setTimeout(() => resolve({ data: null, error: { message: 'Sin respuesta (conexión lenta o sin datos)', code: '' } }), ms))
  ])
}

// ---------- Tipos de error ----------
// Un error de la base (Postgres o PostgREST) trae un código; uno de red (sin señal, sin datos) no.
export const esErrorDeRed = (error) => !!error && (!error.code || !/^(PGRST\d+|[0-9A-Z]{5})$/.test(String(error.code)))
export const esErrorDeSesion = (error) => !!error && (error.code === 'PGRST301' || /jwt/i.test(String(error.message || '')))

// ---------- Identidad (para poder abrir la app sin señal) ----------
export const guardarIdentidad = (identidad) => guardar('identidad', identidad)
export const leerIdentidad = () => leer('identidad', null)
export function borrarIdentidad() {
  try { localStorage.removeItem(PREF + 'identidad') } catch (e) { /* nada */ }
}

// ---------- Última lista conocida ----------
export const guardarSnapshot = (uid, pedidos, hoy) => guardar('snap_' + uid, { pedidos, hoy, en: new Date().toISOString() })
export const leerSnapshot = (uid) => leer('snap_' + uid, null)

// ---------- Cola de acciones ----------
const claveCola = (uid) => 'cola_' + uid
export const leerCola = (uid) => leer(claveCola(uid), [])
export const encolar = (uid, accion) => guardar(claveCola(uid), [...leerCola(uid), accion])

/** Acciones que la base rechazó (ej. pedido cancelado): se guardan para no perder el rastro. */
export function registrarFallida(uid, accion, mensaje) {
  const lista = leer('fallidas_' + uid, [])
  lista.push({ ...accion, mensaje, en: new Date().toISOString() })
  guardar('fallidas_' + uid, lista.slice(-30))
}

/** Aplica sobre la lista de la base lo que todavía no se pudo enviar, para que la pantalla muestre el estado real. */
export function aplicarCola(pedidos, cola) {
  const lista = pedidos.map((p) => ({ ...p }))
  for (const a of cola) {
    const i = lista.findIndex((p) => p.pedido_id === a.pedido_id)
    if (i < 0) continue
    if (a.estado === 'entregado') lista.splice(i, 1)
    else if (a.estado === 'en_camino') lista[i].entrega_estado = 'en_camino'
    else if (a.estado === 'no_entregado') {
      lista[i].entrega_estado = 'no_entregado'
      lista[i].motivo_no_entrega = a.motivo || null
    }
  }
  return lista
}

/** Entregas hechas sin señal que todavía no se enviaron (para sumarlas al cierre del día). */
export function entregadasEnCola(pedidos, cola) {
  const res = []
  for (const a of cola) {
    if (a.estado !== 'entregado') continue
    const p = pedidos.find((x) => x.pedido_id === a.pedido_id)
    if (p) res.push({ p, a })
  }
  return res
}

/**
 * Manda las acciones anotadas, de a una y en orden. Si se corta la señal, se frena y el resto queda para después.
 * Devuelve { enviadas, rechazadas, sinRed, sesion }.
 */
export async function procesarCola(supabase, uid, opciones = {}) {
  const cola = leerCola(uid).sort((a, b) => String(a.ocurrio_en).localeCompare(String(b.ocurrio_en)))
  const res = { enviadas: 0, rechazadas: 0, sinRed: false, sesion: false }
  let renovoSesion = false

  while (cola.length) {
    const a = cola[0]
    const args = { p_pedido_id: a.pedido_id, p_estado: a.estado, p_ocurrio_en: a.ocurrio_en }
    if (a.motivo) args.p_motivo = a.motivo
    if (typeof a.monto === 'number') args.p_monto_cobrado = a.monto

    const { error } = await conTiempo(supabase.rpc('marcar_entrega', args), 15000)

    if (error && esErrorDeSesion(error)) {
      // La sesión pudo vencer mientras estaba sin señal: se intenta renovar una vez
      if (!renovoSesion) {
        renovoSesion = true
        const r = await supabase.auth.refreshSession()
        if (!r.error) continue
      }
      res.sesion = true
      break
    }
    if (error && esErrorDeRed(error)) { res.sinRed = true; break }

    if (!error) {
      res.enviadas++
    } else if (/ya está entregado/i.test(error.message || '')) {
      res.enviadas++ // ya estaba aplicada (por ejemplo, se cortó la señal justo al confirmar): se da por hecha
    } else {
      res.rechazadas++
      registrarFallida(uid, a, error.message || 'error')
      if (opciones.alRechazar) opciones.alRechazar(a, error.message || 'error')
    }

    cola.shift()
    guardar(claveCola(uid), cola)
  }
  return res
}
