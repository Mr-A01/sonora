export function newId() {
  return crypto.randomUUID();
}

export function nowIso() {
  return new Date().toISOString();
}

/**
 * Stable Dropbox object paths, derived from track IDs only — never from
 * editable display text. Dropbox is the only persistent file storage:
 *   /SONORA/audio/{trackId}/original.{ext}
 *   /SONORA/covers/{trackId}/cover.{ext}
 */
export function dropboxAudioPath(trackId, ext = 'mp3') {
  return `/SONORA/audio/${trackId}/original.${ext}`;
}
export function dropboxCoverPath(trackId, ext = 'jpg') {
  return `/SONORA/covers/${trackId}/cover.${ext}`;
}

export function secondsToDisplay(seconds) {
  if (!Number.isInteger(seconds) || seconds < 0) return '0:00';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}
