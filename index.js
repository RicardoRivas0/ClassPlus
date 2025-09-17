
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const compression = require('compression');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const { body, query, param, validationResult } = require('express-validator');
const http = require('http');
const socketIo = require('socket.io');
// POSTGRES POOL
// =====================
//     CONFIG GLOBAL
// =====================
const app = express();
const server = http.createServer(app);

// ---- CORS ----
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS || '*')
  .split(',')
  .map(s => s.trim());
app.use(cors({
  origin: ALLOWED_ORIGINS.length === 1 && ALLOWED_ORIGINS[0] === '*' ? '*' : ALLOWED_ORIGINS,
  credentials: true,
}));

// ---- Seguridad ----
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // para servir imágenes si aplica
}));
app.disable('x-powered-by');

// ---- Rendimiento ----
app.use(compression());
app.use(express.json({ limit: '1mb' })); // evita payloads enormes accidentales

// ---- Logs ----
app.use(morgan('dev'));

// ---- Rate limit básico (ajústalo según tu caso) ----
const limiter = rateLimit({
  windowMs: 60 * 1000,
  max: Number(process.env.RATE_LIMIT_MAX || 300),
});
app.use(limiter);

// ---- Puerto ----
const PORT = Number(process.env.PORT || 3001);

// =====================
//   SOCKET.IO CONFIG
// =====================
const io = socketIo(server, {
  cors: { origin: ALLOWED_ORIGINS.length === 1 && ALLOWED_ORIGINS[0] === '*' ? '*' : ALLOWED_ORIGINS },
  pingInterval: 20000,
  pingTimeout: 20000,
  allowEIO3: false,
  perMessageDeflate: { threshold: 1024 },
});

// =====================
//   POSTGRES POOL
// =====================
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },  // requerido por Neon
  max: Number(process.env.PG_MAX || 10),
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
});

pool.on('error', (err) => {
  console.error('PG Pool error:', err);
});

// Prueba de conexión al arrancar
pool.connect()
  .then((client) => client.release())
  .then(() => console.log('✅ Conectado a Neon (PostgreSQL)'))
  .catch((err) => {
    console.error('❌ No se pudo conectar a Neon:', err);
  });


// Prueba de conexión al arrancar
pool.connect()
  .then(client => client.release())
  .then(() => console.log('✅ Conectado a PostgreSQL'))
  .catch(err => {
    console.error('❌ No se pudo conectar a PostgreSQL:', err);
  });

// =====================
//  HELPERS/MIDDLEWARE
// =====================

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function validate(req, res, next) {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({
      error: 'Validación fallida',
      detalles: errors.array().map(e => ({ campo: e.path, msg: e.msg })),
    });
  }
  next();
}

// Healthcheck
app.get('/healthz', (_req, res) => res.json({ ok: true, uptime: process.uptime() }));

// =====================
//       RUTAS API
// =====================

// Obtener todos los usuarios
app.get('/usuarios', asyncHandler(async (_req, res) => {
  const result = await pool.query('SELECT * FROM usuarios');
  res.json(result.rows);
}));

// Obtener materias filtradas por grado y sección
app.get(
  '/materias',
  [
    query('grado').notEmpty().withMessage('grado requerido'),
    query('seccion').notEmpty().withMessage('seccion requerida'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { grado, seccion } = req.query;

    const queryText = `
      SELECT DISTINCT m.id_materia, m.nombre_materia
      FROM materia m
      JOIN clase c ON m.id_materia = c.id_materia
      JOIN grado g ON m.id_grado = g.id_grado
      JOIN seccion s ON g.id_seccion = s.id_seccion
      WHERE g.grado = $1 AND s.seccion = $2
      ORDER BY m.nombre_materia ASC
    `;
    const result = await pool.query(queryText, [grado, seccion]);
    res.json(result.rows);
  })
);

// Obtener preguntas activas para la ruleta 
app.get('/ruleta', asyncHandler(async (_req, res) => {
  const result = await pool.query(
    'SELECT id_ruleta, nombre_pregunta FROM ruleta WHERE estado = true ORDER BY id_ruleta ASC'
  );
  res.json(result.rows);
}));

// Obtener preguntas activas filtradas por id_materia, grado y seccion
app.get(
  '/ruleta/preguntas',
  [
    query('id_materia').notEmpty().withMessage('id_materia requerido'),
    query('grado').notEmpty().withMessage('grado requerido'),
    query('seccion').notEmpty().withMessage('seccion requerida'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { id_materia, grado, seccion } = req.query;

    const queryText = `
      SELECT DISTINCT r.id_ruleta, r.nombre_pregunta
      FROM ruleta r
      JOIN clase c ON r.id_ruleta = c.id_ruleta
      JOIN materia m ON c.id_materia = m.id_materia
      JOIN grado g ON m.id_grado = g.id_grado
      JOIN seccion s ON g.id_seccion = s.id_seccion
      WHERE r.estado = true
        AND m.id_materia = $1
        AND g.grado = $2
        AND s.seccion = $3
      ORDER BY r.id_ruleta ASC
    `;
    const result = await pool.query(queryText, [id_materia, grado, seccion]);
    res.json(result.rows);
  })
);

