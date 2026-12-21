'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');

// The default workspace contains the other channels under workspaces/. Check
// the canonical file and the first path component, not just a string prefix.
async function workspaceMedia(file, root, { legacyThumbnail = false } = {}) {
  const resolved = await fs.realpath(file);
  const relative = path.relative(await fs.realpath(root), resolved);
  const first = relative.split(path.sep)[0].toLowerCase();
  if (relative && !path.isAbsolute(relative) && first !== '..' && first !== 'workspaces') return resolved;
  if (legacyThumbnail && path.resolve(root) === path.resolve(__dirname, '..', 'data')) {
    const legacy = path.resolve(__dirname, '..', 'uploads', 'thumbnails');
    if (path.dirname(resolved) === legacy && /\.(png|jpe?g|webp)$/i.test(resolved)) return resolved;
  }
  throw Object.assign(new Error('Asset is outside the selected channel.'), { status: 403 });
}

module.exports = { workspaceMedia };
