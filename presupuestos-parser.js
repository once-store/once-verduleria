// Lector de texto de los presupuestos de proveedores: convierte lo que dictás o escribís en renglones
// estructurados (producto, precio, presentación, peso, calidad). Funciona con reglas, sin internet ni IA.
//
//   interpretar('Papa: 11.000 y 14.000. Tomate: 18.000, cajón.', catalogo)
//     → [ {producto_texto:'Papa', precio:11000, ...}, {producto_texto:'Papa', precio:14000, ...}, {producto_texto:'Tomate', precio:18000, presentacion:'cajón', ...} ]
//
// catalogo = { productos: [{id, nombre, familia}], alias: [{alias, producto_id}] }
// Lo que no se entiende con seguridad NO se inventa: queda marcado "a_revisar" con el motivo, para confirmarlo con un toque.

const sinAcentos = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
export const normalizar = (s) => sinAcentos(s).toLowerCase().replace(/\s+/g, ' ').trim()

// ---------- Números escritos con palabras ----------
const UNIDADES = {
  cero: 0, un: 1, uno: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10,
  once: 11, doce: 12, trece: 13, catorce: 14, quince: 15, dieciseis: 16, diecisiete: 17, dieciocho: 18, diecinueve: 19,
  veinte: 20, veintiun: 21, veintiuno: 21, veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25,
  veintiseis: 26, veintisiete: 27, veintiocho: 28, veintinueve: 29
}
const DECENAS = { treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90 }
const CENTENAS = { cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400, quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900 }
const esPalabraNumero = (w) => w in UNIDADES || w in DECENAS || w in CENTENAS || w === 'mil'

/** Lee un número escrito con palabras desde la posición i. Devuelve { valor, mil, usados } o null. */
function leerNumeroPalabras(pal, i) {
  let total = 0, actual = 0, usados = 0, mil = false, hayAlgo = false
  let j = i
  while (j < pal.length) {
    const w = pal[j]
    if (w === 'mil') {
      if (!hayAlgo || actual === 0) actual = actual || 1
      total += actual * 1000; actual = 0; mil = true; hayAlgo = true; j++; usados = j - i
      continue
    }
    if (w in CENTENAS) { actual += CENTENAS[w]; hayAlgo = true; j++; usados = j - i; continue }
    if (w in DECENAS) {
      actual += DECENAS[w]; hayAlgo = true; j++
      if (pal[j] === 'y' && pal[j + 1] in UNIDADES && UNIDADES[pal[j + 1]] >= 1 && UNIDADES[pal[j + 1]] <= 9) { actual += UNIDADES[pal[j + 1]]; j += 2 }
      usados = j - i
      continue
    }
    if (w in UNIDADES) {
      // "un", "una", "uno" solos son artículos ("un cajón"): solo cuentan como número si siguen con "mil"
      if ((w === 'un' || w === 'una' || w === 'uno') && pal[j + 1] !== 'mil') break
      actual += UNIDADES[w]; hayAlgo = true; j++; usados = j - i
      continue
    }
    break
  }
  if (!hayAlgo || usados === 0) return null
  return { valor: total + actual, mil, usados }
}

