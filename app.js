// ============================================================
// app.js: datos locales, sincronización, configuración y
// service worker. (Las pantallas reales se agregan después.)
// Depende de schema.js, que se carga antes.
// ============================================================
'use strict';

// ---------- Claves de almacenamiento (propias de Tareas) ----------
const CLAVE_DB = 'tareas_db_v1';
const CLAVE_META = 'tareas_meta_v1';
const MARGEN_MS = 10 * 60 * 1000;      // margen de 10 minutos al pedir cambios
const TIEMPO_LIMITE_MS = 30000;        // tiempo máximo de espera al script
const ESPERA_TRAS_CAMBIO_MS = 1500;    // espera antes de sincronizar tras un cambio

// ============================================================
// Datos locales
// ============================================================
let db = cargarDb();
let meta = cargarMeta();

function dbVacia() {
  const o = {};
  Object.keys(SCHEMA).forEach(function (h) { o[h] = []; });
  return o;
}

function cargarDb() {
  const base = dbVacia();
  try {
    const crudo = localStorage.getItem(CLAVE_DB);
    if (crudo) {
      const p = JSON.parse(crudo);
      Object.keys(base).forEach(function (h) { if (Array.isArray(p[h])) base[h] = p[h]; });
    }
  } catch (e) { /* si está dañado, se parte vacío y se baja todo del Sheet */ }
  return base;
}

function cargarMeta() {
  const base = { url: '', token: '', lastSync: '', schemaKey: '', plegadas: {}, destino: { url: '', clave: '', activo: false }, etiquetas: [] };
  try {
    const crudo = localStorage.getItem(CLAVE_META);
    if (crudo) Object.assign(base, JSON.parse(crudo));
  } catch (e) { }
  return base;
}

function guardarDb() { try { localStorage.setItem(CLAVE_DB, JSON.stringify(db)); } catch (e) { } }
function guardarMeta() { try { localStorage.setItem(CLAVE_META, JSON.stringify(meta)); } catch (e) { } }

function ahoraISO() { return new Date().toISOString(); }

function nuevoId(prefijo) {
  const azar = Math.random().toString(36).slice(2, 10);
  return prefijo + '-' + azar;
}

function buscar(hoja, clave) {
  const k = CLAVE_DE[hoja];
  for (let i = 0; i < db[hoja].length; i++) if (db[hoja][i][k] === clave) return db[hoja][i];
  return null;
}

// Crea o modifica un registro y lo marca como pendiente de enviar (_d).
// opc.updatedAt: conserva esa fecha de modificación (cambios que vienen de la Agenda).
// opc.sinSalida: no avisar a la otra app de este cambio (ya viene de ella).
function guardarRegistro(hoja, rec, opc) {
  const k = CLAVE_DE[hoja];
  const previo = buscar(hoja, rec[k]);
  const nuevo = Object.assign({}, rec);
  SCHEMA[hoja].forEach(function (c) {
    if (nuevo[c] === undefined || nuevo[c] === null) nuevo[c] = NUMERICAS.indexOf(c) >= 0 ? 0 : '';
  });
  nuevo.updatedAt = (opc && opc.updatedAt) || ahoraISO();
  nuevo._d = true;
  const i = db[hoja].findIndex(function (r) { return r[k] === nuevo[k]; });
  if (i >= 0) db[hoja][i] = nuevo; else db[hoja].push(nuevo);
  guardarDb();
  programarSync();
  if (hoja === 'Tareas' && !(opc && opc.sinSalida)) registrarCambioFecha(previo, nuevo); // aviso a la otra app (ver sección de conexión)
  return nuevo;
}

// Borrado lógico: el registro queda con eliminado = 1.
function borrarRegistro(hoja, clave) {
  const r = buscar(hoja, clave);
  if (!r) return;
  guardarRegistro(hoja, Object.assign({}, r, { eliminado: 1 }));
}

// Subtareas plegadas: se recuerda por aparato (no viaja al Sheet).
function estaPlegada(id) { return !!(meta.plegadas && meta.plegadas[id]); }
function fijarPlegada(id, plegada) {
  if (!meta.plegadas) meta.plegadas = {};
  if (plegada) meta.plegadas[id] = true; else delete meta.plegadas[id];
  guardarMeta();
}

function contarPendientes() {
  let n = 0;
  Object.keys(db).forEach(function (h) { db[h].forEach(function (r) { if (r._d) n++; }); });
  return n;
}

// ============================================================
// Sincronización
// ============================================================
let sincronizando = false;
let sincPendiente = false;
let sincPendienteCompleta = false;
let temporizadorSync = null;
let estadoSync = 'gris';
let mensajeSync = 'Sin configurar';

class ErrorSync extends Error { }

function configuracionLista() { return !!(meta.url && meta.token); }

function urlValida(u) {
  return /^https:\/\/script\.google\.com\/.+\/exec$/.test(String(u || '').trim());
}

function restarMargen(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  return new Date(t - MARGEN_MS).toISOString();
}

// Registros pendientes de enviar, sin la marca interna _d.
function recolectarPendientes() {
  const cambios = {}, versiones = {};
  Object.keys(SCHEMA).forEach(function (h) {
    cambios[h] = [];
    db[h].forEach(function (r) {
      if (!r._d) return;
      const limpio = {};
      SCHEMA[h].forEach(function (c) { limpio[c] = r[c]; });
      cambios[h].push(limpio);
      versiones[h + '|' + r[CLAVE_DE[h]]] = r.updatedAt;
    });
  });
  return { cambios: cambios, versiones: versiones };
}

// Quita la marca _d solo si el registro no cambió mientras se enviaba.
function limpiarEnviados(versiones) {
  Object.keys(db).forEach(function (h) {
    db[h].forEach(function (r) {
      const v = versiones[h + '|' + r[CLAVE_DE[h]]];
      if (v !== undefined && r.updatedAt === v) delete r._d;
    });
  });
}

function normalizar(hoja, r) {
  const o = {};
  SCHEMA[hoja].forEach(function (c) {
    if (NUMERICAS.indexOf(c) >= 0) {
      const n = Number(r[c]);
      o[c] = isNaN(n) ? 0 : n;
    } else {
      o[c] = r[c] === undefined || r[c] === null ? '' : String(r[c]);
    }
  });
  return o;
}

// Mezcla lo que llegó del servidor. Gana el updatedAt más reciente;
// un cambio local pendiente y más nuevo se conserva.
function fusionarRemoto(datos) {
  Object.keys(SCHEMA).forEach(function (h) {
    const k = CLAVE_DE[h];
    (datos[h] || []).forEach(function (rr) {
      const remoto = normalizar(h, rr);
      if (!remoto[k]) return;
      const i = db[h].findIndex(function (r) { return r[k] === remoto[k]; });
      if (i < 0) { db[h].push(remoto); return; }
      const local = db[h][i];
      if (local._d && local.updatedAt > remoto.updatedAt) return;
      if (remoto.updatedAt >= local.updatedAt) db[h][i] = remoto;
    });
  });
}

async function llamarScript(cuerpo) {
  const control = new AbortController();
  const temporizador = setTimeout(function () { control.abort(); }, TIEMPO_LIMITE_MS);
  let respuesta;
  try {
    respuesta = await fetch(meta.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // evita un permiso previo que Apps Script no responde
      body: JSON.stringify(Object.assign({ token: meta.token }, cuerpo)),
      signal: control.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new ErrorSync('El script tardó demasiado en responder. Intenta de nuevo en un momento.');
    }
    throw new ErrorSync('No se pudo conectar con el script. Revisa que la URL termine en /exec, que el acceso sea "Cualquier persona" y que hayas publicado una nueva versión.');
  } finally {
    clearTimeout(temporizador);
  }
  if (!respuesta.ok) {
    throw new ErrorSync('El script respondió con un error (HTTP ' + respuesta.status + '). Revisa que el acceso sea "Cualquier persona".');
  }
  let datos;
  try { datos = JSON.parse(await respuesta.text()); }
  catch (e) { throw new ErrorSync('La respuesta no es la esperada. Revisa que sea la URL del script (termina en /exec) y no la de la app.'); }
  if (!datos || datos.ok !== true) {
    const err = datos && datos.error ? datos.error : 'Error desconocido';
    if (err === 'Clave incorrecta') throw new ErrorSync('La clave no coincide. Revisa que sea idéntica a la propiedad TOKEN del script.');
    if (err === 'Falta TOKEN en el script') throw new ErrorSync('Al script le falta la propiedad TOKEN. Agrégala en Configuración del proyecto de Apps Script.');
    if (err === 'Faltan hojas') throw new ErrorSync('Faltan pestañas en el Sheet. En Apps Script ejecuta una vez la función crearHojas().');
    if (err === 'Servidor ocupado') throw new ErrorSync('El script está ocupado. Se reintentará solo.');
    throw new ErrorSync('El script informó un problema: ' + err);
  }
  return datos;
}

async function sincronizar(completa) {
  if (sincronizando) {
    sincPendiente = true;
    if (completa) sincPendienteCompleta = true;
    return;
  }
  if (!configuracionLista()) { setEstadoSync('gris', 'Sin configurar. Ve a Más, Sincronización.'); return; }
  if (!navigator.onLine) { setEstadoSync('gris', 'Sin internet. Los cambios se enviarán al volver la conexión.'); return; }

  sincronizando = true;
  setEstadoSync('naranja', 'Sincronizando...');
  try {
    const envio = recolectarPendientes();
    const llaveEsquema = JSON.stringify(SCHEMA);
    // Descarga completa si es la primera vez, si se pide, o si el esquema cambió (hojas nuevas).
    const descargaCompleta = !!completa || !meta.lastSync || meta.schemaKey !== llaveEsquema;
    const since = descargaCompleta ? '' : restarMargen(meta.lastSync);
    const resp = await llamarScript({ accion: 'sync', since: since, cambios: envio.cambios });

    limpiarEnviados(envio.versiones);
    fusionarRemoto(resp.datos || {});
    migrarMarcasAntiguas();
    meta.lastSync = resp.serverTime;
    meta.schemaKey = llaveEsquema;
    guardarMeta();
    guardarDb();
    setEstadoSync('verde', 'Todo al día (' + horaCorta(new Date()) + ')');
    programarSalida(1500);
  } catch (e) {
    setEstadoSync('rojo', e instanceof ErrorSync ? e.message : 'Algo falló al sincronizar: ' + (e && e.message ? e.message : e));
  } finally {
    sincronizando = false;
    renderizar();
    if (sincPendiente) {
      const comp = sincPendienteCompleta;
      sincPendiente = false; sincPendienteCompleta = false;
      programarSync(comp);
    }
  }
}

function programarSync(completa) {
  clearTimeout(temporizadorSync);
  temporizadorSync = setTimeout(function () { sincronizar(!!completa); }, ESPERA_TRAS_CAMBIO_MS);
}

function horaCorta(d) {
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function setEstadoSync(estado, mensaje) {
  estadoSync = estado;
  mensajeSync = mensaje;
  const punto = document.getElementById('puntoSync');
  if (punto) punto.className = 'punto-sync ' + estado;
  renderizar();
}

// ============================================================
// Pantallas y avisos
// ============================================================
const PANTALLAS = ['Inicio', 'Rapidas', 'Planificadas', 'Mas'];
let pantallaActual = 'Inicio';

function irA(nombre) {
  pantallaActual = nombre;
  panelFiltrosAbierto = false;
  PANTALLAS.forEach(function (p) {
    const sec = document.getElementById('pantalla' + p);
    const nav = document.getElementById('nav' + p);
    if (sec) sec.style.display = p === nombre ? 'block' : 'none';
    if (nav) nav.classList.toggle('activo', p === nombre);
  });
  marcarNavInicio();
  window.scrollTo(0, 0);
  renderizar();
}

// Resumen y Matriz son dos botones del menú que comparten la pantalla de Inicio.
function marcarNavInicio() {
  ['Resumen', 'Matriz'].forEach(function (v) {
    const n = document.getElementById('nav' + v);
    if (n) n.classList.toggle('activo', pantallaActual === 'Inicio' && vistaInicio === v);
  });
}

let temporizadorAviso = null;
// Aviso que se va solo a los 5 s. Puede llevar un botón de acción (por ejemplo, Deshacer).
function mostrarAvisoFlotante(texto, textoAccion, accion) {
  const el = document.getElementById('avisoFlotante');
  el.textContent = '';
  const span = document.createElement('span');
  span.textContent = texto;
  el.appendChild(span);
  if (textoAccion && accion) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = textoAccion;
    b.addEventListener('click', function () { el.style.display = 'none'; accion(); });
    el.appendChild(b);
  }
  el.style.display = 'flex';
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(function () { el.style.display = 'none'; }, textoAccion ? 8000 : 5000);
}

function renderizar() {
  // Aviso de error en Inicio
  const av = document.getElementById('avisoErrorInicio');
  if (av) {
    av.style.display = estadoSync === 'rojo' ? 'block' : 'none';
    av.textContent = estadoSync === 'rojo' ? 'Sincronización con problemas: ' + mensajeSync : '';
  }
  // Resumen simple (se reemplaza cuando se construya Inicio)
  // Configuración
  const t = document.getElementById('estadoSyncTexto');
  if (t) t.textContent = mensajeSync;
  const d = document.getElementById('detalleSync');
  if (d) {
    const pend = contarPendientes();
    d.textContent = (pend ? pend + ' cambio(s) por enviar. ' : 'Nada por enviar. ') +
      (meta.lastSync ? 'Última sincronización: ' + new Date(meta.lastSync).toLocaleString('es-CL') + '.' : 'Aún no se ha sincronizado.');
  }
  renderizarRapidas();
  renderizarFijas();
  renderizarPlanificadas();
  renderizarCategorias();
  renderizarMatriz();
  renderizarResumen();
  renderizarSalida();
}

// ---------- Configuración de sincronización ----------
function iniciarConfiguracion() {
  const url = document.getElementById('campoUrl');
  const tok = document.getElementById('campoToken');
  url.value = meta.url;
  tok.value = meta.token;

  document.getElementById('mostrarClave').addEventListener('change', function (e) {
    tok.type = e.target.checked ? 'text' : 'password';
  });

  document.getElementById('formConfig').addEventListener('submit', function (e) {
    e.preventDefault();
    const nuevaUrl = url.value.trim();
    const nuevaClave = tok.value.trim();
    const faltas = [];
    url.classList.remove('campo-error'); tok.classList.remove('campo-error');
    if (!nuevaUrl) { faltas.push('Falta la dirección del script.'); url.classList.add('campo-error'); }
    else if (!urlValida(nuevaUrl)) {
      faltas.push('La dirección debe empezar con https://script.google.com/ y terminar en /exec. Revisa que no sea la dirección de la app (github.io).');
      url.classList.add('campo-error');
    }
    if (!nuevaClave) { faltas.push('Falta la clave.'); tok.classList.add('campo-error'); }
    else if (/\s/.test(nuevaClave)) { faltas.push('La clave no debe tener espacios.'); tok.classList.add('campo-error'); }
    const aviso = document.getElementById('avisoConfig');
    if (faltas.length) {
      aviso.innerHTML = '';
      faltas.forEach(function (f) { const p = document.createElement('div'); p.textContent = f; aviso.appendChild(p); });
      aviso.style.display = 'block';
      return;
    }
    aviso.style.display = 'none';
    const cambioUrl = nuevaUrl !== meta.url;
    meta.url = nuevaUrl;
    meta.token = nuevaClave;
    if (cambioUrl) meta.lastSync = ''; // otro script: se baja todo de nuevo
    guardarMeta();
    mostrarAvisoFlotante('Guardado. Sincronizando...');
    sincronizar(true);
  });

  document.getElementById('botonSincronizarAhora').addEventListener('click', function () { sincronizar(false); });
}

// ============================================================
// Pegar varias líneas en una subtarea: cada renglón pasa a ser una subtarea.
// ============================================================
function lineasDeTexto(texto) {
  return String(texto || '').split(/\r\n|\r|\n/).map(function (l) {
    return l.replace(/^\s*(?:\[[ xX]?\]\s*|[-•*·▪●○]\s+|\d+[.)]\s+)/, '').trim();
  }).filter(function (l) { return l; });
}

// agregarUna(texto) devuelve true si agregó; alTerminar() vuelve a dibujar la lista.
function permitirPegarVarias(campo, agregarUna, alTerminar) {
  campo.addEventListener('paste', function (e) {
    const t = e.clipboardData ? e.clipboardData.getData('text') : '';
    if (!t || !/[\r\n]/.test(t)) return; // una sola línea: se pega normal
    e.preventDefault();
    const lineas = lineasDeTexto(t);
    let n = 0;
    lineas.forEach(function (l) { if (agregarUna(l)) n++; });
    if (n) {
      alTerminar();
      if (n > 1) mostrarAvisoFlotante('Se agregaron ' + n + ' subtareas.');
    }
  });
}

// ============================================================
// Tareas rápidas
// Lista simple tipo Google Tasks, con subtareas de un solo nivel.
// ============================================================
let modoOrden = false;           // muestra las flechas para reordenar
let completadasAbiertas = false; // sección "Completadas" desplegada
let editandoId = null;           // tarea que se está editando
let subtareaDe = null;           // tarea que tiene abierto el campo de nueva subtarea

function crearEl(etiqueta, clase, texto) {
  const e = document.createElement(etiqueta);
  if (clase) e.className = clase;
  if (texto !== undefined) e.textContent = texto;
  return e;
}

function porOrden(a, b) { return (a.orden - b.orden) || (a.id < b.id ? -1 : 1); }
function rapidasVivas() { return db.Rapidas.filter(function (r) { return !r.eliminado; }); }
function principalesRapidas() { return rapidasVivas().filter(function (r) { return !r.padreId; }); }
function subtareasRapidas(id) { return rapidasVivas().filter(function (r) { return r.padreId === id; }).sort(porOrden); }

function agregarRapida(texto, padreId) {
  texto = String(texto || '').trim();
  if (!texto) return false;
  if (padreId) fijarPlegada(padreId, false); // al agregar una subtarea, se despliegan
  const hermanos = rapidasVivas().filter(function (r) { return (r.padreId || '') === (padreId || ''); });
  const orden = hermanos.reduce(function (m, r) { return Math.max(m, r.orden); }, 0) + 1;
  guardarRegistro('Rapidas', { id: nuevoId('rap'), texto: texto, hecho: 0, orden: orden, padreId: padreId || '', eliminado: 0 });
  return true;
}

function alternarHecho(id) {
  const r = buscar('Rapidas', id);
  if (!r) return;
  guardarRegistro('Rapidas', Object.assign({}, r, { hecho: r.hecho ? 0 : 1 }));
  renderizarRapidas(true);
}

function guardarEdicionRapida(id, texto) {
  const r = buscar('Rapidas', id);
  texto = String(texto || '').trim();
  editandoId = null;
  if (r && texto && texto !== r.texto) guardarRegistro('Rapidas', Object.assign({}, r, { texto: texto }));
  else if (r && !texto) mostrarAvisoFlotante('La tarea no puede quedar vacía. Se dejó el texto anterior.');
  renderizarRapidas(true);
}

// Pide confirmación antes de borrar.
function pedirBorrarRapida(id) {
  const r = buscar('Rapidas', id);
  if (!r) return;
  const subs = r.padreId ? [] : subtareasRapidas(id);
  confirmarBorrado(r.padreId ? '¿Borrar esta subtarea?' : '¿Borrar esta tarea?',
    '"' + r.texto + '"' + (subs.length ? '. También se borrarán sus ' + subs.length + ' subtarea(s).' : ''),
    'Borrar', function () { borrarRapida(id); });
}

function pedirLimpiarCompletadas() {
  const n = rapidasVivas().filter(function (r) { return r.hecho; }).length;
  if (!n) return;
  confirmarBorrado('¿Limpiar completadas?', 'Se borrarán las ' + n + ' tarea(s) completada(s), con sus subtareas.', 'Limpiar', limpiarCompletadas);
}

// Borra una tarea (y sus subtareas) con opción de deshacer.
function borrarRapida(id) {
  const r = buscar('Rapidas', id);
  if (!r) return;
  const afectadas = [r].concat(r.padreId ? [] : subtareasRapidas(id));
  const copias = afectadas.map(function (x) { return Object.assign({}, x); });
  afectadas.forEach(function (x) { borrarRegistro('Rapidas', x.id); });
  renderizarRapidas(true);
  mostrarAvisoFlotante('Tarea borrada', 'Deshacer', function () { restaurarRapidas(copias); });
}

function restaurarRapidas(copias) {
  copias.forEach(function (c) {
    const actual = buscar('Rapidas', c.id);
    if (actual) guardarRegistro('Rapidas', Object.assign({}, actual, { eliminado: 0 }));
  });
  renderizarRapidas(true);
}

