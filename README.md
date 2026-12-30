# API Pulse — Portal de Monitoreo, Alertas y Estadísticas de APIs

Portal web completo en español para monitorear APIs HTTP/HTTPS de forma automática, enviar alertas por correo cuando alguna falle (o se recupere), consultar un panel público de estado y generar estadísticas/reportes descargables en CSV y PDF.

## Características principales

- **Panel de Estado público** (`/`): estado global, métricas de las últimas 24 horas (APIs operativas, disponibilidad %, latencia promedio, incidentes activos), filtros por grupo/estado/búsqueda, línea de tiempo interactiva de las últimas 30 revisiones por API e historial de incidentes.
- **Generador de Estadísticas y Reportes**: filtros por rango de fechas (`24 horas`, `7 días`, `30 días` o `Personalizado`), por grupo o por API individual. Incluye gráficas de disponibilidad, tasa de error, latencia promedio y P95, distribución de códigos HTTP, tabla SLA por API, descarga en **CSV (compatible con Excel)** y vista lista para **Imprimir / Guardar PDF**.
- **Panel de Administrador protegido con JWT**:
  - Alta, edición, pausa/reanudación, eliminación y prueba manual de APIs.
  - Soporte completo HTTP/HTTPS (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`), headers personalizados, body JSON, autenticación (`Bearer Token`, `API Key`, `Basic Auth`), validación de códigos HTTP (`2xx`, `200,201`, rangos) y validación de contenido (texto o `json:ruta=valor`).
  - Prueba de conexión en vivo antes de guardar.
  - Botón **«Simular Caída Demo»** para probar la detección de fallas y generación de alertas al instante.
- **Alertas por correo configurables**:
  - **Modo Prueba** (por defecto, sin credenciales): registra cada alerta en el historial con vista previa HTML completa.
  - **Modo SMTP Real**: compatible con Gmail (Contraseña de aplicación), Outlook/Office 365 o cualquier servidor SMTP corporativo, con botón para enviar correo de prueba.

## Requisitos

- Node.js 22+ (utiliza el módulo nativo `node:sqlite`).

## Instalación y arranque

```powershell
# 1. Instalar dependencias del servidor y del frontend
npm install
npm --prefix client install

# 2. Compilar el panel web
npm run build

# 3. Iniciar el portal
npm start
```

Abre en tu navegador: **http://localhost:3000**

## Acceso de Administrador inicial

- **Correo:** `admin@apipulse.local`
- **Contraseña:** `Admin123!`

Puedes cambiar la contraseña desde la pestaña **Alertas y Correo** una vez iniciada la sesión, o definir `ADMIN_EMAIL` y `ADMIN_PASSWORD` en un archivo `.env` (ver [.env.example](.env.example)).

## Cómo configurar correo real (SMTP)

1. Inicia sesión como **Administrador**.
2. Entra a la pestaña **Alertas y Correo**.
3. Cambia de **Modo Prueba** a **SMTP Real**.
4. Elige una plantilla rápida:
   - **Gmail:** `smtp.gmail.com`, puerto `587` (usa una *Contraseña de aplicación* de 16 caracteres).
   - **Outlook / Office 365:** `smtp.office365.com`, puerto `587`.
   - **Servidor propio:** ingresa tu host, puerto y si requiere SSL/TLS (`465`).
5. Ingresa los **destinatarios globales por defecto** (separados por comas).
6. Guarda los cambios y usa **Enviar correo de prueba** para verificar el envío.

## Cómo probar una alerta de caída en vivo

El portal incluye 3 APIs de demostración (`Demo`). Para probar todo el flujo de alertas:

1. Entra a **Administrar APIs**.
2. Haz clic en **«Simular Caída Demo»** (esto provoca que `/api/mock/notifications` responda HTTP `503` y la revisa de inmediato).
3. Verás la API en estado **Caída**, un incidente abierto en el **Panel de Estado** y el correo de alerta registrado en **Alertas y Correo → Historial de Correos** (con vista previa HTML).
4. Haz clic en **«Restaurar API Demo»** para ver cómo se resuelve el incidente y se genera el correo de recuperación.

## Scripts disponibles

- `npm start` — Inicia el servidor Express y el motor de monitoreo (sirve el panel compilado).
- `npm run dev:server` — Inicia el backend con recarga automática.
- `npm run dev:client` — Inicia Vite en modo desarrollo (puerto `5173` con proxy a `:3000`).
- `npm run build` — Compila el frontend React en `client/dist`.