// Insertar nueva pregunta en la ruleta
app.post(
  '/ruleta',
  [body('nombre_pregunta').notEmpty().withMessage('nombre_pregunta requerido')],
  validate,
  asyncHandler(async (req, res) => {
    const { nombre_pregunta } = req.body;

    const result = await pool.query(
      `INSERT INTO ruleta (
        nombre_pregunta, estado, usuario_ingreso, fecha_ingreso
      ) VALUES ($1, true, $2, CURRENT_DATE)
      RETURNING id_ruleta`,
      [nombre_pregunta, 1]
    );

    const id_ruleta = result.rows[0].id_ruleta;
    res.status(201).json({ mensaje: 'Pregunta guardada con éxito', id_ruleta });
  })
);

// Asignar pregunta a clase 
app.post(
  '/ruleta/asignar',
  [
    body('id_ruleta').notEmpty(),
    body('id_profesor').notEmpty(),
    body('id_materia').notEmpty(),
    // id_estudiante es opcional
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { id_ruleta, id_profesor, id_estudiante, id_materia } = req.body;

    await pool.query(
      `INSERT INTO clase (
         id_profesor, id_estudiante, id_materia, id_ruleta, estado, usuario_ingreso, fecha_ingreso
       ) VALUES ($1, $2, $3, $4, true, $5, CURRENT_DATE)`,
      [id_profesor, id_estudiante || null, id_materia, id_ruleta, 1]
    );
    res.status(201).json({ mensaje: 'Pregunta asignada a clase con éxito' });
  })
);

// Login de usuarios
app.post(
  '/login',
  [
    body('nombre_usuario').notEmpty(),
    body('password').notEmpty(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { nombre_usuario, password } = req.body;

    // Nota: para producción usa bcrypt y tokens (JWT). Aquí se conserva la lógica original para no romper.
    const result = await pool.query(
      'SELECT * FROM usuarios WHERE nombre_usuario = $1 AND password = $2 AND estado = true',
      [nombre_usuario, password]
    );

    if (result.rows.length > 0) {
      const user = result.rows[0];
      return res.status(200).json({
        mensaje: 'Login exitoso',
        usuario: {
          id_usuario: user.id_usuario,
          nombre_usuario: user.nombre_usuario,
          id_rol: user.id_rol
        }
      });
    }
    res.status(401).json({ mensaje: 'Credenciales incorrectas' });
  })
);

// Obtener perfil del usuario 
app.get(
  '/perfil/:id_usuario',
  [param('id_usuario').isInt().withMessage('id_usuario inválido')],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    console.log('Consulta perfil para id_usuario:', id_usuario);

    const rolResult = await pool.query(
      'SELECT id_rol FROM usuarios WHERE id_usuario = $1',
      [id_usuario]
    );
    if (rolResult.rows.length === 0) {
      console.log('Usuario no encontrado:', id_usuario);
      return res.status(404).json({ error: 'Usuario no encontrado' });
    }
    const id_rol = rolResult.rows[0].id_rol;
    console.log('Rol del usuario:', id_rol);

    if (id_rol === 2) {
      const result = await pool.query(`
        SELECT 
          u.nombre_usuario,
          e.nombre_estudiante,
          e.fecha_nacimiento,
          g.grado,
          s.seccion
        FROM usuarios u
        JOIN estudiante e ON u.id_usuario = e.id_usuario
        JOIN grado g ON e.id_grado = g.id_grado
        JOIN seccion s ON g.id_seccion = s.id_seccion
        WHERE u.id_usuario = $1
      `, [id_usuario]);

      if (result.rows.length === 0) {
        console.log('Estudiante no encontrado para id_usuario:', id_usuario);
        return res.status(404).json({ error: 'Estudiante no encontrado' });
      }
      console.log('Perfil estudiante:', result.rows[0]);
      return res.json({ tipo: 'estudiante', ...result.rows[0] });
    }

    if (id_rol === 1) {
      const baseProf = await pool.query(`
        SELECT 
          u.nombre_usuario,
          p.nombre_profesor
        FROM usuarios u
        JOIN profesor p ON u.id_usuario = p.id_usuario
        WHERE u.id_usuario = $1
      `, [id_usuario]);

      if (baseProf.rows.length === 0) {
        console.log('Profesor no encontrado para id_usuario:', id_usuario);
        return res.status(404).json({ error: 'Profesor no encontrado' });
      }

      const { nombre_usuario, nombre_profesor } = baseProf.rows[0];

      const materiasResult = await pool.query(`
        SELECT DISTINCT
          m.id_materia,
          m.nombre_materia,
          g.grado,
          s.seccion
        FROM profesor p
        LEFT JOIN clase c   ON p.id_profesor = c.id_profesor
        LEFT JOIN materia m ON c.id_materia = m.id_materia
        LEFT JOIN grado g   ON m.id_grado   = g.id_grado
        LEFT JOIN seccion s ON g.id_seccion = s.id_seccion
        WHERE p.id_usuario = $1
          AND m.id_materia IS NOT NULL
        ORDER BY g.grado, s.seccion, m.nombre_materia
      `, [id_usuario]);

      const materias = materiasResult.rows.map(row => ({
        id_materia: row.id_materia,
        nombre_materia: row.nombre_materia,
        grado: row.grado,
        seccion: row.seccion
      }));

      console.log('Perfil profesor:', { nombre_usuario, nombre_profesor, materias });
      return res.json({ tipo: 'profesor', nombre_usuario, nombre_profesor, materias });
    }

    console.log('Rol no válido para id_usuario:', id_usuario);
    res.status(400).json({ error: 'Rol no válido' });
  })
);

