'use strict';

let analyticsProjectId = null;

async function showAnalytics() {
  if (!closeProject()) return;

  setStatus('');

  const request = ++activityRequest;
  const user = currentUser;

  $('#dashboard').classList.add('hidden');
  $('#editorView').classList.add('hidden');
  $('#activityView').classList.remove('hidden');
  $('#newProject').classList.add('hidden');

  document.querySelectorAll('.nav-item').forEach(button => {
    button.classList.remove('active');
  });

  $('#navAnalytics').classList.add('active');

  $('#pageTitle').textContent = 'Project Analytics';

  $('#pageDescription').textContent =
    'Track project activity and developer contributions.';

  const panel = $('#activityContent');

  panel.replaceChildren(
    el('p', 'muted', 'Loading analytics...')
  );

  const isCurrent = () =>
    request === activityRequest &&
    currentUser === user &&
    $('#navAnalytics').classList.contains('active') &&
    !$('#activityView').classList.contains('hidden');

  try {
    const result = await api('/api/analytics/projects');

    if (!isCurrent()) return;

    const projects = result.projects;

    panel.replaceChildren();

    if (!projects.length) {
      panel.append(
        el('p', 'muted', 'No projects available.')
      );

      return;
    }

    const toolbar = el('div', 'analytics-toolbar');

    const select = document.createElement('select');

    select.className = 'analytics-select';

    for (const project of projects) {
      const option = document.createElement('option');

      option.value = project.id;
      option.textContent = project.name;

      select.append(option);
    }

    if (projects.some(p => p.id === analyticsProjectId)) {
      select.value = analyticsProjectId;
    }

    const content = el('div', 'analytics-content');

    let loadRequest = 0;

    async function load() {
      const token = ++loadRequest;

      analyticsProjectId = select.value;

      content.replaceChildren(
        el('p', 'muted', 'Loading project statistics...')
      );

      try {
        const data = await api(
          '/api/projects/' +
          encodeURIComponent(select.value) +
          '/analytics'
        );

        if (!isCurrent() || token !== loadRequest) return;

        renderAnalyticsDashboard(content, data);

      } catch (error) {
        if (!isCurrent() || token !== loadRequest) return;

        content.replaceChildren(
          el('p', 'muted', error.message)
        );
      }
    }

    select.addEventListener('change', load);

    toolbar.append(
      el('strong', '', 'Select project'),
      select,
      flagButton('Refresh', load)
    );

    panel.append(toolbar, content);

    await load();

  } catch (error) {
    if (isCurrent()) {
      panel.replaceChildren(
        el('p', 'muted', error.message)
      );
    }
  }
}

