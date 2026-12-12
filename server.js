
require('dotenv').config();

const express = require('express');
const mysql = require('mysql2/promise');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const path = require('path');

const SECRET = process.env.JWT_SECRET;

if (!SECRET) {
  throw new Error('JWT_SECRET environment variable is required');
}

const sslConfig = process.env.DB_CA_CERT
  ? {
      ca: process.env.DB_CA_CERT.replace(/\\n/g, '\n'),
      minVersion: 'TLSv1.2'
    }
  : {
      minVersion: 'TLSv1.2'
    };

const pool = mysql.createPool({
  host: process.env.DB_HOST,
  port: Number(process.env.DB_PORT || 4000),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME || 'lifeos',
  ssl: sslConfig,
  dateStrings: true,
  connectionLimit: 5,
  waitForConnections: true,
  queueLimit: 0
});

const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const wrap = f => (q, s) =>
  f(q, s).catch(e => {
    console.error(e);
    s.status(500).json({ error: 'Server error' });
  });

const sign = id =>
  jwt.sign({ uid: id }, SECRET, { expiresIn: '7d' });

function auth(q, s, n) {
  try {
    q.uid = jwt.verify(
      (q.headers.authorization || '').replace('Bearer ', ''),
      SECRET
    ).uid;
    n();
  } catch {
    s.status(401).json({ error: 'Please log in' });
  }
}

/* ---------- helpers ---------- */

const D = /^\d{4}-\d{2}-\d{2}$/;
const T = /^\d{2}:\d{2}(:\d{2})?$/;