app.get(
  '/profesor/:id_usuario/estudiantes',
  [param('id_usuario').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const { id_materia } = req.query;

    const params = [id_usuario];
    let filtroMateria = '';
    if (id_materia) { filtroMateria = 'AND m.id_materia = $2'; params.push(id_materia); }

    const result = await pool.query(
      `
      SELECT DISTINCT
        e.id_estudiante,
        e.nombre_estudiante,
        g.grado,
        s.seccion,
        m.id_materia,
        m.nombre_materia
      FROM profesor p
      JOIN clase c   ON p.id_profesor = c.id_profesor
      JOIN materia m ON c.id_materia = m.id_materia
      JOIN grado g   ON m.id_grado   = g.id_grado
      JOIN seccion s ON g.id_seccion = s.id_seccion
      JOIN estudiante e ON e.id_grado = g.id_grado
      WHERE p.id_usuario = $1
      ${filtroMateria}
      ORDER BY m.nombre_materia, g.grado, s.seccion, e.nombre_estudiante
      `,
      params
    );
    res.json(result.rows);
  })
);

app.get(
  '/profesor/:id_usuario/estudiantes-agrupado',
  [param('id_usuario').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const { id_materia, grado, seccion } = req.query;

    const filtros = [];
    const params = [id_usuario];
    let idx = 2;

    if (id_materia) { filtros.push(`m.id_materia = $${idx++}`); params.push(id_materia); }
    if (grado)      { filtros.push(`g.grado = $${idx++}`);      params.push(grado); }
    if (seccion)    { filtros.push(`s.seccion = $${idx++}`);    params.push(seccion); }

    const whereExtra = filtros.length ? `AND ${filtros.join(' AND ')}` : '';

    const queryText = `
      SELECT
        m.id_materia,
        m.nombre_materia,
        g.grado,
        s.seccion,
        json_agg(
          json_build_object(
            'id', e.id_estudiante,
            'nombre', e.nombre_estudiante
          )
          ORDER BY e.nombre_estudiante ASC
        ) AS estudiantes
      FROM profesor p
      JOIN clase c     ON p.id_profesor = c.id_profesor
      JOIN materia m   ON c.id_materia = m.id_materia
      JOIN grado g     ON m.id_grado   = g.id_grado
      JOIN seccion s   ON g.id_seccion = s.id_seccion
      JOIN estudiante e ON e.id_grado  = g.id_grado
      WHERE p.id_usuario = $1
      ${whereExtra}
      GROUP BY m.id_materia, m.nombre_materia, g.grado, s.seccion
      ORDER BY m.nombre_materia, g.grado, s.seccion
    `;
    const r = await pool.query(queryText, params);
    res.json(r.rows);
  })
);

// Actualizar el texto de una pregunta de la ruleta
app.put(
  '/ruleta/:id_ruleta',
  [
    param('id_ruleta').isInt(),
    body('nombre_pregunta').notEmpty(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { id_ruleta } = req.params;
    const { nombre_pregunta } = req.body;

    const r = await pool.query(
      `UPDATE ruleta
         SET nombre_pregunta = $1,
             usuario_modifica = $2,
             fecha_modifica   = CURRENT_DATE
       WHERE id_ruleta = $3 AND (estado IS DISTINCT FROM false)
       RETURNING id_ruleta, nombre_pregunta`,
      [nombre_pregunta, 1, id_ruleta]
    );

    if (r.rowCount === 0) {
      return res.status(404).json({ error: 'Pregunta no encontrada o inactiva' });
    }
    res.json({ ok: true, pregunta: r.rows[0] });
  })
);

// =====================
//     USUARIOS CRUD
// =====================