function renderAnalyticsDashboard(panel, data) {

  panel.replaceChildren();

  const stats = data.stats;

  const root = el('div', 'analytics-dashboard');

  const heading = el('div', 'analytics-heading');

  heading.append(
    el('h2', '', data.project.name),
    el('p', 'muted', 'Project overview · All-time totals')
  );

  root.append(heading);

  // KPI Cards

  const cards = el('div', 'analytics-kpis');

  const metrics = [
    ['Team Members', stats.members, '♙'],
    ['Code Revisions', stats.revisions, '⌘'],
    ['Manual Saves', stats.saves, '▣'],
    ['Live Edits', stats.liveEdits, '↔'],
    ['Chat Messages', stats.messages, '✉'],
    ['Resolved Tasks', stats.resolvedTasks, '✓'],
    ['Live Editing Joins', stats.liveSessions, '⌨'],
    ['Meeting Joins', stats.meetingJoins, '◉'],
    ['Participant Minutes', stats.meetingMinutes, '◷']
  ];

  for (const [label, value, icon] of metrics) {

    const card = el('div', 'analytics-kpi');

    const top = el('div', 'analytics-kpi-top');

    top.append(
      el('span', '', label),
      el('span', 'analytics-kpi-icon', icon)
    );

    card.append(
      top,
      el('strong', 'analytics-value', String(value))
    );

    cards.append(card);
  }

  root.append(cards);

  // Task completion

  const taskCard = el('section', 'analytics-card');

  const total = stats.openTasks + stats.resolvedTasks;

  const percentage = total
    ? Math.round(stats.resolvedTasks / total * 100)
    : 0;

  const progress = el('div', 'analytics-progress');
  const fill = el('div', 'analytics-progress-fill');

  fill.style.width = percentage + '%';

  progress.append(fill);

  const taskDetails = el('div', 'analytics-task-details');

  taskDetails.append(
    el('span', '', stats.openTasks + ' open tasks'),
    el('span', '', stats.resolvedTasks + ' resolved tasks')
  );

  taskCard.append(
    el('h3', '', 'Task Completion'),
    el('strong', 'analytics-percentage',
      total ? percentage + '%' : 'No tasks yet'
    ),
    progress,
    taskDetails
  );

  root.append(taskCard);

  // Developer contributions

  const contributionCard =
    el('section', 'analytics-card');

  contributionCard.append(
    el('h3', '', 'Developer Contributions'),
    el('p', 'muted',
      'Recorded manual saves and live code updates'
    )
  );

  const people = [...data.contributions].sort(
    (a, b) =>
      (b.saves + b.edits) - (a.saves + a.edits)
  );

  const maxContribution = Math.max(
    1,
    ...people.map(person => person.saves + person.edits)
  );

  const colors = [
    '#7c3aed',
    '#0891b2',
    '#16a34a',
    '#ea580c',
    '#db2777'
  ];

  people.forEach((person, index) => {

    const totalUpdates = person.saves + person.edits;

    const row = el('div', 'analytics-person');

    const info = el('div', 'analytics-person-info');

    const avatar = el(
      'span',
      'analytics-avatar',
      person.username[0].toUpperCase()
    );

    avatar.style.background = colors[index % colors.length];

    info.append(
      avatar,
      el('strong', '', person.username),
      el('span', 'muted', totalUpdates + ' updates')
    );

    const bar = el('div', 'analytics-progress');

    const barFill = el('div', 'analytics-progress-fill');

    barFill.style.width =
      totalUpdates / maxContribution * 100 + '%';

    barFill.style.background =
      colors[index % colors.length];

    bar.append(barFill);

    row.append(
      info,
      bar,
      el(
        'div',
        'analytics-person-details',
        person.saves + ' saves · ' +
        person.edits + ' live edits · ' +
        person.messages + ' messages'
      )
    );

    contributionCard.append(row);
  });

  root.append(contributionCard);

  // Activity chart

  const chartCard = el('section', 'analytics-card');

  chartCard.append(
    el('h3', '', 'Daily Activity'),
    el('p', 'muted', 'Last 7 database calendar days')
  );

  const legend = el('div', 'analytics-legend');

  legend.append(
    el('span', 'analytics-legend-edits', 'Code updates'),
    el('span', 'analytics-legend-messages', 'Chat messages')
  );

  const chart = el('div', 'analytics-chart');

  const maxValue = Math.max(
    1,
    ...data.daily.flatMap(day => [
      day.edits,
      day.messages
    ])
  );

  for (const day of data.daily) {

    const column = el('div', 'analytics-chart-column');
    const bars = el('div', 'analytics-bars');

    for (const [type, value] of [
      ['edits', day.edits],
      ['messages', day.messages]
    ]) {

      const bar = el(
        'div',
        'analytics-bar analytics-bar-' + type
      );

      bar.style.height =
        (value / maxValue * 100) + '%';

      bar.title = day.day + ': ' + value + ' ' + type;

      if (value > 0) {
        bar.append(
          el('span', 'analytics-bar-value', String(value))
        );
      }

      bars.append(bar);
    }

    column.append(
      bars,
      el('span', 'analytics-day', day.day.slice(5))
    );

    chart.append(column);
  }

  chartCard.append(legend, chart);

  root.append(chartCard);

  root.append(
    el(
      'p',
      'analytics-note',
      'Personal code activity is recorded from the date ' +
      'analytics tracking was enabled. Live edits count ' +
      'saved update events, not lines of code. Meeting ' +
      'minutes count completed participant connections.'
    )
  );

  panel.append(root);
}
