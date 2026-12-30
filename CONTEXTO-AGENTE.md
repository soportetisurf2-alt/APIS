# API Pulse — Contexto Técnico para Agente

Documento de referencia con la arquitectura, lógica de monitoreo, modelo de datos, superficie REST y reglas de seguridad de **API Pulse (`v1.1.0` — Fase 1 Reliability & Security completada)**.

---

## 1. Resumen del Sistema y Stack Tecnológico

**API Pulse** es un portal web full-stack en español para monitorear sintéticamente la disponibilidad y latencia de endpoints HTTP/HTTPS, gestionar incidentes, enviar alertas por correo (modo simulado o SMTP real con cola outbox), mostrar un panel público de estado y generar estadísticas y reportes SLA descargables en **CSV** (UTF-8 BOM, protegido contra fórmulas) y **PDF/impresión**.

- **Backend:** Node.js 22+ (ESM, probado en v26.13.1), Express `4.21`, SQLite nativo (`node:sqlite` en modo `WAL`, `PRAGMA foreign_keys = ON`, `busy_timeout = 5000`), `jsonwebtoken`, `bcryptjs`, `nodemailer`, `dotenv` y módulos nativos (`node:crypto`, `node:dns`, `node:http`, `node:https`, `node:net`, `node:test`).
- **Frontend:** React `18`, Vite `6` (dev `:5173` con proxy `/api` → `:3000`), Tailwind CSS v4, Recharts y Lucide React.
- **Base de datos:** `data/monitor.db` (configurable mediante `DB_PATH`).
- **Pruebas:** `npm test` (`node --test test/*.test.js`), siempre aisladas en directorios temporales.

---

## 2. Arquitectura y Mapa de Archivos

### Backend (`server/`)

| Archivo | Responsabilidad principal |
| :--- | :--- |
| `server/index.js` | Arranque HTTP, `initDb(PORT)`, `createApp()`, loop de monitoreo y cierre limpio con drenaje (`SIGINT`/`SIGTERM`). |
| `server/app.js` | Fábrica Express `createApp()`: cabeceras de seguridad, `/api/health/live`, `/api/health/ready`, routers, archivos estáticos y manejo de errores redactado. |
| `server/db.js` | Esquema SQLite, migraciones numeradas idempotentes (`schema_migrations`), migración de cifrado `002_encrypt_existing_secrets`, bootstrap seguro de admin, `withTransaction()`, `toPlain()`, `closeDb()`. |
| `server/crypto.js` | Cifrado autenticado AES-256-GCM versionado (`enc:v1:...`), lectura de `SECRETS_ENCRYPTION_KEY` / `.secrets.key`, rotación (`SECRETS_ENCRYPTION_KEY_PREVIOUS`), enmascarado y redacción de secretos. |
| `server/ssrf.js` | Política SSRF centralizada (IPv4/IPv6/`::ffff:`, metadatos siempre bloqueados, allowlist configurable, excepción estricta `/api/mock/*`), `executeSafeHttpRequest` con DNS pinning, redirecciones hop-by-hop, strip de credenciales cross-origin y límite de bytes. |
| `server/rateLimit.js` | Limitador de tasa en memoria con `Retry-After` y limpieza periódica. |
| `server/backup.js` | Respaldo consistente WAL-safe (`VACUUM INTO`) y verificación (`PRAGMA integrity_check` + `foreign_key_check`), utilizable por CLI (`npm run backup`) o API. |
| `server/auth.js` | Cookies `HttpOnly` + `SameSite=Lax` + CSRF (`apipulse_csrf` / `X-CSRF-Token`), compatibilidad Bearer, sesiones revocables (`user_sessions`, `token_version`), rate-limit login y política de contraseñas. |
| `server/monitor.js` | Motor HTTP seguro, política de métodos de escritura, semáforo global + cola acotada, jitter inicial, state machine transaccional de incidentes, `recovery_threshold`, cola `notification_outbox` con reintentos, consolidación en `check_rollups`, salud del scheduler y cierre acotado. |
| `server/mailer.js` | Plantillas HTML/texto (`down`, `partial_recovery`, `recovery`, `test`), descifrado en memoria de `smtp_pass`, sanitización de URLs/errores/snippets y registro en `email_logs`. |
| `server/stats.js` | KPIs, series temporales, percentiles (`avg`, `min`, `max`, `p95`, `p99`), MTTR, SLA, validación estricta de rangos, filtrado `is_public`, ocultamiento de URLs privadas y CSV BOM con neutralización de fórmulas. |
| `server/routes/public.js` | `GET /api/public/overview`, `GET /api/stats`, `GET /api/stats/export.csv` (con `attachOptionalUser`). |
| `server/routes/admin.js` | Router protegido por `requireAdmin`: CRUD sanitizado, fusión de secretos, archivar/restaurar/eliminar con confirmación, «Probar solicitud», check manual con rate-limit, settings cifrados, outbox, salud detallada y respaldo. |
| `server/routes/mock.js` | Endpoints demo locales (`/payments`, `/inventory`, `/notifications`). |

### Frontend (`client/src/`)

