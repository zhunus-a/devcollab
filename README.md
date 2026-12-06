# DevCollab

Real-time collaborative coding platform for students and developers:
live code editing, preview, chat, video meetings, roles and two-factor login.

- **Live demo:** https://devcollab-yhx0.onrender.com
- **Application, setup and documentation:**
  [devcollab-weeks9-10/README.md](devcollab-weeks9-10/README.md)
- **Deployment configuration:** [render.yaml](render.yaml)

Quick start (Node.js 18+ and Docker):

    cd devcollab-weeks9-10
    npm install
    docker run --name devcollab-postgres -e POSTGRES_PASSWORD=postgres \
      -e POSTGRES_DB=devcollab -p 127.0.0.1:5432:5432 -d postgres:16-alpine
    export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:5432/devcollab"
    npm start        # then open http://localhost:3000