app.get('/usuarios/full', asyncHandler(async (_req, res) => {
  const q = `
    SELECT 
      u.id_usuario,
      u.nombre_usuario,
      u.id_rol,
      u.estado,
      r.nombre AS nombre_rol,
      p.id_profesor,
      p.nombre_profesor,
      e.id_estudiante,
      e.nombre_estudiante,
      e.id_grado,
      g.grado,
      s.seccion
    FROM usuarios u
    LEFT JOIN rol r       ON r.id_rol = u.id_rol
    LEFT JOIN profesor p  ON p.id_usuario = u.id_usuario
    LEFT JOIN estudiante e ON e.id_usuario = u.id_usuario
    LEFT JOIN grado g     ON g.id_grado = e.id_grado
    LEFT JOIN seccion s   ON s.id_seccion = g.id_seccion
    ORDER BY u.id_usuario DESC
  `;
  const r = await pool.query(q);
  res.json(r.rows);
}));

// Crear usuario (profesor o estudiante) en transacción
app.post(
  '/usuarios',
  [
    body('nombre_usuario').notEmpty(),
    body('password').notEmpty(),
    body('id_rol').isInt().withMessage('id_rol inválido'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const client = await pool.connect();
    try {
      const {
        nombre_usuario,
        password,
        id_rol,             // 1=profesor, 2=estudiante
        estado = true,
        nombre_profesor,    // requerido si id_rol=1
        nombre_estudiante,  // requerido si id_rol=2
        id_grado,           // requerido si id_rol=2
        fecha_nacimiento    // opcional si id_rol=2
      } = req.body;

      if (id_rol === 1 && !nombre_profesor) {
        client.release();
        return res.status(400).json({ error: 'Falta nombre_profesor para rol profesor' });
      }
      if (id_rol === 2 && (!nombre_estudiante || !id_grado)) {
        client.release();
        return res.status(400).json({ error: 'Faltan nombre_estudiante y/o id_grado para rol estudiante' });
      }

      await client.query('BEGIN');
      const passAguardar = password; // TODO: usar bcrypt en producción
      const insUsuario = `
        INSERT INTO usuarios (id_rol, estado, usuario_ingreso, fecha_ingreso, nombre_usuario, password)
        VALUES ($1, $2, $3, CURRENT_DATE, $4, $5)
        RETURNING id_usuario
      `;
      const u = await client.query(insUsuario, [id_rol, estado, 1, nombre_usuario, passAguardar]);
      const id_usuario = u.rows[0].id_usuario;

      if (id_rol === 1) {
        await client.query(
          `INSERT INTO profesor (id_usuario, estado, usuario_ingreso, fecha_ingreso, nombre_profesor)
           VALUES ($1, true, $2, CURRENT_DATE, $3)`,
          [id_usuario, 1, nombre_profesor]
        );
      } else if (id_rol === 2) {
        await client.query(
          `INSERT INTO estudiante (id_usuario, id_grado, estado, usuario_ingreso, fecha_ingreso, nombre_estudiante, fecha_nacimiento)
           VALUES ($1, $2, true, $3, CURRENT_DATE, $4, $5)`,
          [id_usuario, id_grado, 1, nombre_estudiante, fecha_nacimiento || null]
        );
      }

      await client.query('COMMIT');
      res.status(201).json({ mensaje: 'Usuario creado', id_usuario });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('POST /usuarios', err);
      res.status(500).json({ error: 'Error al crear usuario' });
    } finally {
      client.release();
    }
  })
);

// Actualizar datos del usuario y de su tabla específica
app.put(
  '/usuarios/:id_usuario',
  [param('id_usuario').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const {
      nombre_usuario,
      password,
      estado,
      // Para profesor
      nombre_profesor,
      // Para estudiante
      nombre_estudiante,
      id_grado,
      fecha_nacimiento
    } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const r = await client.query('SELECT id_rol FROM usuarios WHERE id_usuario=$1', [id_usuario]);
      if (r.rows.length === 0) {
        await client.query('ROLLBACK');
        client.release();
        return res.status(404).json({ error: 'Usuario no encontrado' });
      }
      const id_rol = r.rows[0].id_rol;

      const sets = [];
      const vals = [];
      let idx = 1;

      if (typeof nombre_usuario === 'string') { sets.push(`nombre_usuario=$${idx++}`); vals.push(nombre_usuario); }
      if (typeof estado === 'boolean')        { sets.push(`estado=$${idx++}`);         vals.push(estado); }
      if (typeof password === 'string' && password.length > 0) {
        sets.push(`password=$${idx++}`); vals.push(password); // TODO: bcrypt en producción
      }

      if (sets.length > 0) {
        const q = `UPDATE usuarios SET ${sets.join(', ')}, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_usuario=$${idx}`;
        vals.push(id_usuario);
        await client.query(q, vals);
      }

      if (id_rol === 1) {
        if (typeof nombre_profesor === 'string') {
          await client.query(
            `UPDATE profesor SET nombre_profesor=$1, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_usuario=$2`,
            [nombre_profesor, id_usuario]
          );
        }
      } else if (id_rol === 2) {
        const setsE = [];
        const valsE = [];
        let i = 1;
        if (typeof nombre_estudiante === 'string') { setsE.push(`nombre_estudiante=$${i++}`); valsE.push(nombre_estudiante); }
        if (typeof id_grado === 'number')          { setsE.push(`id_grado=$${i++}`);          valsE.push(id_grado); }
        if (typeof fecha_nacimiento === 'string')  { setsE.push(`fecha_nacimiento=$${i++}`);  valsE.push(fecha_nacimiento); }
        if (setsE.length > 0) {
          const qE = `UPDATE estudiante SET ${setsE.join(', ')}, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_usuario=$${i}`;
          valsE.push(id_usuario);
          await client.query(qE, valsE);
        }
      }

      await client.query('COMMIT');
      res.json({ mensaje: 'Usuario actualizado' });
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      console.error('PUT /usuarios/:id', err);
      res.status(500).json({ error: 'Error al actualizar' });
    } finally {
      client.release();
    }
  })
);

