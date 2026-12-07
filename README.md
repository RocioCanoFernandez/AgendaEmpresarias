# Agenda interna de Empresarias Sevillanas

Aplicación web con acceso individual, permisos por rol, gestión de inscripciones, exportación de calendarios y carga de material a Drive mediante una integración autenticada con el workflow existente de n8n.

La arquitectura, variables de entorno, migración y pasos pendientes de validación están documentados en [README-backend.md](README-backend.md) y [DRIVE_N8N_CONTRACT.md](DRIVE_N8N_CONTRACT.md).

## Comprobaciones locales

- Requiere Node.js 24 o Docker.
- Ejecuta `npm test` para las pruebas unitarias.
- Ejecuta `node --check server.mjs` y `node --check dist/app.js` para revisar sintaxis.
- No desplegar en producción hasta completar y validar la rama Drive en n8n, configurar secretos y volumen persistente, importar/revisar datos y ensayar el flujo extremo a extremo.
