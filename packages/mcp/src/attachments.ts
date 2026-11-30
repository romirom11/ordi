/**
 * Attachment upload for MCP: lets an agent put bytes into ordi storage and
 * get back the signed `src` that task/comment/KB bodies embed as
 * `![alt](src)`. Two uses:
 *
 * - inline in a body: upload with no entityType → src → `![alt](src)` line at
 *   whatever position the agent wants inside `text` (interleaved with prose),
 *   then create_task / update_task with that text.
 * - Files section: upload with entityType + entityId → shows in the record's
 *   Files, not inline.
 *
 * Mirrors POST /attachments (apps/api/src/domains/core/attachments.routes.ts):
 * multipart/form-data, S3-backed, HMAC-signed src.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { BLOCKED_FILE_EXTENSIONS, MAX_UPLOAD_BYTES, fileExtension, isBlockedFilename } from '@ordi/shared';
import type { OrdiClient } from './client';
import { wrap } from './format';
import { apiPath } from './paths';
import { fetchPublicUrl } from './remote-fetch';

const ALLOWED_ENTITY_TYPES = ['task', 'project', 'company', 'lead', 'deal', 'employee', 'intake_item'] as const;

/** Strip a possible `data:image/png;base64,` prefix – agents often paste data URIs verbatim. */
function stripDataUriPrefix(input: string): { clean: string; mimeFromPrefix: string | null } {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(input.trim());
  if (m) return { clean: m[2]!, mimeFromPrefix: m[1]! };
  return { clean: input.trim(), mimeFromPrefix: null };
}

function extOf(filename: string): string {
  const i = filename.lastIndexOf('.');
  return i >= 0 ? filename.slice(i + 1).toLowerCase() : '';
}

function mimeFromExt(ext: string): string | null {
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml', bmp: 'image/bmp',
    pdf: 'application/pdf',
  };
  return map[ext] ?? null;
}

/**
 * The bytes of a file an agent hands over, as base64 data or a public URL,
 * with its MIME type: checked against the blocked extensions and the size
 * cap before anything is sent. Shared by upload_attachment and upload_asset.
 */
export async function readUploadBytes(args: { filename: string; data?: string; url?: string; mimeType?: string }): Promise<{ bytes: Uint8Array; mime: string }> {
  const { filename, data, url, mimeType } = args;
  if (!data && !url) throw new Error('One of data (base64) or url is required.');
  if (data && url) throw new Error('Provide either data or url, not both.');
  const ext = extOf(filename);
  if (isBlockedFilename(filename)) {
    throw new Error(`File type .${fileExtension(filename)} is not allowed (blocked: ${BLOCKED_FILE_EXTENSIONS.join(', ')}; names with bidi control characters are refused too).`);
  }
  if (data) {
    const { clean, mimeFromPrefix } = stripDataUriPrefix(data);
    // Validate base64 shape early – Buffer.from silently ignores garbage.
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean.replace(/\s/g, ''))) {
      throw new Error('data is not valid base64.');
    }
    const buf = Buffer.from(clean, 'base64');
    if (!buf.length) throw new Error('Decoded file is empty.');
    if (buf.length > MAX_UPLOAD_BYTES) {
      throw new Error(`File is ${buf.length} bytes, exceeds the ${MAX_UPLOAD_BYTES} byte cap (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB).`);
    }
    return { bytes: new Uint8Array(buf), mime: mimeType?.trim() || mimeFromPrefix || mimeFromExt(ext) || 'application/octet-stream' };
  }
  // Fetch server-side (agent has a URL but no bytes) – public
  // addresses only, streamed up to the cap (see remote-fetch.ts).
  const remote = await fetchPublicUrl(url!, { maxBytes: MAX_UPLOAD_BYTES });
  if (!remote.bytes.byteLength) throw new Error('Remote file is empty.');
  const headerMime = remote.contentType?.split(';')[0]?.trim();
  return { bytes: remote.bytes, mime: mimeType?.trim() || headerMime || mimeFromExt(ext) || 'application/octet-stream' };
}

/** A loose upload (POST /attachments with no record): what a media asset version then claims. */
export async function uploadLoose(client: OrdiClient, filename: string, bytes: Uint8Array, mime: string): Promise<{ id: string; src: string }> {
  const form = new FormData();
  form.append('file', new Blob([bytes], { type: mime }), filename);
  return client.postForm<{ id: string; src: string }>('/attachments', form);
}

