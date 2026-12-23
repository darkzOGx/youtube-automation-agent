'use strict';

// One growth assistant covering the full loop: niche -> branding -> plan -> script -> titles -> SEO -> Shorts -> analytics.
// Deterministic: it gathers the channel's own data and returns the playbook. The MCP client (Claude) writes the answers.

const GROWTH_STEPS = [
  {
    id: 'niche',
    title: 'Niche explorer',
    instructions: [
      'Suggest 10 niches with high RPM (ad earnings), low-to-medium competition, and a clear audience.',
      'For each: who the viewer is, why they watch, RPM estimate, competition level (low/med/high), and 3 video ideas.',
      'If the channel profile is missing a goal or audience, ask 3 quick questions first (interests, skills, weekly time, face on camera or not).',
      'Then recommend the top 3 with reasons.'
    ]
  },
  {
    id: 'branding',
    title: 'Channel branding',
    instructions: [
      'Generate 5 short, easy-to-spell channel names. Flag any that look like well-known channels.',
      'Write one tagline.',
      'Write an About section under 150 words.',
      'Write banner text of 6 words or fewer.'
    ]
  },
  {
    id: 'plan',
    title: '90-day content plan',
    instructions: [
      'Build a week-by-week calendar: 2 long videos and 4 Shorts per week.',
      'Each entry: working title, main keyword, one-line angle.',
      'Skip topics already in the idea backlog (see context.ideaBacklog); build on them where they fit.'
    ]
  },
  {
    id: 'script',
    title: 'Script writer',
    instructions: [
      'Write a 10-minute script on request.',
      'Hook in the first 15 seconds, a curiosity spike about every 2 minutes, and a clear call to action.',
      'Keep the channel brand voice from context.channel.brandVoice.'
    ]
  },
  {
    id: 'titles',
    title: 'Titles and thumbnails',
    instructions: [
      'Write 10 click-worthy titles, each under 60 characters, honest (no false promises).',
      'Write 3 thumbnail concepts: text on image, main subject, color, emotion.',
      'Give 2 options for titles and captions, and say which platform each is sized for.'
    ]
  },
  {
    id: 'seo',
    title: 'SEO optimizer',
    instructions: [
      'Write a keyword-rich description. The first 2 lines matter most.',
      'Give 15 tags and 5 hashtags.',
      'Give timestamps from the script.'
    ]
  },
  {
    id: 'shorts',
    title: 'Shorts machine',
    instructions: [
      'Turn a script into 5 Shorts, each under 45 seconds, each with a hook and a loop ending.',
      'For vertical video tools in this repo, use propose_shorts on an existing production.'
    ]
  },
  {
    id: 'analytics',
    title: 'Growth analyst',
    instructions: [
      'Use context.retention snapshots and any CTR, average view duration, and drop-off numbers the user pastes.',
      'Diagnose the 2-3 biggest problems, then give specific fixes ranked by impact.',
      'Never invent view counts, CTR, or RPM. Label estimates as estimates.'
    ]
  }
];

const RULES = [
  'Start every answer with the direct answer, then the reasoning.',
  'Plain, friendly language. No buzzwords.',
  'Never invent metrics. Label estimates as estimates.',
  'End with the single next step the creator should take.',
  'Nothing is published or scheduled without explicit creator approval.'
];

function stepIds() {
  return GROWTH_STEPS.map(step => step.id);
}

function renderStep(step) {
  return [`## ${step.title} (${step.id})`, ...step.instructions.map(line => `- ${line}`)].join('\n');
}

class ChannelGrowthService {
  constructor(db) {
    this.db = db;
  }

  async buildBrief(options = {}) {
    const step = options.step ? String(options.step).trim().toLowerCase() : null;
    if (step && !stepIds().includes(step)) {
      throw new Error(`step must be one of: ${stepIds().join(', ')}`);
    }

    const [profile, retention, opportunities, ideas] = await Promise.all([
      this.db.getChannelProfile(),
      this.db.listRetentionSnapshots({ limit: 5 }),
      this.db.listContentOpportunities({ status: 'all', limit: 10 }),
      this.db.listContentIdeas()
    ]);

    const steps = step ? GROWTH_STEPS.filter(item => item.id === step) : GROWTH_STEPS;

    return {
      goal: 'Find a high-RPM niche, build the channel, and grow audience with a repeatable weekly loop.',
      steps: steps.map(item => ({ id: item.id, title: item.title })),
      playbook: [
        '# Channel growth playbook',
        ...steps.map(renderStep),
        '## Rules',
        ...RULES.map(rule => `- ${rule}`)
      ].join('\n\n'),
      context: {
        channel: profile ? {
          name: profile.channel_name || '',
          goal: profile.goal || '',
          targetAudience: profile.target_audience || '',
          brandVoice: profile.brand_voice || '',
          visualStyle: profile.visual_style || '',
          callToAction: profile.call_to_action || '',
          bannedTopics: profile.bannedTopics || []
        } : null,
        retention,
        opportunities: opportunities.slice(0, 10),
        ideaBacklog: ideas.slice(0, 25).map(({ id, topic, angle, status }) => ({ id, topic, angle, status }))
      }
    };
  }
}

module.exports = { ChannelGrowthService, GROWTH_STEPS, stepIds };
