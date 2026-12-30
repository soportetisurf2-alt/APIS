# API Pulse — Contexto Técnico para Agente

Documento de referencia con la arquitectura, lógica de monitoreo, modelo de datos, superficie REST y reglas de seguridad de **API Pulse (`v2.0.0` — Fases 1, 2, 3 y 4 completadas)**.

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
| `server/monitor.js` | Motor HTTP seguro, política de métodos de escritura, semáforo global + cola acotada, jitter inicial, state machine transaccional de incidentes, `recovery_threshold`, cola `notification_outbox` con reintentos, consolidación en `check_rollups`, timings/TLS, anomalías locales, emisión SSE, salud del scheduler y cierre acotado. |
| `server/events.js` | Bus de eventos versionado en memoria con buffer circular (`200`) y resincronización por `Last-Event-ID` para SSE. |
| `server/anomaly.js` | Detector local de anomalías de latencia basado en mediana y MAD (excluye caídas y demo), racha mínima anti-picos y resolución automática. |
| `server/audit.js` | Registro `audit_logs` append-only con sanitización recursiva de secretos. |
| `server/maintenance.js` | Ventanas de mantenimiento (`mute_alerts` vs `suspend_checks`) y cálculo exacto de solapamiento excluido de SLO. |
| `server/notifications.js` | Canales multicanal (`email`/`webhook` con SSRF y cifrado) y políticas de enrutamiento por severidad/alcance/horario. |
| `server/mailer.js` | Plantillas HTML/texto (`down`, `partial_recovery`, `recovery`, `test`), descifrado en memoria de `smtp_pass`, sanitización de URLs/errores/snippets y registro en `email_logs`. |
| `server/stats.js` | KPIs, series temporales, percentiles (`avg`, `min`, `max`, `p95`, `p99`), MTTR, SLA, validación estricta de rangos, filtrado `is_public`, ocultamiento de URLs privadas y CSV BOM con neutralización de fórmulas. |
| `server/routes/public.js` | `GET /api/public/overview`, `GET /api/stats`, `GET /api/stats/export.csv` (con `attachOptionalUser`). |
| `server/routes/admin.js` | Router protegido por `requireAdmin`/`requireOperator`/`requireViewer`: CRUD sanitizado, fusión de secretos, archivar/restaurar/eliminar con confirmación, «Probar solicitud», check manual con rate-limit, settings cifrados, outbox, salud detallada, respaldo y montaje de rutas Enterprise. |
| `server/topology.js` | Grafo de dependencias dirigidas (`declared`/`observed`), detección de ciclos/huérfanos e impacto potencial upstream sin fabricar fallos. |
| `server/journeys.js` | Motor de synthetic journeys con sustitución declarativa `{{var}}`, extracción JSON/header en memoria, redacción total de secretos y política SSRF/escritura por paso. |
| `server/workers.js` | Registro y autenticación de workers multipunto (`apw_...`), ingesta idempotente (`submission_id`), salud de heartbeat (`stale` = `unknown`) y evaluación de quorum. |
| `server/importer.js` | Parser seguro de OpenAPI 3.x / Swagger 2.0 (JSON/YAML) y Postman v2.x sin `$ref` remotos, sin scripts, sin secretos en claro y sin ejecución HTTP al importar. |
| `server/correlation.js` | Correlación temporal/topológica/regional con grupos sugeridos, evidencia, limitaciones y generación opcional de W3C `traceparent`. |
| `server/routes/enterprise.js` | Routers `createEnterpriseAdminRouter()` (`/api/admin/...`) y `createWorkerIngestRouter()` (`/api/workers/...`). |
| `server/routes/mock.js` | Endpoints demo locales (`/payments`, `/inventory`, `/notifications`). |

### Frontend (`client/src/`)