// ---------- Vocabulario ----------
const PALABRAS_GUSTA = new Set(['gusta', 'gusto', 'preferido', 'preferida', 'favorito', 'favorita', 'recomendado', 'recomendada'])
const ESTRELLAS = { una: 1, un: 1, uno: 1, dos: 2, tres: 3, floja: 1, normal: 2, 'muy buena': 3 }
const CONECTORES = new Set(['me', 'esta', 'estan', 'y', 'e', 'o', 'u', 'a', 'de', 'del', 'la', 'el', 'los', 'las', 'un', 'una', 'por', 'x', 'con', 'en', 'al', 'hasta', 'entre', 'son', 'es'])
const RELLENO = new Set(['tenes', 'tienes', 'tengo', 'tiene', 'tienen', 'hay', 'esta', 'estan', 'precio', 'vale', 'valen', 'sale', 'salen', 'quedan', 'queda', 'kilo', 'kilos', 'a', 'de', 'del', 'el', 'la', 'los', 'las', 'un', 'una', 'y', 'e', 'o', 'le', 'te', 'me', 'ahora', 'hoy', 'bueno', 'despues', 'tambien', 'luego', 'otra', 'otro'])
const PRESENTACIONES = {
  cajon: 'cajón', cajones: 'cajón', caja: 'caja', cajas: 'caja', bolsa: 'bolsa', bolsas: 'bolsa', bolson: 'bolsón', bolsones: 'bolsón',
  bulto: 'bulto', bultos: 'bulto', malla: 'malla', mallas: 'malla', jaula: 'jaula', jaulas: 'jaula', atado: 'atado', atados: 'atado',
  docena: 'docena', docenas: 'docena', maple: 'maple', maples: 'maple', cajita: 'cajita', cajitas: 'cajita', bandeja: 'bandeja', bandejas: 'bandeja',
  pallet: 'pallet', tacho: 'tacho', cuarto: 'cuarto', media: 'media caja'
}
const CALIDADES = new Set(['primera', 'segunda', 'tercera', 'extra', 'comun', 'selecta', 'selecto', 'especial', 'grande', 'grandes', 'mediano', 'mediana', 'medianos', 'medianas',
  'chico', 'chica', 'chicos', 'chicas', 'buena', 'buen', 'regular', 'mala', 'maduro', 'madura', 'maduros', 'maduras', 'nuevo', 'nueva', 'nuevos', 'nuevas', 'viejo', 'vieja',
  'nacional', 'importado', 'importada', 'calibre', 'calidad', 'premium', 'lavada', 'lavado', 'sucia', 'sucio', 'mejor', 'segundo', 'primero'])
const RE_NO_HAY = /\b(no hay|no tiene|no tienen|no tengo|no trajo|no vino|sin stock|agotad[oa]|no llego|no hay mas)\b/

function tokenizar(textoNorm) {
  let t = textoNorm.replace(/\$/g, ' ')
  t = t.replace(/(\d{1,3})(?:\.(\d{3}))+(?!\d)/g, (m) => m.replace(/\./g, '')) // 11.000 → 11000
  t = t.replace(/(\d),(\d{1,2})(?!\d)/g, '$1.$2')                              // 12,5 → 12.5
  t = t.replace(/[,:()=\u2013\u2014\-\/]/g, ' ').replace(/\.(?!\d)/g, ' ')
  const pal = t.split(/\s+/).filter(Boolean)
  const toks = []
  for (let i = 0; i < pal.length; i++) {
    const w = pal[i]
    let m
    if ((m = /^(1|2|3|4|5)$/.exec(w)) && /^(estrella|estrellas)$/.test(pal[i + 1] || '')) { toks.push({ t: 'estrella', valor: Number(m[1]) }); i++; continue }
    if (/^(una|un|uno|dos|tres)$/.test(w) && /^(estrella|estrellas)$/.test(pal[i + 1] || '')) { toks.push({ t: 'estrella', valor: ({ una: 1, un: 1, uno: 1, dos: 2, tres: 3 })[w] }); i++; continue }
    if (w === 'muy' && pal[i + 1] === 'buena') { toks.push({ t: 'estrella', valor: 3 }); i++; continue }
    if (w === 'floja' || w === 'normal') { toks.push({ t: 'estrella', valor: w === 'floja' ? 1 : 2 }); continue }
    if ((m = /^(\d+(?:\.\d+)?)k$/.exec(w))) { toks.push({ t: 'num', valor: Number(m[1]) * 1000, mil: true }); continue }
    if (/^\d+(?:\.\d+)?$/.test(w)) {
      let valor = Number(w), mil = false, saltar = 0
      if (pal[i + 1] === 'mil' || pal[i + 1] === 'lucas' || pal[i + 1] === 'luca') { valor *= 1000; mil = true; saltar = 1 }
      if (pal[i + 1 + saltar] === 'kilo' || pal[i + 1 + saltar] === 'kilos' || pal[i + 1 + saltar] === 'kg' || pal[i + 1 + saltar] === 'kgs') {
        toks.push({ t: 'peso', valor, mil }); i += 1 + saltar; continue
      }
      toks.push({ t: 'num', valor, mil }); i += saltar; continue
    }
    if (esPalabraNumero(w)) {
      const r = leerNumeroPalabras(pal, i)
      if (r) {
        let saltar = r.usados
        const sig = pal[i + saltar]
        if (sig === 'kilo' || sig === 'kilos' || sig === 'kg') { toks.push({ t: 'peso', valor: r.valor, mil: r.mil }); i += saltar; continue }
        if ((sig === 'lucas' || sig === 'luca') && !r.mil) { toks.push({ t: 'num', valor: r.valor * 1000, mil: true }); i += saltar; continue }
        toks.push({ t: 'num', valor: r.valor, mil: r.mil }); i += saltar - 1; continue
      }
    }
    toks.push({ t: 'pal', w })
  }
  // "cajón de 20", "bolsa x 25": el número que sigue a una presentación con "de/x" es el peso, no el precio
  for (let i = 0; i < toks.length - 1; i++) {
    if (toks[i].t === 'pal' && toks[i].w in PRESENTACIONES) {
      let j = i + 1
      if (toks[j] && toks[j].t === 'pal' && (toks[j].w === 'de' || toks[j].w === 'x' || toks[j].w === 'por')) j++
      else continue
      if (toks[j] && toks[j].t === 'num' && !toks[j].mil && toks[j].valor > 0 && toks[j].valor <= 100) toks[j] = { t: 'peso', valor: toks[j].valor, mil: false }
    }
  }
  return toks
}

