const fs = require('fs').promises;
const path = require('path');
const os = require('os');
const { runFFmpeg, checkFFmpeg } = require('./ffmpeg');
const { Logger } = require('./logger');
const { OperatorService } = require('./operator-service');
const { ProvenanceService } = require('./provenance-service');

async function createDemoAssets(dir, name, duration, canEncode) {
  const thumbnail = path.join(dir, `demo_${name}.jpg`);
  await fs.copyFile(path.join(__dirname, '..', 'assets', 'demo', 'artwork', `${name}.jpg`), thumbnail);
  const video = path.join(dir, `demo_${name}.mp4`);
  const captions = path.join(dir, `demo_${name}.srt`);
  await fs.writeFile(captions, '1\n00:00:00,000 --> 00:00:03,000\nSandbox preview · AI-generated artwork\n', 'utf8');

  // Local, silent still previews. No narration provider or external media is used.
  const assets = {
    thumbnail: { path: thumbnail, origin: 'generated', containsSyntheticMedia: true },
    captions: { path: captions },
    audio: {
      intentionalSilence: true, silenceReason: 'Silent sandbox preview with AI-generated artwork.',
      silenceConfirmedAt: new Date().toISOString()
    },
    finalVideo: { simulated: true }
  };
  if (canEncode) {
    try {
      await runFFmpeg([
        '-y', '-loop', '1', '-framerate', '1', '-i', thumbnail, '-t', String(duration),
        '-vf', 'scale=640:360', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast',
        '-tune', 'stillimage', '-movflags', '+faststart', video
      ]);
      assets.finalVideo = { path: video, simulated: false, duration, provider: 'slideshow', model: 'local-ffmpeg' };
    } catch (_error) {
      // Thumbnail-only mode also works on machines without an H.264 encoder.
    }
  }
  return assets;
}

class DemoSeedService {
  constructor(options = {}) {
    this.logger = options.logger || new Logger('DemoSandbox');
  }

  async createIsolatedDemoDir() {
    return fs.mkdtemp(path.join(os.tmpdir(), `yaa-demo-${process.pid}-`));
  }

