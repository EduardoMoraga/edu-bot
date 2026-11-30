# Account sync with Google

Account sync can live in your Google account instead of GitHub. It keeps everything else the same: end-to-end
encryption, the recovery phrase, the key from another computer over Tailscale, work computers and **Runs on**.

## Where the data goes

A hidden app folder in your Google Drive. Only Edu Bot sees it: it is not in your Drive's file list, and Edu Bot
cannot see any other file of yours. Every file in it except `format.json` (the format version) and each computer's
`HEAD` list is encrypted on your computer before it leaves. The folder counts against your Google storage; chats are
small.

## Connect

1. Open **Settings → Your account → Sync your computers** and press **Continue with Google**.
2. Your browser opens Google's page. Sign in, and allow Edu Bot to "see, create and delete its own configuration
   data in your Google Drive". The panel says **Finish in your browser…** meanwhile, with the link if the browser
   did not open, and **Cancel**.
3. Google sends the browser back to Edu Bot on this computer (`http://127.0.0.1:<port>`), and the tab says
   **Done. Go back to Edu Bot.** The panel moves on by itself. After 5 minutes without an answer it stops.
4. The first computer shows the recovery phrase once. Another computer connects with the same Google account and
   then needs the key: the phrase, or **Ask ‹computer› for it**.

Connected, the panel says **Connected with Google as ‹your email›**.

If **Continue with Google** says sign-in with Google isn't set up, this Edu Bot was built without Google's client.
Use GitHub instead. A developer can set `OMB_GOOGLE_CLIENT_ID` and `OMB_GOOGLE_CLIENT_SECRET` to try it from source.

Use a personal Gmail. A company Google Workspace may block apps it doesn't know.

## Switch between Google and GitHub

One computer syncs with one place at a time. To switch, press **Disconnect**, then connect with the other one. The
computer forgets what it synced and the key, keeps all its bots and chats, and uploads everything to the new place.
Do the same on each computer, and enter the phrase the new place made. A computer on Google never gives its key to a
computer on GitHub.

The old copy stays until you delete it:

- Google: **Drive → Settings → Manage apps → Edu Bot → Delete hidden app data**.
- GitHub: delete the repository `edu-bot-sync`.

## Signed out

If Google ends the sign-in (you removed Edu Bot's access, or a test app's 7-day limit ran out), the panel says
**Google signed you out: connect again**. Your data stays; connecting again with the same account needs no phrase.

## What stays on the computer

The Google refresh token is kept in Edu Bot's vault only. Access tokens live in memory and are renewed when they
expire. Neither is ever in `config.json`, a backup, a log or a reply.