// ---------- Catálogo ----------
export function prepararCatalogo(cat) {
  const productos = (cat.productos || []).map((p) => {
    const n = normalizar(p.nombre)
    return { id: p.id, nombre: p.nombre, n, palabras: n.split(' '), fam: normalizar(p.familia || '') }
  })
  const alias = new Map((cat.alias || []).map((a) => [normalizar(a.alias), a.producto_id]))
  const vocab = new Set()
  productos.forEach((p) => { p.palabras.forEach((w) => vocab.add(w)); if (p.fam) vocab.add(p.fam) })
  return { productos, alias, vocab }
}

function canon(w, vocab) {
  if (vocab.has(w)) return w
  const candidatos = [w.slice(0, -1), w.slice(0, -2), w.replace(/ones$/, 'on'), w.replace(/ces$/, 'z')]
  for (const c of candidatos) if (c.length >= 3 && vocab.has(c)) return c
  return w
}

function distancia(a, b) {
  if (a === b) return 0
  const m = a.length, n = b.length
  if (Math.abs(m - n) > 2) return 3
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    const cur = [i]
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[n]
}

/** Busca el producto del catálogo. Devuelve { match, producto_id?, candidatos?, nombre? } */
function buscarProducto(frase, cat) {
  if (!frase) return { match: 'ninguno' }
  const palabras = frase.split(' ').map((w) => canon(w, cat.vocab))
  const f = palabras.join(' ')
  if (cat.alias.has(frase) || cat.alias.has(f)) {
    const id = cat.alias.get(frase) || cat.alias.get(f)
    const p = cat.productos.find((x) => x.id === id)
    if (p) return { match: 'alias', producto_id: p.id, nombre: p.nombre }
  }
  const exacto = cat.productos.filter((p) => p.n === f || p.n === frase)
  if (exacto.length === 1) return { match: 'exacto', producto_id: exacto[0].id, nombre: exacto[0].nombre }

  // Todas las palabras del nombre están en la frase ("papa negra" → Papa); gana el nombre más completo
  const contenidos = cat.productos.filter((p) => p.palabras.every((w) => palabras.includes(w)))
  if (contenidos.length) {
    const max = Math.max(...contenidos.map((p) => p.palabras.length))
    const mejores = contenidos.filter((p) => p.palabras.length === max)
    if (mejores.length === 1) return { match: 'exacto', producto_id: mejores[0].id, nombre: mejores[0].nombre }
  }
  // Familia ("cebolla" → Cebolla blanca / morada / marrón / de verdeo): hay que elegir cuál
  const fam = cat.productos.filter((p) => p.fam && palabras.includes(p.fam))
  if (fam.length === 1) return { match: 'exacto', producto_id: fam[0].id, nombre: fam[0].nombre }
  if (fam.length > 1) return { match: 'familia', candidatos: fam.map((p) => ({ id: p.id, nombre: p.nombre })) }

  // Errores de dictado o de tipeo: una letra de diferencia
  const corregidas = palabras.map((w) => {
    if (w.length < 5 || cat.vocab.has(w)) return w
    let mejor = null, d = w.length >= 9 ? 2 : 1
    cat.vocab.forEach((v) => { if (v.length >= 4) { const dd = distancia(w, v); if (dd <= d && (mejor === null || dd < d)) { mejor = v; d = dd } } })
    return mejor || w
  })
  if (corregidas.join(' ') !== f) {
    const r = buscarProducto(corregidas.join(' '), cat)
    if (r.match === 'exacto' || r.match === 'alias') return { ...r, match: 'aproximado' }
    if (r.match === 'familia') return r
  }
  return { match: 'ninguno' }
}

