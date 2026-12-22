const ui = {
  state: null,
  workspaceId: sessionStorage.getItem('yaa_workspace_id') || null,
  currentView: 'overview',
  calendarDay: null,
  refreshing: false,
  toastTimer: null,
  retentionSnapshotId: null,
  engagementVideoId: null,
  engagementDetail: null,
  ingestedContext: null,
  feedTheme: 'dark',
  feedLayout: 'desktop',
  activeExportTab: 'tiktok',
  lastReceipt: null,
  lastExportPack: null,
  sse: null,
  sseConnected: false,
  sseDebounceTimer: null
};

const $ = selector => document.querySelector(selector);
const $$ = selector => Array.from(document.querySelectorAll(selector));

function escapeHTML(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function apiKey() {
  return localStorage.getItem('yaa_api_key') || '';
}

function requestApiKey() {
  const key = prompt('Enter the API_KEY value from your .env. It stays in this browser only.', apiKey());
  if (key !== null) localStorage.setItem('yaa_api_key', key.trim());
  return key;
}

async function api(url, options = {}, retry = true) {
  const key = apiKey();
  const isGlobalPortfolioRoute = String(url).startsWith('/api/workspaces');
  const response = await fetch(url, {
    ...options,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'x-api-key': key } : {}),
      ...(!isGlobalPortfolioRoute && ui.workspaceId ? { 'x-workspace-id': ui.workspaceId } : {}),
      ...(options.headers || {})
    }
  });
  if (response.status === 401 && retry && requestApiKey() !== null) return api(url, options, false);
  if (response.ok && options.saveTo) {
    await response.body.pipeTo(await options.saveTo.createWritable());
    return;
  }
  if (response.ok && options.download) return response.blob();
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || response.statusText || 'Request failed');
    error.data = data;
    throw error;
  }
  return data;
}

function showToast(message, type = 'success') {
  const toast = $('#toast');
  ($('dialog[open]') || document.body).append(toast);
  toast.textContent = message;
  toast.className = `toast ${type}`;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => toast.classList.add('hidden'), 4200);
}

document.addEventListener('close', event => {
  const toast = $('#toast');
  if (event.target.contains(toast)) document.body.append(toast);
}, true);

function empty(message) {
  return `<div class="empty">${escapeHTML(message)}</div>`;
}

function channelTimeZone() {
  const timeZone = ui.state?.profile?.timezone;
  if (!timeZone) return undefined;
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone }).resolvedOptions().timeZone;
  } catch {
    // A legacy profile with an unknown time zone must not prevent opening Setup.
    return undefined;
  }
}

function formatDate(value, includeTime = true) {
  if (!value) return 'Not scheduled';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return 'Not scheduled';
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric',
    timeZone: channelTimeZone(),
    ...(includeTime ? { hour: 'numeric', minute: '2-digit' } : {})
  }).format(date);
}

