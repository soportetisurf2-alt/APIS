# API Pulse — Contexto Técnico para Agente

Documento de referencia con la arquitectura, lógica de monitoreo, modelo de datos, superficie REST y reglas de seguridad de **API Pulse**, optimizado para entregarse como contexto a un agente de IA.

---

## 1. Resumen del Sistema y Stack Tecnológico

**API Pulse** (`v1.0.0`) es un portal web full-stack en español para monitorear automáticamente la disponibilidad y latencia de endpoints HTTP/HTTPS, gestionar incidentes, enviar alertas por correo (en modo simulado o SMTP real), mostrar un panel público de estado y generar estadísticas y reportes SLA descargables en **CSV** (compatible con Excel) y **PDF/impresión**.

- **Backend:** Node.js 22+ (ESM), Express `4.21`, SQLite nativo (`node:sqlite` con `DatabaseSync` en modo `WAL` y `PRAGMA foreign_keys = ON`), `jsonwebtoken` (JWT 24h), `bcryptjs`, `nodemailer` y `dotenv`.
- **Frontend:** React `18`, Vite `6` (dev en puerto `5173` con proxy `/api` → `http://localhost:3000`), Tailwind CSS v4, Recharts y Lucide React.
- **Base de datos:** archivo SQLite local en `data/monitor.db` (configurable mediante `DB_PATH`).
- **Ejecución:** `server/index.js` escucha en `PORT` (default `3000`), expone los routers `/api/*`, sirve el frontend compilado desde `client/dist` y arranca el ciclo automático de monitoreo (desactivable con `DISABLE_MONITOR_LOOP=true`).

---

## 2. Arquitectura y Mapa de Archivos

### Backend (`server/`)

| Archivo | Responsabilidad principal |
| :--- | :--- |
| `server/index.js` | Punto de entrada HTTP. Carga `dotenv`, llama a `initDb(PORT)`, monta `/api/auth`, `/api/mock`, `/api/public`, `/api/stats` y `/api/admin`, sirve `client/dist`, define manejador de errores genérico y cierre limpio (`SIGINT`/`SIGTERM`). |
| `server/db.js` | Esquema SQLite de 6 tablas, helpers `getDb()`, `getSetting()`, `getSettings()`, `setSettings()`, `toPlain()` (convierte `BigInt` a `Number`) y *seed* automático inicial (configuración por defecto, usuario admin y 3 APIs demo con 7 días de histórico). |
| `server/auth.js` | Autenticación JWT (`expiresIn: '24h'`), middleware `requireAdmin` (`Authorization: Bearer <token>`), login con `bcryptjs`, consulta de sesión (`/me`) y cambio de contraseña. |
| `server/monitor.js` | Motor de monitoreo HTTP (`executeHttpCheck`, `runApiCheck`), validadores de código HTTP y contenido, planificador cada `5s` (`startMonitorLoop`), bloqueo de concurrencia por API (`inFlight`), gestión de incidentes, disparo de alertas y purga horaria (`> 90 días`). |
| `server/mailer.js` | Construye plantillas HTML y texto plano (`down`, `recovery`, `test`), normaliza destinatarios, envía en modo `test` (simulado) o `smtp` real con Nodemailer y registra auditoría en `email_logs`. |
| `server/stats.js` | Cálculo de KPIs, series temporales agrupadas dinámicamente, desglose por API, latencias (`avg`, `min`, `max`, `p95`, `p99`), MTTR, distribución de códigos HTTP, clasificación SLA y generación CSV UTF-8 con BOM (`\uFEFF`). |
| `server/routes/public.js` | Expone `GET /api/public/overview` (sanitizado, sin secretos), `GET /api/stats` y `GET /api/stats/export.csv`. |
| `server/routes/admin.js` | Router protegido por `requireAdmin`: CRUD de APIs, prueba en seco, pausa/reanudación, check manual, lectura/escritura de settings SMTP, correo de prueba y últimos 100 registros de `email_logs`. |
| `server/routes/mock.js` | Endpoints demo (`/payments`, `/inventory`, `/notifications`) y toggle protegido por JWT para forzar fallos HTTP `503` y probar alertas en vivo. |

