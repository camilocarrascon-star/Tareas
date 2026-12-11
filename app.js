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
  const base = { url: '', token: '', lastSync: '', schemaKey: '' };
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
function guardarRegistro(hoja, rec) {
  const k = CLAVE_DE[hoja];
  const nuevo = Object.assign({}, rec);
  SCHEMA[hoja].forEach(function (c) {
    if (nuevo[c] === undefined || nuevo[c] === null) nuevo[c] = NUMERICAS.indexOf(c) >= 0 ? 0 : '';
  });
  nuevo.updatedAt = ahoraISO();
  nuevo._d = true;
  const i = db[hoja].findIndex(function (r) { return r[k] === nuevo[k]; });
  if (i >= 0) db[hoja][i] = nuevo; else db[hoja].push(nuevo);
  guardarDb();
  programarSync();
  return nuevo;
}

// Borrado lógico: el registro queda con eliminado = 1.
function borrarRegistro(hoja, clave) {
  const r = buscar(hoja, clave);
  if (!r) return;
  guardarRegistro(hoja, Object.assign({}, r, { eliminado: 1 }));
}

function sembrarCategorias() {
  if (db.CategoriasTareas.length) return;
  CATEGORIAS_INICIALES.forEach(function (c) {
    db.CategoriasTareas.push({ id: c.id, nombre: c.nombre, orden: c.orden, updatedAt: FECHA_SEMILLA, eliminado: 0, _d: true });
  });
  guardarDb();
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
    meta.lastSync = resp.serverTime;
    meta.schemaKey = llaveEsquema;
    guardarMeta();
    guardarDb();
    setEstadoSync('verde', 'Todo al día (' + horaCorta(new Date()) + ')');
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
  PANTALLAS.forEach(function (p) {
    const sec = document.getElementById('pantalla' + p);
    const nav = document.getElementById('nav' + p);
    if (sec) sec.style.display = p === nombre ? 'block' : 'none';
    if (nav) nav.classList.toggle('activo', p === nombre);
  });
  window.scrollTo(0, 0);
  renderizar();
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
  const res = document.getElementById('resumenDatos');
  if (res) {
    const vivas = function (h) { return db[h].filter(function (r) { return !r.eliminado; }).length; };
    res.textContent = 'En este aparato: ' + vivas('Rapidas') + ' tareas rápidas, ' + vivas('Tareas') + ' planificadas, ' + vivas('CategoriasTareas') + ' categorías.';
  }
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
  renderizarMatriz();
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
    l.addEventListener('click', limpiarCompletadas);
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
  if (subs.length || subtareaDe === r.id) {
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
    if (!esSub && !r.hecho) {
      acciones.appendChild(botonCuadrante('Rapidas', r));
      acciones.appendChild(botonIcono('', 'Agregar subtarea', '+', function () {
        subtareaDe = subtareaDe === r.id ? null : r.id;
        renderizarRapidas(true);
      }));
    }
    acciones.appendChild(botonIcono('peligro', 'Borrar', '✕', function () { borrarRapida(r.id); }));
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
let vistaInicio = 'Matriz';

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
    if (r.eliminado || r.padreId || r.hecho) return;
    items.push({ hoja: 'Tareas', id: r.id, texto: r.descripcion, cuadrante: cuadranteValido(r.cuadrante), orden: r.orden, origen: 'Planificada', fecha: r.fecha });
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
  renderizarRapidas(true);
  renderizarMatriz();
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
    renderizarRapidas(true);
    renderizarMatriz();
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
  document.getElementById('pestanaResumen').classList.toggle('activa', vista === 'Resumen');
  document.getElementById('pestanaMatriz').classList.toggle('activa', vista === 'Matriz');
  renderizarMatriz();
}

function iniciarMatriz() {
  document.querySelectorAll('.pestana').forEach(function (b) {
    b.addEventListener('click', function () { mostrarVistaInicio(b.getAttribute('data-vista')); });
  });
  mostrarVistaInicio(vistaInicio);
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
  sembrarCategorias();

  document.querySelectorAll('.nav-item').forEach(function (b) {
    b.addEventListener('click', function () { irA(b.getAttribute('data-pantalla')); });
  });
  document.getElementById('botonAgregar').addEventListener('click', function () {
    // Por ahora agrega una tarea rápida. Cuando exista Planificadas, ofrecerá elegir.
    irA('Rapidas');
    document.getElementById('campoRapida').focus();
  });
  document.getElementById('botonCampana').addEventListener('click', function () {
    mostrarAvisoFlotante('Las alertas se activan junto con la pantalla de Inicio.');
  });
  document.getElementById('puntoSync').addEventListener('click', function () {
    mostrarAvisoFlotante(mensajeSync);
  });
  document.getElementById('botonForzar').addEventListener('click', forzarActualizacion);

  iniciarConfiguracion();
  iniciarRapidas();
  iniciarMatriz();

  window.addEventListener('online', function () { sincronizar(false); });
  window.addEventListener('offline', function () { setEstadoSync('gris', 'Sin internet. Los cambios se enviarán al volver la conexión.'); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') sincronizar(false);
  });

  if (!configuracionLista()) setEstadoSync('gris', 'Sin configurar. Ve a Más, Sincronización.');
  irA('Inicio');
  iniciarServiceWorker();
  sincronizar(false);
}

if (typeof document !== 'undefined' && document.getElementById('puntoSync')) iniciar();
