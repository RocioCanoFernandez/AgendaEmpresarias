# Agenda de Empresarias Sevillanas

## Alcance actual de esta rama

Esta entrega sustituye el acceso compartido por una API autenticada con sesiones en servidor y una base SQLite persistente. El frontend consume esa API; no conserva contraseñas, identidad, permisos ni datos de agenda en localStorage.

Implementado:

- Roles almacenados en base de datos y permisos individuales configurables por API. Las operaciones sensibles verifican permisos en el servidor.
- Acceso a eventos y visibilidad restringida comprobados en backend.
- Alta de asistencia ligada a la identidad de la sesión. Las plazas se reservan en transacción SQLite para evitar sobreaforo ante solicitudes concurrentes.
- Solicitud, confirmación, cancelación y registro posterior de asistencia. La elegibilidad de sustitutas depende de que la titular no tenga solicitud o confirmación activa.
- Selección de grupos y personas concretas, aforo, representantes, sustitutas y personas autorizadas a confirmar desde el formulario.
- Botón desplegable Add to Calendar Button fijado a 3.7.0. El HTML se sirve localmente desde el paquete npm instalado en la imagen. Se conserva el enlace de descarga .ics generado por el backend.
- Exportación iCalendar con UID estable, zona `Europe/Madrid`, horario de verano e invierno, fin exclusivo para eventos de día completo, cruce de medianoche y escape/plegado UTF-8. Los eventos cancelados, no exportables y restringidos no se exportan.
- Registro de operaciones relevantes y retirada de sesiones activas cuando se cambian credenciales, rol o estado de una integrante.

Pendiente antes de considerar la agenda operativa en producción:

- Implementar el módulo de fotografías y vídeos con subida privada y reanudable a Drive, creación/vinculación de carpetas, validación de contenido y límites, y control de concurrencia.
- Añadir una pantalla para consultar el registro de auditoría. La pantalla administrativa de integrantes, credenciales, roles, permisos e importación ya está conectada.
- Configurar la cuenta institucional autorizada de Google Drive en el servidor y verificar su almacenamiento/cuota, permisos y unidad compartida. No se debe compartir ni alterar la carpeta institucional hasta validar el acceso.
- Configurar la importación inicial desde n8n, comprobar recuentos y excepciones de elegibilidad con la Junta y preparar copia/restauración de la base persistente.
- Completar pruebas de integración autenticadas y pruebas reales en Safari de escritorio, Safari en iOS y Chrome en Android.
- Revisar cabeceras CSP, HTTPS, persistencia, copias de seguridad y procedimiento de baja de usuarias antes de cambiar el origen publicado.

No se ha cambiado el calendario publicado ni el workflow activo de n8n. Esta rama no debe desplegarse como sustitución todavía.

## Estado actual de la conexión de Drive

La credencial OAuth2 `Google Drive EMPRESARIAS` se ve conectada en n8n, dentro del mismo proyecto Personal que contiene el workflow actual. El workflow publicado aún no contiene la rama Drive. El código de esta carpeta ya incluye rutas de subida autorizadas, fragmentos reanudables hasta la aplicación, validación de firma básica, límite configurable, creación/vinculación de carpetas por ID, metadatos de archivo y eliminación del temporal al confirmar la subida. La transferencia final a Drive no funcionará hasta que se añada y pruebe la rama descrita en `DRIVE_N8N_CONTRACT.md`.

Se intentó leer el ID raíz con la cuenta de Google Drive conectada a ChatGPT y esa cuenta recibió 404. Es una conexión diferente de la credencial OAuth de n8n, así que no permite concluir si la credencial de n8n ve la carpeta. La verificación debe hacerse mediante el nodo n8n que usa `Google Drive EMPRESARIAS`.

Variables adicionales para el backend: `DRIVE_N8N_WEBHOOK_URL`, `DRIVE_N8N_WEBHOOK_TOKEN`, `DRIVE_ROOT_FOLDER_ID` y `MAX_MEDIA_MB` (por defecto 100). URL y token son secretos del servidor; el ID raíz se configura solo en el servidor. Configurar también en n8n un límite de payload que admita ese tamaño. Mantener el límite de aplicación bajo el límite real de n8n. No guardar datos binarios en el historial de ejecuciones más tiempo del imprescindible.

## Decisión pendiente de Drive

