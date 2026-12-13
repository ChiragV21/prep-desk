// Talks to the Apps Script web app behind your Google Sheet.
// The key (API_TOKEN) lives only on each device: it arrives once through your personal link (…/#key=…)
// and is then kept in this browser. It is never part of the built code, so the public site gives nothing away.
import { SHEET_API_URL } from "./config.js";

const LS_KEY = "prepdesk.key.v1";
const LS_LEGACY = "prepdesk.sheet.v1"; // the old "paste URL + token" form

export function readKey() {
  try {
    const k = localStorage.getItem(LS_KEY);
    if (k) return k;
    const old = JSON.parse(localStorage.getItem(LS_LEGACY) || "null");
    if (old?.token) { localStorage.setItem(LS_KEY, old.token); localStorage.removeItem(LS_LEGACY); return old.token; }
  } catch {}
  // On localhost only, reuse the token from .env so nothing needs pasting. Production builds drop this line.
  return import.meta.env.DEV ? import.meta.env.VITE_API_TOKEN || "" : "";
}
export function saveKey(k) { try { localStorage.setItem(LS_KEY, k); } catch {} }
export function forgetKey() { try { localStorage.removeItem(LS_KEY); } catch {} }

// Opening https://your-site/#key=XXXX saves the key on this device, then removes it from the address bar.
export function takeKeyFromLink() {
  const m = location.hash.match(/key=([^&]+)/);
  if (!m) return false;
  saveKey(decodeURIComponent(m[1]));
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}
export const personalLink = () => `${location.origin}${location.pathname}#key=${encodeURIComponent(readKey())}`;
export const connected = () => Boolean(SHEET_API_URL && readKey());

async function parse(res) {
  if (!res.ok) throw new Error(`Google Sheets returned ${res.status}`);
  let json;
  try { json = await res.json(); } catch { throw new Error("Got an unexpected reply from Google. Check that the Apps Script access is set to “Anyone”."); }
  if (!json.ok) throw new Error(json.error === "Wrong API token" ? "This device has an old or wrong key. Open your personal link again." : json.error || "Request failed");
  return json;
}

export async function loadAll() {
  try { return await parse(await fetch(`${SHEET_API_URL}?action=all&token=${encodeURIComponent(readKey())}`)); }
  catch (err) { throw err instanceof TypeError ? new Error("Couldn't reach Google Sheets. Check your internet connection.") : err; }
}

// text/plain keeps this a "simple" request, so the browser skips the CORS preflight Apps Script can't answer.
export async function call(action, payload = {}) {
  try {
    return await parse(await fetch(SHEET_API_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ action, token: readKey(), ...payload }),
    }));
  } catch (err) { throw err instanceof TypeError ? new Error("Couldn't reach Google Sheets. Check your internet connection.") : err; }
}
