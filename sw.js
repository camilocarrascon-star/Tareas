// ============================================================
// sw.js: service worker de Tareas.
// SUBIR VERSION en cada cambio de archivos (así la app se actualiza sola).
// Usa red primero (máximo 4 s) y cae a la caché si no hay internet.
// La caché se llama "tareas-v" + VERSION, distinta de la de Compras.
// ============================================================
const VERSION = '17';
const CACHE = 'tareas-v' + VERSION;
const ARCHIVOS = [
  './',
  'index.html',
  'app.js',
  'divertido.js',
  'schema.js',
  'styles.css',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/apple-touch-icon.png',
  'icons/favicon.svg',
  'icons/favicon-64.png'
];
const TIEMPO_RED_MS = 4000;

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(CACHE)
      .then(function (c) {
        // Guarda cada archivo por separado: si uno falta (404), los demás igual se guardan.
        return Promise.all(ARCHIVOS.map(function (a) {
          return c.add(new Request(a, { cache: 'reload' })).catch(function () { /* archivo ausente: se ignora */ });
        }));
      })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (nombres) {
        // Solo borra cachés de Tareas viejas. Nunca toca las de Compras.
        return Promise.all(nombres
          .filter(function (n) { return n.indexOf('tareas-v') === 0 && n !== CACHE; })
          .map(function (n) { return caches.delete(n); }));
      })
      .then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('message', function (e) {
  if (e.data && e.data.tipo === 'version' && e.ports && e.ports[0]) {
    e.ports[0].postMessage({ version: VERSION });
  }
});

self.addEventListener('fetch', function (e) {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // el script de Google no pasa por aquí
  e.respondWith(redPrimero(req));
});

function conTiempo(promesa, ms) {
  return new Promise(function (ok, fallo) {
    const t = setTimeout(function () { fallo(new Error('tiempo')); }, ms);
    promesa.then(function (v) { clearTimeout(t); ok(v); }, function (err) { clearTimeout(t); fallo(err); });
  });
}

async function redPrimero(req) {
  const cache = await caches.open(CACHE);
  try {
    const resp = await conTiempo(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }), TIEMPO_RED_MS);
    if (resp && resp.ok) cache.put(req, resp.clone());
    return resp;
  } catch (err) {
    let guardado = await cache.match(req, { ignoreSearch: true });
    if (!guardado && req.mode === 'navigate') guardado = await cache.match('index.html');
    return guardado || Response.error();
  }
}
