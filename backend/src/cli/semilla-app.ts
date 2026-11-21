/**
 * Datos de DESARROLLO para visualizar la app móvil (no ejecutar en producción).
 * Se corre DESPUÉS de `semilla:masiva` y solo agrega datos encima de lo que ya existe.
 *
 *   npm run build && npm run semilla:app      # agrega los datos
 *   npm run semilla:app -- --limpiar          # borra solo lo que agregó este script
 *
 * Qué hace:
 *  1. Mongo: amplía el catálogo de ejercicios (con descripción) y agrega plantillas de rutina.
 *  2. Crea 12 socios-cliente de demostración (cliente01@gymhub.dev … cliente12@gymhub.dev,
 *     contraseña Socio#2026) con historial completo: membresías (vigente, por vencer y vencida
 *     para ver los colores), asistencias, dos rutinas con versiones en Mongo, sesiones con cargas
 *     progresivas, ficha de salud, Health Connect de 120 días y notificaciones.
 *  3. Extiende hasta hoy la actividad de los socios con app que venían asistiendo
 *     (la semilla masiva quedó congelada en la fecha en que se corrió).
 *  4. Asigna rutina (SQL + contenido en Mongo) y sesiones a los socios con app y membresía
 *     vigente que no tenían rutina, para que la pantalla de rutina y progreso no salgan vacías.
 *  5. Extiende hasta ayer los datos de Health Connect de quien ya sincronizaba.
 *
 * Todo queda registrado en Mongo (`semilla_meta`, documento `semilla_app`) para --limpiar.
 */
import { Logger, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import bcrypt from 'bcryptjs';
import { type Collection, ObjectId } from 'mongodb';
import { randomBytes, randomUUID } from 'node:crypto';
import { CryptoModule } from '../common/crypto/crypto.module.js';
import { EncryptionService, normalizarCorreo, normalizarTelefono } from '../common/crypto/encryption.service.js';
import { aFecha, aISO, diferenciaDias, hoyISO, sumarDias } from '../common/utils/fechas.js';
import { MongoModule } from '../mongo/mongo.module.js';
import { type BloqueDoc, type EjercicioDoc, MongoService } from '../mongo/mongo.service.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';

@Module({ imports: [ConfigModule.forRoot({ isGlobal: true }), PrismaModule, CryptoModule, MongoModule] })
class SemillaAppModule {}

const log = new Logger('SemillaApp');
const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  }),
);
const HOY = hoyISO();
const AYER = sumarDias(HOY, -1);
const AHORA = new Date();
const INICIO_OPERACION = '2026-01-05';
const PASSWORD_APP = 'Socio#2026';
const LOTE = 200;

// ---------------------------------------------------------------------------
// Utilidades (aleatoriedad reproducible y fechas locales UTC-6)
// ---------------------------------------------------------------------------
let estadoRnd = Number(args.semilla ?? 4242) >>> 0;
function rnd(): number {
  estadoRnd = (estadoRnd + 0x6d2b79f5) | 0;
  let t = Math.imul(estadoRnd ^ (estadoRnd >>> 15), 1 | estadoRnd);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const entero = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const prob = (p: number) => rnd() < p;
const elegir = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const pad = (n: number) => String(n).padStart(2, '0');
const local = (iso: string, h: number, m: number, s = 0) => new Date(`${iso}T${pad(h)}:${pad(m)}:${pad(s)}-06:00`);
const masMinutos = (d: Date, min: number) => new Date(d.getTime() + min * 60_000);
const diaSemana = (iso: string) => ((aFecha(iso).getUTCDay() + 6) % 7) + 1; // 1 = lunes
const diaLocal = (d: Date) => new Date(d.getTime() - 6 * 3_600_000).toISOString().slice(0, 10);
const maxISO = (...xs: string[]) => xs.sort().pop()!;
const lotes = <T>(xs: T[], n = LOTE) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));
const HORA_ACTUAL = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', hour: 'numeric', hourCycle: 'h23' }).format(AHORA));
const FACTOR_DIA = [0, 1.18, 1.12, 1.08, 1.02, 0.9, 0.62, 0.3];

async function crearMuchos(modelo: { createMany: (a: { data: never[] }) => Promise<unknown> }, filas: object[]) {
  for (const lote of lotes(filas)) await modelo.createMany({ data: lote as never[] });
}

// ---------------------------------------------------------------------------
// Catálogo de Mongo
// ---------------------------------------------------------------------------
type EjNuevo = [nombre: string, grupo: string, equipo: string, descripcion: string, contraindicaciones: string[]];
const EJERCICIOS_NUEVOS: EjNuevo[] = [
  ['Zancadas alternas', 'piernas', 'Mancuernas', 'Paso largo al frente, rodilla trasera cerca del piso, torso erguido.', ['evitar_rodilla']],
  ['Curl femoral acostado', 'isquiotibiales', 'Máquina', 'Flexionar rodillas sin despegar la cadera del banco.', []],
  ['Elevación de talones de pie', 'pantorrilla', 'Máquina', 'Subir en puntas con pausa arriba de 1 segundo.', []],
  ['Peso muerto convencional', 'espalda', 'Barra olímpica', 'Barra pegada a las piernas, espalda neutra, empujar el piso.', ['evitar_lumbar', 'sin_carga_axial']],
  ['Press inclinado con mancuernas', 'pecho', 'Mancuernas y banco', 'Banco a 30°, bajar controlado hasta la línea del pecho.', ['evitar_hombro']],
  ['Aperturas en máquina', 'pecho', 'Máquina pec deck', 'Codos ligeramente flexionados, juntar al frente sin chocar.', []],
  ['Fondos en banco', 'brazos', 'Banco', 'Bajar hasta 90° de codo, hombros lejos de las orejas.', ['evitar_hombro']],
  ['Dominadas asistidas', 'espalda', 'Máquina asistida', 'Llevar el pecho a la barra, bajar completo y controlado.', []],
  ['Remo en polea baja', 'espalda', 'Polea baja', 'Jalar al ombligo juntando escápulas, sin balancear el torso.', []],
  ['Face pull', 'hombro', 'Polea alta con cuerda', 'Jalar la cuerda a la cara abriendo los codos; salud de hombro.', []],
  ['Press Arnold', 'hombro', 'Mancuernas', 'Girar las palmas al subir; sentado y con abdomen firme.', ['evitar_hombro']],
  ['Curl martillo', 'brazos', 'Mancuernas', 'Palmas enfrentadas, codos fijos a los costados.', []],
  ['Press francés', 'brazos', 'Barra Z', 'Bajar la barra a la frente moviendo solo los codos.', []],
  ['Crunch en polea', 'core', 'Polea alta', 'Flexionar el tronco llevando los codos a las rodillas.', ['evitar_lumbar']],
  ['Dead bug', 'core', 'Ninguno', 'Espalda baja pegada al piso, extender brazo y pierna contrarios.', []],
  ['Plancha lateral', 'core', 'Ninguno', 'Cadera alta y alineada; 30 segundos por lado.', ['evitar_hombro']],
  ['Burpees', 'cardio', 'Ninguno', 'Plancha, lagartija y salto; ritmo constante.', ['sin_impacto', 'sin_saltos', 'evitar_rodilla']],
  ['Escaladora', 'cardio', 'Máquina escaladora', 'Ritmo moderado sin apoyarse en los pasamanos.', []],
  ['Cuerda para saltar', 'cardio', 'Cuerda', 'Saltos cortos sobre la punta de los pies.', ['sin_impacto', 'sin_saltos']],
  ['Kettlebell swing', 'gluteos', 'Kettlebell', 'Impulso de cadera, brazos relajados, la pesa sube a la altura del pecho.', ['evitar_lumbar']],
  ['Patada de glúteo en polea', 'gluteos', 'Polea baja', 'Extender la cadera sin arquear la espalda.', []],
  ['Abducción de cadera en máquina', 'gluteos', 'Máquina', 'Abrir las piernas con control y pausa al final.', []],
  ['Estiramiento de espalda (postura del niño)', 'estiramiento', 'Tapete', 'Glúteos a los talones, brazos al frente; respirar profundo.', []],
  ['Estiramiento de cadera (figura 4)', 'estiramiento', 'Tapete', 'Tobillo sobre la rodilla contraria, acercar la pierna al pecho.', []],
  ['Liberación con foam roller', 'estiramiento', 'Foam roller', 'Rodar lento sobre cuádriceps, glúteo y espalda alta.', []],
];