// Bloquear/Desbloquear (toggle estado)
app.patch(
  '/usuarios/:id_usuario/estado',
  [
    param('id_usuario').isInt(),
    body('estado').isBoolean().withMessage('estado debe ser boolean'),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const { estado } = req.body;

    await pool.query(
      `UPDATE usuarios SET estado=$1, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_usuario=$2`,
      [estado, id_usuario]
    );
    res.json({ mensaje: estado ? 'Usuario habilitado' : 'Usuario bloqueado' });
  })
);

// Catálogos: grados y secciones
app.get('/catalogo/grados', asyncHandler(async (_req, res) => {
  const r = await pool.query(`
    SELECT g.id_grado, g.grado, s.id_seccion, s.seccion
    FROM grado g JOIN seccion s ON g.id_seccion = s.id_seccion
    WHERE g.estado = true AND s.estado = true
    ORDER BY g.grado, s.seccion
  `);
  res.json(r.rows);
}));

app.get('/catalogo/roles', asyncHandler(async (_req, res) => {
  const r = await pool.query(`SELECT id_rol, nombre FROM rol ORDER BY id_rol ASC`);
  res.json(r.rows);
}));

// =====================
//   SECCIONES / GRADOS
// =====================

app.get('/seccion', asyncHandler(async (_req, res) => {
  const r = await pool.query(
    `SELECT id_seccion, seccion, estado FROM seccion ORDER BY seccion ASC`
  );
  res.json(r.rows);
}));

app.post(
  '/seccion',
  [body('seccion').notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const { seccion } = req.body;
    const r = await pool.query(
      `INSERT INTO seccion (estado, usuario_ingreso, fecha_ingreso, seccion)
       VALUES (true, 1, CURRENT_DATE, $1)
       RETURNING id_seccion`,
      [seccion]
    );
    res.status(201).json({ mensaje: 'Sección creada', id_seccion: r.rows[0].id_seccion });
  })
);

app.get('/grado', asyncHandler(async (_req, res) => {
  const r = await pool.query(
    `SELECT g.id_grado, g.grado, g.estado, s.id_seccion, s.seccion
     FROM grado g JOIN seccion s ON s.id_seccion = g.id_seccion
     ORDER BY g.grado, s.seccion`
  );
  res.json(r.rows);
}));

app.post(
  '/grado',
  [
    body('grado').notEmpty(),
    body('id_seccion').isInt(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { grado, id_seccion } = req.body;
    const r = await pool.query(
      `INSERT INTO grado (id_seccion, estado, usuario_ingreso, fecha_ingreso, grado)
       VALUES ($1, true, 1, CURRENT_DATE, $2)
       RETURNING id_grado`,
      [id_seccion, grado]
    );
    res.status(201).json({ mensaje: 'Grado creado', id_grado: r.rows[0].id_grado });
  })
);

// =====================
//        MATERIA
// =====================

app.get('/materia', asyncHandler(async (req, res) => {
  const { id_grado } = req.query;
  const params = [];
  let where = '';
  if (id_grado) { where = 'WHERE m.id_grado = $1'; params.push(id_grado); }

  const q = `
    SELECT m.id_materia, m.nombre_materia, m.estado, g.id_grado, g.grado, s.id_seccion, s.seccion
    FROM materia m
    JOIN grado g ON g.id_grado = m.id_grado
    JOIN seccion s ON s.id_seccion = g.id_seccion
    ${where}
    ORDER BY g.grado, s.seccion, m.nombre_materia
  `;
  const r = await pool.query(q, params);
  res.json(r.rows);
}));

app.post(
  '/materia',
  [
    body('id_grado').isInt(),
    body('nombre_materia').notEmpty(),
  ],
  validate,
  asyncHandler(async (req, res) => {
    const { id_grado, nombre_materia } = req.body;
    const q = `
      INSERT INTO materia (id_grado, estado, usuario_ingreso, fecha_ingreso, nombre_materia)
      VALUES ($1, true, 1, CURRENT_DATE, $2)
      RETURNING id_materia
    `;
    const r = await pool.query(q, [id_grado, nombre_materia]);
    res.status(201).json({ mensaje: 'Materia creada', id_materia: r.rows[0].id_materia });
  })
);