La carpeta indicada por la asociación pertenece a una cuenta convencional de Drive. La documentación de Google indica que las cuentas de servicio no tienen cuota propia ni pueden ser propietarias de archivos; para guardar en Mi unidad deben actuar mediante OAuth de una persona, y para una unidad compartida deben cargar allí. Para esta aplicación el encaje previsto es Drive API desde el backend con autorización central de la cuenta institucional, token de actualización guardado solo como secreto de servidor y acceso de alcance mínimo. El flujo reanudable de Drive es apropiado para archivos móviles y permite consultar el progreso/reanudar tras interrupciones. No usar la conexión personal de cada integrante.

Se ha verificado en n8n la credencial `Google Drive EMPRESARIAS` con estado conectado. Está guardada en el proyecto Personal y n8n indica que compartir credenciales con otras personas requiere otro plan. También se revisó el flujo publicado `Agenda Comité - Empresarias Sevillanas`: sus nodos leen y escriben en Google Sheets y no contienen operaciones de Drive. Así, la credencial existe pero no hay una ruta Drive reutilizable desde el backend; no se modifica ni se añade ningún workflow de n8n.

Antes de implementar la subida hay que comprobar que la cuenta conectada es efectivamente la institucional, autorizar su acceso desde el backend con un mecanismo centralizado y seguro, comprobar acceso al ID raíz `1s76WzSM7dkKT0iQBJHG07I2rQxOeN1Tx` y la cuota disponible; el ID debe guardarse en configuración privada. No se han creado carpetas, subido archivos ni cambiado permisos en Drive.

## Instalación y configuración

Requiere Node.js 24 o Docker y conexión HTTPS en el proxy. La cookie de sesión se configura `Secure`, `HttpOnly` y `SameSite=Strict`.

Variables del servidor:

- `PORT` (por defecto 3000)
- `DATA_DIR` (en Docker, volumen persistente `/data`)
- `APP_ORIGIN` (origen HTTPS exacto de la aplicación)
- `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_PASSWORD` (14 caracteres como mínimo), opcionalmente `BOOTSTRAP_ADMIN_ID` y `BOOTSTRAP_ADMIN_NAME`
- `LEGACY_N8N_DATA_URL` (solo lectura de la fuente anterior durante una importación manual autorizada)
- `DRIVE_N8N_WEBHOOK_URL`, `DRIVE_N8N_WEBHOOK_TOKEN`, `DRIVE_ROOT_FOLDER_ID` (solo en el servidor; imprescindibles para Drive)
- `MAX_MEDIA_MB` (límite configurable por archivo; por defecto 100 MB, no superar el límite que se configure en n8n)

No guardar credenciales ni tokens en el repositorio, frontend, hojas o workflow. Antes de importar, hacer copia del origen. La importación es aditiva; no borra filas del Google Sheet. Los eventos históricos importados quedan sin autorizaciones de inscripción por defecto y deben revisarse y configurarse expresamente. La columna `calendar_description` se agrega con `ALTER TABLE` si falta y conserva las demás filas; hacer copia de la base antes de cambiar de versión.

## Calendario personal y licencia

La dependencia `add-to-calendar-button` está fijada en `package.json` a la versión 3.7.0. La imagen copia el archivo compilado del paquete instalado a `dist`; la interfaz conserva una descarga .ics autenticada como alternativa. El componente ofrece Google Calendar, Apple Calendar, Outlook.com, Microsoft 365, Yahoo e iCalendar. No se usa OAuth ni APIs de esos calendarios y no se adjuntan asistentes ni notas internas.

El repositorio identifica Elastic License 2.0 (ELv2). Para el uso interno previsto, la asociación usa el componente como parte de su agenda privada; debe conservarse el aviso de licencia y la marca del componente, y no ofrecer la librería como servicio alojado o gestionado para organizaciones externas. Revisar la licencia si cambia el uso. El aviso está en `THIRD_PARTY_NOTICES.md` y npm conserva la licencia completa en `node_modules/add-to-calendar-button/LICENSE.txt` durante la construcción.

## Pruebas

`npm test` comprueba generación iCalendar y reglas de elegibilidad/transiciones/aforo. `node --check server.mjs` y `node --check dist/app.js` verifican sintaxis. Estas pruebas no sustituyen las pruebas de integración y navegador indicadas arriba.
