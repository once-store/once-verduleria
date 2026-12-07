// Menú lateral del Panel: UNA sola definición para todas las páginas.
// Antes cada HTML traía su propia copia del menú (con links, orden y estilos distintos). Ahora cada página
// conserva su <ul class="sidebar-menu"> y este archivo lo rellena igual en todas: mismos links, mismo orden,
// mismo color, el link de la página actual resaltado y los numeritos en el mismo lugar.
//
// Para agregar, quitar o mover un link del menú: se cambia SOLO la lista MENU de más abajo.
// sesion.js carga este archivo automáticamente en las páginas que tienen menú.

const EQUIPO = 'dueno,encargado,mostrador'
const DUENO = 'dueno'

// roles: quién ve el link (sin roles = todos los que entran al Panel).
// numerito: id del globito amarillo; lo completa sidebar-alertas.js.
const MENU = [
  { href: 'admin-v2.html', icono: 'speedometer', texto: 'Panel' },
  { href: 'armado.html', icono: 'basket', texto: 'Pedidos', roles: EQUIPO, numerito: 'badge-armado-sidebar' },
  { href: 'compras.html', icono: 'box-seam', texto: 'Mercadería', roles: EQUIPO, numerito: 'badge-maduracion' },
  { href: 'presupuestos.html', icono: 'journal-text', texto: 'Presupuestos', roles: DUENO },
  { href: 'inventario.html', icono: 'clipboard-data', texto: 'Inventario', roles: EQUIPO },
  { href: 'promociones.html', icono: 'tags', texto: 'Promociones', roles: EQUIPO },
  { href: 'clientes.html', icono: 'people', texto: 'Clientes', roles: EQUIPO },
  { href: 'conversaciones.html', icono: 'whatsapp', texto: 'Conversaciones', roles: EQUIPO },
  { href: 'viajes.html', icono: 'geo-alt', texto: 'Viajes', roles: EQUIPO },
  { href: 'repartidores.html', icono: 'bicycle', texto: 'Repartidores', roles: DUENO },
  { href: 'metricas.html', icono: 'graph-up', texto: 'Números', roles: DUENO },
  { href: 'caja.html', icono: 'cash-coin', texto: 'Caja', roles: EQUIPO },
  { href: 'finanzas.html', icono: 'bank', texto: 'Finanzas', roles: DUENO },
  { href: 'horario.html', icono: 'clock', texto: 'Editar horario', roles: DUENO }
]

// Colores del menú (los mismos de Finanzas). Se escriben con el id del <aside> para ganarle a los estilos
// que algunas páginas traían copiados por su cuenta.
const VERDE_MENU = '#183D2E'
const VERDE_ACTIVO = '#2B5942'
const TEXTO_MENU = '#E4EEE7'

function estilos(sel) {
  return `
${sel}.app-sidebar.app-sidebar { background: ${VERDE_MENU} !important; }
${sel} .sidebar-menu .nav-item > .nav-link {
  color: ${TEXTO_MENU} !important; border-left: 0 !important; box-shadow: none !important; font-weight: 400;
}
${sel} .sidebar-menu .nav-item > .nav-link:hover { background: rgba(255,255,255,.07) !important; color: #fff !important; }
${sel} .sidebar-menu .nav-item > .nav-link.active {
  background: ${VERDE_ACTIVO} !important; color: #fff !important; font-weight: 700;
}
${sel} .sidebar-menu .nav-item > .nav-link p .badge { margin-left: .5rem; }
`
}

function archivoActual() {
  const ultimo = window.location.pathname.split('/').pop()
  return ultimo ? decodeURIComponent(ultimo) : ''
}

function crearItem(item, actual) {
  const li = document.createElement('li')
  li.className = 'nav-item'
  const a = document.createElement('a')
  a.href = item.href
  a.className = 'nav-link' + (item.href === actual ? ' active' : '')
  if (item.roles) a.dataset.roles = item.roles
  const icono = document.createElement('i')
  icono.className = 'nav-icon bi bi-' + item.icono
  const p = document.createElement('p')
  p.append(item.texto)
  if (item.numerito) {
    p.append(' ')
    const globo = document.createElement('span')
    globo.id = item.numerito
    globo.className = 'badge text-bg-warning oculto'
    globo.textContent = '0'
    p.append(globo)
  }
  a.append(icono, p)
  li.append(a)
  return li
}

/**
 * Reemplaza los links del menú de la página por los de MENU. No toca el botón "Cerrar sesión"
 * (cada página le engancha su propio evento). Si la página no tiene menú, no hace nada.
 */
export function construirSidebar() {
  const ul = document.querySelector('.sidebar-menu')
  if (!ul || ul.dataset.menuOnce === 'listo') return false

  const aside = ul.closest('.app-sidebar')
  if (aside && !aside.id) aside.id = 'menu-once'
  const sel = aside ? '#' + CSS.escape(aside.id) : '.app-sidebar'

  // Los links viejos (copiados a mano en cada HTML) se sacan; el de cerrar sesión se conserva
  const cerrar = Array.from(ul.children).find((li) => li.querySelector && li.querySelector('#btn-salir'))
  Array.from(ul.children).forEach((li) => { if (li !== cerrar) li.remove() })

  const actual = archivoActual()
  const items = MENU.map((item) => crearItem(item, actual))
  if (cerrar) cerrar.before(...items)
  else ul.append(...items)

  if (!document.getElementById('estilos-menu-once')) {
    const estilo = document.createElement('style')
    estilo.id = 'estilos-menu-once'
    estilo.textContent = estilos(sel)
    document.head.appendChild(estilo) // al final del <head>: gana los empates con los estilos de la página
  }

  ul.dataset.menuOnce = 'listo'
  window.dispatchEvent(new Event('menu-once-listo'))
  return true
}

/**
 * Esconde del menú los links que el rol no puede ver (según data-roles). Un link sin data-roles
 * lo ven todos los que entran al Panel (por ejemplo "Panel").
 */
export function aplicarRoles(rol) {
  document.querySelectorAll('.sidebar-menu a[data-roles]').forEach((link) => {
    const permitidos = link.dataset.roles.split(',').map((r) => r.trim())
    const li = link.closest('li')
    if (li) li.classList.toggle('oculto', !permitidos.includes(rol))
  })
}

construirSidebar()

// Los numeritos (maduración, pedidos por armar) los maneja sidebar-alertas.js: se carga acá para que estén
// en todas las páginas con menú, aunque su HTML no lo incluya. Si la página ya lo trae, se usa la misma copia.
import('./sidebar-alertas.js').catch((e) => console.error('No se pudieron cargar los avisos del menú:', e))