  async seed(db, assetsDir) {
    this.logger.info('Seeding interactive sandbox demo database...');
    await fs.mkdir(assetsDir, { recursive: true });

    await db.saveChannelProfile({
      channelName: 'Engineering Lab',
      goal: 'Explore the full operator workflow safely in interactive sandbox mode.',
      targetAudience: 'Engineers, builders, and curious documentary viewers',
      brandVoice: 'Clear, vivid documentary storytelling grounded in archives',
      defaultStyle: 'story',
      callToAction: 'Subscribe for weekly deep-dives into engineering history.',
      visualStyle: 'Archival moody engineering photography with crisp amber accents',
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

    const canEncode = await checkFFmpeg();
    const operator = new OperatorService(db);
    const provenance = new ProvenanceService(db);
    const now = Date.now();
    const minutesAgo = minutes => new Date(now - minutes * 60000).toISOString();

    async function seedVideo({ name, title, description, tags, script, duration, age, evidence, scheduled = false }) {
      const assets = await createDemoAssets(assetsDir, name, duration, canEncode);
      const completedAt = minutesAgo(age);
      const video = {
        id: `demo_prod_${name}`,
        status: 'needs_review',
        strategy: { topic: title, contentType: 'story', keywords: tags },
        script: { title, ...script },
        thumbnail: { ...assets.thumbnail, dimensions: { width: 1280, height: 720 } },
        seo: { title, description, tags },
        assets,
        timeline: { startedAt: minutesAgo(age + 4), completedAt },
        priority: 75,
        estimatedDuration: assets.finalVideo.duration ? `0:${duration}` : null,
        scheduledPublishTime: new Date(now + (scheduled ? 2 : 1) * 86400000).toISOString()
      };
      video.provenance = provenance.build({ ...evidence, containsSyntheticMedia: true });
      const quality = await operator.runQualityChecks(video);
      const approved = scheduled && quality.passed;
      if (approved) video.status = 'scheduled';
      if (!quality.passed) video.status = 'needs_attention';
      await db.saveProductionData(video);
      // SQLite's second-resolution creation times would tie during a fast seed.
      await db.executeQuery('UPDATE productions SET created_at = ? WHERE id = ?', [completedAt, video.id]);
      await db.saveProductionSnapshot(video);
      await db.saveContentProvenance(video.id, video.provenance);
      await db.saveContentReview(video.id, {
        status: approved ? 'approved' : video.status,
        editorData: { ...video.seo, factChecked: approved, rightsConfirmed: approved, privacyStatus: 'private' },
        qualityChecks: quality.checks,
        reviewNotes: 'Sandbox sample with AI-generated artwork. YouTube publishing is disabled.',
        reviewedAt: approved ? completedAt : null
      });
      if (approved) {
        await db.saveScheduleEntry({
          productionId: video.id, title, publishTime: video.scheduledPublishTime,
          status: 'scheduled', priority: video.priority, metadata: { privacyStatus: 'private', demoSample: true }
        });
      }
      return video;
    }

    const concorde = await seedVideo({
      name: 'concorde', title: 'Why the Concorde Really Ended (It Was Not Just Speed)',
      description: 'A look at fuel burn, sonic boom regulations and the cost of maintaining Concorde.',
      tags: ['concorde', 'aviation', 'engineering', 'documentary', 'history'],
      duration: 24, age: 8,
      script: {
        hook: { text: 'At twice the speed of sound, Concorde crossed the Atlantic in hours. Why did the fleet stop at twenty aircraft?' },
        mainContent: {
          sections: [
            { title: 'The Mach 2 Fuel Equation', content: 'Running four engines at supersonic speeds came at a hefty price.' },
            { title: 'The Overland Sonic Boom Ban', content: 'Sonic boom restrictions meant fewer profitable routes over land.' },
            { title: 'The Final Economics', content: 'A small fleet had to absorb the rising cost of maintenance.' }
          ]
        },
        conclusion: { finalThought: 'Engineering brilliance still has to survive unit economics.' },
        fullScript: 'At twice the speed of sound, Concorde crossed the Atlantic in hours. Why did the fleet stop at twenty aircraft? Running four engines at supersonic speeds came at a hefty price. Sonic boom restrictions meant fewer profitable routes over land. A small fleet had to absorb the rising cost of maintenance.'
      },
      evidence: {
        sources: [
          {
            id: 'src_nasa_boom', title: 'NASA Supersonic Flight & Sonic Boom Archive',
            url: 'https://www.nasa.gov/aeronautics/', sourceType: 'official', publisher: 'NASA',
            status: 'verified', notes: 'Sample verification for the sandbox.'
          },
          {
            id: 'src_museum_concorde', title: 'Smithsonian Air & Space Concorde Fact Sheet',
            url: 'https://airandspace.si.edu/', sourceType: 'official', publisher: 'Smithsonian',
            status: 'verified', notes: 'Sample verification for the sandbox.'
          }
        ],
        claims: [
          { id: 'claim_1', text: 'Only 20 Concorde aircraft were ever built.', sourceIds: ['src_museum_concorde'], status: 'supported' },
          { id: 'claim_2', text: 'Overland sonic boom bans restricted supersonic routes to ocean corridors.', sourceIds: ['src_nasa_boom'], status: 'supported' }
        ]
      }
    });

    const opening = [{ title: 'Hook', content: concorde.script.hook.text }, ...concorde.script.mainContent.sections.slice(0, 2)];
    await db.replaceProductionScenes(concorde.id, opening.map(({ title, content }, index) => ({
      id: `demo_scene_${index + 1}`, label: title, scriptText: content, duration: 8,
      prompt: 'Concorde flying over sunlit clouds at dusk',
      assetType: 'image', assetOrigin: 'generated', assetPath: concorde.assets.thumbnail.path,
      containsSyntheticMedia: true, narrationStatus: 'intentional_silence',
      provider: 'slideshow', model: 'local-ffmpeg', status: 'ready', rightsConfirmed: true,
      actualCost: { provider: 'slideshow', amount: 0, currency: 'USD', invoiceRequired: false }
    })));

    await db.replaceShortClips(concorde.id, [
      {
        title: 'Why Only 20 Concordes Were Ever Built',
        description: 'The Mach 2 fuel problem in 16 seconds. #Shorts',
        tags: ['concorde', 'aviation', 'Shorts'],
        sourceSceneIds: ['demo_scene_1', 'demo_scene_2'],
        startSeconds: 0, duration: 16, layout: 'blur', captionStyle: 'kinetic-pop',
        rationale: 'Opening hook + fuel math punchline.', status: 'proposed', privacyStatus: 'private'
      },
      {
        title: 'The Law That Killed Supersonic Flights Over Land',
        description: 'How sonic boom restrictions limited supersonic routes. #Shorts',
        tags: ['supersonic', 'engineering', 'Shorts'],
        sourceSceneIds: ['demo_scene_3'],
        startSeconds: 16, duration: 8, layout: 'crop', captionStyle: 'karaoke-bold',
        rationale: 'Self-contained regulatory turning point.', status: 'proposed', privacyStatus: 'private'
      }
    ]);

    const translatedLines = [
      'Al doble de la velocidad del sonido, el Concorde cruzaba el Atlántico en horas. ¿Por qué solo se construyeron veinte aviones?',
      'Mantener cuatro motores a velocidades supersónicas resultaba muy costoso.',
      'Las restricciones sobre el estampido sónico reducían el número de rutas terrestres rentables.'
    ];
    const spanishCaptions = path.join(assetsDir, 'demo_concorde_es.srt');
    await fs.writeFile(spanishCaptions, '1\n00:00:00,000 --> 00:00:03,000\nVista previa de prueba · Imagen generada por IA\n', 'utf8');
    await db.upsertProductionLocalization({
      productionId: concorde.id,
      languageCode: 'es',
      languageName: 'Spanish',
      status: 'ready_for_review',
      translatedTitle: 'Por qué terminó realmente el Concorde (no fue solo la velocidad)',
      translatedDescription: 'El consumo de combustible, las normas sobre el estampido sónico y los costos de mantenimiento del Concorde.',
      translatedTags: ['concorde', 'aviacion', 'ingenieria', 'historia'],
      sceneTranslations: opening.map(({ title, content }, position) => ({
        sceneId: `demo_scene_${position + 1}`, position, label: title, duration: 8, narrationStatus: 'intentional_silence',
        sourceText: content, translatedText: translatedLines[position]
      })),
      captionsSrtPath: spanishCaptions,
      translationProvider: 'sandbox',
      translationModel: 'demo-preview',
      costEvidence: { reusedVisualsCreditsSaved: true, estimatedAdditionalVideoSpend: 0 },
      preservedChecks: { sourceNotMutated: true, sceneCountMatches: true, syntheticMediaDisclosurePreserved: true, intentionalSilencePreserved: true, claimsCount: 2 },
      handoffNotes: 'Demo Spanish package — edit, approve, or test publishing flow in your own instance.'
    });

    const ocean = await seedVideo({
      name: 'ocean', title: 'How Underwater Data Centers Keep Servers Cool',
      description: 'Inside a sealed server pod, from the heat exchanger to the cable that connects it to land.',
      tags: ['data centers', 'ocean', 'engineering'], duration: 16, age: 36,
      script: {
        fullScript: 'A data center on the seafloor trades one engineering problem for another. How do you move the heat out while keeping seawater away from the electronics? Follow the cable from shore and explore the cooling system inside the sealed pod.'
      }
    });
    const bridge = await seedVideo({
      name: 'bridge', title: 'How the Golden Gate Bridge Stands Up to Earthquakes',
      description: 'How engineers allow a suspension bridge to move while protecting its structure.',
      tags: ['Golden Gate Bridge', 'seismic design', 'engineering'], duration: 20, age: 65,
      script: {
        fullScript: 'Look up from the deck to the tops of the two towers. What happens when the ground on one side of the strait starts moving? Seismic retrofits let the bridge absorb energy. Follow the load from the deck to the foundations.'
      },
      evidence: { claims: [
        { text: 'Seismic retrofits let the bridge absorb energy.', status: 'pending' },
        { text: 'The bridge has two towers.', status: 'pending' }
      ] }
    });
    const subway = await seedVideo({
      name: 'subway', title: 'The Secret Pneumatic Subway Built Under Broadway in 1870',
      description: 'How Alfred Ely Beach built a pneumatic railway beneath the streets of New York.',
      tags: ['nyc', 'engineering', 'history'], duration: 18, age: 120, scheduled: true,
      script: {
        fullScript: 'In 1870, Alfred Ely Beach built a pneumatic subway beneath Broadway. Imagine stepping into a carriage that travels down a tunnel on a cushion of air. Follow the tracks back to the machinery that made this underground demonstration possible.'
      }
    });

    // Insert terminal history directly so no demo job ever enters a work queue.
    for (const video of [concorde, ocean]) {
      const { startedAt, completedAt } = video.timeline;
      await db.executeQuery(
        `INSERT INTO generation_jobs (id, source, status, stage, progress, production_id, title, created_at, updated_at, completed_at)
         VALUES (?, 'demo', 'completed', ?, 100, ?, ?, ?, ?, ?)`,
        [`job_${video.id}`, video.status, video.id, video.seo.title, startedAt, completedAt, completedAt]
      );
    }
    for (const [video, level, title] of [
      [concorde, 'success', 'Spanish draft ready'],
      [bridge, 'warning', 'Evidence review needed'],
      [subway, 'info', subway.status === 'scheduled' ? 'Added to the calendar' : 'Preview unavailable']
    ]) {
      const id = await db.createNotification({
        level, title, message: video.seo.title, data: { demoSample: true, productionId: video.id }
      });
      await db.executeQuery('UPDATE notifications SET created_at = ? WHERE id = ?', [video.timeline.completedAt, id]);
    }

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
    return { productions: [concorde.id, ocean.id, bridge.id, subway.id], assetsDir };
  }
}

module.exports = { DemoSeedService };
