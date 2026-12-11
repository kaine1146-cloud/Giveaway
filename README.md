# TikTok LIVE Giveaway

Viewers type a keyword in your TikTok live chat, they get entered, you press a button and a winner is spun on screen.

You run it on the same computer you stream from. There are two pages:

- **Control panel** (`/panel.html`): where you connect, set the prize and keyword, start, close, and draw.
- **Overlay** (`/overlay.html`): the see-through page that shows on your stream.

## Desktop app (Windows)

The project can be built into a normal Windows app with its own window, so you don't need a browser or a terminal. The easy way is to let GitHub build it for you:

1. Create a new repository on GitHub and upload everything in this folder (keep the `.github` folder).
2. Open the repository's **Actions** tab. The "Build desktop app" job starts by itself (or press **Run workflow**).
3. When it finishes (a few minutes), open the run and download **TikTok-Giveaway-Windows** under Artifacts. Unzip it and run the installer.

Windows may show a "protected your PC" screen because the app isn't signed. Press **More info**, then **Run anyway**.

Prefer to build it on your own PC? Install Node.js 20 or newer, then run `npm install` and `npm run dist` in this folder. The installer ends up in the `dist` folder. `npm run app` opens the app without installing it.

In the app, use the **Giveaway** menu to copy the overlay address for your streaming software. Closing the window stops the giveaway.

## Without the app (browser version)

## First-time setup

1. Install Node.js 20 or newer (the LTS version) from https://nodejs.org if you don't have it.
2. Open this folder. On Windows double-click `start.bat`. On Mac/Linux run `./start.sh` in a terminal.
   The first run downloads the TikTok chat package, so it needs internet. After that it just starts.
3. Open http://localhost:3000/panel.html in your browser.

## Running a giveaway

1. Go live on TikTok first.
2. In the panel, type your TikTok username and press **Connect**. The pill at the top turns green when chat is connected.
3. Set the prize and the keyword (default `!join`). Optionally set an entry time in seconds and tick "Draw automatically".
4. Press **Start giveaway**. Anyone typing the keyword is entered once.
5. Press **Close entries** (or let the timer do it), then **Draw winner**.
6. If the winner isn't around, press **Winner not here? Redraw**.
7. **End and clear** hides the overlay and wipes the entries.

## Getting it on your TikTok stream

Add `http://localhost:3000/overlay.html` as a browser/web source in your streaming software (OBS, Streamlabs, TikTok LIVE Studio if it offers a web source) and size it to cover the screen. The background is see-through.

Options you can add to the end of the overlay address:

- `?pos=center` or `?pos=bottom` moves the card (default is the top).
- `?bg=%2300ff00` gives it a solid green background if your software needs a chroma key.

## Test without going live

Press **Start giveaway**, then use the "Test it without going live" buttons in the panel to add fake entries and a fake chat message, then draw a winner. You don't need to connect to TikTok to try the overlay.

## Controlling it from your phone

The panel is a normal web page, so any phone, tablet or second computer on the same Wi-Fi can use it.

1. Start the tool with `start-phone.bat` (Windows) or `./start-phone.sh` (Mac/Linux) instead of `start.bat`.
2. The window prints a line called "Control panel on your phone". Open that exact address in your phone's browser. It already has your password in it (`?key=...`), so bookmark it.
3. The password is made once and saved in `panel-key.txt`, so the address stays the same next time. To use your own, set `PANEL_KEY` before starting.

Anyone on your Wi-Fi who has the address can control the giveaway, so only use phone mode on a network you trust. The overlay itself never needs the password.

The overlay address for your streaming software stays `http://localhost:3000/overlay.html` (use the computer's own address, not the phone one). The tool can run on another port with `PORT=4000`.

## Notes

- Chat is read through the unofficial `tiktok-live-connector` package. TikTok doesn't provide an official free way to read live chat, so it can break when TikTok changes things. If it stops connecting, run `npm update tiktok-live-connector` in this folder. Heavy use can also hit the free rate limits of the service the package uses to connect.
- Entries are matched by TikTok username, so one person can only enter once per giveaway.
- Everything is kept in memory. Closing the server clears entries and winner history.