const capitalizar = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s)

// ---------- Interpretación ----------
function clasificarPost(post) {
  const res = { presentacion: null, calidad: [], sobrantes: [], preferido: false, estrellas: null }
  post.forEach((w) => {
    if (PALABRAS_GUSTA.has(w)) { res.preferido = true; res.estrellas = 3; return }
    if (/^estrella_[123]$/.test(w)) { res.estrellas = Number(w.slice(-1)); return }
    if (/^estrella_[45]$/.test(w)) { res.sobrantes.push('calificación fuera de escala (usar 1 a 3)'); return }
    if (CONECTORES.has(w)) return
    if (w in PRESENTACIONES) { res.presentacion = res.presentacion || PRESENTACIONES[w]; return }
    if (CALIDADES.has(w)) { res.calidad.push(w); return }
    res.sobrantes.push(w)
  })
  return res
}

function limpiarFrase(palabras) {
  const p = [...palabras]
  while (p.length && RELLENO.has(p[0])) p.shift()
  while (p.length && RELLENO.has(p[p.length - 1])) p.pop()
  return p
}

function interpretarSegmento(original, cat) {
  const norm = normalizar(original)
  if (!norm) return []
  const toks = tokenizar(norm)
  const origen = { palabras: [], precios: [] } // todo lo del segmento, antes de separarlo por producto
  let ultimoPrecio = null

  toks.forEach((tk) => {
    if (tk.t === 'estrella') { const destino = ultimoPrecio ? ultimoPrecio.post : origen.palabras; destino.push(`estrella_${tk.valor}`) }
    else if (tk.t === 'num') { ultimoPrecio = { valor: tk.valor, mil: tk.mil, post: [], peso: null }; origen.precios.push(ultimoPrecio) }
    else if (tk.t === 'peso') { if (ultimoPrecio) ultimoPrecio.peso = tk.valor; else origen.pesoPrevio = tk.valor }
    else if (origen.precios.length === 0) origen.palabras.push(tk.w)
    else ultimoPrecio.post.push(tk.w)
  })

  // Entre dos precios, las palabras que no son conectores, presentación ni calidad son el producto siguiente
  const finales = []
  let cur = { palabras: origen.palabras, precios: [], pesoPrevio: origen.pesoPrevio }
  origen.precios.forEach((pr, idx) => {
    const esUltimo = idx === origen.precios.length - 1
    let post = pr.post
    let siguiente = null
    if (!esUltimo) {
      // posición de la primera palabra "sobrante" que no es conector/presentación/calidad, tomando desde el final
      let corte = post.length
      for (let k = post.length - 1; k >= 0; k--) {
        const w = post[k]
        if (CONECTORES.has(w) || w in PRESENTACIONES || CALIDADES.has(w) || PALABRAS_GUSTA.has(w)) break
        corte = k
      }
      if (corte < post.length) { siguiente = post.slice(corte); post = post.slice(0, corte) }
    }
    const cl = clasificarPost(post)
    cur.precios.push({ valor: pr.valor, mil: pr.mil, peso: pr.peso, presentacion: cl.presentacion, calidad: cl.calidad, preferido: cl.preferido, estrellas: cl.estrellas, obs: esUltimo ? cl.sobrantes : [] })
    if (siguiente) { finales.push(cur); cur = { palabras: siguiente, precios: [] } }
  })
  finales.push(cur)

  const filas = []
  finales.forEach((grp) => {
    // presentaciones o calidades dichas ANTES del precio ("cajón de tomate", "papa de primera")
    const previo = clasificarPost(grp.palabras)
    let palabras = grp.palabras.filter((w) => !(w in PRESENTACIONES) && !CALIDADES.has(w) && !PALABRAS_GUSTA.has(w) && !/^estrella_[1-5]$/.test(w))
    const noHay = RE_NO_HAY.test(norm) && grp.precios.length === 0
    palabras = limpiarFrase(palabras.filter((w) => !['no', 'hay', 'tiene', 'tienen', 'tengo', 'stock', 'sin', 'agotado', 'agotada', 'trajo', 'vino', 'llego'].includes(w) || !noHay))
    const frase = palabras.join(' ')
    if (!frase && !grp.precios.length) return
    const buscado = buscarProducto(frase, cat)
    const baseFila = {
      texto_original: original.trim(),
      frase, // lo que se dijo del producto, tal cual ("cebolla"): sirve para aprender alias
      producto_texto: buscado.nombre || capitalizar(frase) || '(sin nombre)',
      producto_id: buscado.producto_id || null,
      match: buscado.match,
      candidatos: buscado.candidatos || null,
      nuevo: buscado.match === 'ninguno',
      disponible: true,
      presentacion: null, peso_kg: null, calidad: null, observacion: null, precio: null, preferido: false, estrellas: null
    }
    const aRevisarBase = []
    if (buscado.match === 'familia') aRevisarBase.push('¿Cuál de estos es?')
    if (buscado.match === 'aproximado') aRevisarBase.push('Producto parecido: confirmalo')

    if (noHay) {
      filas.push({ ...baseFila, disponible: false, observacion: 'No hay', a_revisar: aRevisarBase.length > 0, motivos: aRevisarBase })
      return
    }
    if (!grp.precios.length) {
      filas.push({ ...baseFila, a_revisar: true, motivos: [...aRevisarBase, 'Falta el precio'] })
      return
    }
    // "11 y 14 mil" → los dos son miles
    const hayMil = grp.precios.some((p) => p.mil)
    grp.precios.forEach((p) => {
      let valor = p.valor
      const motivos = [...aRevisarBase]
      let sugerencia = null
      if (!p.mil && hayMil && valor < 1000) valor *= 1000
      else if (!p.mil && valor < 100) { sugerencia = valor * 1000; motivos.push(`¿$${valor} o $${(valor * 1000).toLocaleString('es-AR')}?`) }
      filas.push({
        ...baseFila,
        precio: valor,
        sugerencia_precio: sugerencia,
        presentacion: p.presentacion || previo.presentacion || null,
        peso_kg: p.peso || grp.pesoPrevio || null,
        preferido: !!(p.preferido || previo.preferido),
        estrellas: p.estrellas || previo.estrellas || (p.preferido || previo.preferido ? 3 : null),
        calidad: [...p.calidad, ...previo.calidad].filter((v, i, a) => a.indexOf(v) === i).join(' ') || null,
        observacion: p.obs && p.obs.length ? p.obs.join(' ') : null,
        a_revisar: motivos.length > 0,
        motivos
      })
    })
  })
  return filas
}

/** Texto libre (varios renglones, dictado seguido) → lista de renglones estructurados. */
export function interpretar(texto, catalogo) {
  const cat = catalogo && catalogo.vocab ? catalogo : prepararCatalogo(catalogo || {})
  const base = String(texto || '').replace(/\r/g, '\n')
  // protege los puntos de los miles (11.000) antes de cortar por puntos finales
  const protegido = base.replace(/(\d)\.(\d{3})(?!\d)/g, '$1\u0001$2')
  const segmentos = protegido.split(/\n|;|\.(?:\s+|$)/).map((s) => s.replace(/\u0001/g, '.').trim()).filter(Boolean)
  return segmentos.flatMap((s) => interpretarSegmento(s, cat))
}
