// The page. It only ever adds text through textContent, so nothing a person types can become markup.

const STATUS = {
  pending: 'Waiting for a decision',
  approved: 'Approved, paying',
  rejected: 'Rejected',
  paid: 'Paid',
  failed: 'Payment failed',
};
const HISTORY = {
  requested: 'asked for it',
  approved: 'approved it',
  rejected: 'rejected it',
  paid: 'paid it',
  failed: 'couldn’t pay it',
  retried: 'tried the payment again',
};
const NAMES = { 'policy:auto-approve': 'The small credit rule', worker: 'The payment worker' };

const $ = (id) => document.getElementById(id);
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const money = (cents) => dollars.format(cents / 100);
const time = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
const nameOf = (id) => NAMES[id] ?? id;

let me = { id: '', roles: [], limits: {} };
const open = new Set();
/** The key for what's in the form. It stays the same until the server answers, so sending again can't pay twice. */
let requestKey = crypto.randomUUID();

async function call(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api${path}`, { signal: AbortSignal.timeout(10_000), ...options });
  } catch {
    throw new Error('No answer from Credit Desk. Check your connection, then try again.');
  }
  const body = await response.json().catch(() => null);
  if (response.ok) return body;
  const error = new Error(body?.error?.message ?? 'Credit Desk isn’t available right now. Try again shortly.');
  error.known = Boolean(body?.error) && response.status < 500;
  throw error;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function note(id, text, bad = false) {
  $(id).textContent = text;
  $(id).classList.toggle('bad', bad);
}

function button(text, className, action) {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', async () => {
    node.disabled = true;
    try {
      await action();
    } catch (error) {
      note('list-note', error.message, true);
    } finally {
      node.disabled = false;
    }
  });
  return node;
}

const decide = (credit, action) => async () => {
  await call(`/credits/${credit.id}/${action}`, { method: 'POST' });
  await refresh();
};

function creditRow(credit) {
  const row = element('li', 'credit');
  const details = element('div', 'details');
  details.append(
    element('p', 'customer', credit.customerId),
    element('p', 'reason', credit.reason),
    element('p', 'by', `${credit.requestedBy}, ${time.format(new Date(credit.createdAt))}`),
  );
  row.append(
    element('p', 'amount', money(credit.amountCents)),
    details,
    element('p', `status ${credit.status}`, STATUS[credit.status]),
  );

  const actions = element('div', 'actions');
  const approver = me.roles.includes('approver');
  if (credit.status === 'pending' && approver && credit.requestedBy !== me.id) {
    actions.append(
      button('Approve', 'primary', decide(credit, 'approve')),
      button('Reject', '', decide(credit, 'reject')),
    );
  } else if (credit.status === 'pending' && approver) {
    actions.append(element('p', 'by', 'You asked for this, so someone else has to decide.'));
  } else if (credit.status === 'failed' && approver) {
    actions.append(button('Try the payment again', 'primary', decide(credit, 'retry')));
  }

  const history = element('ol', 'history');
  history.hidden = true;
  const toggle = button('History', 'quiet', async () => {
    if (open.delete(credit.id)) {
      history.hidden = true;
    } else {
      open.add(credit.id);
      await showHistory();
    }
    toggle.setAttribute('aria-expanded', String(!history.hidden));
  });
  toggle.setAttribute('aria-expanded', 'false');
  async function showHistory() {
    const answer = await call(`/credits/${credit.id}`);
    history.replaceChildren(...answer.history.map((h) => element('li', '', historyLine(h))));
    history.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
  }
  if (open.has(credit.id)) showHistory().catch(() => {});
  actions.append(toggle);
  row.append(actions, history);
  return row;
}

function historyLine({ actor, action, at, detail }) {
  const cause = detail?.error ? ` (${detail.error})` : '';
  return `${nameOf(actor)} ${HISTORY[action] ?? action}${cause}, ${time.format(new Date(at))}`;
}

const EMPTY = {
  '': 'No credits yet. The first one you give shows up here.',
  pending: 'Nothing is waiting for a decision.',
  failed: 'No payment has failed.',
};
let shown = '';

async function refresh() {
  const status = document.querySelector('input[name=status]:checked').value;
  const [{ credits }, budget] = await Promise.all([
    call(`/credits?limit=50${status ? `&status=${status}` : ''}`),
    call('/budget'),
  ]);
  $('budget').value = budget.spentCents / budget.limitCents;
  $('budget-text').textContent = `${money(budget.spentCents)} of ${money(budget.limitCents)} given`;
  note('list-note', credits.length === 0 ? EMPTY[status] : '');
  // Rebuilding the list would take the focus away from whoever is using it, so only do it when something changed.
  const next = JSON.stringify([status, credits]);
  if (next === shown) return;
  shown = next;
  $('list').replaceChildren(...credits.map(creditRow));
}

/** "12.50" to 1250, by text, because 12.5 * 100 isn't always exact. */
function toCents(text) {
  const match = text.trim().match(/^\$?(\d{1,6})(?:\.(\d{1,2}))?$/);
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

$('form').addEventListener('input', () => {
  requestKey = crypto.randomUUID();
});
$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const amountCents = toCents($('amount').value);
  if (!amountCents) return note('form-note', 'Write the amount in dollars, for example 12.50.', true);
  $('send').disabled = true;
  try {
    const { credit } = await call('/credits', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': requestKey },
      body: JSON.stringify({ customerId: $('customer').value.trim(), amountCents, reason: $('reason').value }),
    });
    const next = credit.status === 'pending' ? 'A team lead has to approve it.' : 'It is being paid.';
    note('form-note', `${money(credit.amountCents)} for ${credit.customerId} saved. ${next}`);
    $('form').reset();
    requestKey = crypto.randomUUID();
    await refresh().catch(() => {});
  } catch (error) {
    note('form-note', error.known ? error.message : `${error.message} It is safe to press Give credit again.`, true);
  } finally {
    $('send').disabled = false;
  }
});

const refreshQuietly = () => refresh().catch((error) => note('list-note', error.message, true));
for (const input of document.querySelectorAll('input[name=status]')) input.addEventListener('change', refreshQuietly);
setInterval(() => {
  if (!document.hidden) refreshQuietly();
}, 4_000);

try {
  me = await call('/me');
  $('person').textContent = me.id;
  const { autoApproveCents, maxCreditCents } = me.limits;
  $('amount-help').textContent =
    `Up to ${money(autoApproveCents)} is approved at once. More needs a team lead. The most is ${money(maxCreditCents)}.`;
  $('ask').hidden = !me.roles.includes('agent');
  await refresh();
} catch (error) {
  note('list-note', error.message, true);
}
