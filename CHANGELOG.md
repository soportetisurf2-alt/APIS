# CHANGELOG — API Pulse

## v2.0.0 — Fase 4: Enterprise (2026-12-30)

Implementación completa de los ítems P2-01 a P2-05 sobre la rama `apis-completos`, sin dependencias npm adicionales y preservando la estética minimalista sin barra lateral.

### Nuevas capacidades
- **Migración `005_phase4_enterprise`:** columnas `apis.{quorum_required, multi_point_status}` y `checks.{worker_id, location, correlation_id}`; tablas `services`, `service_dependencies`, `journeys`, `journey_steps`, `journey_runs`, `journey_step_results`, `monitor_workers` y `worker_check_results`.
- **P2-01 (Mapa de dependencias / Service Topology):** `server/topology.js` y `ServiceTopology.jsx` con relaciones dirigidas (`hard`/`soft`/`async`), origen `declared` vs `observed`, detección de ciclos y nodos huérfanos, sin fabricar fallos en dependientes (muestra *«Posible causa por dependencia caída»*), RBAC y enlace al inspector.
- **P2-02 (Synthetic Journeys):** `server/journeys.js` y `JourneysManager.jsx` con pasos HTTP encadenados, sustitución estrictamente declarativa `{{var}}` (sin `eval`), extracción JSON/header en memoria, redacción total de secretos/tokens en BD y logs, validación SSRF/timeout/métodos de escritura por paso y abortado de pasos dependientes.
- **P2-03 (Monitoreo multipunto):** `server/workers.js` y `WorkersPanel` con registro de workers, token único hasheado (SHA-256 + `timingSafeEqual`), endpoints `POST /api/workers/heartbeat` y `POST /api/workers/results` idempotentes (`submission_id`), evaluación de quorum (`regional_issue` vs `global_outage`) y workers sin heartbeat marcados como estado `unknown` (nunca como caída de API).
- **P2-04 (Importador OpenAPI y Postman):** `server/importer.js` e `ImportModal.jsx` con soporte OpenAPI 3.x / Swagger 2.0 (JSON y YAML seguro sin `eval`) y Postman Collection v2.x, bloqueo de `$ref` remotos, omisión de scripts y secretos en claro, deshabilitación por defecto de métodos de escritura, deduplicación (`skip`/`update`) y cero peticiones ejecutadas al importar.
- **P2-05 (Correlación de eventos y telemetría):** `server/correlation.js` y `TelemetryPanel` con grupos sugeridos por ventana temporal, topología y ubicación con evidencia y limitaciones explícitas, más propagación opcional (apagada por defecto) de cabecera W3C `traceparent` en checks y journeys.

## v1.3.0 — Fase 3: Operations (2026-12-30)

Implementación completa de los ítems P1-06 a P1-10 sobre la rama `apis-completos`, conservando la estética minimalista sin barra lateral.

### Nuevas capacidades
- **Migración `004_phase3_operations`:** columnas de gestión en `incidents` (`severity`, `acknowledged_at`, `acknowledged_by`, `assigned_to`, `tags_json`, `cause_confidence`, `cause_summary`, `resolution_notes`, `postmortem`), `checks.in_maintenance`, `notification_outbox.{channel_id, channel_type}` y tablas `incident_events`, `maintenance_windows`, `notification_channels`, `alert_policies` y `audit_logs`.
- **P1-06 (Ventanas de mantenimiento):** `server/maintenance.js` y `MaintenanceManager.jsx` con alcance global/grupo/API, modo `mute_alerts` (default, conserva checks) vs `suspend_checks`, exclusión explícita de SLO (`exclude_from_slo`), zona horaria y cancelación sin duplicar incidentes.
- **P1-07 (Centro de incidentes):** `IncidentsCenter.jsx` con filtros, línea cronológica `incident_events` (automático vs usuario), reconocimiento (ack), asignación, causa (`unknown`/`probable`/`confirmed`), notas y cierre manual con justificación obligatoria y auditada.
- **P1-08 (Alertas multicanal y políticas):** `server/notifications.js` con canales `email`/`webhook` (cifrados, enmascarados y validados por SSRF), políticas por alcance/severidad/eventos/horario silencioso (`quiet_hours_json`) y modo simulado por defecto en outbox unificado.
- **P1-09 (RBAC y auditoría):** roles `admin`, `operator` y `viewer` aplicados en servidor (`requireAdmin`, `requireOperator`, `requireViewer`), gestión de usuarios/sesiones en UI (impide desactivar al último admin y revoca sesiones al desactivar/cambiar rol) y `audit_logs` append-only sanitizado sin secretos (`server/audit.js`).
- **P1-10 (Reportes operativos):** comparativa automática contra periodo anterior, desglose de incidentes por severidad, tiempo excluido por mantenimiento, selector de vista **Ejecutiva / Técnica** sobre la misma fuente de cálculo y columnas actualizadas en CSV BOM.

## v1.2.0 — Fase 2: Observability (2026-12-30)

Implementación completa de los ítems P1-01 a P1-05 sobre la rama `apis-completos`, manteniendo intacto el diseño minimalista sin barra lateral.