function limpiarCompletadas() {
  const hechas = rapidasVivas().filter(function (r) { return r.hecho; });
  // Una subtarea no hecha de una tarea hecha también se va con su tarea.
  const ids = {};
  hechas.forEach(function (r) { ids[r.id] = true; if (!r.padreId) subtareasRapidas(r.id).forEach(function (s) { ids[s.id] = true; }); });
  const lista = Object.keys(ids).map(function (k) { return buscar('Rapidas', k); });
  if (!lista.length) return;
  const copias = lista.map(function (x) { return Object.assign({}, x); });
  lista.forEach(function (x) { borrarRegistro('Rapidas', x.id); });
  renderizarRapidas(true);
  mostrarAvisoFlotante('Se limpiaron ' + hechas.length + ' completada(s)', 'Deshacer', function () { restaurarRapidas(copias); });
}

// Sube o baja una tarea dentro de su grupo de hermanas.
function moverRapida(id, direccion) {
  const r = buscar('Rapidas', id);
  if (!r) return;
  const grupo = r.padreId
    ? subtareasRapidas(r.padreId)
    : principalesRapidas().filter(function (x) { return !!x.hecho === !!r.hecho; }).sort(porOrden);
  const i = grupo.findIndex(function (x) { return x.id === id; });
  const j = i + direccion;
  if (i < 0 || j < 0 || j >= grupo.length) return;
  const t = grupo[i]; grupo[i] = grupo[j]; grupo[j] = t;
  grupo.forEach(function (x, k) {
    if (x.orden !== k + 1) guardarRegistro('Rapidas', Object.assign({}, x, { orden: k + 1 }));
  });
  renderizarRapidas(true);
}

function hayEntradaActivaRapidas() {
  const cont = document.getElementById('listaRapidas');
  const a = document.activeElement;
  return !!(cont && a && a.tagName === 'INPUT' && cont.contains(a));
}

let renderRapidasPendiente = false;

// "forzar" omite la espera cuando la persona está escribiendo dentro de la lista
// (así una sincronización no le borra lo que escribe).
function renderizarRapidas(forzar) {
  const cont = document.getElementById('listaRapidas');
  if (!cont) return;
  if (!forzar && hayEntradaActivaRapidas()) { renderRapidasPendiente = true; return; }
  renderRapidasPendiente = false;
  cont.textContent = '';

  const pendientes = principalesRapidas().filter(function (r) { return !r.hecho; }).sort(porOrden);
  const hechas = principalesRapidas().filter(function (r) { return r.hecho; }).sort(porOrden);

  const boton = document.getElementById('botonOrden');
  if (boton) {
    boton.textContent = modoOrden ? 'Listo' : 'Ordenar';
    boton.style.visibility = (pendientes.length + hechas.length) > 1 ? 'visible' : 'hidden';
  }

  if (!pendientes.length && !hechas.length) {
    cont.appendChild(crearEl('p', 'texto-suave vacio', 'No hay tareas. Escribe una arriba para empezar.'));
    return;
  }
  pendientes.forEach(function (r, i) { cont.appendChild(filaRapida(r, i, pendientes.length)); });
  if (!pendientes.length) cont.appendChild(crearEl('p', 'texto-suave vacio', 'Todo al día.'));

  if (hechas.length) {
    const cab = crearEl('div', 'cabecera-completadas');
    const b = crearEl('button', 'boton-texto', (completadasAbiertas ? '▾ ' : '▸ ') + 'Completadas (' + hechas.length + ')');
    b.type = 'button';
    b.addEventListener('click', function () { completadasAbiertas = !completadasAbiertas; renderizarRapidas(true); });
    cab.appendChild(b);
    const l = crearEl('button', 'boton-texto peligro', 'Limpiar');
    l.type = 'button';
    l.addEventListener('click', pedirLimpiarCompletadas);
    cab.appendChild(l);
    cont.appendChild(cab);
    if (completadasAbiertas) hechas.forEach(function (r, i) { cont.appendChild(filaRapida(r, i, hechas.length)); });
  }
}

function botonIcono(clase, etiqueta, simbolo, alPulsar) {
  const b = crearEl('button', 'boton-icono ' + clase, simbolo);
  b.type = 'button';
  b.setAttribute('aria-label', etiqueta);
  b.addEventListener('click', alPulsar);
  return b;
}

// Una tarea (con sus subtareas si es principal).
function filaRapida(r, indice, total) {
  const bloque = crearEl('div', 'bloque-tarea');
  bloque.appendChild(filaSimple(r, indice, total, false));
  const subs = subtareasRapidas(r.id);
  if ((subs.length && !estaPlegada(r.id)) || subtareaDe === r.id) {
    const cont = crearEl('div', 'subtareas');
    subs.forEach(function (s, i) { cont.appendChild(filaSimple(s, i, subs.length, true)); });
    if (subtareaDe === r.id) cont.appendChild(formularioSubtarea(r.id));
    bloque.appendChild(cont);
  }
  return bloque;
}

function filaSimple(r, indice, total, esSub) {
  const q = (!esSub && !r.hecho) ? cuadranteValido(r.cuadrante) : '';
  const fila = crearEl('div', 'fila' + (r.hecho ? ' hecha' : '') + (q ? ' con-q q-' + q : ''));
  if (!esSub) { fila.dataset.hoja = 'Rapidas'; fila.dataset.id = r.id; }

  const casilla = crearEl('button', 'casilla' + (r.hecho ? ' marcada' : ''));
  casilla.type = 'button';
  casilla.setAttribute('role', 'checkbox');
  casilla.setAttribute('aria-checked', r.hecho ? 'true' : 'false');
  casilla.setAttribute('aria-label', r.hecho ? 'Marcar como pendiente' : 'Marcar como hecha');
  if (r.hecho) casilla.textContent = '✓';
  casilla.addEventListener('click', function () { alternarHecho(r.id); });
  fila.appendChild(casilla);

  if (editandoId === r.id) {
    const campo = crearEl('input', 'campo-edicion');
    campo.type = 'text';
    campo.value = r.texto;
    campo.setAttribute('enterkeyhint', 'done');
    let terminado = false;
    const terminar = function (guardar) {
      if (terminado) return;
      terminado = true;
      if (guardar) guardarEdicionRapida(r.id, campo.value); else { editandoId = null; renderizarRapidas(true); }
    };
    campo.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); campo.blur(); }
      else if (e.key === 'Escape') { terminar(false); }
    });
    campo.addEventListener('blur', function () { terminar(true); });
    fila.appendChild(campo);
    setTimeout(function () { campo.focus(); campo.select(); }, 0);
    return fila;
  }

  const texto = crearEl('span', 'texto-tarea', r.texto);
  texto.addEventListener('click', function () { editandoId = r.id; renderizarRapidas(true); });
  fila.appendChild(texto);

  const acciones = crearEl('div', 'acciones');
  if (modoOrden) {
    const arriba = botonIcono('', 'Subir', '▲', function () { moverRapida(r.id, -1); });
    const abajo = botonIcono('', 'Bajar', '▼', function () { moverRapida(r.id, 1); });
    if (indice === 0) arriba.disabled = true;
    if (indice === total - 1) abajo.disabled = true;
    acciones.appendChild(arriba);
    acciones.appendChild(abajo);
  } else {
    const nSubs = esSub ? 0 : subtareasRapidas(r.id).length;
    if (nSubs) acciones.appendChild(botonPlegar(r.id, nSubs, function () { renderizarRapidas(true); }));
    if (!esSub && !r.hecho) {
      acciones.appendChild(botonCuadrante('Rapidas', r));
      acciones.appendChild(botonIcono('', 'Agregar subtarea', '+', function () {
        fijarPlegada(r.id, false);
        subtareaDe = subtareaDe === r.id ? null : r.id;
        renderizarRapidas(true);
      }));
    }
    acciones.appendChild(botonIcono('', 'Editar', '✎', function () {
      abrirFormularioTexto({ titulo: esSub ? 'Editar subtarea' : 'Editar tarea', hoja: 'Rapidas', id: r.id, campo: 'texto', conCuadrante: !esSub });
    }));
    acciones.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { pedirBorrarRapida(r.id); }));
  }
  fila.appendChild(acciones);
  return fila;
}

function formularioSubtarea(padreId) {
  const f = crearEl('form', 'fila fila-nueva');
  f.noValidate = true;
  const campo = crearEl('input', 'campo-edicion');
  campo.type = 'text';
  campo.placeholder = 'Nueva subtarea';
  campo.setAttribute('enterkeyhint', 'done');
  const agregar = crearEl('button', 'boton-mini', 'Agregar');
  agregar.type = 'submit';
  const cancelar = crearEl('button', 'boton-mini suave', 'Cerrar');
  cancelar.type = 'button';
  cancelar.addEventListener('click', function () { subtareaDe = null; renderizarRapidas(true); });
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    if (agregarRapida(campo.value, padreId)) {
      renderizarRapidas(true); // se mantiene abierto para agregar otra
    } else {
      campo.classList.add('campo-error');
      campo.placeholder = 'Escribe la subtarea';
    }
  });
  campo.addEventListener('keydown', function (e) { if (e.key === 'Escape') { subtareaDe = null; renderizarRapidas(true); } });
  permitirPegarVarias(campo, function (t) { return agregarRapida(t, padreId); }, function () { renderizarRapidas(true); });
  f.appendChild(campo);
  f.appendChild(agregar);
  f.appendChild(cancelar);
  setTimeout(function () { campo.focus(); }, 0);
  return f;
}

function iniciarRapidas() {
  const form = document.getElementById('formRapida');
  const campo = document.getElementById('campoRapida');
  const aviso = document.getElementById('avisoRapida');
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (!campo.value.trim()) {
      aviso.textContent = 'Escribe la tarea antes de agregar.';
      aviso.style.display = 'block';
      campo.classList.add('campo-error');
      campo.focus();
      return;
    }
    aviso.style.display = 'none';
    campo.classList.remove('campo-error');
    agregarRapida(campo.value, '');
    campo.value = '';
    campo.focus();
    renderizarRapidas(true);
  });
  campo.addEventListener('input', function () {
    aviso.style.display = 'none';
    campo.classList.remove('campo-error');
  });
  document.getElementById('botonOrden').addEventListener('click', function () {
    modoOrden = !modoOrden;
    renderizarRapidas(true);
  });
  // Si la sincronización dejó una actualización en espera, se aplica al soltar el campo.
  document.addEventListener('focusout', function () {
    setTimeout(function () { if (renderRapidasPendiente && !hayEntradaActivaRapidas()) renderizarRapidas(true); }, 50);
  });
  renderizarRapidas(true);
}

// ============================================================
// Matriz de Eisenhower
// Cada tarea (rápida o planificada) puede estar en uno de cuatro
// cuadrantes, o sin clasificar. Las subtareas y las hechas no entran.
// ============================================================
let vistaInicio = 'Resumen';

function cuadranteValido(v) {
  return CUADRANTES.some(function (c) { return c.id === v; }) ? v : '';
}

function datosCuadrante(id) {
  return CUADRANTES.find(function (c) { return c.id === id; });
}

function itemsMatriz() {
  const items = [];
  db.Rapidas.forEach(function (r) {
    if (r.eliminado || r.padreId || r.hecho) return;
    items.push({ hoja: 'Rapidas', id: r.id, texto: r.texto, cuadrante: cuadranteValido(r.cuadrante), orden: r.orden, origen: 'Rápida', fecha: '' });
  });
  db.Tareas.forEach(function (r) {
    if (r.eliminado || r.padreId || terminada(r)) return;
    items.push({ hoja: 'Tareas', id: r.id, texto: r.descripcion, cuadrante: cuadranteValido(r.cuadrante), orden: r.orden, origen: 'Planificada', fecha: fechaEfectiva(r) });
  });
  return items.sort(function (a, b) { return (a.orden - b.orden) || (a.id < b.id ? -1 : 1); });
}

function botonItemMatriz(it) {
  const b = crearEl('button', 'item-matriz');
  b.type = 'button';
  b.appendChild(document.createTextNode(it.texto));
  if (it.hoja === 'Tareas') {
    b.appendChild(crearEl('small', '', it.fecha ? '  · ' + it.fecha : '  · planificada'));
  }
  b.addEventListener('click', function () { abrirClasificador(it.hoja, it.id); });
  return b;
}

function renderizarMatriz() {
  const tablero = document.getElementById('matrizTablero');
  if (!tablero) return;
  const items = itemsMatriz();
  tablero.textContent = '';

  // Ejes: columnas arriba, filas a la izquierda.
  tablero.appendChild(crearEl('div', ''));
  tablero.appendChild(crearEl('div', 'eje', 'Urgente'));
  tablero.appendChild(crearEl('div', 'eje', 'No urgente'));

  const orden = [
    ['Importante', 'hacer', 'planificar'],
    ['No importante', 'delegar', 'eliminar']
  ];
  orden.forEach(function (fila) {
    tablero.appendChild(crearEl('div', 'eje eje-vertical', fila[0]));
    [fila[1], fila[2]].forEach(function (id) {
      const q = datosCuadrante(id);
      const mios = items.filter(function (it) { return it.cuadrante === id; });
      const celda = crearEl('div', 'celda-q q-' + id);
      const h = crearEl('h3', '', q.nombre);
      h.appendChild(crearEl('small', '', String(mios.length)));
      celda.appendChild(h);
      if (!mios.length) celda.appendChild(crearEl('p', 'celda-vacia', 'Sin tareas'));
      mios.forEach(function (it) { celda.appendChild(botonItemMatriz(it)); });
      tablero.appendChild(celda);
    });
  });

  const sin = items.filter(function (it) { return !it.cuadrante; });
  const caja = document.getElementById('matrizSinClasificar');
  caja.textContent = '';
  caja.appendChild(crearEl('h3', 'titulo-sin-clasificar', 'Sin clasificar (' + sin.length + ')'));
  if (!sin.length) {
    caja.appendChild(crearEl('p', 'texto-suave', items.length ? 'Todas tus tareas tienen cuadrante.' : 'No hay tareas pendientes.'));
  } else {
    const lista = crearEl('div', 'lista-sin-clasificar');
    sin.forEach(function (it) { lista.appendChild(botonItemMatriz(it)); });
    caja.appendChild(lista);
  }
}

// Hoja inferior para elegir el cuadrante de una tarea.
function cerrarClasificador() {
  const f = document.getElementById('hojaClasificador');
  if (f) f.remove();
  if (recargaPendiente && !hayDialogoAbierto()) recargarSiSePuede();
}

function clasificar(hoja, id, cuadrante) {
  const r = buscar(hoja, id);
  if (r && cuadranteValido(r.cuadrante) !== cuadrante) guardarRegistro(hoja, Object.assign({}, r, { cuadrante: cuadrante }));
  cerrarClasificador();
  refrescarListas();
}

function abrirClasificador(hoja, id) {
  const r = buscar(hoja, id);
  if (!r) return;
  cerrarClasificador();
  const actual = cuadranteValido(r.cuadrante);

  const fondo = crearEl('div', 'modal abierto hoja-fondo');
  fondo.id = 'hojaClasificador';
  fondo.addEventListener('click', function (e) { if (e.target === fondo) cerrarClasificador(); });

  const caja = crearEl('div', 'hoja-inferior');
  caja.appendChild(crearEl('div', 'hoja-titulo', r.texto || r.descripcion));
  caja.appendChild(crearEl('div', 'hoja-sub', '¿En qué cuadrante va esta tarea?'));

  CUADRANTES.forEach(function (c) {
    const b = crearEl('button', 'opcion-q q-' + c.id + (actual === c.id ? ' elegida' : ''));
    b.type = 'button';
    b.appendChild(crearEl('span', 'muestra'));
    const t = crearEl('span');
    t.appendChild(crearEl('b', '', c.nombre));
    t.appendChild(crearEl('small', '', c.detalle));
    b.appendChild(t);
    b.addEventListener('click', function () { clasificar(hoja, id, c.id); });
    caja.appendChild(b);
  });

  const sin = crearEl('button', 'opcion-q' + (!actual ? ' elegida' : ''));
  sin.type = 'button';
  sin.appendChild(crearEl('span', 'muestra'));
  const ts = crearEl('span');
  ts.appendChild(crearEl('b', '', 'Sin clasificar'));
  sin.appendChild(ts);
  sin.addEventListener('click', function () { clasificar(hoja, id, ''); });
  caja.appendChild(sin);

  const acc = crearEl('div', 'hoja-acciones');
  const hecha = crearEl('button', '', 'Marcar como hecha');
  hecha.type = 'button';
  hecha.addEventListener('click', function () {
    guardarRegistro(hoja, Object.assign({}, buscar(hoja, id), { hecho: 1 }));
    cerrarClasificador();
    refrescarListas();
  });
  const cerrar = crearEl('button', '', 'Cerrar');
  cerrar.type = 'button';
  cerrar.addEventListener('click', cerrarClasificador);
  acc.appendChild(hecha);
  acc.appendChild(cerrar);
  caja.appendChild(acc);

  fondo.appendChild(caja);
  document.body.appendChild(fondo);
}

// Botón con el punto de color de la tarea (o punto punteado si no tiene cuadrante).
function botonCuadrante(hoja, r) {
  const q = cuadranteValido(r.cuadrante);
  const b = crearEl('button', 'boton-q' + (q ? ' q-' + q : ''));
  b.type = 'button';
  b.setAttribute('aria-label', q ? 'Cuadrante: ' + datosCuadrante(q).nombre + '. Cambiar' : 'Elegir cuadrante');
  b.appendChild(crearEl('span', 'punto-q' + (q ? ' lleno' : '')));
  b.addEventListener('click', function () { abrirClasificador(hoja, r.id); });
  return b;
}

function mostrarVistaInicio(vista) {
  vistaInicio = vista;
  document.getElementById('vistaResumen').style.display = vista === 'Resumen' ? 'block' : 'none';
  document.getElementById('vistaMatriz').style.display = vista === 'Matriz' ? 'block' : 'none';
  marcarNavInicio();
  renderizarMatriz();
}

function iniciarMatriz() {
  document.querySelectorAll('.nav-item[data-vista]').forEach(function (b) {
    b.addEventListener('click', function () { irA('Inicio'); mostrarVistaInicio(b.getAttribute('data-vista')); });
  });
  mostrarVistaInicio(vistaInicio);
}

// ============================================================
// Hojas inferiores (ventanas que suben desde abajo)
// ============================================================
function crearHoja(titulo, subtitulo) {
  cerrarHoja();
  const fondo = crearEl('div', 'modal abierto hoja-fondo');
  fondo.id = 'hojaGeneral';
  fondo.addEventListener('click', function (e) { if (e.target === fondo) cerrarHoja(); });
  const caja = crearEl('div', 'hoja-inferior');
  caja.appendChild(crearEl('div', 'hoja-titulo', titulo));
  if (subtitulo) caja.appendChild(crearEl('div', 'hoja-sub', subtitulo));
  fondo.appendChild(caja);
  document.body.appendChild(fondo);
  return caja;
}

function cerrarHoja() {
  const f = document.getElementById('hojaGeneral');
  if (f) f.remove();
  if (recargaPendiente && !hayDialogoAbierto()) recargarSiSePuede();
}

function botonHoja(texto, clase, alPulsar) {
  const b = crearEl('button', clase, texto);
  b.type = 'button';
  b.addEventListener('click', alPulsar);
  return b;
}

// Ventana de confirmación antes de borrar.
function confirmarBorrado(titulo, detalle, textoBoton, alConfirmar) {
  const caja = crearHoja(titulo, detalle);
  const acc = crearEl('div', 'hoja-acciones');
  acc.appendChild(botonHoja(textoBoton, 'boton-peligro', function () { cerrarHoja(); alConfirmar(); }));
  acc.appendChild(botonHoja('Cancelar', '', cerrarHoja));
  caja.appendChild(acc);
}

// Campo de texto para editar sobre la marcha: Enter guarda, Escape cancela.
function campoEdicion(valor, guardar, cancelar) {
  const campo = crearEl('input', 'campo-edicion');
  campo.type = 'text';
  campo.value = valor;
  campo.setAttribute('enterkeyhint', 'done');
  let fin = false;
  campo.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); campo.blur(); }
    else if (e.key === 'Escape') { if (!fin) { fin = true; cancelar(); } }
  });
  campo.addEventListener('blur', function () { if (fin) return; fin = true; guardar(campo.value); });
  setTimeout(function () { campo.focus(); campo.select(); }, 0);
  return campo;
}

