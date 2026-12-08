import { attachmentImageType, MAX_ATTACHMENT_SIZE } from './attachments';
import { fileMediaType } from '../shared/file-types';
import { MAX_FILE_REFERENCE_BATCH, MAX_FILE_REFERENCE_BODY_BYTES, isConcreteLocalFileReference, isRelativeLocalFileReference, messageFileLinks, withoutFileLine } from "../shared/local-file-links";
import { constants, realpath as fsRealpath } from "node:fs";
import { lstat, open, realpath as ordinaryRealpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { DomainError } from "../shared/workspace-contracts";

const LIMIT = 1024 * 1024;
const realpath = process.platform === "win32" ? promisify(fsRealpath.native) : ordinaryRealpath;
export function localFilePath(href: string, cwd?: string) {
  try {
    const value = withoutFileLine(href);
    let path = value.startsWith("file://") ? fileURLToPath(value) : decodeURIComponent(value);
    // Agents often write home-relative paths such as ~/Downloads/report.pdf.
    if (path === "~" || path.startsWith("~/")) path = homedir() + path.slice(1);
    if (path.includes("\0") || path.length > 4096) throw new Error();
    if (!isAbsolute(path)) {
      if (!cwd || !isAbsolute(cwd) || !isRelativeLocalFileReference(href)) throw new Error();
      return resolve(cwd, path);
    }
    if (path.startsWith('//')) throw new Error();
    return resolve(path);
  } catch { throw new DomainError("invalid_file_path", 400, "Invalid local file path"); }
}

export function linkedLocalFiles(text: string, cwd?: string) {
  const paths: string[] = [];
  for (const link of messageFileLinks(text)) { try { paths.push(localFilePath(link.href, cwd)); } catch { /* Web links are not local files. */ } }
  return paths;
}

async function openScopedLocalFile(href: string, roots: string[], linked = false, cwd?: string) {
  const requested = localFilePath(href, cwd);
  const scopedRoots = (await Promise.all(roots.map(async root => ({
    root: resolve(root), canonical: await realpath(root).catch(() => null),
  })))).filter((scope): scope is {root: string; canonical: string} => scope.canonical !== null);
  const canonicalRoots = scopedRoots.map(scope => scope.canonical);
  const inside = (value: string) => canonicalRoots.some(root => value.startsWith(root + sep));
  // A case-folded Windows prefix represents a configured root only if its
  // actual spelling canonicalizes to that root, including on case-sensitive volumes.
  const rootedRequest = (await Promise.all(scopedRoots.flatMap(({root, canonical}) =>
    [...new Set([root, canonical])].map(async (spelling) => {
      const prefix = requested.slice(0, spelling.length);
      if (requested[spelling.length] !== sep || !(prefix === spelling ||
          process.platform === "win32" && prefix.toLowerCase() === spelling.toLowerCase())) return null;
      if (prefix !== spelling && await realpath(prefix).catch(() => null) !== canonical) return null;
      return { root: prefix, spelling: canonical + requested.slice(spelling.length) };
    })))).filter((scope): scope is {root: string; spelling: string} => scope !== null)
    .sort((a, b) => b.root.length - a.root.length);
  // Check the requested location first so an outside path does not disclose existence.
  if (!linked && !rootedRequest.length) throw new DomainError("file_scope", 403, "File is outside this chat's preview scope");
  let path: string;
  try { path = await realpath(requested); } catch { throw new DomainError("file_missing", 404, "Local file is unavailable"); }
  // Only a configured root itself may be an alias (for example /tmp on macOS).
  // A transcript link names a file, not a symlink target below such a root.
  const deny = () => new DomainError("file_scope", 403, "File is outside this chat's preview scope");
  const expectedPaths = [...rootedRequest, { spelling: requested, root: null as string | null }];
  let sameLocation = expectedPaths.some(({spelling}) => spelling === path);
  if (process.platform === "win32") {
    // Windows may return the on-disk casing. A folded match is valid only
    // when each component below the chosen root is an ordinary entry.
    const expected = expectedPaths.find(({spelling, root}) => root !== null && spelling.toLowerCase() === path.toLowerCase()) ??
      expectedPaths.find(({spelling}) => spelling.toLowerCase() === path.toLowerCase());
    if (expected) {
      sameLocation = true;
      for (let entry = requested; dirname(entry) !== entry && entry !== expected.root; entry = dirname(entry)) {
        if (entry.toLowerCase() === expected.root?.toLowerCase()) break;
        const detail = await lstat(entry).catch(() => null);
        if (!detail || detail.isSymbolicLink()) { sameLocation = false; break; }
      }
    }
  }
  if (!sameLocation || !inside(path) && !linked) throw deny();
  const parts = path.toLowerCase().split(sep);
  if (parts.some((part, index) => [".ssh", ".aws", ".git", ".config"].includes(part) || part === ".codex" && parts[index + 1] !== "worktrees") || /^(?:\.env(?:\..*)?|auth\.json|credentials|id_rsa|id_ed25519)$/i.test(basename(path)))
    throw new DomainError("file_scope", 403, "File is outside this chat's preview scope");
  const requestedEntry = await lstat(requested).catch(() => null);
  if (requestedEntry?.isSymbolicLink()) throw deny();
  if (!requestedEntry) throw new DomainError("file_missing", 404, "Local file is unavailable");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => {
    throw new DomainError("file_missing", 404, "Local file is unavailable");
  });
  try {
    const opened = await handle.stat();
    if (opened.dev !== requestedEntry.dev || opened.ino !== requestedEntry.ino)
      throw new DomainError("file_changed", 409, "File changed while loading; open it again");
    return { handle, path, requested };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readLocalFileBytes(href: string, roots: string[], linked: boolean, cwd: string | undefined, limit: number) {
  const { handle, path, requested } = await openScopedLocalFile(href, roots, linked, cwd);
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new DomainError("file_type", 415, "Only text files can be previewed here");
    if (before.size > limit) throw new DomainError("file_size", 413, "File is too large to preview");
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    const after = await handle.stat(), location = await realpath(requested), current = await stat(location);
    if (location !== path || current.dev !== before.dev || current.ino !== before.ino || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || size !== before.size)
      throw new DomainError("file_changed", 409, "File changed while loading; open it again");
    return { path, bytes: buffer.subarray(0, size) };
  } finally { await handle.close(); }
}

export async function readLocalFilePreview(href: string, roots: string[], linked = false, cwd?: string) {
  const { path, bytes } = await readLocalFileBytes(href, roots, linked, cwd, LIMIT);
  try {
    if (bytes.includes(0)) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { name: basename(path), path, text };
  } catch { throw new DomainError("file_type", 415, "Only text files can be previewed here"); }
}

// Scope-checks a linked file without reading it, so any format can be opened in its
// default app. Callers recheck conversation access exactly as for a preview.
export async function inspectLocalFile(href: string, roots: string[], linked = false, cwd?: string) {
  const { handle, path } = await openScopedLocalFile(href, roots, linked, cwd);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new DomainError("file_type", 415, "Only files can be opened here");
    return { name: basename(path), path, size: info.size };
  } finally { await handle.close(); }
}

