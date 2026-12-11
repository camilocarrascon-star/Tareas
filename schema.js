// ============================================================
// schema.js: ÚNICA definición de hojas y columnas.
// Si cambia una columna aquí, hay que cambiarla también en
// Code.gs (SCHEMA al inicio) y revisar la lógica de app.js.
// ============================================================

// Columnas de cada hoja, en el orden en que se crean en el Sheet.
const SCHEMA = {
  Rapidas: ['id', 'texto', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante'],
  CategoriasTareas: ['id', 'nombre', 'orden', 'updatedAt', 'eliminado'],
  Tareas: ['id', 'descripcion', 'categoriaId', 'fecha', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante'],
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

// Matriz de Eisenhower. Reemplaza a la prioridad baja, media y alta.
// En la columna "cuadrante" se guarda el id; vacío significa "sin clasificar".
// Los colores de cada cuadrante están en styles.css (clases q-hacer, q-planificar...).
const CUADRANTES = [
  { id: 'hacer', nombre: 'Hacer ya', detalle: 'Urgente e importante' },
  { id: 'planificar', nombre: 'Planificar', detalle: 'Importante, no urgente' },
  { id: 'delegar', nombre: 'Delegar', detalle: 'Urgente, no importante' },
  { id: 'eliminar', nombre: 'Eliminar', detalle: 'Ni urgente ni importante' }
];

// Categorías iniciales. Llevan id fijo para que, si se crean en dos
// aparatos distintos, no se dupliquen al sincronizar.
const FECHA_SEMILLA = '2026-01-01T00:00:00.000Z';
const CATEGORIAS_INICIALES = [
  { id: 'cat-casa', nombre: 'Casa', orden: 1 },
  { id: 'cat-personal', nombre: 'Personal', orden: 2 },
  { id: 'cat-pichidangui', nombre: 'Pichidangui', orden: 3 },
  { id: 'cat-cuentas-bancarias', nombre: 'Cuentas bancarias', orden: 4 }
];