// Asignar materia a profesor
app.post(
  '/asignacion/materia-profesor',
  [body('id_profesor').isInt(), body('id_materia').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_profesor, id_materia } = req.body;

    const dup = await pool.query(
      `SELECT 1 FROM clase WHERE id_profesor=$1 AND id_materia=$2 AND estado=true LIMIT 1`,
      [id_profesor, id_materia]
    );
    if (dup.rows.length) {
      return res.status(200).json({ mensaje: 'Ya estaba asignada' });
    }

    await pool.query(
      `INSERT INTO clase (id_profesor, id_materia, estado, usuario_ingreso, fecha_ingreso)
       VALUES ($1, $2, true, 1, CURRENT_DATE)`,
      [id_profesor, id_materia]
    );
    res.status(201).json({ mensaje: 'Materia asignada al profesor' });
  })
);

// Quitar materia de profesor 
app.delete(
  '/asignacion/materia-profesor',
  [body('id_profesor').isInt(), body('id_materia').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_profesor, id_materia } = req.body || {};
    await pool.query(`DELETE FROM clase WHERE id_profesor=$1 AND id_materia=$2`, [id_profesor, id_materia]);
    res.json({ mensaje: 'Materia desasignada del profesor' });
  })
);

// Materias asignadas a un profesor 
app.get(
  '/profesor/:id_usuario/materias',
  [param('id_usuario').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const q = `
      SELECT DISTINCT
        p.id_profesor,
        m.id_materia, m.nombre_materia,
        g.id_grado, g.grado, s.seccion
      FROM profesor p
      JOIN clase c   ON c.id_profesor = p.id_profesor
      JOIN materia m ON m.id_materia  = c.id_materia
      JOIN grado g   ON g.id_grado    = m.id_grado
      JOIN seccion s ON s.id_seccion  = g.id_seccion
      WHERE p.id_usuario = $1
      ORDER BY g.grado, s.seccion, m.nombre_materia
    `;
    const r = await pool.query(q, [id_usuario]);
    res.json(r.rows);
  })
);

