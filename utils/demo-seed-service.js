const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const sharp = require('sharp');
const { runFFmpeg, checkFFmpeg } = require('./ffmpeg');
const { Logger } = require('./logger');

async function createDemoThumbnail(filePath, title, subtitle, bgHex, accentHex) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const escape = v => String(v || '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="${bgHex}"/>
        <stop offset="100%" stop-color="#090d16"/>
      </linearGradient>
    </defs>
    <rect width="1280" height="720" fill="url(#g)"/>
    <rect x="64" y="64" width="240" height="44" rx="22" fill="${accentHex}"/>
    <text x="184" y="93" text-anchor="middle" fill="#090d16" font-family="Arial, sans-serif" font-size="22" font-weight="800">SANDBOX DEMO</text>
    <text x="64" y="340" fill="#ffffff" font-family="Arial, sans-serif" font-size="74" font-weight="900">${escape(title.slice(0, 26))}</text>
    <text x="64" y="425" fill="${accentHex}" font-family="Arial, sans-serif" font-size="52" font-weight="800">${escape(subtitle.slice(0, 34))}</text>
    <text x="64" y="640" fill="#cbd5e1" font-family="Arial, sans-serif" font-size="28">Interactive preview · Publishing disabled in demo mode</text>
  </svg>`;
  await sharp(Buffer.from(svg)).png().toFile(filePath);
  return filePath;
}

async function createDemoMediaPair(dir, baseName, colorHex = '#1e3a5f') {
  const videoPath = path.join(dir, `${baseName}.mp4`);
  const audioPath = path.join(dir, `${baseName}.mp3`);
  const captionsPath = path.join(dir, `${baseName}.srt`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(captionsPath, '1\n00:00:00,000 --> 00:00:03,000\nInteractive sandbox preview video.\n', 'utf8');

  if (await checkFFmpeg()) {
    try {
      await runFFmpeg([
        '-y', '-f', 'lavfi', '-i', `color=c=${colorHex}:s=640x360:r=24:d=3`,
        '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', videoPath
      ]);
      await runFFmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=3', '-c:a', 'libmp3lame', audioPath]);
      return { videoPath, audioPath, captionsPath, simulated: false };
    } catch (_error) {
      // Fallback if FFmpeg cannot encode
    }
  }
  await fs.writeFile(`${videoPath}.info`, JSON.stringify({ demo: true }));
  await fs.writeFile(`${audioPath}.info`, JSON.stringify({ demo: true }));
  return { videoPath: `${videoPath}.info`, audioPath: `${audioPath}.info`, captionsPath, simulated: true };
}

class DemoSeedService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('DemoSandbox');
  }

  async createIsolatedDemoDir() {
    const dir = path.join(os.tmpdir(), `yaa-demo-${process.pid}`);
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  async seed(db, assetsDir) {
    this.logger.info('Seeding interactive sandbox demo database...');
    await fs.mkdir(assetsDir, { recursive: true });

    await db.saveChannelProfile({
      channel_name: 'Forgotten Engineering Lab (Demo)',
      goal: 'Explore the full operator workflow safely in interactive sandbox mode.',
      target_audience: 'Engineers, builders, and curious documentary viewers',
      brand_voice: 'Clear, vivid documentary storytelling grounded in archives',
      default_style: 'story',
      call_to_action: 'Subscribe for weekly deep-dives into engineering history.',
      visual_style: 'Archival moody engineering photography with crisp amber accents',
      timezone: 'America/Chicago'
    });

    await db.saveChannelStrategy({
      objective: 'Build a trusted faceless documentary channel uncovering forgotten engineering feats.',
      audience: 'Fans of Mustard, Practical Engineering, and Veritasium.',
      valueProposition: 'Every episode links primary archival records before publication.',
      contentPillars: ['Forgotten engineering projects', 'Aviation mysteries', 'Infrastructure failures'],
      cadencePerWeek: 2,
      videosPerRun: 1,
      defaultFormat: 'story',
      defaultLength: 'medium',
      primaryKpi: 'watch_hours',
      targetValue: 4000,
      targetWindowDays: 28,
      monthlyBudget: 25,
      outcomeCurrency: 'USD',
      successMetric: 'Hold 58%+ average retention across chapters.',
      constraints: 'Every quantitative claim must link to an archival source.',
      status: 'active'
    });

    const thumb1 = await createDemoThumbnail(
      path.join(assetsDir, 'demo_concorde_thumb.png'),
      'WHY CONCORDE',
      'REALLY ENDED',
      '#1e293b',
      '#f59e0b'
    );
    const thumb2 = await createDemoThumbnail(
      path.join(assetsDir, 'demo_tunnel_thumb.png'),
      'SECRET SUBWAY',
      'BUILT IN 1870',
      '#172554',
      '#38bdf8'
    );

    const media1 = await createDemoMediaPair(assetsDir, 'demo_concorde', '#1e293b');
    const media2 = await createDemoMediaPair(assetsDir, 'demo_tunnel', '#172554');
    const now = Date.now();

    const prod1Id = 'demo_prod_concorde';
    const prod1 = {
      id: prod1Id,
      status: 'needs_review',
      strategy: {
        topic: 'Why the Concorde Was Retired Even Though Passengers Loved It',
        angle: 'The real economics of Mach 2 fuel burn and sonic boom routes',
        targetAudience: 'Aviation and engineering enthusiasts',
        contentType: 'story',
        keywords: ['concorde', 'supersonic', 'aviation history', 'engineering']
      },
      script: {
        title: 'Why the Concorde Really Ended (It Was Not Just Speed)',
        hook: { text: 'At twice the speed of sound, Concorde crossed the Atlantic in under three hours—yet only twenty aircraft were ever built.' },
        mainContent: {
          sections: [
            { title: 'The Mach 2 Fuel Equation', content: 'Afterburners drank two tons of fuel just taxiing and climbing to 60,000 feet.' },
            { title: 'The Overland Sonic Boom Ban', content: 'Restricting supersonic flight to ocean corridors eliminated eighty percent of projected airline routes.' },
            { title: 'The Final Economics', content: 'When maintenance costs rose after 2000, a tiny fleet could no longer spread spare-part costs.' }
          ]
        },
        conclusion: { finalThought: 'Engineering brilliance still has to survive unit economics—and modern quiet-boom designs are trying again.' },
        fullScript: 'At twice the speed of sound, Concorde crossed the Atlantic in under three hours—yet only twenty aircraft were ever built. Afterburners drank two tons of fuel just taxiing and climbing to 60,000 feet. Restricting supersonic flight to ocean corridors eliminated eighty percent of projected airline routes. Engineering brilliance still has to survive unit economics.'
      },
      thumbnail: { path: thumb1, dimensions: { width: 1280, height: 720 } },
      seo: {
        title: 'Why the Concorde Really Ended (It Was Not Just Speed)',
        description: 'A verified breakdown of the fuel burn, sonic boom regulations, and maintenance math behind Concorde.',
        tags: ['concorde', 'aviation', 'engineering', 'documentary', 'history']
      },
      assets: {
        finalVideo: { path: media1.videoPath, simulated: media1.simulated, duration: 24, provider: 'slideshow', model: 'local-ffmpeg' },
        audio: { path: media1.audioPath, status: 'ready', simulated: media1.simulated, provider: 'local_tts', model: 'kokoro' },
        captions: { path: media1.captionsPath },
        thumbnail: { path: thumb1 }
      },
      timeline: {
        startedAt: new Date(now - 245000).toISOString(),
        completedAt: new Date(now - 30000).toISOString()
      },
      priority: 85,
      estimatedDuration: '6:14',
      scheduledPublishTime: new Date(now + 86400000).toISOString()
    };

    await db.saveProductionData(prod1);
    await db.saveProductionSnapshot(prod1);
    await db.saveContentReview(prod1Id, {
      status: 'needs_review',
      editorData: {
        title: prod1.seo.title,
        description: prod1.seo.description,
        tags: prod1.seo.tags,
        factChecked: false,
        rightsConfirmed: false,
        privacyStatus: 'private'
      },
      qualityChecks: [
        { name: 'Real MP4 container verified', passed: !media1.simulated, blocking: true, detail: 'Local sandbox sample MP4.' },
        { name: 'Narration audio ready', passed: !media1.simulated, blocking: true, detail: 'Sandbox local TTS audio.' },
        { name: 'Evidence Desk claims linked', passed: true, blocking: false, detail: '2/2 claims linked to archival sources.' }
      ],
      reviewNotes: 'Demo production ready to explore in Review Studio, Feed Simulator, Run Receipt, Export Pack, and Localization Studio.'
    });

    await db.replaceProductionScenes(prod1Id, [
      {
        id: 'demo_scene_1', position: 0, label: 'Hook',
        scriptText: prod1.script.hook.text, prompt: 'Concorde taking off at dusk, archival documentary lighting',
        duration: 8, assetType: 'image', assetOrigin: 'generated', assetPath: thumb1, audioPath: media1.audioPath,
        narrationProvider: 'local_tts', narrationModel: 'kokoro', narrationStatus: 'current',
        narrationCost: { provider: 'local_tts', amount: 0, currency: 'USD', invoiceRequired: false },
        provider: 'slideshow', model: 'local-ffmpeg', status: 'ready', rightsConfirmed: true,
        actualCost: { provider: 'slideshow', amount: 0, currency: 'USD', invoiceRequired: false }
      },
      {
        id: 'demo_scene_2', position: 1, label: 'The Mach 2 Fuel Equation',
        scriptText: prod1.script.mainContent.sections[0].content, prompt: 'Jet turbine engineering blueprint close-up',
        duration: 8, assetType: 'image', assetOrigin: 'generated', assetPath: thumb1, audioPath: media1.audioPath,
        narrationProvider: 'local_tts', narrationModel: 'kokoro', narrationStatus: 'current',
        narrationCost: { provider: 'local_tts', amount: 0, currency: 'USD', invoiceRequired: false },
        provider: 'slideshow', model: 'local-ffmpeg', status: 'ready', rightsConfirmed: true,
        actualCost: { provider: 'slideshow', amount: 0, currency: 'USD', invoiceRequired: false }
      },
      {
        id: 'demo_scene_3', position: 2, label: 'The Overland Sonic Boom Ban',
        scriptText: prod1.script.mainContent.sections[1].content, prompt: 'Transatlantic flight corridor map over ocean',
        duration: 8, assetType: 'image', assetOrigin: 'generated', assetPath: thumb1, audioPath: media1.audioPath,
        narrationProvider: 'local_tts', narrationModel: 'kokoro', narrationStatus: 'current',
        narrationCost: { provider: 'local_tts', amount: 0, currency: 'USD', invoiceRequired: false },
        provider: 'slideshow', model: 'local-ffmpeg', status: 'ready', rightsConfirmed: true,
        actualCost: { provider: 'slideshow', amount: 0, currency: 'USD', invoiceRequired: false }
      }
    ]);

    if (db.saveContentProvenance) {
      await db.saveContentProvenance(prod1Id, {
        sources: [
          {
            id: 'src_nasa_boom', title: 'NASA Supersonic Flight & Sonic Boom Archive',
            url: 'https://www.nasa.gov/aeronautics/', sourceType: 'official', publisher: 'NASA',
            verified: true, notes: 'Demo archival reference.'
          },
          {
            id: 'src_museum_concorde', title: 'Smithsonian Air & Space Concorde Fact Sheet',
            url: 'https://airandspace.si.edu/', sourceType: 'official', publisher: 'Smithsonian',
            verified: true, notes: 'Fleet count (20 aircraft built).'
          }
        ],
        claims: [
          { id: 'claim_1', text: 'Only 20 Concorde aircraft were ever built.', sourceIds: ['src_museum_concorde'], status: 'supported' },
          { id: 'claim_2', text: 'Overland sonic boom bans restricted supersonic routes to ocean corridors.', sourceIds: ['src_nasa_boom'], status: 'supported' }
        ],
        containsSyntheticMedia: false,
        status: 'verified',
        summary: { totalClaims: 2, supportedClaims: 2, unresolvedClaims: 0 }
      });
    }

    await db.replaceShortClips(prod1Id, [
      {
        title: 'Why Only 20 Concordes Were Ever Built',
        description: 'The Mach 2 fuel and route math explained in 30 seconds. #Shorts',
        tags: ['concorde', 'aviation', 'Shorts'],
        sourceSceneIds: ['demo_scene_1', 'demo_scene_2'],
        startSeconds: 0, duration: 16, layout: 'blur', captionStyle: 'kinetic-pop',
        rationale: 'Opening hook + fuel math punchline.', status: 'proposed', privacyStatus: 'private'
      },
      {
        title: 'The Law That Killed Supersonic Flights Over Land',
        description: 'How sonic boom restrictions erased 80% of planned routes. #Shorts',
        tags: ['supersonic', 'engineering', 'Shorts'],
        sourceSceneIds: ['demo_scene_3'],
        startSeconds: 16, duration: 8, layout: 'crop', captionStyle: 'karaoke-bold',
        rationale: 'Self-contained regulatory turning point.', status: 'proposed', privacyStatus: 'private'
      }
    ]);

    await db.upsertProductionLocalization({
      productionId: prod1Id,
      languageCode: 'es',
      languageName: 'Spanish',
      status: 'ready_for_review',
      translatedTitle: 'Por qué terminó realmente el Concorde (no fue solo la velocidad)',
      translatedDescription: 'Un análisis verificado del consumo de combustible, las normas supersónicas y los costos detrás del Concorde.',
      translatedTags: ['concorde', 'aviacion', 'ingenieria', 'historia'],
      sceneTranslations: [
        { sceneId: 'demo_scene_1', position: 0, label: 'Hook', duration: 8, sourceText: prod1.script.hook.text, translatedText: 'Al doble de la velocidad del sonido, el Concorde cruzaba el Atlántico en menos de tres horas, pero solo se construyeron veinte aviones.' }
      ],
      captionsSrtPath: media1.captionsPath,
      translationProvider: 'sandbox',
      translationModel: 'demo-preview',
      costEvidence: { reusedVisualsCreditsSaved: true, estimatedAdditionalVideoSpend: 0 },
      preservedChecks: { sourceNotMutated: true, sceneCountMatches: true, syntheticMediaDisclosurePreserved: false, claimsCount: 2 },
      handoffNotes: 'Demo Spanish package — edit, approve, or test publishing flow in your own instance.'
    });

    // Second demo production (approved)
    const prod2Id = 'demo_prod_subway';
    const prod2 = {
      id: prod2Id,
      status: 'scheduled',
      strategy: { topic: 'The Secret Pneumatic Subway Built Under Broadway in 1870', contentType: 'story', keywords: ['nyc', 'subway', 'history'] },
      script: { title: 'The Secret Pneumatic Subway Built Under Broadway in 1870', fullScript: 'In 1870, Alfred Ely Beach secretly dug a velvet-lined pneumatic subway tunnel beneath Broadway in just 58 nights.' },
      thumbnail: { path: thumb2, dimensions: { width: 1280, height: 720 } },
      seo: { title: 'The Secret Pneumatic Subway Built Under Broadway in 1870', description: 'How Alfred Ely Beach built New York’s first subway in 58 nights.', tags: ['nyc', 'engineering', 'history'] },
      assets: { finalVideo: { path: media2.videoPath, simulated: media2.simulated, duration: 18, provider: 'slideshow', model: 'local-ffmpeg' }, audio: { path: media2.audioPath, status: 'ready', simulated: media2.simulated, provider: 'local_tts', model: 'kokoro' }, thumbnail: { path: thumb2 } },
      timeline: { startedAt: new Date(now - 500000).toISOString(), completedAt: new Date(now - 310000).toISOString() },
      priority: 75, estimatedDuration: '5:20', scheduledPublishTime: new Date(now + 2 * 86400000).toISOString()
    };
    await db.saveProductionData(prod2);
    await db.saveProductionSnapshot(prod2);
    await db.saveContentReview(prod2Id, {
      status: 'approved',
      editorData: { title: prod2.seo.title, description: prod2.seo.description, tags: prod2.seo.tags, factChecked: true, rightsConfirmed: true, privacyStatus: 'private' },
      qualityChecks: [], reviewedAt: new Date().toISOString()
    });

    // Seed Content Opportunity Radar outliers (clearly marked sandbox samples)
    const sampleOpps = [
      {
        fingerprint: 'demo_opp_1',
        topic: 'Why Almost Every Bridge Built Before 1920 Used This Hidden Truss Trick',
        angle: '6.8x competitor outlier on Structural Insights (412K views vs 60K channel median) [Demo sample]',
        sourceType: 'competitor_outlier',
        sourceUrl: 'https://www.youtube.com/watch?v=demo_outlier_1',
        sourceTitle: 'The Hidden Truss Trick Behind Century-Old Bridges',
        channelName: 'Structural Insights (Demo)',
        outlierMultiplier: 6.8,
        views: 412000,
        channelMedianViews: 60500,
        velocityViewsPerDay: 29428,
        scores: { demand: 92, channelFit: 88, freshness: 84, competition: 76, expectedOutcome: 88, overall: 88 },
        evidenceConfidence: 'high',
        signals: { outlierMultiplier: 6.8, ageDays: 14, demoSample: true },
        missingSignals: [],
        provenance: [{ title: 'Demo Competitor Outlier', url: 'https://www.youtube.com/watch?v=demo_outlier_1', sourceType: 'video', publisher: 'Structural Insights (Demo)' }],
        status: 'discovered'
      },
      {
        fingerprint: 'demo_opp_2',
        topic: 'How Underwater Data Centers Actually Cool 10,000 GPUs Without Rusting',
        angle: '4.3x competitor outlier on Modern Infrastructure (215K views vs 50K median) [Demo sample]',
        sourceType: 'competitor_outlier',
        sourceUrl: 'https://www.youtube.com/watch?v=demo_outlier_2',
        sourceTitle: 'Inside Underwater Server Pods',
        channelName: 'Modern Infrastructure (Demo)',
        outlierMultiplier: 4.3,
        views: 215000,
        channelMedianViews: 50000,
        velocityViewsPerDay: 15357,
        scores: { demand: 81, channelFit: 79, freshness: 78, competition: 70, expectedOutcome: 78, overall: 78 },
        evidenceConfidence: 'high',
        signals: { outlierMultiplier: 4.3, ageDays: 14, demoSample: true },
        missingSignals: [],
        provenance: [{ title: 'Demo Competitor Outlier', url: 'https://www.youtube.com/watch?v=demo_outlier_2', sourceType: 'video', publisher: 'Modern Infrastructure (Demo)' }],
        status: 'discovered'
      },
      {
        fingerprint: 'demo_opp_3',
        topic: 'Deep-Dive on Forgotten American Monorail Projects',
        angle: 'Requested 7 times by commenters on recent transit documentaries [Demo sample]',
        sourceType: 'audience_request',
        sourceUrl: null,
        sourceTitle: 'Comment Theme: Monorails',
        channelName: 'Your audience (Demo)',
        outlierMultiplier: null,
        views: null,
        channelMedianViews: null,
        velocityViewsPerDay: null,
        scores: { demand: 86, channelFit: 94, freshness: 90, competition: null, expectedOutcome: 89, overall: 89 },
        evidenceConfidence: 'high',
        signals: { audienceRequestCount: 7, demoSample: true },
        missingSignals: ['competition_density'],
        provenance: [{ title: 'Demo Audience Comment Requests', url: null, sourceType: 'other', publisher: 'YouTube Comments' }],
        status: 'discovered'
      }
    ];
    for (const opp of sampleOpps) {
      await db.upsertContentOpportunity(opp);
    }

    await db.createContentIdea({
      topic: 'How the Panama Canal Locks Move Giant Ships Without Any Pumps',
      angle: 'Gravity-fed water engineering explained in 4 visual steps',
      rationale: 'Evergreen high-curiosity engineering topic for the backlog.',
      style: 'explainer'
    });

    this.logger.success('Interactive demo sandbox seeded cleanly.');
    return { productions: [prod1Id, prod2Id], assetsDir };
  }
}

module.exports = { DemoSeedService };
