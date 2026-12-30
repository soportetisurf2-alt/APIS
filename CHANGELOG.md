# CHANGELOG — API Pulse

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
