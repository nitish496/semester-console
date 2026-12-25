# Semester Console

**See the semester and the next thing to do in one place.**

A personal student dashboard with a timetable, coursework, a suggestions inbox, and browser push reminders.

`JavaScript` · `Vite` · `Supabase` · `Progressive Web App`

| Plan | Capture | Follow through |
| --- | --- | --- |
| Review the timetable and upcoming coursework. | Review suggestions from an optional Apps Script scanner. | Track work and set up push reminders. |

## Run locally

```sh
npm ci
npm run dev
```

Vite prints the local URL. To connect a separate backend, configure your own Supabase project and its publishable client settings in [src/config.js](src/config.js). The browser should use a publishable key. Keep service-role credentials on the server.

## Setup files

- [Console schema and permissions](supabase/schema.sql)
- [Inbox and scanner connection](supabase/inbox.sql) · [Apps Script code](scanner/Code.gs)
- [Reminder SQL](supabase/reminders.sql) · [Reminder function](supabase/functions/reminders/index.ts)

The scanner and reminders need separate configuration. The dashboard's database uses row-level policies to restrict access to the signed-in owner's rows.

```sh
npm run build
node --test supabase/functions/reminders/plan.test.mjs
```

[MIT license](LICENSE)