### Frontend (`client/src/`) y Diseño

| Archivo | Responsabilidad principal |
| :--- | :--- |
| `client/src/App.jsx` | Contenedor principal con 4 pestañas: *Panel de Estado*, *Estadísticas y Reportes* (con `lazy` loading) y, tras login admin, *Administrar APIs* y *Alertas y Correo*. Incluye `LoginModal`. |
| `client/src/api.js` | Cliente `fetch` centralizado. Inyecta automáticamente `Authorization: Bearer <token>` desde `localStorage` (`apipulse_token`) y limpia la sesión ante respuestas `401`. |
| `client/src/components/StatusDashboard.jsx` | Panel público con auto-refresh cada `15s`, banner de estado global, KPIs de 24h, búsqueda y filtros (grupo, estado), barra de los últimos `30` latidos (*heartbeat* navegable con flechas, Inicio/Fin) e historial de los últimos `15` incidentes. |
| `client/src/components/StatsReports.jsx` | Generador de reportes por rango (`24h`, `7d`, `30d`, `custom`), grupo y API; gráficas Recharts, tabla SLA por API, descarga CSV y vista optimizada para impresión/PDF. |
| `client/src/components/AdminApis.jsx` | CRUD de APIs con headers/auth/body/validaciones, prueba en seco antes de guardar, check manual inmediato, pausa/reanudación y botón «Simular Caída Demo». |
| `client/src/components/AdminAlertsSmtp.jsx` | Alternancia entre Modo Prueba y SMTP Real, presets rápidos (Gmail, Outlook/Office 365, propio), destinatarios globales, cooldown, envío de correo de prueba, historial de `100` correos con vista previa HTML y cambio de contraseña admin. |
| `DESIGN.md` | Guía visual vigente: minimalista, cabecera superior discreta (sin barra lateral), fondo claro `#fafbfc`, índigo reservado para marca/foco/selección y colores de estado siempre acompañados de texto. |

---

## 3. Motor de Monitoreo, Incidentes y Alertas

### Ciclo de ejecución (`server/monitor.js`)

