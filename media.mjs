import path from 'node:path';

const MIME_BY_EXTENSION = Object.freeze({
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
  heic: 'image/heic', heif: 'image/heif', mp4: 'video/mp4', mov: 'video/quicktime'
});

export function safeMediaName(name) {
  const clean = String(name || '').replace(/[\\/\u0000-\u001f]/g, '_').replace(/^\.+/,'').trim();
  if (!clean || clean.length > 180) throw Object.assign(new Error('El nombre del archivo no es válido.'), { status: 400 });
  return clean;
}

export function mediaTypeFor(name, declaredType = '') {
  const ext = path.extname(safeMediaName(name)).slice(1).toLowerCase();
  const expected = MIME_BY_EXTENSION[ext];
  if (!expected) throw Object.assign(new Error('Formato no admitido. Usa JPG, PNG, HEIC, MP4 o MOV.'), { status: 415 });
  const type = String(declaredType || '').toLowerCase();
  if (type !== expected && !(ext === 'heic' && type === 'image/heif') && !(ext === 'heif' && type === 'image/heic')) {
    throw Object.assign(new Error('El tipo declarado no corresponde a la extensión del archivo.'), { status: 415 });
  }
  return { extension: ext, mimeType: expected };
}

export function validMediaHeader(value, extension) {
  const header = Buffer.from(value);
  if (['jpg','jpeg'].includes(extension)) return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
  if (extension === 'png') return header.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if (['heic','heif'].includes(extension)) return header.toString('ascii', 4, 8) === 'ftyp' && /hei[cfmx]|mif1|msf1/.test(header.toString('ascii', 8, 24));
  if (['mp4','mov'].includes(extension)) return header.toString('ascii', 4, 8) === 'ftyp' && (extension === 'mov' ? header.toString('ascii', 8, 12) === 'qt  ' : /isom|iso2|mp4|avc1|M4V/.test(header.toString('ascii', 8, 24)));
  return false;
}

export function mediaFolderName(startDate, title) {
  const safe = String(title || 'Evento').normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-').replace(/\s+/g,' ').trim().slice(0,120) || 'Evento';
  return `${startDate}_${safe}`;
}
