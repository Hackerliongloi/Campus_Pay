const app = document.querySelector('#app');
const sessionLoading = document.querySelector('#session-loading');
const dialog = document.querySelector('#dialog');
const dialogBody = document.querySelector('#dialog-body');
const inspections = {
  'inspect-students': { role: 'student', title: 'Student accounts', search: 'Search students by name or email' },
  'inspect-vendors': { role: 'vendor', title: 'Vendor accounts', search: 'Search vendors by name or email' },
  'inspect-subadmins': { role: 'subadmin', title: 'Sub-admin accounts', search: 'Search sub-admins by name or email' },
};
const routes = {
  overview: ['Overview', 'Monitor account activity and open work across Campus Pay.', '/analytics?view=summary'],
  treasury: ['Treasury', 'View institute funds and record additions to the campus balance.', '/institute-funds/history'],
  payouts: ['Vendor payouts', 'Review requests and record completed bank transfers.', '/redeem-requests'],
  directory: ['Directory', 'Find student and vendor accounts and view their status.', '/users'],
  'inspect-students': ['Inspect students', 'View wallet activity, spending, and access history for student accounts.', '/users'],
  'inspect-vendors': ['Inspect vendors', 'View payments, payouts, and access history for vendor accounts.', '/users'],
  reviews: ['ID reviews', 'Review submitted identity documents from students and vendors.', '/users'],
  support: ['Support', 'Resolve support tickets escalated by sub-admins.', '/complaints'],
  'inspect-subadmins': ['Inspect sub-admins', 'Manage staff access and review identity and support work.', '/users'],
  notices: ['Notifications', 'Review notifications sent through Campus Pay.', '/notifications'],
};
const subadminRoutes = {
  overview: ['Overview', 'Review student IDs, answer support tickets, and check canteen fee charges.', '/analytics?view=summary'],
  treasury: ['Treasury', 'View the institute balance and funding history.', '/institute-funds/history'],
  directory: ['Students', 'Find student accounts and review their status and canteen fee charges.', '/users'],
  reviews: ['ID reviews', 'Review submitted student IDs.', '/users'],
  frozen: ['Frozen accounts', 'Review student records and confirm spending before unlocking wallets.', '/users'],
  support: ['Support', 'Resolve student and vendor tickets or escalate them to an admin.', '/complaints'],
  notices: ['Notifications', 'View updates assigned to your account.', '/inbox'],
};
const isAdmin = () => user?.role === 'admin';
const accessibleRoutes = () => isAdmin() ? routes : subadminRoutes;
const usesServerPaging = () => Object.hasOwn(inspections, page) || ['directory', 'reviews', 'frozen', 'support'].includes(page);
const labels = {
  add_institute_funds: 'Treasury addition', redeem: 'Bank payout', pay: 'Payment', refund: 'Refund',
  fee_payment: 'Institute fee payment',
  add: 'Balance addition', send: 'Transfer', kyc: 'Identity review', system: 'System', complaint: 'Support',
  active: 'Active', frozen: 'Wallet frozen', suspended: 'Suspended', approved: 'Approved', pending: 'Pending',
  success: 'Completed', failed: 'Declined', resolved: 'Resolved', open: 'Open', rejected: 'Needs new ID',
  student: 'Student', vendor: 'Vendor', subadmin: 'Sub-admin', transaction: 'Transaction',
  'in-progress': 'In progress',
};
const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const number = new Intl.NumberFormat('en-IN');
const date = new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' });
const escapeMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const h = value => String(value ?? '').replace(/[&<>"']/g, char => escapeMap[char]);
const formatDate = value => value ? date.format(new Date(value)) : '—';
const label = value => labels[value] || value || '—';
const ticketStatus = row => row.escalatedAt && row.status !== 'resolved' ? 'Awaiting admin' : label(row.status);
const rupees = value => typeof value === 'number' ? money.format(value) : '—';
const match = (query, ...values) => values.some(value => String(value ?? '').toLowerCase().includes(query.toLowerCase()));
const badge = value => `<span class="pill ${['active', 'approved', 'success', 'resolved'].includes(value) ? 'good' :
  ['suspended', 'frozen', 'rejected', 'failed'].includes(value) ? 'bad' : ''}">${h(label(value))}</span>`;
const button = (text, action, id = '', cls = 'secondary') =>
  `<button type="button" class="${cls}" data-action="${h(action)}"${id ? ` data-id="${h(id)}"` : ''}>${h(text)}</button>`;
const actionLink = (text, route) => `<a href="#${route}">${h(text)}</a>`;
const person = user => user ? `<strong>${h(user.name)}</strong><small>${h(user.email)}</small>` : '—';
const detail = (title, value) => `<div><dt>${h(title)}</dt><dd>${h(value || '—')}</dd></div>`;
const details = (...entries) => `<dl class="details">${entries.join('')}</dl>`;
const brandMark = '<img class="brand-mark" src="/branding/campus-pay.png" width="42" height="42" alt="">';
const loadingIcon = '<img class="brand-mark loading-icon" src="/branding/campus-pay.png" width="36" height="36" alt="">';

let user;
let page;
let data;
let query = '';
let filter = '';
let listPage = 1;
let loadVersion = 0;
let listRequest;
let dialogBusy = false;
let dialogAction;

async function request(path, { method = 'GET', body, signal } = {}) {
  const response = await fetch('/admin/' + path, {
    method, signal, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), cache: 'no-store',
  });
  const result = await response.json();
  if (!response.ok || !result.success) {
    if ((response.status === 401 || response.status === 403) && user && path !== 'session') {
      await checkSession();
    }
    throw new Error(result.error || 'The request could not be completed.');
  }
  return result;
}
const api = (route, options) => request('api' + route, options);

function showSessionLoading(text) {
  sessionLoading.hidden = false;
  sessionLoading.querySelector('span').textContent = text;
  app.inert = true;
  sessionLoading.focus();
}

function hideSessionLoading(focusTarget) {
  sessionLoading.hidden = true;
  sessionLoading.querySelector('span').textContent = '';
  app.inert = false;
  focusTarget?.focus();
}

const sessionTimeout = () => AbortSignal.timeout(20_000);

function login(message = '') {
  loadVersion++;
  listRequest?.abort();
  data = null;
  user = null;
  page = null;
  dialogBusy = false;
  if (dialog.open) dialog.close();
  app.innerHTML = `
    <main class="login" id="workspace">
      <section class="login-brand">
        <div class="brand">${brandMark} CampusPay</div>
        <h1>CampusPay Staff</h1>
        <p>Sign in with the staff credentials assigned to you.</p>
      </section>
      <section class="login-form">
        <form class="card stack" id="sign-in">
          <h2>Staff sign-in</h2>
          <label>Email address<input name="email" type="email" autocomplete="username" required></label>
          <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
          <p role="alert" class="message error" data-error>${h(message)}</p>
          <button type="submit">Sign in</button>
          <a href="/account/password.html">Forgot password?</a>
        </form>
      </section>
    </main>`;
  document.querySelector('#sign-in').addEventListener('submit', async event => {
    event.preventDefault();
    if (!sessionLoading.hidden) return;
    const form = event.currentTarget;
    const submit = form.querySelector('button');
    const error = form.querySelector('[data-error]');
    const body = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    error.textContent = '';
    showSessionLoading('Signing in…');
    try {
      const result = await request('session', { method: 'POST', body, signal: sessionTimeout() });
      enter(result.user);
    } catch (err) {
      error.textContent = err.name === 'TimeoutError' ? 'Sign-in took too long. Try again.' : err.message;
      submit.disabled = false;
    } finally {
      hideSessionLoading(submit.isConnected ? submit : document.querySelector('#workspace'));
    }
  });
}

function enter(account) {
  user = account;
  app.innerHTML = `<div class="shell">
    <aside class="sidebar">
      <div class="brand">${brandMark}<div>CampusPay<small>${isAdmin() ? 'Administrator' : 'Sub-admin'}</small></div></div>
      <nav aria-label="Staff sections">${Object.entries(accessibleRoutes()).map(([key, [title]]) =>
        `<a href="#${key}" data-route="${key}">${title}</a>`).join('')}</nav>
      <div class="account"><strong>${h(account.name)}</strong>${button('Sign out', 'sign-out')}</div>
    </aside>
    <main class="workspace" id="workspace" tabindex="-1"></main>
  </div>`;
  load();
}

async function checkSession() {
  try {
    const account = await request('session');
    if (!user || account.user.role !== user.role) enter(account.user);
  } catch {
    login(user ? 'Your staff session has ended. Please sign in again.' : '');
  }
}

async function load() {
  if (!user) return;
  const route = location.hash.slice(1);
  const allowed = accessibleRoutes();
  const savedReport = isAdmin() && /^(inspect-students|inspect-vendors|inspect-subadmins)\/([a-f0-9]{24})$/.exec(route);
  const requested = savedReport ? savedReport[1] : route === 'team' && isAdmin() ? 'inspect-subadmins' : route;
  const next = Object.hasOwn(allowed, requested) ? requested : 'overview';
  if (next !== route && route && (savedReport || route === 'team' || Object.hasOwn(routes, requested))) {
    history.replaceState(null, '', '#' + next);
  }

  if (page !== next) {
    page = next;
    data = null;
    query = '';
    filter = page === 'support' ? 'unresolved' : '';
    listPage = 1;
    if (dialog.open && !dialogBusy) dialog.close();
    app.querySelectorAll('[data-route]').forEach(link => {
      if (link.dataset.route === page) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    const [title, description] = allowed[page];
    document.title = `${title} | CampusPay Staff`;
    app.querySelector('#workspace').innerHTML = `<header class="page-head"><div><h1>${title}</h1><p class="muted">${description}</p></div>${button('Refresh', 'refresh')}</header>
      <p id="notice" class="message" role="status"></p>
      <p id="page-progress" class="loading-status loading-center" role="status" hidden>${loadingIcon}<span></span></p>
      <div id="content" class="stack"></div>`;
  }

  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  const version = ++loadVersion;
  const root = document.querySelector('#content');
  const progress = document.querySelector('#page-progress');
  const progressText = progress.querySelector('span');
  const alert = document.querySelector('#notice');
  const existingTable = root.querySelector('.table-card');
  if (existingTable) existingTable.inert = true;
  root.setAttribute('aria-busy', 'true');
  progress.hidden = false;
  progressText.textContent = data ? 'Updating…' : 'Loading…';
  alert.textContent = '';
  alert.classList.remove('error');

  try {
    let endpoint = allowed[page][2];
    if (usesServerPaging()) {
      const inspection = inspections[page];
      const params = new URLSearchParams({
        view: inspection ? 'directory' : page === 'support' ? 'queue' : page,
        page: listPage,
      });
      if (query) params.set('search', query);
      if (inspection) {
        params.set('role', inspection.role);
        if (filter) params.set('status', filter);
      } else if (page === 'support') {
        params.set('status', filter);
      } else if (filter && (page === 'directory' || page === 'reviews')) {
        params.set('role', filter);
      }
      endpoint += '?' + params;
    }
    const options = { signal: controller.signal };
    const result = endpoint === '/inbox' ? await request('inbox', options) : await api(endpoint, options);
    if (version !== loadVersion) return;
    data = result;
    if (data.page > 1 && !(data.users || data.complaints).length) {
      listPage = 1;
      return load();
    }
    const searchFocused = document.activeElement?.matches('#search input[type="search"]');
    render();
    if (searchFocused && !dialog.open) root.querySelector('#search input[type="search"]')?.focus();
    if (savedReport && !dialog.open) showInspection(savedReport[2], inspections[next].role);
  } catch (err) {
    if (version !== loadVersion || controller.signal.aborted) return;
    alert.classList.add('error');
    alert.textContent = err.message;
    if (!data) root.innerHTML = `<div class="card">${button('Try again', 'refresh')}</div>`;
    else if (existingTable) existingTable.inert = false;
  } finally {
    if (version === loadVersion) {
      root.setAttribute('aria-busy', 'false');
      progress.hidden = true;
      progressText.textContent = '';
    }
  }
}

function gridCard(title, value, route = '') {
  const copy = `<span class="muted">${h(title)}</span><strong>${h(value)}</strong>`;
  return route ? `<a class="card metric action" href="#${route}">${copy}</a>` : `<div class="card metric primary">${copy}</div>`;
}

function table(title, headers, items, row, empty, options = {}) {
  const pageSize = 20;
  const max = Math.max(1, Math.ceil(items.length / pageSize));
  if (options.paged) listPage = Math.min(listPage, max);
  const shown = options.paged ? items.slice((listPage - 1) * pageSize, listPage * pageSize) : items;
  return `<section class="card table-card">
    <header class="section-head"><h2>${h(title)}</h2>${options.action || ''}</header>
    ${shown.length ? `<div class="table-scroll" tabindex="0" aria-label="${h(title)} table">
      <table><thead><tr>${headers.map(header => `<th scope="col">${h(header)}</th>`).join('')}</tr></thead>
      <tbody>${shown.map(row).join('')}</tbody></table></div>` : `<p class="empty">${h(empty)}</p>`}
    ${options.serverPaged && (listPage > 1 || options.hasMore) ? `<div class="section-head"><small role="status">Page ${listPage}</small><div class="actions">
      ${listPage > 1 ? button('Previous', 'previous') : ''}${options.hasMore ? button('Next', 'next') : ''}</div></div>` : ''}
    ${options.paged && max > 1 ? `<div class="section-head"><small role="status">Page ${listPage} of ${max}</small><div class="actions">
      ${listPage > 1 ? button('Previous', 'previous') : ''}${listPage < max ? button('Next', 'next') : ''}</div></div>` : ''}
  </section>`;
}
function toolbar(placeholder, options = []) {
  return `<form id="search" class="toolbar" role="search">
    <input type="search" name="query" aria-label="${h(placeholder)}" placeholder="${h(placeholder)}" value="${h(query)}">
    ${options.length ? `<select name="filter" aria-label="Filter results">${options.map(([key, text]) =>
      `<option value="${h(key)}"${key === filter ? ' selected' : ''}>${h(text)}</option>`).join('')}</select>` : ''}
    <button type="submit" class="secondary">Search</button>
    ${query ? button('Clear search', 'clear-search') : ''}
  </form>`;
}

function render() {
  const root = document.querySelector('#content');
  root.setAttribute('aria-busy', 'false');
  switch (page) {
    case 'overview': {
      const a = data.analytics;
      const rows = a.recentTransactions.filter(item => match(query, item.transaction_id, label(item.type),
        item.sender?.name || 'Institute', item.receiver?.name, item.amount, rupees(item.amount),
        label(item.status), formatDate(item.createdAt)));
      root.innerHTML = `<div class="grid">
        ${gridCard('Institute balance', rupees(a.instituteBalance))}
        ${gridCard('Students', number.format(a.users.students), isAdmin() ? 'inspect-students' : 'directory')}
        ${isAdmin() ? gridCard('Vendor accounts', number.format(a.users.vendors), 'inspect-vendors') : gridCard('IDs awaiting review', number.format(a.pendingTasks.kyc), 'reviews')}
        ${gridCard('Open tickets', number.format(a.pendingTasks.complaints), 'support')}
      </div>
      ${toolbar('Search recent transactions')}
      ${table('Recent transactions', ['Transaction', 'Parties', 'Amount', 'Status', 'Date'], rows, item => `<tr>
        <td><strong>${h(label(item.type))}</strong><small>${h(item.transaction_id)}</small></td>
        <td>${h(item.sender?.name || 'Institute')}${item.receiver ? ` to ${h(item.receiver.name)}` : ''}</td>
        <td class="numeric">${rupees(item.amount)}</td><td>${badge(item.status)}</td><td>${formatDate(item.createdAt)}</td></tr>`,
      query ? 'No matching transactions.' : 'No recent transactions.', { action: actionLink('Review IDs', 'reviews') })}`;
      break;
    }
    case 'treasury': {
      const rows = data.history.filter(row => match(query, row.description, row.transaction_id, row.sender?.name,
        row.amount, rupees(row.amount), formatDate(row.createdAt)));
      root.innerHTML = toolbar('Search funding entries') + table('Funding history', ['Entry', 'Recorded by', 'Amount', 'Date'], rows, row => `<tr>
        <td><strong>${h(row.description || 'Institute funds')}</strong><small>${h(row.transaction_id)}</small></td>
        <td>${h(row.sender?.name || 'System')}</td><td class="numeric">${rupees(row.amount)}</td><td>${formatDate(row.createdAt)}</td></tr>`,
      'No matching funding entries.', { paged: true, action: isAdmin() ? button('Record funds', 'funds', '', 'primary') : '' });
      break;
    }
    case 'payouts': {
      const rows = data.requests.filter(row => match(query, row.sender?.name, row.sender?.email, row.transaction_id,
        row.amount, rupees(row.amount), row.status === 'approved' ? 'Awaiting transfer' : label(row.status), formatDate(row.createdAt))
        && (!filter || row.status === filter));
      root.innerHTML = toolbar('Search payout requests', [['', 'All requests'], ['pending', 'Pending approval'], ['approved', 'Awaiting transfer']]) +
        table('Payout queue', ['Merchant', 'Amount', 'Status', 'Requested', 'Action'], rows, row => `<tr>
          <td>${person(row.sender)}</td><td class="numeric">${rupees(row.amount)}</td>
          <td>${row.status === 'approved' ? '<span class="pill good">Awaiting transfer</span>' : badge(row.status)}</td>
          <td>${formatDate(row.createdAt)}</td><td>${button('View payout', 'payout', row._id, 'link-button')}</td></tr>`,
        'No matching payout requests.', { paged: true });
      break;
    }
    case 'directory': {
      root.innerHTML = toolbar('Search by name or email', isAdmin() ? [['', 'Students and vendors'], ['student', 'Students'], ['vendor', 'Vendors']] : []) +
        table('Accounts', ['Name', 'Role', 'Access', 'Identity', 'Action'], data.users, row => `<tr>
          <td>${person(row)}</td><td>${h(label(row.role))}</td><td>${badge(row.status)}</td><td>${badge(row.kycStatus)}</td>
          <td>${button('View account', 'person', row._id, 'link-button')}</td></tr>`,
        'No matching accounts.', { serverPaged: true, hasMore: data.hasMore });
      break;
    }
    case 'inspect-students':
    case 'inspect-vendors':
    case 'inspect-subadmins': {
      const { role, title, search } = inspections[page];
      const staff = role === 'subadmin';
      const statuses = [['', 'All statuses'], ['active', 'Active'], ['suspended', 'Suspended'], ...(!staff ? [['frozen', 'Frozen']] : [])];
      const action = staff ? button('Add sub-admin', 'add-staff', '', 'primary')
        : role === 'student' ? button('Freeze all accounts', 'freeze-all') : '';
      root.innerHTML = toolbar(search, statuses) +
        table(title, ['Name', 'Access', staff ? 'Created' : 'Identity', 'Action'], data.users, row => `<tr>
          <td>${person(row)}</td><td>${badge(row.status)}</td><td>${staff ? formatDate(row.createdAt) : badge(row.kycStatus)}</td>
          <td>${button('Inspect', 'inspect', row._id, 'link-button')}</td></tr>`, 'No matching accounts.',
        { serverPaged: true, hasMore: data.hasMore, action });
      break;
    }
    case 'frozen': {
      root.innerHTML = toolbar('Search by name or email') +
        table('Frozen student wallets', ['Student', 'Identity', 'Action'], data.users, row => `<tr>
          <td>${person(row)}</td><td>${badge(row.kycStatus)}</td>
          <td>${button('Review wallet', 'review-wallet', row._id, 'link-button')}</td></tr>`,
        'No matching frozen wallets.', { serverPaged: true, hasMore: data.hasMore });
      break;
    }
    case 'reviews': {
      root.innerHTML = toolbar('Search identity submissions', isAdmin() ? [['', 'All submissions'], ['student', 'Students'], ['vendor', 'Vendors']] : []) +
        table('Pending submissions', ['Applicant', 'Review', 'Submitted', 'Action'], data.users, row => `<tr>
          <td>${person(row)}</td><td>${h(label(row.role))}</td><td>${formatDate(row.kycSubmittedAt || row.createdAt)}</td>
          <td>${button('Review document', 'review', row._id, 'link-button')}</td></tr>`,
        'No matching ID submissions.', { serverPaged: true, hasMore: data.hasMore });
      break;
    }
    case 'support': {
      const statuses = [['unresolved', 'Needs reply'], ...(!isAdmin() ? [['escalated', 'Awaiting admin']] : []), ['resolved', 'Resolved']];
      root.innerHTML = toolbar('Search support tickets', statuses) +
        table('Support tickets', ['Subject', 'Submitted by', 'Status', 'Date', 'Action'], data.complaints, row => `<tr>
          <td><strong>${h(row.title)}</strong></td><td>${person(row.student)}</td>
          <td>${row.escalatedAt && row.status !== 'resolved' ? `<span class="pill">${h(ticketStatus(row))}</span>` : badge(row.status)}</td>
          <td>${formatDate(row.createdAt)}</td><td>${button('View ticket', 'ticket', row._id, 'link-button')}</td></tr>`,
        'No matching tickets.', { serverPaged: true, hasMore: data.hasMore });
      break;
    }
    case 'notices': {
      if (!isAdmin()) {
        const rows = data.notifications.filter(row => match(query, row.title, row.message));
        root.innerHTML = toolbar('Search notifications') + table('Inbox', ['Title', 'Type', 'Date', 'Status'],
          rows, row => `<tr><td><strong>${h(row.title)}</strong><small>${h(row.message)}</small></td>
          <td>${h(label(row.type))}</td><td>${formatDate(row.createdAt)}</td>
          <td>${row.isRead ? 'Read' : button('Mark as read', 'read-notice', row._id, 'link-button')}</td></tr>`,
          'No matching notifications.', { paged: true, action: data.notifications.some(row => !row.isRead)
            ? button('Mark all as read', 'read-all') : '' });
        break;
      }
      const rows = data.notifications.filter(row => match(query, row.title, row.message, row.recipient?.name, row.recipient?.email));
      root.innerHTML = toolbar('Search notifications') +
        table('Notification log', ['Title', 'Recipient', 'Type', 'Date'], rows, row => `<tr>
          <td><strong>${h(row.title)}</strong><small>${h(row.message)}</small></td><td>${person(row.recipient)}</td>
          <td>${h(label(row.type))}</td><td>${formatDate(row.createdAt)}</td></tr>`, 'No matching notifications.',
        { paged: true, action: button('Compose notice', 'notice', '', 'primary') });
      break;
    }
  }
}

function form(body, submit, cls = '') {
  return `<form id="edit" class="stack">${body}<div class="actions"><button type="submit" class="${cls}">${h(submit)}</button></div></form>`;
}
const field = (title, name, { type = 'text', extra = '' } = {}) => `<label>${h(title)}<input name="${h(name)}" type="${h(type)}" ${extra}></label>`;
const textBox = (title, name, max, required = true) =>
  `<label>${h(title)}<textarea name="${h(name)}" maxlength="${max}"${required ? ' required' : ''}></textarea></label>`;
const message = '<p id="dialog-error" class="message error" role="alert"></p>';
const checkedFile = raw => {
  if (!raw) return null;
  try {
    const url = new URL(raw, location.origin);
    return (url.origin === location.origin && url.pathname.startsWith('/uploads/')) ||
      (url.protocol === 'https:' && url.hostname === 'res.cloudinary.com') ? url : null;
  } catch { return null; }
};
function attachment(raw, alt, review = false) {
  const url = checkedFile(raw);
  if (!url) return '<p class="muted">The attachment is unavailable.</p>';
  if (/\.pdf$/i.test(url.pathname) || url.pathname.includes('/raw/')) {
    return `<a class="file-link" href="${h(url.href)}" target="_blank" rel="noopener noreferrer"${review ? ' data-review-file' : ''}>Open document</a>`;
  }
  return `<img class="document" src="${h(url.href)}" alt="${h(alt)}"${review ? ' data-review-image' : ''}>`;
}

function showDialog(title, content, handler, { mode = '' } = {}) {
  dialog.dataset.mode = mode;
  document.querySelector('#dialog-heading').textContent = title;
  dialogBody.innerHTML = `<div class="stack">${message}${content}</div>`;
  dialogBody.scrollTop = 0;
  dialogAction = handler;
  if (!dialog.open) dialog.showModal();
}

function showCompletion(text) {
  showDialog('Done', `<div class="completion-copy">
    <span class="completion-icon" aria-hidden="true">✓</span>
    <p>${h(text)}</p>
    <button type="button" id="approve-completion">OK</button>
  </div>`, null, { mode: 'completion' });
  const ok = dialog.querySelector('#approve-completion');
  ok.addEventListener('click', () => dialog.close());
  ok.focus();
}

async function mutate(operation, success, control = null) {
  if (dialogBusy) return;
  dialogBusy = true;
  const issue = dialog.open ? dialog.querySelector('#dialog-error') : document.querySelector('#notice');
  if (issue) issue.textContent = '';
  const buttons = control ? [control] : [...dialog.querySelectorAll('button:not([disabled])')];
  buttons.forEach(element => { element.disabled = true; });
  try {
    const result = await operation();
    if (!user) return;
    showCompletion(typeof success === 'function' ? success(result) : success);
    void load();
  } catch (error) {
    if (issue?.isConnected) {
      issue.classList.add('error');
      issue.textContent = error.message;
    }
  } finally {
    dialogBusy = false;
    buttons.forEach(element => { element.disabled = false; });
  }
}

function showAccount(row) {
  const student = row.role === 'student';
  const frozenStudent = student && row.status === 'frozen';
  const canFreezeStudent = student && row.status === 'active' && isAdmin();
  const options = (frozenStudent ? [] : ['active', 'frozen', 'suspended']).filter(status => status !== row.status
    && (status !== 'frozen' || (!student && row.role !== 'subadmin')));
  const updateStatus = (status, success) => mutate(() => api('/users/status', {
    method: 'POST', body: { userId: row._id, status, expectedStatus: row.status },
  }), success);
  showDialog('Account details', details(detail('Name', row.name), detail('Email', row.email), detail('Role', label(row.role)),
    detail('Account status', label(row.status))) +
    (student ? '<p id="fee-total" role="status">Loading canteen fee charges…</p>' : '') +
    (frozenStudent ? '<p>The student wallet is locked. A sub-admin can unlock it from Frozen accounts after reviewing the student’s records and recorded spend.</p>' : '') +
    (canFreezeStudent ? '<div class="actions"><button type="button" id="freeze-student" class="secondary">Freeze student wallet</button></div>' : '') +
    (options.length ? form(`<label>Change account status<select name="status" required><option value="">Select a status</option>${options.map(status =>
      `<option value="${status}">${h(label(status))}</option>`).join('')}</select></label>`, 'Review status change') : ''),
  values => showDialog('Confirm account status', `<p>${h(row.name)}’s account will change from ${h(label(row.status).toLowerCase())} to ${h(label(values.status).toLowerCase())}.</p>` +
    form('', 'Confirm status change'), () => updateStatus(values.status, 'Account status updated.')));
  dialog.querySelector('#freeze-student')?.addEventListener('click', () => {
    showDialog('Freeze student wallet', `<p>${h(row.name)} can still view their balance, fees, and history. Payments and refunds will pause until a sub-admin reviews the student account and recorded spend.</p>` +
      form('', 'Confirm wallet freeze'), () => updateStatus('frozen', 'Student wallet frozen and added to the sub-admin review queue.'));
  });
  if (row.role === 'student') {
    const text = document.querySelector('#fee-total');
    api(`/users/${row._id}/fees`).then(result => {
      text.textContent = `Canteen fee balance: ${rupees(result.totalPaise / 100)}`;
    }).catch(error => { text.textContent = error.message; });
  }
}

function showFreezeAll() {
  showDialog('Freeze all student wallets',
    `<p>All currently active student wallets will be frozen. Payments and refunds will pause, with balances and history still visible.</p>
    <p>Vendors, staff, and suspended accounts are excluded. Each frozen wallet must be reviewed by a sub-admin before it can be unlocked.</p>` +
    form('', 'Freeze all student wallets'), () => mutate(
      () => api('/users/freeze-all', { method: 'POST', body: { confirm: true } }),
      result => result.message
    ));
}

async function showInspection(id, role) {
  const title = `${label(role)} inspection`;
  showDialog(title, `<p id="inspection-loading" class="loading-status loading-center" role="status">
    ${loadingIcon}<span>Loading account activity…</span></p>`, null, { mode: 'inspection' });
  const loading = dialog.querySelector('#inspection-loading');
  let report;
  try {
    report = await api(`/users/${id}/inspection`);
    if (report.account.role !== role) throw new Error('This account does not match the selected directory.');
  } catch (error) {
    if (loading.isConnected && dialog.open) {
      showDialog(title, `<p class="message error" role="alert">${h(error.message)}</p>
        <button type="button" class="secondary" id="retry-inspection">Try again</button>`, null, { mode: 'inspection' });
      dialog.querySelector('#retry-inspection').addEventListener('click', () => showInspection(id, role));
    }
    return;
  }
  if (!loading.isConnected || !dialog.open) return;
  const { account, activity, totalPaise, dailySpentPaise, limitPaise, identityReviews, resolvedTickets } = report;
  const suspended = account.status === 'suspended';
  const statusAction = suspended ? 'Unsuspend account' : 'Suspend account';
  const staff = role === 'subadmin';
  const accountSummary = details(detail('Name', account.name), detail('Email', account.email),
    detail('Access', label(account.status)), detail('Created', formatDate(account.createdAt)),
    ...(!staff ? [detail('Identity', label(account.kycStatus))] : []),
    ...(account.role === 'student' ? [
      detail('Canteen fee balance', rupees(totalPaise / 100)),
      detail('Spent today', rupees(dailySpentPaise / 100)),
      detail('Daily limit', rupees(limitPaise / 100)),
      detail('Remaining today', rupees(Math.max(0, limitPaise - dailySpentPaise) / 100)),
    ] : staff ? [
      detail('ID reviews', number.format(identityReviews)),
      detail('Tickets resolved', number.format(resolvedTickets)),
    ] : [detail('Wallet balance', rupees(account.walletBalance))]));
  const renderActivityRow = item => `<tr>
    <td><strong>${h(item.action)}</strong>${item.reference ? `<small>${h(item.reference)}</small>` : ''}</td>
    <td>${h(item.actor?.name || '—')}</td>
    <td>${item.from ? `${h(label(item.from))} → ` : ''}${item.to ? h(label(item.to)) : ''}
      ${typeof item.amountPaise === 'number' ? h(rupees(item.amountPaise / 100)) : item.to ? '' : '—'}</td>
    <td>${formatDate(item.at)}</td></tr>`;
  showDialog(title, `<section class="stack"><h3>${h(account.name)}</h3>${accountSummary}
    <div class="actions"><button type="button" class="secondary" id="inspection-status">${statusAction}</button></div></section>
    <section class="stack"><h3>Recent account activity</h3>
    <input type="search" id="inspection-search" aria-label="Search account activity" placeholder="Search event, actor, reference or amount"${activity.length ? '' : ' disabled'}>
    ${activity.length ? `<div class="table-scroll" tabindex="0" aria-label="Recent account activity">
    <table><thead><tr><th scope="col">Event</th><th scope="col">Actor</th><th scope="col">Change or amount</th><th scope="col">Date</th></tr></thead>
    <tbody>${activity.map(renderActivityRow).join('')}</tbody></table></div>
    <p class="muted" id="inspection-no-results" role="status" hidden>No matching account activity.</p>`
    : '<p class="muted">No account activity was recorded.</p>'}</section>`, null, { mode: 'inspection' });
  if (activity.length) {
    const log = dialog.querySelector('[aria-label="Recent account activity"]');
    const tbody = log.querySelector('tbody');
    const empty = dialog.querySelector('#inspection-no-results');
    dialog.querySelector('#inspection-search').addEventListener('input', event => {
      const term = event.target.value.trim();
      const rows = activity.filter(item => {
        const amount = typeof item.amountPaise === 'number' ? item.amountPaise / 100 : null;
        return match(term, item.action, item.reference, item.actor?.name, item.actor?.email,
          label(item.from), label(item.to), formatDate(item.at), amount, rupees(amount));
      });
      tbody.innerHTML = rows.map(renderActivityRow).join('');
      log.hidden = !rows.length;
      empty.hidden = !!rows.length;
    });
  }
  dialog.querySelector('#inspection-status').addEventListener('click', () => {
    const explanation = suspended
      ? account.restoreFrozenWalletOnUnsuspend ? 'Signing in will be available again. The student wallet stays frozen until a sub-admin completes its review.'
        : 'This account will be able to sign in again.'
      : 'This account will lose access and its current sessions will expire.';
    showDialog(statusAction, `<p>${h(account.name)}. ${h(explanation)}</p>` + form('', statusAction), () => mutate(
      () => api('/users/status', { method: 'POST', body: {
        userId: account._id, status: suspended ? 'active' : 'suspended', expectedStatus: account.status,
      } }),
      result => result.user.status === 'suspended' ? 'Account suspended.'
        : result.user.status === 'frozen' ? 'Account unsuspended. Its wallet is still frozen.' : 'Account unsuspended.'
    ));
  });
}

function showFrozenWallet(row) {
  showDialog('Review frozen wallet', details(detail('Student', row.name), detail('Email', row.email),
    detail('Identity status', label(row.kycStatus))) +
    '<h3>Student ID on file</h3>' +
    (row.kycDocument ? attachment(row.kycDocument, 'Student ID on file') : '<p class="muted">There is no student ID on file.</p>') +
    `<p id="fee-balance" role="status">Loading canteen fee balance…</p>
    <form id="edit" class="stack">
      ${field('Amount paid to the institute (₹)', 'amountPaid', { extra: 'required inputmode="decimal" maxlength="16" aria-describedby="fee-balance payment-hint dialog-error"' })}
      <p id="payment-hint" class="muted">Enter the amount already received by the institute, or 0 if no payment was made.</p>
      <p id="remaining-fees" role="status"></p>
      <label class="review-check"><input name="reviewed" type="checkbox" required> I reviewed the student’s records and confirmed the amount received.</label>
      <div class="actions"><button id="unlock-wallet" type="submit" disabled>Save and unlock wallet</button></div>
    </form>`, values => {
    if (feePaise === null) return;
    const amount = values.amountPaid.trim();
    const paidPaise = parseAmount(amount);
    if (paidPaise === null || paidPaise > Math.max(0, feePaise)) {
      issue.textContent = paidPaise === null ? 'Enter an amount in rupees with up to two decimal places.'
        : `The payment cannot exceed ${rupees(Math.max(0, feePaise) / 100)} outstanding.`;
      amountPaid.setAttribute('aria-invalid', 'true');
      amountPaid.focus();
      return;
    }
    mutate(() => api(`/users/${row._id}/unlock-wallet`, {
      method: 'POST', body: { reviewed: values.reviewed === 'on', amountPaid: amount },
    }), result => result.paidPaise
      ? `Recorded ${rupees(result.paidPaise / 100)} paid to the institute and unlocked the wallet.`
      : 'Student wallet unlocked.');
  });
  const parseAmount = amount => {
    if (!/^\d+(?:\.\d{1,2})?$/.test(amount)) return null;
    const [rupeesEntered, paiseEntered = ''] = amount.split('.');
    const enteredPaise = Number(rupeesEntered) * 100 + Number(paiseEntered.padEnd(2, '0'));
    return Number.isSafeInteger(enteredPaise) ? enteredPaise : null;
  };
  let feePaise = null;
  const amountPaid = dialog.querySelector('[name="amountPaid"]');
  const issue = dialog.querySelector('#dialog-error');
  const remaining = dialog.querySelector('#remaining-fees');
  const recorded = dialog.querySelector('#fee-balance');
  amountPaid.closest('label').after(issue);
  const preview = () => {
    const paidPaise = parseAmount(amountPaid.value.trim());
    remaining.textContent = feePaise !== null && paidPaise !== null && paidPaise <= Math.max(0, feePaise)
      ? `Balance after payment: ${rupees((feePaise - paidPaise) / 100)}` : '';
  };
  amountPaid.addEventListener('input', () => {
    issue.textContent = '';
    amountPaid.removeAttribute('aria-invalid');
    preview();
  });
  const unlock = dialog.querySelector('#unlock-wallet');
  api(`/users/${row._id}/fees`).then(result => {
    if (!recorded.isConnected) return;
    feePaise = result.totalPaise;
    recorded.textContent = `Current canteen fee balance: ${rupees(feePaise / 100)}`;
    unlock.disabled = false;
    preview();
  }).catch(error => {
    if (recorded.isConnected) {
      recorded.textContent = 'The canteen fee balance is unavailable.';
      issue.textContent = error.message;
    }
  });
}

function showReview(row) {
  showDialog('Review identity document', details(detail('Applicant', row.name), detail('Role', label(row.role)),
    detail('Submitted', formatDate(row.kycSubmittedAt || row.createdAt))) +
    attachment(row.kycDocument, 'Submitted identity document', true) +
    `<p id="file-status" role="status">Open or preview the document before approving.</p>
    <form id="edit" class="stack">
      ${textBox('Reason for requesting a new ID', 'reason', 300, false)}
      <div class="actions"><button id="approve-id" name="decision" value="approve" type="submit" disabled>Approve ID</button>
      <button class="secondary" name="decision" value="reject" type="submit">Request new ID</button></div>
    </form>`, (values, submit) => {
    const action = submit.value;
    if (action === 'reject' && !values.reason.trim()) {
      dialog.querySelector('#dialog-error').textContent = 'Enter a reason so the applicant knows what to correct.';
      return;
    }
    mutate(() => api('/kyc-approve', { method: 'POST', body: {
      vendorId: row._id, document: row.kycDocument, action, rejectionReason: values.reason.trim(),
    } }), action === 'approve' ? 'Identity approved.' : 'A new identity document was requested.');
  });
  const approve = dialog.querySelector('#approve-id');
  const fileStatus = dialog.querySelector('#file-status');
  const ready = () => {
    approve.disabled = false;
    fileStatus.textContent = 'Document opened. Check that the details match.';
  };
  const image = dialog.querySelector('[data-review-image]');
  if (image) {
    if (image.complete && image.naturalWidth) ready();
    else image.addEventListener('load', ready, { once: true });
    image.addEventListener('error', () => { fileStatus.textContent = 'The document could not be loaded.'; }, { once: true });
  }
  dialog.querySelector('[data-review-file]')?.addEventListener('click', ready, { once: true });
}

function showPayout(row) {
  const bank = row.payoutBank || row.sender?.bankDetails;
  const bankInfo = details(detail('Merchant', row.sender?.name), detail('Amount', rupees(row.amount)), detail('Status', label(row.status)),
    detail('Bank', bank?.bankName), detail('Account number', bank?.accountNo), detail('IFSC', bank?.ifsc));
  const legacy = row.payoutBank ? '' : '<p class="muted">For this older request, confirm the bank details with the merchant before transferring.</p>';
  const send = (action, reference) => api('/redeem-approve', {
    method: 'POST', body: { transactionId: row._id, action, transferReference: reference },
  });
  if (row.status === 'approved') {
    showDialog('Record completed transfer', bankInfo + legacy +
      form('<p>Enter the bank reference after the transfer has completed.</p>' +
        field('Bank transfer reference', 'reference', { extra: 'required minlength="4" maxlength="80"' }), 'Record transfer'),
    values => mutate(() => send('settle', values.reference), 'Bank transfer recorded.'));
    return;
  }

  showDialog('Review payout', bankInfo + legacy + `<form id="edit" class="actions">
    <button name="decision" type="submit" value="approve">Approve request</button>
    <button class="danger" name="decision" type="submit" value="reject">Decline request</button></form>`, (_, submit) => {
    const approve = submit.value === 'approve';
    showDialog(approve ? 'Approve payout?' : 'Decline payout?',
      `<p>${approve ? 'This request will await a manual bank transfer.' : 'The amount will return to the vendor’s available balance.'}</p>` +
      form('', approve ? 'Confirm approval' : 'Confirm decline', approve ? '' : 'danger'),
    () => mutate(() => send(submit.value), approve ? 'Payout approved.' : 'Payout declined and balance restored.'));
  });
}

function showTicket(row) {
  const summary = details(detail('Subject', row.title), detail('Submitted by', row.student?.name),
    detail('Status', ticketStatus(row)), detail('Date', formatDate(row.createdAt))) +
    `<p class="text-block">${h(row.description)}</p>` + (row.screenshot ? attachment(row.screenshot, 'Support ticket attachment') : '') +
    (row.escalatedAt ? details(detail('Escalated by', row.escalatedBy?.name), detail('Escalated on', formatDate(row.escalatedAt)),
      detail('Escalation reason', row.escalationReason)) : '');
  if (row.status === 'resolved') {
    showDialog('Resolved ticket', summary + `<div class="card"><h3>${h(row.resolvedBy ? 'Reply from ' + row.resolvedBy.name : 'Reply')}</h3>
      <p class="text-block">${h(row.response || 'No written reply was recorded.')}</p></div>`);
  } else if (!isAdmin() && row.escalatedAt) {
    showDialog('Ticket awaiting admin', summary);
  } else {
    showDialog('Reply to support ticket', summary + form(textBox('Reply', 'response', 2000), 'Send reply and resolve') +
      (!isAdmin() ? '<div class="actions"><button type="button" id="escalate-ticket" class="secondary">Escalate to admin</button></div>' : ''),
      values => mutate(() => api(`/complaints/${row._id}/resolve`, { method: 'POST', body: { response: values.response } }),
      'Reply sent and ticket resolved.'));
    dialog.querySelector('#escalate-ticket')?.addEventListener('click', () => {
      showDialog('Escalate to admin', summary + form(textBox('Reason for escalating (staff only)', 'reason', 1000), 'Send to admin'),
        values => mutate(() => api(`/complaints/${row._id}/escalate`, { method: 'POST', body: { reason: values.reason } }),
        'Ticket sent to the admin queue.'));
    });
  }
}

function showFunds() {
  showDialog('Record institute funds', form(field('Amount in ₹', 'amount', { extra: 'required inputmode="decimal" maxlength="15"' }) +
    field('Description', 'description', { extra: 'required maxlength="250"' }), 'Review addition'), values => {
    if (!/^\d+(\.\d{1,2})?$/.test(values.amount.trim()) || Number(values.amount) <= 0) {
      dialog.querySelector('#dialog-error').textContent = 'Enter a positive amount with up to two decimal places.';
      return;
    }
    const requestId = crypto.randomUUID();
    showDialog('Confirm treasury addition', details(detail('Amount', rupees(Number(values.amount))), detail('Description', values.description)) +
      form('', 'Record funds'), () => mutate(() => api('/add-institute-funds', {
        method: 'POST', body: { ...values, requestId },
      }), result => `Funds recorded. Institute balance is ${rupees(result.balance)}.`));
  });
}

function showAddStaff() {
  showDialog('Add sub-admin account', form(field('Name', 'name', { extra: 'required maxlength="100"' }) +
    field('Email', 'email', { type: 'email', extra: 'required maxlength="254"' }) +
    field('Password', 'password', { type: 'password', extra: 'required minlength="8" maxlength="72" autocomplete="new-password"' }),
  'Create sub-admin'), values => mutate(() => api('/subadmins', { method: 'POST', body: values }), 'Sub-admin account created.'));
}

function showNotice() {
  const groups = [['students', 'Students'], ['vendors', 'Vendors'], ['subadmins', 'Sub-admins'], ['all', 'All app accounts'], ['specific', 'One email address']];
  showDialog('Compose notification', form(`<label>Audience<select name="targetGroup">${groups.map(([key, title]) =>
    `<option value="${key}">${title}</option>`).join('')}</select></label>
    <div id="recipient" hidden>${field('Recipient email', 'targetEmail', { type: 'email' })}</div>` +
    field('Title', 'title', { extra: 'required maxlength="120"' }) + textBox('Message', 'message', 1000), 'Review notification'), values => {
    const audience = values.targetGroup === 'specific' ? values.targetEmail : groups.find(([key]) => key === values.targetGroup)?.[1];
    showDialog('Confirm notification', details(detail('Audience', audience), detail('Title', values.title)) +
      `<p class="text-block">${h(values.message)}</p>` + form('', 'Send notification'),
    () => mutate(() => api('/broadcast-notification', { method: 'POST', body: values }), result => result.message));
  });
  const recipient = document.querySelector('#recipient');
  const address = recipient.querySelector('input');
  dialog.querySelector('[name="targetGroup"]').addEventListener('change', event => {
    address.required = event.target.value === 'specific';
    recipient.hidden = !address.required;
  });
}

app.addEventListener('submit', event => {
  if (event.target.id !== 'search') return;
  event.preventDefault();
  const fields = new FormData(event.target);
  query = fields.get('query').trim();
  filter = fields.get('filter') ?? filter;
  listPage = 1;
  if (usesServerPaging()) load();
  else render();
});
app.addEventListener('change', event => {
  if (event.target.name === 'filter' && event.target.form?.id === 'search') event.target.form.requestSubmit();
});
app.addEventListener('click', async event => {
  const control = event.target.closest('[data-action]');
  if (!control || !user) return;
  const { action, id } = control.dataset;
  const row = id && (data?.users || data?.requests || data?.complaints || []).find(item => item._id === id);
  if (action === 'sign-out') {
    if (!sessionLoading.hidden) return;
    control.disabled = true;
    showSessionLoading('Signing out…');
    try { await request('session', { method: 'DELETE', signal: sessionTimeout() }); login(); }
    catch (error) {
      control.disabled = false;
      const alert = document.querySelector('#notice');
      if (alert) {
        alert.classList.add('error');
        alert.textContent = error.name === 'TimeoutError' ? 'Sign-out took too long. Try again.' : error.message;
      }
    } finally {
      hideSessionLoading(control.isConnected ? control : document.querySelector('#sign-in [name="email"]'));
    }
  }
  if (action === 'refresh') load();
  if (['previous', 'next', 'clear-search'].includes(action)) {
    if (action === 'clear-search') { query = ''; listPage = 1; }
    else listPage += action === 'previous' ? -1 : 1;
    if (usesServerPaging()) load();
    else render();
  }
  if (!isAdmin() && (action === 'read-all' || action === 'read-notice')) {
    const path = action === 'read-all' ? 'inbox/read' : `inbox/${encodeURIComponent(id)}/read`;
    await mutate(() => request(path, { method: 'PUT' }),
      action === 'read-all' ? 'All notifications marked as read.' : 'Notification marked as read.', control);
  }
  if (action === 'inspect' && row && isAdmin() && inspections[page]) showInspection(row._id, inspections[page].role);
  if (action === 'person' && row) showAccount(row);
  if (action === 'review-wallet' && row && page === 'frozen' && !isAdmin()) showFrozenWallet(row);
  if (action === 'freeze-all' && isAdmin() && page === 'inspect-students') showFreezeAll();
  if (action === 'review' && row) showReview(row);
  if (action === 'payout' && row && isAdmin()) showPayout(row);
  if (action === 'ticket' && row) showTicket(row);
  if (action === 'funds' && isAdmin()) showFunds();
  if (action === 'add-staff' && isAdmin()) showAddStaff();
  if (action === 'notice' && isAdmin()) showNotice();
});
dialog.addEventListener('submit', event => {
  if (event.target.id !== 'edit') return;
  event.preventDefault();
  if (!dialogBusy) dialogAction?.(Object.fromEntries(new FormData(event.target)), event.submitter);
});
dialog.addEventListener('close', () => {
  if (dialog.dataset.mode === 'completion' && !document.activeElement?.closest('#workspace')) {
    document.querySelector('#workspace')?.focus();
  }
});
dialog.addEventListener('cancel', event => { if (dialogBusy) event.preventDefault(); });
document.querySelector('#close-dialog').addEventListener('click', () => { if (!dialogBusy) dialog.close(); });
window.addEventListener('hashchange', load);
checkSession();