function refrescarListas() {
  renderizarRapidas(true);
  renderizarFijas(true);
  renderizarPlanificadas(true);
  renderizarCategorias(true);
  renderizarMatriz();
  renderizarResumen();
}

function restaurarRegistros(hoja, copias) {
  copias.forEach(function (c) {
    const actual = buscar(hoja, c.id);
    if (actual) guardarRegistro(hoja, Object.assign({}, actual, { eliminado: 0 }));
  });
  refrescarListas();
}

// Botón para plegar / desplegar las subtareas de una tarea.
function botonPlegar(id, cantidad, alCambiar) {
  const plegada = estaPlegada(id);
  const b = crearEl('button', 'boton-plegar', (plegada ? '▸ ' : '▾ ') + cantidad);
  b.type = 'button';
  b.setAttribute('aria-label', (plegada ? 'Desplegar' : 'Plegar') + ' subtareas');
  b.setAttribute('aria-expanded', plegada ? 'false' : 'true');
  b.addEventListener('click', function () { fijarPlegada(id, !plegada); alCambiar(); });
  return b;
}

// Formulario sencillo para modificar el texto de una tarea o subtarea
// (y su cuadrante si es una tarea principal).
function abrirFormularioTexto(opc) {
  const r = buscar(opc.hoja, opc.id);
  if (!r) return;
  const caja = crearHoja(opc.titulo);
  const f = crearEl('form');
  f.noValidate = true;
  const l1 = crearEl('label', '', 'Texto');
  const campo = crearEl('input'); campo.type = 'text'; campo.value = r[opc.campo]; campo.setAttribute('enterkeyhint', 'done');
  f.appendChild(l1); f.appendChild(campo);
  let cua = null;
  if (opc.conCuadrante) {
    f.appendChild(crearEl('label', '', 'Cuadrante (urgente / importante)'));
    cua = selectCuadrante(cuadranteValido(r.cuadrante));
    f.appendChild(cua);
  }
  const aviso = crearEl('div', 'aviso-formulario'); aviso.style.display = 'none';
  const guardar = crearEl('button', 'boton-principal', 'Guardar cambios'); guardar.type = 'submit';
  f.appendChild(aviso); f.appendChild(guardar);
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    const t = campo.value.trim();
    if (!t) { aviso.textContent = 'El texto no puede quedar vacío.'; aviso.style.display = 'block'; campo.classList.add('campo-error'); campo.focus(); return; }
    const cambios = {};
    cambios[opc.campo] = t;
    if (cua) cambios.cuadrante = cua.value;
    guardarRegistro(opc.hoja, Object.assign({}, buscar(opc.hoja, opc.id), cambios));
    cerrarHoja();
    refrescarListas();
  });
  campo.addEventListener('input', function () { aviso.style.display = 'none'; campo.classList.remove('campo-error'); });
  caja.appendChild(f);
  caja.appendChild(crearEl('div', 'hoja-acciones')).appendChild(botonHoja('Cancelar', '', cerrarHoja));
  setTimeout(function () { campo.focus(); }, 50);
}

function selectCuadrante(valor) {
  const cua = crearEl('select');
  const oq = crearEl('option', '', 'Sin clasificar'); oq.value = ''; cua.appendChild(oq);
  CUADRANTES.forEach(function (q) { const o = crearEl('option', '', q.nombre + ' (' + q.detalle.toLowerCase() + ')'); o.value = q.id; cua.appendChild(o); });
  cua.value = valor || '';
  return cua;
}