// A preview that reports binary or oversized files instead of failing, so the reader can
// still offer to open them in the default app.
export async function readLocalFileOrBinary(href: string, roots: string[], linked = false, cwd?: string): Promise<{ name: string; path: string; text: string; binary?: true }> {
  try { return await readLocalFilePreview(href, roots, linked, cwd); }
  catch (error) {
    if (!(error instanceof DomainError) || !["file_type", "file_size"].includes(error.code)) throw error;
    const file = await inspectLocalFile(href, roots, linked, cwd);
    return { name: file.name, path: file.path, text: "", binary: true };
  }
}

// Bytes of a linked file of any format, for handing a remote file to the local default app.
export async function readLinkedFileBytes(href: string, roots: string[], linked: boolean, cwd: string | undefined, limit: number) {
  const { path, bytes } = await readLocalFileBytes(href, roots, linked, cwd, limit);
  return { name: basename(path), path, bytes };
}

export async function readLinkedMedia(href: string, roots: string[], cwd: string, linked = false) {
  const { path, bytes } = await readLocalFileBytes(href, roots, linked, cwd, MAX_ATTACHMENT_SIZE);
  const mediaType = bytes.subarray(0, 5).equals(Buffer.from('%PDF-')) ? 'application/pdf' : attachmentImageType(bytes);
  if (!mediaType || fileMediaType(path) !== mediaType)
    throw new DomainError('file_type', 415, 'Unsupported file preview');
  return { mediaType, bytes };
}

// Resolve a whole transcript batch without reading file contents. Preview rechecks the
// same scope and descriptor after the user opens the delivered file.
export async function resolveConversationLocalFiles(hrefs: unknown, scope: {
  cwd: string; roots: string[]; linkedPaths: ReadonlySet<string>; absoluteLinkedPaths: ReadonlySet<string>;
}) {
  if (!Array.isArray(hrefs) || hrefs.length > MAX_FILE_REFERENCE_BATCH || hrefs.some(href => typeof href !== 'string' || href.length > 4096) || Buffer.byteLength(JSON.stringify({ hrefs })) > MAX_FILE_REFERENCE_BODY_BYTES)
    throw new DomainError('invalid_file_paths', 400, 'File reference batch exceeds its count or size limit');
  const verified: string[] = [];
  for (const href of new Set<string>(hrefs)) {
    if (!isConcreteLocalFileReference(href)) continue;
    try {
      const target = localFilePath(href, scope.cwd);
      if (!scope.linkedPaths.has(target)) continue;
      const scoped = isRelativeLocalFileReference(href) || !scope.absoluteLinkedPaths.has(target);
      // Same scope as opening it: an absolute path the transcript links may be anywhere
      // outside sensitive locations; relative paths stay inside the working directory.
      const { handle, path, requested } = await openScopedLocalFile(href, scoped ? [scope.cwd] : scope.roots, !scoped, scope.cwd);
      try {
        const before = await handle.stat();
        const location = await realpath(requested), current = await stat(location);
        if (before.isFile() && location === path && before.dev === current.dev && before.ino === current.ino && before.ctimeMs === current.ctimeMs)
          verified.push(href);
      } finally { await handle.close(); }
    } catch (error) {
      // An unavailable, unsafe or unknown path remains ordinary message text.
      if (!(error instanceof DomainError) && !(error instanceof Error && 'code' in error)) throw error;
    }
  }
  return { hrefs: verified };
}