type E = [string, number, string, number]; // nombre, series, repeticiones, descanso
type Nivel = 'principiante' | 'intermedio' | 'avanzado';
const PLANTILLAS_NUEVAS: { nombre: string; objetivo: string; nivel: Nivel; dias: number; descripcion: string; bloques: [string, E[]][] }[] = [
  {
    nombre: 'Push / Pull / Legs · Intermedio', objetivo: 'ganar_masa', nivel: 'intermedio', dias: 5,
    descripcion: 'Empuje, jalón y pierna en días alternos con volumen alto.',
    bloques: [
      ['calentamiento', [['Movilidad articular', 1, '6 min', 0], ['Escaladora', 1, '5 min', 0]]],
      ['fuerza', [['Press inclinado con mancuernas', 4, '10', 90], ['Dominadas asistidas', 4, '8', 90], ['Remo en polea baja', 3, '12', 75], ['Zancadas alternas', 3, '12', 75], ['Curl femoral acostado', 3, '12', 60], ['Press francés', 3, '12', 60]]],
      ['estiramiento', [['Estiramiento de pectoral', 1, '45 s', 0], ['Estiramiento de cadera (figura 4)', 1, '45 s', 0]]],
    ],
  },
  {
    nombre: 'HIIT metabólico · Avanzado', objetivo: 'perder_peso', nivel: 'avanzado', dias: 4,
    descripcion: 'Intervalos de alta intensidad combinados con fuerza en circuito.',
    bloques: [
      ['calentamiento', [['Cuerda para saltar', 1, '5 min', 0], ['Movilidad articular', 1, '4 min', 0]]],
      ['cardio', [['Burpees', 5, '40 s', 20], ['Remo en ergómetro', 4, '1 min fuerte', 30]]],
      ['fuerza', [['Kettlebell swing', 4, '15', 45], ['Sentadilla goblet', 4, '12', 45], ['Lagartijas', 4, '15', 45], ['Abdominales bicicleta', 3, '20', 30]]],
      ['estiramiento', [['Liberación con foam roller', 1, '5 min', 0]]],
    ],
  },
  {
    nombre: 'Core y postura', objetivo: 'salud_general', nivel: 'principiante', dias: 3,
    descripcion: 'Estabilidad del tronco y corrección postural para oficina.',
    bloques: [
      ['calentamiento', [['Caminata en caminadora', 1, '8 min', 0]]],
      ['fuerza', [['Dead bug', 3, '10 por lado', 45], ['Face pull', 3, '15', 45], ['Remo en polea baja', 3, '12', 60], ['Puente de glúteo', 3, '15', 45], ['Plancha', 3, '30 s', 45]]],
      ['estiramiento', [['Estiramiento de espalda (postura del niño)', 1, '60 s', 0], ['Estiramiento de pectoral', 1, '45 s', 0]]],
    ],
  },
  {
    nombre: 'Espalda sana', objetivo: 'rehabilitacion', nivel: 'principiante', dias: 3,
    descripcion: 'Sin carga axial ni flexión lumbar. Fortalece glúteo y core profundo.',
    bloques: [
      ['calentamiento', [['Bicicleta estática', 1, '10 min suave', 0]]],
      ['fuerza', [['Dead bug', 3, '8 por lado', 45], ['Puente de glúteo', 3, '12', 60], ['Jalón al pecho', 3, '12', 60], ['Abducción de cadera en máquina', 3, '15', 45], ['Elevación de talones de pie', 3, '15', 45]]],
      ['estiramiento', [['Estiramiento de espalda (postura del niño)', 1, '60 s', 0], ['Estiramiento de cadera (figura 4)', 1, '60 s', 0]]],
    ],
  },
  {
    nombre: 'Principiante en máquinas', objetivo: 'salud_general', nivel: 'principiante', dias: 3,
    descripcion: 'Primeras semanas: técnica en máquinas guiadas y cardio suave.',
    bloques: [
      ['calentamiento', [['Elíptica', 1, '8 min', 0]]],
      ['fuerza', [['Prensa de piernas', 3, '12', 75], ['Aperturas en máquina', 3, '12', 60], ['Jalón al pecho', 3, '12', 60], ['Curl femoral acostado', 3, '12', 60], ['Plancha', 3, '20 s', 45]]],
      ['cardio', [['Bicicleta estática', 1, '12 min', 0]]],
      ['estiramiento', [['Estiramiento de isquiotibiales', 1, '45 s', 0]]],
    ],
  },
  {
    nombre: 'Resistencia avanzada', objetivo: 'resistencia', nivel: 'avanzado', dias: 5,
    descripcion: 'Bloques largos de cardio y fuerza-resistencia en superseries.',
    bloques: [
      ['calentamiento', [['Movilidad articular', 1, '5 min', 0]]],
      ['cardio', [['Escaladora', 1, '15 min', 0], ['Remo en ergómetro', 1, '12 min', 0], ['Caminata en caminadora', 1, '15 min inclinada', 0]]],
      ['fuerza', [['Zancadas alternas', 3, '20', 45], ['Remo en polea baja', 3, '15', 45], ['Plancha lateral', 3, '40 s', 30]]],
      ['estiramiento', [['Liberación con foam roller', 1, '6 min', 0]]],
    ],
  },
  {
    nombre: 'Tren superior · Tonificación', objetivo: 'tonificar', nivel: 'intermedio', dias: 3,
    descripcion: 'Brazos, hombro y espalda con cargas moderadas y repeticiones altas.',
    bloques: [
      ['calentamiento', [['Elíptica', 1, '6 min', 0]]],
      ['fuerza', [['Remo con mancuerna', 3, '15', 45], ['Elevaciones laterales', 3, '15', 45], ['Curl martillo', 3, '15', 45], ['Extensión de tríceps en polea', 3, '15', 45], ['Face pull', 3, '15', 45], ['Crunch en polea', 3, '15', 45]]],
      ['estiramiento', [['Estiramiento de pectoral', 1, '45 s', 0]]],
    ],
  },
  {
    nombre: 'Glúteo avanzado', objetivo: 'tonificar', nivel: 'avanzado', dias: 4,
    descripcion: 'Alto volumen de glúteo con progresión de cargas pesadas.',
    bloques: [
      ['calentamiento', [['Caminata en caminadora', 1, '8 min inclinada', 0]]],
      ['fuerza', [['Hip thrust con barra', 5, '8', 120], ['Peso muerto rumano', 4, '10', 90], ['Patada de glúteo en polea', 3, '15', 45], ['Abducción de cadera en máquina', 4, '20', 45], ['Kettlebell swing', 3, '15', 60]]],
      ['estiramiento', [['Estiramiento de cadera (figura 4)', 1, '60 s', 0]]],
    ],
  },
];

/** Rango de carga (kg) por grupo muscular para estimar pesos realistas. */
const GRUPOS_CARGA: Record<string, [number, number]> = {
  piernas: [20, 100], gluteos: [20, 90], isquiotibiales: [15, 60], pantorrilla: [20, 80],
  pecho: [12, 70], espalda: [15, 70], hombro: [6, 30], brazos: [6, 25],
};

// ---------------------------------------------------------------------------
// Clientes de demostración
// ---------------------------------------------------------------------------
interface Persona {
  nombre: string;
  sexo: 'M' | 'F';
  nacimiento: string;
  objetivo: string;
  frec: number; // visitas por semana
  adherencia: number; // probabilidad de registrar la sesión en la app al asistir
  estado: 'vigente' | 'por_vencer' | 'vencida' | 'nuevo';
  plan: 30 | 90 | 365;
  hc: boolean;
  restr: string[];
  sede: 0 | 1;
  hora: number;
}
const PERSONAS: Persona[] = [
  { nombre: 'Ana Sofía Ramírez Torres', sexo: 'F', nacimiento: '1996-04-12', objetivo: 'perder_peso', frec: 4, adherencia: 0.9, estado: 'vigente', plan: 90, hc: true, restr: [], sede: 0, hora: 7 },
  { nombre: 'Diego Hernández Luna', sexo: 'M', nacimiento: '1993-09-03', objetivo: 'ganar_masa', frec: 5, adherencia: 0.95, estado: 'vigente', plan: 365, hc: true, restr: [], sede: 0, hora: 18 },
  { nombre: 'Valeria Castillo Núñez', sexo: 'F', nacimiento: '2000-01-27', objetivo: 'tonificar', frec: 3.2, adherencia: 0.85, estado: 'por_vencer', plan: 30, hc: true, restr: [], sede: 1, hora: 19 },
  { nombre: 'Jorge Mendoza Ríos', sexo: 'M', nacimiento: '1978-06-15', objetivo: 'salud_general', frec: 2.6, adherencia: 0.75, estado: 'vigente', plan: 90, hc: false, restr: ['evitar_lumbar'], sede: 0, hora: 6 },
  { nombre: 'Camila Ortega Vargas', sexo: 'F', nacimiento: '1998-11-08', objetivo: 'resistencia', frec: 4.2, adherencia: 0.9, estado: 'vigente', plan: 90, hc: true, restr: [], sede: 1, hora: 7 },
  { nombre: 'Luis Fernando Aguilar Pérez', sexo: 'M', nacimiento: '1985-02-20', objetivo: 'rehabilitacion', frec: 3, adherencia: 0.85, estado: 'vigente', plan: 30, hc: true, restr: ['evitar_rodilla', 'sin_impacto'], sede: 0, hora: 13 },
  { nombre: 'Regina Salazar Ponce', sexo: 'F', nacimiento: '1995-07-30', objetivo: 'ganar_masa', frec: 4, adherencia: 0.8, estado: 'por_vencer', plan: 90, hc: false, restr: [], sede: 1, hora: 18 },
  { nombre: 'Emiliano Rojas Cano', sexo: 'M', nacimiento: '1990-12-05', objetivo: 'perder_peso', frec: 1.8, adherencia: 0.6, estado: 'vencida', plan: 30, hc: true, restr: [], sede: 0, hora: 20 },
  { nombre: 'Mariana Delgado Fuentes', sexo: 'F', nacimiento: '1988-03-18', objetivo: 'tonificar', frec: 3.6, adherencia: 0.88, estado: 'vigente', plan: 365, hc: true, restr: ['evitar_hombro'], sede: 0, hora: 8 },
  { nombre: 'Ricardo Navarro Gil', sexo: 'M', nacimiento: '1982-08-22', objetivo: 'resistencia', frec: 3, adherencia: 0.8, estado: 'vigente', plan: 30, hc: true, restr: [], sede: 1, hora: 6 },
  { nombre: 'Paulina Estrada León', sexo: 'F', nacimiento: '2003-05-09', objetivo: 'salud_general', frec: 3, adherencia: 0.9, estado: 'nuevo', plan: 30, hc: true, restr: [], sede: 0, hora: 17 },
  { nombre: 'Sebastián Cervantes Mora', sexo: 'M', nacimiento: '1997-10-14', objetivo: 'ganar_masa', frec: 4.6, adherencia: 0.92, estado: 'vigente', plan: 90, hc: true, restr: [], sede: 1, hora: 19 },
];
const NOTAS = [
  'Preguntó por el plan anual y sus beneficios.',
  'Pidió que se le revise la técnica de sentadilla.',
  'Se le explicó cómo registrar sus cargas en la app.',
  'Comentó que quiere preparar una carrera de 10 km.',
  'Interesado en clases grupales de funcional.',
  'Quiere pagar con transferencia la próxima renovación.',
];