// ============================================================
// Fechas (siempre en hora local, al mediodía para evitar líos de horario de verano)
// ============================================================
const MESES_CORTOS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
function pad2(n) { return String(n).padStart(2, '0'); }
function aISO(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function hoyISO() { return aISO(new Date()); }
function sumarDias(iso, n) {
  const p = iso.split('-').map(Number);
  return aISO(new Date(p[0], p[1] - 1, p[2] + n, 12));
}
function fechaValida(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
function textoFecha(iso) {
  if (!fechaValida(iso)) return 'Sin fecha';
  const hoy = hoyISO();
  if (iso === hoy) return 'Hoy';
  if (iso === sumarDias(hoy, 1)) return 'Mañana';
  if (iso === sumarDias(hoy, -1)) return 'Ayer';
  const p = iso.split('-').map(Number);
  return p[2] + ' ' + MESES_CORTOS[p[1] - 1] + (p[0] !== new Date().getFullYear() ? ' ' + p[0] : '');
}

// ============================================================
// Categorías: vienen de la Agenda de Gestión (solo lectura aquí)
// Cada categoría es { codigo, nombre, color } con color #RRGGBB.
// La última lista recibida se guarda en el aparato (meta.etiquetas).
// ============================================================
function categoriasVivas() {
  return (meta.etiquetas || []).map(function (e, i) { return { id: e.codigo, nombre: e.nombre, color: e.color, orden: i + 1 }; });
}
function buscarCategoria(id) {
  if (!id) return null;
  const l = categoriasVivas();
  for (let i = 0; i < l.length; i++) if (l[i].id === id) return l[i];
  return null;
}
// Una tarea con una categoría que ya no existe se muestra "Sin categoría" (su valor no se borra).
function nombreCategoria(id) { const c = buscarCategoria(id); return c ? c.nombre : ''; }

function colorHexValido(c) { return /^#[0-9a-fA-F]{6}$/.test(String(c || '')); }
// Pone en el elemento un fondo suave y un borde con el color de la categoría.
function pintarCategoria(el, id) {
  const c = buscarCategoria(id);
  const hex = c && colorHexValido(c.color) ? c.color : '#94a3b8';
  el.style.setProperty('--cat-solido', hex);
  el.style.setProperty('--cat', 'color-mix(in srgb, ' + hex + ' 18%, transparent)');
  el.style.setProperty('--cat-borde', 'color-mix(in srgb, ' + hex + ' 55%, transparent)');
  el.style.setProperty('--cat-texto', 'color-mix(in srgb, ' + hex + ' 65%, white)');
}

function hayEntradaActivaEn(idContenedor) {
  const cont = document.getElementById(idContenedor);
  const a = document.activeElement;
  return !!(cont && a && a.tagName === 'INPUT' && cont.contains(a));
}

// Lista de solo lectura en Más.
function renderizarCategorias() {
  const cont = document.getElementById('listaCategorias');
  if (!cont) return;
  cont.textContent = '';
  const lista = categoriasVivas();
  if (!lista.length) {
    cont.appendChild(crearEl('p', 'texto-suave vacio', destinoListo()
      ? 'Aún no se han recibido categorías. Se traen al conectar con la otra app.'
      : 'Aún no hay categorías. Se traen de la otra app cuando la conectes.'));
    return;
  }
  lista.forEach(function (c) {
    const fila = crearEl('div', 'fila');
    const m = crearEl('span', 'muestra-cat');
    pintarCategoria(m, c.id);
    fila.appendChild(m);
    fila.appendChild(crearEl('span', 'texto-tarea', c.nombre));
    cont.appendChild(fila);
  });
}

function iniciarCategorias() { renderizarCategorias(); }

// ============================================================
// Repetición de tareas planificadas (mismo formato que la Agenda de Gestión)
// recurrencia (texto JSON): {"tipo":"semanal"} | {"tipo":"mensual"} |
//   {"tipo":"mensual_personalizada","diaSemana":0-6 (0 domingo),"semanaDelMes":1|2|3|4|-1}
//   | {"tipo":"anual"}. Vacío = no se repite.
// La fecha de la tarea es la primera repetición (el ancla de la serie).
// Una tarea que se repite muestra su próxima repetición pendiente: la primera
// desde la fecha ancla que no esté en fechasHechas ni en fechasOmitidas.
// ============================================================
const TIPOS_REPETICION = ['semanal', 'mensual', 'mensual_personalizada', 'anual'];
const NOMBRES_DIA_SEMANA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

// En el mismo texto JSON viajan también (solo dentro de esta app, sin columnas nuevas):
//   hasta  "AAAA-MM-DD": último día de la serie (por defecto, la fecha de inicio más un año)
//   marcas {"AAAA-MM-DD": [ids de subtareas hechas ese día]}: marcas de subtareas por fecha
// En el mensaje a la Agenda estos dos campos van aparte (extra.hasta y extra.subtareasPorFecha).
function parseRec(r) {
  const t = String((r && r.recurrencia) || '').trim();
  if (!t) return null;
  try {
    const o = JSON.parse(t);
    if (o && TIPOS_REPETICION.indexOf(o.tipo) >= 0) return o;
  } catch (e) { }
  return null;
}
// Texto JSON canónico de una repetición (mismo orden de claves siempre).
function recTexto(rec) {
  const o = { tipo: rec.tipo };
  if (rec.tipo === 'mensual_personalizada') { o.diaSemana = Number(rec.diaSemana); o.semanaDelMes = Number(rec.semanaDelMes); }
  if (fechaValida(rec.hasta)) o.hasta = rec.hasta;
  const m = {};
  Object.keys(rec.marcas || {}).sort().forEach(function (f) {
    const l = Array.isArray(rec.marcas[f]) ? rec.marcas[f].filter(function (x, i, a) { return x && a.indexOf(x) === i; }) : [];
    if (fechaValida(f) && l.length) m[f] = l;
  });
  if (Object.keys(m).length) o.marcas = m;
  return JSON.stringify(o);
}
// Solo el tipo de repetición (lo que entiende la Agenda).
function recSolo(rec) {
  const o = { tipo: rec.tipo };
  if (rec.tipo === 'mensual_personalizada') { o.diaSemana = Number(rec.diaSemana); o.semanaDelMes = Number(rec.semanaDelMes); }
  return o;
}
function fechaMasUnAnio(iso) {
  const p = iso.split('-').map(Number);
  const y = p[0] + 1;
  return fechaDeNumeros(y, p[1], p[1] === 2 && p[2] === 29 && !esBisiesto(y) ? 28 : p[2]);
}
// Último día de la serie: el guardado, o la fecha de inicio más un año.
function hastaDe(r) {
  const rec = parseRec(r);
  if (!rec || !fechaValida(r.fecha)) return '';
  return fechaValida(rec.hasta) && rec.hasta >= r.fecha ? rec.hasta : fechaMasUnAnio(r.fecha);
}
function marcasDe(r) {
  const rec = parseRec(r);
  return rec && rec.marcas && typeof rec.marcas === 'object' ? rec.marcas : {};
}
function quitarFecha(lista, f) { return listaFechas(lista).filter(function (x) { return x !== f; }).join(','); }
// Una serie sin repeticiones pendientes (llegó a su "hasta") cuenta como terminada.
function terminada(r) {
  if (r.hecho) return true;
  return !!(parseRec(r) && fechaValida(r.fecha) && !proximaPendiente(r));
}
// Id de una subtarea en los mensajes con la Agenda. Las copias creadas al separar una serie
// guardan "idPadre~idOriginal" para no repetir la clave de la hoja.
function idMensajeSub(s) {
  const i = String(s.id).lastIndexOf('~');
  return i >= 0 ? String(s.id).slice(i + 1) : String(s.id);
}
// Fecha de la que se muestran las marcas de las subtareas de una tarea que se repite.
function fechaMarcas(r) {
  const p = proximaPendiente(r);
  if (p) return p;
  const h = listaFechas(r.fechasHechas).sort();
  return h.length ? h[h.length - 1] : r.fecha;
}
function subHecha(s, padre) {
  const p = padre || buscar('Tareas', s.padreId);
  if (p && parseRec(p)) {
    const l = marcasDe(p)[fechaMarcas(p)];
    return !!(l && l.indexOf(idMensajeSub(s)) >= 0);
  }
  return !!s.hecho;
}
// Versiones anteriores guardaban las marcas de subtareas de una tarea que se repite en cada
// subtarea ("hecho"). Ahora son por fecha: se pasan a la repetición vigente y se limpian.
function migrarMarcasAntiguas() {
  planPrincipales().forEach(function (p) {
    const rec = parseRec(p);
    if (!rec) return;
    const marcadas = subtareasPlan(p.id).filter(function (s) { return s.hecho; });
    if (!marcadas.length) return;
    const f = fechaMarcas(p);
    if (fechaValida(f)) {
      const marcas = JSON.parse(JSON.stringify(marcasDe(p)));
      const l = (marcas[f] || []).slice();
      marcadas.forEach(function (s) { const id = idMensajeSub(s); if (l.indexOf(id) < 0) l.push(id); });
      marcas[f] = l;
      rec.marcas = marcas;
      guardarRegistro('Tareas', Object.assign({}, p, { recurrencia: recTexto(rec) }));
    }
    marcadas.forEach(function (s) { guardarRegistro('Tareas', Object.assign({}, buscar('Tareas', s.id), { hecho: 0 })); });
  });
}
function alternarMarcaSub(padre, s) {
  const rec = parseRec(padre);
  const f = fechaMarcas(padre);
  if (!rec || !fechaValida(f)) return;
  const marcas = JSON.parse(JSON.stringify(marcasDe(padre)));
  const l = (marcas[f] || []).slice(), id = idMensajeSub(s), i = l.indexOf(id);
  if (i >= 0) l.splice(i, 1); else l.push(id);
  marcas[f] = l;
  rec.marcas = marcas;
  cambiarCampoPlan(padre.id, { recurrencia: recTexto(rec) });
}
function listaFechas(s) {
  return String(s || '').split(',').map(function (x) { return x.trim(); }).filter(fechaValida);
}
function esBisiesto(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
function fechaDeNumeros(y, m, d) { return y + '-' + pad2(m) + '-' + pad2(d); }

// Día del mes (1 a 31) de la n-ésima aparición de un día de la semana (n = -1 es la última).
function diaNesimo(y, m, diaSemana, n) {
  const ult = ultimoDiaMes(y, m);
  if (n === -1) {
    for (let d = ult; d >= 1; d--) if (new Date(y, m - 1, d, 12).getDay() === diaSemana) return d;
    return 0;
  }
  const primero = new Date(y, m - 1, 1, 12).getDay();
  const d = 1 + ((diaSemana - primero + 7) % 7) + 7 * (n - 1);
  return d <= ult ? d : 0;
}

// Siguiente repetición estrictamente posterior a "actual".
function siguienteRepeticion(rec, ancla, actual) {
  const p = actual.split('-').map(Number), pa = ancla.split('-').map(Number);
  if (rec.tipo === 'semanal') return sumarDias(actual, 7);
  if (rec.tipo === 'mensual') {
    let y = p[0], m = p[1];
    for (let i = 0; i < 24; i++) {
      m++; if (m > 12) { m = 1; y++; }
      if (pa[2] <= ultimoDiaMes(y, m)) return fechaDeNumeros(y, m, pa[2]);
    }
    return '';
  }
  if (rec.tipo === 'anual') {
    for (let y = p[0] + 1; y <= p[0] + 9; y++) {
      if (pa[1] === 2 && pa[2] === 29 && !esBisiesto(y)) continue;
      return fechaDeNumeros(y, pa[1], pa[2]);
    }
    return '';
  }
  if (rec.tipo === 'mensual_personalizada') {
    let y = p[0], m = p[1];
    for (let i = 0; i < 26; i++) {
      const d = diaNesimo(y, m, Number(rec.diaSemana), Number(rec.semanaDelMes));
      if (d) { const f = fechaDeNumeros(y, m, d); if (f > actual) return f; }
      m++; if (m > 12) { m = 1; y++; }
    }
    return '';
  }
  return '';
}

function proximaPendiente(r) {
  const rec = parseRec(r);
  if (!rec || !fechaValida(r.fecha)) return fechaValida(r.fecha) ? r.fecha : '';
  const hechas = {}, omitidas = {};
  listaFechas(r.fechasHechas).forEach(function (f) { hechas[f] = true; });
  listaFechas(r.fechasOmitidas).forEach(function (f) { omitidas[f] = true; });
  const hasta = hastaDe(r);
  let d = r.fecha;
  for (let i = 0; i < 2000 && d; i++) {
    if (hasta && d > hasta) return '';
    if (!hechas[d] && !omitidas[d]) return d;
    d = siguienteRepeticion(rec, r.fecha, d);
  }
  return '';
}

// ¿La fecha f es una repetición de la serie que empieza en "ancla" y termina en "hasta"?
function esOcurrencia(rec, ancla, hasta, f) {
  let d = ancla;
  for (let i = 0; i < 4000 && d; i++) {
    if (d === f) return true;
    if (d > f || d > hasta) return false;
    d = siguienteRepeticion(rec, ancla, d);
  }
  return false;
}

// ¿F es el primer día de la serie? (no hay repeticiones hechas ni con marcas antes de F)
function esPrimerDia(r, F) {
  if (!F || F === r.fecha) return true;
  const marcas = marcasDe(r);
  const antes = listaFechas(r.fechasHechas).some(function (f) { return f < F; }) ||
    Object.keys(marcas).some(function (f) { return f < F && marcas[f] && marcas[f].length; });
  return !antes;
}

// Fecha que cuenta para atrasadas, hoy y próximos 7 días.
function fechaEfectiva(r) { return fechaValida(r.fecha) ? proximaPendiente(r) : ''; }

// ---------- Hora de inicio y de término (opcional) ----------
function normalizarHora(h) {
  const m = /^\s*(\d{1,2}):(\d{2})/.exec(String(h === undefined || h === null ? '' : h));
  if (!m) return '';
  const hh = Number(m[1]), mm = Number(m[2]);
  return hh > 23 || mm > 59 ? '' : pad2(hh) + ':' + pad2(mm);
}
// Lo que se muestra junto a la fecha: "10:30" o "10:30 a 11:30".
function textoHora(r) {
  const i = normalizarHora(r.horaInicio);
  if (!i) return '';
  const f = normalizarHora(r.horaFin);
  return f && f > i ? i + ' a ' + f : i;
}
// Campos de hora para los formularios. validar() devuelve un mensaje de error o ''.
function crearCamposHora(r) {
  const cont = crearEl('div', 'bloque-hora');
  const fila = crearEl('div', 'fila-doble');
  const colI = crearEl('div'); colI.style.flex = '1';
  colI.appendChild(crearEl('label', '', 'Inicio'));
  const ini = crearEl('input'); ini.type = 'time'; ini.value = normalizarHora(r && r.horaInicio);
  colI.appendChild(ini);
  const colF = crearEl('div'); colF.style.flex = '1';
  colF.appendChild(crearEl('label', '', 'Término (opcional)'));
  const fin = crearEl('input'); fin.type = 'time'; fin.value = normalizarHora(r && r.horaFin);
  colF.appendChild(fin);
  fila.appendChild(colI); fila.appendChild(colF);
  cont.appendChild(fila);
  const quitar = crearEl('button', 'boton-mini suave', 'Quitar hora');
  quitar.type = 'button';
  quitar.addEventListener('click', function () { ini.value = ''; fin.value = ''; });
  cont.appendChild(quitar);
  return {
    contenedor: cont, inicio: ini, fin: fin,
    valores: function () { return { horaInicio: ini.value || '', horaFin: ini.value ? (fin.value || '') : '' }; },
    validar: function (hayFecha) {
      if (fin.value && !ini.value) return 'Para poner hora de término falta la hora de inicio.';
      if ((ini.value || fin.value) && !hayFecha) return 'Para poner una hora hace falta una fecha.';
      if (ini.value && fin.value && fin.value <= ini.value) return 'La hora de término debe ser posterior a la de inicio.';
      return '';
    }
  };
}

function textoRepeticion(r) {
  const rec = parseRec(r);
  if (!rec) return '';
  if (rec.tipo === 'semanal') return 'Cada semana';
  if (rec.tipo === 'mensual') return 'Cada mes';
  if (rec.tipo === 'anual') return 'Cada año';
  const n = Number(rec.semanaDelMes);
  return 'Cada mes: ' + (n === -1 ? 'último ' : n + '° ') + (NOMBRES_DIA_SEMANA[Number(rec.diaSemana)] || '');
}

function sumarFecha(lista, f) {
  const l = listaFechas(lista);
  if (l.indexOf(f) < 0) l.push(f);
  return l.sort().join(',');
}

// ============================================================
// Tareas planificadas
// ============================================================
let filtros = { categoria: '', cuadrante: '', estado: 'pendientes', fecha: '' };
let panelFiltrosAbierto = false;
let editandoPlanId = null;
let subtareaPlanDe = null;
let renderPlanPendiente = false;

function planPrincipales() { return db.Tareas.filter(function (r) { return !r.eliminado && !r.padreId; }); }
function subtareasPlan(id) { return db.Tareas.filter(function (r) { return !r.eliminado && r.padreId === id; }).sort(porOrden); }

function porFecha(a, b) {
  const fa = fechaEfectiva(a) || '9999-99-99', fb = fechaEfectiva(b) || '9999-99-99';
  if (fa !== fb) return fa < fb ? -1 : 1;
  const ha = normalizarHora(a.horaInicio) || '99:99', hb = normalizarHora(b.horaInicio) || '99:99';
  if (ha !== hb) return ha < hb ? -1 : 1;
  return porOrden(a, b);
}

function pasaFiltros(r) {
  if (filtros.estado === 'pendientes' && terminada(r)) return false;
  if (filtros.estado === 'hechas' && !terminada(r)) return false;
  if (filtros.categoria) {
    const tiene = !!nombreCategoria(r.categoriaId);
    if (filtros.categoria === '__sin') { if (tiene) return false; }
    else if (r.categoriaId !== filtros.categoria) return false;
  }
  if (filtros.cuadrante) {
    const q = cuadranteValido(r.cuadrante);
    if (filtros.cuadrante === '__sin') { if (q) return false; }
    else if (q !== filtros.cuadrante) return false;
  }
  if (filtros.fecha) {
    const hoy = hoyISO(), f = fechaEfectiva(r);
    if (filtros.fecha === 'sin' && f) return false;
    if (filtros.fecha === 'atrasadas' && !(f && f < hoy && !r.hecho)) return false;
    if (filtros.fecha === 'hoy' && f !== hoy) return false;
    if (filtros.fecha === 'semana' && !(f && f >= hoy && f <= sumarDias(hoy, 7))) return false;
  }
  return true;
}

function filtrosActivos() {
  let n = 0;
  if (filtros.categoria) n++;
  if (filtros.cuadrante) n++;
  if (filtros.fecha) n++;
  if (filtros.estado !== 'pendientes') n++;
  return n;
}

function agregarPlanificada(d) {
  const orden = planPrincipales().reduce(function (m, r) { return Math.max(m, r.orden); }, 0) + 1;
  return guardarRegistro('Tareas', {
    id: nuevoId('tar'), descripcion: d.descripcion, categoriaId: d.categoriaId || '', fecha: d.fecha || '',
    hecho: 0, orden: orden, padreId: '', eliminado: 0, cuadrante: d.cuadrante || '',
    recurrencia: d.recurrencia || '', fechasHechas: '', fechasOmitidas: '',
    horaInicio: d.horaInicio || '', horaFin: d.horaFin || ''
  });
}

function agregarSubtareaPlan(texto, padreId) {
  texto = String(texto || '').trim();
  if (!texto) return false;
  fijarPlegada(padreId, false);
  const orden = subtareasPlan(padreId).reduce(function (m, r) { return Math.max(m, r.orden); }, 0) + 1;
  guardarRegistro('Tareas', { id: nuevoId('tar'), descripcion: texto, categoriaId: '', fecha: '', hecho: 0, orden: orden, padreId: padreId, eliminado: 0, cuadrante: '' });
  return true;
}

function cambiarCampoPlan(id, cambios) {
  const r = buscar('Tareas', id);
  if (!r) return;
  guardarRegistro('Tareas', Object.assign({}, r, cambios));
  refrescarListas();
}

// Completa una tarea planificada. Si se repite, marca como hecha la repetición vigente
// (agrega su fecha a fechasHechas). Las marcas de las subtareas son de cada fecha, así que
// la siguiente repetición parte con todas pendientes sin tocar nada.
function completarRepeticion(id) {
  const r = buscar('Tareas', id);
  const f = r && proximaPendiente(r);
  if (!r || !f) return;
  const copia = Object.assign({}, r);
  guardarRegistro('Tareas', Object.assign({}, r, { fechasHechas: sumarFecha(r.fechasHechas, f) }));
  refrescarListas();
  mostrarAvisoFlotante('Hecha la repetición del ' + textoFecha(f).toLowerCase(), 'Deshacer', function () {
    guardarRegistro('Tareas', copia);
    refrescarListas();
  });
}

// Marca como hecha desde cualquier lista (la casilla de una tarea que se repite siempre está vacía).
function completarPlanificada(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  if (!r.padreId && parseRec(r)) { completarRepeticion(id); return; }
  if (r.padreId) { const p = buscar('Tareas', r.padreId); if (p && parseRec(p)) { alternarMarcaSub(p, r); return; } }
  cambiarCampoPlan(id, { hecho: 1 });
  if (!r.padreId) mostrarAvisoFlotante('Tarea completada', 'Deshacer', function () { cambiarCampoPlan(id, { hecho: 0 }); });
}

function alternarHechoPlan(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  if (!r.padreId && parseRec(r)) { completarRepeticion(id); return; }
  if (r.padreId) { const p = buscar('Tareas', r.padreId); if (p && parseRec(p)) { alternarMarcaSub(p, r); return; } }
  const marcar = r.hecho ? 0 : 1;
  cambiarCampoPlan(id, { hecho: marcar });
  if (marcar && !r.padreId && filtros.estado === 'pendientes') {
    mostrarAvisoFlotante('Tarea completada', 'Deshacer', function () { cambiarCampoPlan(id, { hecho: 0 }); });
  }
}

function guardarDescripcionPlan(id, valor) {
  const r = buscar('Tareas', id);
  const texto = String(valor || '').trim();
  editandoPlanId = null;
  if (r && texto && texto !== r.descripcion) {
    if (!r.padreId && parseRec(r)) { cambiarPlanConAlcance(id, { descripcion: texto }); return; }
    guardarRegistro('Tareas', Object.assign({}, r, { descripcion: texto }));
  } else if (r && !texto) mostrarAvisoFlotante('La descripción no puede quedar vacía. Se dejó la anterior.');
  refrescarListas();
}

function pedirBorrarPlan(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  if (!r.padreId && parseRec(r)) { abrirBorradoRepetida(r); return; }
  const subs = r.padreId ? [] : subtareasPlan(id);
  confirmarBorrado(r.padreId ? '¿Borrar esta subtarea?' : '¿Borrar esta tarea?',
    '"' + r.descripcion + '"' + (subs.length ? '. También se borrarán sus ' + subs.length + ' subtarea(s).' : ''),
    'Borrar', function () { borrarPlan(id); });
}

function borrarPlan(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  const afectadas = [r].concat(r.padreId ? [] : subtareasPlan(id));
  const copias = afectadas.map(function (x) { return Object.assign({}, x); });
  afectadas.forEach(function (x) { borrarRegistro('Tareas', x.id); });
  refrescarListas();
  mostrarAvisoFlotante('Tarea borrada', 'Deshacer', function () { restaurarRegistros('Tareas', copias); });
}

// ---------- Tareas que se repiten: cambiar solo una fecha o la serie desde una fecha ----------
// Dos opciones, iguales a las de la Agenda (los mensajes que resultan son los mismos):
//  - Solo esa fecha: la serie omite ese día (y pierde sus marcas) y nace una tarea suelta
//    con los cambios y con las subtareas de ese día.
//  - Esa fecha y las siguientes: si es el primer día se modifica la misma tarea; si no, la serie
//    vieja termina el día anterior (hasta) y nace una serie nueva con las fechas desde F en adelante.
// F es la repetición pendiente que se está viendo.
function copiasConHijas(r) {
  return [r].concat(db.Tareas.filter(function (h) { return h.padreId === r.id; })).map(function (x) { return Object.assign({}, x); });
}

// c: cambios pedidos. Campos posibles: descripcion, categoriaId, cuadrante, fecha, horaInicio,
// horaFin, rec ({tipo, diaSemana, semanaDelMes}), hasta.
function prepararCambioRepetida(r, c) {
  const F = proximaPendiente(r);
  const Fr = F || r.fecha;
  const rec0 = parseRec(r);
  const hi = normalizarHora(r.horaInicio);
  const dif = function (k, actual) { return c[k] !== undefined && String(c[k]) !== String(actual); };
  const difDia = dif('descripcion', r.descripcion) || dif('categoriaId', r.categoriaId || '') ||
    (c.fecha !== undefined && c.fecha !== Fr) ||
    dif('horaInicio', hi) || dif('horaFin', hi ? normalizarHora(r.horaFin) : '');
  let difSerie = false;
  if (c.rec && rec0) difSerie = recTexto(c.rec) !== recTexto(recSolo(rec0));
  if (fechaValida(c.hasta) && c.hasta !== hastaDe(r)) difSerie = true;
  const difCuadrante = dif('cuadrante', cuadranteValido(r.cuadrante));
  let tipo;
  if (!difDia && !difSerie) tipo = difCuadrante ? 'cuadrante' : 'nada';
  else if (difSerie || !F) tipo = 'serie';
  else tipo = 'preguntar';
  return { tipo: tipo, F: Fr };
}

function aplicarFechaSola(r, F, c) {
  const rec = parseRec(r);
  const marcas = JSON.parse(JSON.stringify(marcasDe(r)));
  const marcasF = marcas[F] || [];
  const estabaHecha = listaFechas(r.fechasHechas).indexOf(F) >= 0;
  delete marcas[F];
  rec.marcas = marcas;
  const hijas = subtareasPlan(r.id);
  guardarRegistro('Tareas', Object.assign({}, r, {
    fechasOmitidas: sumarFecha(r.fechasOmitidas, F), fechasHechas: quitarFecha(r.fechasHechas, F), recurrencia: recTexto(rec)
  }));
  const orden = planPrincipales().reduce(function (m, t) { return Math.max(m, t.orden); }, 0) + 1;
  const hi = c.horaInicio !== undefined ? c.horaInicio : r.horaInicio;
  const nueva = guardarRegistro('Tareas', {
    id: nuevoId('tar'),
    descripcion: c.descripcion !== undefined ? c.descripcion : r.descripcion,
    categoriaId: c.categoriaId !== undefined ? c.categoriaId : r.categoriaId,
    cuadrante: c.cuadrante !== undefined ? c.cuadrante : r.cuadrante,
    fecha: fechaValida(c.fecha) ? c.fecha : F, hecho: estabaHecha ? 1 : 0, orden: orden, padreId: '', eliminado: 0,
    recurrencia: '', fechasHechas: '', fechasOmitidas: '',
    horaInicio: normalizarHora(hi), horaFin: normalizarHora(hi) ? normalizarHora(c.horaFin !== undefined ? c.horaFin : r.horaFin) : ''
  });
  hijas.forEach(function (s) {
    const sid = idMensajeSub(s);
    guardarRegistro('Tareas', { id: nueva.id + '~' + sid, descripcion: s.descripcion, categoriaId: '', fecha: '', hecho: marcasF.indexOf(sid) >= 0 ? 1 : 0, orden: s.orden, padreId: nueva.id, eliminado: 0, cuadrante: '' });
  });
  return { creados: [nueva.id], mensaje: 'La repetición del ' + textoFecha(F).toLowerCase() + ' quedó como tarea aparte' };
}

function aplicarDesdeFecha(r, F, c) {
  const rec0 = parseRec(r);
  const recNuevo = c.rec ? recSolo(c.rec) : recSolo(rec0);
  const Fb = F || r.fecha;
  const X = fechaValida(c.fecha) ? c.fecha : Fb;
  if (F && X < F) return { error: 'La nueva fecha de inicio no puede ser anterior al ' + textoFecha(F).toLowerCase() + '.' };
  const hastaViejo = hastaDe(r);
  const hastaNuevo = fechaValida(c.hasta) ? c.hasta : (hastaViejo > X ? hastaViejo : fechaMasUnAnio(X));
  if (hastaNuevo < X) return { error: 'El último día de la serie no puede ser anterior a su inicio.' };
  const marcas = marcasDe(r);
  const conMarcas = listaFechas(r.fechasHechas).concat(Object.keys(marcas).filter(function (f) { return marcas[f] && marcas[f].length; })).filter(function (f) { return f >= Fb; });
  for (let i = 0; i < conMarcas.length; i++) {
    if (!esOcurrencia(recNuevo, X, hastaNuevo, conMarcas[i])) {
      return { error: 'No se puede hacer este cambio porque el día ' + textoFecha(conMarcas[i]).toLowerCase() + ' ya tiene marcas y quedaría en un día que la serie nueva ya no tiene. Cambia solo la hora u otro dato que no mueva los días.' };
    }
  }
  const campos = {
    descripcion: c.descripcion !== undefined ? c.descripcion : r.descripcion,
    categoriaId: c.categoriaId !== undefined ? c.categoriaId : r.categoriaId,
    cuadrante: c.cuadrante !== undefined ? c.cuadrante : r.cuadrante
  };
  const hi = normalizarHora(c.horaInicio !== undefined ? c.horaInicio : r.horaInicio);
  campos.horaInicio = hi;
  campos.horaFin = hi ? normalizarHora(c.horaFin !== undefined ? c.horaFin : r.horaFin) : '';

  if (esPrimerDia(r, F)) {
    const rec = Object.assign({}, recNuevo, { hasta: hastaNuevo, marcas: marcas });
    guardarRegistro('Tareas', Object.assign({}, r, campos, { fecha: X, recurrencia: recTexto(rec), hecho: 0 }));
    return { creados: [], mensaje: 'Serie modificada' };
  }
  // Se corta la serie vieja el día anterior y las fechas desde F pasan a la serie nueva.
  const marcasViejas = {}, marcasNuevas = {};
  Object.keys(marcas).forEach(function (f) { (f < F ? marcasViejas : marcasNuevas)[f] = marcas[f]; });
  const hijas = subtareasPlan(r.id);
  guardarRegistro('Tareas', Object.assign({}, r, {
    fechasHechas: listaFechas(r.fechasHechas).filter(function (f) { return f < F; }).join(','),
    fechasOmitidas: listaFechas(r.fechasOmitidas).filter(function (f) { return f < F; }).join(','),
    recurrencia: recTexto(Object.assign({}, rec0, { hasta: sumarDias(F, -1), marcas: marcasViejas }))
  }));
  const orden = planPrincipales().reduce(function (m, t) { return Math.max(m, t.orden); }, 0) + 1;
  const nueva = guardarRegistro('Tareas', Object.assign({
    id: nuevoId('tar'), fecha: X, hecho: 0, orden: orden, padreId: '', eliminado: 0,
    recurrencia: recTexto(Object.assign({}, recNuevo, { hasta: hastaNuevo, marcas: marcasNuevas })),
    fechasHechas: listaFechas(r.fechasHechas).filter(function (f) { return f >= F; }).join(','),
    fechasOmitidas: listaFechas(r.fechasOmitidas).filter(function (f) { return f >= F; }).join(',')
  }, campos));
  hijas.forEach(function (s) {
    guardarRegistro('Tareas', { id: nueva.id + '~' + idMensajeSub(s), descripcion: s.descripcion, categoriaId: '', fecha: '', hecho: 0, orden: s.orden, padreId: nueva.id, eliminado: 0, cuadrante: '' });
  });
  return { creados: [nueva.id], mensaje: 'La serie termina el ' + textoFecha(sumarDias(F, -1)).toLowerCase() + ' y la nueva empieza el ' + textoFecha(X).toLowerCase() };
}

// Devuelve '' si todo salió bien o el mensaje de por qué no se pudo.
function ejecutarCambioRepetida(r0, c, alcance) {
  const r = buscar('Tareas', r0.id);
  if (!r) return '';
  const plan = prepararCambioRepetida(r, c);
  if (plan.tipo === 'nada') return '';
  if (plan.tipo === 'cuadrante') { cambiarCampoPlan(r.id, { cuadrante: c.cuadrante }); return ''; }
  const copias = copiasConHijas(r);
  const res = (alcance === 'fecha' && plan.tipo === 'preguntar') ? aplicarFechaSola(r, plan.F, c) : aplicarDesdeFecha(r, plan.F, c);
  if (res.error) return res.error;
  refrescarListas();
  mostrarAvisoFlotante(res.mensaje, 'Deshacer', function () {
    copias.forEach(function (x) { guardarRegistro('Tareas', x); });
    res.creados.forEach(function (id) {
      db.Tareas.filter(function (h) { return h.padreId === id; }).forEach(function (h) { borrarRegistro('Tareas', h.id); });
      borrarRegistro('Tareas', id);
    });
    refrescarListas();
  });
  return '';
}

// Pregunta a qué repeticiones se aplica el cambio. alElegir('fecha' | 'serie') devuelve un error o ''.
function bloqueAlcance(F, alElegir, alCancelar) {
  const b = crearEl('div', 'bloque-alcance');
  b.appendChild(crearEl('div', 'subtitulo-alerta', 'Esta tarea se repite'));
  b.appendChild(crearEl('p', 'texto-suave', '¿A cuáles repeticiones se aplica el cambio?'));
  const err = crearEl('div', 'aviso-formulario'); err.style.display = 'none';
  function elegir(a) {
    const e = alElegir(a);
    if (e) { err.textContent = e; err.style.display = 'block'; }
  }
  b.appendChild(botonHoja('Solo la del ' + textoFecha(F).toLowerCase(), 'boton-secundario', function () { elegir('fecha'); }));
  b.appendChild(botonHoja('Esa y las siguientes', 'boton-secundario', function () { elegir('serie'); }));
  b.appendChild(err);
  b.appendChild(botonHoja('Volver', '', alCancelar));
  return b;
}

function abrirAlcanceHoja(r, c, F) {
  const caja = crearHoja('Modificar tarea que se repite', r.descripcion);
  caja.appendChild(bloqueAlcance(F, function (a) {
    const e = ejecutarCambioRepetida(r, c, a);
    if (!e) cerrarHoja();
    return e;
  }, function () { cerrarHoja(); refrescarListas(); }));
}

// Cambio simple (categoría, nombre, fecha, hora): si la tarea se repite, antes se pregunta el alcance.
function cambiarPlanConAlcance(id, cambios) {
  const r = buscar('Tareas', id);
  if (!r) return;
  if (r.padreId || !parseRec(r)) { cambiarCampoPlan(id, cambios); return; }
  const plan = prepararCambioRepetida(r, cambios);
  if (plan.tipo === 'preguntar') { abrirAlcanceHoja(r, cambios, plan.F); return; }
  const e = ejecutarCambioRepetida(r, cambios, 'serie');
  if (e) mostrarAvisoFlotante(e);
  refrescarListas();
}

function omitirRepeticion(id, F) {
  const r = buscar('Tareas', id);
  if (!r) return;
  const copia = Object.assign({}, r);
  cambiarCampoPlan(id, { fechasOmitidas: sumarFecha(r.fechasOmitidas, F) });
  mostrarAvisoFlotante('Repetición omitida', 'Deshacer', function () { guardarRegistro('Tareas', copia); refrescarListas(); });
}

// Corta la serie: la última repetición es el día anterior a F y se limpian las fechas desde F.
function cortarSerieDesde(r, F) {
  const rec = parseRec(r);
  const copia = Object.assign({}, r);
  const marcas = {};
  Object.keys(marcasDe(r)).forEach(function (f) { if (f < F) marcas[f] = marcasDe(r)[f]; });
  guardarRegistro('Tareas', Object.assign({}, r, {
    fechasHechas: listaFechas(r.fechasHechas).filter(function (f) { return f < F; }).join(','),
    fechasOmitidas: listaFechas(r.fechasOmitidas).filter(function (f) { return f < F; }).join(','),
    recurrencia: recTexto(Object.assign({}, rec, { hasta: sumarDias(F, -1), marcas: marcas }))
  }));
  refrescarListas();
  mostrarAvisoFlotante('La serie termina el ' + textoFecha(sumarDias(F, -1)).toLowerCase(), 'Deshacer', function () { guardarRegistro('Tareas', copia); refrescarListas(); });
}

function abrirBorradoRepetida(r) {
  const F = proximaPendiente(r);
  const caja = crearHoja('¿Qué quieres borrar?', r.descripcion);
  const col = crearEl('div', 'bloque-alcance');
  if (F) col.appendChild(botonHoja('Solo la repetición del ' + textoFecha(F).toLowerCase(), 'boton-secundario', function () { cerrarHoja(); omitirRepeticion(r.id, F); }));
  if (F && !esPrimerDia(r, F)) col.appendChild(botonHoja('Esa y las siguientes', 'boton-secundario', function () { cerrarHoja(); cortarSerieDesde(r, F); }));
  col.appendChild(botonHoja('Toda la serie', 'boton-peligro', function () { cerrarHoja(); borrarPlan(r.id); }));
  col.appendChild(botonHoja('Cancelar', '', cerrarHoja));
  caja.appendChild(col);
}

// ---------- Selectores en hojas inferiores ----------
function abrirSelectorCategoria(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  const caja = crearHoja('Categoría', r.descripcion);
  const actual = nombreCategoria(r.categoriaId) ? r.categoriaId : '';
  const opciones = categoriasVivas().map(function (c) { return { id: c.id, nombre: c.nombre, conColor: true }; });
  opciones.push({ id: '', nombre: 'Sin categoría', conColor: false });
  opciones.forEach(function (o) {
    const b = crearEl('button', 'opcion-q' + (o.id === actual ? ' elegida' : ''));
    b.type = 'button';
    if (o.conColor) { const mc = crearEl('span', 'muestra-cat'); pintarCategoria(mc, o.id); b.appendChild(mc); }
    b.appendChild(crearEl('b', '', o.nombre));
    b.addEventListener('click', function () { cerrarHoja(); cambiarPlanConAlcance(id, { categoriaId: o.id }); });
    caja.appendChild(b);
  });
  caja.appendChild(crearEl('div', 'hoja-acciones')).appendChild(botonHoja('Cerrar', '', cerrarHoja));
}

function abrirSelectorFecha(id) {
  const r = buscar('Tareas', id);
  if (!r) return;
  const rep = parseRec(r);
  const prox = rep ? proximaPendiente(r) : '';
  const caja = crearHoja(rep ? 'Fecha de la serie' : 'Fecha', r.descripcion);
  if (rep) {
    caja.appendChild(crearEl('p', 'texto-suave', textoRepeticion(r) + ', hasta el ' + textoFecha(hastaDe(r)).toLowerCase() + '. ' + (prox ? 'La fecha de abajo es la de la próxima repetición.' : 'No quedan repeticiones pendientes.')));
    if (prox) caja.appendChild(botonHoja('Omitir la repetición del ' + textoFecha(prox).toLowerCase(), 'boton-secundario', function () {
      cerrarHoja();
      omitirRepeticion(id, prox);
    }));
  }
  const campo = crearEl('input');
  campo.type = 'date';
  campo.value = rep ? (prox || (fechaValida(r.fecha) ? r.fecha : '')) : (fechaValida(r.fecha) ? r.fecha : '');
  caja.appendChild(campo);
  const accesos = crearEl('div', 'accesos-fecha');
  accesos.appendChild(botonHoja('Hoy', '', function () { campo.value = hoyISO(); }));
  accesos.appendChild(botonHoja('Mañana', '', function () { campo.value = sumarDias(hoyISO(), 1); }));
  accesos.appendChild(botonHoja('En 7 días', '', function () { campo.value = sumarDias(hoyISO(), 7); }));
  caja.appendChild(accesos);
  const horas = crearCamposHora(r);
  caja.appendChild(horas.contenedor);
  const avisoH = crearEl('div', 'aviso-formulario'); avisoH.style.display = 'none';
  caja.appendChild(avisoH);
  horas.inicio.addEventListener('input', function () { avisoH.style.display = 'none'; });
  horas.fin.addEventListener('input', function () { avisoH.style.display = 'none'; });
  const SIN_FECHA = { fecha: '', recurrencia: '', fechasHechas: '', fechasOmitidas: '', horaInicio: '', horaFin: '' };
  caja.appendChild(botonHoja('Guardar fecha', 'boton-principal', function () {
    const hayFecha = fechaValida(campo.value);
    const error = horas.validar(hayFecha);
    if (error) { avisoH.textContent = error; avisoH.style.display = 'block'; return; }
    cerrarHoja();
    if (hayFecha) cambiarPlanConAlcance(id, Object.assign({ fecha: campo.value }, horas.valores()));
    else cambiarCampoPlan(id, SIN_FECHA);
  }));
  const acc = crearEl('div', 'hoja-acciones');
  acc.appendChild(botonHoja('Quitar fecha', '', function () { cerrarHoja(); cambiarCampoPlan(id, SIN_FECHA); }));
  acc.appendChild(botonHoja('Cerrar', '', cerrarHoja));
  caja.appendChild(acc);
}

// ---------- Formulario de tarea planificada (nueva o para modificar) ----------
function abrirNuevaPlanificada() { abrirFormularioPlan(null); }

function abrirFormularioPlan(r) {
  const caja = crearHoja(r ? 'Editar tarea' : 'Nueva tarea planificada');
  const f = crearEl('form');
  f.noValidate = true;

  const l1 = crearEl('label', '', 'Descripción');
  const desc = crearEl('input'); desc.type = 'text'; desc.placeholder = 'Qué hay que hacer'; desc.setAttribute('enterkeyhint', 'done');
  const l2 = crearEl('label', '', 'Categoría');
  const cat = crearEl('select');
  const optSin = crearEl('option', '', 'Sin categoría'); optSin.value = ''; cat.appendChild(optSin);
  categoriasVivas().forEach(function (c) { const o = crearEl('option', '', c.nombre); o.value = c.id; cat.appendChild(o); });
  const l3 = crearEl('label', '', 'Cuadrante (urgente / importante)');
  const cua = selectCuadrante('');
  const l4 = crearEl('label', '', 'Fecha (opcional)');
  const fecha = crearEl('input'); fecha.type = 'date';
  // Repetición
  const l5 = crearEl('label', '', 'Se repite');
  const rep = crearEl('select');
  [['', 'No se repite'], ['semanal', 'Cada semana'], ['mensual', 'Cada mes (mismo día del mes)'], ['mensual_personalizada', 'Cada mes (ej. 2° martes)'], ['anual', 'Cada año']].forEach(function (o) {
    const op = crearEl('option', '', o[1]); op.value = o[0]; rep.appendChild(op);
  });
  const bloquePers = crearEl('div', 'fila-doble');
  const semMes = crearEl('select');
  [['1', 'Primer'], ['2', 'Segundo'], ['3', 'Tercer'], ['4', 'Cuarto'], ['-1', 'Último']].forEach(function (o) { const op = crearEl('option', '', o[1]); op.value = o[0]; semMes.appendChild(op); });
  const diaSem = crearEl('select');
  NOMBRES_DIA_SEMANA.forEach(function (n, i) { const op = crearEl('option', '', n); op.value = String(i); diaSem.appendChild(op); });
  bloquePers.appendChild(semMes); bloquePers.appendChild(diaSem);
  const ayudaRep = crearEl('p', 'ayuda', 'La fecha de arriba es la primera repetición. Hace falta para que se repita.');
  const lHasta = crearEl('label', '', 'Se repite hasta (último día)');
  const hasta = crearEl('input'); hasta.type = 'date';
  const ayudaHasta = crearEl('p', 'ayuda', 'Si no la cambias, la serie dura un año desde la primera repetición.');
  let hastaTocada = false;
  hasta.addEventListener('change', function () { hastaTocada = true; });
  function sugerirHasta() {
    if (!hastaTocada && fechaValida(fecha.value)) hasta.value = fechaMasUnAnio(fecha.value);
  }
  function actualizarRep() {
    bloquePers.style.display = rep.value === 'mensual_personalizada' ? 'flex' : 'none';
    ayudaRep.style.display = rep.value ? 'block' : 'none';
    lHasta.style.display = hasta.style.display = ayudaHasta.style.display = rep.value ? 'block' : 'none';
    sugerirHasta();
  }
  fecha.addEventListener('change', sugerirHasta);
  rep.addEventListener('change', function () {
    actualizarRep();
    if (rep.value === 'mensual_personalizada' && fechaValida(fecha.value)) {
      const p = fecha.value.split('-').map(Number);
      diaSem.value = String(new Date(p[0], p[1] - 1, p[2], 12).getDay());
      const n = Math.ceil(p[2] / 7);
      semMes.value = n >= 5 ? '-1' : String(n);
    }
  });
  const horasF = crearCamposHora(r);
  let catTocada = false;
  cat.addEventListener('change', function () { catTocada = true; });

  if (r) {
    desc.value = r.descripcion;
    cat.value = nombreCategoria(r.categoriaId) ? r.categoriaId : '';
    cua.value = cuadranteValido(r.cuadrante);
    fecha.value = fechaValida(r.fecha) ? r.fecha : '';
    const rc = parseRec(r);
    if (rc) {
      rep.value = rc.tipo;
      if (rc.tipo === 'mensual_personalizada') { semMes.value = String(rc.semanaDelMes); diaSem.value = String(rc.diaSemana); }
      // Se muestra la repetición vigente (la próxima pendiente) y el último día de la serie.
      const vigente = proximaPendiente(r);
      if (vigente) fecha.value = vigente;
      hasta.value = hastaDe(r);
      hastaTocada = true;
      ayudaRep.textContent = 'Es una tarea que se repite: al guardar cambios de nombre, categoría, fecha u hora se te preguntará si valen solo para esta repetición o para ella y las siguientes.';
    }
  } else if (filtros.categoria && filtros.categoria !== '__sin') {
    cat.value = filtros.categoria;
  }

  const aviso = crearEl('div', 'aviso-formulario');
  aviso.style.display = 'none';
  const guardar = crearEl('button', 'boton-principal', r ? 'Guardar cambios' : 'Guardar tarea');
  guardar.type = 'submit';

  actualizarRep();
  [l1, desc, l2, cat, l3, cua, l4, fecha, horasF.contenedor, l5, rep, bloquePers, ayudaRep, lHasta, hasta, ayudaHasta, aviso, guardar].forEach(function (x) { f.appendChild(x); });
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    const d = desc.value.trim();
    if (!d) {
      aviso.textContent = 'Falta la descripción de la tarea.';
      aviso.style.display = 'block';
      desc.classList.add('campo-error');
      desc.focus();
      return;
    }
    const fechaOk = fechaValida(fecha.value) ? fecha.value : '';
    if (rep.value && !fechaOk) {
      aviso.textContent = 'Para que se repita hace falta una fecha (la primera repetición).';
      aviso.style.display = 'block';
      fecha.classList.add('campo-error');
      fecha.focus();
      return;
    }
    const errorHora = horasF.validar(!!fechaOk);
    if (errorHora) { aviso.textContent = errorHora; aviso.style.display = 'block'; return; }
    let recNuevo = null;
    if (rep.value === 'mensual_personalizada') recNuevo = { tipo: rep.value, diaSemana: Number(diaSem.value), semanaDelMes: Number(semMes.value) };
    else if (rep.value) recNuevo = { tipo: rep.value };
    let hastaOk = '';
    if (recNuevo) {
      hastaOk = fechaValida(hasta.value) ? hasta.value : fechaMasUnAnio(fechaOk);
      if (hastaOk < fechaOk) {
        aviso.textContent = 'El último día de la serie no puede ser anterior a la primera repetición.';
        aviso.style.display = 'block';
        hasta.classList.add('campo-error');
        return;
      }
    }
    const horasV = horasF.valores();
    const catFinal = (r && !catTocada) ? r.categoriaId : cat.value; // no pisar una categoría que ya no existe en la lista
    // Tarea que ya se repite y sigue repitiéndose: se pregunta si el cambio vale solo para esa fecha o para la serie.
    if (r && parseRec(r) && recNuevo) {
      const c = { descripcion: d, categoriaId: catFinal, cuadrante: cua.value, fecha: fechaOk, horaInicio: horasV.horaInicio, horaFin: horasV.horaFin, rec: recNuevo, hasta: hastaOk };
      const plan = prepararCambioRepetida(r, c);
      const terminar = function (alcance) {
        const e = ejecutarCambioRepetida(r, c, alcance);
        if (e) return e;
        cerrarHoja();
        refrescarListas();
        return '';
      };
      if (plan.tipo === 'preguntar') {
        guardar.style.display = 'none';
        aviso.style.display = 'none';
        const bloque = bloqueAlcance(plan.F, terminar, function () { bloque.remove(); guardar.style.display = ''; });
        f.appendChild(bloque);
        try { bloque.scrollIntoView({ block: 'nearest' }); } catch (e2) { }
        return;
      }
      const e = terminar('serie');
      if (e) { aviso.textContent = e; aviso.style.display = 'block'; }
      return;
    }
    const recurrencia = recNuevo ? recTexto(Object.assign({}, recNuevo, { hasta: hastaOk })) : '';
    const datos = { descripcion: d, categoriaId: catFinal, cuadrante: cua.value, fecha: fechaOk, recurrencia: recurrencia };
    Object.assign(datos, horasV);
    if (r) {
      // Una tarea que se repite no usa "hecho"; al cambiar la pauta se parte de cero.
      if (recurrencia) datos.hecho = 0;
      if (!recurrencia) { datos.fechasHechas = ''; datos.fechasOmitidas = ''; }
      if (recurrencia && !parseRec(r)) { datos.fechasHechas = ''; datos.fechasOmitidas = ''; }
    }
    let resultado;
    if (r) resultado = guardarRegistro('Tareas', Object.assign({}, buscar('Tareas', r.id), datos));
    else resultado = agregarPlanificada(datos);
    cerrarHoja();
    refrescarListas();
    mostrarAvisoFlotante(pasaFiltros(resultado) ? (r ? 'Cambios guardados' : 'Tarea creada') : (r ? 'Cambios guardados, pero un filtro activo la oculta.' : 'Tarea creada, pero un filtro activo la oculta.'));
  });
  desc.addEventListener('input', function () { aviso.style.display = 'none'; desc.classList.remove('campo-error'); });
  fecha.addEventListener('change', function () { aviso.style.display = 'none'; fecha.classList.remove('campo-error'); });
  caja.appendChild(f);
  caja.appendChild(crearEl('div', 'hoja-acciones')).appendChild(botonHoja('Cancelar', '', cerrarHoja));
  setTimeout(function () { desc.focus(); }, 50);
}

// ---------- Lista de tarjetas ----------
function hayEntradaActivaPlan() { return hayEntradaActivaEn('listaPlanificadas'); }

function renderizarPlanificadas(forzar) {
  const cont = document.getElementById('listaPlanificadas');
  if (!cont) return;
  if (!forzar && hayEntradaActivaPlan()) { renderPlanPendiente = true; return; }
  renderPlanPendiente = false;

  const bf = document.getElementById('botonFiltro');
  const n = filtrosActivos();
  bf.textContent = n ? 'Filtros (' + n + ')' : 'Filtros';
  bf.classList.toggle('activo', n > 0);
  construirPanelFiltros();

  cont.textContent = '';
  const lista = planPrincipales().filter(pasaFiltros).sort(porFecha);
  if (!lista.length) {
    cont.appendChild(crearEl('p', 'texto-suave vacio', n ? 'No hay tareas con estos filtros.' : 'Aún no hay tareas planificadas. Aprieta "Nueva" para crear una.'));
    return;
  }
  lista.forEach(function (r) { cont.appendChild(tarjetaPlan(r)); });
}

function tarjetaPlan(r) {
  const hecha = terminada(r);
  const q = cuadranteValido(r.cuadrante);
  const t = crearEl('div', 'tarjeta tarea-plan' + (hecha ? ' hecha' : '') + (q && !hecha ? ' con-qt q-' + q : ''));
  t.dataset.hoja = 'Tareas'; t.dataset.id = r.id;
  const subs = subtareasPlan(r.id);

  // 1) Descripción
  const fila = crearEl('div', 'fila');
  fila.appendChild(casillaPlan(r));
  if (editandoPlanId === r.id) {
    fila.appendChild(campoEdicion(r.descripcion,
      function (v) { guardarDescripcionPlan(r.id, v); },
      function () { editandoPlanId = null; renderizarPlanificadas(true); }));
  } else {
    const txt = crearEl('span', 'texto-tarea', r.descripcion);
    txt.addEventListener('click', function () { editandoPlanId = r.id; renderizarPlanificadas(true); });
    fila.appendChild(txt);
  }
  const acc = crearEl('div', 'acciones');
  if (subs.length) acc.appendChild(botonPlegar(r.id, subs.length, function () { renderizarPlanificadas(true); }));
  if (!hecha) acc.appendChild(botonIcono('', 'Agregar subtarea', '+', function () {
    fijarPlegada(r.id, false);
    subtareaPlanDe = subtareaPlanDe === r.id ? null : r.id;
    renderizarPlanificadas(true);
  }));
  acc.appendChild(botonIcono('', 'Editar', '✎', function () { abrirFormularioPlan(r); }));
  acc.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { pedirBorrarPlan(r.id); }));
  fila.appendChild(acc);
  t.appendChild(fila);

  // 2) Categoría (más pequeña, con su color suave), 3) cuadrante con su color, y la fecha
  const chips = crearEl('div', 'chips');
  const nomCat = nombreCategoria(r.categoriaId);
  const cCat = crearEl('button', 'chip chip-cat' + (nomCat ? ' con-color' : ' vacio'), nomCat || 'Sin categoría');
  if (nomCat) pintarCategoria(cCat, r.categoriaId);
  cCat.type = 'button';
  cCat.addEventListener('click', function () { abrirSelectorCategoria(r.id); });
  chips.appendChild(cCat);

  const cQ = crearEl('button', 'chip chip-q' + (q ? ' q-' + q : ' vacio'));
  cQ.type = 'button';
  if (q) cQ.appendChild(crearEl('span', 'punto-mini'));
  cQ.appendChild(document.createTextNode(q ? datosCuadrante(q).nombre : 'Sin cuadrante'));
  cQ.addEventListener('click', function () { abrirClasificador('Tareas', r.id); });
  chips.appendChild(cQ);

  const f = fechaEfectiva(r);
  const hoy = hoyISO();
  const claseF = !f ? ' vacio' : (!hecha && f < hoy ? ' atrasada' : (f === hoy ? ' hoy' : ''));
  const cF = crearEl('button', 'chip chip-fecha' + claseF, (parseRec(r) && f ? '↻ ' : '') + (parseRec(r) && !f && fechaValida(r.fecha) ? 'Serie terminada' : (f && !hecha && f < hoy ? 'Atrasada · ' + textoFecha(f) : textoFecha(f))) + (f && textoHora(r) ? ', ' + textoHora(r) : ''));
  cF.type = 'button';
  cF.addEventListener('click', function () { abrirSelectorFecha(r.id); });
  chips.appendChild(cF);
  t.appendChild(chips);

  // Subtareas (se pueden plegar)
  if ((subs.length && !estaPlegada(r.id)) || subtareaPlanDe === r.id) {
    const cont = crearEl('div', 'subtareas');
    subs.forEach(function (s) { cont.appendChild(filaSubtareaPlan(s)); });
    if (subtareaPlanDe === r.id) cont.appendChild(formularioSubtareaPlan(r.id));
    t.appendChild(cont);
  }
  return t;
}

