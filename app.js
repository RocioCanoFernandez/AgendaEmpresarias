const $ = (id) => document.getElementById(id);
const state = { member: null, permissions: {}, events: [], members: [], pendingMedia: new Map(), pendingDriveUploads: new Map() };

async function api(url, options = {}) {
  const headers = new Headers(options.headers || {});
  if (options.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  const response = await fetch(url, { ...options, headers, credentials: 'same-origin', cache: 'no-store' });
  const type = response.headers.get('content-type') || '';
  const data = type.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) {
    const error = new Error(data?.message || `Error HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}
function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, (char) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[char]);
}
function message(text = '', kind = '') {
  $('message').className = text ? `status ${kind}` : '';
  $('message').textContent = text;
}
function dateLabel(date, time, allDay) {
  if (!date) return '';
  const parsed = new Date(`${date}T12:00:00`);
  const day = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'Europe/Madrid' }).format(parsed);
  return allDay || !time ? day : `${day}, ${time} (hora peninsular)`;
}
function selectedIds(id) { return [...$(id).selectedOptions].map(option => option.value); }
function statusLabel(status) {
  return ({ REQUESTED:'Tu asistencia está pendiente de confirmación', CONFIRMED:'Asistencia confirmada', CANCELLED:'Inscripción cancelada', ATTENDED:'Asistencia registrada' })[status] || '';
}
function eventDateRange(event) {
  const start = dateLabel(event.startDate, event.startTime, event.allDay);
  const endDate = event.endDate && event.endDate !== event.startDate ? event.endDate : (event.endTime && event.startTime && event.endTime < event.startTime ? addDay(event.startDate) : event.startDate);
  if (endDate === event.startDate && !event.endTime) return start;
  const end = event.allDay ? dateLabel(endDate, '', true) : dateLabel(endDate, event.endTime, false);
  if (!event.endDate && !event.endTime) return start;
  return `${start} - ${end}`;
}
function localStamp(date, time) {
  return `${String(date).replaceAll('-', '')}T${String(time || '00:00').replace(':', '')}00`;
}
function providerLinks(event) {
  if (!event.exportable || event.visibility === 'RESTRICTED' || event.status === 'CANCELLED') return '';
  const endDate = event.endDate || (event.endTime && event.startTime && event.endTime < event.startTime ? addDay(event.startDate) : event.startDate);
  const options = JSON.stringify(['google','apple','outlookcom','ms365','yahoo','ical']);
  const attrs = {
    name:event.title, 'start-date':event.startDate, 'time-zone':'Europe/Madrid', options,
    label:'Añadir a mi calendario', trigger:'click', 'list-style':'dropdown', language:'es', inline:'true',
    identifier:`evento-${event.id}`, 'ics-file-name':`evento-${event.id}`,
    'style-light':'--btn-background:#8d1538;--btn-text:#fff;--font:system-ui,sans-serif'
  };
  if (!event.allDay && event.startTime) attrs['start-time'] = event.startTime;
  if (event.endDate || event.endTime) attrs['end-date'] = endDate;
  if (!event.allDay && event.endTime) attrs['end-time'] = event.endTime;
  if (event.location) attrs.location = event.location;
  if (event.calendarDescription) attrs.description = event.calendarDescription;
  const component = `<add-to-calendar-button ${Object.entries(attrs).map(([key,value]) => `${key}="${escapeHtml(value)}"`).join(' ')}></add-to-calendar-button>`;
  const ics = `/api/events/${encodeURIComponent(event.id)}/calendar.ics`;
  return `<div class="calendar-export">${component}<a class="button secondary ics-fallback" href="${ics}">Descargar archivo .ics</a><p class="notice muted">Exportación puntual: consulta la aplicación si el evento cambia.</p></div>`;
}
function addDay(date) { const d = new Date(`${date}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); }
function renderMediaSection(event) {
  if (!event.canUploadMedia && !state.permissions.manageEvents && !state.permissions.linkDriveFolder) return '';
  return `<section class="media-section" data-media-event="${escapeHtml(event.id)}" aria-label="Fotos y vídeos">
    <h3>Fotos y vídeos</h3><div class="media-files"><p class="muted">Consultando archivos guardados…</p></div>
    ${event.canUploadMedia ? `<label>Selecciona fotografías o vídeos<input data-media-picker type="file" multiple accept="image/jpeg,image/png,image/heic,image/heif,video/mp4,video/quicktime"></label><label>Hacer una foto (si el dispositivo lo permite)<input data-camera-picker type="file" accept="image/*" capture="environment"></label><div data-preview aria-live="polite"></div><button type="button" data-action="upload-media" data-id="${escapeHtml(event.id)}">Subir archivos seleccionados</button><p class="notice muted">La subida no autoriza la publicación de las imágenes.</p>` : ''}
    ${state.permissions.linkDriveFolder ? `<details><summary>Vincular carpeta histórica de Drive</summary><label>ID de carpeta<input data-folder-id autocomplete="off" placeholder="Identificador de Drive"></label><button type="button" class="secondary" data-action="link-drive-folder" data-id="${escapeHtml(event.id)}">Comprobar y vincular</button></details>` : ''}
  </section>`;
}
function renderEvent(event) {
  const own = event.attendance?.find(record => record.memberId === state.member.id);
  const active = own && ['REQUESTED', 'CONFIRMED'].includes(own.status);
  const allowed = Boolean(event.canAttend);
  const managers = Boolean(state.permissions.manageEvents);
  const approver = Boolean(event.canApprove);
  const activeCount = Number(event.attendanceCount || 0);
  const isFull = event.maxSeats != null && activeCount >= event.maxSeats;
  const attendanceInfo = own ? `<div class="status">${escapeHtml(statusLabel(own.status))}</div>` :
    (allowed ? `<p class="status success">${escapeHtml(event.attendanceMessage || 'Puedes asistir a este evento.')}</p>` : `<p class="status">${escapeHtml(event.attendanceMessage || 'Evento reservado a las personas autorizadas.')}</p>`);
  const rsvp = allowed && !active && event.status !== 'CANCELLED' ? `<button data-action="join" data-id="${escapeHtml(event.id)}" ${isFull ? 'disabled' : ''}>${isFull ? 'Este evento está alcanzando el número máximo de asistentes' : (event.approvalRequired ? 'Solicitar asistencia' : 'Inscribirme')}</button>` : '';
  const cancel = active && (!event.registrationDeadline || new Date(event.registrationDeadline) > new Date()) ? `<button class="secondary" data-action="cancel" data-id="${escapeHtml(event.id)}">Cancelar mi inscripción</button>` : '';
  const edit = managers ? `<button class="secondary" data-action="edit" data-id="${escapeHtml(event.id)}">Editar</button><button class="secondary" data-action="cancel-event" data-id="${escapeHtml(event.id)}">Cancelar evento</button>` : '';
  const approvals = approver ? (event.attendance || []).map(a => {
    if (a.status === 'REQUESTED') return `<button class="secondary" data-action="approve" data-id="${escapeHtml(event.id)}" data-member="${escapeHtml(a.memberId)}">Confirmar a ${escapeHtml(a.memberName)}</button><button class="secondary" data-action="reject" data-id="${escapeHtml(event.id)}" data-member="${escapeHtml(a.memberId)}">Rechazar solicitud</button>`;
    if (a.status === 'CONFIRMED') return `<button class="secondary" data-action="attended" data-id="${escapeHtml(event.id)}" data-member="${escapeHtml(a.memberId)}">Registrar asistencia efectiva de ${escapeHtml(a.memberName)}</button>`;
    return '';
  }).join('') : '';
  const status = event.status === 'CANCELLED' ? '<span class="pill">Cancelado</span>' : '';
  return `<article class="event ${event.status === 'CANCELLED' ? 'cancelled' : ''}"><div class="toolbar"><h2>${escapeHtml(event.title)}</h2>${status}</div><p><strong>${escapeHtml(eventDateRange(event))}</strong></p><p class="muted">${escapeHtml(event.location || '')} ${event.organizer ? ` · Organiza: ${escapeHtml(event.organizer)}` : ''}</p>${event.description ? `<p>${escapeHtml(event.description)}</p>` : ''}<p class="muted">${event.maxSeats ? `${activeCount} de ${event.maxSeats} plazas solicitadas o confirmadas` : `${activeCount} solicitudes o asistencias confirmadas`}</p>${attendanceInfo}<div class="actions">${rsvp}${cancel}${edit}${approvals}</div>${providerLinks(event)}${renderMediaSection(event)}</article>`;
}
async function loadEvents() {
  const result = await api('/api/events');
  state.events = result.events || [];
  $('events').innerHTML = state.events.length ? state.events.map(renderEvent).join('') : '<p class="muted">No hay eventos visibles.</p>';
  await Promise.all(state.events.filter(event => event.canUploadMedia || state.permissions.manageEvents || state.permissions.linkDriveFolder).map(loadEventMedia));
  $('new-event').classList.toggle('hidden', !state.permissions.manageEvents);
}
async function loadEventMedia(event) {
  const section = document.querySelector(`[data-media-event="${CSS.escape(event.id)}"]`);
  if (!section) return;
  try {
    const result = await api(`/api/events/${encodeURIComponent(event.id)}/media`);
    section.querySelector('.media-files').innerHTML = result.files.length ? `<ul>${result.files.map(file => `<li>${escapeHtml(file.original_name)} · ${Math.ceil(file.size_bytes/1024/1024)} MB · ${escapeHtml(new Date(file.uploaded_at).toLocaleString('es-ES'))}</li>`).join('')}</ul>` : '<p class="muted">Todavía no hay archivos guardados.</p>';
    state.pendingDriveUploads.set(event.id, result.pending || []);
  } catch (error) { section.querySelector('.media-files').textContent = error.message; }
}
function renderPreviews(eventId) {
  const section = document.querySelector(`[data-media-event="${CSS.escape(eventId)}"]`);
  if (!section) return;
  const files = state.pendingMedia.get(eventId) || [];
  section.querySelector('[data-preview]').innerHTML = files.map((item, index) => {
    const file = item.file; if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); const url = item.previewUrl = URL.createObjectURL(file); const preview = file.type.startsWith('image/') ? `<img src="${url}" alt="Vista previa de ${escapeHtml(file.name)}">` : file.type.startsWith('video/') ? `<video src="${url}" controls preload="metadata" aria-label="Vista previa de ${escapeHtml(file.name)}"></video>` : '';
    const resume = (state.pendingDriveUploads.get(eventId) || []).find(upload => upload.original_name === file.name && upload.size_bytes === file.size);
    item.uploadId = item.uploadId || resume?.id || null;
    return `<article class="media-preview" data-preview-index="${index}">${preview}<div><strong>${escapeHtml(file.name)}</strong><small>${Math.ceil(file.size/1024/1024)} MB${item.uploadId ? ' · subida reanudable disponible' : ''}</small><progress max="100" value="${item.progress || 0}"></progress><span data-progress-message>${escapeHtml(item.message || 'Pendiente de subir')}</span></div><button type="button" class="secondary" data-action="remove-media" data-id="${escapeHtml(eventId)}" data-index="${index}" aria-label="Quitar ${escapeHtml(file.name)}">Quitar</button></article>`;
  }).join('');
}
function selectedMedia(eventId, input) {
  const current = state.pendingMedia.get(eventId) || [];
  for (const file of [...input.files]) if (!current.some(item => item.file.name === file.name && item.file.size === file.size && item.file.lastModified === file.lastModified)) current.push({ file, progress:0, message:'Pendiente de subir', uploadId:null });
  state.pendingMedia.set(eventId, current); input.value = ''; renderPreviews(eventId);
}
async function uploadMedia(eventId) {
  const files = state.pendingMedia.get(eventId) || [];
  if (!files.length) throw new Error('Selecciona uno o varios archivos antes de subirlos.');
  const section = document.querySelector(`[data-media-event="${CSS.escape(eventId)}"]`);
  const button = section.querySelector('[data-action="upload-media"]'); button.disabled = true;
  try {
    for (const item of [...files]) {
      const { file } = item; item.message = 'Preparando subida segura…'; renderPreviews(eventId);
      if (!item.uploadId) {
        const ext = file.name.split('.').pop().toLowerCase(); const mimeType = file.type || ({ jpg:'image/jpeg',jpeg:'image/jpeg',png:'image/png',heic:'image/heic',heif:'image/heif',mp4:'video/mp4',mov:'video/quicktime' })[ext] || '';
        const started = await api(`/api/events/${encodeURIComponent(eventId)}/media`, { method:'POST', body:JSON.stringify({ name:file.name, type:mimeType, size:file.size }) });
        item.uploadId = started.uploadId; item.chunkBytes = started.chunkBytes;
      }
      let progress = await api(`/api/events/${encodeURIComponent(eventId)}/media/uploads/${encodeURIComponent(item.uploadId)}`);
      const chunkBytes = item.chunkBytes || 4 * 1024 * 1024;
      while (progress.receivedBytes < file.size) {
        const start = progress.receivedBytes; const end = Math.min(file.size, start + chunkBytes); const chunk = file.slice(start,end);
        item.message = `Subiendo ${Math.floor(start/file.size*100)}%…`; item.progress = start/file.size*100; renderPreviews(eventId);
        let response, data;
        for (let attempt=0; attempt<3; attempt++) {
          try {
            response = await fetch(`/api/events/${encodeURIComponent(eventId)}/media/uploads/${encodeURIComponent(item.uploadId)}`, { method:'PUT', credentials:'same-origin', headers:{ 'Content-Type':'application/octet-stream', 'Content-Range':`bytes ${start}-${end-1}/${file.size}` }, body:chunk, cache:'no-store' });
            data = await response.json();
            if (response.ok) break;
            if (response.status < 500 && response.status !== 409) throw new Error(data.message || `Error HTTP ${response.status}`);
          } catch (error) { if (attempt === 2) throw error; }
          progress = await api(`/api/events/${encodeURIComponent(eventId)}/media/uploads/${encodeURIComponent(item.uploadId)}`);
          if (progress.receivedBytes > start) { data = { receivedBytes:progress.receivedBytes }; break; }
        }
        if (!data?.receivedBytes || data.receivedBytes <= start) throw new Error(data?.message || 'No se pudo confirmar el fragmento. Puedes reintentar la subida.');
        progress = { receivedBytes:data.receivedBytes };
      }
      item.message = 'Verificando el archivo en Drive…'; item.progress = 100; renderPreviews(eventId);
      await api(`/api/events/${encodeURIComponent(eventId)}/media/uploads/${encodeURIComponent(item.uploadId)}/complete`, { method:'POST', body:'{}' });
      item.message = 'Guardado en Drive'; item.uploadId = null; renderPreviews(eventId);
      state.pendingMedia.set(eventId, (state.pendingMedia.get(eventId) || []).filter(row => row !== item));
    }
    message('Los archivos seleccionados se han guardado en Drive.', 'success'); await loadEvents();
  } finally { if (button.isConnected) button.disabled = false; }
}
async function loadEligibleMembers() {
  if (!state.permissions.manageEvents) return;
  const result = await api('/api/events/eligible-members');
  state.members = result.members || [];
  for (const id of ['eligible-ids', 'primary-ids', 'substitute-ids', 'approver-ids']) {
    $(id).innerHTML = state.members.map(person => `<option value="${escapeHtml(person.id)}">${escapeHtml(person.name)} · ${escapeHtml(person.roleKey)}</option>`).join('');
  }
}
const roleOptions = [
  ['PRESIDENT','Presidenta'],['VP_INSTITUTIONAL','Vicepresidenta de Relaciones Institucionales'],['VP_COMMUNICATION','Vicepresidenta de Comunicación'],
  ['SECRETARY','Secretaria general'],['TREASURER','Tesorera'],['BOARD_MEMBER','Vocalía'],['TECHNICAL','Técnica']
];
async function loadAdminMembers() {
  if (!state.permissions.manageUsers) return;
  const result = await api('/api/team');
  $('admin-members').innerHTML = result.members.map(person => `<article class="event" data-member-row="${escapeHtml(person.id)}" data-system-admin="${person.role_key === 'SYSTEM_ADMIN'}">
    <div class="toolbar"><strong>${escapeHtml(person.name)} <span class="muted">(${escapeHtml(person.id)})</span></strong><label><input data-active type="checkbox" ${person.active ? 'checked' : ''} style="width:auto"> Activa</label></div>
    <div class="grid"><label>Rol<select data-role>${person.role_key === 'SYSTEM_ADMIN' ? '<option value="SYSTEM_ADMIN" selected>Administración del sistema</option>' : ''}${roleOptions.map(([value,label]) => `<option value="${value}" ${person.role_key === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <label>Nueva contraseña individual<input data-password type="password" minlength="14" autocomplete="new-password" placeholder="Mínimo 14 caracteres"></label></div>
    <div class="actions"><button data-admin-action="save-member" type="button">Guardar rol y estado</button><button class="secondary" data-admin-action="set-password" type="button">Guardar contraseña</button>
    <label><input data-permission="manageEvents" type="checkbox" ${person.permissions.manageEvents ? 'checked' : ''} style="width:auto"> Puede gestionar eventos</label>
    <label><input data-permission="approveAttendance" type="checkbox" ${person.permissions.approveAttendance ? 'checked' : ''} style="width:auto"> Puede confirmar asistencias</label>
    <label><input data-permission="uploadMedia" type="checkbox" ${person.permissions.uploadMedia ? 'checked' : ''} style="width:auto"> Puede subir material audiovisual</label>
    <label><input data-permission="linkDriveFolder" type="checkbox" ${person.permissions.linkDriveFolder ? 'checked' : ''} style="width:auto"> Puede vincular carpetas históricas</label></div>
    <small class="muted">${person.hasCredentials ? 'Tiene credenciales' : 'Pendiente de configurar credenciales'}</small>${person.role_key === 'SYSTEM_ADMIN' ? '<small class="muted">Cuenta de administración del sistema protegida; estos controles están desactivados.</small>' : ''}</article>`).join('') || '<p class="muted">No hay integrantes importadas.</p>';
  document.querySelectorAll('[data-system-admin="true"] input, [data-system-admin="true"] select, [data-system-admin="true"] button').forEach(control => { control.disabled = true; });
}
function showApp() {
  $('login').classList.add('hidden'); $('app').classList.remove('hidden'); $('logout').classList.remove('hidden');
  $('admin-panel').classList.toggle('hidden', !state.permissions.manageUsers);
  $('welcome').textContent = `${state.member.name} · ${state.member.roleKey}`;
}
async function refreshSession() {
  const result = await api('/api/auth/session');
  if (!result.authenticated) return false;
  state.member = result.member; state.permissions = result.permissions || {};
  showApp(); await loadEligibleMembers(); await loadAdminMembers(); await loadEvents(); return true;
}
function openEditor(event = null) {
  $('event-form').reset();
  $('event-id').value = event?.id || '';
  $('editor-title').textContent = event ? 'Editar evento' : 'Crear evento';
  if (event) {
    $('title').value = event.title || ''; $('organizer').value = event.organizer || ''; $('event-type').value = event.type || '';
    $('location').value = event.location || ''; $('start-date').value = event.startDate || ''; $('start-time').value = event.startTime || '';
    $('end-date').value = event.endDate || ''; $('end-time').value = event.endTime || ''; $('max-seats').value = event.maxSeats ?? '';
    $('description').value = event.description || ''; $('calendar-description').value = event.calendarDescription || ''; $('all-day').checked = event.allDay; $('approval-required').checked = event.approvalRequired;
    $('exportable').checked = event.exportable; $('restricted').checked = event.visibility === 'RESTRICTED'; $('deadline').value = event.registrationDeadline?.slice(0,16) || '';
    document.querySelectorAll('input[name="group"]').forEach(input => input.checked = event.eligibleGroups.includes(input.value));
    for (const [field, values] of [['eligible-ids',event.eligibleMemberIds],['primary-ids',event.primaryMemberIds],['substitute-ids',event.substituteMemberIds],['approver-ids',event.approverMemberIds]]) {
      [...$(field).options].forEach(option => option.selected = values.includes(option.value));
    }
    [...$('approver-roles').options].forEach(option => option.selected = event.approverRoleKeys.includes(option.value));
  } else {
    $('exportable').checked = true;
    document.querySelector('input[name="group"][value="ALL_BOARD"]').checked = true;
  }
  $('editor').classList.remove('hidden'); $('editor').scrollIntoView({ behavior:'smooth', block:'start' });
}
function eventPayload() {
  return {
    title:$('title').value.trim(), organizer:$('organizer').value.trim(), type:$('event-type').value.trim() || 'Institucional',
    location:$('location').value.trim(), description:$('description').value.trim(), calendarDescription:$('calendar-description').value.trim(), startDate:$('start-date').value,
    startTime:$('start-time').value || null, endDate:$('end-date').value || null, endTime:$('end-time').value || null,
    maxSeats:$('max-seats').value ? Number($('max-seats').value) : null, registrationDeadline:$('deadline').value ? new Date($('deadline').value).toISOString() : null,
    allDay:$('all-day').checked, approvalRequired:$('approval-required').checked, exportable:$('exportable').checked,
    visibility:$('restricted').checked ? 'RESTRICTED' : 'GENERAL', eligibleGroups:[...document.querySelectorAll('input[name="group"]:checked')].map(input => input.value),
    eligibleMemberIds:selectedIds('eligible-ids'), primaryMemberIds:selectedIds('primary-ids'), substituteMemberIds:selectedIds('substitute-ids'),
    approverMemberIds:selectedIds('approver-ids'), approverRoleKeys:[...$('approver-roles').selectedOptions].map(option => option.value)
  };
}
async function handleEventAction(button) {
  const event = state.events.find(row => row.id === button.dataset.id);
  try {
    if (button.dataset.action === 'join' || button.dataset.action === 'cancel') {
      const result = await api(`/api/events/${encodeURIComponent(event.id)}/attendance`, { method:'POST', body:JSON.stringify({ action:button.dataset.action === 'cancel' ? 'cancel' : 'request' }) });
      message(result.message || 'Se ha actualizado tu asistencia.', 'success');
    } else if (button.dataset.action === 'edit') openEditor(event);
    else if (button.dataset.action === 'cancel-event') {
      if (!confirm('¿Cancelar este evento?')) return;
      await api(`/api/events/${encodeURIComponent(event.id)}`, { method:'DELETE' }); message('Evento cancelado.', 'success');
    } else if (['approve','reject','attended'].includes(button.dataset.action)) {
      await api(`/api/events/${encodeURIComponent(event.id)}/attendance/${encodeURIComponent(button.dataset.member)}/${button.dataset.action}`, { method:'POST', body:'{}' });
      message(button.dataset.action === 'approve' ? 'Asistencia confirmada.' : button.dataset.action === 'reject' ? 'Solicitud rechazada.' : 'Asistencia efectiva registrada.', 'success');
    } else if (button.dataset.action === 'upload-media') {
      await uploadMedia(event.id);
      return;
    } else if (button.dataset.action === 'remove-media') {
      const list = state.pendingMedia.get(event.id) || []; const removed = list.splice(Number(button.dataset.index),1)[0];
      if (removed?.previewUrl) URL.revokeObjectURL(removed.previewUrl); state.pendingMedia.set(event.id,list); renderPreviews(event.id); return;
    } else if (button.dataset.action === 'link-drive-folder') {
      const section = button.closest('[data-media-event]'); const folderId = section.querySelector('[data-folder-id]').value.trim();
      const result = await api(`/api/events/${encodeURIComponent(event.id)}/drive-folder`, { method:'POST', body:JSON.stringify({ folderId }) });
      message(`Carpeta histórica vinculada. ${result.folderUrl}`, 'success'); await loadEvents(); return;
    }
    await loadEvents();
  } catch (error) { message(error.message, 'error'); }
}
document.addEventListener('DOMContentLoaded', async () => {
  $('login-form').addEventListener('submit', async (event) => {
    event.preventDefault(); $('login-message').textContent = '';
    try {
      await api('/api/auth/login', { method:'POST', body:JSON.stringify({ memberId:$('member-id').value.trim(), password:$('password').value }) });
      $('password').value = ''; await refreshSession();
    } catch (error) { $('login-message').className='status error'; $('login-message').textContent=error.message; }
  });
  $('logout').addEventListener('click', async () => { await api('/api/auth/logout', { method:'POST' }); location.reload(); });
  $('reload').addEventListener('click', () => loadEvents().catch(e => message(e.message, 'error')));
  $('new-event').addEventListener('click', () => openEditor());
  $('close-editor').addEventListener('click', () => $('editor').classList.add('hidden'));
  $('event-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      const id = $('event-id').value;
      await api(id ? `/api/events/${encodeURIComponent(id)}` : '/api/events', { method:id ? 'PUT' : 'POST', body:JSON.stringify(eventPayload()) });
      $('editor').classList.add('hidden'); message('Evento guardado.', 'success'); await loadEvents();
    } catch (error) { message(error.message, 'error'); }
  });
  $('events').addEventListener('click', event => { const button = event.target.closest('button[data-action]'); if (button) handleEventAction(button); });
  $('events').addEventListener('change', event => { const input = event.target.closest('input[data-media-picker],input[data-camera-picker]'); if (input) selectedMedia(input.closest('[data-media-event]').dataset.mediaEvent, input); });
  $('admin-members').addEventListener('click', async event => {
    const button = event.target.closest('button[data-admin-action]'); if (!button) return;
    const row = button.closest('[data-member-row]'); const memberId = row.dataset.memberRow;
    try {
      if (button.dataset.adminAction === 'save-member') {
        await api(`/api/admin/members/${encodeURIComponent(memberId)}`, { method:'PUT', body:JSON.stringify({ roleKey:row.querySelector('[data-role]').value, active:row.querySelector('[data-active]').checked }) });
      } else {
        const password = row.querySelector('[data-password]').value;
        if (password.length < 14) throw new Error('La contraseña debe tener al menos 14 caracteres.');
        await api(`/api/admin/members/${encodeURIComponent(memberId)}/credentials`, { method:'POST', body:JSON.stringify({ password }) });
        row.querySelector('[data-password]').value = '';
      }
      await loadAdminMembers(); await loadEligibleMembers(); message(button.dataset.adminAction === 'save-member' ? 'Rol y estado guardados. Los permisos individuales se conservan.' : 'Contraseña individual guardada correctamente.', 'success');
    } catch (error) { message(error.message, 'error'); }
  });
  $('admin-members').addEventListener('change', async event => {
    const checkbox = event.target.closest('input[data-permission]'); if (!checkbox) return;
    const row = checkbox.closest('[data-member-row]');
    try {
      await api('/api/admin/member-permissions', { method:'PUT', body:JSON.stringify({ memberId:row.dataset.memberRow, permission:checkbox.dataset.permission, allowed:checkbox.checked }) });
      message('Permiso individual actualizado.', 'success');
    } catch (error) { checkbox.checked = !checkbox.checked; message(error.message, 'error'); }
  });
  $('import-data').addEventListener('click', async () => {
    if (!confirm('¿Importar integrantes, eventos y respuestas de la agenda anterior? El origen no se modifica.')) return;
    try {
      const result = await api('/api/admin/import-legacy', { method:'POST', body:'{}' });
      message(`Importación completada: ${result.imported.members} integrantes y ${result.imported.events} eventos. Revisa las autorizaciones antes de abrir inscripciones.`, 'success');
      await loadAdminMembers(); await loadEligibleMembers(); await loadEvents();
    } catch (error) { message(error.message, 'error'); }
  });
  try { await refreshSession(); } catch { /* La sesión se vuelve a consultar tras el inicio de sesión. */ }
});
