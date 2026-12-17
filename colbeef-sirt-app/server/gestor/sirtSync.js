/**
 * Adaptador de lectura SIRT → estructuras del gestor.
 *
 * Todas las consultas se parametrizan y pasan por `db.js`. Las funciones
 * `fetch*Rows` devuelven matrices posicionales compatibles con el Apps Script
 * original; las funciones `*ToDto` exponen objetos legibles para la API REST.
 *
 * Contratos de matrices principales:
 * - Estado_Cavas: 14 columnas; código [0], tipo [1], propietario [3],
 *   sucursal [5], destino [8] y observación [13].
 * - Despachos_Cavas: 13 columnas; fecha [0], código [3], propietario [4],
 *   tipo [7], zona [8], ruta [9], sucursal [10] y observación [12].
 * - Reporte_Decomisos: código [0], fecha [1], subproducto [2], causa [4],
 *   responsable [5], parte [6] y hora [7].
 */
import { query } from '../db.js';
import { TIPOS_PRODUCTO } from './constants.js';
import {
  getDiaOperativoCorteHora,
  fechaOperativaHoy,
  fechaIsoLocalDesdeDate,
  formatearCodigoSucursal,
  esSalidaAdicionalPorHora,
  getSalidaAdicionalCorte,
  getSalidaAdicionalCorteLabel,
} from './engineUtils.js';
import {
  detectarTurnoPorFechaISO,
  mapTipoProductoNombre,
  resolverTurnoOperacion,
} from './engineUtils.js';
import { DESPACHOS_COLBEEF_GROUPED_FILTERED_SQL } from './sql/despachosColbeefGrouped.js';

const SYNC_DAYS = Number(process.env.SIRT_SYNC_DAYS || 120);
const CAVA_LOOKBACK_DAYS = Math.max(
  1,
  Math.min(30, Number(process.env.SIRT_CAVA_LOOKBACK_DAYS ?? 30))
);
const SALIDAS_CAVA_LOOKBACK_DAYS = Math.max(
  1,
  Math.min(30, Number(process.env.SIRT_SALIDAS_CAVA_LOOKBACK_DAYS ?? 30))
);
/** Días hacia atrás de fecha_programacion_despacho (rezago mismo turno / ISODOW). */
const PROGRAMACION_REZAGO_DAYS = Math.max(
  1,
  Math.min(60, Number(process.env.SIRT_PROGRAMACION_REZAGO_DAYS ?? 21))
);
/** Días hacia atrás desde la fecha de consulta (automático; el usuario no configura esto). */
const DECOMISO_LOOKBACK_DAYS = Math.max(
  1,
  Math.min(30, Number(process.env.SIRT_DECOMISO_LOOKBACK_DAYS ?? 7))
);

/** Tipos que forman un juego visceral y participan en inventario/despacho. */
const TIPOS_SUBPRODUCTO = `('Visceras Rojas', 'Visceras Blancas', 'Cabeza', 'Patas y Manos')`;

/** Ruta logística SIRT: sucursal (puesto) / destino (zona) / — turno se añade en JS. */
const SQL_PUESTO_LOGISTICO = `
  (TRIM(COALESCE(NULLIF(TRIM(s.nombre), ''), 'STOCK INTERNO')) || '/' ||
   TRIM(BOTH '/' FROM COALESCE(NULLIF(TRIM(de.nombre), ''), 'SIN RUTA')) || '/')`;

/** @deprecated Usar SQL_PUESTO_LOGISTICO */
const SQL_PUESTO_TURNO_REAL = SQL_PUESTO_LOGISTICO;

/** Joins comunes a consultas de cava (en stock y salidas). */
const SQL_CAVA_FROM = `
    FROM trazabilidad_proceso.parte_producto_cava_riel ppcr
    JOIN trazabilidad_proceso.parte_producto pp
      ON pp.id = ppcr.id_parte_producto
     AND pp.id_producto::text = ppcr.id_producto::text
    JOIN trazabilidad_proceso.tipo_parte_producto tpp
      ON tpp.id = pp.id_tipo_parte_producto
     AND tpp.nombre IN ${TIPOS_SUBPRODUCTO}
    JOIN trazabilidad_proceso.producto p
      ON p.id::text = pp.id_producto::text
    JOIN trazabilidad_proceso.producto_empresa pe
      ON pe.id_producto::text = p.id::text
     AND pe.activo = true
    JOIN organizaciones.empresa e3
      ON e3.id = pe.id_empresa
    LEFT JOIN trazabilidad_proceso.parte_producto_empresa ppe
      ON ppe.id_producto::text = pp.id_producto::text
     AND ppe.id_parte_producto = pp.id
    LEFT JOIN trazabilidad_proceso.parte_producto_empresa_local ppel
      ON ppel.id_parte_producto_empresa = ppe.id
    LEFT JOIN organizaciones.sucursal s
      ON s.id = ppel.id_local
    LEFT JOIN trazabilidad_proceso.destino de
      ON de.id = s.id_destino
`;

