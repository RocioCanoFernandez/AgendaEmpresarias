import test from 'node:test';
import assert from 'node:assert/strict';
import { safeMediaName, mediaTypeFor, validMediaHeader, mediaFolderName } from './media.mjs';

test('sanitiza nombres sin aceptar rutas', () => {
  assert.equal(safeMediaName('..\\foto.jpg'), '_foto.jpg');
  assert.throws(() => safeMediaName(''), /nombre del archivo/);
  assert.throws(() => safeMediaName('x'.repeat(181) + '.jpg'), /nombre del archivo/);
});

test('contrasta extensión y MIME declarado', () => {
  assert.deepEqual(mediaTypeFor('foto.JPG', 'image/jpeg'), { extension:'jpg', mimeType:'image/jpeg' });
  assert.deepEqual(mediaTypeFor('video.mov', 'video/quicktime'), { extension:'mov', mimeType:'video/quicktime' });
  assert.throws(() => mediaTypeFor('documento.jpg', 'application/pdf'), /tipo declarado/);
  assert.throws(() => mediaTypeFor('archivo.svg', 'image/svg+xml'), /Formato no admitido/);
});

test('valida firma de fotografía y vídeo frente a extensiones falsas', () => {
  const jpg = Buffer.from([0xff,0xd8,0xff,0x00]);
  const png = Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]);
  const mp4 = Buffer.from('0000ftypisom0000');
  const mov = Buffer.from('0000ftypqt  0000');
  const heic = Buffer.from('0000ftypheic000000000000');
  assert.equal(validMediaHeader(jpg, 'jpg'), true);
  assert.equal(validMediaHeader(png, 'png'), true);
  assert.equal(validMediaHeader(mp4, 'mp4'), true);
  assert.equal(validMediaHeader(mov, 'mov'), true);
  assert.equal(validMediaHeader(heic, 'heic'), true);
  assert.equal(validMediaHeader(png, 'jpg'), false);
  assert.equal(validMediaHeader(Buffer.from('not a video'), 'mp4'), false);
});

test('forma la carpeta con la fecha inicial y una etiqueta segura', () => {
  assert.equal(mediaFolderName('2026-12-10', 'Comida de Navidad'), '2026-12-10_Comida de Navidad');
  assert.equal(mediaFolderName('2026-12-10', 'Cóctel / recepción'), '2026-12-10_Cóctel - recepción');
});