function timeAgo(value) {
  if (!value) return '';
  if (!Number.isFinite(Date.parse(value))) return '';
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

function label(value) {
  return String(value || 'unknown').replaceAll('_', ' ');
}

function statusChip(value) {
  const safe = String(value || 'unknown').toLowerCase();
  return `<span class="status ${escapeHTML(safe)}">${escapeHTML(label(safe).replace(/^./, c => c.toUpperCase()))}</span>`;
}

async function refreshDashboard(silent = false) {
  if (ui.refreshing) return;
  ui.refreshing = true;
  if (!silent) $('#loading').classList.add('active');
  try {
    ui.state = await api('/api/dashboard');
    if (ui.state?.workspaceId) {
      ui.workspaceId = ui.state.workspaceId;
      sessionStorage.setItem('yaa_workspace_id', ui.workspaceId);
    }
    renderDashboard();
  } catch (error) {
    if (error.data?.code === 'WORKSPACE_NOT_FOUND' && ui.workspaceId) {
      sessionStorage.removeItem('yaa_workspace_id');
      ui.workspaceId = null;
      ui.refreshing = false;
      return refreshDashboard(silent);
    }
    $('#system-label').textContent = 'Dashboard unavailable';
    $('#system-dot').classList.remove('online');
    if (!silent) showToast(error.message, 'error');
  } finally {
    ui.refreshing = false;
    $('#loading').classList.remove('active');
  }
}

function needsReview(item) {
  return ['needs_review', 'needs_attention'].includes(item.review_status);
}

function renderDashboard() {
  const state = ui.state;
  const reviews = state.pipeline.filter(needsReview);
  const scheduled = state.schedule.filter(item => item.status === 'scheduled');
  const actionableJobs = state.jobs.filter(job => ['queued', 'running', 'failed', 'interrupted', 'awaiting_script'].includes(job.status));

  const { demoMode, localOnlyMode, setupRequired, automationPaused, initialized, agents, version } = state.system;
  const channel = state.profile?.channel_name || state.portfolio?.channels?.find(ch => ch.id === state.workspaceId)?.name || 'Your channel';
  const avatar = $('#channel-avatar');
  const sample = demoMode && state.workspaceId === 'default';
  avatar.classList.toggle('demo-art', sample);
  avatar.textContent = sample ? '' : channel.split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  $('#brand-name').textContent = channel;
  $('#workspace-id').textContent = state.workspaceId === 'default' ? 'Default workspace' : state.workspaceId;
  $('.channel-picker').title = `${channel} · ${state.workspaceId}`;
  const firstVisit = !state.pipeline.length && !state.jobs.length && !state.schedule.length &&
    !state.stats.published && !state.ideas.length && !state.opportunities?.length;
  $('#overview-view').classList.toggle('first-visit', firstVisit);
  $('.welcome').hidden = !firstVisit;
  $('#welcome-setup').hidden = !setupRequired;
  $('#welcome-create').hidden = setupRequired;
  $('.activity-panel').hidden = !state.notifications.length && !state.events.length;
  $('#setup-banner').classList.toggle('hidden', !setupRequired);
  $('.console-version').textContent = version ? `v${version}` : '';
  $('#system-label').textContent = demoMode ? 'Demo mode'
    : setupRequired ? 'Storyboard mode'
      : localOnlyMode ? 'Local studio'
        : automationPaused ? 'Automation paused' : `${agents.length} agents online`;
  $('#system-note').textContent = demoMode ? 'Sample data · Publishing off'
    : setupRequired ? 'AI production off'
      : localOnlyMode ? 'YouTube disconnected'
        : state.settings?.approval_required === 'false' ? 'Manual approval off' : 'Manual approval required';
  $('#system-dot').classList.toggle('online', demoMode || (initialized && !automationPaused && !setupRequired));
  $('#automation-toggle').textContent = automationPaused ? 'Resume automation' : 'Pause automation';
  $('#automation-toggle').disabled = setupRequired || demoMode;
  $('#generate-button').disabled = false;
  $('#generate-button').title = setupRequired ? 'Create a local storyboard' : demoMode ? 'Preview video creation' : 'Create video';
  $('#generate-form [type="submit"]').disabled = demoMode || setupRequired;
  $('#ingest-url-button').disabled = demoMode || setupRequired;
  $('#generation-note').textContent = (demoMode || setupRequired)
    ? 'Use Local storyboard to render without keys. For AI production, run npm run walkthrough and npm start.'
    : 'Follow progress in Overview. You can cancel between stages.';
  renderViewContext();
  $('#review-badge').textContent = reviews.length;
  $('#review-badge').classList.toggle('hidden', reviews.length === 0);

  const pendingOpps = (state.opportunities || []).filter(item => item.status === 'discovered');
  const radarBadge = $('#radar-badge');
  if (radarBadge) {
    radarBadge.textContent = pendingOpps.length;
    radarBadge.classList.toggle('hidden', pendingOpps.length === 0);
  }

  $('#stat-review').textContent = reviews.length;
  $('#stat-scheduled').textContent = scheduled.length;
  $('#stat-published').textContent = state.stats.published || 0;
  $('#stat-opportunities').textContent = pendingOpps.length;
  const issues = reviews.filter(item => item.review_status === 'needs_attention').length;
  $('#stat-review-note').textContent = issues ? `${issues} flagged` : 'Recent videos';
  $('#job-count').textContent = actionableJobs.length ? `${actionableJobs.length} open` : state.jobs.length ? 'Recent' : '';

  renderReviews(reviews);
  renderWorkspaceSwitcher(state.portfolio, state.workspaceId || 'default');
  renderPortfolio(state.portfolio, state.workspaceId || 'default', state.system);
  renderJobs(actionableJobs.length ? actionableJobs : state.jobs.slice(0, 5));
  renderSchedule(scheduled.slice(0, 5), '#next-schedule');
  renderNotifications(state.notifications, state.events);
  renderPipeline(state.pipeline);
  renderRadar(state.opportunities || []);
  renderRecipePicker(state.recipes || []);
  renderCalendar(state.schedule);
  renderIdeas(state.ideas);
  renderAnalytics(state.analytics, state.learning);
  renderGrowthExperiments(state.experiments || {});
  renderEngagement(ui.state.engagement || {});
  renderActivation(state.activation);
  renderReadiness(state.readiness);
  renderOperator(state.channelStrategy, state.operatorRuns || [], { ...state.system, readiness: state.readiness });
  populateSettings(state.profile || {}, state.settings, state.system.videoProviders || [], state.system);
}

function renderReadiness(readiness = {}) {
  const status = readiness.status || 'unverified';
  const statusNode = $('#readiness-status');
  statusNode.className = `status ${escapeHTML(status)}`;
  statusNode.textContent = readiness.stale && status !== 'unverified' ? `${label(status)} · stale` : label(status);

  const titles = {
    passed: 'The production path is verified.',
    warning: 'Core checks passed with warnings.',
    failed: 'Automation is blocked until this is fixed.',
    unverified: 'Prove the pipeline, without uploading.'
  };
  $('#readiness-title').textContent = titles[status] || titles.unverified;
  const counts = readiness.summary || {};
  $('#readiness-summary').textContent = status === 'unverified'
    ? 'The check makes small live text and narration requests, verifies channel access, builds a local audio/video MP4, and validates queued metadata. It never creates or uploads a YouTube video.'
    : `${counts.passed || 0} passed, ${counts.warnings || 0} warning${counts.warnings === 1 ? '' : 's'}, and ${counts.failed || 0} failed.`;
  $('#readiness-meta').textContent = readiness.completed_at
    ? `Last run ${formatDate(readiness.completed_at)}${readiness.stale ? ' · older than 24 hours' : ''}`
    : 'No readiness run recorded.';

  const checks = Array.isArray(readiness.checks) ? readiness.checks : [];
  $('#readiness-checks').innerHTML = checks.length ? checks.map(check => `
    <article class="readiness-check ${escapeHTML(check.status)}">
      <div class="readiness-check-heading"><span class="readiness-icon" aria-hidden="true">${check.status === 'passed' ? '✓' : check.status === 'failed' ? '×' : '!'}</span><div><strong>${escapeHTML(check.label)}</strong><div class="meta-line">${escapeHTML(label(check.status))}${check.blocking ? ' · blocking' : ' · optional'} · ${(check.durationMs || 0) / 1000}s</div></div></div>
      <p>${escapeHTML(check.message)}</p>
      ${check.remediation ? `<small><strong>Next:</strong> ${escapeHTML(check.remediation)}</small>` : ''}
    </article>`).join('') : empty('Run the verified check to inspect every production dependency.');
}

function icon(id, modifier = '') {
  return `<svg class="icon ${modifier}" aria-hidden="true"><use href="#i-${id}"/></svg>`;
}

function contentAsset(id, path) {
  return `/api/content/${encodeURIComponent(id)}/${path}?workspace=${encodeURIComponent(ui.workspaceId || 'default')}`;
}

function thumbnail(item, showStatus = false) {
  const image = item.hasThumbnail && !item.assets?.thumbnail?.simulated;
  const seconds = Math.round(Number(item.assets?.finalVideo?.duration));
  const duration = item.hasVideo && seconds > 0 && Number.isFinite(seconds)
    ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}` : '';
  return `<span class="media-tile">
    ${icon('film')}
    ${image ? `<img src="${contentAsset(item.id, 'asset/thumbnail')}" loading="lazy" alt="">` : ''}
    ${showStatus ? statusChip(item.review_status) : ''}
    ${showStatus && duration ? `<span class="duration">${duration}</span>` : ''}
  </span>`;
}

// The local thumbnail may have been moved since production.
document.addEventListener('error', event => {
  if (event.target.matches?.('.media-tile img')) event.target.remove();
}, true);

function checkSummary(checks) {
  if (!checks?.length) return '<span class="checks">No checks yet</span>';
  const passed = checks.filter(check => check.passed).length;
  const issue = passed !== checks.length;
  return `<span class="checks${issue ? ' issue' : ''}">${icon(issue ? 'alert' : 'check')}${passed}/${checks.length} checks</span>`;
}

function renderReviews(reviews) {
  const container = $('#review-list');
  if (!reviews.length) {
    const setup = ui.state.system.setupRequired;
    const first = !ui.state.pipeline.length && !ui.state.jobs.length;
    const hint = setup ? 'Choose your channel’s audience, voice and visual style while you set up a provider.'
      : first ? 'Save an idea or enter a topic to start production. Your first draft will appear here for review.'
        : 'No recent videos are awaiting review. Choose the next topic from your ideas or explore the radar.';
    container.innerHTML = `<div class="queue-clear">
      <img src="/queue.svg" alt="">
      <div>
        <h3>${first ? 'Start your first video' : 'Review queue clear'}</h3>
        <p>${hint}</p>
        <button class="button secondary small" data-go="${setup ? 'settings' : first ? 'calendar' : 'radar'}">${setup ? 'Channel setup' : first ? 'Calendar & ideas' : 'Outlier radar'} ${icon('arrow')}</button>
      </div>
    </div>`;
    return;
  }
  container.innerHTML = reviews.slice(0, 3).map(item => `
    <button class="review-card" data-open-content="${escapeHTML(item.id)}" title="${escapeHTML(item.title)}">
      ${thumbnail(item, true)}
      <span class="review-meta">
        <strong>${escapeHTML(item.title)}</strong>
        <span class="review-bottom">${checkSummary(item.qualityChecks)}
          <span class="button secondary small">${nextAction(item)} ${icon('arrow')}</span>
        </span>
      </span>
    </button>`).join('');
}

function renderJobs(jobs) {
  const container = $('#job-list');
  if (!jobs.length) {
    container.innerHTML = empty('No generation runs yet.');
    return;
  }
  const stages = ['strategy', 'script', 'thumbnail', 'seo', 'production', 'quality_review'];
  container.innerHTML = jobs.filter((job, i) => i < 6 || job.status === 'awaiting_script').map(job => {
    const checkpoints = Array.isArray(job.checkpoints) ? job.checkpoints : [];
    const completed = new Set(checkpoints.filter(item => item.status === 'completed').map(item => item.stage));
    const mediaTasks = Array.isArray(job.mediaTasks) ? job.mediaTasks : [];
    const mediaCompleted = mediaTasks.filter(item => item.status === 'succeeded').length;
    const mediaProviders = [...new Set(mediaTasks.map(item => label(item.provider)))].join(', ');
    const resumeFrom = stages.find(stage => !completed.has(stage)) || 'quality_review';
    const recoverable = ['failed', 'interrupted'].includes(job.status);
    return `
    <article class="job-card">
      ${job.status === 'completed' ? icon('check', 'done') : recoverable ? icon('alert', 'issue') : icon('activity')}
      <div class="job-meta">
        <strong>${escapeHTML(job.title || job.topic || 'Agent-selected topic')}</strong>
        <div class="meta-line">${statusChip(job.status)} · ${escapeHTML(label(job.stage))}</div>
        ${checkpoints.length ? `<div class="checkpoint-line">${completed.size}/${stages.length} stages saved${job.details?.reusedStages?.length ? ` · ${job.details.reusedStages.length} reused` : ''}</div>` : ''}
        ${mediaTasks.length ? `<div class="checkpoint-line">Video: ${mediaCompleted}/${mediaTasks.length} clips ready · ${escapeHTML(mediaProviders)}</div>` : ''}
        ${['queued', 'running'].includes(job.status) ? `<div class="progress"><i style="width:${Math.max(0, Math.min(100, job.progress || 0))}%"></i></div>` : ''}
      </div>
      <time>${timeAgo(job.updated_at)}</time>
      ${['queued', 'running'].includes(job.status) ? `<button class="text-button" data-cancel-job="${escapeHTML(job.id)}">Cancel</button>` : ''}
      ${job.status === 'awaiting_script' ? '<div class="job-recovery"><button class="button secondary small" data-review-script="' + escapeHTML(job.id) + '">Review script</button><button class="text-button" data-cancel-job="' + escapeHTML(job.id) + '">Cancel</button></div>' : ''}
      ${recoverable ? `<div class="job-recovery"><select data-resume-stage-for="${escapeHTML(job.id)}" aria-label="Stage to resume from">${stages.map(stage => `<option value="${stage}" ${stage === resumeFrom ? 'selected' : ''}>${escapeHTML(label(stage))}</option>`).join('')}</select><button class="button secondary small" data-resume-job="${escapeHTML(job.id)}">Resume</button></div>` : ''}
    </article>`;
  }).join('');
}

function renderSchedule(schedule, selector) {
  const container = $(selector);
  if (!schedule.length) {
    container.innerHTML = empty('No approved videos are scheduled.');
    return;
  }
  const timeZone = channelTimeZone();
  container.innerHTML = schedule.map(item => {
    const date = new Date(item.publish_time);
    const video = ui.state.pipeline.find(entry => entry.id === item.production_id);
    return `<div class="timeline-item">
      <div class="date-chip"><small>${date.toLocaleDateString(undefined, { month: 'short', timeZone })}</small><strong>${date.toLocaleDateString(undefined, { day: 'numeric', timeZone })}</strong></div>
      ${video?.hasThumbnail ? thumbnail(video) : ''}
      <div class="timeline-meta"><strong>${escapeHTML(item.title)}</strong><div class="meta-line">${date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone })} · ${statusChip(item.status)}</div></div>
      <button class="text-button" aria-label="View ${escapeHTML(item.title)}" data-open-content="${escapeHTML(item.production_id)}">${icon('arrow')}</button>
    </div>`;
  }).join('');
}

function renderNotifications(notifications, events) {
  const items = notifications.length
    ? notifications
    : events.map(event => ({ level: event.status === 'error' ? 'error' : 'info', title: label(event.event_type), message: event.data?.error || label(event.status), created_at: event.created_at }));
  const container = $('#notification-list');
  if (!items.length) {
    container.innerHTML = empty('No activity has been recorded yet.');
    return;
  }
  container.innerHTML = items.slice(0, 7).map(item => `
    <div class="activity ${escapeHTML(item.level || 'info')}">${icon(item.level === 'success' ? 'check' : 'alert')}<p><strong>${escapeHTML(item.title)}</strong><span class="meta-line">${escapeHTML(item.message)}</span></p><small>${timeAgo(item.created_at)}</small></div>`).join('');
}

function currentPipelineFilter() {
  return $('#pipeline-filter').value || 'all';
}

function renderPipeline(items) {
  const filter = currentPipelineFilter();
  const query = $('#pipeline-search').value.trim().toLowerCase();
  const filtered = items.filter(item => {
    const state = item.schedule_status || item.review_status || item.status;
    const matches = filter === 'all' || (filter === 'review' ? needsReview(item) : state === filter);
    return matches && `${item.title} ${item.topic}`.toLowerCase().includes(query);
  });
  const container = $('#pipeline-list');
  $('#pipeline-count').textContent = `Showing ${filtered.length} of ${items.length} recent videos`;
  if (!filtered.length) {
    container.innerHTML = empty(items.length ? 'No videos match these filters.' : 'Your first production will appear here.');
    return;
  }
  container.innerHTML = filtered.map(item => {
    const state = item.schedule_status || item.review_status || item.status;
    return `<button class="pipeline-item" data-open-content="${escapeHTML(item.id)}">
      <span class="pipeline-title">
        ${thumbnail(item)}
        <span><strong>${escapeHTML(item.title)}</strong><small>${item.topic && item.topic !== item.title ? escapeHTML(item.topic) + ' · ' : ''}${formatDate(item.created_at)}</small></span>
      </span>
      ${statusChip(state)}
      ${checkSummary(item.qualityChecks)}
      <span class="button secondary small">${escapeHTML(nextAction(item))} ${icon('arrow')}</span>
    </button>`;
  }).join('');
}

function qualityScore(checks) {
  if (!Array.isArray(checks) || !checks.length) return 0;
  return Math.round((checks.filter(check => check.passed).length / checks.length) * 100);
}

function nextAction(item) {
  if (item.schedule_status === 'published') return 'View';
  if (item.review_status === 'needs_attention') return 'Fix issues';
  if (item.review_status === 'needs_review') return 'Review';
  if (item.schedule_status === 'scheduled') return 'View';
  return 'Inspect';
}

function renderCalendar(schedule) {
  // Use calendar dates in the channel's zone. Advancing real timestamps by
  // 24 hours would skip or repeat a day at a daylight saving time boundary.
  const timeZone = channelTimeZone();
  const dates = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric' });
  const dayOf = value => {
    const [month, day, year] = dates.format(value).split('/').map(Number);
    return Date.UTC(year, month - 1, day);
  };
  const dayMs = 86400000;
  const today = dayOf(new Date());
  const entries = new Map();
  for (const item of schedule) {
    const date = new Date(item.publish_time);
    if (!Number.isFinite(date.getTime())) continue;
    const key = dayOf(date);
    if (!entries.has(key)) entries.set(key, []);
    entries.get(key).push(item);
  }
  if (!entries.has(ui.calendarDay)) ui.calendarDay = null;
  const display = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const dayName = new Intl.DateTimeFormat(undefined, { weekday: 'short', timeZone: 'UTC' });
  $('#calendar-period').textContent = `${display.format(today)} – ${display.format(today + 30 * dayMs)}`;
  $('#calendar-zone').textContent = dates.resolvedOptions().timeZone;
  const start = today - new Date(today).getUTCDay() * dayMs;
  const headers = Array.from({ length: 7 }, (_, i) => `<span>${dayName.format(start + i * dayMs)}</span>`);
  const days = Array.from({ length: 31 }, (_, i) => {
    const value = today + i * dayMs;
    const count = entries.get(value)?.length || 0;
    const day = new Date(value).getUTCDate();
    const caption = `${display.format(value)} · ${count} ${count === 1 ? 'release' : 'releases'}`;
    return `<button data-day="${value}" aria-pressed="${ui.calendarDay === value}" ${i === 0 ? 'aria-current="date"' : ''}
      ${i === 0 ? `style="grid-column-start:${new Date(value).getUTCDay() + 1}"` : ''} ${count ? '' : 'disabled'}
      title="${caption}" aria-label="${caption}">${day === 1 ? display.format(value) : day}${count ? '<i></i>' : ''}</button>`;
  });
  const grid = $('#calendar-days');
  const active = grid.contains(document.activeElement) && document.activeElement.dataset.day;
  grid.innerHTML = [...headers, ...days].join('');
  if (active) grid.querySelector(`[data-day="${active}"]`)?.focus({ preventScroll: true });
  $('#calendar-title').textContent = ui.calendarDay ? `Releases on ${display.format(ui.calendarDay)}` : 'Upcoming releases';
  $('#calendar-all').hidden = ui.calendarDay === null;
  renderSchedule(entries.get(ui.calendarDay) || schedule, '#calendar-list');
}

function renderIdeas(ideas) {
  const container = $('#idea-list');
  if (!ideas.length) {
    container.innerHTML = empty('Add promising topics here before spending generation credits.');
    return;
  }
  container.innerHTML = ideas.map(idea => `
    <article class="idea-card">
      <div class="idea-meta"><strong>${escapeHTML(idea.topic)}</strong><div class="meta-line">${escapeHTML(idea.angle || idea.rationale || 'No angle added')} · ${statusChip(idea.status)}</div></div>
      ${idea.status === 'backlog' ? `<button class="button secondary small" data-generate-idea="${escapeHTML(idea.id)}" ${ui.state.system.demoMode || ui.state.system.setupRequired ? 'disabled' : ''}>Generate</button>` : ''}
    </article>`).join('');
}

function renderAnalytics(analytics, learning = {}) {
  $('#analytics-total').textContent = analytics.totalVideos || 0;
  $('#analytics-score').textContent = analytics.totalVideos && analytics.averagePerformanceScore != null ? `${analytics.averagePerformanceScore}/100` : '—';
  const insights = Array.isArray(analytics.insights) ? analytics.insights : [];
  const approved = (learning.recommendations || []).find(item => item.status === 'approved');
  const pending = (learning.recommendations || []).find(item => item.status === 'pending');
  $('#analytics-action').textContent = approved?.title || pending?.title || insights[0] || (analytics.totalVideos
    ? 'Keep collecting results; recommendations get stronger with more published videos.'
    : 'Publish and analyze the first video to unlock performance recommendations.');
  const performers = Array.isArray(analytics.topPerformers) ? analytics.topPerformers : [];
  $('#top-performers').innerHTML = performers.length ? performers.map(item => `
    <article class="performer-card"><strong>${escapeHTML(item.videoDetails?.title || item.title || 'Untitled video')}</strong><div class="meta-line">Performance ${escapeHTML(item.performance?.score ?? item.performance_score ?? '—')} / 100</div></article>`).join('') : empty('No analyzed videos yet.');
  renderOutcome(learning.outcome || {});
  renderLearning(learning);
  renderRetention(learning.retention || {});
}

async function loadChannelSnapshot(refresh = false) {
  const button = $('#channel-snapshot-refresh');
  button.disabled = true;
  try {
    const data = await api(`/api/analytics/channel${refresh ? '?refresh=1' : ''}`);
    renderChannelSnapshot(data.result || {});
  } catch (error) {
    renderChannelSnapshot({ available: false, reason: error.message });
  } finally {
    button.disabled = false;
  }
}

function renderChannelSnapshot(snapshot) {
  const container = $('#channel-snapshot');
  const note = $('#channel-snapshot-note');
  if (!snapshot.available) {
    $('#channel-snapshot-title').textContent = 'Channel snapshot';
    container.innerHTML = empty(snapshot.reason || 'Channel statistics are unavailable.');
    note.textContent = 'Whole-channel totals from YouTube, including videos published outside YouTube Automation Agent.';
    return;
  }
  // null means YouTube did not provide the value; it is shown as unavailable, never as 0.
  const count = value => (value === null || value === undefined ? 'Unavailable' : Number(value).toLocaleString());
  const tile = (name, value, hint = '') => `<div><span>${escapeHTML(name)}</span><strong>${escapeHTML(value)}</strong>${hint ? `<small>${escapeHTML(hint)}</small>` : ''}</div>`;
  const { channel, recent = {} } = snapshot;
  $('#channel-snapshot-title').textContent = channel.title || 'Channel snapshot';
  let html = '<p class="channel-snapshot-section">Lifetime</p>'
    + tile('Subscribers', channel.subscribersHidden ? 'Hidden' : count(channel.subscribers), channel.subscribersHidden ? 'hidden on this channel' : '')
    + tile('Views', count(channel.views))
    + tile('Videos', count(channel.videos))
    + tile('Updated', timeAgo(snapshot.fetchedAt) || 'just now');
  html += `<p class="channel-snapshot-section">Last 28 days${recent.startDate ? ` · ${escapeHTML(recent.startDate)} to ${escapeHTML(recent.endDate)}` : ''}</p>`;
  if (recent.available) {
    const net = Number(recent.netSubscribers);
    html += tile('Views', count(recent.views))
      + tile('Watch hours', count(recent.watchHours))
      + tile('Subscribers gained', count(recent.subscribersGained), `${count(recent.subscribersLost)} lost`)
      + tile('Net subscribers', `${net > 0 ? '+' : ''}${count(net)}`);
  } else {
    html += `<div class="empty">${escapeHTML(recent.reason || '28-day analytics are unavailable.')}${recent.activationUrl ? ` <a href="${escapeHTML(recent.activationUrl)}" target="_blank" rel="noopener noreferrer">Enable YouTube Analytics API</a>` : ''}</div>`;
  }
  container.innerHTML = html;
  note.textContent = 'Whole-channel totals from YouTube, including videos published outside YouTube Automation Agent. Analytics data lags about two days.';
}

function formatOutcomeValue(value, kind = 'number', currency = 'USD') {
  if (value === null || value === undefined) return 'Unavailable';
  const number = Number(value);
  if (!Number.isFinite(number)) return 'Unavailable';
  if (kind === 'currency') {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: 2 }).format(number);
    } catch (_error) {
      return `${currency} ${number.toFixed(2)}`;
    }
  }
  if (kind === 'percent') return `${number.toFixed(1)}%`;
  if (kind === 'hours') return `${number.toFixed(1)}h`;
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(number);
}

function renderOutcome(outcome = {}) {
  const status = $('#outcome-status');
  if (!outcome.configured || !outcome.goal) {
    status.textContent = 'Not configured';
    status.className = 'status';
    $('#outcome-summary').innerHTML = empty('Choose a measurable primary outcome in the Autonomous Operator strategy.');
    $('#outcome-economics').innerHTML = '';
    $('#outcome-breakdowns').innerHTML = '';
    $('#outcome-policy').textContent = outcome.evidencePolicy || 'Configure a primary outcome to activate goal-aligned learning.';
    return;
  }
  const { goal, economics = {}, coverage = {}, breakdowns = {} } = outcome;
  status.textContent = outcome.available ? 'Measuring' : 'Awaiting evidence';
  status.className = `status ${outcome.available ? 'active' : ''}`;
  const target = goal.targetValue === null
    ? `No numeric target · ${goal.windowDays}-day evidence window`
    : `${formatOutcomeValue(goal.targetValue, goal.unit, goal.currency)} target · ${goal.windowDays} days`;
  const progress = outcome.progressPercent === null ? null : Math.min(100, Number(outcome.progressPercent));
  $('#outcome-summary').innerHTML = `
    <div class="outcome-primary">
      <span>${escapeHTML(goal.label)}</span>
      <strong>${escapeHTML(outcome.formattedObserved || 'Unavailable')}</strong>
      <small>${escapeHTML(target)} · ${Number(outcome.measuredVideoCount || 0)} measured videos</small>
      ${progress === null ? '' : `<div class="outcome-progress" role="progressbar" aria-label="Outcome target progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${progress}"><span style="width:${progress}%"></span></div><small>${Number(outcome.progressPercent).toFixed(1)}% of target from stored measurement windows</small>`}
    </div>`;
  const economicsRows = [
    ['Net subscribers', economics.netSubscribers, 'number', coverage.subscribers],
    ['Watch hours', economics.watchHours, 'hours', null],
    ['Estimated revenue', economics.estimatedRevenue, 'currency', coverage.revenue],
    ['Known production cost', economics.knownProductionCost, 'currency', coverage.cost],
    ['Estimated ROI', economics.roi, 'percent', null],
    ['Budget used', economics.budgetUsedPercent, 'percent', null]
  ];
  $('#outcome-economics').innerHTML = economicsRows.map(([name, value, kind, metricCoverage]) => `
    <div><span>${escapeHTML(name)}</span><strong>${escapeHTML(formatOutcomeValue(value, kind, economics.currency || goal.currency))}</strong>${metricCoverage ? `<small>${Number(metricCoverage.measured || 0)}/${Number(metricCoverage.total || 0)} videos measured</small>` : ''}</div>`).join('');
  const dimensions = [
    ['pillar', 'Content pillars'], ['format', 'Formats'], ['provider', 'Production providers']
  ].filter(([key]) => Array.isArray(breakdowns[key]) && breakdowns[key].length);
  $('#outcome-breakdowns').innerHTML = dimensions.length ? dimensions.map(([key, heading]) => `
    <section><h3>${escapeHTML(heading)}</h3>${breakdowns[key].slice(0, 5).map(item => `
      <div class="outcome-breakdown-row"><span>${escapeHTML(label(item.name))}<small>${Number(item.count || 0)} video${Number(item.count || 0) === 1 ? '' : 's'}</small></span><strong>${escapeHTML(formatOutcomeValue(item.average, goal.unit, goal.currency))} avg</strong></div>`).join('')}</section>`).join('') : empty('Breakdowns appear once measured videos carry comparable pillar, format, or provider evidence.');
  $('#outcome-policy').textContent = outcome.evidencePolicy;
}

function renderLearning(learning = {}) {
  const baseline = learning.baseline || {};
  $('#learning-snapshot-count').textContent = `${learning.snapshotCount || 0} snapshots`;
  $('#learning-approved-count').textContent = `${learning.approvedCount || 0} approved`;
  const metrics = [
    ['CTR', baseline.ctr, '%'],
    ['Retention', baseline.retention, '%'],
    ['Engagement', baseline.engagementRate, '%'],
    ['Performance', baseline.performanceScore, '/100']
  ];
  $('#learning-baseline').innerHTML = learning.measuredVideos ? metrics.map(([name, value, suffix]) => `
    <div><span>${escapeHTML(name)}</span><strong>${Number(value || 0).toFixed(1)}${escapeHTML(suffix)}</strong></div>`).join('') : empty('Two real measurements unlock evidence-backed recommendations.');

  const recommendations = Array.isArray(learning.recommendations) ? learning.recommendations : [];
  $('#learning-recommendations').innerHTML = recommendations.length ? recommendations.map(item => `
    <article class="learning-card">
      <div class="learning-card-heading"><strong>${escapeHTML(item.title)}</strong>${statusChip(item.status)}</div>
      <p>${escapeHTML(item.rationale)}</p>
      <div class="learning-meta"><span>${escapeHTML(label(item.category))} · ${escapeHTML(label(item.confidence))} confidence</span>
        <span class="learning-actions">
          ${item.status !== 'approved' ? `<button class="text-button approve" data-learning-action="approve" data-learning-id="${escapeHTML(item.id)}">Approve</button>` : ''}
          ${item.status !== 'rejected' ? `<button class="text-button" data-learning-action="reject" data-learning-id="${escapeHTML(item.id)}">Reject</button>` : ''}
        </span>
      </div>
    </article>`).join('') : empty('No recommendation yet. YouTube Automation Agent needs at least two real, sufficiently exposed measurements.');
}

function renderGrowthExperiments(summary = {}) {
  const experiments = Array.isArray(summary.experiments) ? summary.experiments : [];
  const candidates = Array.isArray(summary.candidates) ? summary.candidates : [];
  const candidate = $('#experiment-candidate');
  const create = $('#experiment-create-button');
  candidate.innerHTML = candidates.length
    ? candidates.map(item => `<option value="${escapeHTML(item.productionId)}">${escapeHTML(item.title || item.productionId)}</option>`).join('')
    : '<option value="">No eligible published variants</option>';
  candidate.disabled = !candidates.length;
  create.disabled = !candidates.length;
  $('#experiment-status').textContent = `${Number(summary.activeCount || 0)} running · ${Number(summary.awaitingDecisionCount || 0)} decision${Number(summary.awaitingDecisionCount || 0) === 1 ? '' : 's'}`;
  $('#experiment-policy').textContent = summary.evidencePolicy || 'Only real YouTube evidence advances controlled tests.';

  $('#growth-experiments').innerHTML = experiments.length ? experiments.map(experiment => {
    const winner = experiment.arms?.find(arm => arm.id === experiment.winningArmId);
    const actions = [];
    if (experiment.status === 'draft') actions.push(`<button class="text-button approve" data-experiment-action="approve" data-experiment-id="${escapeHTML(experiment.id)}">Approve plan</button>`);
    if (experiment.status === 'approved') actions.push(`<button class="button primary small" data-experiment-action="start" data-experiment-id="${escapeHTML(experiment.id)}">Start live test</button>`);
    if (experiment.status === 'running') {
      actions.push(`<button class="button secondary small" data-experiment-action="refresh" data-experiment-id="${escapeHTML(experiment.id)}">Refresh evidence</button>`);
      actions.push(`<button class="text-button" data-experiment-action="cancel" data-experiment-id="${escapeHTML(experiment.id)}">Cancel &amp; restore control</button>`);
    }
    if (experiment.status === 'action_required') actions.push(`<button class="text-button" data-experiment-action="cancel" data-experiment-id="${escapeHTML(experiment.id)}">Retry control restore</button>`);
    if (experiment.status === 'awaiting_winner') actions.push(`<button class="button primary small" data-experiment-action="adopt" data-experiment-id="${escapeHTML(experiment.id)}">Adopt ${escapeHTML(winner?.label || 'winner')}</button>`);
    const arms = (experiment.arms || []).map(arm => {
      const result = arm.result || {};
      const active = arm.id === experiment.currentArmId && experiment.status === 'running';
      return `<div class="experiment-arm ${active ? 'active' : ''} ${arm.id === experiment.winningArmId ? 'winner' : ''}">
        <div><strong>${escapeHTML(arm.label)}</strong>${arm.isControl ? '<small>Control</small>' : ''}</div>
        <span>${escapeHTML(arm.title)}</span>
        <div class="experiment-arm-metrics"><b>${Number(result.ctr || 0).toFixed(2)}% CTR</b><small>${Number(result.impressions || 0).toLocaleString()} impressions</small></div>
      </div>`;
    }).join('');
    return `<article class="growth-experiment-card">
      <div class="learning-card-heading"><strong>${escapeHTML(experiment.title)}</strong>${statusChip(experiment.status)}</div>
      <p>${escapeHTML(experiment.hypothesis)}</p>
      <div class="experiment-arm-list">${arms}</div>
      ${experiment.result?.reason ? `<p class="experiment-result"><strong>Result:</strong> ${escapeHTML(experiment.result.reason)}${experiment.result.liftPercent !== undefined ? ` · ${escapeHTML(experiment.result.liftPercent)}% lift` : ''}</p>` : ''}
      <div class="learning-meta"><span>${Number(experiment.armDurationHours || 0)}h per arm · ${Number(experiment.minImpressions || 0).toLocaleString()} minimum impressions</span><span class="learning-actions">${actions.join('')}</span></div>
    </article>`;
  }).join('') : empty('Publish content with approved-learning title and thumbnail variants to create the first controlled test.');
}

function renderRetention(retention = {}) {
  const snapshots = Array.isArray(retention.snapshots) ? retention.snapshots : [];
  const select = $('#retention-snapshot-select');
  const refresh = $('#refresh-retention-button');
  if (!snapshots.length) {
    ui.retentionSnapshotId = null;
    select.innerHTML = '<option value="">No measured curves yet</option>';
    select.disabled = true;
    refresh.disabled = true;
    $('#retention-meta').innerHTML = '';
    $('#retention-chart').innerHTML = empty('Retention curves appear after a published video reaches a real analytics measurement window.');
    $('#retention-scenes').innerHTML = '';
    return;
  }

  if (!snapshots.some(item => item.id === ui.retentionSnapshotId)) ui.retentionSnapshotId = snapshots[0].id;
  select.disabled = false;
  refresh.disabled = false;
  select.innerHTML = snapshots.map(item => `<option value="${escapeHTML(item.id)}" ${item.id === ui.retentionSnapshotId ? 'selected' : ''}>${escapeHTML(item.title || item.videoId)} · ${escapeHTML(label(item.surface))} · ${escapeHTML(item.measurementWindow)}</option>`).join('');
  const snapshot = snapshots.find(item => item.id === ui.retentionSnapshotId) || snapshots[0];
  refresh.dataset.videoId = snapshot.videoId;
  refresh.dataset.measurementWindow = snapshot.measurementWindow;

  const summary = snapshot.summary || {};
  $('#retention-meta').innerHTML = [
    `${snapshot.points?.length || 0} real points`,
    `${snapshot.sceneMetrics?.length || 0} scenes`,
    `${summary.dropoffCount || 0} drop-offs`,
    `${summary.rewatchCount || 0} rewatch signals`,
    `${escapeHTML(label(snapshot.confidence))} confidence`,
    `${escapeHTML(snapshot.measurementWindow)} window`
  ].map(item => `<span>${item}</span>`).join('');
  $('#retention-chart').innerHTML = retentionChart(snapshot);
  $('#retention-scenes').innerHTML = (snapshot.sceneMetrics || []).map(scene => `
    <article class="retention-scene ${escapeHTML(scene.signal)}">
      <div class="retention-scene-heading"><div><span>Scene ${Number(scene.position || 0) + 1}</span><strong>${escapeHTML(scene.label)}</strong></div>${statusChip(scene.signal)}</div>
      <div class="retention-metrics">
        <div><span>Average watching</span><strong>${(Number(scene.averageWatchRatio || 0) * 100).toFixed(1)}%</strong></div>
        <div><span>Scene change</span><strong>${Number(scene.changePoints || 0) > 0 ? '+' : ''}${Number(scene.changePoints || 0).toFixed(1)} pts</strong></div>
        <div><span>Relative retention</span><strong>${(Number(scene.averageRelativeRetention || 0) * 100).toFixed(1)}%</strong></div>
        <div><span>Sharpest drop</span><strong>${Number(scene.largestDropPoints || 0).toFixed(1)} pts</strong></div>
      </div>
    </article>`).join('') || empty('The saved curve could not be mapped to a scene timeline.');
}

function renderEngagement(engagement = {}) {
  $('#engagement-policy').textContent = engagement.evidencePolicy || '';
  const posting = $('#engagement-posting-status');
  posting.textContent = engagement.postingEnabled ? 'posting enabled' : 'posting locked';
  posting.className = `status ${engagement.postingEnabled ? 'success' : 'warning'}`;
  posting.title = engagement.postingEnabled ? '' : 'Re-authorize YouTube (npm run walkthrough) to grant the comment permission.';
  $('#engagement-drafts-count').textContent = `${engagement.pendingDrafts || 0} drafts`;
  $('#engagement-attention-count').textContent = `${engagement.needsAttentionCount || 0} flagged`;
  $('#engagement-ideas-count').textContent = `${engagement.pendingAudienceIdeas || 0} pending`;

  const insights = Array.isArray(engagement.insights) ? engagement.insights : [];
  const select = $('#engagement-video-select');
  if (!insights.length) {
    ui.engagementVideoId = null;
    ui.engagementDetail = null;
    select.innerHTML = '<option value="">No synced videos yet</option>';
    select.disabled = true;
    $('#engagement-sync-button').disabled = true;
    $('#engagement-draft-button').disabled = true;
    $('#engagement-meta').innerHTML = '';
    $('#engagement-themes').innerHTML = empty('Comments appear after a published video is synced.');
    $('#engagement-drafts').innerHTML = empty('Draft replies from a synced video to review them here.');
    $('#engagement-attention').innerHTML = empty('Nothing flagged as spam, scam, or toxic.');
  } else {
    if (!insights.some(item => item.videoId === ui.engagementVideoId)) ui.engagementVideoId = insights[0].videoId;
    select.disabled = false;
    select.innerHTML = insights.map(item => `<option value="${escapeHTML(item.videoId)}" ${item.videoId === ui.engagementVideoId ? 'selected' : ''}>${escapeHTML(item.title || item.videoId)}</option>`).join('');
    $('#engagement-sync-button').disabled = false;
    $('#engagement-sync-button').dataset.videoId = ui.engagementVideoId;
    $('#engagement-draft-button').disabled = false;
    $('#engagement-draft-button').dataset.videoId = ui.engagementVideoId;
    renderEngagementDetail();
  }
  renderAudienceIdeas();
}

function renderEngagementDetail() {
  const detail = ui.engagementDetail;
  if (!detail || detail.insight?.videoId !== ui.engagementVideoId) {
    loadEngagementDetail(ui.engagementVideoId);
    return;
  }
  const insight = detail.insight || {};
  const sentiment = insight.sentiment || {};
  const fallback = insight.analysisMethod === 'fallback';
  $('#engagement-meta').innerHTML = [
    `${insight.commentCount || 0} comments`,
    `${insight.analyzedCount || 0} analyzed`,
    fallback ? 'AI analysis unavailable — mechanical facts only' : `${sentiment.positive || 0} positive · ${sentiment.neutral || 0} neutral · ${sentiment.negative || 0} negative`,
    insight.lastSyncedAt ? `synced ${new Date(insight.lastSyncedAt).toLocaleString()}` : 'never synced'
  ].map(item => `<span>${escapeHTML(item)}</span>`).join('');

  const themes = Array.isArray(insight.themes) ? insight.themes : [];
  $('#engagement-themes').innerHTML = themes.length ? themes.map(theme => `
    <article class="learning-card">
      <div class="learning-card-heading"><strong>${escapeHTML(theme.title)}</strong>${statusChip(theme.kind)}</div>
      <p>${escapeHTML(theme.summary)}</p>
      <div class="learning-meta"><span>${escapeHTML(String(theme.count || 0))} comments</span></div>
    </article>`).join('') : empty(fallback ? 'Themes need a working AI text provider.' : 'No recurring themes yet.');

  const commentsById = new Map((detail.comments || []).map(comment => [comment.commentId, comment]));
  const postingEnabled = ui.state?.engagement?.postingEnabled === true;
  const drafts = (detail.drafts || []).filter(draft => draft.status !== 'discarded');
  const draftsContainer = $('#engagement-drafts');
  // The 8s poll must not wipe a reply the operator is actively editing.
  const draftsHTML = drafts.length ? drafts.map(draft => {
    const comment = commentsById.get(draft.commentId) || {};
    const locked = draft.status === 'posted';
    return `
    <article class="comment-card" data-reply-card="${escapeHTML(draft.id)}">
      <div class="learning-card-heading"><strong>${escapeHTML(comment.authorName || 'Viewer')}</strong>${statusChip(draft.status)}</div>
      <p class="comment-original">${escapeHTML(comment.text || '')}</p>
      <label><span>Reply</span><textarea data-reply-text maxlength="1000" ${locked ? 'disabled' : ''}>${escapeHTML(draft.editedText || draft.draftText)}</textarea></label>
      ${draft.failureReason ? `<p class="meta-line">Last attempt failed: ${escapeHTML(draft.failureReason)}</p>` : ''}
      <div class="learning-actions">
        ${locked ? '' : `<button class="button primary small" data-reply-approve="${escapeHTML(draft.id)}" ${postingEnabled ? '' : 'disabled title="Re-authorize YouTube to enable posting"'}>Approve &amp; post</button>
        <button class="text-button" data-reply-save="${escapeHTML(draft.id)}">Save edit</button>
        <button class="text-button danger-text" data-reply-discard="${escapeHTML(draft.id)}">Discard</button>`}
      </div>
    </article>`;
  }).join('') : empty('No reply drafts for this video yet.');
  // Guard the focused textarea only: a clicked action button also holds focus, and skipping
  // the rebuild for it would leave the panel showing pre-action state.
  const editingReply = draftsContainer.contains(document.activeElement)
    && document.activeElement.matches('[data-reply-text]');
  if (!editingReply) draftsContainer.innerHTML = draftsHTML;

  const attention = Array.isArray(insight.attentionFlags) ? insight.attentionFlags : [];
  $('#engagement-attention').innerHTML = attention.length ? attention.map(flag => {
    const comment = commentsById.get(flag.commentId) || {};
    return `
    <article class="comment-card">
      <div class="learning-card-heading"><strong>${escapeHTML((flag.categories || []).join(', '))}</strong></div>
      <p class="comment-original">${escapeHTML(comment.text || '')}</p>
      <a class="text-button" href="${escapeHTML(flag.permalink || '#')}" target="_blank" rel="noopener noreferrer">Open on YouTube</a>
    </article>`;
  }).join('') : empty('Nothing flagged as spam, scam, or toxic.');
}

async function loadEngagementDetail(videoId) {
  if (!videoId) return;
  try {
    const data = await api(`/api/engagement/${encodeURIComponent(videoId)}`);
    ui.engagementDetail = data.result;
    renderEngagementDetail();
  } catch (_error) { /* toast already shown by api() */ }
}

function renderAudienceIdeas() {
  const recommendations = (ui.state?.learning?.recommendations || []).filter(item => item.category === 'audience_demand');
  $('#engagement-ideas').innerHTML = recommendations.length ? recommendations.map(item => `
    <article class="learning-card">
      <div class="learning-card-heading"><strong>${escapeHTML(item.title)}</strong>${statusChip(item.status)}</div>
      <p>${escapeHTML(item.rationale)}</p>
      <div class="learning-meta"><span>${escapeHTML(label(item.confidence))} confidence</span>
        <span class="learning-actions">
          ${item.status !== 'approved' ? `<button class="text-button approve" data-learning-action="approve" data-learning-id="${escapeHTML(item.id)}">Approve</button>` : ''}
          ${item.status !== 'rejected' ? `<button class="text-button" data-learning-action="reject" data-learning-id="${escapeHTML(item.id)}">Reject</button>` : ''}
        </span>
      </div>
    </article>`).join('') : empty('Mined audience requests appear here once comment analysis finds repeated asks.');
}

function retentionChart(snapshot = {}) {
  const points = Array.isArray(snapshot.points) ? snapshot.points : [];
  if (points.length < 2) return empty('This snapshot does not contain enough points for a curve.');
  const width = 1000;
  const height = 280;
  const left = 46;
  const right = 18;
  const top = 18;
  const bottom = 38;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const maxRatio = Math.max(1, Math.min(1.5, Math.max(...points.map(point => Number(point.audienceWatchRatio || 0))) * 1.05));
  const x = ratio => left + Math.max(0, Math.min(1, Number(ratio || 0))) * plotWidth;
  const y = ratio => top + (1 - Math.max(0, Math.min(maxRatio, Number(ratio || 0))) / maxRatio) * plotHeight;
  const line = points.map(point => `${x(point.elapsedRatio).toFixed(1)},${y(point.audienceWatchRatio).toFixed(1)}`).join(' ');
  const duration = Math.max(1, Number(snapshot.durationSeconds || 1));
  const sceneBands = (snapshot.sceneMetrics || []).map((scene, index) => {
    const start = x(Number(scene.startSeconds || 0) / duration);
    const end = x(Number(scene.endSeconds || 0) / duration);
    return `<g><rect x="${start.toFixed(1)}" y="${top}" width="${Math.max(1, end - start).toFixed(1)}" height="${plotHeight}" class="retention-band band-${index % 2}"/><line x1="${start.toFixed(1)}" y1="${top}" x2="${start.toFixed(1)}" y2="${top + plotHeight}" class="scene-boundary"/><title>${escapeHTML(scene.label)}</title></g>`;
  }).join('');
  const grid = [0.25, 0.5, 0.75, 1].map(value => {
    const lineY = y(value);
    return `<line x1="${left}" y1="${lineY.toFixed(1)}" x2="${width - right}" y2="${lineY.toFixed(1)}" class="retention-grid-line"/><text x="${left - 8}" y="${(lineY + 4).toFixed(1)}" text-anchor="end">${Math.round(value * 100)}%</text>`;
  }).join('');
  return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="retention-chart-title retention-chart-desc">
    <title id="retention-chart-title">Audience retention for ${escapeHTML(snapshot.title || snapshot.videoId)}</title>
    <desc id="retention-chart-desc">A ${points.length}-point audience retention curve divided by ${snapshot.sceneMetrics?.length || 0} production scenes.</desc>
    ${sceneBands}${grid}
    <polyline points="${line}" class="retention-line"/>
    <text x="${left}" y="${height - 10}" text-anchor="start">Start</text>
    <text x="${width - right}" y="${height - 10}" text-anchor="end">End</text>
  </svg>`;
}

