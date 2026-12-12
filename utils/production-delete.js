const fs = require('fs').promises;
const path = require('path');

// Children come before the rows they point to.
const DELETE_ORDER = [
  'discoverability_findings', 'discoverability_audits', 'generation_checkpoints', 'media_generation_tasks',
  'generation_jobs', 'production_scene_revisions', 'production_scenes', 'shorts_clips',
  'production_localizations', 'content_provenance', 'content_reviews', 'production_snapshots',
  'publish_schedule', 'productions', 'seo_data', 'thumbnails', 'scripts', 'content_strategies'
];
const BY_PRODUCTION = [
  'discoverability_audits', 'media_generation_tasks', 'generation_jobs', 'production_scene_revisions',
  'production_scenes', 'shorts_clips', 'production_localizations', 'content_provenance',
  'content_reviews', 'production_snapshots', 'publish_schedule'
];

// Productions are not always saved with these id columns filled in, so the
// snapshot's copy of each record identifies it instead.
const CONTENT_SOURCES = [
  { table: 'seo_data', column: 'seo_id', snapshot: 'seo', match: ['title', 'description'] },
  { table: 'thumbnails', column: 'thumbnail_id', snapshot: 'thumbnail', match: ['path'] },
  { table: 'scripts', column: 'script_id', snapshot: 'script', match: ['title'] },
  { table: 'content_strategies', column: 'strategy_id', snapshot: 'strategy', match: ['topic', 'angle'] }
];

function parse(value) {
  try {
    return JSON.parse(value) || {};
  } catch (_error) {
    return {};
  }
}

// The one record that belongs to this production, or none when another
// production also uses it or the match is ambiguous.
async function contentRows(db, production, snapshots, { table, column, snapshot, match }) {
  let rows = [];
  if (production[column]) {
    rows = await db.getAllRows(`SELECT rowid AS _rid, * FROM ${table} WHERE id = ?`, [production[column]]);
  } else if (snapshots.length) {
    const copy = parse(snapshots[0][snapshot]);
    if (match.every(field => copy[field])) {
      const where = match.map(field => `${field} = ?`).join(' AND ');
      rows = await db.getAllRows(`SELECT rowid AS _rid, * FROM ${table} WHERE ${where}`, match.map(field => copy[field]));
    }
  }
  if (rows.length !== 1) return [];

  const [row] = rows;
  const linked = await db.getRow(`SELECT id FROM productions WHERE ${column} = ? AND id != ?`, [row.id, production.id]);
  if (linked) return [];
  const others = await db.getAllRows('SELECT * FROM production_snapshots WHERE production_id != ?', [production.id]);
  const alsoMatches = others.some(other => {
    const copy = parse(other[snapshot]);
    return match.every(field => copy[field] === row[field]);
  });
  return alsoMatches ? [] : rows;
}

function refuse(message, status = 409) {
  const error = new Error(message);
  error.status = status;
  return error;
}

// Collects every string in a database row, including ones inside JSON columns.
function collectStrings(value, found) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('{') || text.startsWith('[')) {
      try {
        return collectStrings(JSON.parse(text), found);
      } catch (_error) { /* plain text that only looks like JSON */ }
    }
    found.add(value);
  } else if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, found);
  }
  return found;
}

function isInside(file, root) {
  const relative = path.relative(root, file);
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function listFiles(directory, skip) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    const full = path.join(directory, entry.name);
    if (skip.includes(full)) continue;
    if (entry.isDirectory()) files.push(...await listFiles(full, skip));
    else if (entry.isFile()) files.push(full);
  }
  return files;
}

/**
 * Permanently removes a production that never reached YouTube: its database
 * rows and the media files that no other production uses.
 */
async function deleteProduction(db, productionId, { dataDir, uploadsDir, baseDir, activeJobIds = new Set() }) {
  const production = await db.getRow('SELECT rowid AS _rid, * FROM productions WHERE id = ?', [productionId]);
  if (!production) throw refuse('Content not found', 404);

  const owned = { productions: [production] };
  for (const table of BY_PRODUCTION) {
    owned[table] = await db.getAllRows(`SELECT rowid AS _rid, * FROM ${table} WHERE production_id = ?`, [productionId]);
  }

  const onYouTube = owned.publish_schedule.some(row => row.youtube_id || !['cancelled', 'failed'].includes(row.status)) ||
    owned.shorts_clips.some(row => row.youtube_id || row.schedule_id) ||
    owned.production_localizations.some(row => row.metadata_published_at || row.captions_published_at);
  if (onYouTube) throw refuse('This video is scheduled or on YouTube. Delete its schedule first; published videos cannot be deleted here.');
  const experiment = await db.getRow('SELECT id FROM growth_experiments WHERE production_id = ?', [productionId]);
  if (experiment) throw refuse('This video has a growth experiment, so it cannot be deleted.');
  if (owned.generation_jobs.some(row => activeJobIds.has(row.id))) {
    throw refuse('This video is still being generated. Cancel the job first.');
  }

  owned.discoverability_findings = [];
  for (const audit of owned.discoverability_audits) {
    owned.discoverability_findings.push(...await db.getAllRows('SELECT rowid AS _rid, * FROM discoverability_findings WHERE audit_id = ?', [audit.id]));
  }
  owned.generation_checkpoints = [];
  for (const job of owned.generation_jobs) {
    owned.generation_checkpoints.push(...await db.getAllRows('SELECT rowid AS _rid, * FROM generation_checkpoints WHERE job_id = ?', [job.id]));
  }
  for (const source of CONTENT_SOURCES) {
    owned[source.table] = await contentRows(db, production, owned.production_snapshots, source);
  }

  // Work out the files before any row disappears.
  const mine = new Set();
  const others = new Set();
  for (const table of DELETE_ORDER) {
    const ids = new Set(owned[table].map(row => row._rid));
    for (const row of await db.getAllRows(`SELECT rowid AS _rid, * FROM ${table}`)) {
      collectStrings(row, ids.has(row._rid) ? mine : others);
    }
  }

  const skip = [path.join(dataDir, 'workspaces')];
  const roots = [dataDir, uploadsDir].map(root => path.resolve(root));
  const toPath = value => (value.length < 1000 && !value.includes('\n') ? path.resolve(baseDir, value) : null);
  const keep = new Set([...others].map(toPath).filter(Boolean));
  const files = new Set();
  for (const root of roots) {
    for (const file of await listFiles(root, skip)) {
      if (path.basename(file).includes(productionId) && !keep.has(file)) files.add(file);
    }
  }
  for (const value of mine) {
    const file = toPath(value);
    // Only files in a subfolder: the data root itself holds the databases.
    if (file && !keep.has(file) && roots.some(root => isInside(file, root) && path.dirname(file) !== root) &&
        !skip.some(folder => isInside(file, folder))) {
      files.add(file);
    }
  }

  for (const table of DELETE_ORDER) {
    for (const row of owned[table]) {
      await db.executeQuery(`DELETE FROM ${table} WHERE rowid = ?`, [row._rid]);
    }
  }

  let filesDeleted = 0;
  for (const file of files) {
    try {
      await fs.unlink(file);
      filesDeleted++;
    } catch (_error) { /* not a file, or already gone */ }
  }
  return { productionId, filesDeleted };
}

module.exports = { deleteProduction };