// PUT /seccion/:id_seccion
app.put('/seccion/:id_seccion',
  [param('id_seccion').isInt(), body('seccion').notEmpty()], validate,
  asyncHandler(async (req, res) => {
    const { id_seccion } = req.params;
    const { seccion } = req.body;
    const r = await pool.query(
      `UPDATE seccion SET seccion=$1, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_seccion=$2`,
      [seccion, id_seccion]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Sección no encontrada' });
    res.json({ ok: true });
  })
);

// PUT /grado/:id_grado
app.put('/grado/:id_grado',
  [param('id_grado').isInt(), body('grado').notEmpty(), body('id_seccion').isInt()], validate,
  asyncHandler(async (req, res) => {
    const { id_grado } = req.params;
    const { grado, id_seccion } = req.body;
    const r = await pool.query(
      `UPDATE grado SET grado=$1, id_seccion=$2, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_grado=$3`,
      [grado, id_seccion, id_grado]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Grado no encontrado' });
    res.json({ ok: true });
  })
);

// PUT /materia/:id_materia
app.put('/materia/:id_materia',
  [param('id_materia').isInt(), body('id_grado').isInt(), body('nombre_materia').notEmpty()], validate,
  asyncHandler(async (req, res) => {
    const { id_materia } = req.params;
    const { id_grado, nombre_materia } = req.body;
    const r = await pool.query(
      `UPDATE materia SET id_grado=$1, nombre_materia=$2, usuario_modifica=1, fecha_modifica=CURRENT_DATE WHERE id_materia=$3`,
      [id_grado, nombre_materia, id_materia]
    );
    if (!r.rowCount) return res.status(404).json({ error: 'Materia no encontrada' });
    res.json({ ok: true });
  })
);

// =====================
//       MEDALLERO
// =====================

app.get('/medallas/usuario/:id_usuario/total',
  [param('id_usuario').isInt()],
  validate,
  asyncHandler(async (req, res) => {
    const { id_usuario } = req.params;
    const q = `
      SELECT COALESCE(SUM(puntos),0) AS total
      FROM medalla_evento
      WHERE id_usuario = $1 AND (estado IS DISTINCT FROM false)
    `;
    const r = await pool.query(q, [id_usuario]);
    res.json({ total: Number(r.rows[0]?.total || 0) });
  })
);

app.get(
  '/medallas/ranking',
  [query('grado').notEmpty(), query('seccion').notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const { grado, seccion } = req.query;
    const q = `
      SELECT
        u.id_usuario,
        COALESCE(e.nombre_estudiante, p.nombre_profesor, u.nombre_usuario) AS nombre,
        CASE
          WHEN e.id_estudiante IS NOT NULL THEN 'estudiante'
          WHEN p.id_profesor IS NOT NULL THEN 'profesor'
          ELSE 'usuario'
        END AS tipo,
        g.grado,
        s.seccion,
        COALESCE(SUM(m.puntos),0) AS medallas
      FROM medalla_evento m
      JOIN usuarios u ON u.id_usuario = m.id_usuario
      LEFT JOIN estudiante e ON e.id_usuario = u.id_usuario
      LEFT JOIN profesor   p ON p.id_usuario = u.id_usuario
      JOIN grado   g ON g.id_grado   = COALESCE(m.id_grado, e.id_grado)
      JOIN seccion s ON s.id_seccion = g.id_seccion
      WHERE g.grado = $1
        AND s.seccion = $2
        AND (m.estado IS DISTINCT FROM false)
      GROUP BY u.id_usuario, nombre, tipo, g.grado, s.seccion
      ORDER BY medallas DESC, nombre ASC
      LIMIT 100
    `;
    const r = await pool.query(q, [grado, seccion]);
    res.json(r.rows);
  })
);

app.get('/medallas/ranking-general', asyncHandler(async (_req, res) => {
  const q = `
    WITH prof_gs AS (
      SELECT p.id_usuario, MIN(g.id_grado) AS id_grado
      FROM profesor p
      JOIN clase   c ON c.id_profesor = p.id_profesor
      JOIN materia m ON m.id_materia  = c.id_materia
      JOIN grado   g ON g.id_grado    = m.id_grado
      GROUP BY p.id_usuario
    ),
    med_g AS (
      SELECT id_usuario, MAX(id_grado) AS id_grado
      FROM medalla_evento
      WHERE id_grado IS NOT NULL AND (estado IS DISTINCT FROM false)
      GROUP BY id_usuario
    ),
    names AS (
      SELECT
        u.id_usuario,
        COALESCE(e.nombre_estudiante, p.nombre_profesor, u.nombre_usuario) AS nombre,
        CASE
          WHEN e.id_estudiante IS NOT NULL THEN 'estudiante'
          WHEN p.id_profesor  IS NOT NULL THEN 'profesor'
          ELSE 'usuario'
        END AS tipo,
        COALESCE(med_g.id_grado, e.id_grado, prof_gs.id_grado) AS id_grado_ref
      FROM usuarios u
      LEFT JOIN estudiante e ON e.id_usuario = u.id_usuario
      LEFT JOIN profesor   p ON p.id_usuario = u.id_usuario
      LEFT JOIN med_g      ON med_g.id_usuario = u.id_usuario
      LEFT JOIN prof_gs    ON prof_gs.id_usuario = u.id_usuario
    )
    SELECT
      n.id_usuario,
      n.nombre,
      n.tipo,
      g.grado,
      s.seccion,
      COALESCE(SUM(me.puntos),0) AS medallas
    FROM names n
    LEFT JOIN medalla_evento me ON me.id_usuario = n.id_usuario
                                AND (me.estado IS DISTINCT FROM false)
    LEFT JOIN grado   g ON g.id_grado   = n.id_grado_ref
    LEFT JOIN seccion s ON s.id_seccion = g.id_seccion
    GROUP BY n.id_usuario, n.nombre, n.tipo, g.grado, s.seccion
    ORDER BY medallas DESC, n.nombre ASC
    LIMIT 100
  `;
  const r = await pool.query(q);
  res.json(r.rows);
}));

// Otorgar medallas (CORREGIDO: sin id_materia)
app.post(
  '/medallas/otorgar',
  [
    body('id_usuario').isInt(),
    body('cantidad').isInt({ gt: 0 }),
    // id_grado, id_seccion opcionales
  ],
  validate,
  asyncHandler(async (req, res) => {
    const {
      id_usuario,
      cantidad,
      id_grado = null,
      id_seccion = null,
      usuario_ingreso = 1
    } = req.body || {};

    const q = `
      INSERT INTO medalla_evento
        (id_usuario, id_grado, id_seccion, puntos,
         estado, usuario_ingreso, fecha_ingreso, usuario_modifica, fecha_modifica, created_at)
      SELECT
        $1, $2, $3, 1,
        true, $4, CURRENT_DATE, NULL, NULL, NOW()
      FROM generate_series(1, $5);
    `;
    await pool.query(q, [
      id_usuario,
      id_grado,
      id_seccion,
      usuario_ingreso,
      Number(cantidad),
    ]);

    res.status(201).json({ ok: true, otorgadas: Number(cantidad) });
  })
);

// ===== RULETA: SESIONES CON CÓDIGO =====
function generarCodigo(len = 6) {
  const CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (let i = 0; i < len; i++) out += CHARS[Math.floor(Math.random() * CHARS.length)];
  return out;
}

app.post(
  '/ruleta/sesion',
  [
    body('id_profesor').isInt(),
    body('id_materia').isInt(),
    body('grado').notEmpty(),
    body('seccion').notEmpty(),
    body('duracion_min').optional().isInt({ gt: 0 }),
  ],
  validate,
  asyncHandler(async (req, res) => {
    let { id_profesor, id_materia, grado, seccion, duracion_min = 30 } = req.body || {};

    const reuseQ = `
      SELECT codigo, expires_at
      FROM ruleta_sesion
      WHERE id_profesor=$1 AND id_materia=$2 AND grado=$3 AND seccion=$4
        AND activo=true
        AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY id_sesion DESC
      LIMIT 1
    `;
    const reuse = await pool.query(reuseQ, [id_profesor, id_materia, grado, seccion]);
    if (reuse.rows.length) {
      const { codigo, expires_at } = reuse.rows[0];
      return res.json({ codigo, expires_at, reutilizada: true });
    }

    const codigo = generarCodigo(6);
    const expires_at = duracion_min ? new Date(Date.now() + duracion_min * 60 * 1000) : null;

    await pool.query(
      `INSERT INTO ruleta_sesion (codigo, id_profesor, id_materia, grado, seccion, activo, expires_at)
       VALUES ($1,$2,$3,$4,$5,true,$6)`,
      [codigo, id_profesor, id_materia, grado, seccion, expires_at]
    );

    res.status(201).json({ codigo, expires_at, reutilizada: false });
  })
);

app.get(
  '/ruleta/sesion/validar/:codigo',
  [param('codigo').notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const { codigo } = req.params;
    const q = `
      SELECT s.codigo, s.id_profesor, s.id_materia, s.grado, s.seccion, s.activo, s.expires_at,
             p.nombre_profesor, m.nombre_materia
      FROM ruleta_sesion s
      JOIN profesor p ON p.id_profesor = s.id_profesor
      JOIN materia  m ON m.id_materia  = s.id_materia
      WHERE s.codigo=$1
      LIMIT 1
    `;
    const r = await pool.query(q, [codigo]);
    if (!r.rows.length) return res.status(404).json({ ok: false, error: 'Código no existe' });

    const row = r.rows[0];
    const exp = row.expires_at ? new Date(row.expires_at) : null;
    const expirada = exp ? exp.getTime() <= Date.now() : false;
    if (!row.activo || expirada) {
      return res.status(410).json({ ok: false, error: 'Sesión inactiva o expirada' });
    }
    res.json({
      ok: true,
      codigo: row.codigo,
      id_profesor: row.id_profesor,
      id_materia: row.id_materia,
      grado: row.grado,
      seccion: row.seccion,
      nombre_profesor: row.nombre_profesor,
      nombre_materia: row.nombre_materia,
      expires_at: row.expires_at
    });
  })
);

