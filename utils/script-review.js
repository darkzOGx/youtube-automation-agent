'use strict';

function invalid(message) {
  throw Object.assign(new Error(message), { status: 400 });
}

function text(value, limit, label, optional = false) {
  if (typeof value !== 'string' || (!optional && !value.trim()) || value.length > limit) {
    invalid(label + ' must be text of up to ' + limit + ' characters.');
  }
  return value.trim();
}

// A review can change spoken text, never claims, source records, the model,
// another checkpoint or a publishing decision.
function reviewedScript(original, input, writer) {
  const sections = original.mainContent.sections;
  if (!Array.isArray(input.sections) || input.sections.length !== sections.length) {
    invalid('Review every section of this script.');
  }
  const revised = {
    ...original,
    title: text(input.title, 100, 'Title'),
    hook: { ...original.hook, text: text(input.hook, 1000, 'Hook') },
    introduction: { topicIntro: text(input.introduction, 3000, 'Introduction', true) },
    mainContent: {
      ...original.mainContent,
      sections: sections.map((section, i) => ({
        ...section,
        type: 'ai_generated',
        title: text(input.sections[i]?.title, 200, 'Section heading'),
        content: [text(input.sections[i]?.content, 8000, 'Section ' + (i + 1))]
      }))
    },
    conclusion: { recap: [], finalThought: text(input.conclusion, 3000, 'Conclusion', true) },
    callToAction: { type: 'call_to_action', subscribe: text(input.cta, 1000, 'Call to action', true) },
    metadata: { ...original.metadata, mediaApprovedAt: new Date().toISOString() }
  };
  revised.fullScript = writer.formatFullScript(revised);
  return revised;
}

module.exports = { reviewedScript };