### Nuevas capacidades
- **P1-01 (API Inspector):**
  - Migración `003_phase2_observability` con columnas de metadatos (`environment`, `criticality`, `owner`, `tags_json`, `slo_target_pct`, `slo_latency_ms`, `ssl_warn_days`, `ssl_critical_days`, `last_tls_json`) y tiempos/TLS en `checks` (`timings_json`, `tls_json`, `http_version`, `redirect_count`).
  - Instrumentación real en `server/ssrf.js` para medir `dnsMs`, `tcpMs`, `tlsMs`, `ttfbMs`, `downloadMs` y `totalMs`, más extracción del certificado TLS en HTTPS (`valid`, `subjectCN`, `issuer`, `validTo`, `daysRemaining`, `protocol`).
  - Nuevos endpoints: `GET /api/admin/apis/:id`, `GET /api/admin/apis/:id/checks` (paginado y filtrable) y `GET /api/admin/apis/:id/diagnostics`.
  - Nuevo componente `ApiInspector.jsx` accesible desde Dashboard, En vivo y Administración.
- **P1-02 (Live Monitoring con SSE):**
  - Bus de eventos en memoria `server/events.js` con buffer circular (`200` eventos) y resincronización por `Last-Event-ID`.
  - Stream autenticado `GET /api/admin/events` (cookie HttpOnly o Bearer, sin JWT en URL, heartbeat cada 20 s).
  - Nuevo componente `LiveMonitor.jsx` con pausa visual, filtros, búsqueda, deduplicación por ID e indicador de conexión real.
  - Actualización en vivo del `StatusDashboard` cuando el administrador está conectado, manteniendo fallback de 15 s.
- **P1-03 (SLO y métricas observables):**
  - SLO configurable por API (`slo_target_pct`), cálculo de presupuesto de error restante, cobertura (%), `p50`/`p95`/`p99` excluyendo latencias nulas, valores `N/A` cuando no hay muestras, recorte exacto de incidentes al rango de reporte y disponibilidad estimada por tiempo.
  - Columnas adicionales en exportación CSV preservando UTF-8 BOM y neutralización de fórmulas.
- **P1-04 (Detección local de anomalías):**
  - Nuevo módulo `server/anomaly.js` basado en mediana y MAD sobre muestras válidas excluyendo caídas y datos demo.
  - Tabla `anomaly_events` con índice único parcial para deduplicación, racha mínima anti-picos, cooldown y resolución automática.
  - Endpoint `GET /api/admin/anomalies` y configuración en `AdminAlertsSmtp.jsx`.
- **P1-05 (Modo NOC y experiencia de dashboard):**
  - Modo pantalla completa de alto contraste con reloj + zona horaria, servicios críticos afectados, disponibilidad por grupo y alertas de certificados TLS próximos a vencer.
  - Detección explícita de `Sin datos recientes` (`isStaleData` / `stale_check_multiplier`) para nunca mostrar estado verde engañoso.
  - Filtros extendidos por ambiente, criticidad, estado (`Sin revisar`, `Sin datos recientes`), propietario y etiquetas.

## v1.1.0 — Fase 1: Reliability & Security (2026-12-30)

Implementación completa de los ítems P0-01 a P0-08 del plan maestro de mejoras, preservando el diseño minimalista sin barra lateral y los datos existentes de v1.0.0.

### Seguridad y privacidad
- **P0-01 (Sesiones y credenciales):**
  - Migración del panel web a cookies `HttpOnly`, `SameSite=Lax` (`Secure` bajo HTTPS o `COOKIE_SECURE=true`) con protección CSRF (`apipulse_csrf` + cabecera `X-CSRF-Token`).
  - Compatibilidad con `Authorization: Bearer <token>`.
  - Sesiones revocables en servidor (`user_sessions`) y `token_version` en `users`.
  - Revocación automática al cerrar sesión (`/api/auth/logout`, `/api/auth/logout-all`) o cambiar contraseña.
  - Rate limit en `/api/auth/login` (por IP y por IP+correo), comparación `bcrypt` constante contra usuarios inexistentes y política de contraseñas (mín. 10 caracteres, mayúscula, minúscula y número).
  - Eliminación del secreto JWT fallback y de credenciales de ejemplo en `LoginModal`. Bootstrap de administrador con contraseña aleatoria temporal y cambio obligatorio (`must_change_password`) si `ADMIN_PASSWORD` no está definido.
- **P0-02 (Cifrado y sanitización de secretos):**
  - Nuevo módulo `server/crypto.js` con cifrado autenticado AES-256-GCM versionado (`enc:v1:...`).
  - Lectura de `SECRETS_ENCRYPTION_KEY` desde entorno o generación local segura en `<carpeta_db>/.secrets.key` fuera de SQLite; fallo explícito en `NODE_ENV=production` / `STRICT_SECRETS_KEY=true`. Soporte de rotación mediante `SECRETS_ENCRYPTION_KEY_PREVIOUS`.
  - Migración automática `002_encrypt_existing_secrets` que cifra `settings.smtp_pass`, `apis.auth_config_json` y headers sensibles, verificando el descifrado antes de confirmar la transacción.
  - Respuestas administrativas enmascaradas (`has_token`, `has_keyValue`, `has_password`, `sensitive_headers`) con edición que permite conservar, reemplazar o borrar explícitamente.
  - Redacción de secretos en errores, logs, snippets, correos y URLs. Captura de `response_snippet` desactivada por defecto (`capture_response_snippets = 'false'`).
