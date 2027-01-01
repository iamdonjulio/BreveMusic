# Google Drive Setup Guide (Read-Only)

Breve Music connects directly to your personal Google Drive in **read-only** mode (`drive.readonly`). It never edits, moves, or deletes your files on Drive, and it never routes your audio or credentials through any third-party server.

Your Google OAuth credentials and refresh token are stored encrypted locally on your computer using your OS keychain (`safeStorage`) and are sent only to Google.

---

## 5-Step Google Cloud Setup

> **Tip:** Google Cloud Console occasionally reorganizes menu names. If you don't see a menu item immediately, use the **top search bar** in Google Cloud Console to search `"Google Drive API"`, `"OAuth consent screen"`, or `"Credentials"`.

1. **Create a project:** Go to [Google Cloud Console](https://console.cloud.google.com/) and create a new project (for example, `BreveMusic`).
2. **Enable the Drive API:** Open **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.
3. **Configure OAuth consent:** Open **OAuth consent screen** (or **Google Auth Platform → Audience**), choose **External**, fill in the required app name and your email address, and save.
4. **Publish to "In production" (important to stay signed in):** On the OAuth consent / Audience screen, click **Publish App** so the status is **"In production"**.
   - No Google verification or payment is required for personal use.
   - If you leave the app in **"Testing"** mode, Google expires your login every **7 days** and you'll have to sign in again.
5. **Create Desktop app credentials:** Go to **Credentials → Create Credentials → OAuth client ID**, choose **Desktop app**, and copy **both** the **Client ID** and **Client Secret** into Breve Music.

---

## Connecting in Breve Music

1. Open **Settings → Sources → Google Drive (Read-Only)** in Breve Music.
2. Paste both your **Google Client ID** and **Client Secret** (stored locally on your computer only).
3. Click **Sign in with Google** and approve access in your browser.
4. On the one-time *"Google hasn't verified this app"* screen, click **Advanced → Go to BreveMusic (unsafe) → Continue** to grant read-only access to your own Drive.

---

## Picking Folders & Scanning

- Click **Choose music folders** to browse your Drive. You can select **any parent folder** (for example, `Mujik`) — Breve Music recursively scans all subfolders inside it for supported audio files.
- Click **Scan now** (or **Refresh library**) to index durations and tags incrementally.
- **Album artwork** loads lazily on demand when tracks are displayed or played, and is cached locally on disk so initial Drive scans stay fast.

---

## Quick Troubleshooting

- **`Error 403: access_denied`** — Make sure you either published the app status to **"In production"** or added your Gmail address under **Test users** on the OAuth consent screen.
- **`client_secret is missing`** — Paste the **Client Secret** alongside the **Client ID**. Google requires both values for Desktop app OAuth clients.
- **Signed out after 7 days** — Switch the OAuth consent screen publishing status from **Testing** to **"In production"**.