// ---------------------------------------------------------------------------
// Registro para --limpiar
// ---------------------------------------------------------------------------
// (La bitácora no se toca: es de solo lectura por trigger y este script no escribe en ella)
const TABLAS_RANGO = ['asistencia', 'sesion_entrenamiento', 'dato_salud', 'sincronizacion_salud', 'notificacion', 'interaccion_socio'] as const;
type TablaRango = (typeof TABLAS_RANGO)[number];
const PK: Record<TablaRango, string> = {
  asistencia: 'id_asistencia', sesion_entrenamiento: 'id_sesion', dato_salud: 'id_dato', sincronizacion_salud: 'id_sync',
  notificacion: 'id_notificacion', interaccion_socio: 'id_interaccion',
};
interface CorridaApp {
  fecha: Date;
  clientes: number[];
  rutinas: number[];
  socios_tocados: number[];
  ejercicios: ObjectId[];
  plantillas: ObjectId[];
  rangos: Partial<Record<TablaRango, [string, string]>>;
  riesgos_resueltos: { id: number; estado: string; cerrado_en: Date | null }[];
}
interface MetaSemilla {
  _id: string;
  corridas: CorridaApp[];
}

async function maximos(prisma: PrismaService): Promise<Record<TablaRango, string>> {
  const r = {} as Record<TablaRango, string>;
  for (const t of TABLAS_RANGO) {
    const filas = await prisma.$queryRawUnsafe<{ m: bigint | number | null }[]>(`SELECT MAX(${PK[t]}) AS m FROM ${t}`);
    r[t] = String(filas[0]?.m ?? 0);
  }
  return r;
}

// ---------------------------------------------------------------------------
// Principal
// ---------------------------------------------------------------------------
async function main() {
  const app = await NestFactory.createApplicationContext(SemillaAppModule, { logger: ['log', 'error', 'warn'] });
  const prisma = app.get(PrismaService);
  const crypto = app.get(EncryptionService);
  const mongo = app.get(MongoService);
  const meta = mongo.db.collection<MetaSemilla>('semilla_meta');
  try {
    if (args.limpiar) return await limpiar(prisma, mongo, meta);
    const antes = await maximos(prisma);
    const corrida: CorridaApp = { fecha: new Date(), clientes: [], rutinas: [], socios_tocados: [], ejercicios: [], plantillas: [], rangos: {}, riesgos_resueltos: [] };
    try {
      await generar(prisma, crypto, mongo, corrida);
    } finally {
      // Aun si falla a la mitad, se registra lo creado para poder limpiarlo
      const despues = await maximos(prisma);
      for (const t of TABLAS_RANGO) if (despues[t] !== antes[t]) corrida.rangos[t] = [antes[t], despues[t]];
      corrida.socios_tocados = [...new Set(corrida.socios_tocados)];
      await meta.updateOne({ _id: 'semilla_app' }, { $push: { corridas: corrida } }, { upsert: true });
    }
  } finally {
    await app.close();
  }
}

interface PlantillaSim { _id: ObjectId; nombre: string; objetivo: string; dias: number; bloques: BloqueDoc[]; contraindicaciones: Set<string> }
interface VersionSim { numero: number; desde: string; bloques: BloqueDoc[]; motivo: string | null; id?: number; idContenido?: ObjectId }

