# Semester Console

A personal study and life dashboard for one semester. It looks at the timetable, exam dates and what has been studied lately, picks one subject for the day, and lays the day out around classes, meals, gym and sleep.

Tabs: Today, Week, Attendance, Progress, Assignments, Events, Feed, Setup (keys `1` to `8`).

It is plain JavaScript built with Vite. Supabase handles sign-in, storage and phone reminders. Two parts are optional: a Google Apps Script that finds deadlines in Gmail, and the reminders.

## Run it

```sh
npm ci
npm run dev       # local server
npm run build     # static site in dist/
npm run preview   # serve dist/
npm test          # no network, no accounts needed
```

The tests load a TypeScript file directly, so they need a recent Node (checked on Node 26).

`src/config.js` points at the owner's Supabase project, and `npm run dev` talks to that project once you sign in. To use your own, follow the next section first.

## Set up your own copy

1. Create a Supabase project. In its SQL Editor run [`supabase/schema.sql`](supabase/schema.sql), then [`supabase/inbox.sql`](supabase/inbox.sql).
2. Put your project URL and **publishable** key in [`src/config.js`](src/config.js). Both are public by design: Row Level Security limits each signed-in user to their own rows. Never put a secret key there.
3. Add yourself as a user in the Supabase dashboard. The app has a sign-in page but no sign-up page.
4. Sign in, open Setup and restore a backup that holds your courses and timetable. There is no in-app editor for either yet. You can write the first one by hand:

```json
{
  "courses": [{ "code": "ABC1001", "name": "Data Structures", "diff": 3, "exam": "2027-02-10" }],
  "timetable": [{ "d": 1, "s": "09:00", "e": "09:50", "c": "ABC1001", "slot": "A1", "room": "101", "t": "theory" }],
  "gym": ["Rest", "Push", "Pull", "Legs", "Rest", "Push", "Rest"]
}
```

`d` is the weekday (0 is Sunday), `t` is `theory` or `lab`, and `gym` runs Sunday to Saturday. Restoring replaces everything in the console.

### Phone reminders (optional)

1. Deploy the function: `supabase functions deploy reminders --no-verify-jwt`. The flag is needed because the scheduled call has no user; the function checks its own credentials.
2. Change the project URL near the end of [`supabase/reminders.sql`](supabase/reminders.sql) to yours, then run the file in the SQL Editor. It asks the function every 15 minutes to send whatever is due.
3. Turn reminders on in Setup, on each device.

You get a morning list at your wake time, an evening list for tomorrow, and a note when the scanner finds something.

### Gmail scanner (optional)

[`scanner/Code.gs`](scanner/Code.gs) runs hourly in your own Google account. It sends the text of recent mail to Gemini, asks for dated items, and puts them in the console's inbox. Nothing reaches your events until you approve it.

Change the two Supabase values near the top to yours, then follow the setup steps in the file's header. The connection key it asks for comes from Setup in the console. That key can only add inbox suggestions.

## How saving works

- Every edit is saved in the browser at once and sent to Supabase about a second later.
- If two devices both changed something, the changes are merged. An edit beats a deletion, and when both changed the same value the newer copy wins.
- An open page keeps working without a connection and syncs when it returns. The page itself is not stored offline, so it needs a connection to load. The service worker only handles reminders and caches nothing.
- Signing out clears the console from that browser, and is refused while edits are still unsynced.

## Where things are

| Path | What it is |
| --- | --- |
| `src/main.js` | The app |
| `src/sync.js` | Merging two copies of the console |
| `public/sw.js` | Service worker for reminders |
| `supabase/*.sql` | Tables, access rules and the reminder schedule |
| `supabase/functions/reminders/` | The function that sends reminders |
| `scanner/Code.gs` | The Gmail scanner |

The Feed tab is a snapshot written into the source, not a live feed.