function renderActivation(activation = {}) {
  const container = $('#activation-list');
  if (!container) return;
  const milestones = activation.milestones || {};
  const rows = [
    ['Setup ready', milestones.setupReady],
    ['First real MP4', milestones.firstRealVideo],
    ['First approval', milestones.firstApproval],
    ['First YouTube publish', milestones.firstPublish],
    ['Second real MP4', milestones.secondRealVideo]
  ];
  container.innerHTML = rows.map(([name, milestone = {}]) => `
    <div class="timeline-item">
      <div class="timeline-dot ${milestone.achieved ? 'done' : ''}"></div>
      <div><strong>${escapeHTML(name)}</strong><div class="meta-line">${milestone.achieved ? escapeHTML(formatDate(milestone.at)) : 'Not reached yet'}</div></div>
    </div>`).join('');
  if (milestones.firstRealVideo?.achieved) {
    container.insertAdjacentHTML('beforeend', `
      <div class="activation-share">
        <span>Made something real with YouTube Automation Agent?</span>
        <a class="button secondary small" href="https://github.com/darkzOGx/youtube-automation-agent/discussions/new?category=show-and-tell" target="_blank" rel="noreferrer">Share what you built</a>
      </div>`);
  }
}

function renderOperator(strategy, runs, system) {
  const form = $('#strategy-form');
  const mapping = strategy ? {
    objective: strategy.objective,
    audience: strategy.audience,
    valueProposition: strategy.value_proposition,
    contentPillars: (strategy.contentPillars || []).join(', '),
    cadencePerWeek: strategy.cadence_per_week,
    videosPerRun: strategy.videos_per_run,
    defaultFormat: strategy.default_format,
    defaultLength: strategy.default_length,
    successMetric: strategy.success_metric,
    primaryKpi: strategy.primary_kpi,
    targetValue: strategy.target_value,
    targetWindowDays: strategy.target_window_days,
    monthlyBudget: strategy.monthly_budget,
    outcomeCurrency: strategy.outcome_currency,
    constraints: strategy.constraints
  } : {};
  for (const [name, value] of Object.entries(mapping)) {
    if (!form.dataset.dirty && form.elements[name] && document.activeElement !== form.elements[name]) form.elements[name].value = value ?? '';
  }

  const strategyStatus = strategy?.status || 'not_configured';
  $('#operator-strategy-status').className = `status ${escapeHTML(strategyStatus)}`;
  $('#operator-strategy-status').textContent = label(strategyStatus).replace(/^./, c => c.toUpperCase());
  const run = runs[0];
  const active = run && ['queued', 'running', 'cancelling'].includes(run.status);
  const recoverable = run && ['failed', 'interrupted', 'completed_with_issues'].includes(run.status);
  $('#activate-operator-button').disabled = Boolean(system.demoMode || system.setupRequired || active || system.readiness?.status === 'failed');
  $('#activate-operator-button').title = system.readiness?.status === 'failed' ? 'Resolve the production readiness failures first' : '';
  $('#activate-operator-button').textContent = strategy?.status === 'active' ? 'Run strategy now' : 'Activate & run now';
  $('#pause-operator-button').classList.toggle('hidden', strategy?.status !== 'active');
  $('#cancel-operator-run').classList.toggle('hidden', !active);
  if (active) $('#cancel-operator-run').dataset.runId = run.id;
  $('#resume-operator-run').classList.toggle('hidden', !recoverable);
  $('#resume-operator-run').disabled = Boolean(system.setupRequired || system.readiness?.status === 'failed');
  if (recoverable) $('#resume-operator-run').dataset.runId = run.id;

  if (!run) {
    $('#operator-run-title').textContent = strategy ? 'No runs yet' : 'Waiting for a strategy';
    $('#operator-run-summary').innerHTML = empty(strategy ? 'Run your strategy to start planning videos.' : 'Save a strategy to start planning videos.');
    $('#operator-plan').innerHTML = empty('No editorial plan yet.');
    return;
  }

  $('#operator-run-title').textContent = `${label(run.stage)} · ${run.progress || 0}%`;
  const sources = Array.isArray(run.research?.sources) ? run.research.sources.join(', ') : 'Research pending';
  $('#operator-run-summary').innerHTML = `<div class="run-summary">
    <div class="progress"><i style="width:${Math.max(0, Math.min(100, run.progress || 0))}%"></i></div>
    <div class="run-summary-row"><span>Status</span><strong>${statusChip(run.status)}</strong></div>
    <div class="run-summary-row"><span>Research</span><strong>${escapeHTML(sources)}</strong></div>
    <div class="run-summary-row"><span>Produced</span><strong>${escapeHTML(run.summary?.generated || 0)} / ${escapeHTML(run.summary?.planned || run.plan?.length || 0)}</strong></div>
    <div class="run-summary-row"><span>Needs review</span><strong>${escapeHTML(run.summary?.needsReview || 0)}</strong></div>
    ${run.error ? `<p class="callout">${escapeHTML(run.error)}</p>` : ''}
  </div>`;
  const plan = Array.isArray(run.plan) ? run.plan : [];
  $('#operator-plan').innerHTML = plan.length ? plan.map((item, index) => {
    const job = (run.generatedJobs || []).find(candidate => candidate.topic === item.topic);
    return `<article class="plan-card">
      <div class="meta-line">${index + 1} · ${escapeHTML(item.format)} · ${escapeHTML(item.length)} ${job ? `· ${statusChip(job.reviewStatus || job.status)}` : ''}</div>
      <strong>${escapeHTML(item.topic)}</strong>
      <p>${escapeHTML(item.angle || item.rationale)}</p>
    </article>`;
  }).join('') : empty('Research and planning will appear here when the run begins.');
}

function populateSettings(profile = {}, settings = {}, providers = [], system = {}) {
  const form = $('#profile-form');
  if (form.dataset.dirty) return;
  const mapping = {
    channelName: profile.channel_name,
    goal: profile.goal,
    targetAudience: profile.target_audience,
    brandVoice: profile.brand_voice,
    defaultStyle: profile.default_style,
    callToAction: profile.call_to_action,
    visualStyle: profile.visual_style,
    timezone: profile.timezone,
    bannedTopics: (profile.bannedTopics || []).join(', ')
  };
  for (const [name, value] of Object.entries(mapping)) {
    if (form.elements[name] && document.activeElement !== form.elements[name]) form.elements[name].value = value || '';
  }
  $('#approval-required').checked = settings.approval_required !== 'false';
  $('#notifications-enabled').checked = settings.notification_enabled !== 'false';
  if ($('#stock-broll-enabled')) $('#stock-broll-enabled').checked = settings.stock_broll_enabled !== 'false';
  if ($('#audio-loudnorm')) $('#audio-loudnorm').checked = settings.audio_loudnorm !== 'false';
  const videoMapping = {
    aiTextModel: settings.ai_text_model || '',
    ttsProvider: settings.tts_provider || 'auto',
    ttsVoice: settings.tts_voice || '',
    defaultCaptionStyle: settings.default_caption_style || 'clean-bottom',
    videoMotionEffect: settings.video_motion_effect || 'kenburns',
    videoProvider: settings.video_provider || 'slideshow',
    videoGenerationMode: settings.video_generation_mode || 'hybrid',
    videoClipDuration: settings.video_clip_duration || '8',
    videoMaxGeneratedSeconds: settings.video_max_generated_seconds || '60',
    bgmTrackPath: settings.bgm_track_path || '',
    bgmVolume: settings.bgm_volume || '0.16',
    pronunciationLexicon: settings.pronunciation_lexicon || ''
  };
  for (const [name, value] of Object.entries(videoMapping)) {
    if (form.elements[name] && document.activeElement !== form.elements[name]) form.elements[name].value = value;
  }
  const selected = providers.find(provider => provider.id === videoMapping.videoProvider);
  $('#video-provider-status').textContent = videoMapping.videoProvider === 'auto'
    ? `${providers.filter(provider => provider.available && provider.id !== 'slideshow').length} paid provider(s) available; local slideshow remains the final fallback.`
    : videoMapping.videoProvider === 'slideshow' ? 'Local FFmpeg slideshow is selected; no external video credentials are required.'
      : selected?.available ? `${label(selected.id)} is configured (${selected.model}).` : `${label(videoMapping.videoProvider)} credentials are not configured.`;

  const ttsProviders = system.ttsProviders || [];
  const availableTts = ttsProviders.filter(item => item.available);
  const ttsStatusEl = $('#tts-provider-status');
  if (ttsStatusEl) {
    if (videoMapping.ttsProvider === 'auto' || videoMapping.ttsProvider === 'local') {
      ttsStatusEl.textContent = availableTts.length
        ? `${availableTts.length} real TTS provider(s) ready (${availableTts.map(item => item.label).join(' → ')}).`
        : 'No live TTS provider configured yet; configure Gemini, ElevenLabs, Kokoro, Edge-TTS, or Piper.';
    } else {
      const chosenTts = ttsProviders.find(item => item.id === videoMapping.ttsProvider);
      ttsStatusEl.textContent = chosenTts?.available
        ? `${chosenTts.label} ready (${chosenTts.model}); remaining configured providers act as fallback.`
        : `${label(videoMapping.ttsProvider)} is not configured; will fall back if another TTS provider is available.`;
    }
  }
  const textStatusEl = $('#text-provider-status');
  if (textStatusEl) {
    textStatusEl.textContent = system.textProvider?.provider
      ? `Active: ${system.textProvider.provider} (${system.textProvider.model || 'default'}).`
      : 'Configure any AI text provider or local Ollama via npm run walkthrough.';
  }
}

const viewDescriptions = {
  overview: 'Review videos, check jobs and see upcoming releases.',
  portfolio: 'Manage separate channel workspaces and automation settings.',
  operator: 'Define your channel strategy and manage production runs.',
  pipeline: 'Browse the latest 50 productions in this channel.',
  radar: 'Discover topics from your audience and other channels.',
  calendar: 'Manage the next 30 days of releases and your idea backlog.',
  analytics: 'Track results, viewer retention and experiments.',
  engagement: 'Review comments, replies and audience requests.',
  readiness: 'Check providers and publishing requirements before a run.',
  settings: 'Set your brand voice, approval rules and production defaults.'
};

function renderViewContext() {
  const context = $('#view-context');
  const timeZone = channelTimeZone();
  context.textContent = ui.currentView === 'overview'
    ? new Date().toLocaleDateString(undefined, { dateStyle: 'full', timeZone })
    : viewDescriptions[ui.currentView];
  const mode = ui.state?.system?.demoMode ? 'Demo · Publishing off'
    : ui.state?.system?.localOnlyMode ? 'Local studio' : '';
  if (mode) {
    const badge = document.createElement('span');
    badge.className = 'mode-label';
    badge.textContent = mode;
    context.append(badge);
  }
}

function toggleMenu(open) {
  document.body.classList.toggle('menu-open', open);
  $('#open-menu').setAttribute('aria-expanded', String(open));
  $('#menu-shade').hidden = !open;
  $('main').inert = open;
  $(open ? '#close-menu' : '#open-menu').focus({ preventScroll: true });
}

