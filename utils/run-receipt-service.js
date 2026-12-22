const fs = require('fs').promises;
const { Logger } = require('./logger');

function escapeXml(value = '') {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function formatDuration(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds || 0)));
  if (!secs) return '—';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function truncate(value, limit) {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  return `${clean.slice(0, Math.max(0, limit - 1)).trim()}…`;
}

async function hasRealMp4Signature(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const handle = await fs.open(filePath, 'r');
    try {
      const buf = Buffer.alloc(32);
      const { bytesRead } = await handle.read(buf, 0, 32, 0);
      return bytesRead >= 12 && buf.subarray(4, 16).toString('ascii').includes('ftyp');
    } finally {
      await handle.close();
    }
  } catch (_error) {
    return false;
  }
}

class RunReceiptService {
  constructor(db, options = {}) {
    this.db = db;
    this.logger = options.logger || new Logger('RunReceipt');
  }

  computeCostSummary(bundle) {
    const scenes = bundle.scenes || [];
    let knownTotal = 0;
    let hasKnownNumeric = false;
    let hasUnpricedPaid = false;

    for (const scene of scenes) {
      const costs = [scene.actualCost, scene.narrationCost];
      for (const cost of costs) {
        if (!cost || typeof cost !== 'object') continue;
        if (Number.isFinite(Number(cost.amount)) && cost.amount !== null) {
          knownTotal += Number(cost.amount);
          hasKnownNumeric = true;
        } else if (cost.invoiceRequired) {
          hasUnpricedPaid = true;
        }
      }
    }

    const videoMode = bundle.assets?.finalVideo?.mode || bundle.assets?.finalVideo?.provider || 'slideshow';
    const ttsProvider = bundle.assets?.audio?.provider || scenes.find(s => s.narrationProvider)?.narrationProvider || null;
    const isAllLocalFree =
      ['slideshow', 'local-ffmpeg', 'stock_broll'].includes(String(videoMode).toLowerCase()) &&
      ['local_tts', 'edge_tts', 'piper'].includes(String(ttsProvider || '').toLowerCase());

    if (hasKnownNumeric && !hasUnpricedPaid) {
      return {
        amount: Number(knownTotal.toFixed(2)),
        currency: 'USD',
        label: `$${knownTotal.toFixed(2)}`,
        complete: true
      };
    }
    if (isAllLocalFree) {
      return {
        amount: 0,
        currency: 'USD',
        label: '$0.00 (100% local)',
        complete: true
      };
    }
    if (hasKnownNumeric && hasUnpricedPaid) {
      return {
        amount: Number(knownTotal.toFixed(2)),
        currency: 'USD',
        label: `$${knownTotal.toFixed(2)}+ (provider usage pending)`,
        complete: false
      };
    }
    return {
      amount: null,
      currency: null,
      label: 'Provider-metered (see invoice)',
      complete: false
    };
  }

  computeElapsedSeconds(bundle) {
    const timeline = bundle.timeline || {};
    const timestamps = Object.values(timeline)
      .map(val => new Date(val).getTime())
      .filter(ts => Number.isFinite(ts) && ts > 0)
      .sort((a, b) => a - b);
    if (timestamps.length >= 2) {
      return Math.max(1, Math.round((timestamps[timestamps.length - 1] - timestamps[0]) / 1000));
    }
    return null;
  }