1. **Planificador (`startMonitorLoop`):** ejecuta `tick()` a los `2s` de arrancar y luego cada **`5` segundos**.
2. **Selección:** consulta APIs con `enabled = 1`; omite las que ya estén en el `Set` `inFlight` y lanza `runApiCheck(apiId)` cuando ha transcurrido `interval_seconds` (rango `10`–`86400s`, default `60s`) desde `last_checked_at`.
3. **Ejecución HTTP (`executeHttpCheck`):**
   - Métodos soportados: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`.
   - Autenticación soportada: `none`, `bearer` (`Authorization: Bearer <token>`), `api_key` (header personalizado `keyName: keyValue`) y `basic` (`Authorization: Basic <base64>`).
   - Headers personalizados en JSON y `body` opcional para `POST`/`PUT`/`PATCH` (agrega `Content-Type: application/json` por defecto si no se definió).
   - Timeout con `AbortController` (`1000`–`60000 ms`, default `10000 ms`) y redirecciones habilitadas (`redirect: 'follow'`).
   - Guarda hasta `400` caracteres normalizados del cuerpo como `checks.response_snippet`.
4. **Reglas de evaluación:**
   - **Código HTTP (`expected_status_codes`, default `2xx`):** admite comodines (`2xx`), lista exacta (`200,201`) y rangos (`200-299`). Si no coincide → `down`.
   - **Contenido (`expected_body_contains`):** si inicia con `json:ruta.anidada=valor` (ej. `json:status=ok`), parsea JSON y compara como texto; de lo contrario valida subcadena literal. Si falla → `down`.
   - **Latencia (`degraded_threshold_ms`, default `1500 ms`, mínimo `200 ms`):** si código y cuerpo son válidos pero `response_time_ms > degraded_threshold_ms` → `degraded`.
   - **Error de red / timeout:** → `down` con `status_code = null`.
   - En otro caso → `up`.
5. **Retención automática:** `pruneOldChecks()` se ejecuta como máximo una vez por hora y elimina filas de `checks` con más de **`90` días**.

### Reglas de incidentes y alertas (`server/monitor.js` y `server/mailer.js`)

- **Caída (`down`):**
  - Incrementa `consecutive_failures` en `apis`.
  - Cuando `consecutive_failures >= failure_threshold` (rango `1`–`20`, default `2`): abre un incidente (`status = 'open'`) si no hay uno abierto, o actualiza `failure_reason` y `last_status_code` del existente.
  - Si `alert_sent = 0`, verifica el **cooldown** (`alert_cooldown_minutes`, default `15`) contra el último correo `down` de esa API en `email_logs`. Si no está en cooldown, envía alerta y marca `alert_sent = 1`.
- **Recuperación (`up` o `degraded`):**
  - Reinicia `consecutive_failures = 0`.
  - Si había un incidente `open`, lo marca `resolved`, guarda `resolved_at` y calcula `duration_seconds` (mínimo `1`).
  - Solo si `notify_on_recovery = 'true'` y `incident.alert_sent = 1`, envía correo de recuperación y marca `recovery_sent = 1`.
- **Destinatarios y modos de correo:**
  - Prioridad de destinatarios: `api.alert_emails` → `settings.default_alert_emails` (separados por comas, punto y coma o salto de línea; filtra entradas con `@`).
  - **Modo `test` (default):** no requiere SMTP; guarda el correo como `simulated` en `email_logs` con el HTML completo visible desde el panel.
  - **Modo `smtp`:** envía vía `nodemailer` (`smtp_host`, `smtp_port`, `smtp_secure`, `smtp_user`, `smtp_pass`, timeouts `10s/10s/15s`) y registra `sent` o `failed` en `email_logs`.
  - **Plantillas:** `down` (alerta roja con error, ID de incidente y snippet), `recovery` (verde con duración de la caída) y `test` (azul de verificación).

---

## 4. Estadísticas, SLA y Reportes (`server/stats.js`)

- **Filtros:** `range` (`24h`, `7d` default, `30d`, `custom` con `from` y `to` ISO), `apiId` y `group` (o `all`).
- **Buckets de `timeSeries`:** `1 hora` si el rango es `<= 48h`, `6 horas` si es `<= 240h` (10 días), `1 día` si es `> 240h`.
- **Fórmulas y métricas:**
  - **Disponibilidad:** `((upChecks + degradedChecks) / totalChecks) * 100` (nota: `degraded` cuenta como disponible).
  - **Tasa de error:** `(downChecks / totalChecks) * 100` (redondeo a 2 decimales).
  - **Latencias:** `avgLatencyMs`, `minLatencyMs`, `maxLatencyMs`, `p95LatencyMs` y `p99LatencyMs`.
  - **Incidentes y MTTR:** total, abiertos, `downtimeSeconds` por API (incluye tiempo transcurrido en incidentes abiertos) y `mttrSeconds` (promedio de `duration_seconds` en incidentes resueltos).
  - **Distribución de códigos HTTP:** conteo agrupado en `statusCodes`.
- **Clasificación SLA por API:**
  - `cumple`: `>= 99%`
  - `alerta`: `>= 95%` y `< 99%`
  - `critico`: `< 95%`
  - `sin_datos`: `0` checks en el periodo
- **Exportación:**
  - `GET /api/stats/export.csv` entrega CSV UTF-8 con BOM (`\uFEFF`) en 3 secciones: *Resumen Ejecutivo*, *Estadísticas por API* e *Incidentes en el Periodo*.
  - La interfaz incluye vista optimizada para impresión/PDF (`no-print` / `print-only`).

---

## 5. Modelo de Datos SQLite (`server/db.js`)

| Tabla | Columnas principales | Rol, índices y relaciones |
| :--- | :--- | :--- |
| `users` | `id`, `email` (UNIQUE), `name`, `password_hash`, `role` (`admin`), `created_at` | Administradores del portal. Se siembra un usuario inicial solo si la tabla está vacía. |
| `apis` | `id`, `name`, `description`, `group_name`, `url`, `method`, `headers_json`, `auth_type`, `auth_config_json`, `body`, `expected_status_codes`, `expected_body_contains`, `timeout_ms`, `interval_seconds`, `failure_threshold`, `alert_emails`, `enabled`, `current_status`, `consecutive_failures`, `last_checked_at`, `last_status_code`, `last_response_time_ms`, `last_error`, `created_at`, `updated_at` | Configuración de cada endpoint monitoreado y caché del último estado. |
| `checks` | `id`, `api_id`, `status`, `status_code`, `response_time_ms`, `error_message`, `response_snippet`, `checked_at` | Histórico de revisiones (retención `90` días). FK `apis(id) ON DELETE CASCADE`. Índices: `idx_checks_api_time(api_id, checked_at)` y `idx_checks_time(checked_at)`. |
| `incidents` | `id`, `api_id`, `status` (`open`/`resolved`), `started_at`, `resolved_at`, `duration_seconds`, `failure_reason`, `last_status_code`, `alert_sent`, `recovery_sent` | Ciclos de caída y banderas de envío de alertas. FK `apis(id) ON DELETE CASCADE`. Índice: `idx_incidents_api_started(api_id, started_at)`. |
| `email_logs` | `id`, `api_id`, `incident_id`, `event_type` (`down`/`recovery`/`test`), `recipients`, `subject`, `status` (`simulated`/`sent`/`failed`), `preview_url`, `body_html`, `error_message`, `sent_at` | Auditoría de alertas y correos de prueba. FKs con `ON DELETE SET NULL`. |
| `settings` | `key` (PRIMARY KEY), `value` | Clave-valor global: `smtp_mode`, `smtp_host`, `smtp_port`, `smtp_secure`, `smtp_user`, `smtp_pass`, `smtp_from_name`, `smtp_from_email`, `default_alert_emails`, `notify_on_recovery`, `alert_cooldown_minutes`, `portal_title`, `degraded_threshold_ms`, `jwt_secret`. |

**Seed automático inicial:** si `apis` está vacía, se insertan 3 APIs en el grupo `Demo` apuntando a `http://127.0.0.1:<PORT>/api/mock/*` (*Pagos* con `json:status=ok`, *Inventario*, y *Notificaciones* por `POST` con `failure_threshold = 1`), 72 muestras históricas (~7 días), 2 incidentes resueltos y 1 registro de bienvenida en `email_logs`.