function switchView(view) {
  if (!Object.hasOwn(viewDescriptions, view)) view = 'overview';
  const changed = ui.currentView !== view;
  ui.currentView = view;
  if (document.body.classList.contains('menu-open')) toggleMenu(false);
  for (const item of $$('.nav-item')) {
    const active = item.dataset.view === view;
    item.classList.toggle('active', active);
    if (active) {
      item.setAttribute('aria-current', 'page');
      const title = item.querySelector('span').textContent;
      $('#view-title').textContent = title;
      document.title = `${title} · YouTube Automation Agent`;
    } else item.removeAttribute('aria-current');
  }
  $$('.view').forEach(item => item.classList.toggle('active', item.id === `${view}-view`));
  renderViewContext();
  if (location.hash !== `#${view}` && (location.hash || view !== 'overview')) location.hash = view;
  window.scrollTo(0, 0);
  if (changed) $('#view-title').focus({ preventScroll: true });
  // Channel snapshots use YouTube quota. Fetch only when opening Analytics.
  if (view === 'analytics' && changed) loadChannelSnapshot();
}

function renderWorkspaceSwitcher(portfolio = {}, currentId = 'default') {
  const select = $('#workspace-switcher');
  const channels = portfolio?.channels || [];
  const badge = $('#portfolio-badge');
  if (badge) {
    badge.textContent = channels.length;
    badge.classList.toggle('hidden', channels.length <= 1);
  }
  if (!select) return;
  if (!channels.length) {
    select.innerHTML = '<option value="default">Primary Channel</option>';
    return;
  }
  select.innerHTML = channels.map(ch =>
    `<option value="${escapeHTML(ch.id)}" ${ch.id === currentId ? 'selected' : ''}>${escapeHTML(ch.name)} (${escapeHTML(ch.id)})</option>`
  ).join('');
}

function renderPortfolio(portfolio = {}, currentId = 'default', system = {}) {
  const list = $('#portfolio-list');
  if (!list) return;
  const totals = portfolio?.totals || {};
  const channels = portfolio?.channels || [];
  $('#portfolio-stat-channels').textContent = totals.channels ?? channels.length ?? 1;
  $('#portfolio-stat-published').textContent = totals.totalPublished ?? 0;
  $('#portfolio-stat-review').textContent = totals.totalNeedsReview ?? 0;
  $('#portfolio-stat-ready').textContent = `${totals.channelsReady ?? 0}/${totals.channels ?? channels.length ?? 1}`;
  if (portfolio?.isolationPolicy && $('#portfolio-policy')) {
    $('#portfolio-policy').textContent = portfolio.isolationPolicy;
  }

  if (!channels.length) {
    list.innerHTML = empty('No channel workspaces configured.');
    return;
  }

  list.innerHTML = channels.map(ch => {
    const isCurrent = ch.id === currentId;
    const budgetText = ch.gates?.monthlyBudget !== null && ch.gates?.monthlyBudget !== undefined
      ? `${ch.gates.outcomeCurrency || 'USD'} ${Number(ch.gates.monthlyBudget).toLocaleString()}/mo`
      : 'No cap set';
    const kpiText = ch.metrics?.primaryKpi
      ? `${label(ch.metrics.primaryKpi)}${ch.metrics.targetValue ? ` · ${ch.metrics.targetValue}` : ''}`
      : 'Mandate pending';
    const credLabel = ch.credentials?.youtubeAuthenticated
      ? 'YouTube OAuth isolated'
      : ch.isolatedCredentials ? 'Strict isolated keys' : 'Local studio / isolated DB';
    return `<article class="panel portfolio-card ${isCurrent ? 'is-active-workspace' : ''}">
      <div class="radar-card-head">
        <div class="radar-badges">
          ${isCurrent ? '<span class="outlier-badge">Active workspace</span>' : ''}
          ${statusChip(ch.gates?.readinessStatus || 'unverified')}
          <span class="status">${escapeHTML(credLabel)}</span>
        </div>
        <code class="workspace-slug">${escapeHTML(ch.id)}</code>
      </div>
      <h3>${escapeHTML(ch.name)}</h3>
      <p class="radar-angle">${escapeHTML(ch.metrics?.objective || 'Independent channel workspace with fail-closed review and publishing gates.')}</p>
      <div class="radar-scores">
        <span><small>Published</small><b>${escapeHTML(ch.metrics?.published ?? 0)}</b></span>
        <span><small>Review</small><b>${escapeHTML(ch.metrics?.needsReview ?? 0)}</b></span>
        <span><small>Scheduled</small><b>${escapeHTML(ch.metrics?.scheduled ?? 0)}</b></span>
        <span><small>Learnings</small><b>${escapeHTML(ch.metrics?.approvedLearnings ?? 0)}</b></span>
      </div>
      <div class="meta-line">KPI: ${escapeHTML(kpiText)} · Budget: ${escapeHTML(budgetText)} · Approval gate: ${ch.gates?.approvalRequired !== false ? 'Required' : 'Off'}</div>
      <div class="radar-actions">
        ${isCurrent
          ? '<button type="button" class="button secondary small" data-go="settings">Configure channel</button>'
          : `<button type="button" class="button primary small" data-switch-workspace="${escapeHTML(ch.id)}">Switch to channel</button>`}
        <button type="button" class="button secondary small" data-workspace-automation="${escapeHTML(ch.id)}" data-action="${ch.gates?.automationPaused ? 'resume' : 'pause'}" ${system.demoMode || ch.setupRequired ? 'disabled' : ''}>
          ${ch.gates?.automationPaused ? 'Resume automation' : 'Pause automation'}
        </button>
        ${!ch.isDefault && !isCurrent ? `<button type="button" class="text-button danger-text" data-archive-workspace="${escapeHTML(ch.id)}">Archive</button>` : ''}
      </div>
    </article>`;
  }).join('');
}

async function switchWorkspace(nextId) {
  if (!nextId || nextId === ui.workspaceId) return;
  if ($('form[data-dirty]') && !confirm('Switch channels and discard unsaved changes?')) {
    $('#workspace-switcher').value = ui.workspaceId;
    return;
  }
  $('#workspace-switcher').disabled = true;
  try {
    await api(`/api/workspaces/${encodeURIComponent(nextId)}/select`, { method: 'POST' });
    // Start with a clean DOM and event stream. Pending drafts belong to the old channel.
    sessionStorage.setItem('yaa_workspace_id', nextId);
    location.reload();
  } catch (error) {
    $('#workspace-switcher').disabled = false;
    $('#workspace-switcher').value = ui.workspaceId;
    showToast(error.message, 'error');
  }
}

function selectOptions(options, selected) {
  return options.map(([value, label]) =>
    `<option value="${escapeHTML(value)}" ${value === selected ? 'selected' : ''}>${escapeHTML(label)}</option>`
  ).join('');
}

function renderSourceEditor(source = {}, disabled = false) {
  return `<article class="provenance-item" data-provenance-source data-id="${escapeHTML(source.id || '')}" data-published-at="${escapeHTML(source.publishedAt || '')}" data-accessed-at="${escapeHTML(source.accessedAt || '')}">
    <div class="provenance-item-heading"><strong>Research source</strong><button type="button" class="text-button danger-text" data-remove-provenance ${disabled ? 'disabled' : ''}>Remove</button></div>
    <label><span>URL</span><input data-field="url" type="url" value="${escapeHTML(source.url || '')}" placeholder="https://..." required ${disabled ? 'disabled' : ''}></label>
    <div class="form-grid two">
      <label><span>Title</span><input data-field="title" value="${escapeHTML(source.title || '')}" maxlength="300" ${disabled ? 'disabled' : ''}></label>
      <label><span>Publisher</span><input data-field="publisher" value="${escapeHTML(source.publisher || '')}" maxlength="200" ${disabled ? 'disabled' : ''}></label>
      <label><span>Type</span><select data-field="sourceType" ${disabled ? 'disabled' : ''}>${selectOptions([
        ['official', 'Official source'], ['article', 'Article'], ['video', 'Video'], ['dataset', 'Dataset'], ['asset', 'Asset or license'], ['other', 'Other']
      ], source.sourceType || 'other')}</select></label>
      <label><span>Review status</span><select data-field="status" ${disabled ? 'disabled' : ''}>${selectOptions([
        ['pending', 'Pending review'], ['verified', 'Verified'], ['rejected', 'Rejected']
      ], source.status || 'pending')}</select></label>
    </div>
    <label><span>Evidence notes</span><textarea data-field="notes" rows="2" maxlength="1000" ${disabled ? 'disabled' : ''}>${escapeHTML(source.notes || '')}</textarea></label>
    ${source.url ? `<a class="source-link" href="${escapeHTML(source.url)}" target="_blank" rel="noopener">Open source ↗</a>` : ''}
  </article>`;
}

function renderClaimEditor(claim = {}, sources = [], disabled = false) {
  const linked = new Set(claim.sourceIds || []);
  return `<article class="provenance-item ${claim.riskLevel === 'high' ? 'high-risk' : ''}" data-provenance-claim data-id="${escapeHTML(claim.id || '')}">
    <div class="provenance-item-heading"><strong>Factual claim</strong><button type="button" class="text-button danger-text" data-remove-provenance ${disabled ? 'disabled' : ''}>Remove</button></div>
    <label><span>Claim</span><textarea data-field="text" rows="3" maxlength="1000" required ${disabled ? 'disabled' : ''}>${escapeHTML(claim.text || '')}</textarea></label>
    <div class="form-grid two">
      <label><span>Risk</span><select data-field="riskLevel" ${disabled ? 'disabled' : ''}>${selectOptions([
        ['standard', 'Standard'], ['high', 'High risk']
      ], claim.riskLevel || 'standard')}</select></label>
      <label><span>Resolution</span><select data-field="status" ${disabled ? 'disabled' : ''}>${selectOptions([
        ['pending', 'Pending'], ['supported', 'Supported'], ['unsupported', 'Unsupported'], ['waived', 'Waived with note']
      ], claim.status || 'pending')}</select></label>
    </div>
    <fieldset class="source-checklist" ${disabled ? 'disabled' : ''}><legend>Supporting sources</legend>
      ${sources.length ? sources.map(source => `<label><input type="checkbox" data-claim-source="${escapeHTML(source.id)}" ${linked.has(source.id) ? 'checked' : ''}> ${escapeHTML(source.title || source.url)}</label>`).join('') : '<small>Add a source before marking this claim supported.</small>'}
    </fieldset>
    <label><span>Reviewer notes</span><textarea data-field="notes" rows="2" maxlength="1000" placeholder="Required when waived" ${disabled ? 'disabled' : ''}>${escapeHTML(claim.notes || '')}</textarea></label>
  </article>`;
}

function renderProvenanceEditor(provenance = {}, canReview = true, channelMadeForKids = false) {
  const sources = provenance.sources || [];
  const claims = provenance.claims || [];
  const summary = provenance.summary || {};
  const statusLabel = provenance.status === 'verified' ? 'Evidence verified' : provenance.status === 'not_required' ? 'No claims declared' : `${summary.unresolvedClaims || 0} unresolved`;
  return `<section class="provenance-panel">
    <div class="panel-heading"><div><p class="eyebrow">RESEARCH &amp; PROVENANCE</p><h3>Evidence desk</h3><p>Verify sources, connect every factual claim, and record disclosure before approval.</p></div><span class="status ${provenance.status === 'verified' || provenance.status === 'not_required' ? 'success' : 'warning'}">${escapeHTML(statusLabel)}</span></div>
    <div class="provenance-toolbar"><strong>Sources</strong>${canReview ? '<button type="button" class="text-button" data-add-provenance-source>Add source +</button>' : ''}</div>
    <div id="provenance-sources" class="provenance-list">${sources.map(source => renderSourceEditor(source, !canReview)).join('') || '<p class="empty-inline">No research sources attached.</p>'}</div>
    <div class="provenance-toolbar"><strong>Claims</strong>${canReview ? '<button type="button" class="text-button" data-add-provenance-claim>Add claim +</button>' : ''}</div>
    <div id="provenance-claims" class="provenance-list">${claims.map(claim => renderClaimEditor(claim, sources, !canReview)).join('') || '<p class="empty-inline">No externally verifiable claims declared.</p>'}</div>
    <label class="toggle disclosure-toggle"><input id="contains-synthetic-media" type="checkbox" ${provenance.containsSyntheticMedia ? 'checked' : ''} ${canReview ? '' : 'disabled'}><span></span> Contains realistic altered or synthetic media requiring YouTube disclosure</label>
    <label class="toggle disclosure-toggle"><input id="made-for-kids" type="checkbox" ${(provenance.madeForKids ?? channelMadeForKids) ? 'checked' : ''} ${canReview ? '' : 'disabled'}><span></span> Made for kids (declared to YouTube for this video)</label>
    ${canReview ? '<button type="button" class="button secondary" data-save-provenance>Save evidence review</button>' : ''}
  </section>`;
}

function renderDiscoverabilityPanel(item) {
  const audit = item.discoverability;
  const findings = audit?.findings || [];
  const state = !audit ? 'Not run' : audit.status === 'unavailable' ? 'Unavailable' : `${findings.length} finding${findings.length === 1 ? '' : 's'}`;
  const stateClass = audit?.status === 'passed' || (audit && findings.length === 0) ? 'success' : 'warning';
  return `<section class="discoverability-panel">
    <div class="panel-heading discoverability-heading">
      <div><p class="eyebrow">DISCOVERABILITY PREFLIGHT</p><h3>DarkzSEO review</h3><p>Review GEO, AIO, AEO, and web-search guidance against this content package. Findings are advisory and never rewrite or publish content.</p></div>
      <div class="discoverability-actions"><span class="status ${stateClass}">${escapeHTML(state)}</span><button type="button" class="button secondary small" data-discoverability-run="${escapeHTML(item.id)}">${audit ? 'Run again' : 'Run audit'}</button></div>
    </div>
    ${audit?.error ? `<p class="callout">DarkzSEO could not run${audit.errorCode || audit.error_code ? ` (${escapeHTML(audit.errorCode || audit.error_code)})` : ''}: ${escapeHTML(audit.error)}</p>` : ''}
    ${findings.length ? `<div class="discoverability-findings">${findings.map(finding => {
      const reviewStatus = finding.reviewStatus || finding.review_status || 'pending';
      return `<article class="discoverability-finding severity-${escapeHTML(String(finding.severity || 'info').toLowerCase())}" data-discoverability-finding="${escapeHTML(finding.id)}">
        <div class="discoverability-finding-heading"><span class="severity-badge">${escapeHTML(finding.severity)}</span><strong>${escapeHTML(finding.ruleId || finding.rule_id)}</strong><span class="review-state ${escapeHTML(reviewStatus)}">${escapeHTML(label(reviewStatus))}</span></div>
        <p>${escapeHTML(finding.message)}</p>
        ${finding.remediation ? `<small>${escapeHTML(finding.remediation)}</small>` : ''}
        ${finding.reviewReason || finding.review_reason ? `<small>Reviewer note: ${escapeHTML(finding.reviewReason || finding.review_reason)}</small>` : ''}
        <div class="discoverability-review-actions"><button type="button" class="text-button approve" data-discoverability-accept ${reviewStatus === 'accepted' ? 'disabled' : ''}>Keep as actionable</button><button type="button" class="text-button" data-discoverability-dismiss ${reviewStatus === 'dismissed' ? 'disabled' : ''}>Dismiss false positive</button></div>
      </article>`;
    }).join('')}</div>` : audit && audit.status !== 'unavailable' ? '<p class="empty-inline">No discoverability findings. The content package passed the configured advisory checks.</p>' : '<p class="empty-inline">Run DarkzSEO to create a versioned, reviewable audit for this production.</p>'}
  </section>`;
}

function renderSceneEditor(item, canReview = true) {
  const scenes = item.scenes || [];
  if (!scenes.length) return '';
  const verifiedSources = (item.provenance?.sources || []).filter(source => source.status === 'verified');
  const audio = item.assets?.audio || {};
  const intentionalSilence = audio.intentionalSilence === true;
  const narrationIssues = scenes.filter(scene => !['current', 'intentional_silence'].includes(scene.narrationStatus)).length;
  return `<section class="scene-repair-panel">
    <div class="panel-heading scene-heading">
      <div><p class="eyebrow">SCENE REPAIR STUDIO</p><h3>Repair the timeline, not the whole video</h3><p>Edit, replace, or regenerate one scene. Changes remain draft-only until the timeline is rebuilt and approved.</p></div>
      ${canReview ? `<button type="button" class="button primary small" data-rebuild-scenes="${escapeHTML(item.id)}">Rebuild final video</button>` : ''}
    </div>
    <div class="narration-recovery ${intentionalSilence ? 'intentional' : narrationIssues ? 'attention' : ''}">
      <div><p class="eyebrow">NARRATION RELIABILITY</p><strong>${intentionalSilence ? 'Intentional silence confirmed' : narrationIssues ? `${narrationIssues} scene${narrationIssues === 1 ? '' : 's'} need narration` : 'Narration evidence is current'}</strong>
      <p>${intentionalSilence ? escapeHTML(audio.silenceReason || '') : audio.error ? escapeHTML(audio.error) : 'Regenerate narration without replacing the scene visual. Approval remains blocked until audio is ready.'}</p>
      ${audio.provider ? `<span class="narration-evidence">${escapeHTML(audio.provider)}${audio.model ? ` · ${escapeHTML(audio.model)}` : ''}${audio.externalTaskId ? ` · task ${escapeHTML(audio.externalTaskId)}` : ''}</span>` : ''}</div>
      ${canReview ? intentionalSilence
        ? '<button type="button" class="button secondary small" data-require-narration>Require narration</button>'
        : '<button type="button" class="button secondary small" data-intentional-silence>Use intentional silence</button>' : ''}
    </div>
    <div class="scene-summary"><strong>${scenes.length} scenes</strong><span>${Math.round(scenes.reduce((sum, scene) => sum + Number(scene.duration || 0), 0))}s timeline</span><span>${scenes.filter(scene => scene.status !== 'ready').length} pending repairs</span></div>
    <div class="scene-list">
      ${scenes.map((scene, index) => {
        const disabled = !canReview || scene.locked;
        const sourceIds = new Set(scene.provenanceSourceIds || []);
        const preview = scene.assetUrl
          ? scene.assetType === 'video'
            ? `<video controls preload="metadata"><source src="${escapeHTML(scene.assetUrl)}"></video>`
            : `<img src="${escapeHTML(scene.assetUrl)}" alt="${escapeHTML(scene.label)} scene asset">`
          : '<div class="preview-placeholder">No scene asset</div>';
        return `<article class="scene-card ${scene.locked ? 'locked' : ''}" data-scene-card="${escapeHTML(scene.id)}">
          <div class="scene-card-top">
            <div class="scene-preview">${preview}<span class="scene-number">${index + 1}</span></div>
            <div class="scene-identity">
              <div class="scene-status-row">${statusChip(scene.status)} ${statusChip(`narration_${scene.narrationStatus || 'unavailable'}`)}<span>r${scene.revision}</span></div>
              <label><span>Scene label</span><input data-scene-field="label" maxlength="120" value="${escapeHTML(scene.label)}" ${disabled ? 'disabled' : ''}></label>
              <label><span>Duration</span><input data-scene-field="duration" type="number" min="0.1" max="600" step="0.001" value="${escapeHTML(scene.duration)}" ${disabled ? 'disabled' : ''}></label>
            </div>
          </div>
          <label><span>Narration</span><textarea data-scene-field="scriptText" rows="4" maxlength="10000" ${disabled ? 'disabled' : ''}>${escapeHTML(scene.scriptText)}</textarea></label>
          <label><span>Visual prompt</span><textarea data-scene-field="prompt" rows="3" maxlength="2000" ${disabled ? 'disabled' : ''}>${escapeHTML(scene.prompt)}</textarea></label>
          ${verifiedSources.length ? `<fieldset class="source-checklist scene-sources" ${disabled ? 'disabled' : ''}><legend>Verified evidence linked to this narration</legend>${verifiedSources.map(source => `<label><input type="checkbox" data-scene-source value="${escapeHTML(source.id)}" ${sourceIds.has(source.id) ? 'checked' : ''}> ${escapeHTML(source.title)}</label>`).join('')}</fieldset>` : ''}
          <div class="scene-options">
            <label class="toggle"><input type="checkbox" data-scene-factual checked ${disabled ? 'disabled' : ''}><span></span> Narration changes may contain factual claims</label>
            <span>Visual: ${escapeHTML(scene.provider || 'local')} ${scene.model ? `· ${escapeHTML(scene.model)}` : ''}</span>
          </div>
          <div class="scene-narration-evidence"><span>Narration: ${escapeHTML(scene.narrationProvider || 'not generated')}${scene.narrationModel ? ` · ${escapeHTML(scene.narrationModel)}` : ''}${scene.narrationTaskId ? ` · task ${escapeHTML(scene.narrationTaskId)}` : ''}</span>${scene.narrationError ? `<span class="danger-text">${escapeHTML(scene.narrationError)}</span>` : ''}</div>
          ${canReview ? `<div class="scene-actions">
            <button type="button" class="text-button" data-scene-move="up" ${disabled || index === 0 ? 'disabled' : ''}>↑ Earlier</button>
            <button type="button" class="text-button" data-scene-move="down" ${disabled || index === scenes.length - 1 ? 'disabled' : ''}>↓ Later</button>
            <button type="button" class="text-button approve" data-scene-save ${disabled ? 'disabled' : ''}>Save scene</button>
            <button type="button" class="text-button" data-scene-narration ${disabled ? 'disabled' : ''}>Regenerate narration only</button>
            <button type="button" class="text-button" data-scene-regenerate ${disabled ? 'disabled' : ''}>Regenerate scene</button>
            <label class="text-button upload-button ${disabled ? 'disabled' : ''}">Replace asset<input type="file" data-scene-upload accept="image/png,image/jpeg,image/webp,video/mp4" ${disabled ? 'disabled' : ''}></label>
            <button type="button" class="text-button" data-scene-lock>${scene.locked ? 'Unlock' : 'Lock'}</button>
          </div>` : ''}
        </article>`;
      }).join('')}
    </div>
  </section>`;
}