  renderSvg(receipt) {
    const titleLine1 = escapeXml(truncate(receipt.title, 48));
    const titleLine2 = receipt.title.length > 48 ? escapeXml(truncate(receipt.title.slice(48), 52)) : '';
    const statusText = receipt.verifiedMp4 ? 'VERIFIED MP4' : 'DRAFT / UNVERIFIED';
    const statusColor = receipt.verifiedMp4 ? '#34d399' : '#f59e0b';
    const modelsText = escapeXml(truncate(receipt.modelsLabel, 70));

    return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090d16"/>
      <stop offset="100%" stop-color="#111827"/>
    </linearGradient>
    <linearGradient id="accent" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#ff4d5e"/>
      <stop offset="100%" stop-color="#f97316"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="630" rx="24" fill="url(#bg)"/>
  <rect x="28" y="28" width="1144" height="574" rx="18" fill="none" stroke="#1f2937" stroke-width="2"/>
  <rect x="64" y="64" width="10" height="44" rx="5" fill="url(#accent)"/>
  <text x="90" y="84" fill="#9ca3af" font-family="Inter, Arial, sans-serif" font-size="16" font-weight="700" letter-spacing="2">YOUTUBE AUTOMATION AGENT · RUN RECEIPT</text>
  <text x="90" y="108" fill="#6b7280" font-family="JetBrains Mono, monospace" font-size="14">${escapeXml(receipt.productionId)} · ${escapeXml(receipt.generatedAt.slice(0, 10))}</text>
  <rect x="920" y="64" width="216" height="40" rx="20" fill="${statusColor}" fill-opacity="0.14" stroke="${statusColor}" stroke-width="1.5"/>
  <text x="1028" y="90" text-anchor="middle" fill="${statusColor}" font-family="Inter, Arial, sans-serif" font-size="15" font-weight="700">${statusText}</text>

  <text x="64" y="182" fill="#f9fafb" font-family="Inter, Arial, sans-serif" font-size="38" font-weight="800">${titleLine1}</text>
  ${titleLine2 ? `<text x="64" y="226" fill="#e5e7eb" font-family="Inter, Arial, sans-serif" font-size="32" font-weight="700">${titleLine2}</text>` : ''}

  <g transform="translate(64, 268)">
    <rect width="250" height="126" rx="14" fill="#131c2e" stroke="#243047"/>
    <text x="24" y="40" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600">RUNTIME &amp; SHORTS</text>
    <text x="24" y="82" fill="#ffffff" font-family="Inter, Arial, sans-serif" font-size="30" font-weight="800">${escapeXml(receipt.durationLabel)}</text>
    <text x="24" y="108" fill="#60a5fa" font-family="Inter, Arial, sans-serif" font-size="15" font-weight="600">${receipt.shortsCount} Shorts · ${receipt.sceneCount} scenes</text>

    <rect x="274" width="250" height="126" rx="14" fill="#131c2e" stroke="#243047"/>
    <text x="298" y="40" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600">KNOWN API COST</text>
    <text x="298" y="82" fill="#34d399" font-family="Inter, Arial, sans-serif" font-size="24" font-weight="800">${escapeXml(truncate(receipt.cost.label, 18))}</text>
    <text x="298" y="108" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14">Elapsed: ${escapeXml(receipt.elapsedLabel)}</text>

    <rect x="548" width="250" height="126" rx="14" fill="#131c2e" stroke="#243047"/>
    <text x="572" y="40" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600">EVIDENCE DESK</text>
    <text x="572" y="82" fill="#ffffff" font-family="Inter, Arial, sans-serif" font-size="24" font-weight="800">${escapeXml(receipt.claimsLabel)}</text>
    <text x="572" y="108" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14">${receipt.sourcesCount} sources linked</text>

    <rect x="822" width="250" height="126" rx="14" fill="#131c2e" stroke="#243047"/>
    <text x="846" y="40" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600">GLOBAL REACH</text>
    <text x="846" y="82" fill="#ffffff" font-family="Inter, Arial, sans-serif" font-size="30" font-weight="800">${receipt.localizationsCount + 1} Lang</text>
    <text x="846" y="108" fill="#a78bfa" font-family="Inter, Arial, sans-serif" font-size="14">Review: ${escapeXml(receipt.reviewStatus)}</text>
  </g>

  <rect x="64" y="432" width="1072" height="72" rx="12" fill="#0f172a" stroke="#1e293b"/>
  <text x="88" y="462" fill="#64748b" font-family="Inter, Arial, sans-serif" font-size="13" font-weight="700">PIPELINE STACK</text>
  <text x="88" y="488" fill="#e2e8f0" font-family="JetBrains Mono, monospace" font-size="16">${modelsText}</text>

  <text x="64" y="560" fill="#94a3b8" font-family="Inter, Arial, sans-serif" font-size="16">Built locally with open-source YouTube Automation Agent · human-approved before publishing</text>
  <text x="1136" y="560" text-anchor="end" fill="#ff4d5e" font-family="JetBrains Mono, monospace" font-size="16" font-weight="700">github.com/darkzOGx/youtube-automation-agent</text>
</svg>`;
  }

  async buildReceipt(productionId) {
    const bundle = await this.db.getProductionBundle(productionId);
    if (!bundle) {
      const error = new Error('Production not found');
      error.status = 404;
      throw error;
    }

    const [shorts, localizations] = await Promise.all([
      this.db.listShortClips ? this.db.listShortClips(productionId) : [],
      this.db.listProductionLocalizations ? this.db.listProductionLocalizations(productionId) : []
    ]);

    const title = bundle.editorData?.title || bundle.seo?.title || bundle.script?.title || bundle.strategy?.topic || 'Untitled video';
    const scenes = bundle.scenes || [];
    const totalDuration = Number(bundle.assets?.finalVideo?.duration || 0) ||
      scenes.reduce((sum, scene) => sum + Number(scene.duration || 0), 0);
    const verifiedMp4 = !bundle.assets?.finalVideo?.simulated && await hasRealMp4Signature(bundle.assets?.finalVideo?.path);
    const cost = this.computeCostSummary(bundle);
    const elapsedSeconds = this.computeElapsedSeconds(bundle);

    const claims = bundle.provenance?.claims || [];
    const verifiedClaims = claims.filter(c => c.status === 'supported' || c.status === 'verified').length;
    const sourcesCount = (bundle.provenance?.sources || []).length;
    const claimsLabel = claims.length ? `${verifiedClaims}/${claims.length} verified` : 'No external claims';

    const videoStack = bundle.assets?.finalVideo?.model || bundle.assets?.finalVideo?.provider || 'local-ffmpeg';
    const ttsStack = bundle.assets?.audio?.model || bundle.assets?.audio?.provider || scenes.find(s => s.narrationModel)?.narrationModel || 'unconfigured';
    const modelsLabel = `Video: ${videoStack} · Voice: ${ttsStack}`;
    const reviewStatus = bundle.review?.status || bundle.status || 'needs_review';

    const receipt = {
      productionId,
      title,
      generatedAt: new Date().toISOString(),
      verifiedMp4,
      durationSeconds: Math.round(totalDuration),
      durationLabel: formatDuration(totalDuration),
      sceneCount: scenes.length,
      shortsCount: shorts.length,
      localizationsCount: localizations.length,
      cost,
      elapsedSeconds,
      elapsedLabel: elapsedSeconds ? formatDuration(elapsedSeconds) : 'Not recorded',
      claimsCount: claims.length,
      verifiedClaimsCount: verifiedClaims,
      claimsLabel,
      sourcesCount,
      reviewStatus,
      modelsLabel
    };

    const svg = this.renderSvg(receipt);
    const xPost = truncate(
      `Just generated "${receipt.title}" locally with open-source YouTube Automation Agent:\n• Runtime: ${receipt.durationLabel} + ${receipt.shortsCount} Shorts\n• Stack: ${receipt.modelsLabel}\n• Cost: ${receipt.cost.label}\n• Evidence Desk: ${receipt.claimsLabel}\n\ngithub.com/darkzOGx/youtube-automation-agent`,
      280
    );
    const markdown = [
      `## Run Receipt — ${receipt.title}`,
      '',
      `- **Production ID:** \`${receipt.productionId}\``,
      `- **MP4 Verified:** ${receipt.verifiedMp4 ? 'Yes (real ftyp container)' : 'No (draft / unverified)'}`,
      `- **Runtime:** ${receipt.durationLabel} (${receipt.sceneCount} scenes, ${receipt.shortsCount} Shorts, ${receipt.localizationsCount} dubs/localizations)`,
      `- **Pipeline Stack:** ${receipt.modelsLabel}`,
      `- **Known Cost:** ${receipt.cost.label}`,
      `- **Elapsed Time:** ${receipt.elapsedLabel}`,
      `- **Evidence Desk:** ${receipt.claimsLabel} (${receipt.sourcesCount} linked sources)`,
      `- **Review Status:** ${receipt.reviewStatus}`
    ].join('\n');

    return { ...receipt, svg, xPost, markdown };
  }
}

module.exports = { RunReceiptService, formatDuration, hasRealMp4Signature };
