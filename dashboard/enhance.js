/* global ui, viewDescriptions, openContent, switchView, renderNotifications, escapeHTML, icon, $, $$ */
(() => {
  'use strict';

  const palette = document.createElement('dialog');
  palette.className = 'cmdk';
  palette.setAttribute('aria-label', 'Search videos and commands');
  palette.innerHTML = `
    <div class="cmdk-head">
      ${icon('search')}
      <input placeholder="Search recent videos and commands…" aria-label="Search" role="combobox"
        aria-controls="search-results" aria-expanded="true" aria-autocomplete="list" autocomplete="off" spellcheck="false" autofocus>
      <button type="button" aria-label="Close search"><kbd>Esc</kbd></button>
    </div>
    <div class="cmdk-list" id="search-results" role="listbox" aria-label="Search results"></div>
    <div class="cmdk-foot"><span><kbd>↑</kbd> <kbd>↓</kbd> Navigate</span><span><kbd>Enter</kbd> Select</span></div>`;
  document.body.appendChild(palette);
  const input = palette.querySelector('input');
  const list = palette.querySelector('.cmdk-list');
  const trigger = $('.kbd-trigger');
  if (/Mac/.test(window.navigator.platform)) trigger.querySelector('kbd').textContent = '⌘ K';

  function commands() {
    const views = $$('.nav-item').map(item => {
      const id = item.dataset.view;
      return {
        group: 'Navigate', icon: id, label: item.querySelector('span').textContent,
        keywords: id + ' ' + viewDescriptions[id], run: () => switchView(id)
      };
    });
    const actions = [
      ['Create video', 'generate-button', 'plus', 'generate new'],
      ['Create channel workspace', 'new-workspace-button', 'portfolio', 'add channel'],
      ['Scan outlier opportunities', 'radar-scan-button', 'radar', 'competitor demand'],
      ['Sync audience comments', 'engagement-sync-button', 'engagement', 'youtube'],
      ['Add idea to backlog', 'add-idea-button', 'plus', 'save topic'],
      ['Run verified readiness check', 'run-readiness-button', 'readiness', 'live checks'],
      [ui.state?.system?.automationPaused ? 'Resume automation' : 'Pause automation', 'automation-toggle', 'operator', 'scheduler'],
      ['Refresh dashboard', 'refresh-button', 'refresh', 'reload'],
      ['Set dashboard API key', 'api-key-button', 'settings', 'credentials']
    ].filter(([, id]) => !document.getElementById(id).disabled)
      .map(([label, id, glyph, keywords]) => ({
        group: 'Actions', label, icon: glyph, keywords, run: () => document.getElementById(id).click()
      }));
    const videos = (ui.state?.pipeline || []).map(video => ({
      group: 'Recent videos', icon: 'film', label: video.title, keywords: video.topic,
      run: () => openContent(video.id)
    }));
    return input.value.trim() ? [...videos, ...views, ...actions] : [...views, ...actions, ...videos];
  }

  let selected = 0;
  let results = [];
  function select(index) {
    if (!results.length) return;
    selected = Math.max(0, Math.min(results.length - 1, index));
    list.querySelectorAll('[role=option]').forEach((option, i) => {
      option.setAttribute('aria-selected', String(i === selected));
      option.classList.toggle('selected', i === selected);
    });
    input.setAttribute('aria-activedescendant', `result-${selected}`);
    list.querySelector('.selected').scrollIntoView({ block: 'nearest' });
  }

  function renderList() {
    const query = input.value.trim().toLowerCase();
    results = commands().filter(c => `${c.label} ${c.keywords}`.toLowerCase().includes(query));
    input.removeAttribute('aria-activedescendant');
    let group;
    list.innerHTML = results.map((c, i) => {
      const head = group !== c.group ? `<p class="cmdk-group">${c.group}</p>` : '';
      group = c.group;
      return `${head}<div class="cmdk-row" id="result-${i}" role="option" data-cmd="${i}">
        ${icon(c.icon)}<span class="cmdk-label">${escapeHTML(c.label)}</span></div>`;
    }).join('') || '<div class="cmdk-empty">No matching videos or commands.</div>';
    list.scrollTop = 0;
    select(0);
  }

  function openPalette() {
    if ($('dialog[open]')) return;
    if (document.body.classList.contains('menu-open')) $('#close-menu').click();
    input.value = '';
    palette.showModal();
    renderList();
  }
  function run(index) {
    if (!results[index]) return;
    palette.close();
    results[index].run();
  }

  trigger.addEventListener('click', openPalette);
  palette.querySelector('button').addEventListener('click', () => palette.close());
  palette.addEventListener('click', event => {
    if (event.target === palette) return palette.close();
    const row = event.target.closest('[data-cmd]');
    if (row) run(Number(row.dataset.cmd));
  });
  input.addEventListener('input', renderList);
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      select(selected + (event.key === 'ArrowUp' ? -1 : 1));
    }
    if (event.key === 'Enter') { event.preventDefault(); run(selected); }
  });

  let chordDeadline = 0;
  document.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const key = event.key.toLowerCase();
    if ((event.ctrlKey || event.metaKey) && key === 'k') {
      event.preventDefault();
      return palette.open ? palette.close() : openPalette();
    }
    if ($('dialog[open]') || event.ctrlKey || event.metaKey || event.altKey ||
        event.target.matches('input, textarea, select') || event.target.isContentEditable) return;
    if (key === '/') { event.preventDefault(); return openPalette(); }
    if (key === 'n') { event.preventDefault(); return $('#generate-button').click(); }
    if (key === 'g') { chordDeadline = Date.now() + 1200; return; }
    if (Date.now() <= chordDeadline) {
      chordDeadline = 0;
      const view = { o: 'overview', m: 'portfolio', p: 'pipeline', x: 'radar', c: 'calendar', a: 'analytics',
        e: 'engagement', r: 'readiness', s: 'settings', d: 'operator' }[key];
      if (view) { event.preventDefault(); switchView(view); }
    }
  });

  setInterval(() => {
    if (ui.currentView === 'overview' && ui.state && !ui.refreshing && !document.hidden) {
      renderNotifications(ui.state.notifications || [], ui.state.events || []);
    }
  }, 30000);
})();
