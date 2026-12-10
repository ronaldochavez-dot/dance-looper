# Audio and video looper (Google Drive edition)

A static web app for practicing choreography, music, or anything else you learn from a recording. Works with video and audio files. You can add numbered markers, tap a section to loop it, slow it down, mirror it, and use full-screen practice mode. Files stay in your Google Drive. The markers and saved loops are stored on the file itself, so everyone with edit access to the file sees the same ones.

Live site: https://ronaldochavez-dot.github.io/dance-looper/

## How it works

| Piece | Where it lives |
|---|---|
| Sign-in | Google Identity Services token flow. The only scope is `drive.file`, so the app sees just the files you add or upload through it. |
| Add from Drive | Google Picker (My Drive, Shared with me, Shared drives), multi-select, videos and audio (MP4, MOV, WebM, MP3, M4A, WAV, AAC, OGG, FLAC, AIFF…) |
| Upload | Resumable upload in 16 MB chunks to an **Audio and Video Looper** folder in My Drive. The original file is uploaded as-is, with no compression. |
| Markers + saved loops | `appProperties` on the file: chunked JSON in keys `d0…dN`, plus `dn` (chunk count) and `dur` |
| Playback | Downloaded once with your access token, kept in the browser's Cache API, and played from a blob URL. Reopening a file doesn't download it again. Audio files show a placeholder card instead of a picture. |
| Share | Copies `…/#v=<fileId>`. When a friend opens it, a Picker opens showing only that file, and one tap gives the app access. You can also invite someone by email as an editor. |

Settings, including the app name and upload folder name, are in `config.js`.

## Google Cloud setup (one time, about 10 minutes)

1. **Create a project.** Go to https://console.cloud.google.com/projectcreate, name it something like "Audio and Video Looper", and click Create. Make sure it's selected in the top bar.
2. **Enable the APIs.** Go to *APIs & Services → Library* and enable **Google Drive API** and **Google Picker API**.
3. **Set up the consent screen.** Go to *Google Auth Platform* (https://console.cloud.google.com/auth/overview) and click **Get started**.
   - App name: `Audio and Video Looper`. Support email: your email.
   - Audience: **External**.
   - Contact email: your email. Agree to the policy, then Create.
4. **Add the scope.** In *Google Auth Platform → Data Access*, click **Add or remove scopes**, tick `.../auth/drive.file`, and Save. It's a non-sensitive scope, so no verification is needed.
5. **Add your friends.** In *Google Auth Platform → Audience → Test users*, click **Add users** and enter your own Google email and each friend's (up to 100). While the app is in **Testing**, only these accounts can sign in.
   - Optional: click **Publish app** so that anyone can sign in without being added. Because the app only uses `drive.file`, Google doesn't require verification for this.
6. **Create the OAuth client.** In *Google Auth Platform → Clients*, click **Create client**:
   - Application type: **Web application**
   - Authorized JavaScript origins: `https://ronaldochavez-dot.github.io` (no path, no trailing slash). For local testing, also add `http://localhost:8000`.
   - Leave **Authorized redirect URIs** empty, then Create. Copy the **Client ID**.
7. **Create the API key** (used by the Picker). In *APIs & Services → Credentials*, click **Create credentials → API key**, then **Edit API key**:
   - Application restrictions: **Websites**. Add `https://ronaldochavez-dot.github.io/*` and `http://localhost:8000/*`.
   - API restrictions: **Restrict key** to **Google Picker API**. Save, then copy the key.
8. **Find the project number.** It's on the console home page (Project info card) or under *IAM & Admin → Settings*. Copy the digits.
9. **Fill in `config.js`**, then commit and push:
   ```sh
   git commit -am "Add Google config" && git push
   ```
   GitHub Pages updates about a minute later.

## Sharing with friends

1. Make sure the friend is a **test user** (step 5) or that the app is published.
2. Open the video, tap **Share**, then **Invite by email**. This makes them an editor in Drive and Google emails them the link.
   - If they can already see the file in Drive, for example because you shared the Audio and Video Looper folder with them, **Copy link** is enough.
3. They open the link, sign in, and tap the video in the Google window. The app opens it with your markers.

Editors can change markers and loops, and changes show up for everyone (the app checks for updates every 30 seconds). Viewers can loop and slow down sections, but can't change the saved markers.

## Local testing

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

## Notes and limits

- Markers and loops are limited to about 3 KB per video, the size of Drive's per-app property limit. That's roughly 120 markers plus 40 named loops. The app warns you before you go over.
- Sign-in tokens last an hour. If one expires, a **Reconnect** bar appears. Edits you make in the meantime are kept on the device and saved after you reconnect.
- Videos you've already downloaded play offline, even without signing in.
- On iPhone, Safari can clear downloaded videos if you don't open the site for about a week. If that happens, they download again the next time you open them.
- **Sign out** only signs out on this device. To fully disconnect the app, go to Google Account → Security → Third-party connections.