async function generar(prisma: PrismaService, crypto: EncryptionService, mongo: MongoService, corrida: CorridaApp) {
  const t0 = Date.now();
  const admin = await prisma.usuario.findFirst({ where: { es_admin_general: true }, orderBy: { id_usuario: 'asc' } });
  if (!admin) throw new Error('No hay administrador: aplica primero database/sqlserver/seed_dev.sql.');
  const personal = await prisma.usuario.findMany({ where: { activo: true }, include: { sedes: true } });
  const deRol = (rol: number, sede: number) => personal.filter((p) => p.id_rol === rol && p.sedes.some((s) => s.id_sede === sede)).map((p) => p.id_usuario);
  const recepcion = (sede: number) => {
    const r = deRol(2, sede);
    return r.length ? elegir(r) : admin.id_usuario;
  };
  const entrenador = (sede: number) => {
    const e = deRol(3, sede);
    const todos = personal.filter((p) => p.id_rol === 3).map((p) => p.id_usuario);
    return e.length ? elegir(e) : todos.length ? elegir(todos) : admin.id_usuario;
  };
  const sedes = (await prisma.sede.findMany({ where: { activa: true }, orderBy: { id_sede: 'asc' } })).map((s) => s.id_sede);
  const aviso = await prisma.avisoPrivacidad.findFirst({ orderBy: { vigente_desde: 'desc' } });
  if (!aviso) throw new Error('No hay aviso de privacidad.');
  const cfgRiesgo = await prisma.configRiesgo.findFirst({ where: { id_sede: null } });
  const diasAviso = cfgRiesgo?.dias_aviso_vencimiento ?? 7;
  const planes = (await prisma.planMembresia.findMany({ where: { activo: true }, orderBy: { duracion_dias: 'asc' } })).map((p) => ({ id_plan: p.id_plan, nombre: p.nombre, duracion_dias: p.duracion_dias, precio: Number(p.precio) }));
  const planDe = (dias: number) => planes.find((p) => p.duracion_dias === dias) ?? planes[0]!;

  // =========================================================================
  // 1. Catálogo de Mongo
  // =========================================================================
  const sinAcento = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
  const catalogo = await mongo.ejercicios.find().toArray();
  const porNombre = new Map<string, EjercicioDoc>(catalogo.map((e) => [sinAcento(e.nombre), e]));
  for (const [nombre, grupo_muscular, equipo, descripcion, contraindicaciones] of EJERCICIOS_NUEVOS) {
    if (porNombre.has(sinAcento(nombre))) continue;
    const doc = { _id: new ObjectId(), nombre, grupo_muscular, equipo, descripcion, media_url: null, media_tipo: null, contraindicaciones, activo: true, creado_por: admin.id_usuario, creado_en: new Date(), actualizado_en: new Date(), semilla: true };
    await mongo.ejercicios.insertOne(doc);
    porNombre.set(sinAcento(nombre), doc);
    corrida.ejercicios.push(doc._id);
  }
  const ej = (nombre: string) => {
    const e = porNombre.get(sinAcento(nombre));
    if (!e) throw new Error(`Falta el ejercicio "${nombre}" en el catálogo. Corre primero database/mongodb/gymhub_rutinas.js y semilla:masiva.`);
    return e;
  };
  const porId = new Map<string, EjercicioDoc>([...porNombre.values()].map((e) => [e._id.toHexString(), e]));

  for (const p of PLANTILLAS_NUEVAS) {
    if (await mongo.plantillas.findOne({ nombre: p.nombre }, { collation: { locale: 'es', strength: 1 } })) continue;
    const bloques: BloqueDoc[] = p.bloques.map(([tipo, lista], i) => ({
      tipo,
      orden: i + 1,
      ejercicios: lista.map(([nombre, series, repeticiones, descanso_seg]) => ({ id_ejercicio: ej(nombre)._id, nombre: ej(nombre).nombre, series, repeticiones, descanso_seg, notas: null })),
    }));
    const creado = local(sumarDias(HOY, -entero(150, 200)), 9, 0);
    const doc = { _id: new ObjectId(), nombre: p.nombre, objetivo: p.objetivo, nivel: p.nivel, descripcion: p.descripcion, dias_semana: p.dias, bloques, activa: true, duplicada_de: null, creado_por: entrenador(sedes[0]!), creado_en: creado, actualizado_en: creado, semilla: true };
    await mongo.plantillas.insertOne(doc);
    corrida.plantillas.push(doc._id);
  }
  // Plantillas utilizables: activas y sin nombres de prueba (p. ej. "Fuerza principiante 65383")
  const plantillas: PlantillaSim[] = (await mongo.plantillas.find({ activa: true }).toArray())
    .filter((p) => !/\d{4,}/.test(p.nombre))
    .map((p) => ({
      _id: p._id,
      nombre: p.nombre,
      objetivo: p.objetivo,
      dias: p.dias_semana ?? 3,
      bloques: p.bloques,
      contraindicaciones: new Set(p.bloques.flatMap((b) => b.ejercicios.flatMap((x) => porId.get(String(x.id_ejercicio))?.contraindicaciones ?? []))),
    }));
  log.log(`Catálogo Mongo: ${porNombre.size} ejercicios (+${corrida.ejercicios.length}), ${plantillas.length} plantillas utilizables (+${corrida.plantillas.length}).`);

  const elegirPlantilla = (objetivo: string | null, restr: string[], excluir?: ObjectId) => {
    const compatibles = plantillas.filter((p) => ![...p.contraindicaciones].some((c) => restr.includes(c)) && (!excluir || !p._id.equals(excluir)));
    const deObjetivo = compatibles.filter((p) => p.objetivo === objetivo);
    return elegir(deObjetivo.length ? deObjetivo : compatibles.length ? compatibles : plantillas);
  };

  /** Ajuste de una versión de rutina: devuelve bloques nuevos y el motivo. */
  const ajustar = (bloques: BloqueDoc[], restr: string[]): { bloques: BloqueDoc[]; motivo: string } => {
    const tipo = entero(0, 2);
    if (tipo === 0) {
      return { motivo: 'Aumento de series en el bloque de fuerza por buena adherencia', bloques: bloques.map((b) => (b.tipo !== 'fuerza' ? b : { ...b, ejercicios: b.ejercicios.map((e) => ({ ...e, series: Math.min(6, e.series + 1) })) })) };
    }
    if (tipo === 1) {
      return {
        motivo: 'Progresión: menos repeticiones y más carga',
        bloques: bloques.map((b) => (b.tipo !== 'fuerza' ? b : { ...b, ejercicios: b.ejercicios.map((e) => { const n = Number.parseInt(e.repeticiones, 10); return /^\d+$/.test(e.repeticiones) && n > 6 ? { ...e, repeticiones: String(n - 2), descanso_seg: Math.min(180, e.descanso_seg + 15) } : e; }) })),
      };
    }
    const extra = ['Plancha lateral', 'Dead bug', 'Face pull'].map(ej).find((x) => !x.contraindicaciones.some((c) => restr.includes(c)) && !bloques.some((b) => b.ejercicios.some((e) => String(e.id_ejercicio) === x._id.toHexString())));
    if (!extra) return ajustar(bloques, restr);
    return {
      motivo: `Se agrega "${extra.nombre}" para trabajar estabilidad`,
      bloques: bloques.map((b, i) => (i !== bloques.findIndex((x) => x.tipo === 'fuerza') ? b : { ...b, ejercicios: [...b.ejercicios, { id_ejercicio: extra._id, nombre: extra.nombre, series: 3, repeticiones: extra.grupo_muscular === 'core' ? '30 s' : '15', descanso_seg: 45, notas: null }] })),
    };
  };

  const contenidos: Record<string, unknown>[] = [];
  const sesiones: object[] = [];
  const notificaciones: object[] = [];
  const interacciones: object[] = [];

  /** Crea rutina + versiones (SQL) y registra el contenido inmutable para Mongo. */
  const crearRutina = async (idSocio: number, sede: number, plantilla: PlantillaSim, inicio: string, fin: string | null, versiones: VersionSim[], estado: 'vigente' | 'reemplazada', notificar: (d: string) => boolean) => {
    const idEnt = entrenador(sede);
    const rutina = await prisma.rutinaAsignada.create({
      data: { id_socio: idSocio, plantilla_mongo_id: plantilla._id.toHexString(), id_entrenador: idEnt, estado, sesiones_planeadas_semana: plantilla.dias, fecha_inicio: aFecha(inicio), fecha_fin: fin ? aFecha(fin) : null, creada_en: local(inicio, 10, entero(0, 59)) },
    });
    corrida.rutinas.push(rutina.id_rutina);
    for (const v of versiones) {
      v.idContenido = new ObjectId();
      const rv = await prisma.rutinaVersion.create({ data: { id_rutina: rutina.id_rutina, numero_version: v.numero, contenido_mongo_id: v.idContenido.toHexString(), motivo: v.motivo, autor: idEnt, fecha: local(v.desde, 10, 30) } });
      v.id = rv.id_version;
      contenidos.push({ _id: v.idContenido, id_rutina: rutina.id_rutina, numero_version: v.numero, id_socio: idSocio, id_plantilla: plantilla._id, nombre_plantilla: plantilla.nombre, bloques: v.bloques, autor: idEnt, creado_en: local(v.desde, 10, 30), semilla: true, semilla_app: true });
      interacciones.push({ id_socio: idSocio, tipo: 'cambio_rutina', descripcion: v.numero === 1 ? `Rutina "${plantilla.nombre}" asignada desde el ${v.desde}.` : `Rutina ajustada (versión ${v.numero}): ${v.motivo}`, id_usuario: idEnt, fecha: local(v.desde, 10, 30) });
      if (notificar(v.desde)) {
        notificaciones.push(notif(idSocio, null, 'rutina', 'rutina', v.numero === 1 ? 'Tienes una nueva rutina' : 'Tu rutina se actualizó', v.numero === 1 ? `Tu entrenador te asignó la rutina "${plantilla.nombre}". Ábrela en la app.` : `Tu entrenador ajustó tu rutina: ${v.motivo}`, local(v.desde, 10, 31)));
      }
    }
    return rutina.id_rutina;
  };

  /** Sesión de entrenamiento realista con cargas que progresan con las semanas. */
  const crearSesion = (idSocio: number, idRutina: number, v: VersionSim, llegada: Date, semanas: number, sexo: 'M' | 'F' | null, hc: boolean, adherenciaCompleta = 0.93) => {
    const bloquesTrabajo = v.bloques.filter((b) => b.tipo !== 'calentamiento' && b.tipo !== 'estiramiento');
    const lista = (bloquesTrabajo.length ? bloquesTrabajo : v.bloques).flatMap((b) => b.ejercicios);
    const factorSexo = sexo === 'M' ? 0.55 : sexo === 'F' ? 0.35 : 0.45;
    const realizados = lista.map((e) => {
      const grupo = porId.get(String(e.id_ejercicio))?.grupo_muscular ?? '';
      const rango = GRUPOS_CARGA[grupo];
      const base = rango ? rango[0] + (rango[1] - rango[0]) * factorSexo : 0;
      const carga = rango ? Math.max(2.5, Math.round((base * (1 + Math.min(0.45, semanas * 0.022)) + entero(-1, 1) * 2.5) / 2.5) * 2.5) : undefined;
      const reps = Number.parseInt(e.repeticiones, 10) || 12;
      const conReps = /^\d+(-\d+)?$/.test(e.repeticiones);
      return {
        id_ejercicio: String(e.id_ejercicio),
        nombre: e.nombre,
        series: Array.from({ length: e.series }, (_, i) => ({
          ...(conReps ? { repeticiones: Math.max(1, reps - (i === e.series - 1 && prob(0.3) ? entero(1, 3) : 0)) } : { duracion: e.repeticiones }),
          ...(carga ? { carga_kg: carga } : {}),
          completada: !(i === e.series - 1 && prob(0.07)),
        })),
      };
    });
    const inicio = masMinutos(llegada, entero(3, 10));
    const dur = entero(40, 80);
    const fin = masMinutos(inicio, dur);
    if (fin > AHORA) return;
    sesiones.push({
      id_socio: idSocio, id_rutina: idRutina, id_version: v.id!, uuid_cliente: randomUUID(),
      fecha_inicio: inicio, fecha_fin: fin, duracion_min: dur,
      detalle: JSON.stringify({ ejercicios: realizados }),
      calorias: Math.round(dur * (6 + rnd() * 3.5) * 100) / 100,
      fc_promedio: hc ? entero(110, 148) : null, fc_maxima: hc ? entero(150, 188) : null, pasos: hc ? entero(1500, 5500) : null,
      completada: prob(adherenciaCompleta), sincronizada_en: masMinutos(fin, entero(1, 30)),
    });
  };

  const datosSalud: object[] = [];
  const syncs: object[] = [];
  /** Health Connect diario: pasos, calorías y FC en reposo (que baja poco a poco al entrenar). */
  const healthConnect = (idSocio: number, desde: string, hasta: string, diasActivos: Set<string>, fcBase: number) => {
    let n = 0;
    for (let d = desde; d <= hasta; d = sumarDias(d, 1), n++) {
      const activo = diasActivos.has(d);
      const recibido = local(sumarDias(d, 1), 8, entero(0, 59));
      if (recibido > AHORA) continue;
      const finDia = local(d, 23, 59, 59);
      datosSalud.push({ id_socio: idSocio, tipo: 'pasos', valor: entero(activo ? 7500 : 2500, activo ? 15500 : 9000), inicio_medicion: local(d, 0, 0), fin_medicion: finDia, recibido_en: recibido });
      datosSalud.push({ id_socio: idSocio, tipo: 'calorias', valor: entero(activo ? 2100 : 1600, activo ? 3200 : 2300), inicio_medicion: local(d, 0, 0), fin_medicion: finDia, recibido_en: recibido });
      datosSalud.push({ id_socio: idSocio, tipo: 'frecuencia_cardiaca', valor: Math.max(52, Math.round(fcBase - n * 0.04 + entero(-3, 3))), inicio_medicion: local(d, 0, 0), fin_medicion: finDia, recibido_en: recibido });
      if (prob(0.7)) syncs.push({ id_socio: idSocio, fecha_sync: recibido, registros_recibidos: 3, exitosa: prob(0.97), detalle_error: null });
    }
  };

  // =========================================================================
  // 2. Clientes de demostración
  // =========================================================================
  const hashApp = await bcrypt.hash(PASSWORD_APP, 12);
  const existentes = await prisma.socio.findMany({ select: { correo_hash: true, telefono_hash: true } });
  const hashes = new Set(existentes.flatMap((s) => [s.correo_hash, s.telefono_hash]));
  const campanas = await prisma.campana.findMany({ where: { estado: 'enviada', programada_para: { not: null } }, orderBy: { programada_para: 'asc' } });
  const credenciales: string[] = [];

  for (const [i, p] of PERSONAS.entries()) {
    const correo = normalizarCorreo(`cliente${pad(i + 1)}@gymhub.dev`);
    if (hashes.has(crypto.hashCorreo(correo))) {
      log.warn(`${correo} ya existe; se omite.`);
      continue;
    }
    let telefono = '';
    do telefono = normalizarTelefono(`55${entero(10000000, 99999999)}`);
    while (hashes.has(crypto.hashTelefono(telefono)));
    hashes.add(crypto.hashCorreo(correo)).add(crypto.hashTelefono(telefono));
    const sede = sedes[p.sede] ?? sedes[0]!;

    // --- Membresías encadenadas hacia atrás desde el vencimiento deseado
    const planFinal = planDe(p.plan);
    const vencFinal =
      p.estado === 'por_vencer' ? sumarDias(HOY, entero(2, Math.max(2, diasAviso - 2)))
      : p.estado === 'vencida' ? sumarDias(HOY, -3)
      : p.estado === 'nuevo' ? sumarDias(HOY, 9)
      : sumarDias(HOY, entero(diasAviso + 6, Math.max(diasAviso + 8, planFinal.duracion_dias - 5)));
    const altaObjetivo = p.estado === 'nuevo' ? sumarDias(HOY, -25) : maxISO(INICIO_OPERACION, sumarDias(HOY, -entero(170, 290)));
    const mems: { plan: typeof planFinal; inicio: string; venc: string; pago: Date; metodo: 'efectivo' | 'tarjeta' | 'transferencia'; id?: number }[] = [];
    for (let venc = vencFinal, plan = planFinal; ; ) {
      const inicio = sumarDias(venc, -(plan.duracion_dias - 1));
      mems.unshift({ plan, inicio, venc, pago: new Date(0), metodo: elegir(['efectivo', 'tarjeta', 'tarjeta', 'transferencia'] as const) });
      if (inicio <= altaObjetivo || mems.length > 30) break;
      venc = sumarDias(inicio, -1);
      plan = p.plan === 365 || prob(0.75) ? planDe(30) : planDe(90);
    }
    const alta = mems[0]!.inicio;
    for (const [k, m] of mems.entries()) {
      const diaPago = k === 0 ? m.inicio : sumarDias(m.inicio, -entero(0, 3));
      m.pago = local(diaPago, Math.max(6, Math.min(21, p.hora + entero(-1, 1))), entero(0, 59));
      if (m.pago > AHORA) m.pago = masMinutos(AHORA, -entero(30, 240));
    }

    const socio = await prisma.socio.create({
      data: {
        folio: `TMP-${randomBytes(8).toString('hex')}`, id_sede: sede, nombre: p.nombre, fecha_nacimiento: aFecha(p.nacimiento),
        telefono_cifrado: crypto.cifrar(telefono), telefono_hash: crypto.hashTelefono(telefono),
        correo_cifrado: crypto.cifrar(correo), correo_hash: crypto.hashCorreo(correo),
        contacto_emergencia_cifrado: crypto.cifrarJson({ nombre: `${p.sexo === 'F' ? 'Carlos' : 'María'} ${p.nombre.split(' ').slice(-2, -1)[0]}`, parentesco: elegir(['pareja', 'madre', 'padre', 'hermana', 'hermano']), telefono: `55${entero(10000000, 99999999)}` }),
        objetivo: p.objetivo, estado: 'activo', fecha_alta: aFecha(alta), creado_por: recepcion(sede), creado_en: local(alta, Math.max(7, Math.min(20, p.hora)), entero(0, 30)),
      },
    });
    const id = socio.id_socio;
    corrida.clientes.push(id);
    corrida.socios_tocados.push(id);

    let anterior: number | null = null;
    for (const [k, m] of mems.entries()) {
      const reg = recepcion(sede);
      const mem: { id_membresia: number } = await prisma.membresia.create({ data: { id_socio: id, id_plan: m.plan.id_plan, fecha_inicio: aFecha(m.inicio), fecha_vencimiento: aFecha(m.venc), estado: 'activa', es_renovacion: k > 0, id_membresia_anterior: anterior, creada_por: reg, creada_en: m.pago } });
      m.id = mem.id_membresia;
      anterior = mem.id_membresia;
      await prisma.pago.create({ data: { folio: `TMP-${randomBytes(8).toString('hex')}`, id_socio: id, id_membresia: mem.id_membresia, id_plan: m.plan.id_plan, id_sede: sede, monto: m.plan.precio, metodo: m.metodo, referencia: m.metodo === 'tarjeta' ? `AUT-${entero(100000, 999999)}` : m.metodo === 'transferencia' ? `SPEI-${entero(10000000, 99999999)}` : null, estado: 'registrado', fecha_pago: m.pago, registrado_por: reg } });
      interacciones.push({ id_socio: id, tipo: k > 0 ? 'renovacion' : 'otro', descripcion: `${k > 0 ? 'Renovación' : 'Alta'} de membresía "${m.plan.nombre}" (${m.inicio} a ${m.venc}).`, id_usuario: reg, fecha: m.pago });
    }

    // --- Asistencias
    const visitas: { fecha: Date; dia: string; mem: number; estado: 'vigente' | 'por_vencer' }[] = [];
    const asistencias: object[] = [];
    for (let d = alta; d <= HOY; d = sumarDias(d, 1)) {
      const m = mems.find((x) => x.inicio <= d && d <= x.venc);
      if (!m) continue;
      if (!prob(Math.min(0.95, (p.frec / 7) * FACTOR_DIA[diaSemana(d)]!))) continue;
      const dia = diaSemana(d);
      const hora = dia === 6 ? entero(8, 12) : dia === 7 ? entero(9, 13) : Math.max(6, Math.min(21, p.hora + elegir([0, 0, 0, 1, -1])));
      if (d === HOY && hora >= HORA_ACTUAL) continue;
      const fecha = local(d, hora, entero(0, 59), entero(0, 59));
      const estado = diferenciaDias(d, m.venc) <= diasAviso ? 'por_vencer' : 'vigente';
      visitas.push({ fecha, dia: d, mem: m.id!, estado });
      asistencias.push({ id_socio: id, id_sede: sede, id_membresia: m.id!, fecha_hora: fecha, metodo_registro: prob(0.85) ? 'qr' : 'busqueda', estado_membresia: estado, registrado_por: recepcion(sede) });
    }
    await crearMuchos(prisma.asistencia, asistencias);

    // --- App, consentimientos, ficha de salud
    const activada = sumarDias(alta, entero(0, 2)) <= HOY ? sumarDias(alta, entero(0, 2)) : alta;
    const ultimaVisita = visitas[visitas.length - 1]?.fecha;
    await prisma.cuentaApp.create({ data: { id_socio: id, password_hash: hashApp, activada: true, activada_en: local(activada, 19, entero(0, 59)), ultimo_acceso: ultimaVisita ? masMinutos(ultimaVisita, entero(5, 120)) > AHORA ? AHORA : masMinutos(ultimaVisita, entero(5, 120)) : AHORA } });
    const consent: object[] = [
      { id_socio: id, tipo: 'aviso_privacidad', id_aviso: aviso.id_aviso, otorgado: true, fecha: local(alta, 10, 0), origen: 'crm' },
      { id_socio: id, tipo: 'datos_salud', id_aviso: aviso.id_aviso, otorgado: true, fecha: local(alta, 10, 30), origen: 'crm' },
      { id_socio: id, tipo: 'notificaciones', id_aviso: aviso.id_aviso, otorgado: true, fecha: local(activada, 19, 30), origen: 'app' },
    ];
    if (p.hc) consent.push({ id_socio: id, tipo: 'health_connect', id_aviso: aviso.id_aviso, otorgado: true, fecha: local(activada, 19, 40), origen: 'app' });
    await crearMuchos(prisma.consentimiento, consent);
    const lesiones: Record<string, string> = { evitar_rodilla: 'Condromalacia rotuliana en rodilla derecha.', evitar_lumbar: 'Hernia discal L4-L5, dolor lumbar ocasional.', evitar_hombro: 'Tendinitis del manguito rotador.', sin_impacto: 'Esguince de tobillo hace 6 meses.' };
    const datosFicha = { antecedentes: elegir([null, null, 'Asma leve.', 'Hipertensión controlada.']), lesiones: p.restr.length ? p.restr.map((r) => lesiones[r] ?? '').join(' ').trim() : null, alergias: elegir([null, 'Ninguna conocida.', 'Penicilina.']), medicamentos: null };
    const objetivoTexto = p.objetivo.replace('_', ' ');
    const fichas: object[] = [{ id_socio: id, version: 1, datos_cifrados: crypto.cifrarJson(datosFicha), nivel_actividad: elegir(['sedentario', 'bajo', 'medio'] as const), objetivo: objetivoTexto, restricciones_rutina: p.restr.length ? JSON.stringify(p.restr) : null, origen: 'crm', actualizado_por_usuario: recepcion(sede), creado_en: local(alta, 10, 35) }];
    if (diferenciaDias(alta, HOY) > 70) fichas.push({ id_socio: id, version: 2, datos_cifrados: crypto.cifrarJson({ ...datosFicha, antecedentes: datosFicha.antecedentes ?? 'Sin cambios relevantes.' }), nivel_actividad: 'medio', objetivo: objetivoTexto, restricciones_rutina: p.restr.length ? JSON.stringify(p.restr) : null, origen: 'app', actualizado_por_usuario: null, creado_en: local(sumarDias(alta, 60), 21, 10) });
    await crearMuchos(prisma.fichaSalud, fichas);

    // --- Rutinas: una anterior (reemplazada) y la vigente con 2-3 versiones
    const inicio1 = sumarDias(alta, entero(1, 3));
    const cambio = diferenciaDias(inicio1, HOY) > 80 ? sumarDias(HOY, -entero(40, 60)) : null;
    const tramos: { plantilla: PlantillaSim; inicio: string; fin: string | null; versiones: VersionSim[] }[] = [];
    const p1 = elegirPlantilla(p.objetivo, p.restr);
    tramos.push({ plantilla: p1, inicio: inicio1, fin: cambio, versiones: [] });
    if (cambio) tramos.push({ plantilla: elegirPlantilla(p.objetivo, p.restr, p1._id), inicio: cambio, fin: null, versiones: [] });
    for (const t of tramos) {
      t.versiones.push({ numero: 1, desde: t.inicio, bloques: t.plantilla.bloques, motivo: null });
      const limite = t.fin ?? sumarDias(HOY, -2);
      for (const salto of [entero(16, 24), entero(38, 50)]) {
        const desde = sumarDias(t.inicio, salto);
        if (desde > limite || (t.fin && t.versiones.length >= 2)) break;
        const previa = t.versiones[t.versiones.length - 1]!;
        const a = ajustar(previa.bloques, p.restr);
        t.versiones.push({ numero: previa.numero + 1, desde, bloques: a.bloques, motivo: a.motivo });
      }
      const idRutina = await crearRutina(id, sede, t.plantilla, t.inicio, t.fin, t.versiones, t.fin ? 'reemplazada' : 'vigente', (d) => d >= activada);
      for (const v of visitas) {
        if (v.dia < t.inicio || (t.fin && v.dia >= t.fin) || v.dia < activada || !prob(p.adherencia)) continue;
        const ver = [...t.versiones].reverse().find((x) => x.desde <= v.dia)!;
        crearSesion(id, idRutina, ver, v.fecha, diferenciaDias(alta, v.dia) / 7, p.sexo, p.hc, p.estado === 'vencida' ? 0.8 : 0.94);
      }
    }

    // --- Health Connect (120 días)
    if (p.hc) healthConnect(id, maxISO(activada, sumarDias(HOY, -120)), AYER, new Set(visitas.map((v) => v.dia)), p.sexo === 'M' ? entero(64, 72) : entero(66, 76));

    // --- Notificaciones: vencimientos, campañas y bienvenida
    for (const m of mems) {
      const d = sumarDias(m.venc, -diasAviso);
      if (d <= HOY && d >= activada) notificaciones.push(notif(id, null, 'recordatorio_vencimiento', 'vencimiento', 'Tu membresía está por vencer', `Tu membresía "${m.plan.nombre}" vence el ${m.venc}. Renueva en recepción para no perder tu progreso.`, local(d, 9, 0)));
    }
    if (p.estado === 'vencida') notificaciones.push(notif(id, null, 'recordatorio_vencimiento', 'vencimiento', 'Tu membresía venció', `Tu membresía venció el ${vencFinal}. Pasa a recepción a renovarla y sigue entrenando.`, local(sumarDias(vencFinal, 1), 9, 0)));
    const ultimaV = visitas[visitas.length - 1];
    if (p.estado === 'vencida' && ultimaV && diferenciaDias(ultimaV.dia, HOY) >= 5) notificaciones.push(notif(id, null, 'recordatorio_inactividad', 'avisos', '¡Te extrañamos en GymHub!', 'Hace días que no te vemos. Tu rutina te está esperando: ¡vuelve hoy!', local(sumarDias(ultimaV.dia, 5), 6, 1)));
    for (const c of campanas) {
      const d = diaLocal(c.programada_para!);
      if (d < activada || d > HOY || !prob(0.85)) continue;
      notificaciones.push(notif(id, c.id_campana, 'campana', c.categoria, c.titulo, c.contenido, masMinutos(c.programada_para!, entero(0, 3))));
      interacciones.push({ id_socio: id, tipo: 'notificacion', descripcion: `Notificación: ${c.titulo}`, id_usuario: null, fecha: c.programada_para! });
    }
    for (let k = 0, n = entero(1, 3); k < n; k++) {
      interacciones.push({ id_socio: id, tipo: prob(0.7) ? 'nota' : 'llamada', descripcion: elegir(NOTAS), id_usuario: recepcion(sede), fecha: local(sumarDias(alta, entero(0, diferenciaDias(alta, HOY))), entero(9, 20), entero(0, 59)) });
    }
    credenciales.push(`${correo.padEnd(24)} ${p.nombre.padEnd(30)} ${p.estado}`);
  }
  if (corrida.clientes.length) {
    await prisma.$executeRawUnsafe(`UPDATE socio SET folio = CONCAT('GH', RIGHT(CONCAT('000000', id_socio), 6)) WHERE folio LIKE 'TMP-%'`);
    await prisma.$executeRawUnsafe(`UPDATE pago SET folio = CONCAT('P', FORMAT(DATEADD(HOUR, -6, fecha_pago), 'yyyyMMdd'), '-', RIGHT(CONCAT('000000', id_pago), 6)) WHERE folio LIKE 'TMP-%'`);
  }
  log.log(`Clientes de demostración creados: ${corrida.clientes.length}.`);

  // =========================================================================
  // 3. Extender hasta hoy la actividad de socios con app que venían asistiendo
  // =========================================================================
  const conApp = await prisma.$queryRawUnsafe<{ id_socio: number; id_sede: number; alta: Date; objetivo: string | null; activada_en: Date | null }[]>(`
    SELECT s.id_socio, s.id_sede, s.fecha_alta AS alta, s.objetivo, c.activada_en
    FROM socio s JOIN cuenta_app c ON c.id_socio = s.id_socio AND c.activada = 1
    WHERE s.estado = 'activo'`);
  // Clientes demo de esta corrida o de corridas anteriores: ya tienen datos hasta hoy
  const hashesDemo = PERSONAS.map((_, i) => crypto.hashCorreo(normalizarCorreo(`cliente${pad(i + 1)}@gymhub.dev`)));
  const demo = (await prisma.socio.findMany({ where: { correo_hash: { in: hashesDemo } }, select: { id_socio: true } })).map((s) => s.id_socio);
  const nuevos = new Set([...corrida.clientes, ...demo]);
  const previos = conApp.filter((s) => !nuevos.has(s.id_socio));
  // Fecha en que se "congeló" la semilla masiva: la de su primera corrida (registrada en semilla_meta)
  const masiva = await mongo.db.collection<{ _id: string; corridas: { fecha: Date }[] }>('semilla_meta').findOne({ _id: 'semilla' });
  const fechaMasiva = masiva?.corridas.map((c) => c.fecha).sort((a, b) => a.getTime() - b.getTime())[0];
  const ultimaGlobal = fechaMasiva ? null : await prisma.asistencia.aggregate({ _max: { fecha_hora: true }, where: { id_socio: { notIn: [...nuevos] } } });
  const congelada = diaLocal(fechaMasiva ?? ultimaGlobal?._max.fecha_hora ?? AHORA);
  log.log(`Datos de la semilla masiva congelados el ${congelada}.`);
  // Días ya sorteados por una corrida anterior de esta semilla: no se vuelven a sortear
  const previasApp = (await mongo.db.collection<MetaSemilla>('semilla_meta').findOne({ _id: 'semilla_app' }))?.corridas ?? [];
  const ultimaCorrida = previasApp.map((c) => diaLocal(c.fecha)).sort().pop();
  const desdeMin = ultimaCorrida ? sumarDias(ultimaCorrida, 1) : '0000-01-01';
  const corteReciente = sumarDias(congelada, -7);
  // Solo cuentan los riesgos reales (detectados antes de congelarse los datos); los posteriores
  // los generó el job de riesgo justamente porque ya no llegaban asistencias.
  const conRiesgo = new Set((await prisma.riesgoDesercion.findMany({ where: { motivo: 'inactividad', estado: { in: ['abierto', 'atendido'] }, detectado_en: { lt: local(sumarDias(congelada, 1), 0, 0) } }, select: { id_socio: true } })).map((r) => r.id_socio));
  const visitasNuevas = new Map<number, { fecha: Date; dia: string }[]>();
  const asistenciasExt: object[] = [];
  for (const s of previos) {
    if (conRiesgo.has(s.id_socio)) continue;
    const ultimas = await prisma.asistencia.findMany({ where: { id_socio: s.id_socio, fecha_hora: { gte: local(sumarDias(HOY, -120), 0, 0) } }, orderBy: { fecha_hora: 'desc' }, take: 40, select: { fecha_hora: true, id_sede: true } });
    const ultima = ultimas[0];
    if (!ultima || diaLocal(ultima.fecha_hora) < corteReciente) continue;
    const mems = await prisma.membresia.findMany({ where: { id_socio: s.id_socio, estado: { not: 'cancelada' }, fecha_vencimiento: { gt: ultima.fecha_hora } }, orderBy: { fecha_inicio: 'asc' } });
    if (!mems.length) continue;
    const ventana = ultimas.filter((u) => u.fecha_hora >= local(sumarDias(diaLocal(ultima.fecha_hora), -56), 0, 0));
    const frec = Math.max(1.2, Math.min(5, ventana.length / 8));
    const horaBase = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Mexico_City', hour: 'numeric', hourCycle: 'h23' }).format(ultima.fecha_hora));
    const lista: { fecha: Date; dia: string }[] = [];
    for (let d = maxISO(sumarDias(diaLocal(ultima.fecha_hora), 1), desdeMin); d <= HOY; d = sumarDias(d, 1)) {
      const m = mems.find((x) => aISO(x.fecha_inicio) <= d && d <= aISO(x.fecha_vencimiento));
      if (!m || !prob(Math.min(0.95, (frec / 7) * FACTOR_DIA[diaSemana(d)]!))) continue;
      const dia = diaSemana(d);
      const hora = dia === 6 ? entero(8, 12) : dia === 7 ? entero(9, 13) : Math.max(6, Math.min(21, horaBase + elegir([0, 0, 1, -1])));
      if (d === HOY && hora >= HORA_ACTUAL) continue;
      const fecha = local(d, hora, entero(0, 59), entero(0, 59));
      lista.push({ fecha, dia: d });
      asistenciasExt.push({ id_socio: s.id_socio, id_sede: ultima.id_sede, id_membresia: m.id_membresia, fecha_hora: fecha, metodo_registro: prob(0.75) ? 'qr' : 'busqueda', estado_membresia: diferenciaDias(d, aISO(m.fecha_vencimiento)) <= diasAviso ? 'por_vencer' : 'vigente', registrado_por: recepcion(ultima.id_sede) });
    }
    if (lista.length) {
      visitasNuevas.set(s.id_socio, lista);
      corrida.socios_tocados.push(s.id_socio);
    }
  }
  await crearMuchos(prisma.asistencia, asistenciasExt);
  // Riesgos de inactividad "falsos" (detectados después de congelarse los datos) de quien ahora sí asistió
  const falsos = await prisma.riesgoDesercion.findMany({ where: { motivo: 'inactividad', estado: { in: ['abierto', 'atendido'] }, detectado_en: { gte: local(sumarDias(congelada, 1), 0, 0) }, id_socio: { in: [...visitasNuevas.keys()] } } });
  for (const r of falsos) {
    const primera = visitasNuevas.get(r.id_socio)!.find((v) => v.fecha > r.detectado_en) ?? visitasNuevas.get(r.id_socio)![0]!;
    await prisma.riesgoDesercion.update({ where: { id_riesgo: r.id_riesgo }, data: { estado: 'resuelto', cerrado_en: primera.fecha > r.detectado_en ? primera.fecha : AHORA } });
    corrida.riesgos_resueltos.push({ id: r.id_riesgo, estado: r.estado, cerrado_en: r.cerrado_en });
  }
  log.log(`Actividad extendida hasta hoy: ${asistenciasExt.length} asistencias nuevas de ${visitasNuevas.size} socios (${falsos.length} riesgos de inactividad resueltos).`);

  // =========================================================================
  // 4. Rutina para socios con app y membresía vigente que no la tenían
  // =========================================================================
  const sinRutina = await prisma.$queryRawUnsafe<{ id_socio: number }[]>(`
    SELECT s.id_socio FROM socio s JOIN cuenta_app c ON c.id_socio = s.id_socio AND c.activada = 1
    WHERE s.estado = 'activo'
      AND EXISTS (SELECT 1 FROM membresia m WHERE m.id_socio = s.id_socio AND m.estado <> 'cancelada' AND m.fecha_inicio <= '${HOY}' AND m.fecha_vencimiento >= '${HOY}')
      AND NOT EXISTS (SELECT 1 FROM rutina_asignada r WHERE r.id_socio = s.id_socio AND r.estado = 'vigente')`);
  const infoApp = new Map(previos.map((s) => [s.id_socio, s]));
  let asignadas = 0;
  for (const { id_socio } of sinRutina) {
    const s = infoApp.get(id_socio);
    if (!s) continue;
    const ficha = await prisma.fichaSalud.findFirst({ where: { id_socio, borrador: false }, orderBy: { version: 'desc' }, select: { restricciones_rutina: true } });
    let restr: string[] = [];
    try {
      restr = ficha?.restricciones_rutina ? (JSON.parse(ficha.restricciones_rutina) as string[]) : [];
    } catch {
      restr = [];
    }
    const previa = await prisma.rutinaAsignada.findFirst({ where: { id_socio, fecha_fin: { not: null } }, orderBy: { fecha_fin: 'desc' }, select: { fecha_fin: true } });
    const hcConsent = await prisma.consentimiento.findFirst({ where: { id_socio, tipo: 'health_connect' }, orderBy: { fecha: 'desc' }, select: { otorgado: true } });
    const altaISO = aISO(s.alta);
    let inicio = maxISO(sumarDias(altaISO, 3), previa?.fecha_fin ? aISO(previa.fecha_fin) : altaISO, sumarDias(HOY, -entero(30, 100)));
    if (inicio > AYER) inicio = AYER;
    const plantilla = elegirPlantilla(s.objetivo, restr);
    const versiones: VersionSim[] = [{ numero: 1, desde: inicio, bloques: plantilla.bloques, motivo: null }];
    const desde2 = sumarDias(inicio, entero(20, 30));
    if (prob(0.45) && desde2 <= sumarDias(HOY, -2)) {
      const a = ajustar(plantilla.bloques, restr);
      versiones.push({ numero: 2, desde: desde2, bloques: a.bloques, motivo: a.motivo });
    }
    const activada = s.activada_en ? diaLocal(s.activada_en) : altaISO;
    const idRutina = await crearRutina(id_socio, s.id_sede, plantilla, inicio, null, versiones, 'vigente', (d) => d >= activada && d <= HOY);
    asignadas++;
    corrida.socios_tocados.push(id_socio);
    const visitas = await prisma.asistencia.findMany({ where: { id_socio, fecha_hora: { gte: local(inicio, 0, 0) } }, select: { fecha_hora: true } });
    const extra = visitasNuevas.get(id_socio) ?? [];
    const todas = [...visitas.map((v) => v.fecha_hora), ...extra.map((v) => v.fecha)];
    for (const f of todas) {
      const d = diaLocal(f);
      if (d < activada || !prob(0.75)) continue;
      const ver = [...versiones].reverse().find((x) => x.desde <= d)!;
      crearSesion(id_socio, idRutina, ver, f, diferenciaDias(altaISO, d) / 7, null, !!hcConsent?.otorgado);
    }
    visitasNuevas.delete(id_socio); // sus visitas nuevas ya tienen sesión
  }
  log.log(`Rutinas asignadas a socios con app que no tenían: ${asignadas}.`);

  // --- Sesiones para las visitas nuevas de quien ya tenía rutina vigente
  for (const [id_socio, lista] of visitasNuevas) {
    const rutina = await prisma.rutinaAsignada.findFirst({ where: { id_socio, estado: 'vigente' }, include: { versiones: { orderBy: { numero_version: 'desc' }, take: 1 } } });
    const v = rutina?.versiones[0];
    if (!rutina || !v) continue;
    const contenido = await mongo.contenidos.findOne({ _id: new ObjectId(v.contenido_mongo_id) });
    if (!contenido) continue;
    const hcConsent = await prisma.consentimiento.findFirst({ where: { id_socio, tipo: 'health_connect' }, orderBy: { fecha: 'desc' }, select: { otorgado: true } });
    const ver: VersionSim = { numero: v.numero_version, desde: aISO(rutina.fecha_inicio), bloques: contenido.bloques, motivo: v.motivo, id: v.id_version };
    for (const vis of lista) {
      if (!prob(0.78)) continue;
      crearSesion(id_socio, rutina.id_rutina, ver, vis.fecha, diferenciaDias(aISO(rutina.fecha_inicio), vis.dia) / 7 + 4, null, !!hcConsent?.otorgado);
    }
  }

  // =========================================================================
  // 5. Health Connect hasta ayer para quien ya sincronizaba
  // =========================================================================
  const ultimosHc = await prisma.$queryRawUnsafe<{ id_socio: number; ultimo: Date }[]>(`
    SELECT d.id_socio, MAX(d.inicio_medicion) AS ultimo FROM dato_salud d
    JOIN socio s ON s.id_socio = d.id_socio AND s.estado = 'activo'
    GROUP BY d.id_socio`);
  let extendidosHc = 0;
  for (const h of ultimosHc) {
    if (nuevos.has(h.id_socio)) continue;
    const desde = maxISO(sumarDias(diaLocal(h.ultimo), 1), sumarDias(HOY, -30));
    if (desde > AYER) continue;
    const visitas = await prisma.asistencia.findMany({ where: { id_socio: h.id_socio, fecha_hora: { gte: local(desde, 0, 0) } }, select: { fecha_hora: true } });
    const antes = datosSalud.length;
    healthConnect(h.id_socio, desde, AYER, new Set(visitas.map((v) => diaLocal(v.fecha_hora))), entero(62, 76));
    if (datosSalud.length === antes) continue;
    corrida.socios_tocados.push(h.id_socio);
    extendidosHc++;
  }
  log.log(`Health Connect extendido para ${extendidosHc} socios.`);

  // =========================================================================
  // Persistencia final
  // =========================================================================
  if (contenidos.length) await mongo.db.collection('contenidos_rutina').insertMany(contenidos);
  await crearMuchos(prisma.sesionEntrenamiento, sesiones);
  await crearMuchos(prisma.datoSalud, datosSalud);
  await crearMuchos(prisma.sincronizacionSalud, syncs);
  notificaciones.sort((a, b) => (a as { creada_en: Date }).creada_en.getTime() - (b as { creada_en: Date }).creada_en.getTime());
  await crearMuchos(prisma.notificacion, notificaciones);
  await crearMuchos(prisma.interaccionSocio, interacciones);

  log.log(`Mongo: ${contenidos.length} contenidos de rutina nuevos. SQL: ${corrida.rutinas.length} rutinas, ${sesiones.length} sesiones, ${datosSalud.length} datos de salud, ${notificaciones.length} notificaciones.`);
  if (credenciales.length) {
    log.log(`Clientes de demostración (contraseña ${PASSWORD_APP}):\n  ${credenciales.join('\n  ')}`);
  }
  log.log(`Listo en ${((Date.now() - t0) / 1000).toFixed(1)} s.`);
}

