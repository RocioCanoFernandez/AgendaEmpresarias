# Puente de Drive para la agenda

La aplicación reutiliza la credencial `Google Drive EMPRESARIAS` desde el workflow existente `Agenda Comité - Empresarias Sevillanas`. No crear un workflow nuevo. Este contrato debe montarse como una rama del workflow actual y permanecer inactiva hasta probarla.

## Seguridad y configuración

- Crear un webhook POST adicional en el workflow existente con autenticación Header Auth o validación de `Authorization: Bearer ...`; nunca dejarlo sin autenticación.
- Configurar la URL del webhook y el token compartido como secretos del servidor de la agenda. No guardarlos en el repositorio ni en el navegador.
- Seleccionar la credencial n8n existente `Google Drive EMPRESARIAS` en las operaciones de Drive. El secreto OAuth no se lee ni se copia.
- Mantener en configuración del servidor el ID de la carpeta raíz `1s76WzSM7dkKT0iQBJHG07I2rQxOeN1Tx`. El workflow debe rechazar cualquier carpeta que no sea hija directa de ese ID. No cambiar permisos ni generar enlaces públicos.
- La credencial debe tener capacidad de crear carpetas y archivos dentro de esa carpeta. Probar primero la lectura del ID y confirmar en el historial del nodo que la cuenta es la institucional.
- Revisar el límite de payload y almacenamiento binario del servidor n8n antes de subir archivos; el tamaño máximo de la aplicación se configura mediante `MAX_MEDIA_MB` y n8n debe admitir ese mismo máximo.

## Acciones del webhook

Las peticiones proceden únicamente del servidor de agenda y llevan el token compartido. `X-Agenda-Drive-Action` selecciona la operación.

### `ensure-event-folder`

Recibe JSON con `rootFolderId`, `eventId`, `title`, `startDate` y `folderName`. Comprueba si ya existe una carpeta con `appProperties.eventId` igual al evento bajo la raíz. Si existe, la devuelve. Si no, crea una carpeta privada con nombre `AAAA-MM-DD_Nombre del evento`, padre igual al ID raíz y `appProperties.eventId`. Responde `{ "ok": true, "folderId": "...", "folderUrl": "...", "createdAt": "..." }`.

La aplicación serializa la creación por evento y guarda el ID devuelto. La búsqueda por `appProperties.eventId`, además del control local, permite que n8n resuelva reintentos y reinicios sin duplicar la carpeta.

### `verify-event-folder`

Recibe JSON con `rootFolderId` y `folderId`. Lee metadatos de Drive, exige que el elemento sea una carpeta cuyo padre sea exactamente el ID raíz y responde con `folderId`, `folderUrl` y `createdAt`. Si la carpeta está fuera de la raíz, devuelve error 400. No la mueve ni altera sus permisos.

### `check-storage`

Usa `about.get` de Drive con la credencial institucional para leer la cuota. Recibe `requiredBytes` y responde `{ "ok": true, "availableBytes": 123 }`. Si no puede determinar la cuota, debe devolver un estado explícito; nunca afirmar que la subida ha finalizado. El backend compara bytes disponibles y tamaño antes de enviar el archivo.

### `upload-event-media`

Recibe el archivo como cuerpo binario sin codificar en base64. Cabeceras:

- `X-Drive-Folder-Id`: carpeta ya verificada y vinculada al evento.
- `X-Upload-Id`: UUID de la sesión de subida, usado como clave de idempotencia.
- `X-Original-Name`: nombre original codificado en base64url UTF-8.
- `X-Upload-Mime-Type` y `X-Upload-Size`: tipo y tamaño verificados por el backend.

Comprueba que la carpeta sigue dentro de la raíz. Busca primero un archivo con `appProperties.uploadId` igual a `X-Upload-Id`; si ya existe, devuelve ese archivo y no crea otro. De lo contrario sube el binario con la credencial institucional, conserva el nombre original en metadatos privados, usa un nombre de almacenamiento único, fija `appProperties.uploadId` y `appProperties.eventId`, sin cambiar permisos. Responde con `{ "ok": true, "fileId": "..." }` solo después de recibir confirmación de Drive.

Si Drive responde `storageQuotaExceeded`, devuelve `{ "ok": false, "code": "storage_full", "message": "..." }`. No devuelvas tokens, URLs de sesión, datos de otras asistentes ni detalles confidenciales del evento.

## Comprobaciones antes de activar

1. Verificar que la credencial n8n conectada pertenece a la cuenta institucional y puede leer la carpeta raíz.
2. Ensayar `ensure-event-folder` y `verify-event-folder` con un evento de prueba no confidencial; borrar después la carpeta solo por el procedimiento normal de Drive si la Junta lo autoriza.
3. Ensayar `upload-event-media` con un archivo pequeño de prueba y confirmar la privacidad, `appProperties`, ubicación y respuesta con ID de archivo.
4. Probar doble petición simultánea con el mismo `eventId` y con el mismo `uploadId`; debe conservar una carpeta y un archivo.
5. Confirmar límite de payload, retención de ejecuciones y limpieza de binarios en n8n. Desactivar el guardado de datos binarios en ejecuciones si la configuración lo permite.
6. Publicar el workflow existente únicamente cuando la prueba de extremo a extremo desde la aplicación confirme que Drive almacenó el archivo.