function isoAddDays(iso, delta) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + delta);
  return new Date(t).toISOString().slice(0, 10);
}

function normDate(v) {
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

function fmtDateCell(v) {
  if (v instanceof Date) return fechaIsoLocalDesdeDate(v);
  return String(v ?? '').trim();
}

/** ISO local con hora para aplicar día operativo (corte madrugada). */
function fmtDateTimeIsoLocal(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}T${pad(v.getHours())}:${pad(v.getMinutes())}:${pad(v.getSeconds())}`;
  }
  return String(v ?? '').trim();
}

function fmtDateTimeCell(v) {
  if (v instanceof Date) {
    const d = v;
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  return String(v ?? '').trim();
}

function hoyIso() {
  return fechaOperativaHoy();
}

/**
 * Animales beneficiados del día — códigos únicos en plan de faena.
 *
 * Un plan (cabecera) tiene muchos animales en plan_faena_producto. Contar filas
 * del JOIN inflaba el número cuando un animal aparecía más de una vez; omitir
 * productos dejaba el día corto. La fecha se toma en America/Bogota (misma
 * regla que control de librillos) para no correr el día por zona horaria.
 */
export async function fetchAnimalesBeneficiadosDiaDetalle(range = {}) {
  const from = normDate(range.from) || normDate(range.date) || normDate(range.to) || hoyIso();
  const to = normDate(range.to) || from;
  const sql = `
    SELECT
      COUNT(DISTINCT NULLIF(TRIM(pfp.id_producto::text), ''))::int AS animales,
      COUNT(*)::int AS filas_producto,
      COUNT(DISTINCT pf.id)::int AS planes
    FROM trazabilidad_proceso.plan_faena pf
    JOIN trazabilidad_proceso.plan_faena_producto pfp
      ON pfp.id_plan_faena = pf.id
    WHERE DATE(timezone('America/Bogota', pf.fecha_plan)) >= $1::date
      AND DATE(timezone('America/Bogota', pf.fecha_plan)) <= $2::date
  `;
  const { rows } = await query(sql, [from, to]);
  const r = rows[0] || {};
  return {
    from,
    to,
    animales: Number(r.animales || 0),
    filasProducto: Number(r.filas_producto || 0),
    planes: Number(r.planes || 0),
  };
}

/** @returns {Promise<number>} animales únicos del plan de faena en el rango. */
export async function fetchAnimalesBeneficiadosDia(range = {}) {
  const det = await fetchAnimalesBeneficiadosDiaDetalle(range);
  return det.animales;
}

/**
 * Rango automático de decomisos: desde (fecha tope − N días) hasta fecha tope (inclusive).
 * La fecha tope es la del encabezado (`date`/`from`/`to`) o hoy si no se indica.
 */
export function rangoDecomisosAutomatico(range = {}) {
  const to =
    normDate(range.to) || normDate(range.from) || normDate(range.date) || hoyIso();
  const from = isoAddDays(to, -DECOMISO_LOOKBACK_DAYS);
  return { from, to, lookbackDias: DECOMISO_LOOKBACK_DAYS };
}

const SQL_DECOMISO_FROM = `
    FROM sai.inspeccion i
    JOIN trazabilidad_proceso.parte_producto pp
      ON pp.id = i.id_parte_producto
     AND pp.id_producto::text = i.id_producto::text
    JOIN trazabilidad_proceso.tipo_parte_producto tpp_puesto
      ON tpp_puesto.id = pp.id_tipo_parte_producto
    JOIN sai.inspeccion_decomiso id_dec
      ON id_dec.id_inspeccion = i.id
    JOIN sai.decomiso "dec"
      ON "dec".id = id_dec.id_decomiso
    LEFT JOIN trazabilidad_proceso.tipo_parte_producto tpp_sub
      ON tpp_sub.id = "dec".id_tipo_parte_producto
    LEFT JOIN sai.decomiso_enfermedad de_enf
      ON de_enf.id_decomiso = "dec".id
    LEFT JOIN sai.enfermedad enf
      ON enf.id = de_enf.id_enfermedad
`;

function buildPuestoDespacho(r) {
  const suc = String(r.sucursal_origen || r.sucursal || '').trim();
  const dest = String(r.destino || r.destino_zona || '').trim();
  if (suc && dest) return `${suc}/${dest}/`;
  return [suc, dest, r.riel ? `Riel ${r.riel}` : ''].filter(Boolean).join(' / ');
}

/**
 * Matriz Despachos_Cavas: [8]=destino/zona, [9]=ruta puesto, [10]=sucursal, [11]=dirección,
 * [13]=hora en que se asignó la salida (registro de la programación).
 */
function mapFilaDespachoCavaMatrix(r, opts = {}) {
  const row = new Array(14).fill('');
  row[13] = r.registro_asignacion ? fmtDateTimeIsoLocal(r.registro_asignacion) : '';
  if (opts.fechaSalida) row[0] = fmtDateTimeIsoLocal(r.fecha_salida) || fmtDateCell(r.fecha_salida);
  else row[0] = fmtDateTimeCell(r.fecha_programada) || fmtDateCell(r.fecha_programada);
  row[1] = fmtDateTimeCell(r.fecha_ingreso) || fmtDateCell(r.fecha_ingreso);
  row[2] = r.riel || '';
  row[3] = r.codigo || '';
  row[4] = r.propietario || '';
  row[5] = r.peso_pie || '';
  row[6] = r.cava_nombre || '';
  row[7] = r.subproducto || r.descripcion || '';
  row[8] = String(r.destino || '').trim();
  row[9] = String(r.puesto_turno || r.puesto_ruta || buildPuestoDespacho(r)).trim();
  row[10] = formatearCodigoSucursal(String(r.sucursal_origen || r.sucursal || '').trim());
  row[11] = String(r.direccion_entrega || r.direccion || '').trim();
  row[12] = r.observaciones || '';
  return row;
}

/** Puesto/destino como en ERP (orden · placa · producto); el turno suele ir en orden_despacho (/LxM/). */
function buildPuestoDespachoColbeef(r) {
  return [r.orden_despacho, r.placa_vehiculo, r.descripcion_productos]
    .map((x) => String(x ?? '').trim())
    .filter(Boolean)
    .join(' / ');
}

function filaDespachoDesdeColbeef(r) {
  const tipo = mapTipoProductoNombre(r.descripcion_productos);
  if (!TIPOS_PRODUCTO.includes(tipo)) return null;
  const puesto = buildPuestoDespachoColbeef(r);
  if (!puesto) return null;
  const row = new Array(13).fill('');
  row[0] = fmtDateCell(r.fecha_despacho_planta);
  row[1] = '';
  row[3] = String(r.lote_interno ?? '').trim();
  row[4] = String(r.propietario ?? '').trim();
  row[5] = r.peso != null ? String(r.peso) : '';
  row[7] = tipo;
  row[8] = String(r.cliente ?? '').trim();
  row[9] = puesto;
  row[10] = String(r.orden_despacho ?? '').trim().split('/')[0] || '';
  row[12] = '';
  return row;
}

/** Matriz 14 columnas (Estado_Cavas / productos en cava). */
export function estadoCavaRowToDto(fila) {
  const obs = String(fila[13] ?? '').trim();
  return {
    codigo: String(fila[0] ?? '').trim(),
    descripcion: String(fila[1] ?? '').trim(),
    pesoPie: String(fila[2] ?? '').trim(),
    propietario: String(fila[3] ?? '').trim(),
    ingresoCava: String(fila[4] ?? '').trim(),
    sucursalOrigen: String(fila[5] ?? '').trim(),
    destino: String(fila[8] ?? '').trim(),
    riel: String(fila[7] ?? '').trim(),
    observaciones: obs,
    observacion: obs,
  };
}

/**
 * Matriz Despachos_Cavas / salidas de cava.
 * Con fechaOp y hora de asignación, adicional = salida asignada desde el corte (15:30) de ese día.
 */
export function despachoCavaRowToDto(fila, opts = {}) {
  const tipo = String(fila[7] ?? '').trim();
  const fechaSalida = String(fila[0] ?? '').trim();
  const registroAsignacion = String(fila[13] ?? '').trim();
  const fechaOp = typeof opts === 'object' && opts ? String(opts.fechaOp || '').trim() : '';
  let adicional;
  if (registroAsignacion && fechaOp) {
    const { hora, minuto } = getSalidaAdicionalCorte();
    const corteIso = `${fechaOp}T${String(hora).padStart(2, '0')}:${String(minuto).padStart(2, '0')}:00`;
    adicional = registroAsignacion >= corteIso;
  } else {
    adicional = esSalidaAdicionalPorHora(fechaSalida);
  }
  return {
    fechaSalida,
    fechaIngreso: String(fila[1] ?? '').trim(),
    codigo: String(fila[3] ?? '').trim(),
    descripcion: tipo,
    tipoProducto: tipo,
    pesoPie: String(fila[5] ?? '').trim(),
    propietario: String(fila[4] ?? '').trim(),
    destino: String(fila[8] ?? '').trim(),
    codigoNuevaSucursal: String(fila[10] ?? '').trim(),
    puesto: String(fila[9] ?? '').trim(),
    cava: String(fila[6] ?? '').trim(),
    riel: String(fila[2] ?? '').trim(),
    observaciones: String(fila[12] ?? '').trim(),
    registroAsignacion,
    adicional,
    tipoSalida: adicional ? 'adicional' : 'normal',
    corteAdicional: getSalidaAdicionalCorteLabel(),
  };
}

/**
 * Consulta 2 — Subproductos en cava.
 * stockActual=true (defecto): solo filas con fecha_salida IS NULL (stock físico ahora).
 * stockActual=false: snapshot histórico en fecha asOf (para análisis puntual).
 */
export async function fetchEstadoCavasRows(range = {}) {
  const from = normDate(range.from);
  const to = normDate(range.to);
  const asOf = to || from;
  const stockActual = range.stockActual !== false;
  const sql = stockActual
    ? `
    SELECT
      COALESCE(NULLIF(TRIM(pp.identificacion), ''), ppcr.id_producto::text, pp.id_producto::text) AS codigo,
      tpp.nombre::text AS descripcion,
      COALESCE(p.peso_animal_pie::text, '') AS peso_pie,
      COALESCE(NULLIF(TRIM(e3.nombre), ''), 'SIN PROPIETARIO')::text AS propietario,
      ppcr.fecha_ingreso AS fecha_ingreso,
      COALESCE(s.nombre, '')::text AS sucursal_origen,
      COALESCE(de.nombre, '')::text AS destino,
      COALESCE(ppcr.id_riel::text, '') AS riel,
      COALESCE(pp.observaciones, '')::text AS observaciones
    ${SQL_CAVA_FROM}
    WHERE ppcr.fecha_salida IS NULL
      AND ppcr.fecha_ingreso >= (CURRENT_DATE - $1::int)
    ORDER BY ppcr.fecha_ingreso DESC
    LIMIT 40000
  `
    : `
    SELECT
      COALESCE(NULLIF(TRIM(pp.identificacion), ''), ppcr.id_producto::text, pp.id_producto::text) AS codigo,
      tpp.nombre::text AS descripcion,
      COALESCE(p.peso_animal_pie::text, '') AS peso_pie,
      COALESCE(NULLIF(TRIM(e3.nombre), ''), 'SIN PROPIETARIO')::text AS propietario,
      ppcr.fecha_ingreso AS fecha_ingreso,
      COALESCE(s.nombre, '')::text AS sucursal_origen,
      COALESCE(de.nombre, '')::text AS destino,
      COALESCE(ppcr.id_riel::text, '') AS riel,
      COALESCE(pp.observaciones, '')::text AS observaciones
    ${SQL_CAVA_FROM}
    WHERE (
      (
        $4::date IS NOT NULL
        AND ppcr.fecha_ingreso::date <= $4::date
        AND ppcr.fecha_ingreso::date >= ($4::date - $1::int)
        AND (ppcr.fecha_salida IS NULL OR ppcr.fecha_salida::date > $4::date)
      )
      OR (
        $4::date IS NULL
        AND ppcr.fecha_salida IS NULL
        AND ppcr.fecha_ingreso >= (CURRENT_DATE - $1::int)
        AND ($2::date IS NULL OR ppcr.fecha_ingreso::date >= $2::date)
        AND ($3::date IS NULL OR ppcr.fecha_ingreso::date <= $3::date)
      )
    )
    ORDER BY ppcr.fecha_ingreso DESC
    LIMIT 40000
  `;
  const params = stockActual ? [CAVA_LOOKBACK_DAYS] : [CAVA_LOOKBACK_DAYS, from, to, asOf];
  const { rows } = await query(sql, params);
  return rows.map((r) => {
    const out = new Array(14).fill('');
    out[0] = r.codigo;
    out[1] = r.descripcion;
    out[2] = r.peso_pie;
    out[3] = r.propietario;
    out[4] = fmtDateTimeCell(r.fecha_ingreso);
    out[5] = r.sucursal_origen;
    out[6] = r.descripcion;
    out[7] = r.riel;
    out[8] = r.destino;
    out[13] = r.observaciones;
    return out;
  });
}

/** DTO detallado para UI (consulta SAI.decomiso). */
export function decomisoDetalleToDto(r) {
  const fecha =
    r.fecha_registro instanceof Date
      ? r.fecha_registro.toISOString().slice(0, 10)
      : fmtDateCell(r.fecha_registro);
  return {
    codigo: String(r.codigo ?? '').trim(),
    puesto: String(r.puesto ?? '').trim(),
    producto: String(r.subproducto ?? '').trim(),
    peso: String(r.peso ?? '').trim(),
    fecha,
    hora: String(r.hora_registro ?? '').trim(),
    responsable: String(r.responsable ?? '').trim(),
    causa: String(r.causa ?? '').trim(),
    observaciones: String(r.observacion ?? '').trim(),
  };
}

/** Matriz Reporte_Decomisos (6 cols) para cruce con Estado_Cavas. */
function mapDecomisoRowToReporteMatrix(r) {
  const fecha =
    r.fecha_registro instanceof Date
      ? r.fecha_registro.toISOString().slice(0, 10)
      : fmtDateCell(r.fecha_registro);
  const codigo = String(r.codigo ?? '').trim();
  return [
    codigo,
    fecha,
    String(r.subproducto ?? '').trim() || 'Subproducto',
    '1',
    String(r.causa ?? '').trim() || 'Por especificar',
    String(r.responsable ?? '').trim(),
    String(r.puesto ?? '').trim(),
    String(r.hora_registro ?? '').trim(),
    String(r.peso ?? '').trim(),
    String(r.observacion ?? '').trim(),
  ];
}

/**
 * Reporte_Decomisos desde SAI (inspección + decomiso + enfermedad).
 * Ventana automática: últimos N días hasta la fecha de consulta (por defecto 7).
 */
export async function fetchReporteDecomisosRows(range = {}) {
  const { from, to, lookbackDias } = rangoDecomisosAutomatico(range);
  const params = [from, to];
  const sqlRows = `
    SELECT
      COALESCE(NULLIF(TRIM(pp.identificacion), ''), pp.id_producto::text) AS codigo,
      tpp_puesto.nombre::text AS puesto,
      COALESCE(tpp_sub.nombre, 'Subproducto')::text AS subproducto,
      COALESCE("dec".peso::text, '') AS peso,
      "dec".fecha_registro AS fecha_registro,
      to_char("dec".hora_registro, 'HH24:MI') AS hora_registro,
      COALESCE(NULLIF(TRIM("dec".user_name), ''), '') AS responsable,
      COALESCE(enf.nombre, 'Por especificar')::text AS causa,
      COALESCE("dec".observacion, '')::text AS observacion
    ${SQL_DECOMISO_FROM}
    WHERE "dec".fecha_registro::date BETWEEN $1::date AND $2::date
    ORDER BY "dec".fecha_registro DESC, "dec".hora_registro DESC
    LIMIT 50000
  `;
  const sqlStats = `
    SELECT
      COUNT(*)::int AS filas_en_rango,
      COUNT(DISTINCT "dec".id)::int AS decomisos_unicos,
      COUNT(DISTINCT COALESCE(NULLIF(TRIM(pp.identificacion), ''), pp.id_producto::text))::int AS con_codigo
    ${SQL_DECOMISO_FROM}
    WHERE "dec".fecha_registro::date BETWEEN $1::date AND $2::date
  `;
  const [main, stats] = await Promise.all([query(sqlRows, params), query(sqlStats, params)]);
  const st = stats.rows[0] || {};
  const detalle = main.rows.map(decomisoDetalleToDto);
  const rows = main.rows.map(mapDecomisoRowToReporteMatrix);
  return {
    rows,
    detalle,
    vinculo: {
      fuente: 'sai.decomiso',
      desde: from,
      hasta: to,
      lookbackDias,
      filasEnRango: Number(st.filas_en_rango || 0),
      decomisosUnicos: Number(st.decomisos_unicos || 0),
      conIdProducto: Number(st.con_codigo || 0),
      conTipoProducto: detalle.length,
      conCodigoMaquina: Number(st.con_codigo || 0),
      conIdRegistroSesion: detalle.length,
    },
  };
}

/**
 * Animales decomisados (vw_decomisos) en ventana de fechas — cruce en app con piezas en cava
 * (evita JOIN LIKE lento en PostgreSQL).
 */
export async function fetchDecomisosAnimalesVw(range = {}) {
  const { from, to, lookbackDias } = rangoDecomisosAutomatico(range);
  const sql = `
    SELECT DISTINCT ON (TRIM(vd.codigo_animal::text), TRIM(vd.tipo_parte::text))
      TRIM(vd.codigo_animal::text) AS codigo_animal,
      TRIM(vd.tipo_parte::text) AS tipo_parte,
      vd.fecha_registro
    FROM trazabilidad_proceso.vw_decomisos vd
    WHERE vd.fecha_registro::date BETWEEN $1::date AND $2::date
      AND NULLIF(TRIM(vd.codigo_animal::text), '') IS NOT NULL
    ORDER BY TRIM(vd.codigo_animal::text), TRIM(vd.tipo_parte::text), vd.fecha_registro DESC
    LIMIT 50000
  `;
  const { rows } = await query(sql, [from, to]);
  const animalesUnicos = new Set(
    rows.map((r) => String(r.codigo_animal || '').trim().toLowerCase()).filter(Boolean)
  ).size;
  return {
    rows,
    desde: from,
    hasta: to,
    lookbackDias,
    animalesUnicos,
  };
}

/** Vista previa de decomisos SIRT para el frontend. */
export async function consultarDecomisosDesdeSirt(range = {}) {
  const pack = await fetchReporteDecomisosRows(range);
  return {
    success: true,
    desde: pack.vinculo.desde,
    hasta: pack.vinculo.hasta,
    lookbackDias: pack.vinculo.lookbackDias,
    totalFilas: pack.detalle.length,
    filas: pack.detalle,
    vinculo: pack.vinculo,
  };
}

/**
 * SIRT sobrescribe fecha_registro/hora_registro de la programación cada vez que se edita
 * (p. ej. cambio de puesto), así que una programación normal editada tarde parecería
 * adicional. La auditoría (a_parte_producto_empresa_local) guarda cada versión: la hora
 * real de asignación es la primera vez que la pieza quedó programada para esa fecha.
 * La tabla no tiene índice por id, así que se acota a los últimos cambios vía id_a (pk).
 */
const AUDITORIA_VENTANA_CAMBIOS = Math.max(
  10000,
  Number(process.env.GESTOR_AUDITORIA_VENTANA_CAMBIOS || 400000)
);
const cachePrimeraProgramacion = new Map();
let auditoriaSinPermiso = false;

function auditoriaPrimeraProgramacionActiva() {
  return (
    !auditoriaSinPermiso &&
    String(process.env.GESTOR_ADICIONAL_POR_PRIMERA_PROGRAMACION ?? 'true').toLowerCase() !== 'false'
  );
}

async function ajustarRegistroAsignacionPorAuditoria(rows) {
  if (!rows?.length || !auditoriaPrimeraProgramacionActiva()) return rows;
  const { hora, minuto } = getSalidaAdicionalCorte();
  const hhmm = `${String(hora).padStart(2, '0')}:${String(minuto).padStart(2, '0')}:00`;
  const aCorregir = [];
  const pendientes = new Map();
  for (const r of rows) {
    if (!r.id_ppel || !r.fecha_prog_iso || !r.registro_asignacion) continue;
    const reg = r.registro_asignacion instanceof Date ? r.registro_asignacion : new Date(r.registro_asignacion);
    if (Number.isNaN(reg.getTime()) || reg < new Date(`${r.fecha_prog_iso}T${hhmm}`)) continue;
    const k = `${r.id_ppel}|${r.fecha_prog_iso}`;
    aCorregir.push({ r, reg, k });
    if (!cachePrimeraProgramacion.has(k)) pendientes.set(k, [Number(r.id_ppel), r.fecha_prog_iso]);
  }
  if (pendientes.size) {
    try {
      const lista = [...pendientes.values()];
      const { rows: hist } = await query(
        `SELECT a.id, a.fecha_programacion_despacho::date::text AS fecha,
                MIN(a.fecha + a.hora::time) AS primera
           FROM a_trazabilidad_proceso.a_parte_producto_empresa_local a
          WHERE a.id_a > (SELECT MAX(id_a) FROM a_trazabilidad_proceso.a_parte_producto_empresa_local) - $3::int
            AND (a.id, a.fecha_programacion_despacho::date) IN (
              SELECT * FROM unnest($1::int[], $2::date[])
            )
          GROUP BY 1, 2`,
        [lista.map((x) => x[0]), lista.map((x) => x[1]), AUDITORIA_VENTANA_CAMBIOS]
      );
      if (cachePrimeraProgramacion.size > 50000) cachePrimeraProgramacion.clear();
      pendientes.forEach((_, k) => cachePrimeraProgramacion.set(k, null));
      hist.forEach((h) => {
        cachePrimeraProgramacion.set(`${h.id}|${h.fecha}`, h.primera ? new Date(h.primera) : null);
      });
    } catch (e) {
      if (e?.code === '42501' || e?.code === '42P01') auditoriaSinPermiso = true;
      console.warn('[sirtSync] auditoría de programación no disponible:', e?.message || e);
      return rows;
    }
  }
  for (const { r, reg, k } of aCorregir) {
    const primera = cachePrimeraProgramacion.get(k);
    if (primera && primera < reg) r.registro_asignacion = primera;
  }
  return rows;
}

/**
 * Salida física cava–riel (fecha_salida ya registrada en SIRT).
 * Fuente alternativa: SIRT_DESPACHOS_FUENTE=riel
 *
 * Con rango de fechas, incluye la madrugada del día siguiente hasta
 * GESTOR_DIA_OPERATIVO_CORTE_HORA (p. ej. lunes hasta martes 04:00).
 */
export async function fetchDespachosCavaRielRows(range = {}) {
  const from = normDate(range.from);
  const to = normDate(range.to);
  const fechaOp = from || to;
  const corte = getDiaOperativoCorteHora();
  const modo = String(process.env.SIRT_PROGRAMACION_MODO || 'fecha').toLowerCase();
  // Modo fecha: solo salidas de piezas programadas ese día (evita inflar con rezago ISODOW).
  // El rezago va último: Postgres rechaza un parámetro que el SQL no referencia (42P18),
  // así que en modo fecha simplemente no se envía.
  const whereProg =
    modo === 'isodow'
      ? `AND ($4::date IS NULL OR (
        ppel.fecha_programacion_despacho IS NOT NULL
        AND EXTRACT(ISODOW FROM ppel.fecha_programacion_despacho) =
            EXTRACT(ISODOW FROM $4::date)
        AND ppel.fecha_programacion_despacho::date >= ($4::date - ($6::int * INTERVAL '1 day'))
      ))`
      : `AND ($4::date IS NULL OR (
        ppel.fecha_programacion_despacho IS NOT NULL
        AND ppel.fecha_programacion_despacho::date = $4::date
      ))`;
  const sql = `
    SELECT
      ppcr.fecha_salida AS fecha_salida,
      ppcr.fecha_ingreso AS fecha_ingreso,
      COALESCE(NULLIF(TRIM(pp.identificacion), ''), ppcr.id_producto::text, pp.id_producto::text) AS codigo,
      tpp.nombre::text AS descripcion,
      COALESCE(p.peso_animal_pie::text, '') AS peso_pie,
      COALESCE(NULLIF(TRIM(e3.nombre), ''), 'SIN PROPIETARIO')::text AS propietario,
      COALESCE(s.nombre, '')::text AS sucursal_origen,
      COALESCE(de.nombre, '')::text AS destino,
      COALESCE(s.direccion, '')::text AS direccion_entrega,
      COALESCE(ppcr.id_riel::text, '') AS riel,
      COALESCE(pp.observaciones, '')::text AS observaciones,
      COALESCE(c.nombre, 'Cava Principal')::text AS cava_nombre,
      ${SQL_PUESTO_LOGISTICO} AS puesto_turno,
      (ppel.fecha_registro + ppel.hora_registro) AS registro_asignacion,
      ppel.id AS id_ppel,
      ppel.fecha_programacion_despacho::date::text AS fecha_prog_iso
    ${SQL_CAVA_FROM}
    LEFT JOIN trazabilidad_proceso.cava c
      ON c.id = ppcr.id_cava
    WHERE (
      ($2::date IS NOT NULL OR $3::date IS NOT NULL)
      OR ppcr.fecha_salida >= (CURRENT_DATE - $1::int)
    )
      AND ppcr.fecha_salida IS NOT NULL
      AND ($2::date IS NULL OR ppcr.fecha_salida >= $2::timestamp)
      AND (
        $3::date IS NULL
        OR ppcr.fecha_salida < ($3::date + INTERVAL '1 day' + make_interval(hours => $5))
      )
      ${whereProg}
    ORDER BY ppcr.fecha_salida DESC
    LIMIT 80000
  `;
  const params = [SALIDAS_CAVA_LOOKBACK_DAYS, from, to, fechaOp, corte];
  if (modo === 'isodow') params.push(PROGRAMACION_REZAGO_DAYS);
  const { rows } = await query(sql, params);
  await ajustarRegistroAsignacionPorAuditoria(rows);
  return rows.map((r) => mapFilaDespachoCavaMatrix(r, { fechaSalida: true }));
}

/**
 * Programación del día operativo (fecha_programacion_despacho = fecha).
 * Solo piezas aún en cava (fecha_salida IS NULL). Al pistolear, salen de esta
 * consulta y "Total a despachar" baja. Meta del día se congela en el motor.
 *
 * Modo legacy ISODOW+rezago: SIRT_PROGRAMACION_MODO=isodow
 */
async function fetchDespachosProgramadosCavaRows(range = {}) {
  const fechaOp =
    normDate(range.from) || normDate(range.date) || normDate(range.to) || hoyIso();
  const modo = String(process.env.SIRT_PROGRAMACION_MODO || 'fecha').toLowerCase();
  // El rezago va último por la misma razón que en las salidas: en modo fecha no
  // se referencia y Postgres rechaza el parámetro sin tipo (42P18).
  const whereFecha =
    modo === 'isodow'
      ? `ppel.fecha_programacion_despacho IS NOT NULL
      AND EXTRACT(ISODOW FROM ppel.fecha_programacion_despacho) =
          EXTRACT(ISODOW FROM $1::date)
      AND ppel.fecha_programacion_despacho::date >= ($1::date - ($2::int * INTERVAL '1 day'))`
      : `ppel.fecha_programacion_despacho IS NOT NULL
      AND ppel.fecha_programacion_despacho::date = $1::date`;
  const sql = `
    SELECT
      ppel.fecha_programacion_despacho AS fecha_programada,
      ppcr.fecha_ingreso AS fecha_ingreso,
      COALESCE(NULLIF(TRIM(pp.identificacion), ''), pp.id_producto::text, ppcr.id_producto::text) AS codigo,
      tpp.nombre::text AS subproducto,
      COALESCE(p.peso_animal_pie::text, '') AS peso_pie,
      COALESCE(NULLIF(TRIM(e3.nombre), ''), 'SIN PROPIETARIO')::text AS propietario,
      COALESCE(de.nombre, '')::text AS destino,
      COALESCE(s.nombre, '')::text AS sucursal_origen,
      COALESCE(s.direccion, '')::text AS direccion_entrega,
      COALESCE(ppcr.id_riel::text, '') AS riel,
      COALESCE(pp.observaciones, '')::text AS observaciones,
      COALESCE(c.nombre, 'Cava Principal')::text AS cava_nombre,
      ${SQL_PUESTO_LOGISTICO} AS puesto_turno,
      (ppel.fecha_registro + ppel.hora_registro) AS registro_asignacion,
      ppel.id AS id_ppel,
      ppel.fecha_programacion_despacho::date::text AS fecha_prog_iso
    FROM trazabilidad_proceso.parte_producto_cava_riel ppcr
    JOIN trazabilidad_proceso.parte_producto pp
      ON pp.id = ppcr.id_parte_producto
     AND pp.id_producto::text = ppcr.id_producto::text
    JOIN trazabilidad_proceso.tipo_parte_producto tpp
      ON tpp.id = pp.id_tipo_parte_producto
     AND TRIM(tpp.nombre) IN ${TIPOS_SUBPRODUCTO}
    JOIN trazabilidad_proceso.producto p
      ON p.id::text = pp.id_producto::text
    JOIN trazabilidad_proceso.producto_empresa pe
      ON pe.id_producto::text = p.id::text
     AND pe.activo = true
    JOIN organizaciones.empresa e3
      ON e3.id = pe.id_empresa
    JOIN trazabilidad_proceso.parte_producto_empresa ppe
      ON ppe.id_producto::text = pp.id_producto::text
     AND ppe.id_parte_producto = pp.id
    JOIN trazabilidad_proceso.parte_producto_empresa_local ppel
      ON ppel.id_parte_producto_empresa = ppe.id
    JOIN organizaciones.sucursal s
      ON s.id = ppel.id_local
    LEFT JOIN trazabilidad_proceso.destino de
      ON de.id = s.id_destino
    LEFT JOIN trazabilidad_proceso.cava c
      ON c.id = ppcr.id_cava
    WHERE ppcr.fecha_salida IS NULL
      AND ${whereFecha}
    ORDER BY ppel.fecha_programacion_despacho DESC, ppcr.fecha_ingreso DESC
    LIMIT 80000
  `;
  const params = [fechaOp];
  if (modo === 'isodow') params.push(PROGRAMACION_REZAGO_DAYS);
  const { rows } = await query(sql, params);
  await ajustarRegistroAsignacionPorAuditoria(rows);
  return rows.map((r) => mapFilaDespachoCavaMatrix(r));
}

/**
 * Despachos programados ERP (orden de despacho / vehículo / fecha_despacho_planta).
 * Equiv. vw_producto_vendido_colbeef — fuente alternativa SIRT_DESPACHOS_FUENTE=erp
 */
async function fetchDespachosProgramadosColbeefRows(range = {}) {
  const from = normDate(range.from);
  const to = normDate(range.to);
  const sql = `
    SELECT
      v.fecha_despacho_planta,
      v.propietario,
      v.cliente,
      v.orden_despacho,
      v.placa_vehiculo,
      v.descripcion_productos,
      v.categoria,
      v.lote_interno,
      v.sum AS peso
    FROM (${DESPACHOS_COLBEEF_GROUPED_FILTERED_SQL}) v
    WHERE v.categoria = 'SUBPRODUCTOS'
    ORDER BY v.fecha_despacho_planta DESC, v.orden_despacho, v.lote_interno
    LIMIT 80000
  `;
  const { rows } = await query(sql, [SALIDAS_CAVA_LOOKBACK_DAYS, from, to]);
  const out = [];
  rows.forEach((r) => {
    const row = filaDespachoDesdeColbeef(r);
    if (row) out.push(row);
  });
  return out;
}

/**
 * Consulta 1 — Despachos_Cavas del gestor.
 * programado (defecto): en cava + turno ISODOW de la fecha operación (+ rezago)
 * erp: despacho_desposte · riel: solo fecha_salida física
 */
export async function fetchDespachosCavasRows(range = {}) {
  const fuente = String(process.env.SIRT_DESPACHOS_FUENTE || 'programado').toLowerCase();
  if (fuente === 'riel' || fuente === 'cava_riel') {
    return fetchDespachosCavaRielRows(range);
  }
  if (fuente === 'erp' || fuente === 'colbeef') {
    return fetchDespachosProgramadosColbeefRows(range);
  }
  return fetchDespachosProgramadosCavaRows(range);
}

/** Payload listo para API/RPC — productos en cava. */
export async function consultarEnCavaDesdeSirt(range = {}) {
  const from = normDate(range.from);
  const to = normDate(range.to);
  const filas = await fetchEstadoCavasRows({ stockActual: true });
  return {
    success: true,
    modo: 'stock-actual',
    desde: from,
    hasta: to,
    lookbackDias: from && to ? null : CAVA_LOOKBACK_DAYS,
    totalFilas: filas.length,
    filas: filas.map(estadoCavaRowToDto),
  };
}

/** Payload listo para API/RPC — salidas de cava. */
export async function consultarSalidasCavaDesdeSirt(range = {}) {
  const from = normDate(range.from) || normDate(range.date);
  const to = normDate(range.to) || normDate(range.date);
  const fechaOp = from || normDate(range.date) || hoyIso();
  const filas = await fetchDespachosCavasRows({ from: fechaOp, to: fechaOp, date: range.date });
  const turno = detectarTurnoPorFechaISO(fechaOp);
  const fuente = String(process.env.SIRT_DESPACHOS_FUENTE || 'programado').toLowerCase();
  const modoTurnoIsodow = fuente === 'programado';
  return {
    success: true,
    modo: modoTurnoIsodow ? 'turno-isodow' : from && to ? 'fecha' : 'lookback',
    desde: fechaOp,
    hasta: to || fechaOp,
    fechaConsulta: fechaOp,
    turnoOperacion: turno,
    rezagoDias: modoTurnoIsodow ? PROGRAMACION_REZAGO_DAYS : null,
    lookbackDias: modoTurnoIsodow ? null : from && to ? null : SALIDAS_CAVA_LOOKBACK_DAYS,
    totalFilas: filas.length,
    filas: filas.map(despachoCavaRowToDto),
  };
}
