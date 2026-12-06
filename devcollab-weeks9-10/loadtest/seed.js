'use strict';
// Seeds a load-test database: USERS users and PROJECTS projects.
// Every user belongs to exactly one project with a realistic role mix
// (1 owner, ~10% admins, ~40% editors, ~50% viewers per project), and a few
// projects are public. All users share the password "LoadTest123!".
//
//   DATABASE_URL=postgres://.../devcollab_load USERS=1000 PROJECTS=50 node loadtest/seed.js
//
// Refuses to run against a database whose name does not contain "load".

const db = require('../server/db');
const { migrate } = require('../server/init-db');
const { hashPassword } = require('../server/auth');

const USERS = Number(process.env.USERS || 1000);
const PROJECTS = Number(process.env.PROJECTS || 50);

const APP = `function App() {\n  const [count, setCount] = React.useState(0);\n  return (\n    <main>\n      <h1>Load test</h1>\n      <button onClick={() => setCount(count + 1)}>{count}</button>\n    </main>\n  );\n}\n`.repeat(8);

(async () => {
  if (!/load/.test(new URL(db.connectionString).pathname)) {
    throw new Error('Refusing to seed: DATABASE_URL must point to a *load* database');
  }
  await migrate();
  await db.query('TRUNCATE users, projects RESTART IDENTITY CASCADE');

  const hash = await hashPassword('LoadTest123!');
  const users = Array.from({ length: USERS }, (_, i) => `lt-user-${i}`);
  await db.query(
    `INSERT INTO users (id, username, password_hash)
     SELECT id, id, $2 FROM unnest($1::text[]) AS id`,
    [users, hash]
  );

  const projectIds = [];
  const owners = [];
  const publics = [];
  for (let p = 0; p < PROJECTS; p++) {
    projectIds.push(`lt-project-${p}`);
    owners.push(users[p]);
    publics.push(p % 10 === 0);
  }
  await db.query(
    `INSERT INTO projects (id, name, owner_id, is_public)
     SELECT id, 'Load project ' || n, owner, pub
     FROM unnest($1::text[], $2::text[], $3::bool[]) WITH ORDINALITY AS t(id, owner, pub, n)`,
    [projectIds, owners, publics]
  );

  const memberProject = [];
  const memberUser = [];
  const memberRole = [];
  for (let i = PROJECTS; i < USERS; i++) {
    const r = i % 10;
    memberProject.push(projectIds[i % PROJECTS]);
    memberUser.push(users[i]);
    memberRole.push(r === 0 ? 'admin' : r <= 4 ? 'editor' : 'viewer');
  }
  await db.query(
    `INSERT INTO project_members (project_id, user_id, role)
     SELECT * FROM unnest($1::text[], $2::text[], $3::text[])`,
    [memberProject, memberUser, memberRole]
  );

  for (const file of ['app', 'css', 'html']) {
    await db.query(
      `INSERT INTO project_files (project_id, filename, content)
       SELECT id, $2, $3 FROM unnest($1::text[]) AS id`,
      [projectIds, file, file === 'app' ? APP : file === 'css' ? 'body { margin: 0; }\n'.repeat(20) : '<main id="app"></main>']
    );
  }

  // Some history so lists and analytics are not trivially empty.
  await db.query(
    `INSERT INTO chat_messages (project_id, user_id, body)
     SELECT m.project_id, m.user_id, 'seed message ' || g
     FROM project_members m, generate_series(1, 3) g`
  );
  await db.query(
    `INSERT INTO code_flags (project_id, filename, line_number, created_by, assigned_to)
     SELECT m.project_id, 'App.js', g, m.user_id, m.user_id
     FROM project_members m, generate_series(1, 2) g
     WHERE m.role = 'editor'`
  );
  await db.query('ANALYZE');

  console.log(`Seeded ${USERS} users, ${PROJECTS} projects (${publics.filter(Boolean).length} public)`);
  await db.pool.end();
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
  db.pool.end();
});