- **P0-03 (Política SSRF y seguridad HTTP):**
  - Nuevo módulo `server/ssrf.js` que valida formato, esquemas (`http`/`https`), credenciales en URL, resolución DNS (IPv4 e IPv6, incluyendo `::ffff:`), pinning de IP en conexión, validación TLS estricta (`rejectUnauthorized: true`), redirecciones salto a salto, eliminación de credenciales al cambiar de origen y límite de tamaño de respuesta.
  - Bloqueo permanente de metadatos cloud (`169.254.169.254`, `169.254.170.2`, `fd00:ec2::254`, `metadata.google.internal`).
  - Allowlist configurable (`ALLOWED_PRIVATE_HOSTS` + `settings.ssrf_allowlist`). La migración auto-detecta hosts privados existentes (como `172.16.2.20`) para no interrumpir el monitoreo actual.
  - Excepción local estricta únicamente para `/api/mock/*` en el puerto del servidor.
- **P0-04 (Métodos con efectos secundarios):**
  - `POST/PUT/PATCH/DELETE` requieren autorización explícita (`allow_write_method` / `write_method_confirmed`) tanto en prueba manual como en monitoreo automático.
  - No se ejecuta check inicial automático en métodos de escritura sin consentimiento.
  - Etiqueta actualizada en UI a **«Probar solicitud»** con aviso claro.
- **P0-05 (Superficie REST, privacidad y CSV):**
  - Flag `is_public` por API para filtrar vistas y reportes públicos.
  - Ocultamiento de URLs internas/privadas para usuarios anónimos (`public_hide_private_urls = 'true'`).
  - Validación estricta de tipos, rangos, longitudes, fechas y filtros (`400` ante entradas inválidas).
  - Neutralización de fórmulas CSV (`=`, `+`, `-`, `@`, `\t`, `\r`) preservando UTF-8 BOM.
  - Rate limit en pruebas manuales (`30/min`) y correo de prueba (`5/5min`).
  - Cabeceras de seguridad básicas (`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`) y desactivación de `X-Powered-By`.

### Confiabilidad y persistencia
- **P0-06 (Motor de monitoreo confiable):**
  - Semáforo global configurable (`max_concurrent_checks`, default `5`), cola acotada (`200`) y dispersión inicial anti-burst.
  - Registro de `scheduled_at`, `started_at`, `finished_at`, `error_category`, `response_bytes`, `origin` e `is_demo`.
  - Endpoints `/api/health/live`, `/api/health/ready` y `/api/admin/health`.
  - Indicador `schedulerStale` en `/api/public/overview` y aviso visual en el dashboard.
  - Cierre limpio con drenaje acotado en `SIGINT`/`SIGTERM`.
- **P0-07 (Incidentes transaccionales y Outbox):**
  - Persistencia atómica (`BEGIN IMMEDIATE`) de check, estado de API, incidente e inserción en `notification_outbox`.
  - Índice único parcial que garantiza máximo un incidente abierto por `(api_id, incident_type)`.
  - Distinción de `first_failure_at`, `confirmed_at`, recuperación parcial (`partial_degraded` + plantilla `partial_recovery`) y recuperación total (`full`).
  - Confirmación de recuperación configurable (`recovery_threshold`).
  - Reintentos controlados con backoff exponencial, cancelación de alertas obsoletas y botón de reintento manual.
- **P0-08 (Migraciones, archivado, rollups y respaldo):**
  - Sistema `schema_migrations` numerado e idempotente.
  - Archivado lógico (`/archive`, `/restore`) separado de eliminación definitiva (con confirmación por nombre exacto).
  - Retención configurable (`retention_days`, default `90`) con consolidación previa en `check_rollups`.
  - Respaldo consistente WAL-safe con `VACUUM INTO` (`server/backup.js`, `npm run backup` y `POST /api/admin/backup`) con verificación automática de integridad y claves foráneas.
  - Bandera `demo_seeded` para evitar regenerar APIs demo al eliminar o archivar todas las APIs.

### Pruebas y verificación
- Suite automatizada `node:test` (`npm test`) con 15 pruebas aisladas (sin tocar `data/monitor.db`): cifrado, rotación, redacción, SSRF, redirecciones, cookies HttpOnly/CSRF, revocación, rate-limit, incidentes, recuperación parcial, outbox, migración de copia real de `data/monitor.db`, rollups, privacidad y neutralización CSV.

### Próximos pasos (Fase 2 — Observability)
- `P1-01`: API Inspector (detalle técnico, waterfall medido, certificados TLS e historial paginado).
- `P1-02`: Live Monitoring con SSE autenticado y fallback de 15 s.
- `P1-04`: Detección local de anomalías (mediana/MAD).
