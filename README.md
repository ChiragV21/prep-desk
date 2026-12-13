# Prep Desk

Prep Desk is a browser-based workspace for interview preparation. Organize questions by subject or resume project, draft answers in Markdown, and practice recalling them before revealing the answer.

**[Try Prep Desk live](https://prep-desk-practice.netlify.app/)**

## Practice flow

1. **Create a topic** such as System Design, Databases, or a project from your resume. Choose **Try a sample topic** to explore with demo questions.
2. **Add questions** individually or paste a list with one question per line.
3. **Write answers** in Markdown and use **Preview** to check the rendered result.
4. **Practice** with answers hidden. Reveal an answer after attempting it, then choose **Got it** or **Revise again**.
5. **Review progress** using the topic's Done and Revise counts. Filter by status or search within the topic's questions and answers.
6. **Back up your work** from **Settings**. JSON import adds the imported topics alongside your existing topics.

## Run locally

```bash
npm ci
npm run dev
```

Open the URL Vite prints. Browser storage works without configuring Google Sheets. Run `npm run build` to create the static site in `dist/`.

## Data flow

```text
Topic, question, or answer edited
              |
              v
Save to browser storage and mark changes pending
              |
              v
If Google Sheets is connected, queue a sync
              |
              v
Compare with the last synced snapshot
              |
              v
Send changes to Apps Script -> Update Google Sheets
```

On startup, the app reads the browser copy first. If Sheets is connected, it fetches remote data and reconciles pending local questions by their update timestamps. When a save to an already-connected Sheet fails, local data remains available. Open **Settings** and select **Not saved · retry** to retry.

Google Sheets sync is intended for personal use. Reconciliation uses question timestamps and does not resolve every concurrent edit or deletion across devices.

## Connect Google Sheets

1. Create a Google Sheet and open its bound Apps Script project. Copy in [Code.gs](apps-script/Code.gs) and set `API_TOKEN` in Apps Script's **Script Properties**.
2. Deploy the script as a web app with access set to **Anyone** so the browser can reach it. The script uses your token to authorize requests.
3. Set `VITE_SHEET_API_URL` to your deployment URL in a local `.env` file, then restart Vite or rebuild.
4. Open the app URL with `#key=YOUR_TOKEN` appended once on each device. The app stores the token in that browser and removes it from the address bar. Keep the personal link private.

## Implementation

| Component | Responsibility |
| --- | --- |
| [Vite and vanilla JavaScript](src/main.js) | Topic editor, practice mode, local state, and backup import/export |
| [Marked and DOMPurify](src/main.js) | Render Markdown and sanitize the resulting HTML |
| [Browser storage and sync client](src/sheet.js) | Store the device's connection token and send sync requests |
| [Google Apps Script](apps-script/Code.gs) | Authenticate requests and read or write topic and question rows |