const addDays = (d, n) => {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

const diff = (a, b) =>
  Math.round(
    (new Date(b + 'T00:00:00Z') -
      new Date(a + 'T00:00:00Z')) / 864e5
  );

function taskStart(t) {
  return t.task_start_date || t.task_date;
}

function taskEnd(t) {
  return t.task_end_date || taskStart(t);
}

function hits(t, d) {
  const start = taskStart(t);
  const end = taskEnd(t);

  if (d < start || d > end) return false;

  const n = diff(start, d);

  switch (t.recurrence_rule) {
    case 'daily':
      return true;

    case 'weekly':
      return n % 7 === 0;

    case 'monthly':
      return d.slice(8) === start.slice(8);

    default:
      return n === 0;
  }
}

const SEL = `
SELECT
  t.task_id,t.parent_id,t.title,t.description,t.category_id,
  c.name category,t.task_date,t.task_start_date,t.task_end_date,
  t.start_time,t.end_time,
  t.priority,t.status,t.reminder_at,
  TIMESTAMPDIFF(
    MINUTE,
    t.reminder_at,
    TIMESTAMP(t.task_date,t.start_time)
  ) reminder_minutes,
  t.recurrence_rule,t.notes,t.completed_at,
  t.created_at,t.updated_at
FROM tasks t
LEFT JOIN categories c ON c.category_id=t.category_id
`;

const log = (task_id, uid, action, snap) =>
  pool.query(
    'INSERT INTO task_history (task_id,user_id,action,snapshot) VALUES (?,?,?,?)',
    [task_id, uid, action, JSON.stringify(snap)]
  );

const getOwned = async (uid, id) =>
  (await pool.query(
    SEL + ' WHERE t.task_id=? AND t.user_id=?',
    [id, uid]
  ))[0][0];

function clean(b, old = {}) {
  const v = { ...old, ...b };
  const e = [];

  v.title = String(v.title || '').trim();

  if (!v.title || v.title.length > 200)
    e.push('Title is required (max 200 characters)');

  v.task_start_date =
    v.task_start_date || v.task_date || null;

  v.task_end_date =
    v.task_end_date || v.task_start_date;

  if (!D.test(v.task_start_date || ''))
    e.push('Pick a start date');

  if (!D.test(v.task_end_date || ''))
    e.push('Pick an end date');

  if (
    D.test(v.task_start_date || '') &&
    D.test(v.task_end_date || '') &&
    v.task_end_date < v.task_start_date
  ) {
    e.push('End date must be on or after start date');
  }

  // Keep the original task_date field for compatibility.
  v.task_date = v.task_start_date;

  if (!T.test(v.start_time || '') || !T.test(v.end_time || ''))
    e.push('Set a start and end time');
  else if (v.start_time.slice(0, 5) >= v.end_time.slice(0, 5))
    e.push('End time must be after start time');

  if (!['low', 'medium', 'high'].includes(v.priority))
    e.push('Invalid priority');

  if (!['none', 'daily', 'weekly', 'monthly'].includes(v.recurrence_rule))
    e.push('Invalid repeat option');

  if (v.reminder_minutes === '' || v.reminder_minutes == null)
    v.reminder_minutes = null;
  else if (
    !Number.isInteger(+v.reminder_minutes) ||
    +v.reminder_minutes < 0
  )
    e.push('Invalid reminder');
  else
    v.reminder_minutes = +v.reminder_minutes;

  v.description = v.description || null;
  v.notes = v.notes || null;
  v.category_id = v.category_id || null;

  return { v, e };
}

const reminderAt = v =>
  v.reminder_minutes == null
    ? null
    : new Date(
        Date.parse(
          `${v.task_date}T${v.start_time.slice(0, 5)}:00Z`
        ) - v.reminder_minutes * 6e4
      ).toISOString().slice(0, 19).replace('T', ' ');

async function checkCategory(uid, id) {
  return !id ||
    (await pool.query(
      'SELECT 1 FROM categories WHERE category_id=? AND user_id=?',
      [id, uid]
    ))[0].length > 0;
}

/* ---------- task occurrences ---------- */

async function occ(uid, from, to, f = {}) {
  const w = ['t.user_id=?', 't.parent_id IS NULL'];
  const a = [uid];
  const ranged = !!(from && to);

  if (f.q) {
    w.push('(t.title LIKE ? OR t.description LIKE ? OR t.notes LIKE ?)');
    a.push(...Array(3).fill('%' + f.q + '%'));
  }

  if (f.category_id) {
    w.push('t.category_id=?');
    a.push(f.category_id);
  }

  if (f.priority) {
    w.push('t.priority=?');
    a.push(f.priority);
  }

  if (ranged) {
    w.push('COALESCE(t.task_start_date,t.task_date)<=?');
    a.push(to);

    w.push(
      "COALESCE(t.task_end_date,COALESCE(t.task_start_date,t.task_date))>=?"
    );
    a.push(from);
  }

  const [tasks] = await pool.query(
    SEL + ' WHERE ' + w.join(' AND ') +
    ' ORDER BY t.task_date,t.start_time LIMIT 1000',
    a
  );

  if (!tasks.length) return [];

  const ids = tasks.map(t => t.task_id);

  const [subs] = await pool.query(
    SEL + ' WHERE t.parent_id IN (?) ORDER BY t.task_id',
    [ids]
  );

  const sm = {};

  subs.forEach(s =>
    (sm[s.parent_id] = sm[s.parent_id] || []).push(s)
  );

  const om = {};

  if (ranged) {
    (await pool.query(
      'SELECT task_id,occ_date,status FROM task_occurrences WHERE task_id IN (?) AND occ_date BETWEEN ? AND ?',
      [ids, from, to]
    ))[0].forEach(o => {
      om[o.task_id + '@' + o.occ_date] = o.status;
    });
  }

  const out = [];

  for (const t of tasks) {
    const st = sm[t.task_id] || [];

    if (!ranged) {
      out.push({
        ...t,
        occ_date: taskStart(t),
        subtasks: st
      });
      continue;
    }

    for (let d = from; d <= to; d = addDays(d, 1)) {
      if (hits(t, d)) {
        out.push({
          ...t,
          occ_date: d,
          subtasks: st,
          status: t.recurrence_rule === 'none'
            ? t.status
            : (om[t.task_id + '@' + d] || 'pending')
        });
      }
    }
  }

  return out.sort((x, y) =>
    (x.occ_date + x.start_time).localeCompare(
      y.occ_date + y.start_time
    )
  );
}

async function conflicts(uid, v, exclude) {
  return (await occ(uid, v.task_date, v.task_date))
    .filter(r =>
      r.task_id != exclude &&
      r.start_time.slice(0, 5) < v.end_time.slice(0, 5) &&
      v.start_time.slice(0, 5) < r.end_time.slice(0, 5)
    )
    .map(r => ({
      task_id: r.task_id,
      title: r.title,
      start_time: r.start_time,
      end_time: r.end_time
    }));
}

/* ---------- authentication ---------- */

app.post('/api/auth/register', wrap(async (q, s) => {
  const { name, email, password } = q.body;

  if (
    !name ||
    !/^\S+@\S+\.\S+$/.test(email || '') ||
    (password || '').length < 8
  ) {
    return s.status(400).json({
      error: 'Name, valid email and a password of 8+ characters are required'
    });
  }

  const [dup] = await pool.query(
    'SELECT 1 FROM users WHERE email=?',
    [email.toLowerCase()]
  );

  if (dup.length)
    return s.status(409).json({ error: 'That email is already registered' });

  const [r] = await pool.query(
    'INSERT INTO users (name,email,password_hash) VALUES (?,?,?)',
    [
      name.trim(),
      email.toLowerCase(),
      await bcrypt.hash(password, 10)
    ]
  );

  await pool.query(
    'INSERT INTO categories (user_id,name) VALUES ?',
    [[
      'Work',
      'Personal',
      'Health',
      'Study',
      'Errands'
    ].map(n => [r.insertId, n])]
  );

  s.status(201).json({
    token: sign(r.insertId),
    name: name.trim()
  });
}));

app.post('/api/auth/login', wrap(async (q, s) => {
  const [[u]] = await pool.query(
    'SELECT * FROM users WHERE email=?',
    [String(q.body.email || '').toLowerCase()]
  );

  if (!u || !(await bcrypt.compare(
    String(q.body.password || ''),
    u.password_hash
  ))) {
    return s.status(401).json({ error: 'Wrong email or password' });
  }

  s.json({ token: sign(u.user_id), name: u.name });
}));

/* ---------- categories ---------- */

app.get('/api/categories', auth, wrap(async (q, s) => {
  s.json((await pool.query(
    'SELECT category_id,name FROM categories WHERE user_id=? ORDER BY name',
    [q.uid]
  ))[0]);
}));

app.post('/api/categories', auth, wrap(async (q, s) => {
  const name = String(q.body.name || '').trim().slice(0, 60);

  if (!name)
    return s.status(400).json({ error: 'Category name required' });

  await pool.query(
    'INSERT IGNORE INTO categories (user_id,name) VALUES (?,?)',
    [q.uid, name]
  );

  s.status(201).json((await pool.query(
    'SELECT category_id,name FROM categories WHERE user_id=? AND name=?',
    [q.uid, name]
  ))[0][0]);
}));

/* ---------- tasks ---------- */

app.get('/api/tasks', auth, wrap(async (q, s) => {
  const { from, to, status } = q.query;

  if (
    (from || to) &&
    !(
      D.test(from || '') &&
      D.test(to || '') &&
      diff(from, to) >= 0 &&
      diff(from, to) <= 400
    )
  ) {
    return s.status(400).json({
      error: 'from/to must be YYYY-MM-DD, at most 400 days apart'
    });
  }

  let rows = await occ(q.uid, from, to, q.query);

  if (status)
    rows = rows.filter(r => r.status === status);

  s.json(rows);
}));

app.post('/api/tasks', auth, wrap(async (q, s) => {
  let body = q.body;

  if (body.parent_id) {
    const p = await getOwned(q.uid, body.parent_id);

    if (!p || p.parent_id)
      return s.status(404).json({ error: 'Parent task not found' });

    body = {
      title: body.title,
      parent_id: p.task_id,
      task_date: p.task_date,
      task_start_date: p.task_start_date || p.task_date,
      task_end_date: p.task_end_date || p.task_date,
      start_time: p.start_time,
      end_time: p.end_time,
      category_id: p.category_id,
      priority: p.priority,
      recurrence_rule: 'none'
    };
  }

  const { v, e } = clean(body, {
    priority: 'medium',
    recurrence_rule: 'none'
  });

  if (!(await checkCategory(q.uid, v.category_id)))
    e.push('Unknown category');

  if (e.length)
    return s.status(400).json({ error: e.join('. ') });

  const [r] = await pool.query(
    `INSERT INTO tasks
    (user_id,parent_id,title,description,category_id,task_date,
    task_start_date,task_end_date,start_time,end_time,priority,
    reminder_at,recurrence_rule,notes)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [
      q.uid,
      body.parent_id || null,
      v.title,
      v.description,
      v.category_id,
      v.task_date,
      v.task_start_date,
      v.task_end_date,
      v.start_time,
      v.end_time,
      v.priority,
      reminderAt(v),
      v.recurrence_rule,
      v.notes
    ]
  );

  const task = await getOwned(q.uid, r.insertId);

  await log(
    r.insertId,
    q.uid,
    body.parent_id ? 'subtask_created' : 'created',
    task
  );

  s.status(201).json({
    task,
    conflicts: body.parent_id
      ? []
      : await conflicts(q.uid, v, r.insertId)
  });
}));

app.put('/api/tasks/:id', auth, wrap(async (q, s) => {
  const old = await getOwned(q.uid, q.params.id);

  if (!old)
    return s.status(404).json({ error: 'Task not found' });

  const { v, e } = clean(q.body, old);

  if (!(await checkCategory(q.uid, v.category_id)))
    e.push('Unknown category');

  if (e.length)
    return s.status(400).json({ error: e.join('. ') });

  await pool.query(
    `UPDATE tasks SET
    title=?,description=?,category_id=?,task_date=?,
    task_start_date=?,task_end_date=?,
    start_time=?,end_time=?,priority=?,reminder_at=?,
    recurrence_rule=?,notes=?
    WHERE task_id=? AND user_id=?`,
    [
      v.title,
      v.description,
      v.category_id,
      v.task_date,
      v.task_start_date,
      v.task_end_date,
      v.start_time,
      v.end_time,
      v.priority,
      reminderAt(v),
      v.recurrence_rule,
      v.notes,
      old.task_id,
      q.uid
    ]
  );

  const task = await getOwned(q.uid, old.task_id);

  await log(old.task_id, q.uid, 'updated', {
    before: old,
    after: task
  });

  s.json({
    task,
    conflicts: old.parent_id
      ? []
      : await conflicts(q.uid, v, old.task_id)
  });
}));

app.delete('/api/tasks/:id', auth, wrap(async (q, s) => {
  const old = await getOwned(q.uid, q.params.id);

  if (!old)
    return s.status(404).json({ error: 'Task not found' });

  await log(old.task_id, q.uid, 'deleted', old);

  await pool.query(
    'DELETE FROM tasks WHERE task_id=? AND user_id=?',
    [old.task_id, q.uid]
  );

  s.json({ deleted: old.task_id });
}));

app.patch('/api/tasks/:id/status', auth, wrap(async (q, s) => {
  const { status, date } = q.body;

  if (!['pending', 'completed'].includes(status)) {
    return s.status(400).json({
      error: 'Status must be pending or completed'
    });
  }

  const t = await getOwned(q.uid, q.params.id);

  if (!t)
    return s.status(404).json({ error: 'Task not found' });

  const done = status === 'completed'
    ? new Date().toISOString().slice(0, 19).replace('T', ' ')
    : null;

  if (t.recurrence_rule !== 'none') {
    if (!D.test(date || '') || !hits(t, date)) {
      return s.status(400).json({
        error: 'A valid occurrence date is required for repeating tasks'
      });
    }

    await pool.query(
      'REPLACE INTO task_occurrences (task_id,occ_date,status,completed_at) VALUES (?,?,?,?)',
      [t.task_id, date, status, done]
    );
  } else {
    await pool.query(
      'UPDATE tasks SET status=?,completed_at=? WHERE task_id=? AND user_id=?',
      [status, done, t.task_id, q.uid]
    );
  }

  await log(
    t.task_id,
    q.uid,
    status === 'completed' ? 'completed' : 'reopened',
    { title: t.title, date: date || t.task_date }
  );

  s.json({
    task_id: t.task_id,
    status,
    date: date || t.task_date
  });
}));

/* ---------- history ---------- */

app.get('/api/history', auth, wrap(async (q, s) => {
  s.json((await pool.query(
    'SELECT history_id,task_id,action,snapshot,created_at FROM task_history WHERE user_id=? ORDER BY history_id DESC LIMIT 200',
    [q.uid]
  ))[0]);
}));

app.get('/api/tasks/:id/history', auth, wrap(async (q, s) => {
  s.json((await pool.query(
    'SELECT history_id,task_id,action,snapshot,created_at FROM task_history WHERE user_id=? AND task_id=? ORDER BY history_id DESC',
    [q.uid, q.params.id]
  ))[0]);
}));

app.use('/api', (q, s) =>
  s.status(404).json({ error: 'Not found' })
);

module.exports = app;

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => {
    console.log(`LIFEOS running on http://localhost:${PORT}`);
  });
}