function casillaPlan(r) {
  const marcada = r.padreId ? subHecha(r) : terminada(r);
  const c = crearEl('button', 'casilla' + (marcada ? ' marcada' : ''));
  c.type = 'button';
  c.setAttribute('role', 'checkbox');
  c.setAttribute('aria-checked', marcada ? 'true' : 'false');
  c.setAttribute('aria-label', marcada ? 'Marcar como pendiente' : 'Marcar como hecha');
  if (marcada) c.textContent = '✓';
  c.addEventListener('click', function () { alternarHechoPlan(r.id); });
  return c;
}

function filaSubtareaPlan(s) {
  const fila = crearEl('div', 'fila' + (subHecha(s) ? ' hecha' : ''));
  fila.appendChild(casillaPlan(s));
  if (editandoPlanId === s.id) {
    fila.appendChild(campoEdicion(s.descripcion,
      function (v) { guardarDescripcionPlan(s.id, v); },
      function () { editandoPlanId = null; renderizarPlanificadas(true); }));
  } else {
    const txt = crearEl('span', 'texto-tarea', s.descripcion);
    txt.addEventListener('click', function () { editandoPlanId = s.id; renderizarPlanificadas(true); });
    fila.appendChild(txt);
  }
  const acc = crearEl('div', 'acciones');
  acc.appendChild(botonIcono('', 'Editar', '✎', function () {
    abrirFormularioTexto({ titulo: 'Editar subtarea', hoja: 'Tareas', id: s.id, campo: 'descripcion', conCuadrante: false });
  }));
  acc.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { pedirBorrarPlan(s.id); }));
  fila.appendChild(acc);
  return fila;
}

function formularioSubtareaPlan(padreId) {
  const f = crearEl('form', 'fila fila-nueva');
  f.noValidate = true;
  const campo = crearEl('input', 'campo-edicion');
  campo.type = 'text'; campo.placeholder = 'Nueva subtarea'; campo.setAttribute('enterkeyhint', 'done');
  const agregar = crearEl('button', 'boton-mini', 'Agregar'); agregar.type = 'submit';
  const cerrar = crearEl('button', 'boton-mini suave', 'Cerrar'); cerrar.type = 'button';
  cerrar.addEventListener('click', function () { subtareaPlanDe = null; renderizarPlanificadas(true); });
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    if (agregarSubtareaPlan(campo.value, padreId)) renderizarPlanificadas(true);
    else { campo.classList.add('campo-error'); campo.placeholder = 'Escribe la subtarea'; }
  });
  campo.addEventListener('keydown', function (e) { if (e.key === 'Escape') { subtareaPlanDe = null; renderizarPlanificadas(true); } });
  permitirPegarVarias(campo, function (t) { return agregarSubtareaPlan(t, padreId); }, function () { renderizarPlanificadas(true); });
  f.appendChild(campo); f.appendChild(agregar); f.appendChild(cerrar);
  setTimeout(function () { campo.focus(); }, 0);
  return f;
}

