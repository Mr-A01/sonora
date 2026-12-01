/**
 * Signed draft preview: GET /api/preview/{draftId}[ /cover ]?exp=&sig=.
 * No session, no Telegram call — the HMAC signature is the credential,
 * and it expires after at most one hour. Every failure (missing draft,
 * bad/expired signature, published/discarded draft, legacy direct-upload draft,
 * no stored object) returns the same generic 404 so an attacker cannot
 * enumerate drafts or distinguish a missing draft from a forbidden one.
 * Streaming itself is the shared streamStoredObject core, identical in
 * behavior to the public media route.
 */
import { fail } from '../lib/http.js';
import { getDraft } from '../db/drafts.js';
import { storedObjectsForTrack } from '../services/storage.js';
import { verifyDraftPreviewUrl } from '../services/preview.js';
import { streamStoredObject } from './media.js';

const NOT_FOUND = () => fail(404, 'not_found', 'not found');

export async function handleSignedPreview(request, env, draftId, kind = 'audio') {
  const objectType = kind === 'cover' ? 'cover' : 'audio';
  if (!/^[A-Za-z0-9-]+$/.test(draftId || '')) return NOT_FOUND();

  const url = new URL(request.url);
  const draft = await getDraft(env.DB, draftId);
  // Order matters for enumeration resistance: the signature is checked
  // against the D1 owner before anything about the draft is revealed,
  // and legacy direct-upload drafts are never reachable here at all.
  const sigOk = await verifyDraftPreviewUrl(env, draft, {
    exp: url.searchParams.get('exp'),
    sig: url.searchParams.get('sig'),
  });
  if (!draft || !sigOk) return NOT_FOUND();
  if (draft.source === 'direct_upload') return NOT_FOUND();
  if (draft.status === 'published' || draft.status === 'discarded') return NOT_FOUND();

  const objects = await storedObjectsForTrack(env.DB, draftId);
  const stored = objects.find((o) => o.object_type === objectType && o.state === 'stored');
  if (!stored?.object_key || !stored?.dropbox_account_id) return NOT_FOUND();

  const account = await env.DB.prepare('SELECT * FROM dropbox_accounts WHERE id = ?')
    .bind(stored.dropbox_account_id)
    .first();
  if (!account) return fail(503, 'unavailable', 'storage account is not configured');
  if (!account.enabled) return fail(503, 'unavailable', 'storage account is disconnected');

  return streamStoredObject(request, env, {
    account,
    path: stored.object_key,
    objectType,
    storedContentType: stored.content_type,
  });
}