| Archivo | Responsabilidad principal |
| :--- | :--- |
| `client/src/api.js` | Cliente `fetch` con `credentials: 'same-origin'`, envío automático de `X-CSRF-Token` y limpieza de `apipulse_token` legado en `localStorage`. |
| `client/src/App.jsx` | Navegación superior minimalista (sin barra lateral), manejo de sesión vía `/api/auth/me` y diálogo obligatorio `ForcePasswordChangeModal` cuando `must_change_password` es verdadero. |
| `client/src/components/LoginModal.jsx` | Login limpio sin credenciales por defecto ni hints inseguros; manejo claro de `429`. |
| `client/src/components/StatusDashboard.jsx` | Panel de estado con aviso de `schedulerStale`, etiqueta `Demo`, recuperación parcial y barra de 30 latidos accesible. |
| `client/src/components/StatsReports.jsx` | Reportes con carga diferida, gráficas Recharts, SLA, CSV BOM e impresión/PDF. |
| `client/src/components/AdminApis.jsx` | CRUD con secretos enmascarados (conservar/reemplazar/borrar), «Probar solicitud», aviso y autorización de métodos de escritura, `is_public`, `recovery_threshold`, archivado/restauración y eliminación confirmada por nombre. |
| `client/src/components/AdminAlertsSmtp.jsx` | Configuración SMTP, retención, concurrencia, `ssrf_allowlist`, privacidad pública, snippets, salud del motor, botón de respaldo SQLite, cola Outbox con reintento, historial de correos y cambio de contraseña. |

---

## 3. Variables de Entorno Clave

| Variable | Default | Uso |
| :--- | :--- | :--- |
| `PORT` | `3000` | Puerto HTTP del servidor y excepción local `/api/mock/*`. |
| `ADMIN_EMAIL` | `admin@apipulse.local` | Correo inicial si `users` está vacía. |
| `ADMIN_PASSWORD` | Aleatoria temporal | Si se omite, genera contraseña segura temporal y exige cambio al primer login. |
| `JWT_SECRET` | Autogenerado en BD | Secreto para firma JWT (mín. 16 chars). |
| `SECRETS_ENCRYPTION_KEY` | Archivo `.secrets.key` (local) | Clave AES-256-GCM de 32 bytes (64 hex o base64). Obligatoria en producción / `STRICT_SECRETS_KEY=true`. |
| `SECRETS_ENCRYPTION_KEY_PREVIOUS` | — | Clave anterior opcional para rotación. |
| `COOKIE_SECURE` | Auto (`https`) | Fuerza atributo `Secure` en cookies de sesión. |
| `ALLOWED_PRIVATE_HOSTS` | — | Allowlist SSRF adicional (`IP`, `IP:puerto`, CIDR IPv4 o hostname). |
| `ALLOW_LOCAL_MOCKS` | `true` | Permite `/api/mock/*` en `127.0.0.1`/`localhost` del mismo puerto. |
| `SEED_DEMO` | `true` | Solo aplica en BD nueva antes de `demo_seeded=true`. |
| `DB_PATH` | `data/monitor.db` | Ruta alternativa para pruebas o despliegue. |
| `DISABLE_MONITOR_LOOP` | `false` | Desactiva el planificador automático. |

---

## 4. Superficie REST (v1.1)

- **Salud pública:** `GET /api/health/live`, `GET /api/health/ready`.
- **Públicas (`attachOptionalUser`):** `GET /api/public/overview`, `GET /api/stats`, `GET /api/stats/export.csv`.
- **Autenticación:** `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`, `POST /api/auth/logout-all`, `POST /api/auth/change-password`.
- **Administración (`requireAdmin`):**
  - `GET /api/admin/apis` (`?includeArchived=true`), `POST /api/admin/apis`, `PUT /api/admin/apis/:id`, `PATCH /api/admin/apis/:id/toggle`
  - `POST /api/admin/apis/:id/archive`, `POST /api/admin/apis/:id/restore`, `DELETE /api/admin/apis/:id` (requiere `confirmName`)
  - `POST /api/admin/apis/test` (rate-limit `30/min`), `POST /api/admin/apis/:id/check` (rate-limit `30/min`)
  - `GET/PUT /api/admin/settings`, `POST /api/admin/settings/test-email` (rate-limit `5/5min`), `GET /api/admin/emails` (`limit`, `offset`)
  - `GET /api/admin/health`, `GET /api/admin/outbox`, `POST /api/admin/outbox/:id/retry`, `POST /api/admin/backup`

---

## 5. Respaldo, Restauración y Comandos

```powershell
npm test           # Ejecuta la suite aislada de pruebas (node:test)
npm run build      # Compila el frontend React en client/dist
npm run backup     # Genera y verifica respaldo WAL en data/backups/monitor-YYYYMMDD-HHMMSS.db
npm start          # Inicia Express + monitor
```

**Restauración de respaldo:**
1. Detener el servidor API Pulse.
2. Mover `data/monitor.db`, `data/monitor.db-wal` y `data/monitor.db-shm` a una carpeta de resguardo.
3. Copiar el respaldo verificado a `data/monitor.db` y asegurar la presencia de `.secrets.key` o `SECRETS_ENCRYPTION_KEY`.
4. Verificar con `node -e "..."` o iniciar el servicio y comprobar `GET /api/health/ready`.

---

## 6. Reglas Críticas para el Agente

1. **Nunca ejecutar pruebas sobre `data/monitor.db`**; usar siempre `DB_PATH` temporal y `DISABLE_MONITOR_LOOP=true`.
2. **Nunca exponer secretos en claro** (`smtp_pass`, `auth_config`, headers sensibles, `password_hash`, `.secrets.key`) en respuestas REST, CSV, logs o UI.
3. **Preservar `toPlain()`** para `BigInt` de `node:sqlite`.
4. **Respetar `DESIGN.md`:** minimalista, sin barra lateral, `#fafbfc`, índigo para marca/foco/selección, colores de estado con texto.
5. **Próxima fase:** Fase 2 — `P1-01` API Inspector, `P1-02` Live Monitoring SSE, `P1-03` SLOs extendidos, `P1-04` Detección de anomalías local y `P1-05` Modo NOC.