// Cerrar sesión 
app.post(
  '/ruleta/sesion/cerrar',
  [body('codigo').notEmpty()],
  validate,
  asyncHandler(async (req, res) => {
    const { codigo } = req.body || {};
    await pool.query(`UPDATE ruleta_sesion SET activo=false WHERE codigo=$1`, [codigo]);
    res.json({ ok: true });
  })
);

// ==========================
//      SOCKET.IO EN VIVO
// ==========================
io.on('connection', (socket) => {
  console.log('🟢 Usuario conectado vía WebSocket', socket.id);

  socket.on('unirseSala', ({ sala }) => {
    if (!sala) return;
    socket.join(sala);
    console.log(`📚 Usuario ${socket.id} se unió a la sala: ${sala}`);
  });

  socket.on('salirSala', ({ sala }) => {
    if (!sala) return;
    try {
      socket.leave(sala);
      console.log(`👋 Usuario ${socket.id} salió de la sala: ${sala}`);
    } catch (e) {
      console.error('salirSala error:', e);
    }
  });

  socket.on('ruletaGirada', ({ sala, pregunta, angulo }) => {
    if (!sala) return;
    console.log(`🎯 Ruleta girada en sala ${sala} => Pregunta: ${pregunta}`);
    io.to(sala).emit('mostrarRuleta', { pregunta, angulo });
  });

  socket.on('disconnect', (reason) => {
    console.log(`🔌 Usuario ${socket.id} desconectado. Motivo: ${reason}`);
  });
});

// =======================
//  NOT FOUND & ERRORS
// =======================
app.use((req, res, _next) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

app.use((err, req, res, _next) => {
  console.error('❌ Error no controlado:', err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

// =======================
//     INICIAR SERVIDOR
// =======================
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Servidor backend + WebSocket en http://0.0.0.0:${PORT}`);
});

// =======================
//    GRACEFUL SHUTDOWN
// =======================
function shutdown(signal) {
  console.log(`\n${signal} recibido. Cerrando servidor...`);
  server.close(async (err) => {
    if (err) {
      console.error('Error al cerrar server HTTP:', err);
      process.exit(1);
    }
    try {
      await io.close();
      await pool.end();
      console.log('✅ Recursos liberados. Bye!');
      process.exit(0);
    } catch (e) {
      console.error('Error al cerrar recursos:', e);
      process.exit(1);
    }
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
