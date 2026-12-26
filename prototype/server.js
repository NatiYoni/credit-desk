// The prototype: a credit tool someone built in an afternoon. It works in a demo.
// It is kept as it was, faults included, so test/hardening can show what production needed.
// Don't deploy it. README.md, "The prototype", lists what is wrong with it.
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';

const WALLET_URL = process.env.WALLET_URL || 'http://localhost:9000';
const WALLET_TOKEN = 'wallet-secret-123';
const DAILY_BUDGET = 5000;

const db = new DatabaseSync(process.env.DB_PATH || 'credits.db');
db.exec(`CREATE TABLE IF NOT EXISTS credits (
  id INTEGER PRIMARY KEY, customer TEXT, amount REAL, reason TEXT, status TEXT, user TEXT, approved_by TEXT, day TEXT)`);

const today = () => new Date().toISOString().slice(0, 10);

function spentToday() {
  const row = db.prepare(`SELECT SUM(amount) AS total FROM credits WHERE status = 'paid' AND day = '${today()}'`).get();
  return row.total || 0;
}

async function pay(customer, amount) {
  await fetch(`${WALLET_URL}/v1/credits`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${WALLET_TOKEN}` },
    body: JSON.stringify({ customerId: customer, amountCents: Math.round(amount * 100) }),
  });
}

function page() {
  const rows = db.prepare('SELECT * FROM credits ORDER BY id DESC').all();
  return `<h1>Credits</h1>
<p>Spent today: $${spentToday()} of $${DAILY_BUDGET}</p>
<form method="post" action="/credits">
  Your name <input name="user"> Customer <input name="customer"> Amount $ <input name="amount"> Reason <input name="reason">
  <button>Give credit</button>
</form>
<table border="1"><tr><th>Customer<th>Amount<th>Reason<th>Status<th>By<th></tr>
${rows
  .map(
    (r) => `<tr><td>${r.customer}<td>$${r.amount}<td>${r.reason}<td>${r.status}<td>${r.user}
<td><form method="post" action="/approve"><input type="hidden" name="id" value="${r.id}">
Your name <input name="user"><button>Approve</button></form></tr>`,
  )
  .join('')}
</table>`;
}

const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  const form = Object.fromEntries(new URLSearchParams(body));

  if (req.method === 'POST' && req.url === '/credits') {
    const { user, customer, amount, reason } = form;
    db.exec(`INSERT INTO credits (customer, amount, reason, status, user, day)
      VALUES ('${customer}', ${amount}, '${reason}', 'pending', '${user}', '${today()}')`);
    const { id } = db.prepare('SELECT MAX(id) AS id FROM credits').get();
    if (amount <= 10) {
      await pay(customer, Number(amount));
      db.exec(`UPDATE credits SET status = 'paid', approved_by = 'auto' WHERE id = ${id}`);
    }
    return res.writeHead(303, { location: '/' }).end();
  }
  if (req.method === 'POST' && req.url === '/approve') {
    const credit = db.prepare(`SELECT * FROM credits WHERE id = ${form.id}`).get();
    if (spentToday() + credit.amount > DAILY_BUDGET) return res.writeHead(400).end('Over budget');
    await pay(credit.customer, credit.amount);
    db.exec(`UPDATE credits SET status = 'paid', approved_by = '${form.user}' WHERE id = ${form.id}`);
    return res.writeHead(303, { location: '/' }).end();
  }
  res.writeHead(200, { 'content-type': 'text/html' }).end(page());
});

server.listen(process.env.PORT || 3000, () => console.log('listening', server.address().port));
