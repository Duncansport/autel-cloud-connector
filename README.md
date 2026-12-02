# Autel Cloud Report Connector

A Chrome extension that pulls the Autel scan report for the car on a repair order out of your Autel Cloud account and puts it on the RO, so nobody has to download, rename and upload PDFs by hand.

It works with **Shop-Ware** (tested in daily use) and **Tekmetric** (new, untested, see below).

## What it does

1. A tech runs a scan on an Autel tablet and uploads the report to Autel Cloud, as usual.
2. On the RO, the advisor clicks **⚡ Attach Quick Test Report** (Shop-Ware) or **⚡ Autel Report** (Tekmetric).
3. The extension reads the VIN on the RO and finds the matching report in Autel Cloud. If the scanner didn't capture a VIN, it also checks inside the newest reports for it. If it still can't match, it shows the latest reports so you can pick the right one.
4. The report link and PDF go onto the RO:
   - **Shop-Ware:** fills a new note with the report info, attaches the PDF and saves it as a **Draft** note.
   - **Tekmetric:** shows a panel with the note text (copied to the clipboard), downloads the PDF, and offers "Insert into note box" if you clicked a Tekmetric note field first. You paste the text and drop the PDF where your shop keeps them.

**📋 List** opens the recent Autel Cloud reports to browse or pick by hand.

## Install (about 5 minutes)

1. Download this repo: green **Code** button → **Download ZIP**, and unzip it somewhere it can stay (for example `Documents\autel-cloud-connector`).
2. In Chrome go to `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the unzipped folder (the one with `manifest.json` in it).
4. Pin the extension (puzzle-piece icon → pin), click its icon, and enter your shop's **Autel ID / email and password**. Click **Save Settings**, then **Test Autel Sync**. It should say how many reports it found.
5. Open an RO in Shop-Ware or Tekmetric and try it on a car that has a scan in Autel Cloud.

Repeat on each computer that needs it. To update later, download the new ZIP, replace the folder, and click the reload arrow on the extension in `chrome://extensions`.

### Rolling it out to every PC (optional, Google Workspace shops)
The extension can take the Autel login from Chrome policy instead of each person typing it. In the Google Admin console, force-install the extension and set its policy to:

```json
{ "autelEmail": { "Value": "you@example.com" }, "autelPassword": { "Value": "your-autel-password" } }
```

Force-install needs the extension published (privately) to the Chrome Web Store under your own developer account.

## Your login and data

- There are **no passwords, keys or accounts built into this code**. You enter your own Autel Cloud login.
- The saved password is encrypted (AES-256-GCM) and kept only in Chrome on that computer. It's only ever typed into Autel's own sign-in page, to sign back in when the session expires.
- There's no server. Data only moves between your Autel Cloud account and your shop software, in your browser.
- It uses the US Autel Cloud (`cloud-us.autel.com`). Shops on another Autel region would need to change the two addresses at the top of `background.js`.

## Tekmetric version: untested

The Tekmetric part (`tekmetric-content.js`) was written without access to a Tekmetric account, so:

- It shows two floating buttons in the bottom-right corner of Tekmetric pages instead of placing them next to the VIN.
- It finds the VIN by looking for a 17-character VIN on the screen. If the RO shows more than one, it prefers the one that passes the VIN check digit. If it picks wrong, use **📋 List**.
- It doesn't type into Tekmetric's notes or press Tekmetric's buttons on its own, because Tekmetric's page layout isn't public. It copies, downloads, and inserts text only into a note box you clicked.

If it works, great. If something's off, open an RO, press F12, and look in the Console for lines starting with `[Autel`. With a screenshot of the RO page and those lines, the Tekmetric script can be tuned to put the buttons next to the VIN and attach the PDF directly, like the Shop-Ware version does.

## Files

| File | What it is |
|---|---|
| `manifest.json` | Extension setup and permissions |
| `background.js` | Talks to Autel Cloud: sign-in, finding reports by VIN, downloading PDFs |
| `autel-content.js` | Runs on Autel's pages to pick up the sign-in session and fill the saved login |
| `shopware-content.js` | Shop-Ware buttons, report picker, and draft note |
| `tekmetric-content.js` | Tekmetric buttons, report picker, and copy/download panel |
| `connector-styles.css` | Look of the buttons and pop-ups |
| `popup.html`, `popup.js` | Settings window from the toolbar icon |
| `managed_schema.json` | Lets a Google Admin push the Autel login by policy |

## Fine print

This is an independent tool. It isn't made, endorsed or supported by Autel, Shop-Ware or Tekmetric, and it uses Autel Cloud's web pages the same way your browser does, so an update on their side can break it. Use at your own risk.
