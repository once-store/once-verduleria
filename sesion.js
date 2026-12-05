import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SUPABASE_URL = 'https://meekevxxjirvgsuppvij.supabase.co'
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Im1lZWtldnh4amlydmdzdXBwdmlqIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODU1MjQwMjMsImV4cCI6MjEwMTEwMDAyM30.MGajznwLTreSKal-1-aFcYsEHTTGC6geruLvRryQ88M'

export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)

let sesionCache = null

/**
 * Devuelve { userId, email, rol, localId, nombre } del usuario logueado,
 * o null si no hay sesión activa. Si hay sesión pero no tiene fila en
 * usuarios_perfil (no debería pasar con cuentas de staff reales), vuelve
 * con rol: null — cada página lo trata como "sin acceso".
 * Se cachea en memoria para no repetir la consulta en cada llamada dentro
 * de la misma carga de página; usar forzarRecarga tras un login recién hecho.
 */
export async function obtenerSesionActual({ forzarRecarga = false } = {}) {
  if (sesionCache && !forzarRecarga) return sesionCache

  const { data: { session } } = await supabase.auth.getSession()
  if (!session) {
    sesionCache = null
    return null
  }

  const { data, error } = await supabase
    .from('usuarios_perfil')
    .select('rol, local_id, nombre')
    .eq('user_id', session.user.id)
    .maybeSingle()

  if (error) {
    console.error('No se pudo leer el perfil del usuario:', error)
  }

  sesionCache = {
    userId: session.user.id,
    email: session.user.email,
    rol: data?.rol ?? null,
    localId: data?.local_id ?? null,
    nombre: data?.nombre ?? null
  }
  return sesionCache
}

export function limpiarSesionCache() {
  sesionCache = null
}

const CLAVE_LOCAL_FILTRO = 'once_local_filtro'

/** Local elegido en el selector (solo tiene sentido para Dueño). null = "Todos". */
export function obtenerLocalFiltroActivo() {
  return localStorage.getItem(CLAVE_LOCAL_FILTRO) || null
}

function guardarLocalFiltroActivo(id) {
  if (id) localStorage.setItem(CLAVE_LOCAL_FILTRO, id)
  else localStorage.removeItem(CLAVE_LOCAL_FILTRO)
}

/**
 * Dibuja el selector de local dentro de `contenedorEl` y lo deja funcionando.
 * Solo se muestra para Dueño -- Encargado/Mostrador están atados a un único
 * local fijo por ahora, así que no tiene sentido ofrecerles nada para elegir.
 * Al cambiar, guarda la elección y recarga la página para que se aplique.
 */
export async function renderizarSelectorLocal(contenedorEl, rol) {
  if (!contenedorEl || rol !== 'dueno') return

  const { data, error } = await supabase.from('locales').select('id, nombre').order('nombre')
  if (error || !data || data.length < 2) return // con un solo local no hace falta selector

  const activo = obtenerLocalFiltroActivo()
  contenedorEl.innerHTML = `
    <select id="selector-local-activo" class="form-select form-select-sm" style="width:auto;">
      <option value="">Todos los locales</option>
      ${data.map(l => `<option value="${l.id}" ${l.id === activo ? 'selected' : ''}>${l.nombre}</option>`).join('')}
    </select>
  `
  contenedorEl.querySelector('#selector-local-activo').addEventListener('change', (e) => {
    guardarLocalFiltroActivo(e.target.value || null)
    window.location.reload()
  })
}

// El menú lateral lo arma sidebar.js: una sola definición para todas las páginas del Panel
// (links, orden, colores y numeritos). Se carga solo en las páginas que tienen menú: la app del repartidor
// (reparto.html) no lo tiene, así que no depende de ese archivo y sigue abriendo sin internet.
const menuListo = document.querySelector('.sidebar-menu') ? import('./sidebar.js') : Promise.resolve(null)

/**
 * Esconde del menú los links que el rol no puede ver (según data-roles) y deja los títulos con el nombre nuevo.
 * Se llama una sola vez por página, después de conocer el rol.
 */
export function aplicarVisibilidadSidebarPorRol(rol) {
  menuListo.then((menu) => { if (menu) menu.aplicarRoles(rol) }).catch((e) => console.error('No se pudo armar el menú:', e))
  renombrarMercaderia()
}

/**
 * "Compras y mermas" pasó a llamarse "Mercadería". En vez de editar el texto a mano en cada
 * página, se cambia acá: el link del menú (conservando el aviso de maduración), el atajo del
 * Panel, el título de la pestaña y el encabezado de la propia página de Mercadería.
 * Solo toca textos que digan exactamente "compras y mermas"; si ya dicen otra cosa, no hace nada.
 */
function renombrarMercaderia() {
  const NUEVO = 'Mercadería'
  const VIEJO = /compras y mermas/i

  document.querySelectorAll('a[href="compras.html"]').forEach(a => {
    const p = a.querySelector('p')
    if (p) {
      p.childNodes.forEach(nodo => {
        if (nodo.nodeType === Node.TEXT_NODE && VIEJO.test(nodo.textContent)) {
          nodo.textContent = nodo.textContent.replace(VIEJO, NUEVO)
        }
      })
    }
    const fuerte = a.querySelector('strong')
    if (fuerte && VIEJO.test(fuerte.textContent)) fuerte.textContent = NUEVO
  })

  document.querySelectorAll('.app-content-header h3').forEach(h => {
    if (h.textContent.trim().toLowerCase() === 'compras y mermas') h.textContent = NUEVO
  })

  if (VIEJO.test(document.title)) document.title = document.title.replace(VIEJO, 'mercadería')
}