// ---------- Filtros (ocultos hasta apretar el botón; se abren por encima de la lista) ----------
function selectFiltro(etiqueta, clave, opciones) {
  const caja = crearEl('div');
  caja.appendChild(crearEl('label', '', etiqueta));
  const s = crearEl('select');
  opciones.forEach(function (o) {
    const op = crearEl('option', '', o[1]);
    op.value = o[0];
    s.appendChild(op);
  });
  s.value = filtros[clave];
  s.addEventListener('change', function () { filtros[clave] = s.value; renderizarPlanificadas(true); });
  caja.appendChild(s);
  return caja;
}

function construirPanelFiltros() {
  const p = document.getElementById('panelFiltros');
  const fondo = document.getElementById('fondoFiltros');
  p.style.display = panelFiltrosAbierto ? 'block' : 'none';
  fondo.style.display = panelFiltrosAbierto ? 'block' : 'none';
  if (!panelFiltrosAbierto) return;
  if (document.activeElement && document.activeElement.tagName === 'SELECT' && p.contains(document.activeElement)) return;
  p.textContent = '';
  const cats = [['', 'Todas'], ['__sin', 'Sin categoría']].concat(categoriasVivas().map(function (c) { return [c.id, c.nombre]; }));
  p.appendChild(selectFiltro('Categoría', 'categoria', cats));
  p.appendChild(selectFiltro('Cuadrante', 'cuadrante', [['', 'Todos']].concat(CUADRANTES.map(function (q) { return [q.id, q.nombre]; })).concat([['__sin', 'Sin clasificar']])));
  p.appendChild(selectFiltro('Estado', 'estado', [['pendientes', 'Pendientes'], ['hechas', 'Hechas'], ['todas', 'Todas']]));
  p.appendChild(selectFiltro('Fecha', 'fecha', [['', 'Todas'], ['atrasadas', 'Atrasadas'], ['hoy', 'Hoy'], ['semana', 'Próximos 7 días'], ['sin', 'Sin fecha']]));
  const acc = crearEl('div', 'acciones-filtros');
  acc.appendChild(botonHoja('Limpiar filtros', 'boton-secundario', function () {
    filtros = { categoria: '', cuadrante: '', estado: 'pendientes', fecha: '' };
    renderizarPlanificadas(true);
  }));
  acc.appendChild(botonHoja('Listo', 'boton-principal', function () { panelFiltrosAbierto = false; renderizarPlanificadas(true); }));
  p.appendChild(acc);
}

function iniciarPlanificadas() {
  document.getElementById('botonFiltro').addEventListener('click', function () {
    panelFiltrosAbierto = !panelFiltrosAbierto;
    renderizarPlanificadas(true);
  });
  document.getElementById('fondoFiltros').addEventListener('click', function () {
    panelFiltrosAbierto = false;
    renderizarPlanificadas(true);
  });
  document.getElementById('botonNuevaPlanificada').addEventListener('click', abrirNuevaPlanificada);
  document.addEventListener('focusout', function () {
    setTimeout(function () { if (renderPlanPendiente && !hayEntradaActivaPlan()) renderizarPlanificadas(true); }, 50);
  });
  renderizarPlanificadas(true);
}


// ============================================================
// Conexión con la Agenda de Gestión (versión 2 del contrato)
//
// ENVÍO: cada vez que una tarea planificada con fecha se crea, cambia (título,
// fecha, categoría, repetición, hechas, omitidas, subtareas), se borra o se le quita
// la fecha (y al deshacer cualquiera de esos cambios), se guarda en una cola local la
// versión MÁS RECIENTE de esa tarea y se envía. Como siempre viaja el estado actual,
// editar o deshacer nunca la deja con datos viejos.
//   { clave, accion: 'recibir_fechas_tareas',
//     datos: { origen: 'app-tareas', version: 2, enviadoEn, elementos: [ ... ] } }
// Cada elemento: { id, tipo, estado ('activa' | 'retirada'), motivo, titulo, fecha (ancla),
//   hecha, actualizadoEn, extra: { categoria, recurrencia, fechasHechas, fechasOmitidas, subtareas } }
//
// RECEPCIÓN: acción 'obtener_cambios_tareas' con { desde }. Trae los cambios hechos en la
// Agenda (título, fecha, categoría, hecha, repetición, borrado) y la lista de etiquetas
// (categorías). Siempre se pide después de enviar la cola. Gana el cambio más reciente.
// ============================================================
const CLAVE_SALIDA = 'tareas_salida_v1';
const ACCION_SALIDA = 'recibir_fechas_tareas';
const ACCION_ENTRADA = 'obtener_cambios_tareas';
const VERSION_FORMATO_SALIDA = 2;
const CADA_CUANTO_PEDIR_MS = 5 * 60 * 1000;
let salida = cargarSalida();
let enviandoSalida = false;
let recibiendo = false;
let temporizadorSalida = null;

function cargarSalida() {
  const base = { cola: {}, firmas: {}, ultimoOk: '', ultimoError: '', hasta: '', ultimaRecepcion: '' };
  try {
    const c = localStorage.getItem(CLAVE_SALIDA);
    if (c) Object.assign(base, JSON.parse(c));
  } catch (e) { }
  return base;
}
function guardarSalida() { try { localStorage.setItem(CLAVE_SALIDA, JSON.stringify(salida)); } catch (e) { } }

function destinoListo() {
  const d = meta.destino;
  return !!(d && d.activo && d.url && d.clave);
}

// Última modificación de la tarea o de cualquiera de sus subtareas (incluidas las borradas).
function ultimaModificacion(r) {
  let m = r.updatedAt || '';
  db.Tareas.forEach(function (s) { if (s.padreId === r.id && s.updatedAt > m) m = s.updatedAt; });
  return m;
}

function categoriaParaEnviar(r) {
  const c = r.categoriaId || '';
  if (!c) return '';
  if (!(meta.etiquetas || []).length) return c; // aún no se conoce la lista: se envía tal cual
  return buscarCategoria(c) ? c : '';
}

function extraTarea(r) {
  const rec = parseRec(r);
  const plantilla = subtareasPlan(r.id).map(function (s) {
    return { id: idMensajeSub(s), texto: s.descripcion, hecha: rec ? false : !!s.hecho };
  });
  const extra = {
    categoria: categoriaParaEnviar(r),
    recurrencia: rec ? recSolo(rec) : { tipo: 'ninguna' },
    fechasHechas: listaFechas(r.fechasHechas),
    fechasOmitidas: listaFechas(r.fechasOmitidas),
    subtareas: plantilla,
    hasta: rec ? hastaDe(r) : '',
    horaInicio: normalizarHora(r.horaInicio),
    horaFin: normalizarHora(r.horaInicio) ? normalizarHora(r.horaFin) : ''
  };
  if (rec) {
    // Marcas de subtareas de cada fecha (solo las fechas que tienen alguna marca).
    const marcas = marcasDe(r), porFecha = {};
    Object.keys(marcas).sort().forEach(function (f) {
      if (!fechaValida(f) || !Array.isArray(marcas[f]) || !marcas[f].length) return;
      porFecha[f] = plantilla.map(function (p) { return { id: p.id, texto: p.texto, hecha: marcas[f].indexOf(p.id) >= 0 }; });
    });
    extra.subtareasPorFecha = porFecha;
  }
  return extra;
}

// Resume lo que importa de un elemento (incluido extra completo), para no enviar dos veces lo mismo.
function firmaInstantanea(s) { return JSON.stringify([s.estado, s.motivo, s.titulo, s.fecha, s.hecha, s.extra]); }

function instantanea(r, estado, motivo, fecha) {
  return {
    id: r.id, tipo: 'tarea', estado: estado, motivo: motivo || '',
    titulo: r.descripcion, fecha: fecha,
    hecha: parseRec(r) ? false : !!r.hecho, // en una tarea que se repite valen fechasHechas
    actualizadoEn: ultimaModificacion(r), extra: extraTarea(r)
  };
}

// Se llama cada vez que se guarda una tarea o subtarea de la hoja Tareas.
function registrarCambioFecha(previo, nuevo) {
  if (nuevo.padreId) { // cambió una subtarea: se vuelve a avisar de su tarea principal
    const p = buscar('Tareas', nuevo.padreId);
    if (p && !p.eliminado && fechaValida(p.fecha)) encolarSalida(instantanea(p, 'activa', '', p.fecha));
    return;
  }
  const teniaFecha = !!(previo && !previo.eliminado && !previo.padreId && fechaValida(previo.fecha));
  const tieneFecha = !nuevo.eliminado && fechaValida(nuevo.fecha);
  let snap = null;
  if (tieneFecha) snap = instantanea(nuevo, 'activa', '', nuevo.fecha);
  else if (teniaFecha) snap = instantanea(nuevo, 'retirada', nuevo.eliminado ? 'eliminada' : 'sin_fecha', previo.fecha);
  if (snap) encolarSalida(snap);
}

function encolarSalida(snap) {
  // Si la versión nueva es igual a la última que la otra app ya recibió, no hay nada que enviar.
  if (salida.firmas[snap.id] === firmaInstantanea(snap)) delete salida.cola[snap.id];
  else salida.cola[snap.id] = snap;
  guardarSalida();
  renderizarSalida();
  programarSalida();
}

// Un ciclo: primero se envía la cola y, si quedó vacía, se piden los cambios de la Agenda.
function programarSalida(ms) {
  clearTimeout(temporizadorSalida);
  temporizadorSalida = setTimeout(cicloDestino, ms === undefined ? 2000 : ms);
}

async function cicloDestino() {
  await enviarSalida();
  if (!destinoListo() || !navigator.onLine) return;
  if (Object.keys(salida.cola).length) return; // no traer cambios con envíos pendientes
  await recibirCambios();
}

// Llama a una acción de la otra app y devuelve su "datos".
async function llamarDestino(accion, datos) {
  const control = new AbortController();
  const temporizador = setTimeout(function () { control.abort(); }, TIEMPO_LIMITE_MS);
  let respuesta;
  try {
    respuesta = await fetch(meta.destino.url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ clave: meta.destino.clave, accion: accion, datos: datos }),
      signal: control.signal
    });
  } catch (e) {
    if (e && e.name === 'AbortError') throw new ErrorSync('La otra app tardó demasiado en responder.');
    throw new ErrorSync('No se pudo conectar con la otra app. Revisa que la URL termine en /exec y que el acceso sea "Cualquier persona".');
  } finally {
    clearTimeout(temporizador);
  }
  if (!respuesta.ok) throw new ErrorSync('La otra app respondió con un error (HTTP ' + respuesta.status + ').');
  let cuerpo;
  try { cuerpo = JSON.parse(await respuesta.text()); }
  catch (e) { throw new ErrorSync('La otra app respondió algo inesperado. ¿Ya instaló la acción "' + accion + '" en su script?'); }
  if (!cuerpo || (cuerpo.exito !== true && cuerpo.ok !== true)) {
    throw new ErrorSync('La otra app respondió: ' + ((cuerpo && (cuerpo.error || cuerpo.mensaje)) || 'sin detalle'));
  }
  return cuerpo.datos || {};
}

function mensajeDeError(e) {
  return e instanceof ErrorSync ? e.message : 'Algo falló: ' + (e && e.message ? e.message : e);
}

async function enviarSalida() {
  if (enviandoSalida) return;
  const ids = Object.keys(salida.cola);
  if (!ids.length || !destinoListo() || !navigator.onLine) { renderizarSalida(); return; }
  enviandoSalida = true;
  renderizarSalida();
  const enviados = ids.map(function (id) { return salida.cola[id]; });
  let falloAviso = false;
  try {
    await llamarDestino(ACCION_SALIDA, { origen: 'app-tareas', version: VERSION_FORMATO_SALIDA, enviadoEn: ahoraISO(), elementos: enviados });
    enviados.forEach(function (s) {
      salida.firmas[s.id] = firmaInstantanea(s);
      const actual = salida.cola[s.id];
      if (actual && firmaInstantanea(actual) === firmaInstantanea(s)) delete salida.cola[s.id];
    });
    salida.ultimoOk = ahoraISO();
    salida.ultimoError = '';
  } catch (e) {
    falloAviso = true;
    salida.ultimoError = mensajeDeError(e);
  } finally {
    enviandoSalida = false;
    guardarSalida();
    renderizarSalida();
    if (Object.keys(salida.cola).length) programarSalida(falloAviso ? 60000 : 500); // reintenta solo
  }
}

// ---------- Recepción de cambios desde la Agenda ----------
function limpiarEtiquetas(lista) {
  const salidaL = [];
  (Array.isArray(lista) ? lista : []).forEach(function (e) {
    if (!e || !e.codigo || !e.nombre) return;
    salidaL.push({ codigo: String(e.codigo), nombre: String(e.nombre), color: colorHexValido(e.color) ? e.color : '#94a3b8' });
  });
  return salidaL;
}

function recortarFirma(r, estado, motivo, fecha) { return firmaInstantanea(instantanea(r, estado, motivo, fecha)); }

// Aplica un elemento recibido. Devuelve true si cambió algo en el aparato.
function aplicarElementoRecibido(e) {
  if (!e || e.tipo !== 'tarea' || !e.id || !e.actualizadoEn) return false;
  const x = e.extra || {};
  const r = buscar('Tareas', e.id);
  if (r && r.padreId) return false;

  if (e.estado === 'retirada') {
    if (e.motivo !== 'eliminada' || !r || r.eliminado) return false;
    if (!(e.actualizadoEn > ultimaModificacion(r))) return false;
    const fechaAnterior = r.fecha;
    [r].concat(subtareasPlan(r.id)).forEach(function (t) {
      guardarRegistro('Tareas', Object.assign({}, t, { eliminado: 1 }), { updatedAt: e.actualizadoEn, sinSalida: true });
    });
    salida.firmas[r.id] = recortarFirma(buscar('Tareas', r.id), 'retirada', 'eliminada', fechaAnterior);
    delete salida.cola[r.id];
    return true;
  }
  if (e.estado !== 'activa' || !fechaValida(e.fecha)) return false;

  const rec = x.recurrencia && TIPOS_REPETICION.indexOf(x.recurrencia.tipo) >= 0 ? x.recurrencia : null;
  const previa = r ? parseRec(r) : null;
  let recTxt = '';
  if (rec) {
    const o = recSolo(rec);
    // Último día de la serie: el que manda la Agenda; si no viene, el que ya se tenía.
    if (fechaValida(x.hasta)) o.hasta = x.hasta; else if (previa && fechaValida(previa.hasta)) o.hasta = previa.hasta;
    // Marcas de subtareas por fecha: si la Agenda no las manda (versión vieja), se dejan las que había.
    if (x.subtareasPorFecha && typeof x.subtareasPorFecha === 'object' && !Array.isArray(x.subtareasPorFecha)) {
      const m = {};
      Object.keys(x.subtareasPorFecha).forEach(function (f) {
        const l = x.subtareasPorFecha[f];
        if (!fechaValida(f) || !Array.isArray(l)) return;
        const ids = l.filter(function (s) { return s && s.hecha && s.id !== undefined && s.id !== ''; }).map(function (s) { return String(s.id); });
        if (ids.length) m[f] = ids;
      });
      o.marcas = m;
    } else if (previa && previa.marcas) o.marcas = previa.marcas;
    recTxt = recTexto(o);
  }
  const campos = {
    descripcion: String(e.titulo || ''),
    fecha: e.fecha,
    hecho: rec ? 0 : (e.hecha ? 1 : 0),
    recurrencia: recTxt,
    fechasHechas: listaFechas((x.fechasHechas || []).join(',')).sort().join(','),
    fechasOmitidas: listaFechas((x.fechasOmitidas || []).join(',')).sort().join(','),
    eliminado: 0
  };
  if (typeof x.categoria === 'string') campos.categoriaId = x.categoria;
  // La hora solo se toca si la Agenda la manda (una versión vieja de la Agenda no la manda).
  if (x.horaInicio !== undefined || x.horaFin !== undefined) {
    campos.horaInicio = normalizarHora(x.horaInicio);
    campos.horaFin = campos.horaInicio ? normalizarHora(x.horaFin) : '';
    if (campos.horaFin && campos.horaFin <= campos.horaInicio) campos.horaFin = '';
  }
  const subsIn = Array.isArray(x.subtareas) ? x.subtareas.filter(function (s) { return s && typeof s === 'object'; }) : null;

  // Subtareas: se crean las que no existen y, en una tarea que no se repite, se aplican las marcas.
  // Nunca se borran ni se renombran desde la Agenda.
  function planSubtareas(padreId) {
    const crear = [], marcar = [];
    if (!subsIn) return { crear: crear, marcar: marcar };
    const existentes = db.Tareas.filter(function (h) { return h.padreId === padreId; });
    subsIn.forEach(function (s, idx) {
      const sid = s.id === undefined || s.id === null ? '' : String(s.id);
      if (!sid) return;
      const fila = existentes.find(function (h) { return idMensajeSub(h) === sid; });
      if (!fila) crear.push({ sid: sid, texto: String(s.texto || ''), hecha: !!s.hecha, orden: idx + 1 });
      else if (!fila.eliminado && !rec && !!fila.hecho !== !!s.hecha) marcar.push({ fila: fila, hecha: !!s.hecha });
    });
    return { crear: crear.filter(function (c) { return c.texto; }), marcar: marcar };
  }
  function aplicarSubtareas(padreId, plan) {
    plan.crear.forEach(function (c) {
      const id = buscar('Tareas', c.sid) ? padreId + '~' + c.sid : c.sid;
      guardarRegistro('Tareas', { id: id, descripcion: c.texto, categoriaId: '', fecha: '', hecho: rec ? 0 : (c.hecha ? 1 : 0), orden: c.orden, padreId: padreId, eliminado: 0, cuadrante: '' }, { updatedAt: e.actualizadoEn, sinSalida: true });
    });
    plan.marcar.forEach(function (m) {
      guardarRegistro('Tareas', Object.assign({}, m.fila, { hecho: m.hecha ? 1 : 0 }), { updatedAt: e.actualizadoEn, sinSalida: true });
    });
  }

  let guardada;
  if (r) {
    if (!(e.actualizadoEn > ultimaModificacion(r))) return false;
    // Una categoría que ya no existe se deja como estaba (se muestra "Sin categoría").
    if (!campos.categoriaId && r.categoriaId && !buscarCategoria(r.categoriaId)) campos.categoriaId = r.categoriaId;
    const igual = Object.keys(campos).every(function (k) { return String(r[k] === undefined ? '' : r[k]) === String(campos[k] === undefined ? '' : campos[k]); });
    const plan = planSubtareas(r.id);
    if (igual && !plan.crear.length && !plan.marcar.length) return false;
    guardada = guardarRegistro('Tareas', Object.assign({}, r, campos), { updatedAt: e.actualizadoEn, sinSalida: true });
    aplicarSubtareas(r.id, plan);
    salida.firmas[r.id] = recortarFirma(guardada, 'activa', '', guardada.fecha);
    delete salida.cola[r.id];
    return true;
  }
  const orden = planPrincipales().reduce(function (m, t) { return Math.max(m, t.orden); }, 0) + 1;
  guardada = guardarRegistro('Tareas', Object.assign({ id: e.id, categoriaId: '', cuadrante: '', orden: orden, padreId: '' }, campos), { updatedAt: e.actualizadoEn, sinSalida: true });
  aplicarSubtareas(e.id, planSubtareas(e.id));
  salida.firmas[e.id] = recortarFirma(guardada, 'activa', '', guardada.fecha);
  delete salida.cola[e.id];
  return true;
}

async function recibirCambios() {
  if (recibiendo || !destinoListo() || !navigator.onLine) return;
  recibiendo = true;
  renderizarSalida();
  try {
    const datos = await llamarDestino(ACCION_ENTRADA, { desde: salida.hasta || '' });
    let cambios = 0;
    (Array.isArray(datos.elementos) ? datos.elementos : []).forEach(function (e) {
      try { if (aplicarElementoRecibido(e)) cambios++; } catch (err) { /* un elemento defectuoso no frena a los demás */ }
    });
    if (Array.isArray(datos.etiquetas)) { meta.etiquetas = limpiarEtiquetas(datos.etiquetas); guardarMeta(); }
    if (datos.hasta) salida.hasta = String(datos.hasta);
    salida.ultimaRecepcion = ahoraISO();
    salida.ultimoError = '';
    guardarSalida();
    if (cambios) mostrarAvisoFlotante(cambios === 1 ? 'Se actualizó 1 tarea desde la Agenda.' : 'Se actualizaron ' + cambios + ' tareas desde la Agenda.');
  } catch (e) {
    salida.ultimoError = mensajeDeError(e); // no se guarda "hasta": se vuelve a pedir desde el mismo punto
    guardarSalida();
  } finally {
    recibiendo = false;
    renderizar();
  }
}

