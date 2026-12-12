// ============================================================
// schema.js: ÚNICA definición de hojas y columnas.
// Si cambia una columna aquí, hay que cambiarla también en
// Code.gs (SCHEMA al inicio) y revisar la lógica de app.js.
// ============================================================

// Columnas de cada hoja, en el orden en que se crean en el Sheet.
const SCHEMA = {
  Rapidas: ['id', 'texto', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante'],
  CategoriasTareas: ['id', 'nombre', 'orden', 'updatedAt', 'eliminado', 'color'],
  Tareas: ['id', 'descripcion', 'categoriaId', 'fecha', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante'],
  // Tareas fijas (repetitivas). frecuencia: diaria | semanal | mensual.
  // dias: semanal = números separados por coma (1 lunes ... 7 domingo); mensual = día del mes.
  // desde y ultimoHecho son fechas AAAA-MM-DD. Las subtareas llevan padreId y repiten con su tarea.
  Fijas: ['id', 'texto', 'frecuencia', 'dias', 'desde', 'ultimoHecho', 'orden', 'updatedAt', 'eliminado', 'padreId'],
  Config: ['clave', 'valor', 'updatedAt']
};

// Columna que identifica cada registro (Config usa "clave", el resto "id").
const CLAVE_DE = {
  Rapidas: 'id',
  CategoriasTareas: 'id',
  Tareas: 'id',
  Fijas: 'id',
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

// Colores suaves de categoría. En la columna "color" se guarda el id (c1 a c8);
// los colores reales están en styles.css (clases cat-c1 ... cat-c8).
const COLORES_CATEGORIA = ['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8'];

// Colores por defecto de las categorías iniciales (también se usan si una
// categoría antigua todavía no tiene color guardado).
const COLOR_INICIAL = {
  'cat-casa': 'c4',
  'cat-personal': 'c7',
  'cat-pichidangui': 'c6',
  'cat-cuentas-bancarias': 'c3'
};

// Categorías iniciales. Llevan id fijo para que, si se crean en dos
// aparatos distintos, no se dupliquen al sincronizar.
const FECHA_SEMILLA = '2026-01-01T00:00:00.000Z';
const CATEGORIAS_INICIALES = [
  { id: 'cat-casa', nombre: 'Casa', orden: 1, color: 'c4' },
  { id: 'cat-personal', nombre: 'Personal', orden: 2, color: 'c7' },
  { id: 'cat-pichidangui', nombre: 'Pichidangui', orden: 3, color: 'c6' },
  { id: 'cat-cuentas-bancarias', nombre: 'Cuentas bancarias', orden: 4, color: 'c3' }
];
