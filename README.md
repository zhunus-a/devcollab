# devcollab
Real-time collaborative coding platform for students and developers

### Hosted DevCollab

The published ChatGPT Sites edition lives in `hosted/`. Its Worker uses the
identity supplied by Sites, a D1 database, and the migrations in `drizzle/`.
The guest catalog lists the names and descriptions of public projects. Project
files require a signed-in team member with an unlocked workspace. Unlocking
requires a 15–128 character passphrase and an authenticator or backup code.

Build and test the hosted edition from the repository root with Node.js 24:

```sh
node hosted/build.mjs
node --test hosted/test.mjs
```

The PostgreSQL application in `devcollab-weeks9-10/` has its own entry point
and authentication system. Starting it with npm runs that edition.
