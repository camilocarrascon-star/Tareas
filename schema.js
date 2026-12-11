// ============================================================
// schema.js: ÚNICA definición de hojas y columnas.
// Si cambia una columna aquí, hay que cambiarla también en
// Code.gs (SCHEMA al inicio) y revisar la lógica de app.js.
// ============================================================

// Columnas de cada hoja, en el orden en que se crean en el Sheet.
const SCHEMA = {
  Rapidas: ['id', 'texto', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado'],
  CategoriasTareas: ['id', 'nombre', 'orden', 'updatedAt', 'eliminado'],
  Tareas: ['id', 'descripcion', 'categoriaId', 'prioridad', 'fecha', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado'],
  Config: ['clave', 'valor', 'updatedAt']
};

// Columna que identifica cada registro (Config usa "clave", el resto "id").
const CLAVE_DE = {
  Rapidas: 'id',
  CategoriasTareas: 'id',
  Tareas: 'id',
  Config: 'clave'
};

// Columnas que se guardan como número (1 o 0, u orden). El resto es texto.
const NUMERICAS = ['hecho', 'eliminado', 'orden'];

// Valores permitidos de prioridad.
const PRIORIDADES = ['baja', 'media', 'alta'];

// Categorías iniciales. Llevan id fijo para que, si se crean en dos
// aparatos distintos, no se dupliquen al sincronizar.
const FECHA_SEMILLA = '2026-01-01T00:00:00.000Z';
const CATEGORIAS_INICIALES = [
  { id: 'cat-casa', nombre: 'Casa', orden: 1 },
  { id: 'cat-personal', nombre: 'Personal', orden: 2 },
  { id: 'cat-pichidangui', nombre: 'Pichidangui', orden: 3 },
  { id: 'cat-cuentas-bancarias', nombre: 'Cuentas bancarias', orden: 4 }
];