function renderShortsStudio(item) {
  if (!item.assets?.finalVideo?.path || item.assets.finalVideo.simulated) return '';
  const clips = item.shorts || [];
  const parentApproved = item.review_status === 'approved';
  return `<section class="shorts-studio">
    <div class="panel-heading shorts-heading">
      <div><p class="eyebrow">SHORTS REPURPOSING STUDIO</p><h3>Turn one production into vertical reach</h3><p>Create local 9:16 excerpts with mobile captions. Drafts inherit the source production's evidence and still require separate approval.</p></div>
      <button type="button" class="button secondary small" data-propose-shorts="${escapeHTML(item.id)}">${clips.length ? 'Refresh drafts' : 'Create 3 Short drafts'}</button>
    </div>
    <div class="shorts-evidence ${parentApproved ? 'ready' : ''}">
      <span>${parentApproved ? '✓ Source production approved' : 'Source approval required before scheduling'}</span>
      <span>${escapeHTML(item.provenance?.status === 'verified' ? 'Evidence verified' : item.provenance?.status === 'not_required' ? 'No factual claims declared' : 'Evidence review incomplete')}</span>
      <span>Local render · no new provider call</span>
    </div>
    ${clips.length ? `<div class="shorts-grid">${clips.map(clip => {
      const locked = ['scheduled', 'uploading', 'published', 'reconciliation_required'].includes(clip.status);
      const rendered = Boolean(clip.assetUrls?.video);
      return `<article class="short-card" data-short-card="${escapeHTML(clip.id)}">
        <div class="short-preview">${rendered
          ? `<video controls preload="metadata"><source src="${escapeHTML(clip.assetUrls.video)}" type="video/mp4"></video>`
          : `<div class="short-placeholder"><strong>9:16</strong><span>${escapeHTML(label(clip.layout))} layout</span></div>`}</div>
        <div class="short-editor">
          <div class="scene-status-row">${statusChip(clip.status)}<span>${Number(clip.duration || 0).toFixed(0)}s</span><span>${escapeHTML((clip.sourceSceneLabels || []).join(' + '))}</span></div>
          <label><span>Short title</span><input data-short-field="title" maxlength="100" value="${escapeHTML(clip.title)}" ${locked ? 'disabled' : ''}></label>
          <label><span>Description and parent-video CTA</span><textarea data-short-field="description" rows="3" maxlength="5000" ${locked ? 'disabled' : ''}>${escapeHTML(clip.description)}</textarea></label>
          <label><span>Tags</span><input data-short-field="tags" value="${escapeHTML((clip.tags || []).join(', '))}" ${locked ? 'disabled' : ''}></label>
          <div class="form-grid two">
            <label><span>Vertical layout</span><select data-short-field="layout" ${locked ? 'disabled' : ''}><option value="blur" ${clip.layout === 'blur' ? 'selected' : ''}>Blurred canvas</option><option value="crop" ${clip.layout === 'crop' ? 'selected' : ''}>Center crop</option><option value="stacked" ${clip.layout === 'stacked' ? 'selected' : ''}>Stacked focus</option></select></label>
            <label><span>Kinetic captions</span><select data-short-field="captionStyle" ${locked ? 'disabled' : ''}>${(item.captionStyles || [
              { id: 'kinetic-pop', name: 'Kinetic Pop (Shorts)' },
              { id: 'karaoke-bold', name: 'Karaoke Bold' },
              { id: 'clean-bottom', name: 'Clean Editorial' },
              { id: 'classic-srt', name: 'Classic SRT' }
            ]).map(style => `<option value="${escapeHTML(style.id)}" ${(clip.captionStyle || 'kinetic-pop') === style.id ? 'selected' : ''}>${escapeHTML(style.name)}</option>`).join('')}</select></label>
            <label><span>Publish time</span><input data-short-field="publishTime" type="datetime-local" value="${toLocalInput(clip.publishTime)}" ${locked ? 'disabled' : ''}></label>
            <label><span>Privacy</span><select data-short-field="privacyStatus" ${locked ? 'disabled' : ''}><option value="private" ${clip.privacyStatus === 'private' ? 'selected' : ''}>Private</option><option value="unlisted" ${clip.privacyStatus === 'unlisted' ? 'selected' : ''}>Unlisted</option><option value="public" ${clip.privacyStatus === 'public' ? 'selected' : ''}>Public</option></select></label>
          </div>
          <p class="short-rationale">${escapeHTML(clip.rationale || '')}${clip.error ? `<br><span class="danger-text">${escapeHTML(clip.error)}</span>` : ''}</p>
          ${clip.youtubeUrl ? `<a class="source-link" href="${escapeHTML(clip.youtubeUrl)}" target="_blank" rel="noopener">Open published Short ↗</a>` : ''}
          ${!locked ? `<div class="short-actions"><button type="button" class="text-button" data-short-save>Save draft</button><button type="button" class="button secondary small" data-short-render>${rendered ? 'Render again' : 'Render 9:16'}</button><button type="button" class="button primary small" data-short-approve ${!parentApproved || clip.status !== 'rendered' ? 'disabled' : ''} title="${!parentApproved ? 'Approve the source production first' : clip.status !== 'rendered' ? 'Render this Short first' : 'Confirm and schedule this Short'}">Approve &amp; schedule</button></div>` : ''}
        </div>
      </article>`;
    }).join('')}</div>` : '<p class="empty-inline">No Short drafts yet. Create three candidates from the current scene timeline without calling a paid provider.</p>'}
  </section>`;
}

function renderReviewChecks(checks = []) {
  if (!checks.length) return '<p class="empty-inline">No quality checks recorded.</p>';
  const passed = checks.filter(check => check.passed);
  const failed = checks.filter(check => !check.passed);
  const row = check => `
    <div class="review-check ${check.passed ? 'pass' : check.blocking === false ? 'warn' : 'fail'}">
      <span aria-hidden="true">${check.passed ? '✓' : '!'}</span>
      <div>${check.passed ? '<span class="sr-only">Passed. </span>' : `<strong>${check.blocking === false ? 'Advisory' : 'Failed'} · </strong>`}${escapeHTML(check.message || check.name || check.id)}</div>
    </div>`;
  const successes = passed.map(row).join('');
  return `<section class="review-checks">
    <h3>Quality checks <span>${qualityScore(checks)}%</span></h3>
    ${failed.map(row).join('')}
    ${passed.length > 4 ? `<details><summary>${passed.length} checks passed</summary>${successes}</details>` : successes}
  </section>`;
}

function activateReviewTabs(form, initialTab) {
  // Keep each editor mounted. The draft and approval handlers read fields across tabs.
  const tabs = Array.from(form.querySelectorAll('[role="tab"]'));
  function selectTab(selected) {
    tabs.forEach(tab => {
      const active = tab === selected;
      tab.tabIndex = active ? 0 : -1;
      tab.setAttribute('aria-selected', String(active));
      const panel = document.getElementById(tab.getAttribute('aria-controls'));
      if (!active && !panel.hidden) panel.querySelectorAll('video').forEach(video => video.pause());
      panel.hidden = !active;
    });
  }
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', event => {
      const index = {
        ArrowRight: (i + 1) % tabs.length, ArrowLeft: (i + tabs.length - 1) % tabs.length,
        Home: 0, End: tabs.length - 1
      }[event.key];
      if (index === undefined) return;
      event.preventDefault();
      selectTab(tabs[index]);
      tabs[index].focus();
    });
  });
  selectTab(tabs.find(tab => tab.id === initialTab) || tabs[0]);
}

async function openContent(productionId) {
  $('#loading').classList.add('active');
  try {
    const dialog = $('#content-dialog');
    const previous = dialog.open && $('#content-review-form');
    const workspace = ui.workspaceId;
    const item = await api(`/api/content/${encodeURIComponent(productionId)}`);
    if (workspace !== ui.workspaceId || (previous && (!dialog.open || !previous.isConnected))) return;
    const data = item.editorData || {};
    const title = data.title || item.seo?.title || item.script?.title || item.strategy?.topic || 'Untitled content';
    const description = data.description || item.seo?.description || '';
    const tags = data.tags || item.seo?.tags || [];
    const publishTime = item.schedule?.publish_time || data.publishTime || item.scheduled_publish_time;
    const canReview = item.schedule?.status !== 'published';
    const evidenceLocked = item.review_status === 'approved' || Boolean(item.schedule);
    const demo = ui.state?.system?.demoMode;
    const disconnected = ui.state?.system?.localOnlyMode || ui.state?.system?.setupRequired;
    // Without the scene worker, a still can share the thumbnail's existing asset URL.
    for (const scene of item.scenes || []) {
      if (!scene.assetUrl && scene.assetType === 'image' && scene.assetPath && scene.assetPath === item.assets?.thumbnail?.path) {
        scene.assetUrl = item.assetUrls.thumbnail;
      }
    }
    const experiment = data.packagingExperiment;
    const selectedTitleVariant = Number(data.selectedTitleVariant || 0);
    const selectedThumbnailVariant = Number(data.selectedThumbnailVariant || 0);
    const details = `
        <div class="content-layout">
          <div class="review-preview">
            <div class="preview">${item.assetUrls.video ? `
              <video controls preload="metadata" aria-label="Video preview" poster="${escapeHTML(item.assetUrls.thumbnail || '')}" src="${escapeHTML(item.assetUrls.video)}"></video>
              <div class="review-fallback" hidden>Preview unavailable <a download href="${escapeHTML(item.assetUrls.video)}">Download MP4</a></div>
            ` : item.assetUrls.thumbnail ? `<img src="${escapeHTML(item.assetUrls.thumbnail)}" alt="Generated thumbnail">` : '<div class="preview-placeholder">No playable preview was produced.</div>'}</div>
            ${renderReviewChecks(item.qualityChecks || [])}
            ${item.review_notes ? `<p class="review-notes">${escapeHTML(item.review_notes)}</p>` : ''}
          </div>
          <div class="editor">
            <label><span>Title</span><input name="title" maxlength="100" value="${escapeHTML(title)}" required></label>
            <label><span>Description</span><textarea name="description" rows="4">${escapeHTML(description)}</textarea></label>
            <label><span>Tags</span><input name="tags" value="${escapeHTML(tags.join(', '))}"></label>
            ${experiment ? `<section class="experiment-panel">
              <div><p class="eyebrow">APPROVED LEARNING EXPERIMENT</p><strong>${escapeHTML(experiment.hypothesis)}</strong><p>Choose the packaging to ship. Nothing changes on YouTube until this content is approved and published.</p></div>
              <label><span>Title variant</span><select name="selectedTitleVariant">${experiment.titleVariants.map((variant, index) => `<option value="${index}" data-title="${escapeHTML(variant.title)}" ${index === selectedTitleVariant ? 'selected' : ''}>${escapeHTML(variant.label)} — ${escapeHTML(variant.title)}</option>`).join('')}</select></label>
              <div class="experiment-thumbnails">${experiment.thumbnailVariants.map((variant, index) => `<label class="experiment-thumb ${index === selectedThumbnailVariant ? 'selected' : ''}"><input type="radio" name="selectedThumbnailVariant" value="${index}" ${index === selectedThumbnailVariant ? 'checked' : ''}><img src="${escapeHTML(item.assetUrls.experimentThumbnails?.[index] || '')}" alt="${escapeHTML(variant.label)} thumbnail variant"><span>${escapeHTML(variant.label)}</span></label>`).join('')}</div>
            </section>` : ''}
            <div class="form-grid two">
              <label><span>Publish time · local</span><input name="publishTime" type="datetime-local" value="${toLocalInput(publishTime)}"></label>
              <label><span>Privacy</span><select name="privacyStatus">${selectOptions([['private', 'Private'], ['unlisted', 'Unlisted'], ['public', 'Public']], data.privacyStatus || 'private')}</select></label>
            </div>
            <div class="review-confirmations">
              <label><input name="factChecked" type="checkbox" ${data.factChecked ? 'checked' : ''}> Facts and claims reviewed</label>
              <label><input name="rightsConfirmed" type="checkbox" ${data.rightsConfirmed ? 'checked' : ''}> Media rights confirmed</label>
            </div>
            ${item.schedule && !['published', 'uploading', 'uploaded', 'reconciliation_required'].includes(item.schedule.status) ? `<div class="form-actions">
              <button type="button" class="button secondary" data-reschedule-content="${escapeHTML(item.id)}" ${demo ? 'disabled' : ''}>Reschedule</button>
              <button type="button" class="button secondary" data-publish-now-content="${escapeHTML(item.id)}" ${demo ? 'disabled' : ''}>Publish now</button>
              <button type="button" class="button danger" data-delete-schedule="${escapeHTML(item.id)}" ${demo ? 'disabled' : ''}>Delete schedule</button>
            </div>` : ''}
          </div>
        </div>
        <footer class="review-actions">
          ${canReview ? `
            <button type="button" class="button danger" data-reject-content="${escapeHTML(item.id)}">Reject</button>
            <button type="button" class="button ghost" data-retry-content="${escapeHTML(item.id)}" ${demo ? 'disabled' : ''}>Regenerate</button>
            <button type="button" class="button secondary" data-save-content="${escapeHTML(item.id)}">Save draft</button>
            ${item.schedule ? '' : `<button type="button" class="button primary" data-approve-content="${escapeHTML(item.id)}" ${demo || disconnected ? 'disabled' : ''}>Approve &amp; schedule</button>`}
          ` : `<a class="button secondary" href="${escapeHTML(item.schedule?.youtube_url || '#')}" target="_blank" rel="noopener">Open on YouTube</a>`}
        </footer>`;

    const sections = [
      ['details', 'Details', details],
      ['scenes', 'Scenes', renderSceneEditor(item, canReview)],
      ['evidence', 'Evidence', renderProvenanceEditor(item.provenance, !evidenceLocked, item.channelMadeForKids)],
      ['shorts', 'Shorts', renderShortsStudio(item)],
      ['packaging', 'Packaging', renderFeedSimulatorPanel(item) + renderDiscoverabilityPanel(item)],
      ['distribution', 'Distribution', renderLocalizationPanel(item) + renderExportPackPanel(item) + renderRunReceiptPanel(item)]
    ].filter(([, , content]) => content);
    const sameItem = previous && previous.dataset.productionId === item.id && previous.dataset.workspace === (item.workspaceId || '');
    const lastTab = sameItem && previous.querySelector('[aria-selected="true"][role="tab"]')?.id;
    const scrollTop = sameItem && previous.querySelector('.review-pane:not([hidden])')?.scrollTop;
    $('#content-detail').innerHTML = `
      <div class="dialog-heading">
        <div>
          <div class="review-caption">Review studio ${statusChip(item.schedule?.status || item.review_status || item.status)} ${demo ? '<span>Demo · Publishing disabled</span>' : ''}</div>
          <h2 id="review-title">${escapeHTML(title)}</h2>
        </div>
        <button type="button" class="close-button" aria-label="Close review" data-close>×</button>
      </div>
      <form id="content-review-form" data-production-id="${escapeHTML(item.id)}" data-workspace="${escapeHTML(item.workspaceId)}" data-evidence-locked="${evidenceLocked}">
        <div class="review-tabs" role="tablist" aria-label="Review tools">
          ${sections.map(([key, name]) => `<button type="button" role="tab" id="review-tab-${key}" aria-controls="review-${key}">${name}</button>`).join('')}
        </div>
        ${sections.map(([key, , content]) => `<div id="review-${key}" class="review-pane" role="tabpanel" aria-labelledby="review-tab-${key}" hidden>${content}</div>`).join('')}
      </form>`;
    const form = $('#content-review-form');
    activateReviewTabs(form, lastTab);
    const video = form.querySelector('.preview video');
    video?.addEventListener('error', () => {
      video.controls = false;
      form.querySelector('.review-fallback').hidden = false;
    });
    if (sameItem) {
      // Preserve unsaved copy when another tool refreshes this review. Rights,
      // approvals and other gates always come from the new server response.
      if (canReview && lastTab !== 'review-tab-details') {
        for (const name of ['title', 'description', 'tags']) {
          const old = previous.elements[name];
          const field = form.elements[name];
          if (old.value !== old.defaultValue && old.defaultValue === field.defaultValue) field.value = old.value;
        }
      }
      form.querySelector('[role="tab"][aria-selected="true"]').focus({ preventScroll: true });
      form.querySelector('.review-pane:not([hidden])').scrollTop = scrollTop;
    } else {
      ui.lastFeedPreview = null;
      ui.lastReceipt = null;
      ui.lastExportPack = null;
    }
    if (!canReview) form.querySelectorAll('#review-details input, #review-details select, #review-details textarea').forEach(input => { input.disabled = true; });
    dialog.setAttribute('aria-labelledby', 'review-title');
    dialog.onclose = () => dialog.querySelectorAll('video').forEach(video => video.pause());
    if (!dialog.open) dialog.showModal();
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    $('#loading').classList.remove('active');
  }
}

function toLocalInput(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const offset = date.getTimezoneOffset() * 60000;
  return escapeHTML(new Date(date.getTime() - offset).toISOString().slice(0, 16));
}

function contentFormData() {
  const form = $('#content-review-form');
  const values = Object.fromEntries(new FormData(form));
  return {
    title: values.title,
    description: values.description,
    tags: values.tags,
    publishTime: values.publishTime ? new Date(values.publishTime).toISOString() : undefined,
    privacyStatus: values.privacyStatus,
    selectedTitleVariant: values.selectedTitleVariant,
    selectedThumbnailVariant: values.selectedThumbnailVariant,
    factChecked: form.elements.factChecked?.checked || false,
    rightsConfirmed: form.elements.rightsConfirmed?.checked || false
  };
}

function sceneFormData(card) {
  return {
    label: card.querySelector('[data-scene-field="label"]').value,
    duration: Number(card.querySelector('[data-scene-field="duration"]').value),
    scriptText: card.querySelector('[data-scene-field="scriptText"]').value,
    prompt: card.querySelector('[data-scene-field="prompt"]').value,
    provenanceSourceIds: Array.from(card.querySelectorAll('[data-scene-source]:checked')).map(input => input.value),
    factualChange: card.querySelector('[data-scene-factual]')?.checked !== false
  };
}

function shortFormData(card) {
  const publishTime = card.querySelector('[data-short-field="publishTime"]')?.value;
  return {
    title: card.querySelector('[data-short-field="title"]')?.value,
    description: card.querySelector('[data-short-field="description"]')?.value,
    tags: card.querySelector('[data-short-field="tags"]')?.value,
    layout: card.querySelector('[data-short-field="layout"]')?.value,
    captionStyle: card.querySelector('[data-short-field="captionStyle"]')?.value,
    publishTime: publishTime ? new Date(publishTime).toISOString() : undefined,
    privacyStatus: card.querySelector('[data-short-field="privacyStatus"]')?.value
  };
}

async function refreshContentDialog(productionId, message) {
  if (message) showToast(message);
  const form = $('#content-review-form');
  await refreshDashboard(true);
  if (form?.isConnected && form.dataset.productionId === productionId && $('#content-dialog').open) {
    await openContent(productionId);
  }
}

