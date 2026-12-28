import { classifyContentKind, type MediaRoutingRegistry, type PrivacyClass } from '../vendor/media_router.js';
import type { MediaItem } from './types.js';

const PRIVACY_CLASSES: readonly string[] = ['public', 'internal', 'private', 'restricted'] satisfies PrivacyClass[];

/** Normalized folder path → privacy class. */
export type PrivacyFolders = ReadonlyMap<string, PrivacyClass>;

// OneDrive paths are case-insensitive. The drive root becomes "".
export const normalizeFolder = (path: string) => path.trim().normalize('NFC').toLowerCase().replace(/\/{2,}/g, '/').replace(/\/$/, '');

/** Parses MEDIA_PRIVACY_FOLDERS: "/Folder=class;/Other/Folder=class". Errors never carry the value. */
export function parsePrivacyFolders(raw: string | undefined): PrivacyFolders {
  const folders = new Map<string, PrivacyClass>();
  for (const entry of (raw || '').split(';')) {
    if (!entry.trim()) continue;
    const split = entry.lastIndexOf('=');
    const path = entry.slice(0, Math.max(split, 0)).trim();
    const privacy = entry.slice(split + 1).trim().toLowerCase();
    const folder = normalizeFolder(path);
    if (!path.startsWith('/') || !PRIVACY_CLASSES.includes(privacy) || folders.has(folder)) throw new Error('MEDIA_PRIVACY_FOLDERS is invalid');
    folders.set(folder, privacy as PrivacyClass);
  }
  return folders;
}

/**
 * Privacy class of one file: the closest mapped folder, else "internal" for a
 * recognized meeting, else "private". A content kind that is only a guess
 * (below the review threshold, e.g. by duration) does not count as a meeting.
 */
export function privacyClassFor(item: MediaItem, registry: MediaRoutingRegistry, folders: PrivacyFolders = new Map()): PrivacyClass {
  let folder = normalizeFolder(item.folder_path);
  for (;;) {
    const mapped = folders.get(folder);
    if (mapped) return mapped;
    if (!folder.includes('/')) break;
    folder = folder.slice(0, folder.lastIndexOf('/'));
  }
  const kind = classifyContentKind({ file_name: item.name, folder_path: item.folder_path, duration_seconds: item.duration_seconds ?? undefined });
  return kind.value === 'meeting' && kind.confidence >= registry.policy.review_confidence_threshold ? 'internal' : 'private';
}