---

## 6. Superficie Completa de la API REST

### Públicas (sin autenticación) y Mock

| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/public/overview` | Estado global (`operational`, `degraded`, `outage`, `empty`), KPIs 24h, listado sanitizado de APIs, últimos 30 checks por API y últimos 15 incidentes. |
| `GET` | `/api/stats` | Estadísticas y series temporales. Query: `range`, `from`, `to`, `apiId`, `group`. |
| `GET` | `/api/stats/export.csv` | Descarga de reporte CSV (`reporte-apis-YYYY-MM-DD.csv`) con los mismos filtros. |
| `GET` | `/api/mock/payments` | Endpoint demo (`25–59 ms`), retorna `{ status: "ok", ... }`. |
| `GET` | `/api/mock/inventory` | Endpoint demo (`90–199 ms`), retorna catálogo simulado. |
| `GET`/`POST` | `/api/mock/notifications` | Endpoint demo; responde `200` o `503` según el estado simulado. |
| `GET` | `/api/mock/notifications/state` | Retorna `{ failing: boolean }`. |

### Autenticación (`/api/auth`)

| Método | Ruta | Auth / Descripción |
| :--- | :--- | :--- |
| `POST` | `/api/auth/login` | Pública. Recibe `{ email, password }`; retorna `{ token, user }` (JWT 24h). |
| `GET` | `/api/auth/me` | JWT. Retorna perfil del admin autenticado (sin `password_hash`). |
| `POST` | `/api/auth/change-password` | JWT. Recibe `{ currentPassword, newPassword }` (mínimo 6 caracteres). |

### Administración (requieren `Authorization: Bearer <token>`)

| Método | Ruta | Descripción |
| :--- | :--- | :--- |
| `GET` | `/api/admin/apis` | Lista todas las APIs con configuración completa (`headers` y `auth_config` parseados). |
| `POST` | `/api/admin/apis/test` | Prueba HTTP en seco sin persistir en BD (`executeHttpCheck`). |
| `POST` | `/api/admin/apis` | Crea una API y ejecuta revisión inicial inmediata (salvo `runInitialCheck: false`). |
| `PUT` | `/api/admin/apis/:id` | Actualiza la configuración de una API existente. |
| `PATCH` | `/api/admin/apis/:id/toggle` | Pausa o reanuda monitoreo (`paused` / `pending`). |
| `DELETE` | `/api/admin/apis/:id` | Elimina API (cascada sobre `checks` e `incidents`; `SET NULL` en `email_logs`). |
| `POST` | `/api/admin/apis/:id/check` | Fuerza revisión manual inmediata (`409` si ya hay una en curso). |
| `GET` | `/api/admin/settings` | Consulta configuración global y SMTP (nunca devuelve `smtp_pass`, solo `has_smtp_pass`). |
| `PUT` | `/api/admin/settings` | Actualiza settings; admite `clear_smtp_pass: true` o nuevo `smtp_pass`. |
| `POST` | `/api/admin/settings/test-email` | Envía correo de prueba a `to`; acepta `config` override antes de guardar. |
| `GET` | `/api/admin/emails` | Retorna últimos 100 registros de `email_logs` con `api_name`. |
| `POST` | `/api/mock/notifications/toggle` | Activa/desactiva falla simulada HTTP `503` en la API demo de notificaciones. |

---

## 7. Configuración, Comandos y Reglas Críticas para el Agente

### Variables de entorno (`.env.example` y defaults de código)

| Variable | Default / Ejemplo | Propósito |
| :--- | :--- | :--- |
| `PORT` | `3000` | Puerto HTTP del servidor Express y URL base para las APIs demo. |
| `ADMIN_EMAIL` | Código: `admin@apipulse.local` / `.env.example`: `admin@kaby.mx` | Correo del administrador inicial (solo si `users` está vacía). |
| `ADMIN_PASSWORD` | `Admin123!` | Contraseña del administrador inicial (se almacena con hash `bcryptjs`). |
| `JWT_SECRET` | Autogenerado en BD | Secreto JWT; si se omite se genera uno aleatorio de 32 bytes y se guarda en `settings`. |
| `DB_PATH` | `data/monitor.db` | Ruta opcional personalizada para la base de datos SQLite. |
| `DISABLE_MONITOR_LOOP` | No definida (loop activo) | Si vale `true`, desactiva el planificador automático (útil para pruebas). |

### Scripts (`package.json`)

```bash
npm install && npm --prefix client install   # Instalar dependencias de backend y frontend
npm run build                                 # Compilar frontend React en client/dist
npm start                                     # Iniciar Express + motor de monitoreo en :3000
npm run dev:server                            # Backend con recarga automática (node --watch)
npm run dev:client                            # Frontend Vite en :5173 con proxy /api -> :3000
```

### Contratos y reglas críticas de seguridad

1. **Sanitización pública:** `GET /api/public/overview` **nunca** debe exponer `headers_json`, `auth_config_json`, `body` ni `alert_emails`.
2. **Secretos SMTP:** `GET /api/admin/settings` y `PUT /api/admin/settings` **nunca** deben devolver `smtp_pass` en texto plano; solo el booleano `has_smtp_pass`.
3. **Serialización SQLite:** todo `BigInt` retornado por `node:sqlite` debe pasar por `toPlain()` antes de serializarse a JSON.
4. **Estados válidos de una API:** `pending`, `up`, `degraded`, `down`, `paused`.
5. **Concurrencia del monitor:** respetar el `Set` `inFlight` en `server/monitor.js` para evitar ejecuciones simultáneas duplicadas sobre la misma API.
6. **Diseño UI (`DESIGN.md`):** mantener estilo minimalista, sin barra lateral, fondo claro `#fafbfc`, cabecera superior discreta e índigo reservado para marca, foco y selección; siempre acompañar los colores de estado con texto.
7. **Pruebas aisladas:** al ejecutar pruebas automatizadas, usar `DISABLE_MONITOR_LOOP=true` y un `DB_PATH` temporal para no modificar `data/monitor.db` ni disparar correos reales.