| Archivo | Responsabilidad principal |
| :--- | :--- |
| `client/src/api.js` | Cliente `fetch` con `credentials: 'same-origin'`, envío automático de `X-CSRF-Token` y limpieza de `apipulse_token` legado en `localStorage`. |
| `client/src/App.jsx` | Navegación superior minimalista (sin barra lateral), manejo de sesión vía `/api/auth/me` y diálogo obligatorio `ForcePasswordChangeModal` cuando `must_change_password` es verdadero. |
| `client/src/components/LoginModal.jsx` | Login limpio sin credenciales por defecto ni hints inseguros; manejo claro de `429`. |
| `client/src/components/StatusDashboard.jsx` | Panel de estado con aviso de `schedulerStale`, `Sin datos recientes`, Modo NOC pantalla completa/alto contraste, reloj + zona horaria, SSE live refresh (fallback 15 s), filtros extendidos, etiqueta `Demo`, recuperación parcial y barra de 30 latidos accesible. |
| `client/src/components/ApiInspector.jsx` | Inspector técnico por API: waterfall solo con fases realmente medidas, certificado TLS, SLO/presupuesto de error, anomalía activa e historial paginado con filtros. |
| `client/src/components/LiveMonitor.jsx` | Flujo en vivo vía SSE (`/api/admin/events`), pausa visual, filtros, búsqueda, deduplicación por ID e indicador de conexión real. |
| `client/src/components/IncidentsCenter.jsx` | Centro operativo de incidentes con ack, asignación, causa, notas, cierre manual auditado y línea cronológica. |
| `client/src/components/MaintenanceManager.jsx` | Gestión de ventanas de mantenimiento (`mute_alerts` / `suspend_checks`, exclusión de SLO y cancelación). |
| `client/src/components/AdminOpsPanels.jsx` | Sub-paneles de Configuración: Canales y Reglas, Usuarios y Roles (RBAC) y Auditoría. |
| `client/src/components/ServiceTopology.jsx` | Mapa de dependencias dirigidas (estado propio vs posible causa upstream) y vista de correlación sugerida. |
| `client/src/components/JourneysManager.jsx` | Editor y ejecutor de synthetic journeys encadenados con historial paso a paso sanitizado. |
| `client/src/components/ImportModal.jsx` | Modal de vista previa e importación selectiva OpenAPI / Postman con deduplicación. |
| `client/src/components/EnterpriseOpsPanels.jsx` | Sub-paneles `WorkersPanel` (multipunto y quorum) y `TelemetryPanel` (W3C `traceparent` y ventana de correlación). |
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
  - **Fase 2:** `GET /api/admin/apis/:id`, `GET /api/admin/apis/:id/checks`, `GET /api/admin/apis/:id/diagnostics`, `GET /api/admin/anomalies`, `GET /api/admin/events` (SSE autenticado)
  - **Fase 3 (RBAC por rol):** `GET/PATCH /api/admin/incidents`, `POST /api/admin/incidents/:id/notes`, `GET/POST/PATCH /api/admin/maintenance`, `GET/POST/PUT/DELETE /api/admin/channels`, `POST /api/admin/channels/:id/test`, `GET/POST/PATCH/DELETE /api/admin/alert-policies`, `GET/POST/PATCH /api/admin/users`, `POST /api/admin/users/:id/revoke-sessions`, `GET /api/admin/audit`
  - **Fase 4 (Enterprise):**
    - Topología: `GET /api/admin/topology`, `GET/POST/PATCH/DELETE /api/admin/services`, `GET/POST/PATCH/DELETE /api/admin/dependencies`
    - Journeys: `GET/POST/PATCH/DELETE /api/admin/journeys`, `POST /api/admin/journeys/:id/run`, `GET /api/admin/journeys/:id/runs`
    - Multipunto: `GET/POST/PATCH/DELETE /api/admin/workers`, `POST /api/admin/workers/:id/rotate-token`, `GET /api/admin/multipoint/summary`, `POST /api/workers/heartbeat`, `POST /api/workers/results` (Bearer worker token)
    - Importador: `POST /api/admin/import/preview`, `POST /api/admin/import/commit`
    - Correlación y telemetría: `GET /api/admin/correlations`, `GET /api/admin/telemetry`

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
5. **Próxima fase:** Fase 4 (opcional / Enterprise) — `P2-01` Mapa de dependencias, `P2-02` Synthetic Journeys, `P2-03` Monitoreo multipunto, `P2-04` Importador OpenAPI/Postman y `P2-05` Correlación de eventos.
