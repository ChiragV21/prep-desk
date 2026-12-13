# Prep Desk

An interview practice workspace for organizing questions by topic, drafting Markdown answers, and reviewing them with answer reveal and Done or Revise status.

## Run locally

```sh
npm ci
npm run dev
```

Choose **Try a sample topic** to explore the app with demo data. You can use it in a browser without Google Sheets. Use **Settings** to export or import a JSON backup.

## How storage and sync work

Edits are saved to browser storage first. With Google Sheets connected, the client batches edits and sends them to an Apps Script web app. The app keeps pending edits locally when sync fails and exposes a retry control in Settings. Concurrent edits to the same record can overwrite each other.

## Optional Google Sheets sync

1. Create your own spreadsheet and bound Apps Script project. Add `apps-script/Code.gs` and configure an `API_TOKEN` in Script Properties.
2. Deploy the script as a web app. Set `VITE_SHEET_API_URL` to your deployment URL in a local `.env` file before starting Vite or building.
3. Open your own app once with the token in the URL fragment (`#key=YOUR_TOKEN`). The app stores it in that browser and removes it from the URL. Keep the personal link private.

Run `npm run build` to create the static site in `dist`.
