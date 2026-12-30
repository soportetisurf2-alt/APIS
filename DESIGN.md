# API Pulse

## Overview
Refinamiento de una herramienta de operación (modo Operate) para equipos que revisan disponibilidad y diagnostican fallos de APIs. La acción principal es reconocer servicios afectados, consultar revisiones y acceder a reportes. Se conservan nombre, marca índigo, fondo claro, contenido, endpoints y funciones existentes.

Plan previo a la implementación: conservar la marca y hacer que el historial de latidos sea el elemento propio del producto. Agrupar las cuatro métricas en una superficie, separar filtros de resultados y dar prioridad al estado global. Se descartó una nueva identidad oscura o una cuadrícula adicional de tarjetas porque no responden a la tarea.

Composición, alineada a la izquierda:

```
Marca              Navegación                 Acceso
Título del panel                      Actualización
Estado global                            Actualizar
Métricas: operativas | disponibilidad | latencia | incidentes
Servicios                                  Leyenda
Búsqueda                                   Filtros
Servicio / diagnóstico / historial de revisiones
Historial de incidentes
```

## Colors
- Canvas: `#f3f5fa` (`--canvas`).
- Superficie: `#ffffff` (`--surface`).
- Texto principal: `#18243c` (`--ink`).
- Texto secundario: `#52627b` (`--muted`).
- Marca y foco: `#4d47c4` (`--accent`).
- Borde: `#dce2ed` (`--line`).
Los colores verde, ámbar y rosa conservan el significado de operativa, degradada y caída. Siempre acompañar el estado con texto; no reutilizar estos colores como adorno.

## Typography
Inter es la familia existente; se conserva con fallback Segoe UI/sans-serif. Cuatro roles: título de página 26–32 px / 750 / 1.2; sección 20 px / 700 / 1.3; lectura 14–16 px / 400 / 1.5; auxiliar 12–13 px / 500 / 1.5. Los valores de métricas tienen una escala de datos de 25–30 px con cifras tabulares. Monoespaciada exclusivamente para métodos, URLs, códigos y datos técnicos.

## Layout
Ancho máximo existente de 80 rem. Escala de espaciado 8, 16, 24, 32, 48 y 64 px; 4 px para ajustes. Métricas en cuatro columnas de escritorio y dos de móvil. Controles de al menos 44 px de alto excepto revisiones compactas, que cuentan con navegación por flechas. Tablas conservan desplazamiento local. Filtros apilados en móvil; navegación horizontal accesible sin forzar el ancho del documento.

## Elevation & Depth
Vidrio solo en cabecera fija (blanco 88%, blur 12 px) y fondo de diálogos (blur 4 px). Luz ambiental índigo tenue localizada en la parte superior. Los resultados mantienen superficies opacas y bordes sin sombras repetidas.

## Shapes
Superficies principales de 12 px de radio; controles de 8–12 px. Píldoras reservadas a estados y etiquetas breves. El historial mantiene barras rectangulares con radio de 3 px.

## Components
- Cabecera: selección anunciada con aria-current, navegación nombrada y salto al contenido.
- Panel: jerarquía título → estado → métricas → servicios → incidentes. Error de actualización explícito aunque existan datos previos.
- Historial: una parada de tabulación por API, flechas izquierda/derecha e Inicio/Fin; detalle por foco y ratón, nombre accesible con estado, HTTP, latencia y error.
- Formularios: asociación de etiquetas, foco visible, validación de periodo y estados de espera/error.
- Diálogo compartido: HTML dialog, fondo inerte, Escape, scroll vertical y restauración del foco.
- Reportes: carga diferida, descarte de respuestas antiguas, exportación del periodo mostrado y encabezado imprimible basado en filtros aplicados.

## Do's and Don'ts
Mantener texto y datos reales. No añadir métricas, testimonios ni gráficos decorativos. Mantener imágenes completas si se incorporan; actualmente el proyecto no utiliza fotografías o capturas. Respetar movimiento reducido. Conservar semántica, contraste y estados al ampliar componentes.

Actualización de composición: en pantallas de 1200 px o más, navegación lateral fija de 256 px (232 px hasta 1439 px), fondo #292653, texto claro y selección lavanda. El lienzo mantiene las superficies claras. Esta zona concentra el peso de marca; no extender el índigo profundo a tablas ni formularios. En móvil, la navegación permanece en cabecera para conservar espacio de lectura. La navegación lateral se elimina en impresión.

Dirección vigente tras corrección del usuario: minimalista, sin barra lateral. Sustituye la actualización anterior sobre navegación lateral. Cabecera superior discreta; fondo casi blanco #fafbfc; sin luz ambiental decorativa; métricas sin tarjetas independientes; servicios separados por líneas finas y espacio; índigo reservado a marca, foco y selección. Se eliminó del código la barra lateral y su texto adicional.