// Vuelve a poner en cola todas las tareas con fecha (útil al conectar la otra app por primera vez).
function reenviarTodasLasFechas() {
  let n = 0;
  planPrincipales().forEach(function (r) {
    if (fechaValida(r.fecha)) { salida.cola[r.id] = instantanea(r, 'activa', '', r.fecha); n++; }
  });
  guardarSalida();
  renderizarSalida();
  mostrarAvisoFlotante(n ? 'Se pusieron en cola ' + n + ' tarea(s) con fecha.' : 'No hay tareas con fecha para enviar.');
  programarSalida(300);
}

function renderizarSalida() {
  const t = document.getElementById('estadoSalidaTexto');
  if (!t) return;
  const n = Object.keys(salida.cola).length;
  let estado;
  if (!destinoListo()) estado = 'Desconectada';
  else if (enviandoSalida || recibiendo) estado = 'Sincronizando...';
  else if (salida.ultimoError) estado = 'Con problemas';
  else estado = n ? 'Conectada, con envíos pendientes' : 'Conectada, todo al día';
  t.textContent = estado;
  const d = document.getElementById('detalleSalida');
  let txt = n + ' fecha(s) por enviar. ';
  if (!destinoListo()) txt += 'Los cambios se guardan y se enviarán cuando conectes la otra app. ';
  if (salida.ultimoOk) txt += 'Último envío: ' + new Date(salida.ultimoOk).toLocaleString('es-CL') + '. ';
  if (salida.ultimaRecepcion) txt += 'Última revisión de la Agenda: ' + new Date(salida.ultimaRecepcion).toLocaleString('es-CL') + '. ';
  if (salida.ultimoError) txt += salida.ultimoError;
  d.textContent = txt.trim();
  d.classList.toggle('texto-error', !!salida.ultimoError);
  renderizarCategorias();
}

function iniciarSalida() {
  const url = document.getElementById('campoDestinoUrl');
  const clave = document.getElementById('campoDestinoClave');
  const activo = document.getElementById('destinoActivo');
  const aviso = document.getElementById('avisoDestino');
  const d = meta.destino || { url: '', clave: '', activo: false };
  url.value = d.url; clave.value = d.clave; activo.checked = !!d.activo;

  document.getElementById('formDestino').addEventListener('submit', function (e) {
    e.preventDefault();
    const u = url.value.trim(), c = clave.value.trim();
    const faltas = [];
    url.classList.remove('campo-error'); clave.classList.remove('campo-error');
    if (activo.checked && !u) { faltas.push('Falta la dirección del script de la otra app.'); url.classList.add('campo-error'); }
    else if (u && !urlValida(u)) { faltas.push('La dirección debe empezar con https://script.google.com/ y terminar en /exec.'); url.classList.add('campo-error'); }
    else if (u && u === meta.url) { faltas.push('Esa es la dirección del script de Tareas. Debe ser la de la otra app.'); url.classList.add('campo-error'); }
    if (activo.checked && !c) { faltas.push('Falta la clave de la otra app.'); clave.classList.add('campo-error'); }
    else if (/\s/.test(c)) { faltas.push('La clave no debe tener espacios.'); clave.classList.add('campo-error'); }
    if (faltas.length) {
      aviso.textContent = '';
      faltas.forEach(function (f) { const p = document.createElement('div'); p.textContent = f; aviso.appendChild(p); });
      aviso.style.display = 'block';
      return;
    }
    aviso.style.display = 'none';
    meta.destino = { url: u, clave: c, activo: activo.checked };
    guardarMeta();
    salida.ultimoError = '';
    guardarSalida();
    renderizarSalida();
    mostrarAvisoFlotante(activo.checked ? 'Guardado. Enviando pendientes...' : 'Guardado. El envío está desactivado.');
    programarSalida(300);
  });
  document.getElementById('mostrarClaveDestino').addEventListener('change', function (e) { clave.type = e.target.checked ? 'text' : 'password'; });
  document.getElementById('botonEnviarAhora').addEventListener('click', function () {
    if (!destinoListo()) { mostrarAvisoFlotante('Primero guarda la dirección y la clave, y marca "Enviar fechas".'); return; }
    salida.ultimoError = '';
    programarSalida(0);
  });
  document.getElementById('botonReenviarTodo').addEventListener('click', reenviarTodasLasFechas);
  renderizarSalida();
  if (destinoListo()) programarSalida(3000);
}

// ============================================================
// Resumen de Inicio y alertas (campana)
// ============================================================
// Reúne las tareas planificadas pendientes con fecha en tres grupos.
function gruposResumen() {
  const hoy = hoyISO(), limite = sumarDias(hoy, 7);
  const g = { atrasadas: [], hoy: [], proximas: [] };
  planPrincipales().forEach(function (r) {
    const f = fechaEfectiva(r);
    if (r.hecho || !f) return;
    if (f < hoy) g.atrasadas.push(r);
    else if (f === hoy) g.hoy.push(r);
    else if (f <= limite) g.proximas.push(r);
  });
  [g.atrasadas, g.hoy, g.proximas].forEach(function (l) { l.sort(porFecha); });
  return g;
}

function filaResumen(r) {
  const q = cuadranteValido(r.cuadrante);
  const fila = crearEl('div', 'fila fila-resumen');
  fila.dataset.hoja = 'Tareas'; fila.dataset.id = r.id;
  const c = crearEl('button', 'casilla');
  c.type = 'button';
  c.setAttribute('role', 'checkbox'); c.setAttribute('aria-checked', 'false'); c.setAttribute('aria-label', 'Marcar como hecha');
  c.addEventListener('click', function () { completarPlanificada(r.id); });
  fila.appendChild(c);
  const cuerpo = crearEl('button', 'cuerpo-resumen');
  cuerpo.type = 'button';
  cuerpo.setAttribute('aria-label', 'Ver ' + r.descripcion);
  cuerpo.appendChild(crearEl('span', 'texto-tarea', r.descripcion));
  const meta1 = crearEl('span', 'meta-resumen');
  const subs = subtareasPlan(r.id);
  if (q) { const p = crearEl('span', 'chip chip-q q-' + q); p.appendChild(crearEl('span', 'punto-mini')); p.appendChild(document.createTextNode(datosCuadrante(q).nombre)); meta1.appendChild(p); }
  const nomCat = nombreCategoria(r.categoriaId);
  if (nomCat) { const cc = crearEl('span', 'chip chip-cat con-color', nomCat); pintarCategoria(cc, r.categoriaId); meta1.appendChild(cc); }
  if (subs.length) meta1.appendChild(crearEl('span', 'chip vacio', subs.filter(function (s) { return subHecha(s, r); }).length + '/' + subs.length + ' subtareas'));
  if (meta1.childNodes.length) cuerpo.appendChild(meta1);
  cuerpo.addEventListener('click', function () { abrirDetalleTarea(r.id); });
  fila.appendChild(cuerpo);
  const fe = fechaEfectiva(r);
  fila.appendChild(crearEl('span', 'fecha-resumen' + (fe < hoyISO() ? ' atrasada' : ''), (parseRec(r) ? '↻ ' : '') + textoFecha(fe) + (textoHora(r) ? ' ' + textoHora(r) : '')));
  return fila;
}

// Ventana para ver una tarea completa (con sus subtareas) y, desde ahí, modificarla.
function abrirDetalleTarea(id) {
  const r = buscar('Tareas', id);
  if (!r || r.eliminado) return;
  const caja = crearHoja(r.descripcion);
  const chips = crearEl('div', 'chips');
  const nomCat = nombreCategoria(r.categoriaId);
  const cCat = crearEl('span', 'chip chip-cat' + (nomCat ? ' con-color' : ' vacio'), nomCat || 'Sin categoría');
  if (nomCat) pintarCategoria(cCat, r.categoriaId);
  chips.appendChild(cCat);
  const q = cuadranteValido(r.cuadrante);
  const cQ = crearEl('span', 'chip chip-q' + (q ? ' q-' + q : ' vacio'));
  if (q) cQ.appendChild(crearEl('span', 'punto-mini'));
  cQ.appendChild(document.createTextNode(q ? datosCuadrante(q).nombre : 'Sin cuadrante'));
  chips.appendChild(cQ);
  const f = fechaEfectiva(r), hoy = hoyISO();
  const hecha = terminada(r);
  chips.appendChild(crearEl('span', 'chip chip-fecha' + (!f ? ' vacio' : (!hecha && f < hoy ? ' atrasada' : (f === hoy ? ' hoy' : ''))),
    (parseRec(r) && f ? '↻ ' : '') + (f && !hecha && f < hoy ? 'Atrasada · ' + textoFecha(f) : textoFecha(f)) + (f && textoHora(r) ? ', ' + textoHora(r) : '')));
  caja.appendChild(chips);
  if (parseRec(r)) caja.appendChild(crearEl('p', 'texto-suave', textoRepeticion(r) + (hastaDe(r) ? ', hasta el ' + textoFecha(hastaDe(r)).toLowerCase() : '') + '.'));
  const subs = subtareasPlan(r.id);
  if (subs.length) {
    caja.appendChild(crearEl('div', 'subtitulo-alerta', 'Subtareas'));
    const lista = crearEl('div', 'subtareas');
    subs.forEach(function (s) {
      const fila = crearEl('div', 'fila' + (subHecha(s, r) ? ' hecha' : ''));
      const c = casillaPlan(s);
      c.addEventListener('click', function () { setTimeout(function () { abrirDetalleTarea(id); }, 0); });
      fila.appendChild(c);
      fila.appendChild(crearEl('span', 'texto-tarea', s.descripcion));
      lista.appendChild(fila);
    });
    caja.appendChild(lista);
  }
  const acc = crearEl('div', 'hoja-acciones');
  acc.appendChild(botonHoja('Modificar', 'boton-principal', function () { cerrarHoja(); abrirFormularioPlan(buscar('Tareas', id)); }));
  if (!hecha) acc.appendChild(botonHoja('Marcar hecha', '', function () { cerrarHoja(); completarPlanificada(id); }));
  acc.appendChild(botonHoja('Cerrar', '', cerrarHoja));
  caja.appendChild(acc);
}

function bloqueResumen(titulo, lista, clase, vacio) {
  const t = crearEl('div', 'tarjeta bloque-resumen ' + clase);
  const h = crearEl('h2', '', titulo);
  h.appendChild(crearEl('span', 'contador-resumen', String(lista.length)));
  t.appendChild(h);
  if (!lista.length) t.appendChild(crearEl('p', 'texto-suave', vacio));
  lista.forEach(function (r) { t.appendChild(filaResumen(r)); });
  return t;
}

// Filas de Rápidas y Fijas dentro del Resumen (se marcan desde aquí).
function filaResumenSimple(texto, metaChips, hecha, alMarcar, alAbrir, hoja, id) {
  const fila = crearEl('div', 'fila fila-resumen');
  if (hoja) { fila.dataset.hoja = hoja; fila.dataset.id = id; }
  const c = crearEl('button', 'casilla');
  c.type = 'button';
  c.setAttribute('role', 'checkbox'); c.setAttribute('aria-checked', 'false'); c.setAttribute('aria-label', 'Marcar como hecha');
  c.addEventListener('click', function () { alMarcar(); renderizarResumen(); });
  fila.appendChild(c);
  const cuerpo = crearEl('button', 'cuerpo-resumen');
  cuerpo.type = 'button';
  cuerpo.appendChild(crearEl('span', 'texto-tarea', texto));
  if (metaChips.length) {
    const m = crearEl('span', 'meta-resumen');
    metaChips.forEach(function (x) { m.appendChild(x); });
    cuerpo.appendChild(m);
  }
  cuerpo.addEventListener('click', alAbrir);
  fila.appendChild(cuerpo);
  return fila;
}

function bloqueResumenFilas(titulo, filas, clase, vacio) {
  const t = crearEl('div', 'tarjeta bloque-resumen ' + clase);
  const h = crearEl('h2', '', titulo);
  h.appendChild(crearEl('span', 'contador-resumen', String(filas.length)));
  t.appendChild(h);
  if (!filas.length) t.appendChild(crearEl('p', 'texto-suave', vacio));
  filas.forEach(function (f) { t.appendChild(f); });
  return t;
}

function renderizarResumen() {
  const g = gruposResumen();
  const aviso = g.atrasadas.length + g.hoy.length;
  const ins = document.getElementById('insigniaCampana');
  if (ins) { ins.textContent = aviso > 99 ? '99+' : String(aviso); ins.style.display = aviso ? 'flex' : 'none'; }
  const cont = document.getElementById('resumenContenido');
  if (!cont) return;
  cont.textContent = '';
  const hoy = hoyISO();
  const sinFecha = planPrincipales().filter(function (r) { return !r.hecho && !fechaValida(fechaEfectiva(r) || r.fecha); });
  const rapidas = principalesRapidas().filter(function (r) { return !r.hecho; }).sort(porOrden);
  const fijas = fijasVivas().filter(function (f) { return estadoFija(f, hoy).estado === 'pendiente'; });

  const fe = document.getElementById('fechaResumen');
  if (fe) {
    const p = hoy.split('-').map(Number);
    const d = new Date(p[0], p[1] - 1, p[2]);
    const dias = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const meses = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
    fe.textContent = dias[d.getDay()] + ' ' + p[2] + ' de ' + meses[p[1] - 1];
  }
  const sub = document.getElementById('subtituloResumen');
  if (sub) {
    const partes = [];
    if (g.atrasadas.length) partes.push(g.atrasadas.length + (g.atrasadas.length === 1 ? ' atrasada' : ' atrasadas'));
    partes.push(g.hoy.length + ' para hoy');
    partes.push(rapidas.length + (rapidas.length === 1 ? ' rápida' : ' rápidas'));
    partes.push(fijas.length + (fijas.length === 1 ? ' fija' : ' fijas'));
    sub.textContent = partes.join(' · ');
  }

  cont.appendChild(bloqueResumen('Atrasadas', g.atrasadas, 'resumen-atrasadas', 'Nada atrasado.'));
  cont.appendChild(bloqueResumen('Hoy', g.hoy, 'resumen-hoy', 'Nada para hoy.'));
  cont.appendChild(bloqueResumen('Próximos 7 días', g.proximas, 'resumen-proximas', 'Nada en los próximos 7 días.'));

  const filasFijas = fijas.map(function (f) {
    const e = estadoFija(f, hoy);
    const chips = [crearEl('span', 'chip vacio', textoFrecuencia(f))];
    chips.push(crearEl('span', 'chip chip-fecha' + (e.occ === hoy ? ' hoy' : ' atrasada'), e.occ === hoy ? 'Toca hoy' : 'Pendiente desde ' + textoFecha(e.occ).toLowerCase()));
    const subs = subtareasFija(f.id);
    if (subs.length) chips.push(crearEl('span', 'chip vacio', subs.filter(function (s) { return subtareaFijaHecha(s, f, hoy); }).length + '/' + subs.length + ' subtareas'));
    return filaResumenSimple(f.texto, chips, false, function () { alternarFija(f.id); }, function () { irA('Rapidas'); mostrarVistaRapidas('Fijas'); }, 'Fijas', f.id);
  });
  cont.appendChild(bloqueResumenFilas('Fijas pendientes', filasFijas, 'resumen-fijas', 'Todas las fijas al día.'));

  const filasRapidas = rapidas.map(function (r) {
    const chips = [];
    const q = cuadranteValido(r.cuadrante);
    if (q) { const p = crearEl('span', 'chip chip-q q-' + q); p.appendChild(crearEl('span', 'punto-mini')); p.appendChild(document.createTextNode(datosCuadrante(q).nombre)); chips.push(p); }
    const subs = subtareasRapidas(r.id);
    if (subs.length) chips.push(crearEl('span', 'chip vacio', subs.filter(function (s) { return s.hecho; }).length + '/' + subs.length + ' subtareas'));
    return filaResumenSimple(r.texto, chips, false, function () { alternarHecho(r.id); }, function () { irA('Rapidas'); mostrarVistaRapidas('Rapidas'); }, 'Rapidas', r.id);
  });
  cont.appendChild(bloqueResumenFilas('Rápidas pendientes', filasRapidas, 'resumen-rapidas', 'No hay rápidas pendientes.'));

  if (sinFecha.length) cont.appendChild(bloqueResumen('Planificadas sin fecha', sinFecha, 'resumen-sinfecha', ''));
}

// Campana: lista lo atrasado y lo de hoy.
function abrirAlertas() {
  const g = gruposResumen();
  const total = g.atrasadas.length + g.hoy.length;
  const caja = crearHoja('Alertas', total ? total + ' tarea(s) requieren atención' : 'Todo al día');
  [['Atrasadas', g.atrasadas], ['Hoy', g.hoy]].forEach(function (par) {
    if (!par[1].length) return;
    caja.appendChild(crearEl('div', 'subtitulo-alerta', par[0]));
    par[1].forEach(function (r) {
      const b = crearEl('button', 'opcion-q');
      b.type = 'button';
      const s = crearEl('span');
      s.appendChild(crearEl('b', '', r.descripcion));
      s.appendChild(crearEl('small', '', textoFecha(fechaEfectiva(r))));
      b.appendChild(s);
      b.addEventListener('click', function () { cerrarHoja(); irA('Inicio'); mostrarVistaInicio('Resumen'); });
      caja.appendChild(b);
    });
  });
  const acc = crearEl('div', 'hoja-acciones');
  if (total) acc.appendChild(botonHoja('Ver resumen', '', function () { cerrarHoja(); irA('Inicio'); mostrarVistaInicio('Resumen'); }));
  acc.appendChild(botonHoja('Cerrar', '', cerrarHoja));
  caja.appendChild(acc);
}

// ============================================================
// Tareas fijas (repetitivas), dentro del módulo Rápidas
//
// No se guarda "hecha" sino la fecha del último cumplimiento (ultimoHecho).
// Se calcula cuál es la ocurrencia vigente (la última fecha que le tocó,
// hasta hoy). Si ultimoHecho es igual o posterior, está hecha; si no, está
// pendiente. Así se desmarca sola al empezar el siguiente período, sin
// depender de que la app esté abierta ni de que dos aparatos se pisen.
// ============================================================
let vistaRapidas = 'Rapidas';
let renderFijasPendiente = false;
const DIAS_CORTOS = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

function fijasVivas() { return db.Fijas.filter(function (f) { return !f.eliminado && !f.padreId; }).sort(porOrden); }
function subtareasFija(id) { return db.Fijas.filter(function (f) { return !f.eliminado && f.padreId === id; }).sort(porOrden); }
function diasDeFija(f) {
  return String(f.dias || '').split(',').map(function (x) { return parseInt(x, 10); }).filter(function (n) { return n > 0; });
}
function fechaDeISO(iso) { const p = iso.split('-').map(Number); return new Date(p[0], p[1] - 1, p[2], 12); }
function diaSemanaISO(iso) { const d = fechaDeISO(iso).getDay(); return d === 0 ? 7 : d; } // 1 lunes ... 7 domingo
function ultimoDiaMes(anio, mes) { return new Date(anio, mes, 0).getDate(); } // mes 1 a 12

// Última fecha (hasta "hoy" inclusive) en que le tocaba a la tarea; '' si aún no hay ninguna.
function ocurrenciaVigente(f, hoy) {
  if (f.frecuencia === 'semanal') {
    const dias = diasDeFija(f);
    if (!dias.length) return '';
    for (let i = 0; i < 7; i++) { const d = sumarDias(hoy, -i); if (dias.indexOf(diaSemanaISO(d)) >= 0) return d; }
    return '';
  }
  if (f.frecuencia === 'mensual') {
    const dia = diasDeFija(f)[0] || 1;
    const p = hoy.split('-').map(Number);
    let anio = p[0], mes = p[1];
    for (let k = 0; k < 2; k++) {
      const d = Math.min(dia, ultimoDiaMes(anio, mes));
      const iso = anio + '-' + pad2(mes) + '-' + pad2(d);
      if (iso <= hoy) return iso;
      mes--; if (mes === 0) { mes = 12; anio--; }
    }
    return '';
  }
  return hoy; // diaria
}

// Próxima fecha (desde mañana) en que le toca; sirve para decirlo en pantalla.
function proximaOcurrencia(f, hoy) {
  for (let i = 1; i <= 62; i++) {
    const d = sumarDias(hoy, i);
    if (ocurrenciaVigente(f, d) === d) return d;
  }
  return '';
}