async function uploadSceneAsset(productionId, sceneId, file) {
  if (!confirm('Confirm you own or have permission to use this replacement asset.')) return;
  const synthetic = confirm('Does this replacement contain realistic altered or synthetic media that should be disclosed to YouTube?');
  $('#loading').classList.add('active');
  try {
    await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/asset`, {
      method: 'PUT',
      body: file,
      headers: {
        'Content-Type': file.type,
        'x-file-name': file.name,
        'x-rights-confirmed': 'true',
        'x-synthetic-media': String(synthetic)
      }
    });
    await refreshContentDialog(productionId, 'Scene asset replaced. Rebuild before approval.');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    $('#loading').classList.remove('active');
  }
}

function provenanceFormData() {
  const sources = $$('[data-provenance-source]').map(item => ({
    id: item.dataset.id,
    url: item.querySelector('[data-field="url"]').value,
    title: item.querySelector('[data-field="title"]').value,
    publisher: item.querySelector('[data-field="publisher"]').value,
    sourceType: item.querySelector('[data-field="sourceType"]').value,
    status: item.querySelector('[data-field="status"]').value,
    notes: item.querySelector('[data-field="notes"]').value,
    publishedAt: item.dataset.publishedAt || null,
    accessedAt: item.dataset.accessedAt || null
  }));
  const claims = $$('[data-provenance-claim]').map(item => ({
    id: item.dataset.id,
    text: item.querySelector('[data-field="text"]').value,
    riskLevel: item.querySelector('[data-field="riskLevel"]').value,
    status: item.querySelector('[data-field="status"]').value,
    notes: item.querySelector('[data-field="notes"]').value,
    sourceIds: [...item.querySelectorAll('[data-claim-source]:checked')].map(input => input.dataset.claimSource)
  }));
  return {
    sources,
    claims,
    containsSyntheticMedia: $('#contains-synthetic-media')?.checked || false,
    madeForKids: $('#made-for-kids')?.checked
  };
}

function clientId(prefix) {
  const uuid = globalThis.crypto?.randomUUID?.() || `${Date.now()}_${Math.random().toString(16).slice(2)}`;
  return `${prefix}_${uuid}`;
}

function currentSourceOptions() {
  return $$('[data-provenance-source]').map(item => ({
    id: item.dataset.id,
    title: item.querySelector('[data-field="title"]').value || item.querySelector('[data-field="url"]').value || 'New source'
  }));
}

async function persistProvenance(productionId, successMessage = null) {
  $('#loading').classList.add('active');
  try {
    const result = await api(`/api/content/${encodeURIComponent(productionId)}/provenance`, {
      method: 'PUT',
      body: JSON.stringify(provenanceFormData())
    });
    if (successMessage) await refreshContentDialog(productionId, successMessage);
    return result;
  } catch (error) {
    showToast(error.message, 'error');
    throw error;
  } finally {
    $('#loading').classList.remove('active');
  }
}

async function mutate(url, method, body, successMessage) {
  $('#loading').classList.add('active');
  try {
    const result = await api(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    showToast(successMessage);
    await refreshDashboard(true);
    return result;
  } catch (error) {
    const failures = error.data?.quality?.blockingFailures;
    showToast(failures ? `${error.message}: ${failures.join(', ')}` : error.message, 'error');
    throw error;
  } finally {
    $('#loading').classList.remove('active');
  }
}

document.addEventListener('click', async event => {
  const nav = event.target.closest('[data-view]');
  if (nav) return switchView(nav.dataset.view);
  const go = event.target.closest('[data-go]');
  if (go) {
    event.preventDefault();
    const { go: view, filter } = go.dataset;
    if (view === 'calendar' && ui.calendarDay !== null) {
      ui.calendarDay = null;
      renderCalendar(ui.state.schedule);
    }
    if (filter && view === 'pipeline') {
      $('#pipeline-filter').value = filter;
      $('#pipeline-search').value = '';
      renderPipeline(ui.state?.pipeline || []);
    } else if (filter && view === 'radar') {
      $('#radar-filter').value = filter;
      renderRadar(ui.state?.opportunities || []);
    }
    return switchView(view);
  }
  if (event.target.closest('[data-close]')) return event.target.closest('dialog').close();

  const open = event.target.closest('[data-open-content]');
  if (open) return openContent(open.dataset.openContent);

  const review = event.target.closest('[data-review-script]');
  if (review) return openScriptReview(review.dataset.reviewScript);

  const cancel = event.target.closest('[data-cancel-job]');
  if (cancel && confirm('Cancel this generation job after its current stage?')) {
    await mutate(`/api/jobs/${encodeURIComponent(cancel.dataset.cancelJob)}/cancel`, 'POST', {}, 'Cancellation requested.').catch(() => {});
  }

  const idea = event.target.closest('[data-generate-idea]');
  if (idea) {
    await mutate(`/api/ideas/${encodeURIComponent(idea.dataset.generateIdea)}/generate`, 'POST', { length: 'medium' }, 'Idea queued for generation.').catch(() => {});
  }

  const resume = event.target.closest('[data-resume-job]');
  if (resume) {
    const jobId = resume.dataset.resumeJob;
    const select = $$('[data-resume-stage-for]').find(item => item.dataset.resumeStageFor === jobId);
    const stage = select?.value;
    if (confirm(`Resume this job from ${label(stage)}? Later checkpoints will be regenerated.`)) {
      await mutate(`/api/jobs/${encodeURIComponent(jobId)}/resume`, 'POST', { stage }, `Generation resumed from ${label(stage)}.`).catch(() => {});
    }
  }

  const learning = event.target.closest('[data-learning-action]');
  if (learning) {
    const action = learning.dataset.learningAction;
    const id = learning.dataset.learningId;
    const message = action === 'approve'
      ? 'Learning approved for future autonomous plans.'
      : 'Learning rejected and excluded from future plans.';
    await mutate(`/api/learning/recommendations/${encodeURIComponent(id)}/${action}`, 'POST', {}, message).catch(() => {});
  }

  const experiment = event.target.closest('[data-experiment-action]');
  if (experiment) {
    const action = experiment.dataset.experimentAction;
    const id = experiment.dataset.experimentId;
    const prompts = {
      approve: 'Approve this complete experiment plan? This does not change YouTube yet.',
      start: 'Start this live test? YouTube Automation Agent will rotate only the approved arms and restore the control before asking you to adopt a winner.',
      adopt: 'Adopt the evidence-backed winner on YouTube and approve its learning for future plans?',
      cancel: 'Cancel this experiment and restore the control title and thumbnail?'
    };
    if (prompts[action] && !confirm(prompts[action])) return;
    const messages = {
      approve: 'Experiment plan approved.',
      start: 'Controlled experiment started.',
      refresh: 'Experiment evidence refreshed.',
      adopt: 'Winner adopted and approved for future planning.',
      cancel: 'Experiment cancelled and control restored.'
    };
    await mutate(`/api/experiments/${encodeURIComponent(id)}/${action}`, 'POST', prompts[action] ? { confirmed: true } : {}, messages[action]).catch(() => {});
  }

  const refreshRetention = event.target.closest('#refresh-retention-button');
  if (refreshRetention?.dataset.videoId) {
    refreshRetention.disabled = true;
    try {
      await api(`/api/retention/${encodeURIComponent(refreshRetention.dataset.videoId)}/refresh`, {
        method: 'POST',
        body: JSON.stringify({ measurementWindow: refreshRetention.dataset.measurementWindow || 'rolling' })
      });
      showToast('Retention curve refreshed from YouTube Analytics.');
      await refreshDashboard(true);
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      refreshRetention.disabled = false;
    }
  }

  const syncEngagement = event.target.closest('#engagement-sync-button');
  if (syncEngagement?.dataset.videoId) {
    syncEngagement.disabled = true;
    try {
      await mutate(`/api/engagement/${encodeURIComponent(syncEngagement.dataset.videoId)}/sync`, 'POST', { analyze: true }, 'Comments synced from YouTube.');
      ui.engagementDetail = null;
      renderEngagement(ui.state?.engagement || {});
    } catch (_error) { /* toast shown */ } finally {
      syncEngagement.disabled = false;
    }
  }

  const draftEngagement = event.target.closest('#engagement-draft-button');
  if (draftEngagement?.dataset.videoId) {
    draftEngagement.disabled = true;
    try {
      await mutate(`/api/engagement/${encodeURIComponent(draftEngagement.dataset.videoId)}/draft-replies`, 'POST', {}, 'Reply drafts created for review.');
      ui.engagementDetail = null;
      renderEngagement(ui.state?.engagement || {});
    } catch (_error) { /* toast shown */ } finally {
      draftEngagement.disabled = false;
    }
  }

  const replySave = event.target.closest('[data-reply-save]');
  if (replySave) {
    const card = replySave.closest('[data-reply-card]');
    const text = card?.querySelector('[data-reply-text]')?.value || '';
    await mutate(`/api/engagement/replies/${encodeURIComponent(replySave.dataset.replySave)}`, 'PATCH', { editedText: text }, 'Reply draft updated.').catch(() => {});
    ui.engagementDetail = null;
    renderEngagement(ui.state?.engagement || {});
  }

  const replyDiscard = event.target.closest('[data-reply-discard]');
  if (replyDiscard) {
    await mutate(`/api/engagement/replies/${encodeURIComponent(replyDiscard.dataset.replyDiscard)}`, 'PATCH', { discard: true }, 'Reply draft discarded.').catch(() => {});
    ui.engagementDetail = null;
    renderEngagement(ui.state?.engagement || {});
  }

  const replyApprove = event.target.closest('[data-reply-approve]');
  if (replyApprove) {
    const card = replyApprove.closest('[data-reply-card]');
    const text = card?.querySelector('[data-reply-text]')?.value || '';
    if (!text.trim()) return showToast('Reply text is empty.', 'error');
    if (confirm(`Post this reply to YouTube?\n\n${text}`)) {
      await mutate(`/api/engagement/replies/${encodeURIComponent(replyApprove.dataset.replyApprove)}/approve`, 'POST', { confirmed: true, editedText: text }, 'Reply posted to YouTube.').catch(() => {});
      ui.engagementDetail = null;
      renderEngagement(ui.state?.engagement || {});
    }
  }

  const proposeShorts = event.target.closest('[data-propose-shorts]');
  if (proposeShorts) {
    const productionId = proposeShorts.dataset.proposeShorts;
    const replacing = Boolean(document.querySelector('[data-short-card]'));
    if (replacing && !confirm('Replace the current editable Short drafts? Rendered draft files will remain on disk but their manifest will be replaced.')) return;
    try {
      await api(`/api/content/${encodeURIComponent(productionId)}/shorts/propose`, {
        method: 'POST', body: JSON.stringify({ count: 3, replace: replacing })
      });
      await refreshContentDialog(productionId, 'Three local Short drafts created from the current scene timeline.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const discoverabilityRun = event.target.closest('[data-discoverability-run]');
  if (discoverabilityRun) {
    const productionId = discoverabilityRun.dataset.discoverabilityRun;
    try {
      await api(`/api/content/${encodeURIComponent(productionId)}/discoverability/run`, {
        method: 'POST', body: JSON.stringify({ platform: 'youtube' })
      });
      await refreshContentDialog(productionId, 'Discoverability preflight refreshed. Findings remain advisory until reviewed.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const discoverabilityReview = event.target.closest('[data-discoverability-accept], [data-discoverability-dismiss]');
  if (discoverabilityReview) {
    const card = discoverabilityReview.closest('[data-discoverability-finding]');
    const productionId = $('#content-review-form')?.dataset.productionId;
    if (!card || !productionId) return;
    const status = discoverabilityReview.matches('[data-discoverability-dismiss]') ? 'dismissed' : 'accepted';
    const reason = status === 'dismissed'
      ? (prompt('Why is this finding a false positive? The reason will be retained on future matching audits.') || '')
      : '';
    if (status === 'dismissed' && !reason) return;
    try {
      await api(`/api/discoverability/findings/${encodeURIComponent(card.dataset.discoverabilityFinding)}`, {
        method: 'PATCH', body: JSON.stringify({ status, reason })
      });
      await refreshContentDialog(productionId, status === 'dismissed' ? 'Finding dismissed with reviewer evidence.' : 'Finding kept as an actionable recommendation.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const shortAction = event.target.closest('[data-short-save], [data-short-render], [data-short-approve]');
  if (shortAction) {
    const card = shortAction.closest('[data-short-card]');
    const productionId = $('#content-review-form')?.dataset.productionId;
    const clipId = card?.dataset.shortCard;
    if (!productionId || !clipId) return;
    try {
      const values = shortFormData(card);
      await api(`/api/content/${encodeURIComponent(productionId)}/shorts/${encodeURIComponent(clipId)}`, {
        method: 'PATCH', body: JSON.stringify(values)
      });
      if (shortAction.matches('[data-short-save]')) {
        await refreshContentDialog(productionId, 'Short draft saved.');
        return;
      }
      if (shortAction.matches('[data-short-render]')) {
        await api(`/api/content/${encodeURIComponent(productionId)}/shorts/${encodeURIComponent(clipId)}/render`, {
          method: 'POST', body: '{}'
        });
        await refreshContentDialog(productionId, 'Vertical Short rendered locally with mobile captions.');
        return;
      }
      if (!confirm('Confirm the inherited evidence, media rights, privacy, and publish time for this Short?')) return;
      await api(`/api/content/${encodeURIComponent(productionId)}/shorts/${encodeURIComponent(clipId)}/approve`, {
        method: 'POST', body: JSON.stringify({ ...values, confirmed: true })
      });
      await refreshContentDialog(productionId, 'Short approved and added to the publishing schedule.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const sceneButton = event.target.closest('[data-scene-save], [data-scene-narration], [data-scene-regenerate], [data-scene-lock], [data-scene-move]');
  if (sceneButton) {
    const card = sceneButton.closest('[data-scene-card]');
    const productionId = $('#content-review-form')?.dataset.productionId;
    const sceneId = card?.dataset.sceneCard;
    if (!productionId || !sceneId) return;
    try {
      if (sceneButton.matches('[data-scene-lock]')) {
        await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}`, {
          method: 'PATCH', body: JSON.stringify({ locked: !card.classList.contains('locked') })
        });
        await refreshContentDialog(productionId, card.classList.contains('locked') ? 'Scene unlocked.' : 'Scene locked.');
        return;
      }
      if (sceneButton.matches('[data-scene-move]')) {
        const cards = $$('[data-scene-card]');
        const index = cards.indexOf(card);
        const target = sceneButton.dataset.sceneMove === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= cards.length) return;
        const ids = cards.map(item => item.dataset.sceneCard);
        [ids[index], ids[target]] = [ids[target], ids[index]];
        await api(`/api/content/${encodeURIComponent(productionId)}/scenes/reorder`, {
          method: 'POST', body: JSON.stringify({ sceneIds: ids })
        });
        await refreshContentDialog(productionId, 'Timeline order updated. Rebuild before approval.');
        return;
      }
      await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}`, {
        method: 'PATCH', body: JSON.stringify(sceneFormData(card))
      });
      if (sceneButton.matches('[data-scene-save]')) {
        await refreshContentDialog(productionId, 'Scene draft saved.');
        return;
      }
      if (sceneButton.matches('[data-scene-narration]')) {
        if (!confirm('Regenerate narration for only this scene? This may consume TTS provider credits; the provider invoice is authoritative.')) return;
        await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/narration`, {
          method: 'POST', body: JSON.stringify({ confirmCost: true })
        });
        await refreshContentDialog(productionId, 'Scene narration regenerated. Rebuild the final video when every narration segment is ready.');
        return;
      }
      const estimate = await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/estimate`);
      const message = estimate.paid
        ? `Regenerate only this scene with ${estimate.provider} (${estimate.generatedSeconds}s). This consumes provider credits; the provider invoice is authoritative. Continue?`
        : estimate.localSlide
          ? 'Recreate the local slide from the label and narration? If the narration changed, this also requests a new voice track and may use provider credits.'
          : 'Regenerate this scene? Image and narration requests may consume provider credits.';
      if (!confirm(message)) return;
      await api(`/api/content/${encodeURIComponent(productionId)}/scenes/${encodeURIComponent(sceneId)}/regenerate`, {
        method: 'POST', body: JSON.stringify({ confirmPaid: estimate.paid })
      });
      await refreshContentDialog(productionId, 'Scene regenerated. Rebuild the final video when the timeline is ready.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const silenceAction = event.target.closest('[data-intentional-silence], [data-require-narration]');
  if (silenceAction) {
    const productionId = $('#content-review-form')?.dataset.productionId;
    if (!productionId) return;
    const enabled = silenceAction.matches('[data-intentional-silence]');
    let reason = '';
    if (enabled) {
      reason = prompt('Why is this production intentionally silent? This reason is stored with the approval evidence.') || '';
      if (!reason) return;
      if (!confirm('Confirm that this production is intentionally silent. Captions and visuals will remain, and approval will record this override.')) return;
    } else if (!confirm('Require narration again? Approval will be blocked until missing scene narration is regenerated and the video is rebuilt.')) {
      return;
    }
    try {
      await api(`/api/content/${encodeURIComponent(productionId)}/narration/silence`, {
        method: 'POST', body: JSON.stringify({ enabled, confirmed: enabled, reason })
      });
      await refreshContentDialog(productionId, enabled ? 'Intentional silence recorded. Rebuild before approval.' : 'Narration is required again.');
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }

  const rebuildScenes = event.target.closest('[data-rebuild-scenes]');
  if (rebuildScenes) {
    const productionId = rebuildScenes.dataset.rebuildScenes;
    if (confirm('Rebuild a new final MP4 from the current scene timeline? The previous final video will be preserved.')) {
      try {
        await api(`/api/content/${encodeURIComponent(productionId)}/scenes/rebuild`, { method: 'POST', body: '{}' });
        await refreshContentDialog(productionId, 'Final video rebuilt from the repaired timeline. Review it before approval.');
      } catch (error) {
        showToast(error.message, 'error');
      }
    }
    return;
  }

  const addSource = event.target.closest('[data-add-provenance-source]');
  if (addSource) {
    const list = $('#provenance-sources');
    list.querySelector('.empty-inline')?.remove();
    list.insertAdjacentHTML('beforeend', renderSourceEditor({ id: clientId('source') }));
    return;
  }

  const addClaim = event.target.closest('[data-add-provenance-claim]');
  if (addClaim) {
    const list = $('#provenance-claims');
    list.querySelector('.empty-inline')?.remove();
    list.insertAdjacentHTML('beforeend', renderClaimEditor({ id: clientId('claim') }, currentSourceOptions()));
    return;
  }

  const removeProvenance = event.target.closest('[data-remove-provenance]');
  if (removeProvenance) {
    removeProvenance.closest('.provenance-item')?.remove();
    return;
  }

  const saveProvenance = event.target.closest('[data-save-provenance]');
  if (saveProvenance) {
    const productionId = $('#content-review-form')?.dataset.productionId;
    if (productionId) await persistProvenance(productionId, 'Evidence review saved.').catch(() => {});
    return;
  }

  const save = event.target.closest('[data-save-content]');
  if (save) {
    try {
      if ($('#content-review-form').dataset.evidenceLocked !== 'true') await persistProvenance(save.dataset.saveContent);
      await mutate(`/api/content/${encodeURIComponent(save.dataset.saveContent)}`, 'PATCH', contentFormData(), 'Draft saved.');
    } catch (_error) { /* toast already shown */ }
  }

  const approve = event.target.closest('[data-approve-content]');
  if (approve) {
    try {
      if ($('#content-review-form').dataset.evidenceLocked !== 'true') await persistProvenance(approve.dataset.approveContent);
      await mutate(`/api/content/${encodeURIComponent(approve.dataset.approveContent)}/approve`, 'POST', contentFormData(), 'Content approved and scheduled.');
      $('#content-dialog').close();
    } catch (_error) { /* toast already shown */ }
  }

  const reschedule = event.target.closest('[data-reschedule-content]');
  if (reschedule) {
    const publishTime = contentFormData().publishTime;
    if (!publishTime) return showToast('Choose a future publish time first.', 'error');
    try {
      await mutate(`/api/content/${encodeURIComponent(reschedule.dataset.rescheduleContent)}/schedule`, 'PATCH', { publishTime }, 'Content rescheduled.');
      await openContent(reschedule.dataset.rescheduleContent);
    } catch (_error) { /* toast already shown */ }
    return;
  }

  const publishNow = event.target.closest('[data-publish-now-content]');
  if (publishNow) {
    if (!confirm('Publish this video to YouTube now using the selected privacy setting?')) return;
    try {
      await mutate(`/api/content/${encodeURIComponent(publishNow.dataset.publishNowContent)}/publish-now`, 'POST', {}, 'Content published.');
      $('#content-dialog').close();
    } catch (_error) { /* toast already shown */ }
    return;
  }

  const deleteSchedule = event.target.closest('[data-delete-schedule]');
  if (deleteSchedule) {
    if (!confirm('Delete this schedule entry? The generated content and assets will be kept.')) return;
    try {
      await mutate(`/api/content/${encodeURIComponent(deleteSchedule.dataset.deleteSchedule)}/schedule`, 'DELETE', undefined, 'Schedule deleted; generated content was kept.');
      await openContent(deleteSchedule.dataset.deleteSchedule);
    } catch (_error) { /* toast already shown */ }
    return;
  }

  const reject = event.target.closest('[data-reject-content]');
  if (reject) {
    const notes = prompt('Why are you rejecting this content?', 'Needs a different angle');
    if (notes !== null) {
      await mutate(`/api/content/${encodeURIComponent(reject.dataset.rejectContent)}/reject`, 'POST', { notes }, 'Content rejected.').catch(() => {});
      $('#content-dialog').close();
    }
  }

  const retry = event.target.closest('[data-retry-content]');
  if (retry && confirm('Generate a fresh version using the same topic?')) {
    await mutate(`/api/content/${encodeURIComponent(retry.dataset.retryContent)}/retry`, 'POST', {}, 'Regeneration started.').catch(() => {});
    $('#content-dialog').close();
  }
});

document.addEventListener('change', event => {
  if (event.target.matches('#retention-snapshot-select')) {
    ui.retentionSnapshotId = event.target.value;
    renderRetention(ui.state?.learning?.retention || {});
  }
  if (event.target.matches('#engagement-video-select')) {
    ui.engagementVideoId = event.target.value;
    ui.engagementDetail = null;
    renderEngagement(ui.state?.engagement || {});
  }
  if (event.target.matches('[name="selectedTitleVariant"]')) {
    const title = event.target.selectedOptions[0]?.dataset.title;
    const input = $('#content-review-form [name="title"]');
    if (title && input) input.value = title;
  }
  if (event.target.matches('[data-scene-upload]')) {
    const file = event.target.files?.[0];
    const card = event.target.closest('[data-scene-card]');
    const productionId = $('#content-review-form')?.dataset.productionId;
    if (file && card && productionId) {
      uploadSceneAsset(productionId, card.dataset.sceneCard, file);
    }
  }
});

function updateScriptLength() {
  const words = $$('#script-form textarea').map(node => node.value.trim()).join(' ').split(/\s+/).filter(Boolean).length;
  const seconds = Math.round(words * 60 / 140);
  $('#script-length').textContent = words + ' words · about ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

function openScriptReview(id) {
  const job = ui.state.jobs.find(item => item.id === id);
  const script = job?.checkpoints?.find(item => item.stage === 'script')?.artifact;
  if (!script || job.status !== 'awaiting_script') return showToast('Refresh Overview to see the current script.', 'error');
  const form = $('#script-form');
  form.dataset.jobId = id;
  form.dataset.reviewId = job.details.reviewId;
  form.elements.title.value = script.title;
  form.elements.hook.value = script.hook.text;
  form.elements.introduction.value = script.introduction?.topicIntro || '';
  form.elements.conclusion.value = script.conclusion?.finalThought || '';
  form.elements.cta.value = script.callToAction?.subscribe || '';
  $('#script-sections').innerHTML = script.mainContent.sections.map((section, i) =>
    '<section><label><span>Section ' + (i + 1) + '</span><input required maxlength="200" value="' + escapeHTML(section.title) + '"></label>' +
    '<label><span>Narration</span><textarea required maxlength="8000" rows="5">' + escapeHTML(section.content.join(' ')) + '</textarea></label></section>'
  ).join('');
  const sources = job.details.strategyContext?.researchSources || [];
  const claims = script.claims || [];
  $('#script-sources').hidden = !sources.length && !claims.length;
  $('#script-sources div').innerHTML = sources.map(source => '<p>' + escapeHTML(source.title) + ' · ' + escapeHTML(source.url) + '</p>').join('') +
    claims.map(claim => '<p>Check · ' + escapeHTML(claim.text) + '</p>').join('');
  updateScriptLength();
  $('#script-dialog').showModal();
  $('#script-dialog').scrollTop = 0;
}

$('#script-form').addEventListener('input', updateScriptLength);
$('#script-form').addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector('[type=submit]');
  if (submit.disabled) return;
  const payload = {
    ...Object.fromEntries(new FormData(form)),
    reviewId: form.dataset.reviewId,
    sections: $$('#script-sections section').map(section => ({
      title: section.querySelector('input').value, content: section.querySelector('textarea').value
    }))
  };
  submit.disabled = true;
  try {
    await mutate('/api/jobs/' + encodeURIComponent(form.dataset.jobId) + '/approve-script', 'POST', payload, 'Script approved. Rendering started.');
    $('#script-dialog').close();
  } catch (_error) { /* toast already shown */ }
  finally { submit.disabled = false; }
});

const storyboard = $('#storyboard-form');
const preview = $('#storyboard-preview');
const download = $('#storyboard-download');
let renderController;

function resetStoryboardPreview() {
  renderController?.abort();
  renderController = null;
  preview.pause();
  if (download.hasAttribute('href')) URL.revokeObjectURL(download.href);
  download.removeAttribute('href');
  preview.removeAttribute('src');
  preview.load();
  preview.classList.add('hidden');
  download.classList.add('hidden');
  $('#storyboard-status').textContent = '';
  storyboard.querySelector('button').classList.remove('hidden');
  storyboard.querySelector('button').disabled = false;
}

function setCreationMode(id) {
  for (const button of $$('.creation-modes button')) {
    const formId = button.getAttribute('aria-controls');
    button.setAttribute('aria-pressed', String(id === formId));
    document.getElementById(formId).classList.toggle('hidden', id !== formId);
  }
  if (id !== storyboard.id) preview.pause();
}

for (const button of $$('.creation-modes button')) {
  button.addEventListener('click', () => setCreationMode(button.getAttribute('aria-controls')));
}
$('#start-storyboard').addEventListener('click', () => $('#generate-button').click());
$('#generate-dialog').addEventListener('close', resetStoryboardPreview);
storyboard.addEventListener('input', resetStoryboardPreview);
storyboard.addEventListener('submit', async event => {
  event.preventDefault();
  const button = storyboard.querySelector('button');
  if (button.disabled) return;
  const controller = new AbortController();
  renderController = controller;
  button.disabled = true;
  const status = $('#storyboard-status');
  status.textContent = 'Rendering locally…';
  try {
    const blob = await api('/api/storyboard', {
      method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(storyboard))),
      signal: controller.signal, download: true
    });
    if (controller.signal.aborted) return;
    preview.src = download.href = URL.createObjectURL(blob);
    preview.classList.remove('hidden');
    download.classList.remove('hidden');
    button.classList.add('hidden');
    status.textContent = 'Ready · ' + (blob.size / 1048576).toFixed(1) + ' MB';
    if (!storyboard.classList.contains('hidden')) download.focus();
  } catch (error) {
    if (controller.signal.aborted) return;
    button.disabled = false;
    status.textContent = error.message;
  }
});

$('#generate-button').addEventListener('click', () => {
  const form = $('#generate-form');
  const settings = ui.state?.settings || {};
  if (!form.dataset.dirty && settings.default_caption_style) {
    form.elements.captionStyle.value = settings.default_caption_style;
  }
  if (!form.dataset.dirty && settings.video_motion_effect) {
    form.elements.motionEffect.value = settings.video_motion_effect;
  }
  setCreationMode(ui.state?.system.setupRequired ? 'storyboard-form' : 'generate-form');
  $('#generate-dialog').showModal();
});
$('#add-idea-button').addEventListener('click', () => $('#idea-dialog').showModal());
$('#calendar-days').addEventListener('click', event => {
  const day = event.target.closest('[data-day]')?.dataset.day;
  if (!day) return;
  ui.calendarDay = ui.calendarDay === Number(day) ? null : Number(day);
  renderCalendar(ui.state.schedule);
});
$('#calendar-all').addEventListener('click', () => {
  ui.calendarDay = null;
  renderCalendar(ui.state.schedule);
});
$('#refresh-button').addEventListener('click', () => refreshDashboard());
$('#channel-snapshot-refresh').addEventListener('click', () => loadChannelSnapshot(true));
$('#pipeline-filter').addEventListener('change', () => renderPipeline(ui.state?.pipeline || []));
$('#pipeline-search').addEventListener('input', () => renderPipeline(ui.state?.pipeline || []));
$('#start-video').addEventListener('click', () => $('#generate-button').click());
$$('[data-copy-setup]').forEach(button => button.addEventListener('click', () => copyText('npm run walkthrough', 'Setup command copied.')));
$('#open-menu').addEventListener('click', () => toggleMenu(true));
$('#close-menu').addEventListener('click', () => toggleMenu(false));
$('#menu-shade').addEventListener('click', () => toggleMenu(false));
window.matchMedia('(max-width: 1100px)').addEventListener('change', () => {
  if (document.body.classList.contains('menu-open')) toggleMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && document.body.classList.contains('menu-open') && !$('dialog[open]')) toggleMenu(false);
});

$('#experiment-create-form').addEventListener('submit', async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget));
  await mutate('/api/experiments', 'POST', {
    productionId: values.productionId,
    armDurationHours: Number(values.armDurationHours),
    minImpressions: Number(values.minImpressions)
  }, 'Draft growth experiment created for review.').catch(() => {});
});

$('#run-readiness-button').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  button.textContent = 'Running live checks…';
  try {
    await mutate('/api/readiness/run', 'POST', {
      includePaidMedia: $('#paid-image-probe').checked,
      includePaidVideo: $('#paid-video-probe').checked
    }, 'Production readiness check completed.');
    switchView('readiness');
  } catch (_error) { /* toast already shown */ }
  finally {
    button.disabled = false;
    button.textContent = 'Run verified check';
  }
});

$('#automation-toggle').addEventListener('click', async () => {
  const action = ui.state?.system.automationPaused ? 'resume' : 'pause';
  await mutate(`/api/automation/${action}`, 'POST', {}, `Automation ${action}d.`).catch(() => {});
});

function strategyFormData(status = ui.state?.channelStrategy?.status || 'draft') {
  const form = $('#strategy-form');
  const values = Object.fromEntries(new FormData(form));
  return {
    ...values,
    contentPillars: values.contentPillars.split(',').map(value => value.trim()).filter(Boolean),
    cadencePerWeek: Number(values.cadencePerWeek),
    videosPerRun: Number(values.videosPerRun),
    targetValue: values.targetValue === '' ? null : Number(values.targetValue),
    targetWindowDays: Number(values.targetWindowDays),
    monthlyBudget: values.monthlyBudget === '' ? null : Number(values.monthlyBudget),
    status
  };
}

// Server refreshes can arrive between keystrokes, including while another field has focus.
for (const form of $$('#profile-form, #strategy-form, #generate-form, #idea-form')) {
  form.addEventListener('input', () => { form.dataset.dirty = 'true'; });
  form.addEventListener('reset', () => { delete form.dataset.dirty; });
}

$('#strategy-form').addEventListener('submit', async event => {
  event.preventDefault();
  await mutate('/api/operator/strategy', 'PUT', strategyFormData(), 'Channel strategy saved.')
    .then(() => { delete $('#strategy-form').dataset.dirty; }).catch(() => {});
});

$('#activate-operator-button').addEventListener('click', async () => {
  if (!$('#strategy-form').reportValidity()) return;
  await mutate('/api/operator/start', 'POST', strategyFormData('active'), 'Autonomous operator started.')
    .then(() => { delete $('#strategy-form').dataset.dirty; }).catch(() => {});
});

$('#pause-operator-button').addEventListener('click', async () => {
  await mutate('/api/operator/pause', 'POST', {}, 'Autonomous operator paused.').catch(() => {});
});

$('#cancel-operator-run').addEventListener('click', async event => {
  const runId = event.currentTarget.dataset.runId;
  if (runId && confirm('Stop this autonomous run after the current agent stage?')) {
    await mutate(`/api/operator/runs/${encodeURIComponent(runId)}/cancel`, 'POST', {}, 'Operator stop requested.').catch(() => {});
  }
});

$('#resume-operator-run').addEventListener('click', async event => {
  const runId = event.currentTarget.dataset.runId;
  if (runId && confirm('Resume this operator run from its saved editorial plan and generation checkpoints?')) {
    await mutate(`/api/operator/runs/${encodeURIComponent(runId)}/resume`, 'POST', {}, 'Autonomous operator resumed.').catch(() => {});
  }
});

$('#generate-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!ui.state || ui.state.system.setupRequired || ui.state.system.demoMode) return;
  if ($('#ingest-url-input').value.trim() && !ui.ingestedContext) {
    showToast('Import your source first or clear the URL to continue without it.', 'warning');
    return;
  }
  const values = Object.fromEntries(new FormData(event.currentTarget));
  const payload = {
    topic: values.topic.trim() || null,
    style: values.style || null,
    length: values.length || 'medium',
    reviewScript: values.reviewScript === 'on',
    captionStyle: values.captionStyle || undefined,
    motionEffect: values.motionEffect || undefined,
    recipeId: values.recipeId || undefined,
    ...(ui.ingestedContext ? { strategyContext: ui.ingestedContext } : {})
  };
  try {
    await mutate('/generate', 'POST', payload, 'Generation job started.');
    $('#generate-dialog').close();
    $('#generate-form').reset();
    $('#generate-form [name="recipeId"]').value = '';
    renderRecipePicker(ui.state.recipes || []);
    ui.ingestedContext = null;
    $('#ingest-preview')?.classList.add('hidden');
  } catch (_error) { /* toast already shown */ }
});

function copyText(text, message = 'Copied to clipboard.') {
  if (window.navigator?.clipboard?.writeText) {
    window.navigator.clipboard.writeText(String(text || ''))
      .then(() => showToast(message))
      .catch(() => showToast('Could not access clipboard.', 'error'));
  } else {
    showToast('Clipboard API unavailable in this browser.', 'error');
  }
}

function renderRecipePicker(recipes = []) {
  const container = $('#recipe-picker');
  if (!container) return;
  if (!recipes.length) {
    container.innerHTML = '';
    return;
  }
  const activeId = $('#generate-form [name="recipeId"]')?.value || '';
  container.innerHTML = recipes.map(recipe => `
    <button type="button" class="recipe-pill ${activeId === recipe.id ? 'active' : ''}" data-select-recipe="${escapeHTML(recipe.id)}" title="${escapeHTML(recipe.tagline)}">
      <strong>${escapeHTML(recipe.name)}</strong>
      <small>${escapeHTML(recipe.badge)}</small>
    </button>
  `).join('');
}

function renderRadar(opportunities = []) {
  const list = $('#radar-list');
  if (!list) return;
  const filter = $('#radar-filter')?.value || 'all';
  const filtered = filter === 'all' ? opportunities : opportunities.filter(item => item.status === filter);
  if (!filtered.length) {
    list.innerHTML = empty(opportunities.length ? 'No opportunities match this filter.' : 'Scan competitor channels or search demand to find opportunities.');
    return;
  }
  list.innerHTML = filtered.map(opp => {
    const scores = opp.scores || {};
    const outlierChip = opp.outlierMultiplier
      ? `<span class="outlier-badge">${escapeHTML(Number(opp.outlierMultiplier).toFixed(1))}x outlier</span>`
      : `<span class="status">${escapeHTML(label(opp.sourceType))}</span>`;
    const viewsMeta = opp.views
      ? `${Number(opp.views).toLocaleString()} views${opp.channelMedianViews ? ` vs ${Number(opp.channelMedianViews).toLocaleString()} median` : ''}`
      : '';
    const scorePill = (name, val) => `<span><small>${name}</small><b>${val !== null && val !== undefined ? `${val}` : 'N/A'}</b></span>`;
    const missing = (opp.missingSignals || []).length
      ? `<p class="radar-missing">Missing data · ${escapeHTML(opp.missingSignals.map(label).join(', '))}</p>`
      : '';
    return `<article class="panel radar-card">
      <div class="radar-card-head">
        <div class="radar-badges">${outlierChip}${statusChip(opp.status)}<span class="status">${escapeHTML(opp.evidenceConfidence || 'low')} confidence</span></div>
        <strong class="radar-score">${Number(scores.overall || 0)}<span>/100</span></strong>
      </div>
      <h3>${escapeHTML(opp.topic)}</h3>
      <p class="radar-angle">${escapeHTML(opp.angle || '')}</p>
      <div class="meta-line">${escapeHTML([opp.channelName, viewsMeta].filter(Boolean).join(' · '))}${opp.sourceUrl ? ` · <a class="source-link" href="${escapeHTML(opp.sourceUrl)}" target="_blank" rel="noopener">Source ↗</a>` : ''}</div>
      <div class="radar-scores">
        ${scorePill('Demand', scores.demand)}
        ${scorePill('Fit', scores.channelFit)}
        ${scorePill('Fresh', scores.freshness)}
        ${scorePill('Gap', scores.competition)}
      </div>
      ${missing}
      <div class="radar-actions">
        ${opp.status !== 'approved' ? `<button type="button" class="button primary small" data-approve-opp="${escapeHTML(opp.id)}">Approve for planning</button>` : '<span class="status approved">In editorial planning</span>'}
        ${opp.status !== 'dismissed' ? `<button type="button" class="button ghost small" data-dismiss-opp="${escapeHTML(opp.id)}">Dismiss</button>` : ''}
      </div>
    </article>`;
  }).join('');
}

function renderFeedSimulatorPanel(item) {
  return `<section class="studio-panel" data-feed-panel="${escapeHTML(item.id)}">
    <div class="panel-heading">
      <div><p class="eyebrow">YOUTUBE FEED SIMULATOR</p><h3>Test thumbnail &amp; title legibility side-by-side</h3><p>Preview how this video competes in YouTube Home and Mobile feeds in dark and light themes.</p></div>
      <div class="inline-actions">
        <button type="button" class="button secondary small" data-load-feed="${escapeHTML(item.id)}">Preview in YouTube Feed</button>
        <button type="button" class="button ghost small" data-feed-theme-toggle>Dark / Light</button>
        <button type="button" class="button ghost small" data-feed-layout-toggle>Desktop / Mobile</button>
      </div>
    </div>
    <div id="feed-simulator-stage" class="feed-sim-stage hidden"></div>
  </section>`;
}

function renderFeedStage(data) {
  const stage = $('#feed-simulator-stage');
  if (!stage || !data) return;
  stage.classList.remove('hidden');
  stage.className = `feed-sim-stage theme-${ui.feedTheme} layout-${ui.feedLayout}`;
  const target = data.targetVideo;
  const peers = data.competitors || [];
  const cards = [
    ...peers.slice(0, 1).map(peer => renderFeedCard(peer, false)),
    renderFeedCard({
      title: target.title,
      channelName: target.channelName,
      viewsLabel: 'Your new video',
      publishedLabel: 'Just now',
      durationLabel: target.durationLabel,
      thumbnailUrl: target.thumbnailUrl,
      isTarget: true
    }, true),
    ...peers.slice(1, 4).map(peer => renderFeedCard(peer, false))
  ];
  const notice = data.competitorSource === 'youtube_live'
    ? `Comparing against live YouTube search results for "${data.keyword}".`
    : 'Neutral layout reference cards shown (connect YouTube Data API to pull live competing thumbnails).';
  const checks = (data.checks || []).map(c => `<span class="feed-check ${c.passed ? 'pass' : 'warn'}">${c.passed ? '✓' : '!'} ${escapeHTML(c.message)}</span>`).join('');
  stage.innerHTML = `
    <div class="feed-meta-bar"><span>${escapeHTML(notice)}</span><div class="feed-checks">${checks}</div></div>
    <div class="yt-feed-grid">${cards.join('')}</div>
  `;
}

function renderFeedCard(card, isTarget) {
  const thumb = card.thumbnailUrl
    ? `<img src="${escapeHTML(card.thumbnailUrl)}" alt="${escapeHTML(card.title)}">`
    : `<div class="yt-placeholder-thumb" style="background:${escapeHTML(card.accent || '#1e293b')}"><span>${escapeHTML(card.channelName || 'Reference')}</span></div>`;
  return `<article class="yt-card ${isTarget ? 'is-target' : ''}">
    <div class="yt-thumb">${thumb}${card.durationLabel ? `<span class="yt-duration">${escapeHTML(card.durationLabel)}</span>` : ''}${isTarget ? '<span class="yt-yours-pill">YOUR VIDEO</span>' : ''}</div>
    <div class="yt-info">
      <div class="yt-avatar">${escapeHTML((card.channelName || 'Y').slice(0, 1).toUpperCase())}</div>
      <div>
        <h4>${escapeHTML(card.title)}</h4>
        <p>${escapeHTML(card.channelName)}</p>
        <p>${escapeHTML(card.viewsLabel)}${card.publishedLabel ? ` · ${escapeHTML(card.publishedLabel)}` : ''}</p>
      </div>
    </div>
  </article>`;
}

function renderRunReceiptPanel(item) {
  return `<section class="studio-panel">
    <div class="panel-heading">
      <div><p class="eyebrow">SHAREABLE RUN RECEIPT</p><h3>Truthful build &amp; cost card</h3><p>Export a verified summary card of runtime, Shorts, cost, models, and Evidence Desk status.</p></div>
      <div class="inline-actions">
        <button type="button" class="button secondary small" data-load-receipt="${escapeHTML(item.id)}">Generate receipt card</button>
        <a class="button ghost small" href="${contentAsset(item.id, 'receipt.svg')}" target="_blank" rel="noopener">Open SVG ↗</a>
      </div>
    </div>
    <div id="run-receipt-stage" class="receipt-stage hidden"></div>
  </section>`;
}

function renderExportPackPanel(item) {
  return `<section class="studio-panel">
    <div class="panel-heading">
      <div><p class="eyebrow">REVIEW COPY</p><h3>Take the cut with you</h3><p>Download the saved MP4, available thumbnail, SRT captions, rendered Shorts and platform copy. Save your edits first.</p></div>
    </div>
    <div class="inline-actions">
      ${item.assetUrls?.video ? '<button type="button" class="button primary small" data-download-review="' + escapeHTML(item.id) + '">Download review ZIP</button>' : '<span class="panel-note">Render an MP4 to download a ZIP.</span>'}
      <button type="button" class="button secondary small" data-build-export-pack="${escapeHTML(item.id)}">Build &amp; save copy</button>
    </div>
    <div id="export-pack-stage" class="export-pack-stage hidden"></div>
  </section>`;
}

function renderExportPackStage(pack) {
  const stage = $('#export-pack-stage');
  if (!stage || !pack?.platforms) return;
  stage.classList.remove('hidden');
  const tabs = [
    ['tiktok', 'TikTok'],
    ['instagramReels', 'Instagram Reels'],
    ['youtubeShorts', 'YouTube Shorts'],
    ['xThread', `X Thread (${pack.platforms.xThread.postCount})`],
    ['linkedin', 'LinkedIn']
  ];
  const active = pack.platforms[ui.activeExportTab] || pack.platforms.tiktok;
  const copyValue = ui.activeExportTab === 'xThread'
    ? active.posts.join('\n\n')
    : (active.caption || active.post || '');
  stage.innerHTML = `
    <div class="export-tabs">${tabs.map(([key, name]) => `<button type="button" class="export-tab ${ui.activeExportTab === key ? 'active' : ''}" data-export-tab="${key}">${escapeHTML(name)}</button>`).join('')}</div>
    <pre class="export-copy-box">${escapeHTML(copyValue)}</pre>
    <div class="inline-actions">
      <button type="button" class="button primary small" data-copy-export-active>Copy ${escapeHTML(active.platform)}</button>
      <button type="button" class="button secondary small" data-copy-export-md>Copy full Markdown playbook</button>
      <small class="muted-note">Saved to <code>${escapeHTML(pack.outputDir || '')}</code></small>
    </div>
  `;
}

function renderLocalizationPanel(item) {
  const langs = item.supportedLanguages || ui.state?.supportedLanguages || [];
  const existing = item.localizations || [];
  return `<section class="studio-panel">
    <div class="panel-heading">
      <div><p class="eyebrow">LOCALIZATION &amp; DUBBING STUDIO</p><h3>Translate &amp; dub into global languages</h3><p>Reuse your visuals while creating reviewable translated metadata, scene-aligned captions, and dubbed exports. Each language requires separate approval.</p></div>
      <div class="inline-actions">
        <select id="localization-lang-select" aria-label="Target language">${langs.map(l => `<option value="${escapeHTML(l.code)}">${escapeHTML(l.name)} (${escapeHTML(l.nativeName)})</option>`).join('')}</select>
        <button type="button" class="button secondary small" data-create-localization="${escapeHTML(item.id)}">Translate &amp; dub</button>
      </div>
    </div>
    <div id="localization-list" class="localization-list">${existing.length ? existing.map(loc => `
      <article class="localization-card" data-loc-card="${escapeHTML(loc.id)}">
        <div class="scene-status-row"><strong>${escapeHTML(loc.languageName)} (${escapeHTML(loc.languageCode)})</strong>${statusChip(loc.status)}${loc.dubbedVideoPath ? '<span class="status approved">Dubbed MP4 ready</span>' : ''}</div>
        <label><span>Localized title</span><input data-loc-field="translatedTitle" maxlength="100" value="${escapeHTML(loc.translatedTitle)}"></label>
        <label><span>Localized description</span><textarea data-loc-field="translatedDescription" rows="2">${escapeHTML(loc.translatedDescription)}</textarea></label>
        ${loc.error ? `<p class="danger-text">${escapeHTML(loc.error)}</p>` : ''}
        ${loc.handoffNotes ? `<details class="handoff-details"><summary>YouTube Studio multi-audio handoff checklist</summary><pre>${escapeHTML(loc.handoffNotes)}</pre></details>` : ''}
        <div class="inline-actions">
          <button type="button" class="button ghost small" data-save-loc="${escapeHTML(loc.id)}">Save edits</button>
          ${loc.status !== 'approved' && loc.status !== 'published' ? `<button type="button" class="button primary small" data-approve-loc="${escapeHTML(loc.id)}">Approve ${escapeHTML(loc.languageCode.toUpperCase())}</button>` : ''}
          ${loc.status === 'approved' ? `<button type="button" class="button secondary small" data-publish-loc="${escapeHTML(loc.id)}">Publish metadata &amp; captions</button>` : ''}
        </div>
      </article>
    `).join('') : '<p class="empty-inline">No localized packages yet. Pick a target language above to generate translated metadata, captions, and a dubbed audio/MP4 export.</p>'}</div>
  </section>`;
}

$('#radar-filter')?.addEventListener('change', () => renderRadar(ui.state?.opportunities || []));

$('#radar-scan-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const btn = $('#radar-scan-button');
  const values = Object.fromEntries(new FormData(event.currentTarget));
  const competitorChannelIds = String(values.competitorChannelIds || '').split(',').map(s => s.trim()).filter(Boolean);
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  try {
    const res = await api('/api/opportunities/scan', {
      method: 'POST',
      body: JSON.stringify({
        force: true,
        query: values.query?.trim() || undefined,
        ...(competitorChannelIds.length ? { competitorChannelIds } : {})
      })
    });
    const notes = $('#radar-notes');
    const skipped = res.result?.skippedSources || [];
    if (notes) {
      if (skipped.length) {
        notes.textContent = skipped.map(s => `${s.source}: ${s.reason}`).join(' · ');
        notes.classList.remove('hidden');
      } else {
        notes.classList.add('hidden');
      }
    }
    showToast(`Opportunity scan finished (${res.result?.opportunities?.length || 0} opportunities tracked).`);
    await refreshDashboard(true);
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Scan outliers';
  }
});

$('#ingest-url-input').addEventListener('input', () => {
  ui.ingestedContext = null;
  $('#ingest-preview').classList.add('hidden');
});

$('#ingest-url-button')?.addEventListener('click', async () => {
  const input = $('#ingest-url-input');
  const url = input?.value?.trim();
  if (!url) return showToast('Paste a public GitHub repo, blog, or article URL first.', 'error');
  const btn = $('#ingest-url-button');
  btn.disabled = true;
  btn.textContent = 'Ingesting…';
  try {
    const res = await api('/api/ingest-url', { method: 'POST', body: JSON.stringify({ url }) });
    if (input.value.trim() !== url) return;
    const brief = res.result;
    ui.ingestedContext = {
      sourceUrl: brief.url,
      sourceTitle: brief.title.slice(0, 250),
      sourceKeyPoints: brief.keyPoints.map(point => point.slice(0, 300)),
      sourceSummary: brief.summary,
      angle: `Structured from ${brief.kind}: ${brief.title.slice(0, 250)}`
    };
    const form = $('#generate-form');
    if (form.elements.topic) form.elements.topic.value = brief.suggestedTopic || brief.title || '';
    if (form.elements.style && brief.recommendedStyle) form.elements.style.value = brief.recommendedStyle;
    const preview = $('#ingest-preview');
    if (preview) {
      preview.classList.remove('hidden');
      preview.innerHTML = `<strong>✓ Ingested (${escapeHTML(brief.kind)}): ${escapeHTML(brief.title)}</strong><p>${escapeHTML(brief.summary || '')}</p>`;
    }
    showToast('Source URL ingested and attached to generation brief.');
  } catch (error) {
    showToast(error.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Import';
  }
});

document.addEventListener('click', async event => {
  const recipeBtn = event.target.closest('[data-select-recipe]');
  if (recipeBtn) {
    const recipe = (ui.state?.recipes || []).find(r => r.id === recipeBtn.dataset.selectRecipe);
    const form = $('#generate-form');
    if (recipe && form) {
      form.dataset.dirty = 'true';
      form.elements.recipeId.value = recipe.id;
      if (!form.elements.topic.value.trim()) form.elements.topic.value = recipe.suggestedTopics[0] || '';
      form.elements.style.value = recipe.style;
      form.elements.length.value = recipe.length;
      if (form.elements.captionStyle) form.elements.captionStyle.value = recipe.captionStyle;
      if (form.elements.motionEffect) form.elements.motionEffect.value = recipe.motionEffect;
      renderRecipePicker(ui.state?.recipes || []);
      showToast(`Applied recipe: ${recipe.name}`);
    }
    return;
  }

  const approveOpp = event.target.closest('[data-approve-opp]');
  if (approveOpp) {
    if (!confirm('Approve this opportunity and add it to the editorial backlog & Autonomous Operator planning?')) return;
    await mutate(`/api/opportunities/${encodeURIComponent(approveOpp.dataset.approveOpp)}/approve`, 'POST', { confirmed: true }, 'Opportunity approved and promoted to backlog.').catch(() => {});
    return;
  }

  const dismissOpp = event.target.closest('[data-dismiss-opp]');
  if (dismissOpp) {
    await mutate(`/api/opportunities/${encodeURIComponent(dismissOpp.dataset.dismissOpp)}/dismiss`, 'POST', { reason: 'Dismissed in dashboard' }, 'Opportunity dismissed.').catch(() => {});
    return;
  }

  const loadFeed = event.target.closest('[data-load-feed]');
  if (loadFeed) {
    try {
      const res = await api(`/api/content/${encodeURIComponent(loadFeed.dataset.loadFeed)}/feed-preview`);
      ui.lastFeedPreview = res.result;
      renderFeedStage(res.result);
    } catch (error) { showToast(error.message, 'error'); }
    return;
  }

  if (event.target.closest('[data-feed-theme-toggle]')) {
    ui.feedTheme = ui.feedTheme === 'dark' ? 'light' : 'dark';
    if (ui.lastFeedPreview) renderFeedStage(ui.lastFeedPreview);
    return;
  }

  if (event.target.closest('[data-feed-layout-toggle]')) {
    ui.feedLayout = ui.feedLayout === 'desktop' ? 'mobile' : 'desktop';
    if (ui.lastFeedPreview) renderFeedStage(ui.lastFeedPreview);
    return;
  }

  const loadReceipt = event.target.closest('[data-load-receipt]');
  if (loadReceipt) {
    try {
      const res = await api(`/api/content/${encodeURIComponent(loadReceipt.dataset.loadReceipt)}/receipt`);
      ui.lastReceipt = res.result;
      const stage = $('#run-receipt-stage');
      if (stage) {
        stage.classList.remove('hidden');
        stage.innerHTML = `
          <div class="receipt-svg-wrap"><img src="${contentAsset(loadReceipt.dataset.loadReceipt, 'receipt.svg')}" alt="Run receipt card"></div>
          <div class="inline-actions">
            <button type="button" class="button primary small" data-copy-receipt-x>Copy X post</button>
            <button type="button" class="button secondary small" data-copy-receipt-md>Copy Markdown</button>
          </div>
        `;
      }
    } catch (error) { showToast(error.message, 'error'); }
    return;
  }

  if (event.target.closest('[data-copy-receipt-x]') && ui.lastReceipt) {
    copyText(ui.lastReceipt.xPost, 'X receipt post copied.');
    return;
  }
  if (event.target.closest('[data-copy-receipt-md]') && ui.lastReceipt) {
    copyText(ui.lastReceipt.markdown, 'Markdown receipt copied.');
    return;
  }

  const archive = event.target.closest('[data-download-review]');
  if (archive) {
    archive.disabled = true;
    archive.textContent = 'Preparing ZIP…';
    try {
      const name = 'review-' + archive.dataset.downloadReview + '.zip';
      // A writable handle streams large cuts straight to disk. Other browsers
      // fall back to a regular download after the authenticated fetch.
      const saveTo = await window.showSaveFilePicker?.({ suggestedName: name });
      const blob = await api('/api/content/' + encodeURIComponent(archive.dataset.downloadReview) + '/review.zip',
        { method: 'POST', body: '{}', download: true, saveTo });
      if (blob) {
        const link = document.createElement('a');
        link.download = name;
        link.href = URL.createObjectURL(blob);
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
      }
    } catch (error) {
      if (error.name !== 'AbortError') showToast(error.message, 'error');
    } finally {
      archive.disabled = false;
      archive.textContent = 'Download review ZIP';
    }
    return;
  }

  const buildPack = event.target.closest('[data-build-export-pack]');
  if (buildPack) {
    try {
      const res = await api(`/api/content/${encodeURIComponent(buildPack.dataset.buildExportPack)}/export-pack`, { method: 'POST', body: '{}' });
      ui.lastExportPack = res.result;
      renderExportPackStage(res.result);
      showToast('Multi-platform export pack saved.');
    } catch (error) { showToast(error.message, 'error'); }
    return;
  }

  const expTab = event.target.closest('[data-export-tab]');
  if (expTab && ui.lastExportPack) {
    ui.activeExportTab = expTab.dataset.exportTab;
    renderExportPackStage(ui.lastExportPack);
    return;
  }

  if (event.target.closest('[data-copy-export-active]') && ui.lastExportPack) {
    const active = ui.lastExportPack.platforms[ui.activeExportTab];
    const text = ui.activeExportTab === 'xThread' ? active.posts.join('\n\n') : (active.caption || active.post || '');
    copyText(text, `${active.platform} copy copied.`);
    return;
  }

  if (event.target.closest('[data-copy-export-md]') && ui.lastExportPack) {
    copyText(ui.lastExportPack.markdown, 'Full distribution Markdown copied.');
    return;
  }

  const createLoc = event.target.closest('[data-create-localization]');
  if (createLoc) {
    const langCode = $('#localization-lang-select')?.value;
    if (!langCode) return;
    createLoc.disabled = true;
    createLoc.textContent = 'Translating & dubbing…';
    try {
      await api(`/api/content/${encodeURIComponent(createLoc.dataset.createLocalization)}/localizations`, {
        method: 'POST',
        body: JSON.stringify({ languageCode: langCode, generateDub: true })
      });
      await refreshContentDialog(createLoc.dataset.createLocalization, `Created ${langCode.toUpperCase()} localization package.`);
    } catch (error) {
      showToast(error.message, 'error');
    } finally {
      createLoc.disabled = false;
      createLoc.textContent = 'Translate & dub';
    }
    return;
  }

  const saveLoc = event.target.closest('[data-save-loc]');
  if (saveLoc) {
    const prodId = $('#content-review-form')?.dataset.productionId;
    const card = saveLoc.closest('[data-loc-card]');
    if (!prodId || !card) return;
    await mutate(`/api/content/${encodeURIComponent(prodId)}/localizations/${encodeURIComponent(saveLoc.dataset.saveLoc)}`, 'PATCH', {
      translatedTitle: card.querySelector('[data-loc-field="translatedTitle"]')?.value,
      translatedDescription: card.querySelector('[data-loc-field="translatedDescription"]')?.value
    }, 'Localization edits saved.').catch(() => {});
    return;
  }

  const approveLoc = event.target.closest('[data-approve-loc]');
  if (approveLoc) {
    const prodId = $('#content-review-form')?.dataset.productionId;
    if (!prodId || !confirm('Approve this translated language package?')) return;
    try {
      await mutate(`/api/content/${encodeURIComponent(prodId)}/localizations/${encodeURIComponent(approveLoc.dataset.approveLoc)}/approve`, 'POST', { confirmed: true }, 'Localization approved.');
      await refreshContentDialog(prodId);
    } catch (_error) { /* handled */ }
    return;
  }

  const publishLoc = event.target.closest('[data-publish-loc]');
  if (publishLoc) {
    const prodId = $('#content-review-form')?.dataset.productionId;
    if (!prodId || !confirm('Publish localized title, description, and captions to the live YouTube video?')) return;
    try {
      await mutate(`/api/content/${encodeURIComponent(prodId)}/localizations/${encodeURIComponent(publishLoc.dataset.publishLoc)}/publish`, 'POST', { confirmed: true }, 'Localized metadata & captions published.');
      await refreshContentDialog(prodId);
    } catch (_error) { /* handled */ }
    return;
  }
});

$('#idea-form').addEventListener('submit', async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget));
  try {
    await mutate('/api/ideas', 'POST', values, 'Idea added to the backlog.');
    $('#idea-dialog').close();
    $('#idea-form').reset();
  } catch (_error) { /* toast already shown */ }
});

$('#profile-form').addEventListener('submit', async event => {
  event.preventDefault();
  const values = Object.fromEntries(new FormData(event.currentTarget));
  if (values.timezone) {
    try { new Intl.DateTimeFormat(undefined, { timeZone: values.timezone }); }
    catch {
      event.currentTarget.elements.timezone.focus();
      return showToast('Enter a time zone such as America/Chicago or UTC.', 'error');
    }
  }
  values.bannedTopics = values.bannedTopics.split(',').map(value => value.trim()).filter(Boolean);
  try {
    await mutate('/api/profile', 'PUT', values, 'Channel setup saved.');
    await mutate('/api/settings', 'PUT', {
      approval_required: $('#approval-required').checked,
      notification_enabled: $('#notifications-enabled').checked,
      stock_broll_enabled: $('#stock-broll-enabled') ? $('#stock-broll-enabled').checked : true,
      audio_loudnorm: $('#audio-loudnorm') ? $('#audio-loudnorm').checked : true,
      channel_timezone: values.timezone,
      ai_text_model: values.aiTextModel || '',
      tts_provider: values.ttsProvider || 'auto',
      tts_voice: values.ttsVoice || '',
      default_caption_style: values.defaultCaptionStyle || 'clean-bottom',
      video_motion_effect: values.videoMotionEffect || 'kenburns',
      video_provider: values.videoProvider,
      video_generation_mode: values.videoGenerationMode,
      video_clip_duration: Number(values.videoClipDuration),
      video_max_generated_seconds: Number(values.videoMaxGeneratedSeconds),
      bgm_track_path: values.bgmTrackPath || '',
      bgm_volume: values.bgmVolume ? Number(values.bgmVolume) : 0.16,
      pronunciation_lexicon: values.pronunciationLexicon || ''
    }, 'Operator settings saved.');
    delete $('#profile-form').dataset.dirty;
  } catch (_error) { /* toast already shown */ }
});

$('#api-key-button').addEventListener('click', () => {
  if (requestApiKey() !== null) showToast('Dashboard API key saved in this browser.');
});

function scheduleLiveRefresh() {
  clearTimeout(ui.sseDebounceTimer);
  ui.sseDebounceTimer = setTimeout(() => {
    if (!document.hidden) refreshDashboard(true);
  }, 220);
}

function connectLiveEvents(workspaceId = 'default') {
  if (typeof EventSource === 'undefined') return;
  if (ui.sse) {
    try { ui.sse.close(); } catch (_error) { /* ignore */ }
    ui.sse = null;
  }
  const source = new EventSource(`/api/events?workspace=${encodeURIComponent(workspaceId)}`);
  ui.sse = source;
  source.addEventListener('connected', () => { ui.sseConnected = true; });
  source.addEventListener('job_updated', scheduleLiveRefresh);
  source.addEventListener('notification', scheduleLiveRefresh);
  source.addEventListener('refresh', scheduleLiveRefresh);
  source.addEventListener('portfolio_updated', scheduleLiveRefresh);
  source.onerror = () => { ui.sseConnected = false; };
}

switchView(location.hash.slice(1));
window.addEventListener('hashchange', () => {
  const view = location.hash.slice(1) || 'overview';
  if (view !== ui.currentView) switchView(view);
});

$('#workspace-switcher')?.addEventListener('change', event => {
  switchWorkspace(event.currentTarget.value);
});
$('#new-workspace-button')?.addEventListener('click', () => $('#workspace-dialog')?.showModal());

$('#workspace-form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const values = Object.fromEntries(new FormData(form));
  values.isolatedCredentials = Boolean($('#workspace-isolated-creds')?.checked);
  values.activate = true;
  try {
    const created = await api('/api/workspaces', {
      method: 'POST',
      body: JSON.stringify(values)
    });
    $('#workspace-dialog').close();
    form.reset();
    if (created?.result?.id) {
      await switchWorkspace(created.result.id);
    } else {
      await refreshDashboard();
    }
  } catch (error) {
    showToast(error.message, 'error');
  }
});

document.addEventListener('click', async event => {
  const sw = event.target.closest('[data-switch-workspace]');
  if (sw) {
    await switchWorkspace(sw.dataset.switchWorkspace);
    return;
  }
  const wsAuto = event.target.closest('[data-workspace-automation]');
  if (wsAuto) {
    const id = wsAuto.dataset.workspaceAutomation;
    const action = wsAuto.dataset.action;
    try {
      await api(`/api/workspaces/${encodeURIComponent(id)}/automation/${encodeURIComponent(action)}`, { method: 'POST' });
      showToast(`Channel ${id} automation ${action === 'pause' ? 'paused' : 'resumed'}.`);
      await refreshDashboard(true);
    } catch (error) {
      showToast(error.message, 'error');
    }
    return;
  }
  const arch = event.target.closest('[data-archive-workspace]');
  if (arch) {
    const id = arch.dataset.archiveWorkspace;
    if (!confirm(`Archive workspace "${id}"? Its SQLite database and media remain intact on disk.`)) return;
    try {
      await api(`/api/workspaces/${encodeURIComponent(id)}/archive`, { method: 'POST' });
      showToast(`Workspace "${id}" archived.`);
      await refreshDashboard(true);
    } catch (error) {
      showToast(error.message, 'error');
    }
  }
});
refreshDashboard().finally(() => {
  connectLiveEvents(ui.workspaceId || 'default');
});
setInterval(() => {
  if (!ui.sseConnected) refreshDashboard(true);
}, 8000);
setInterval(() => {
  if (ui.sseConnected && !document.hidden) refreshDashboard(true);
}, 30000);