function notif(idSocio: number, idCampana: number | null, origen: string, categoria: string, titulo: string, contenido: string, creada: Date) {
  // Estados finales (la cola solo procesa 'pendiente'); las de los últimos días quedan sin leer
  const enviada = masMinutos(creada, entero(0, 2));
  const estado = prob(0.92) ? 'entregado' : 'enviado';
  const entregada = estado === 'entregado' ? masMinutos(enviada, entero(0, 20)) : null;
  const reciente = AHORA.getTime() - creada.getTime() < 3 * 86_400_000;
  const leida = entregada && !reciente && prob(0.8) ? masMinutos(entregada, entero(5, 60 * 12)) : null;
  return {
    id_campana: idCampana, id_socio: idSocio, origen, categoria, titulo, contenido, estado, intentos: 1,
    error: estado === 'enviado' ? 'Solo bandeja: el socio no tiene dispositivos activos.' : null,
    creada_en: creada, enviada_en: enviada, entregada_en: entregada, leida_en: leida && leida < AHORA ? leida : null,
  };
}

// ---------------------------------------------------------------------------
// Limpieza
// ---------------------------------------------------------------------------
async function limpiar(prisma: PrismaService, mongo: MongoService, meta: Collection<MetaSemilla>) {
  const corridas = (await meta.findOne({ _id: 'semilla_app' }))?.corridas ?? [];
  if (!corridas.length) {
    log.log('No hay datos generados por semilla:app.');
    return;
  }
  const clientes = corridas.flatMap((c) => c.clientes);
  const rutinas = corridas.flatMap((c) => c.rutinas);
  const tocados = [...new Set(corridas.flatMap((c) => c.socios_tocados))];

  // Riesgos que se marcaron como resueltos: vuelven a su estado anterior (de la corrida más reciente a la más vieja)
  for (const c of [...corridas].reverse()) {
    for (const r of c.riesgos_resueltos ?? []) await prisma.riesgoDesercion.updateMany({ where: { id_riesgo: r.id }, data: { estado: r.estado, cerrado_en: r.cerrado_en } });
  }
  // Filas agregadas a socios existentes: por rango de id y socio
  for (const c of corridas) {
    for (const t of TABLAS_RANGO) {
      const r = c.rangos[t];
      if (!r) continue;
      for (const ids of lotes(tocados, 1000)) {
        await prisma.$executeRawUnsafe(`DELETE FROM ${t} WHERE ${PK[t]} > ${BigInt(r[0])} AND ${PK[t]} <= ${BigInt(r[1])} AND id_socio IN (${ids.join(',')})`);
      }
    }
  }
  for (const ids of lotes(rutinas, 1000)) {
    await prisma.sesionEntrenamiento.deleteMany({ where: { id_rutina: { in: ids } } });
    await prisma.rutinaVersion.deleteMany({ where: { id_rutina: { in: ids } } });
    await prisma.rutinaAsignada.deleteMany({ where: { id_rutina: { in: ids } } });
  }

  // Clientes de demostración: se borran completos
  for (const ids of lotes(clientes, 1000)) {
    const w = { id_socio: { in: ids } };
    const riesgos = (await prisma.riesgoDesercion.findMany({ where: w, select: { id_riesgo: true } })).map((r) => r.id_riesgo);
    const membresias = (await prisma.membresia.findMany({ where: w, select: { id_membresia: true } })).map((m) => m.id_membresia);
    const rutinasCli = (await prisma.rutinaAsignada.findMany({ where: w, select: { id_rutina: true } })).map((r) => r.id_rutina);
    await prisma.notificacion.deleteMany({ where: w });
    await prisma.interaccionSocio.deleteMany({ where: w });
    if (riesgos.length) await prisma.accionRiesgo.deleteMany({ where: { id_riesgo: { in: riesgos } } });
    await prisma.riesgoDesercion.deleteMany({ where: w });
    await prisma.sesionEntrenamiento.deleteMany({ where: w });
    if (rutinasCli.length) await prisma.rutinaVersion.deleteMany({ where: { id_rutina: { in: rutinasCli } } });
    await prisma.rutinaAsignada.deleteMany({ where: w });
    await prisma.datoSalud.deleteMany({ where: w });
    await prisma.sincronizacionSalud.deleteMany({ where: w });
    await prisma.preferenciaNotificacion.deleteMany({ where: w });
    await prisma.dispositivoPush.deleteMany({ where: w });
    await prisma.sesionApp.deleteMany({ where: w });
    await prisma.recuperacionPassword.deleteMany({ where: w });
    await prisma.cuentaApp.deleteMany({ where: w });
    await prisma.fichaSalud.deleteMany({ where: w });
    await prisma.consentimiento.deleteMany({ where: w });
    await prisma.solicitudArco.deleteMany({ where: w });
    await prisma.asistencia.deleteMany({ where: w });
    await prisma.pago.deleteMany({ where: w });
    if (membresias.length) await prisma.congelamientoMembresia.deleteMany({ where: { id_membresia: { in: membresias } } });
    await prisma.membresia.updateMany({ where: w, data: { id_membresia_anterior: null } });
    await prisma.membresia.deleteMany({ where: w });
    await prisma.campana.deleteMany({ where: { id_socio_destino: { in: ids } } });
    await prisma.socio.deleteMany({ where: w });
  }

  await mongo.contenidos.deleteMany({ semilla_app: true } as never);
  await mongo.plantillas.deleteMany({ _id: { $in: corridas.flatMap((c) => c.plantillas) } });
  await mongo.ejercicios.deleteMany({ _id: { $in: corridas.flatMap((c) => c.ejercicios) } });
  await meta.deleteOne({ _id: 'semilla_app' });
  log.log(`Eliminados ${clientes.length} clientes de demostración, ${rutinas.length} rutinas y los datos agregados a ${tocados.length} socios.`);
}

void main().catch((e: unknown) => {
  log.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