// Estado de hoy: 'hecha' | 'pendiente' (le toca o quedó sin hacer) | 'espera' (aún no le toca).
function estadoFija(f, hoy) {
  const occ = ocurrenciaVigente(f, hoy);
  if (!occ || occ < (f.desde || '')) {
    // Aún no le toca: si ya se marcó desde que se creó, se muestra como hecha hasta su primera vez.
    if (f.ultimoHecho && f.ultimoHecho >= (f.desde || '')) return { estado: 'hecha', occ: '' };
    return { estado: 'espera', occ: '' };
  }
  if (f.ultimoHecho && f.ultimoHecho >= occ) return { estado: 'hecha', occ: occ };
  return { estado: 'pendiente', occ: occ };
}

function textoFrecuencia(f) {
  if (f.frecuencia === 'semanal') return diasDeFija(f).map(function (n) { return DIAS_CORTOS[n - 1]; }).join(', ');
  if (f.frecuencia === 'mensual') return 'Día ' + (diasDeFija(f)[0] || 1) + ' de cada mes';
  return 'Todos los días';
}

// Las subtareas repiten junto con su tarea: están hechas si se marcaron desde el inicio del período vigente.
function subtareaFijaHecha(s, padre, hoy) {
  const e = estadoFija(padre, hoy);
  const ref = e.occ || padre.desde || '';
  return !!(s.ultimoHecho && s.ultimoHecho >= ref);
}

function agregarSubtareaFija(texto, padreId) {
  texto = String(texto || '').trim();
  if (!texto) return false;
  fijarPlegada(padreId, false);
  const orden = subtareasFija(padreId).reduce(function (m, r) { return Math.max(m, r.orden); }, 0) + 1;
  guardarRegistro('Fijas', { id: nuevoId('fij'), texto: texto, frecuencia: '', dias: '', desde: '', ultimoHecho: '', orden: orden, eliminado: 0, padreId: padreId });
  return true;
}

function alternarSubtareaFija(id) {
  const s = buscar('Fijas', id);
  const padre = s && buscar('Fijas', s.padreId);
  if (!s || !padre) return;
  const hecha = subtareaFijaHecha(s, padre, hoyISO());
  guardarRegistro('Fijas', Object.assign({}, s, { ultimoHecho: hecha ? '' : hoyISO() }));
  renderizarFijas(true);
}

function agregarFija(d) {
  const orden = fijasVivas().reduce(function (m, r) { return Math.max(m, r.orden); }, 0) + 1;
  return guardarRegistro('Fijas', {
    id: nuevoId('fij'), texto: d.texto, frecuencia: d.frecuencia, dias: d.dias, desde: hoyISO(),
    ultimoHecho: '', orden: orden, eliminado: 0, padreId: ''
  });
}

function alternarFija(id) {
  const f = buscar('Fijas', id);
  if (!f) return;
  const e = estadoFija(f, hoyISO());
  if (e.estado === 'hecha') guardarRegistro('Fijas', Object.assign({}, f, { ultimoHecho: '' }));
  else guardarRegistro('Fijas', Object.assign({}, f, { ultimoHecho: hoyISO() }));
  renderizarFijas(true);
}

function pedirBorrarFija(id) {
  const f = buscar('Fijas', id);
  if (!f) return;
  const subs = f.padreId ? [] : subtareasFija(id);
  confirmarBorrado(f.padreId ? '¿Borrar esta subtarea?' : '¿Borrar esta tarea fija?',
    f.padreId ? '"' + f.texto + '"' : '"' + f.texto + '" dejará de repetirse' + (subs.length ? ', con sus ' + subs.length + ' subtarea(s).' : '.'),
    'Borrar', function () {
      const afectadas = [f].concat(subs);
      const copias = afectadas.map(function (x) { return Object.assign({}, x); });
      afectadas.forEach(function (x) { borrarRegistro('Fijas', x.id); });
      renderizarFijas(true);
      mostrarAvisoFlotante(f.padreId ? 'Subtarea borrada' : 'Tarea fija borrada', 'Deshacer', function () { restaurarRegistros('Fijas', copias); });
    });
}

function abrirFormularioFija(f) {
  const caja = crearHoja(f ? 'Editar tarea fija' : 'Nueva tarea fija');
  const form = crearEl('form');
  form.noValidate = true;
  const campo = crearEl('input'); campo.type = 'text'; campo.placeholder = 'Qué se repite'; campo.setAttribute('enterkeyhint', 'done');
  const sel = crearEl('select');
  [['diaria', 'Todos los días'], ['semanal', 'Semanal (elegir días)'], ['mensual', 'Mensual (día del mes)']].forEach(function (o) {
    const op = crearEl('option', '', o[1]); op.value = o[0]; sel.appendChild(op);
  });
  // Días de la semana
  const bloqueSem = crearEl('div', 'dias-semana');
  const marcados = {};
  DIAS_CORTOS.forEach(function (n, i) {
    const b = crearEl('button', 'dia-boton', n[0] === 'M' && n === 'Mié' ? 'X' : n[0]);
    b.type = 'button';
    b.setAttribute('aria-label', n);
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('click', function () {
      marcados[i + 1] = !marcados[i + 1];
      b.classList.toggle('marcado', !!marcados[i + 1]);
      b.setAttribute('aria-pressed', marcados[i + 1] ? 'true' : 'false');
      aviso.style.display = 'none';
    });
    bloqueSem.appendChild(b);
  });
  // Día del mes
  const dia = crearEl('select');
  for (let i = 1; i <= 31; i++) { const op = crearEl('option', '', String(i)); op.value = String(i); dia.appendChild(op); }
  const bloqueMes = crearEl('div');
  bloqueMes.appendChild(crearEl('label', '', 'Día del mes'));
  bloqueMes.appendChild(dia);
  bloqueMes.appendChild(crearEl('p', 'ayuda', 'Si el mes no tiene ese día (por ejemplo 31 en febrero), toca el último día del mes.'));
  const bloqueSemTodo = crearEl('div');
  bloqueSemTodo.appendChild(crearEl('label', '', 'Días'));
  bloqueSemTodo.appendChild(bloqueSem);

  if (f) {
    campo.value = f.texto; sel.value = f.frecuencia || 'diaria';
    if (f.frecuencia === 'semanal') diasDeFija(f).forEach(function (n) { marcados[n] = true; });
    if (f.frecuencia === 'mensual') dia.value = String(diasDeFija(f)[0] || 1);
    DIAS_CORTOS.forEach(function (n, i) { if (marcados[i + 1]) { bloqueSem.children[i].classList.add('marcado'); bloqueSem.children[i].setAttribute('aria-pressed', 'true'); } });
  }
  function actualizarBloques() {
    bloqueSemTodo.style.display = sel.value === 'semanal' ? 'block' : 'none';
    bloqueMes.style.display = sel.value === 'mensual' ? 'block' : 'none';
  }
  sel.addEventListener('change', actualizarBloques);
  actualizarBloques();

  const aviso = crearEl('div', 'aviso-formulario'); aviso.style.display = 'none';
  const guardar = crearEl('button', 'boton-principal', f ? 'Guardar cambios' : 'Guardar tarea fija'); guardar.type = 'submit';
  form.appendChild(crearEl('label', '', 'Tarea')); form.appendChild(campo);
  form.appendChild(crearEl('label', '', 'Se repite')); form.appendChild(sel);
  form.appendChild(bloqueSemTodo); form.appendChild(bloqueMes);
  form.appendChild(aviso); form.appendChild(guardar);
  campo.addEventListener('input', function () { aviso.style.display = 'none'; campo.classList.remove('campo-error'); });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const t = campo.value.trim();
    let error = '';
    let dias = '';
    if (!t) { error = 'Falta el texto de la tarea.'; campo.classList.add('campo-error'); }
    if (sel.value === 'semanal') {
      const lista = Object.keys(marcados).filter(function (k) { return marcados[k]; }).map(Number).sort();
      if (!lista.length && !error) error = 'Elige al menos un día de la semana.';
      dias = lista.join(',');
    } else if (sel.value === 'mensual') dias = dia.value;
    if (error) { aviso.textContent = error; aviso.style.display = 'block'; if (!t) campo.focus(); return; }
    if (f) {
      const previo = buscar('Fijas', f.id);
      const cambioPauta = previo.frecuencia !== sel.value || previo.dias !== dias;
      // Si cambia la pauta, vuelve a contar desde hoy para no marcarla como atrasada de golpe.
      guardarRegistro('Fijas', Object.assign({}, previo, { texto: t, frecuencia: sel.value, dias: dias }, cambioPauta ? { desde: hoyISO(), ultimoHecho: '' } : {}));
      if (cambioPauta) subtareasFija(f.id).forEach(function (s) { guardarRegistro('Fijas', Object.assign({}, s, { ultimoHecho: '' })); });
    } else agregarFija({ texto: t, frecuencia: sel.value, dias: dias });
    cerrarHoja();
    renderizarFijas(true);
  });
  caja.appendChild(form);
  caja.appendChild(crearEl('div', 'hoja-acciones')).appendChild(botonHoja('Cancelar', '', cerrarHoja));
  setTimeout(function () { campo.focus(); }, 50);
}

let subtareaFijaDe = null;

function renderizarFijas(forzar) {
  const cont = document.getElementById('listaFijas');
  if (!cont) return;
  if (!forzar && hayEntradaActivaEn('listaFijas')) { renderFijasPendiente = true; return; }
  renderFijasPendiente = false;
  cont.textContent = '';
  const hoy = hoyISO();
  const lista = fijasVivas().map(function (f) { return { f: f, e: estadoFija(f, hoy) }; });
  const peso = { pendiente: 0, espera: 1, hecha: 2 };
  lista.sort(function (x, y) { return peso[x.e.estado] - peso[y.e.estado] || porOrden(x.f, y.f); });
  if (!lista.length) {
    cont.appendChild(crearEl('p', 'texto-suave vacio', 'Aún no hay tareas fijas. Aprieta "Nueva" para crear una que se repita.'));
    return;
  }
  lista.forEach(function (x) {
    const f = x.f, hecha = x.e.estado === 'hecha';
    const subs = subtareasFija(f.id);
    const bloque = crearEl('div', 'bloque-tarea');
    const fila = crearEl('div', 'fila fila-fija' + (hecha ? ' hecha' : ''));
    fila.dataset.hoja = 'Fijas'; fila.dataset.id = f.id;
    const c = crearEl('button', 'casilla' + (hecha ? ' marcada' : ''));
    c.type = 'button';
    c.setAttribute('role', 'checkbox'); c.setAttribute('aria-checked', hecha ? 'true' : 'false');
    c.setAttribute('aria-label', hecha ? 'Marcar como pendiente' : 'Marcar como hecha');
    if (hecha) c.textContent = '✓';
    c.addEventListener('click', function () { alternarFija(f.id); });
    fila.appendChild(c);
    const cuerpo = crearEl('div', 'cuerpo-fija');
    cuerpo.appendChild(crearEl('span', 'texto-tarea', f.texto));
    const chips = crearEl('div', 'meta-resumen');
    chips.appendChild(crearEl('span', 'chip vacio', textoFrecuencia(f)));
    let estado;
    if (x.e.estado === 'pendiente') estado = x.e.occ === hoy ? 'Toca hoy' : 'Pendiente desde ' + textoFecha(x.e.occ).toLowerCase();
    else if (x.e.estado === 'hecha') estado = 'Hecha · próxima ' + (f.frecuencia === 'diaria' ? 'mañana' : textoFecha(proximaOcurrencia(f, hoy)).toLowerCase());
    else estado = 'Próxima ' + textoFecha(proximaOcurrencia(f, hoy)).toLowerCase();
    chips.appendChild(crearEl('span', 'chip chip-fecha' + (x.e.estado === 'pendiente' ? (x.e.occ === hoy ? ' hoy' : ' atrasada') : ' vacio'), estado));
    if (subs.length) {
      const hechas = subs.filter(function (s) { return subtareaFijaHecha(s, f, hoy); }).length;
      chips.appendChild(crearEl('span', 'chip vacio', hechas + '/' + subs.length + ' subtareas'));
    }
    cuerpo.appendChild(chips);
    fila.appendChild(cuerpo);
    const acc = crearEl('div', 'acciones');
    if (subs.length) acc.appendChild(botonPlegar(f.id, subs.length, function () { renderizarFijas(true); }));
    acc.appendChild(botonIcono('', 'Agregar subtarea', '+', function () {
      fijarPlegada(f.id, false);
      subtareaFijaDe = subtareaFijaDe === f.id ? null : f.id;
      renderizarFijas(true);
    }));
    acc.appendChild(botonIcono('', 'Editar', '✎', function () { abrirFormularioFija(f); }));
    acc.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { pedirBorrarFija(f.id); }));
    fila.appendChild(acc);
    bloque.appendChild(fila);
    if ((subs.length && !estaPlegada(f.id)) || subtareaFijaDe === f.id) {
      const sc = crearEl('div', 'subtareas');
      subs.forEach(function (s) { sc.appendChild(filaSubtareaFija(s, f, hoy)); });
      if (subtareaFijaDe === f.id) sc.appendChild(formularioSubtareaFija(f.id));
      bloque.appendChild(sc);
    }
    cont.appendChild(bloque);
  });
}

function filaSubtareaFija(s, padre, hoy) {
  const hecha = subtareaFijaHecha(s, padre, hoy);
  const fila = crearEl('div', 'fila' + (hecha ? ' hecha' : ''));
  const c = crearEl('button', 'casilla' + (hecha ? ' marcada' : ''));
  c.type = 'button';
  c.setAttribute('role', 'checkbox'); c.setAttribute('aria-checked', hecha ? 'true' : 'false');
  c.setAttribute('aria-label', hecha ? 'Marcar como pendiente' : 'Marcar como hecha');
  if (hecha) c.textContent = '✓';
  c.addEventListener('click', function () { alternarSubtareaFija(s.id); });
  fila.appendChild(c);
  fila.appendChild(crearEl('span', 'texto-tarea', s.texto));
  const acc = crearEl('div', 'acciones');
  acc.appendChild(botonIcono('', 'Editar', '✎', function () {
    abrirFormularioTexto({ titulo: 'Editar subtarea', hoja: 'Fijas', id: s.id, campo: 'texto', conCuadrante: false });
  }));
  acc.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { pedirBorrarFija(s.id); }));
  fila.appendChild(acc);
  return fila;
}

function formularioSubtareaFija(padreId) {
  const f = crearEl('form', 'fila fila-nueva');
  f.noValidate = true;
  const campo = crearEl('input', 'campo-edicion');
  campo.type = 'text'; campo.placeholder = 'Nueva subtarea'; campo.setAttribute('enterkeyhint', 'done');
  const agregar = crearEl('button', 'boton-mini', 'Agregar'); agregar.type = 'submit';
  const cerrar = crearEl('button', 'boton-mini suave', 'Cerrar'); cerrar.type = 'button';
  cerrar.addEventListener('click', function () { subtareaFijaDe = null; renderizarFijas(true); });
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    if (agregarSubtareaFija(campo.value, padreId)) renderizarFijas(true);
    else { campo.classList.add('campo-error'); campo.placeholder = 'Escribe la subtarea'; }
  });
  campo.addEventListener('keydown', function (e) { if (e.key === 'Escape') { subtareaFijaDe = null; renderizarFijas(true); } });
  permitirPegarVarias(campo, function (t) { return agregarSubtareaFija(t, padreId); }, function () { renderizarFijas(true); });
  f.appendChild(campo); f.appendChild(agregar); f.appendChild(cerrar);
  setTimeout(function () { campo.focus(); }, 0);
  return f;
}

function mostrarVistaRapidas(vista) {
  vistaRapidas = vista;
  document.getElementById('vistaRapidasLista').style.display = vista === 'Rapidas' ? 'block' : 'none';
  document.getElementById('vistaFijas').style.display = vista === 'Fijas' ? 'block' : 'none';
  document.getElementById('pestanaRapidasLista').classList.toggle('activa', vista === 'Rapidas');
  document.getElementById('pestanaFijas').classList.toggle('activa', vista === 'Fijas');
  if (vista === 'Fijas') renderizarFijas(true);
}

function iniciarFijas() {
  document.getElementById('pestanaRapidasLista').addEventListener('click', function () { mostrarVistaRapidas('Rapidas'); });
  document.getElementById('pestanaFijas').addEventListener('click', function () { mostrarVistaRapidas('Fijas'); });
  document.getElementById('botonNuevaFija').addEventListener('click', function () { abrirFormularioFija(null); });
  document.addEventListener('focusout', function () {
    setTimeout(function () { if (renderFijasPendiente && !hayEntradaActivaEn('listaFijas')) renderizarFijas(true); }, 50);
  });
  renderizarFijas(true);
}

// ============================================================
// Service worker y actualización automática
// ============================================================
let recargaPendiente = false;
let recargando = false;

function hayDialogoAbierto() {
  return !!document.querySelector('dialog[open], .modal.abierto');
}

function recargarSiSePuede() {
  if (recargando) return;
  if (hayDialogoAbierto()) { recargaPendiente = true; return; }
  recargando = true;
  location.reload();
}

function preguntarVersion() {
  return new Promise(function (resolver) {
    const ctl = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!ctl) { resolver(null); return; }
    const canal = new MessageChannel();
    canal.port1.onmessage = function (e) { resolver(e.data && e.data.version); };
    ctl.postMessage({ tipo: 'version' }, [canal.port2]);
    setTimeout(function () { resolver(null); }, 1500);
  });
}

async function mostrarVersion() {
  const el = document.getElementById('versionInstalada');
  const v = await preguntarVersion();
  el.textContent = v ? v : 'sin service worker todavía (recarga la app)';
}

async function iniciarServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const teniaControlador = !!navigator.serviceWorker.controller;
  let reg;
  try {
    reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
  } catch (e) { return; }

  navigator.serviceWorker.addEventListener('controllerchange', function () {
    if (teniaControlador) recargarSiSePuede(); // versión nueva: recarga sola
    else mostrarVersion();
  });

  const revisarVersion = function () { reg.update().catch(function () { }); };
  revisarVersion();
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      revisarVersion();
      if (recargaPendiente && !hayDialogoAbierto()) recargarSiSePuede();
    }
  });
  setInterval(revisarVersion, 30 * 60 * 1000);
  mostrarVersion();
}

async function forzarActualizacion() {
  mostrarAvisoFlotante('Actualizando...');
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map(function (r) { return r.unregister(); }));
    }
    if (window.caches) {
      const nombres = await caches.keys();
      // Solo cachés de Tareas. Nunca las de Compras.
      await Promise.all(nombres.filter(function (n) { return n.indexOf('tareas-v') === 0; }).map(function (n) { return caches.delete(n); }));
    }
  } catch (e) { }
  location.reload();
}

// ============================================================
// Inicio
// ============================================================
function iniciar() {

  document.querySelectorAll('.nav-item[data-pantalla]').forEach(function (b) {
    b.addEventListener('click', function () { irA(b.getAttribute('data-pantalla')); });
  });
  document.getElementById('botonCampana').addEventListener('click', abrirAlertas);
  document.getElementById('puntoSync').addEventListener('click', function () {
    mostrarAvisoFlotante(mensajeSync);
  });
  document.getElementById('botonForzar').addEventListener('click', forzarActualizacion);

  let ultimoErrorMostrado = 0;
  window.addEventListener('error', function (ev) {
    if (Date.now() - ultimoErrorMostrado < 10000) return;
    ultimoErrorMostrado = Date.now();
    mostrarAvisoFlotante('Error en la app: ' + (ev && ev.message ? ev.message : 'desconocido'));
  });
  migrarMarcasAntiguas();
  iniciarConfiguracion();
  iniciarRapidas();
  iniciarMatriz();
  iniciarPlanificadas();
  iniciarCategorias();
  iniciarSalida();
  iniciarFijas();

  window.addEventListener('online', function () { sincronizar(false); programarSalida(500); });
  setInterval(function () { if (document.visibilityState === 'visible') programarSalida(0); }, CADA_CUANTO_PEDIR_MS);
  window.addEventListener('offline', function () { setEstadoSync('gris', 'Sin internet. Los cambios se enviarán al volver la conexión.'); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') { sincronizar(false); programarSalida(1000); renderizarResumen(); renderizarFijas(); }
  });

  if (!configuracionLista()) setEstadoSync('gris', 'Sin configurar. Ve a Más, Sincronización.');
  irA('Inicio');
  iniciarServiceWorker();
  sincronizar(false);
}

if (typeof document !== 'undefined' && document.getElementById('puntoSync')) iniciar();
