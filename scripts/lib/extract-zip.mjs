import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { pipeline } from 'node:stream/promises';

// Callers supply their own devDependency: this build helper needs no runtime
// dependency between the adapter packages (or a yauzl dependency at the root).
export function createZipExtractor(yauzl) {
  return async function extractZip(archive, { dir }) {
    await fs.mkdir(dir, { recursive: true });
    const root = await fs.realpath(dir);
    const inside = target => {
      const relative = path.relative(root, target);
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`ZIP entry escapes extraction directory: ${target}`);
      }
    };
    const zip = await promisify(yauzl.open)(archive, { lazyEntries: true, strictFileNames: true });
    // yauzl emits 'end' before its descriptor is closed; wait for 'close' so a
    // caller can delete the archive or its directory as soon as this returns.
    const closed = new Promise(resolve => {
      zip.once('close', resolve);
      zip.on('error', resolve);
    });
    try {
      await new Promise((resolve, reject) => {
        zip.on('error', reject);
        zip.on('end', resolve);
        zip.on('entry', entry => {
          (async () => {
            const name = entry.fileName;
            const mode = (entry.externalFileAttributes >>> 16) & 0xffff;
            if ((mode & 0o170000) === 0o120000) {
              throw new Error(`ZIP symlink entry refused: ${name}`);
            }
            if (path.posix.isAbsolute(name) || path.win32.isAbsolute(name)) {
              throw new Error(`ZIP absolute path refused: ${name}`);
            }
            const target = path.resolve(root, name);
            inside(target);
            const isDir = (mode & 0o170000) === 0o040000 || name.endsWith('/') ||
              (entry.versionMadeBy >>> 8 === 0 && entry.externalFileAttributes === 16);
            if (!isDir && target === root) {
              throw new Error(`ZIP entry resolves to the extraction directory: ${JSON.stringify(name)}`);
            }
            const permissions = (mode & 0o777) || (isDir ? 0o755 : 0o644);
            const parent = isDir ? target : path.dirname(target);
            let current = root;
            for (const part of path.relative(root, parent).split(path.sep).filter(Boolean)) {
              current = path.join(current, part);
              try {
                // A directory keeps owner rwx so later entries can be written into it.
                await fs.mkdir(current, { mode: isDir && current === target ? permissions | 0o700 : 0o755 });
              } catch (error) {
                if (error.code !== 'EEXIST') throw error;
              }
              inside(await fs.realpath(current));
            }
            if (!isDir) {
              // A retry may extract over an earlier attempt, as extract-zip allowed.
              // Removing first (a link itself, never its target) and then creating
              // exclusively means a pre-existing symlink is never followed.
              await fs.rm(target, { force: true });
              const input = await promisify(zip.openReadStream.bind(zip))(entry);
              await pipeline(input, createWriteStream(target, { mode: permissions, flags: 'wx' }));
            }
            zip.readEntry();
          })().catch(reject);
        });
        zip.readEntry();
      });
    } finally {
      zip.close();
      await closed;
    }
  };
}
