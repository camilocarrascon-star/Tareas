// ============================================================
// schema.js: ÚNICA definición de hojas y columnas.
// Si cambia una columna aquí, hay que cambiarla también en
// Code.gs (SCHEMA al inicio) y revisar la lógica de app.js.
// ============================================================

// Columnas de cada hoja, en el orden en que se crean en el Sheet.
const SCHEMA = {
  Rapidas: ['id', 'texto', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante'],
  Tareas: ['id', 'descripcion', 'categoriaId', 'fecha', 'hecho', 'orden', 'padreId', 'updatedAt', 'eliminado', 'cuadrante',
    // Repetición (mismo formato que la Agenda de Gestión): recurrencia es un texto JSON
    // (vacío = no se repite); fechasHechas y fechasOmitidas son fechas AAAA-MM-DD separadas por coma.
    'recurrencia', 'fechasHechas', 'fechasOmitidas',
    // Hora opcional de la tarea (HH:MM, 24 horas). horaFin solo si hay horaInicio.
    'horaInicio', 'horaFin'],
  // Tareas fijas (repetitivas). frecuencia: diaria | semanal | mensual.
  // dias: semanal = números separados por coma (1 lunes ... 7 domingo); mensual = día del mes.
  // desde y ultimoHecho son fechas AAAA-MM-DD. Las subtareas llevan padreId y repiten con su tarea.
  Fijas: ['id', 'texto', 'frecuencia', 'dias', 'desde', 'ultimoHecho', 'orden', 'updatedAt', 'eliminado', 'padreId'],
  Config: ['clave', 'valor', 'updatedAt']
};

// Columna que identifica cada registro (Config usa "clave", el resto "id").
const CLAVE_DE = {
  Rapidas: 'id',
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

// Las categorías ya no se definen aquí: llegan desde la Agenda de Gestión
// (etiquetas con codigo, nombre y color) y se guardan en el aparato.