export function registerAttachmentTools(server: McpServer, client: OrdiClient): void {
  server.tool(
    'upload_attachment',
    'Upload a file to ordi storage and get back its signed src/url. '
      + 'For images that should appear inline in a task description, upload once per image (no entityType), then embed each returned src exactly where you want it in the task text as `![alt](src)` – that lets you interleave multiple images with prose at arbitrary positions (e.g. Step 1, screenshot, Step 2, screenshot). '
      + 'With entityType + entityId the file appears in that record\'s Files section instead. '
      + 'The url opens the file for about an hour; a src embedded in a body keeps working, because every read of the body signs it afresh. '
      + 'Typical flow for a bug report with two screenshots at different steps: '
      + '1) upload_attachment {filename:"step1.png", data:"<base64>"} → {src}, '
      + '2) upload_attachment {filename:"step2.png", data:"<base64>"} → {src}, '
      + '3) create_task {text: "Step 1…\\n\\n![step1](SRC1)\\n\\nStep 2…\\n\\n![step2](SRC2)"}. '
      + 'On update, get_task first, keep existing ![…](…) lines, insert new ones where needed, and send expectedVersion.',
    {
      filename: z.string().min(1).describe('Original filename with extension, e.g. screenshot.png'),
      data: z.string().min(1).optional().describe('Base64-encoded file bytes (without data: prefix, or with – both work). One of data or url is required.'),
      url: z.string().url().optional().describe('Public URL to fetch and upload server-side (alternative to data).'),
      mimeType: z.string().optional().describe('MIME type, e.g. image/png. Auto-detected from filename when omitted.'),
      entityType: z.enum(ALLOWED_ENTITY_TYPES).optional().describe('Attach to a record instead of embedding inline. Requires entityId.'),
      entityId: z.string().optional().describe('Id of the record to attach to (taskId, projectId …); a task may also be named by its ref, such as ORD-12. Only with entityType.'),
    },
    ({ filename, data, url, mimeType, entityType, entityId }) =>
      wrap(async () => {
        if (!data && !url) throw new Error('One of data (base64) or url is required.');
        if (data && url) throw new Error('Provide either data or url, not both.');
        if (entityType && !entityId) throw new Error('entityId is required when entityType is set.');
        if (entityId && !entityType) throw new Error('entityType is required when entityId is set.');

        const { bytes, mime } = await readUploadBytes({ filename, data, url, mimeType });

        // Build multipart the way POST /attachments expects.
        const blob = new Blob([bytes], { type: mime });
        const form = new FormData();
        // FormData.append with Blob+filename creates a File-like part that Hono parses as File.
        form.append('file', blob, filename);
        if (entityType) form.append('entityType', entityType);
        if (entityId) form.append('entityId', entityId);

        const uploaded = await client.postForm<{ id: string; src: string }>('/attachments', form);
        const origin = client.publicUrl;
        const absolute = uploaded.src.startsWith('/') ? `${origin}${uploaded.src}` : uploaded.src;

        return {
          id: uploaded.id,
          src: uploaded.src,
          url: absolute,
          filename,
          mime,
          size: bytes.length,
          hint: uploaded.src.startsWith('/api/v1/files/')
            ? `Embed inline with: ![${filename}](${absolute}) – or with the relative src inside text: ![${filename}](${uploaded.src}). The agent-facing text uses absolute URLs; stored docs keep the relative form.`
            : undefined,
        };
      }),
  );

  server.tool(
    'rename_attachment',
    'Rename a file in ordi storage (a record\'s Files section or an inline upload). '
      + 'Only the name it shows and downloads under changes: the bytes, the id and every embedded src stay the same. '
      + 'Keep the extension unless the user asks otherwise; blocked extensions are refused.',
    {
      id: z.string().min(1).describe('Attachment id, as upload_attachment returned it.'),
      filename: z.string().min(1).max(255).describe('New filename with extension, e.g. "Brand guide v2.pdf".'),
    },
    ({ id, filename }) =>
      wrap(async () => {
        const name = filename.trim();
        if (/[\\/]/.test(name)) throw new Error('filename cannot contain slashes.');
        if (isBlockedFilename(name)) {
          throw new Error(`File type .${fileExtension(name)} is not allowed (blocked: ${BLOCKED_FILE_EXTENSIONS.join(', ')}; names with bidi control characters are refused too).`);
        }
        const updated = await client.patch<{ id: string; filename: string; size: number; mime: string }>(
          apiPath`/attachments/${id}`, { filename: name },
        );
        return { id: updated.id, filename: updated.filename, size: updated.size, mime: updated.mime };
      }),
  );
}
