/**
 * A file picked where a publication is written, put into the brand's media
 * library so it can be pinned to that publication (Composer.tsx,
 * ItemMedia.tsx). It is in use from the start: whether the publication is
 * right, its picture included, is what its own review decides.
 */
import { api, ApiError } from '../../lib/api';
import type { ContentAsset, ContentItem } from '../../lib/queries';
import type { MediaResult } from './ItemMedia';
import { UploadError, uploadAttachment } from '../../lib/uploads';
import { titleFromFilename, typeForUpload } from './mediaHelpers';

/** The new asset's version, by its id: what a publication pins. */
export async function uploadToLibrary(file: File, brandId: string): Promise<string> {
  const uploaded = await uploadAttachment(file);
  const asset = await api.post<ContentAsset>('/content/assets', {
    brandId, title: titleFromFilename(file.name), type: typeForUpload(file.type, ''), status: 'in_use', attachmentId: uploaded.id,
  });
  return asset.latest!.id;
}

/** Pins the versions after what the publication has, in order, each at the version the last one left. */
export async function attachAll(item: Pick<ContentItem, 'id' | 'version'>, versionIds: readonly string[]): Promise<MediaResult> {
  let version = item.version;
  let last: MediaResult | undefined;
  for (const assetVersionId of versionIds) {
    const next = await api.post<MediaResult>(`/content/items/${item.id}/assets`, { version, assetVersionId });
    // Only the first of them finds it approved.
    last = { ...next, approvalWithdrawn: next.approvalWithdrawn || !!last?.approvalWithdrawn };
    version = last.version;
  }
  return last!;
}

/** Why a file did not get in, named when there were several. */
export function uploadFailure(e: unknown, file: File, t: (key: string) => string): string {
  const why = e instanceof UploadError ? t(e.messageKey) : e instanceof ApiError ? e.message : t('uploads.failed');
  return `${file.name}: ${why}`;
}
