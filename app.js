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
function mostrarAvisoFlotante(texto) {
  const el = document.getElementById('avisoFlotante');
  el.textContent = texto;
  el.style.display = 'block';
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(function () { el.style.display = 'none'; }, 5000);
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

  document.getElementById('botonPrueba').addEventListener('click', function () {
    guardarRegistro('Rapidas', {
      id: nuevoId('rap'),
      texto: 'Tarea de prueba ' + horaCorta(new Date()),
      hecho: 0, orden: 0, padreId: '', eliminado: 0
    });
    renderizar();
    mostrarAvisoFlotante('Tarea de prueba creada. Debería aparecer en el Sheet en unos segundos.');
  });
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
    mostrarAvisoFlotante('El botón + se activa en el siguiente paso, con las pantallas.');
  });
  document.getElementById('botonCampana').addEventListener('click', function () {
    mostrarAvisoFlotante('Las alertas se activan junto con la pantalla de Inicio.');
  });
  document.getElementById('puntoSync').addEventListener('click', function () {
    mostrarAvisoFlotante(mensajeSync);
  });
  document.getElementById('botonForzar').addEventListener('click', forzarActualizacion);

  iniciarConfiguracion();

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
