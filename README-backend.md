# Agenda Empresarias Sevillanas - backend seguro (fase de migracion)

Esta rama prepara la sustitucion del acceso directo navegador -> n8n por una API autenticada con sesiones de servidor y una base SQLite persistente. El frontend actual todavia requiere adaptacion para consumir esta API; no desplegar ni cambiar EasyPanel hasta terminar esa conexion y completar la configuracion de persistencia y credenciales.

## Requisitos

- Node.js 24 o Docker.
- Volumen persistente montado en `/data`.
- HTTPS en el proxy inverso. La cookie de sesion se marca `Secure`, `HttpOnly` y `SameSite=Strict`.
- `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` y, opcionalmente, `BOOTSTRAP_ADMIN_ID` / `BOOTSTRAP_ADMIN_NAME` configurados como secretos del servidor.
- `APP_ORIGIN` con el origen HTTPS exacto de la aplicacion.

El primer inicio crea el perfil administrativo solo si la base no contiene credenciales. No introducir contrasenas en el repositorio, frontend, hojas o workflow. La administradora crea o importa integrantes y asigna credenciales individuales desde un panel que queda pendiente de integrar.

## Arquitectura introducida

- Roles y permisos editables almacenados en SQLite, con excepciones individuales.
- Control de acceso en servidor para operaciones de eventos, asistencia y administracion.
- Inscripcion asociada a la identidad de la sesion, no a un identificador elegido desde el navegador.
- Transacciones `BEGIN IMMEDIATE` para reservar plazas y evitar sobreaforo ante solicitudes simultaneas.
- Eventos reservados filtrados al leer agenda y detalle.
- Auditoria de cambios relevantes.
- Importacion inicial de miembros, eventos y respuestas desde el webhook existente, bajo accion administrativa. La importacion no elimina filas del origen.

## Migracion de datos

1. Mantener sin cambios la hoja y el workflow actuales.
2. Configurar `LEGACY_N8N_DATA_URL` solo en el servidor con el endpoint GET vigente.
3. Importar una vez con `POST /api/admin/import-legacy` tras iniciar sesion como administradora.
4. Comparar recuentos y una muestra de eventos/asistencias antes de dirigir el frontend al backend.
5. Mantener exportacion de respaldo de Google Sheets y una copia de `/data/agenda.sqlite` antes de cualquier migracion o actualizacion.

El importador es aditivo y conserva identificadores actuales. La configuracion de elegibilidad de eventos importados parte de todas las integrantes de la Junta; revisar restricciones individuales antes de habilitar inscripciones.

## Limites de esta fase

No se ha integrado aun la interfaz de inicio de sesion y permisos, el boton de calendario, la API de Drive ni las subidas reanudables. Tampoco se debe apagar el workflow n8n ni migrar produccion hasta que esas piezas y la prueba de restauracion esten listas. El modulo opcional de ficha de comunicacion permanece fuera del alcance implementado.

## Variables de entorno

- `PORT` (3000)
- `DATA_DIR` (`/data` en Docker)
- `APP_ORIGIN` (origen HTTPS exacto)
- `BOOTSTRAP_ADMIN_EMAIL`
- `BOOTSTRAP_ADMIN_PASSWORD` (14 caracteres minimo; almacenada con scrypt)
- `BOOTSTRAP_ADMIN_ID`, `BOOTSTRAP_ADMIN_NAME`
- `LEGACY_N8N_DATA_URL` (solo para importacion administrativa inicial)

La base incluye datos y metadatos personales: limitar los respaldos al equipo autorizado y conservarlos segun la politica de la asociacion.
